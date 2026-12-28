/**
 * libs/dom-effects.js: the synthetic DOM_EFFECT that reports a page when LogUI is ready, and what it counts.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ELEMENT = 1
const TEXT = 3

/**
 * Load dom-effects.js into a page.
 * @param readyBefore what LogUI.ready() returns, if LogUI is ready before dom-effects.js runs.
 * @returns change(mutations), which hands its observer the mutations of one callback; startLogUI(pageLoad), which makes
 * LogUI active and ready; logUI, the stub, whose active and sessionID can be set; logged, every event it logged; stats.
 */
function loadPage(readyBefore = null){
    const listeners = {}
    const logged = []
    const logUI = {active: readyBefore !== null, sessionID: 'session-1'}
    let callback
    class Element {}
    const element = (localName, parentNode, more = {})=>Object.assign(new Element(), {
        nodeType: ELEMENT, localName, nodeName: localName.toUpperCase(), parentNode, isConnected: true, offsetParent: {},
        previousSibling: null, nextSibling: null, baseURI: 'http://site/page', id: '', outerHTML: `<${localName}></${localName}>`
    }, more)
    const html = element('html', null, {
        outerHTML: '<html><head><script>secret()</script><style>p{}</style></head><body><p>Hello</p></body></html>', outerText: 'Hello'
    })
    const body = element('body', html, {id: 'main'})
    const window = {
        addEventListener: (type, listener)=>{(listeners[type] ??= []).push(listener)},
        LogUI: {
            isActive: ()=>logUI.active,
            ready: ()=>readyBefore,
            logCustomMessage: details=>logged.push(JSON.parse(JSON.stringify(details))),
            Config: {sessionData: {getSessionIDKey: ()=>logUI.sessionID}}
        }
    }
    const sandbox = {
        window, Element, Node: {ELEMENT_NODE: ELEMENT, DOCUMENT_TYPE_NODE: 10}, console: {log(){}},
        document: {documentElement: html, body, querySelectorAll: ()=>[]},
        MutationObserver: class { constructor(given){ callback = given } observe(){} }
    }
    vm.createContext(sandbox)
    const file = path.join(__dirname, '..', 'libs', 'dom-effects.js')
    vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, {filename: file})

    const ready = pageLoad=>listeners['odox:logui-ready'].forEach(listener=>listener({detail: {pageLoad}}))
    return {
        logUI, logged, body, element, ready,
        text: ()=>({nodeType: TEXT, nodeName: '#text', parentNode: body, isConnected: true}),
        added: (...nodes)=>({type: 'childList', addedNodes: nodes, removedNodes: []}),
        removed: (...nodes)=>({type: 'childList', addedNodes: [], removedNodes: nodes}),
        change: (...mutations)=>callback(mutations),
        startLogUI: (pageLoad = true)=>{logUI.active = true; ready(pageLoad)},
        stats: window.__odox.domEffects
    }
}

test('a page whose changes were missed is reported at once when LogUI is ready, with what was missed', ()=>{
    const page = loadPage()
    const gone = page.element('ul', null, {isConnected: false})
    page.change(page.added(page.element('div', page.body), page.element('p', page.body), page.element('script', page.body), page.text()))
    page.change(page.added(page.element('style', page.body)))
    page.change(page.removed(gone))
    assert.equal(page.logged.length, 0)

    page.startLogUI()

    assert.equal(page.logged.length, 1)
    const event = page.logged[0]
    assert.equal(event.name, 'DOM_EFFECT')
    assert.equal(event.action, 'add')
    assert.equal(event.synthetic, true)
    assert.deepEqual(event.missed, {changes: 3, callbacks: 2, add: 2, remove: 1, show: 0, hide: 0}, 'no scripts, styles or text')
    assert.deepEqual(JSON.parse(event.nodes), [{xpath: '/html/body', localName: 'body', nodeName: 'BODY', id: 'main', baseURI: 'http://site/page'}])
    const snapshot = JSON.parse(event.domSnapshot)
    assert.ok(snapshot.outerHTML.includes('<p>Hello</p>'))
    assert.ok(!snapshot.outerHTML.includes('secret()') && !snapshot.outerHTML.includes('p{}'), 'filtered like other snapshots')
    assert.equal(snapshot.outerText, 'Hello')
    assert.equal(page.stats.synthetic, 1)
    assert.equal(page.stats.emitted, 0, 'counted apart from observed changes')
})

test('a page is reported if LogUI was ready before dom-effects.js ran, and still only once', ()=>{
    const page = loadPage({pageLoad: true})
    assert.equal(page.logged.length, 1)
    assert.equal(page.logged[0].synthetic, true)
    page.ready(true)
    assert.equal(page.logged.length, 1)
})

test('a page that was open before recording isn\'t reported then either', ()=>{
    assert.equal(loadPage({pageLoad: false}).logged.length, 0)
})

test('a page is reported once', ()=>{
    const page = loadPage()
    page.change(page.added(page.element('div', page.body)))
    page.startLogUI()
    page.ready(true)
    assert.equal(page.logged.length, 1)
})

test('changes after that are reported as usual, and aren\'t synthetic', ()=>{
    const page = loadPage()
    page.change(page.added(page.element('div', page.body)))
    page.startLogUI()
    page.change(page.added(page.element('p', page.body)))
    assert.equal(page.logged.length, 2)
    assert.equal('synthetic' in page.logged[1], false)
    assert.equal(page.stats.emitted, 1)
    assert.equal(page.stats.missed.changes, 1)
})

const NOTHING_MISSED = {changes: 0, callbacks: 0, add: 0, remove: 0, show: 0, hide: 0}

test('a page that never changed is reported too', ()=>{
    const page = loadPage()
    page.startLogUI()
    assert.equal(page.logged.length, 1)
    assert.equal(page.logged[0].synthetic, true)
    assert.deepEqual(page.logged[0].missed, NOTHING_MISSED)
    assert.ok(JSON.parse(page.logged[0].domSnapshot).outerHTML.includes('<p>Hello</p>'))
})

test('scripts and styles don\'t count as missed', ()=>{
    const page = loadPage()
    page.change(page.added(page.element('script', page.body), page.element('style', page.body)))
    page.startLogUI()
    assert.equal(page.logged.length, 1)
    assert.deepEqual(page.logged[0].missed, NOTHING_MISSED)
})

test('nothing is reported on a page that was open before recording started', ()=>{
    const page = loadPage()
    page.change(page.added(page.element('div', page.body)))
    page.startLogUI(false)
    assert.equal(page.logged.length, 0)
})

test('nothing is reported if a change went out before LogUI was ready', ()=>{
    const page = loadPage()
    page.change(page.added(page.element('div', page.body)))
    page.logUI.active = true
    page.change(page.added(page.element('p', page.body)))
    page.ready(true)
    assert.equal(page.logged.length, 1)
    assert.equal('synthetic' in page.logged[0], false)
})

test('a change that went out without a session id doesn\'t count, since OdoX drops it', ()=>{
    const page = loadPage()
    page.change(page.added(page.element('div', page.body)))
    page.logUI.active = true
    page.logUI.sessionID = null
    page.change(page.added(page.element('p', page.body)))
    page.logUI.sessionID = 'session-1'
    page.ready(true)
    assert.equal(page.logged.length, 2)
    assert.equal(page.logged[1].synthetic, true)
})
