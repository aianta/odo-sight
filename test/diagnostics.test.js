/**
 * OdoX's diagnostics: what the background, the content script and the page report when OdoBot asks (GET_DIAGNOSTICS),
 * for its Trajectory Debugger.
 *
 * Run with `npm test`. Each script is loaded into a sandbox with stubs for the browser APIs.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const {loadScript, flush, until} = require('./sandbox')

/**
 * Load guidanceConnector.js with the app's tab (7) open, whose content script answers GET_DIAGNOSTICS with `contentReply`.
 */
function loadConnector({contentReply = async ()=>({reachable: true, url: 'http://site/page', page: {reachable: true}})} = {}){
    const contentRequests = []
    const browser = {
        windows: {getCurrent: async ()=>({id: 3, tabs: [
            {id: 6, active: true, url: 'moz-extension://odox/popup/bot/bot.html'},
            {id: 7, active: false, url: 'http://site/page'}
        ]})},
        tabs: {
            captureVisibleTab: async ()=>'data:image/png;base64,iVBORw==',
            sendMessage: (tabId, message, options)=>{
                contentRequests.push({tabId, message, options})
                return contentReply()
            }
        },
        runtime: {getManifest: ()=>({version: '9.9'})},
        storage: {local: {onChanged: {addListener(){}}}}
    }
    const stateManager = {
        exists: async ()=>true,
        activePathsRequestId: async ()=>'paths-1',
        shouldTransmit: async ()=>{},
        sessionId: async ()=>{},
        sessionData: async ()=>{},
        sessionReady: async ()=>{}
    }
    const connector = loadScript('guidanceConnector.js', {globals: {browser, stateManager}})
    connector.sandbox.OdoBotSocket.diagnostics = ()=>({state: 'open', opens: 2, reconnects: 1, outbox: 0, dropped: {count: 3, pending: {}}})
    connector.contentRequests = contentRequests
    connector.fromOdoBot = message=>connector.handlers.event(Object.assign({channel: 'event'}, message))
    connector.sentOfType = type=>connector.sent.filter(message=>message.type === type)
    return connector
}

test('GET_DIAGNOSTICS is answered with the background\'s state and the app tab\'s content script\'s report', async ()=>{
    const connector = loadConnector()
    connector.fromOdoBot({type: 'GET_DIAGNOSTICS', id: 'diag-1'})
    await until(()=>connector.sentOfType('DIAGNOSTICS').length === 1)

    const reply = connector.sentOfType('DIAGNOSTICS')[0]
    assert.equal(reply.replyTo, 'diag-1')
    assert.equal(reply.version, '9.9')
    assert.equal(reply.background.socket.state, 'open')
    assert.equal(reply.background.socket.reconnects, 1)
    assert.equal(reply.background.dropped.count, 3)
    assert.equal(reply.background.pathsRequestId, 'paths-1')
    assert.equal(reply.content.reachable, true)
    assert.equal(reply.content.tabUrl, 'http://site/page')

    assert.equal(connector.contentRequests.length, 1)
    assert.equal(connector.contentRequests[0].tabId, 7, 'the web page, not OdoX\'s own controls tab')
    assert.equal(connector.contentRequests[0].message.type, 'GET_DIAGNOSTICS')
    assert.equal(connector.contentRequests[0].options.frameId, 0)
})

test('a content script that can\'t be reached is reported as unreachable', async ()=>{
    const connector = loadConnector({contentReply: async ()=>{throw new Error('Could not establish connection. Receiving end does not exist.')}})
    connector.fromOdoBot({type: 'GET_DIAGNOSTICS', id: 'diag-2'})
    await until(()=>connector.sentOfType('DIAGNOSTICS').length === 1)

    const content = connector.sentOfType('DIAGNOSTICS')[0].content
    assert.equal(content.reachable, false)
    assert.match(content.error, /Receiving end does not exist/)
})

test('events from content scripts are counted, and those of another session are counted as dropped', async ()=>{
    const connector = loadConnector()
    const GuidanceConnector = connector.sandbox.GuidanceConnector
    await GuidanceConnector.init()
    const event = sessionID=>({sessionID, eventType: 'interactionEvent', eventDetails: {name: 'ELEMENT_CLICK'}})

    GuidanceConnector.noteFromContent(event('stale'))
    GuidanceConnector.sendObject(event('stale'))
    connector.fromOdoBot({type: 'GET_DIAGNOSTICS', id: 'diag-3'})
    await until(()=>connector.sentOfType('DIAGNOSTICS').length === 1)

    const background = connector.sentOfType('DIAGNOSTICS')[0].background
    assert.equal(background.fromContent.count, 1)
    assert.equal(background.fromContent.byType['interactionEvent/ELEMENT_CLICK'], 1)
    assert.equal(background.wrongSession, 1)
    assert.equal(background.lastWrongSessionId, 'stale')
    assert.equal(background.transmitted, 0)
})

/**
 * Load handlerMagic.js into a page sandbox whose window delivers events to its listeners.
 */
function loadPage({LogUI, odox} = {}){
    const listeners = {}
    const posted = []
    const window = {
        location: {href: 'http://site/admin/dashboard/'},
        addEventListener: (type, listener)=>{(listeners[type] ??= []).push(listener)},
        CustomEvent: class { constructor(type, {detail} = {}){ this.type = type; this.detail = detail } },
        dispatchEvent: event=>{
            if(event.type === 'odox:from-page'){
                posted.push(event.detail)
            }
            ;(listeners[event.type] ?? []).forEach(listener=>listener(event))
        }
    }
    if(LogUI){
        window.LogUI = LogUI
    }
    if(odox){
        window.__odox = odox
    }
    class Node {
        addEventListener(){}
        removeEventListener(){}
    }
    const sandbox = {console: {log(){}}, window, Node, confirm: null}
    sandbox.self = window
    vm.createContext(sandbox)
    //The page's globals are the window's, as in a browser.
    vm.runInContext('var window = this.window;', sandbox)
    const file = path.join(__dirname, '..', 'scripts', 'handlerMagic.js')
    vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, {filename: file})
    const ask = id=>window.dispatchEvent(new window.CustomEvent('odox:to-page', {detail: {origin: 'main.js', type: 'ODOX_DIAGNOSTICS_REQUEST', id}}))
    const reports = ()=>posted.filter(data=>data.origin === 'handlerMagic.js' && data.type === 'ODOX_DIAGNOSTICS')
    return {window, listeners, ask, reports}
}

test('the page reports its scripts, LogUI\'s state and the errors thrown in it', async ()=>{
    const page = loadPage({LogUI: {
        isActive: ()=>true,
        loadedAt: 1234,
        diagnostics: ()=>({active: true, dispatcherActive: true, boundElements: 42, dispatched: 7, lastDispatchAt: 99})
    }})
    page.window.__odox.marks.domEffects = 555
    page.window.__odox.domEffects = {observing: true, emitted: 3}
    page.listeners.error.forEach(listener=>listener({target: page.window, message: 'TypeError: x is undefined', filename: 'prototype.js', lineno: 10, colno: 2}))

    page.ask('page-1')
    const report = page.reports()[0]
    assert.equal(report.id, 'page-1')
    assert.equal(report.report.reachable, true)
    assert.equal(report.report.url, 'http://site/admin/dashboard/')
    assert.ok(report.report.marks.handlerMagic > 0)
    assert.equal(report.report.marks.logui, 1234)
    assert.equal(report.report.marks.domEffects, 555)
    assert.equal(report.report.logui.present, true)
    assert.equal(report.report.logui.boundElements, 42)
    assert.equal(report.report.domEffects.emitted, 3)
    assert.equal(report.report.errors.length, 1)
    assert.equal(report.report.errors[0].source, 'prototype.js')
})

test('the error that stopped LogUI from loading is reported, whichever script ran first', async ()=>{
    const loadError = {message: 'EvalError: call to Function() blocked by CSP', stack: 'runtime@logui.bundle.js:728', at: 1234}

    const before = loadPage({odox: {marks: {}, errors: [], logUILoadError: loadError}})
    before.ask('page-3')
    const report = before.reports()[0].report
    assert.equal(report.logui.present, false)
    assert.equal(report.logui.loadError.message, loadError.message)
    assert.equal(report.logui.loadError.stack, loadError.stack)
    assert.ok(report.marks.handlerMagic > 0)

    const after = loadPage()
    after.window.__odox.logUILoadError = loadError
    after.ask('page-4')
    assert.equal(after.reports()[0].report.logui.loadError.message, loadError.message)
})

test('a page without LogUI says so', async ()=>{
    const page = loadPage()
    page.ask('page-2')
    assert.equal(page.reports()[0].report.logui.present, false)
    assert.equal(page.reports()[0].report.logui.loadError, null)
    await flush()
})
