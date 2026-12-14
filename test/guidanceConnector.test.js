/**
 * guidanceConnector.js observes the active tab with a screenshot and the page's DOM snapshot, taken together.
 *
 * Run with `npm test`. The connector is a background script, so it is loaded into a sandbox with stubs for the browser
 * APIs, stateManager and OdoBotSocket.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const {loadScript, until} = require('./sandbox')

const PNG_BYTES = [137, 80, 78, 71]
const SNAPSHOT = JSON.stringify({outerHTML: '<html><body>page</body></html>', outerText: 'page'})
const CONTENT_DIAGNOSTICS = {reachable: true, url: 'http://site/page', page: {reachable: true, logui: {active: true, boundElements: 42}}}

/**
 * Load the connector with tab 7 active at `url`, whose page answers GET_DOM_SNAPSHOT with `pageReply` and
 * GET_DIAGNOSTICS with `diagnosticsReply`.
 */
function loadConnector({pageReply = async ()=>({domSnapshot: SNAPSHOT}), diagnosticsReply = async ()=>structuredClone(CONTENT_DIAGNOSTICS), PageActivity} = {}){
    const domRequests = []
    const diagnosticsRequests = []
    const captures = []
    const state = {}
    const browser = {
        windows: {getCurrent: async ()=>({id: 3, tabs: [{id: 6, active: false, url: 'http://site/other'}, {id: 7, active: true, url: 'http://site/page'}]})},
        tabs: {
            captureVisibleTab: async (windowId)=>{
                assert.equal(windowId, 3)
                captures.push(Date.now())
                return 'data:image/png;base64,iVBORw=='
            },
            sendMessage: (tabId, message, options)=>{
                if(message.type === 'GET_DIAGNOSTICS'){
                    diagnosticsRequests.push({tabId, message, options})
                    return diagnosticsReply()
                }
                domRequests.push({tabId, message, options})
                return pageReply()
            }
        },
        storage: {local: {onChanged: {addListener(){}}}}
    }
    const stateManager = {
        exists: async key=>key in state,
        activePathsRequestId: async (value)=>{
            if(value !== undefined){
                state.activePathsRequestId = value
            }
            return state.activePathsRequestId
        },
        shouldTransmit: async ()=>{},
        clearActivePathsRequestId: async ()=>{}
    }
    class Uint8ArrayWithBase64 extends Uint8Array {
        toBase64(){
            return Buffer.from(this).toString('base64')
        }
    }
    const globals = {
        browser: browser,
        stateManager: stateManager,
        fetch: async ()=>({arrayBuffer: async ()=>new Uint8Array(PNG_BYTES).buffer}),
        Uint8Array: Uint8ArrayWithBase64
    }
    if(PageActivity){
        globals.PageActivity = PageActivity
    }
    const connector = loadScript('guidanceConnector.js', {globals: globals})
    connector.domRequests = domRequests
    connector.diagnosticsRequests = diagnosticsRequests
    connector.captures = captures
    connector.fromOdoBot = message=>connector.handlers.event(Object.assign({channel: 'event'}, message))
    connector.sentOfType = type=>connector.sent.filter(message=>message.type === type)
    return connector
}

test('a screenshot reply carries the page\'s DOM snapshot, taken from the active tab\'s top frame', async ()=>{
    const connector = loadConnector()
    connector.fromOdoBot({type: 'GET_SCREENSHOT', id: 'shot-1'})
    await until(()=>connector.sentOfType('SCREENSHOT').length === 1)

    const reply = connector.sentOfType('SCREENSHOT')[0]
    assert.equal(reply.replyTo, 'shot-1')
    assert.equal(reply.screenshot, Buffer.from(PNG_BYTES).toString('base64'))
    assert.equal(reply.userLocation, 'http://site/page')
    assert.equal(reply.domSnapshot, SNAPSHOT)
    assert.equal(reply.settle, null, 'no PageActivity: observed at once, without a settle result')

    assert.equal(connector.domRequests.length, 1)
    assert.equal(connector.domRequests[0].tabId, 7)
    assert.equal(connector.domRequests[0].message.type, 'GET_DOM_SNAPSHOT')
    assert.equal(connector.domRequests[0].options.frameId, 0)
})

test('a page that can\'t give its DOM snapshot still gets observed, without one', async ()=>{
    const connector = loadConnector({pageReply: async ()=>{throw new Error('Could not establish connection. Receiving end does not exist.')}})
    connector.fromOdoBot({type: 'GET_SCREENSHOT', id: 'shot-1'})
    await until(()=>connector.sentOfType('SCREENSHOT').length === 1)

    const reply = connector.sentOfType('SCREENSHOT')[0]
    assert.equal(reply.screenshot, Buffer.from(PNG_BYTES).toString('base64'))
    assert.equal(reply.domSnapshot, null)
})

test('a screenshot reply carries OdoX\'s diagnostics for the observed tab', async ()=>{
    const connector = loadConnector()
    connector.fromOdoBot({type: 'GET_SCREENSHOT', id: 'shot-1'})
    await until(()=>connector.sentOfType('SCREENSHOT').length === 1)

    const diagnostics = connector.sentOfType('SCREENSHOT')[0].diagnostics
    assert.equal(diagnostics.content.reachable, true)
    assert.equal(diagnostics.content.page.logui.boundElements, 42)
    assert.equal(diagnostics.content.tabUrl, 'http://site/page')
    assert.equal(typeof diagnostics.background.wrongSession, 'number')

    assert.equal(connector.diagnosticsRequests.length, 1)
    assert.equal(connector.diagnosticsRequests[0].tabId, 7, 'the observed tab, not another web page tab')
    assert.equal(connector.diagnosticsRequests[0].options.frameId, 0)
})

test('a page whose content script is gone is still observed, and its diagnostics say it is unreachable', async ()=>{
    const connector = loadConnector({diagnosticsReply: async ()=>{throw new Error('Could not establish connection. Receiving end does not exist.')}})
    connector.fromOdoBot({type: 'GET_SCREENSHOT', id: 'shot-1'})
    await until(()=>connector.sentOfType('SCREENSHOT').length === 1)

    const reply = connector.sentOfType('SCREENSHOT')[0]
    assert.equal(reply.domSnapshot, SNAPSHOT)
    assert.equal(reply.diagnostics.content.reachable, false)
    assert.match(reply.diagnostics.content.error, /Receiving end does not exist/)
})

test('the Observation that starts a transmission carries the page\'s DOM snapshot', async ()=>{
    const connector = loadConnector()
    connector.fromOdoBot({type: 'START_TRANSMISSION', id: 'start-1', pathsRequestId: 'paths-1'})
    await until(()=>connector.sentOfType('TRANSMISSION_STARTED').length === 1)

    const first = connector.sentOfType('EVENT')[0]
    assert.equal(first.seq, 0)
    const details = first.event.eventDetails
    assert.equal(details.name, 'OBSERVATION')
    assert.equal(details.trigger, 'START_TRANSMISSION')
    assert.equal(details.userLocation, 'http://site/page')
    assert.equal(details.screenshot, Buffer.from(PNG_BYTES).toString('base64'))
    assert.equal(details.domSnapshot, SNAPSHOT)
    assert.equal(details.diagnostics.content.page.logui.active, true)
    assert.equal(connector.diagnosticsRequests[0].tabId, 7)
})

test('GET_SCREENSHOT waits for the active tab to settle before capturing it, and reports the wait', async ()=>{
    const calls = []
    let settledAt = null
    const PageActivity = {
        whenSettled: (tabId, options)=>{
            calls.push({tabId, options})
            return new Promise(resolve=>setTimeout(()=>{
                settledAt = Date.now()
                resolve({waitedMs: 50, cappedOut: false, pending: []})
            }, 50))
        }
    }
    const connector = loadConnector({PageActivity})
    connector.fromOdoBot({type: 'GET_SCREENSHOT', id: 'shot-1', settleMs: 250, settleMaxMs: 7000})
    await until(()=>connector.sentOfType('SCREENSHOT').length === 1)

    assert.equal(calls.length, 1)
    assert.equal(calls[0].tabId, 7, 'the active tab is the one waited for')
    assert.equal(calls[0].options.settleMs, 250)
    assert.equal(calls[0].options.maxWaitMs, 7000)
    assert.equal(connector.captures.length, 1)
    assert.ok(connector.captures[0] >= settledAt, 'captured only after the tab settled')

    const reply = connector.sentOfType('SCREENSHOT')[0]
    assert.equal(JSON.stringify(reply.settle), JSON.stringify({waitedMs: 50, cappedOut: false, pending: []}))
    assert.equal(reply.domSnapshot, SNAPSHOT)
})

test('GET_SCREENSHOT still observes the tab, at once, when waiting for it to settle fails', async ()=>{
    const PageActivity = {whenSettled: async ()=>{throw new Error('boom')}}
    const connector = loadConnector({PageActivity})
    connector.fromOdoBot({type: 'GET_SCREENSHOT', id: 'shot-1'})
    await until(()=>connector.sentOfType('SCREENSHOT').length === 1)

    const reply = connector.sentOfType('SCREENSHOT')[0]
    assert.equal(reply.settle, null)
    assert.equal(reply.screenshot, Buffer.from(PNG_BYTES).toString('base64'))
})
