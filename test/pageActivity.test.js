/**
 * pageActivity.js decides when the observed tab has settled: no top-frame navigation pending and no relevant request in
 * flight (see the rules at the top of pageActivity.js). These tests cover each rule, and check that loading it leaves the
 * NETWORK_EVENTs background.js packages for the charted trajectory exactly as they were.
 *
 * Run with `npm test`. background.js and pageActivity.js are loaded together into one sandbox, as in the extension's
 * background page, with stubs for the browser APIs, stateManager and the dispatchers.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const {flush} = require('./sandbox')

const TAB = 7
const FAST = {settleMs: 30, maxWaitMs: 400, pollMs: 5}

function event(){
    const listeners = []
    return {
        addListener: listener=>listeners.push(listener),
        fire: details=>listeners.forEach(listener=>listener(details))
    }
}

/**
 * Load background.js, and pageActivity.js unless `withPageActivity` is false, into one sandbox.
 * @returns {{sandbox, browser, packaged: object[]}} packaged: the NETWORK_EVENT details background.js handed to
 * GuidanceConnector.packageCustomEvent, in order.
 */
function loadBackground({withPageActivity = true, targetHost = 'app.test', clock = null} = {}){
    const packaged = []
    const browser = {
        alarms: {create(){}, onAlarm: event()},
        runtime: {onStartup: event(), onInstalled: event(), onMessage: event()},
        webNavigation: {onCommitted: event(), onBeforeNavigate: event(), onCompleted: event(), onErrorOccurred: event()},
        webRequest: {
            onBeforeRequest: event(), onSendHeaders: event(), onResponseStarted: event(), onCompleted: event(),
            onErrorOccurred: event(), filterResponseData: ()=>({})
        }
    }
    const stateManager = {
        init(){},
        shouldTrace: async ()=>false,
        shouldTransmit: async ()=>true,
        targetHost: async ()=>targetHost,
        get: async key=>key === 'guidanceHost' ? 'ws://odobot.test:7080' : undefined
    }
    const sandbox = {
        console: {log(){}, debug(){}, info(){}, warn(){}, error(){}},
        setTimeout, clearTimeout, TextDecoder, TextEncoder,
        Date: clock ? {now: ()=>clock.now} : Date,
        browser,
        stateManager,
        GuidanceConnector: {packageCustomEvent: details=>packaged.push(JSON.parse(JSON.stringify(details))), noteFromContent(){}},
        LogUIDispatcher: {packageCustomEvent(){}}
    }
    vm.createContext(sandbox)
    const scripts = withPageActivity ? ['background.js', 'pageActivity.js'] : ['background.js']
    for(const script of scripts){
        const file = path.join(__dirname, '..', 'scripts', script)
        vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, {filename: file})
    }
    return {sandbox, browser, packaged}
}

let ids = 0
function request(browser, {url = 'http://app.test/page', type = 'xmlhttprequest', method = 'GET', tabId = TAB} = {}){
    const details = {requestId: `r${++ids}`, url, type, method, tabId, frameId: 0}
    browser.webRequest.onBeforeRequest.fire(details)
    return {
        details,
        complete: ()=>browser.webRequest.onCompleted.fire(details),
        fail: ()=>browser.webRequest.onErrorOccurred.fire(details)
    }
}

/**
 * Wait for the observed tab to settle. The result is copied out of the sandbox, whose arrays and objects have other
 * prototypes than this realm's, which deepStrictEqual would tell apart.
 */
function settle(loaded, options = {}){
    return loaded.sandbox.PageActivity.whenSettled(TAB, Object.assign({}, FAST, options))
        .then(result=>JSON.parse(JSON.stringify(result)))
}

test('an idle tab settles after settleMs', async ()=>{
    const loaded = loadBackground()
    const result = await settle(loaded)
    assert.equal(result.cappedOut, false)
    assert.ok(result.waitedMs >= FAST.settleMs, `waited ${result.waitedMs}`)
    assert.deepEqual(result.pending, [])
})

test('a request in flight keeps the tab busy until it completes, then the tab settles', async ()=>{
    const loaded = loadBackground()
    const search = request(loaded.browser, {url: 'http://app.test/catalogsearch/result/?q=x', type: 'main_frame'})
    let settled = null
    settle(loaded).then(result=>{settled = result})
    await new Promise(resolve=>setTimeout(resolve, 120))
    assert.equal(settled, null, 'settled while the search request was in flight')
    search.complete()
    await new Promise(resolve=>setTimeout(resolve, 120))
    assert.equal(settled?.cappedOut, false)
    assert.ok(settled.waitedMs >= 120 + FAST.settleMs - 10, `waited ${settled.waitedMs}`)
})

test('an XHR that fails ends as a completed one does', async ()=>{
    const loaded = loadBackground()
    const grid = request(loaded.browser, {url: 'http://app.test/mui/index/render/', type: 'xmlhttprequest'})
    setTimeout(()=>grid.fail(), 60)
    const result = await settle(loaded)
    assert.equal(result.cappedOut, false)
    assert.ok(result.waitedMs >= 60, `waited ${result.waitedMs}`)
})

test('a pending top-frame navigation keeps the tab busy until it completes or fails', async ()=>{
    for(const end of ['onCompleted', 'onErrorOccurred']){
        const loaded = loadBackground()
        const navigation = {tabId: TAB, frameId: 0, url: 'http://app.test/next'}
        loaded.browser.webNavigation.onBeforeNavigate.fire(navigation)
        //A sub-frame finishing does not end the top-frame navigation.
        setTimeout(()=>loaded.browser.webNavigation.onCompleted.fire({tabId: TAB, frameId: 3, url: 'http://app.test/frame'}), 20)
        setTimeout(()=>loaded.browser.webNavigation[end].fire(navigation), 80)
        const result = await settle(loaded)
        assert.equal(result.cappedOut, false, end)
        assert.ok(result.waitedMs >= 80, `${end}: waited ${result.waitedMs}`)
    }
})

test('a redirect is the same request until its final completion', async ()=>{
    const loaded = loadBackground()
    const login = request(loaded.browser, {url: 'http://app.test/login', type: 'main_frame', method: 'POST'})
    //The redirect calls onBeforeRequest again with the same requestId.
    loaded.browser.webRequest.onBeforeRequest.fire(Object.assign({}, login.details, {url: 'http://app.test/dashboard', method: 'GET'}))
    setTimeout(()=>login.complete(), 80)
    const result = await settle(loaded)
    assert.equal(result.cappedOut, false)
    assert.ok(result.waitedMs >= 80, `waited ${result.waitedMs}`)
})

test('busy past maxWaitMs: capped, with what was still pending', async ()=>{
    const loaded = loadBackground()
    request(loaded.browser, {url: 'http://app.test/api/poll', type: 'xmlhttprequest'})
    loaded.browser.webNavigation.onBeforeNavigate.fire({tabId: TAB, frameId: 0, url: 'http://app.test/next'})
    const result = await settle(loaded, {maxWaitMs: 60})
    assert.equal(result.cappedOut, true)
    assert.ok(result.waitedMs >= 60)
    assert.deepEqual(result.pending.map(p=>[p.type, p.url]).sort(), [['navigation', 'http://app.test/next'], ['xmlhttprequest', 'http://app.test/api/poll']])
})

test('requests that never count (rules 1-4) do not keep the tab busy', async ()=>{
    const loaded = loadBackground()
    const ignored = [
        {tabId: 8},                                                   //rule 1: another tab
        {tabId: -1},                                                  //rule 1: the browser itself
        {url: 'data:image/png;base64,AAAA', type: 'image'},           //rule 2: not a web request
        {url: 'moz-extension://abc/page.html', type: 'main_frame'},   //rule 2
        {url: 'http://cdn.elsewhere.test/lib.js', type: 'script'},    //rule 3: not a target host
        {url: 'http://odobot.test:7080/socket', type: 'xmlhttprequest'}, //rule 3: not a target host
        ...[...loaded.sandbox.PageActivity.EXCLUDED_TYPES].map(type=>({type}))  //rule 4: excluded types
    ]
    for(const fields of ignored){
        request(loaded.browser, fields)
    }
    assert.deepEqual([...loaded.sandbox.PageActivity.EXCLUDED_TYPES].sort(),
        ['beacon', 'csp_report', 'media', 'ping', 'speculative', 'websocket'])
    const result = await settle(loaded)
    assert.equal(result.cappedOut, false)
    assert.ok(result.waitedMs < 200, `waited ${result.waitedMs}`)
})

test('resource requests the charted filter skips still count, e.g. a GET script or image', async ()=>{
    for(const type of ['script', 'image', 'stylesheet', 'font', 'sub_frame', 'other']){
        const loaded = loadBackground()
        const resource = request(loaded.browser, {url: `http://app.test/static/${type}`, type, method: 'GET'})
        setTimeout(()=>resource.complete(), 60)
        const result = await settle(loaded)
        assert.equal(result.cappedOut, false, type)
        assert.ok(result.waitedMs >= 60, `${type}: waited ${result.waitedMs}`)
    }
})

test('with target host *, any host but OdoBot\'s own counts', async ()=>{
    const loaded = loadBackground({targetHost: '*'})
    request(loaded.browser, {url: 'http://odobot.test:7080/socket', type: 'xmlhttprequest'})
    const idle = await settle(loaded)
    assert.equal(idle.cappedOut, false)

    request(loaded.browser, {url: 'http://anything.test/api', type: 'xmlhttprequest'})
    const busy = await settle(loaded, {maxWaitMs: 60})
    assert.equal(busy.cappedOut, true)
})

test('a request or navigation older than 60 s no longer keeps the tab busy (rule 6)', async ()=>{
    const clock = {now: 1000000}
    const loaded = loadBackground({clock})
    request(loaded.browser, {url: 'http://app.test/api/lost', type: 'xmlhttprequest'})
    loaded.browser.webNavigation.onBeforeNavigate.fire({tabId: TAB, frameId: 0, url: 'http://app.test/lost'})
    clock.now += loaded.sandbox.PageActivity.STALE_AFTER_MS
    let settled = null
    loaded.sandbox.PageActivity.whenSettled(TAB, {settleMs: 0, maxWaitMs: 10000, pollMs: 5}).then(result=>{settled = result})
    await new Promise(resolve=>setTimeout(resolve, 50))
    assert.equal(settled?.cappedOut, false)
})

test('pageActivity.js leaves the NETWORK_EVENTs background.js packages unchanged', async ()=>{
    async function capture(withPageActivity){
        ids = 0
        const loaded = loadBackground({withPageActivity})
        const traffic = [
            {url: 'http://app.test/catalogsearch/result/?q=x', type: 'main_frame', method: 'GET'},
            {url: 'http://app.test/api/items', type: 'xmlhttprequest', method: 'GET'},
            {url: 'http://app.test/static/app.js', type: 'script', method: 'GET'},
            {url: 'http://app.test/static/logo.png', type: 'image', method: 'GET'},
            {url: 'http://app.test/review/delete', type: 'other', method: 'POST'},
            {url: 'http://elsewhere.test/api', type: 'xmlhttprequest', method: 'GET'}
        ]
        for(const fields of traffic){
            const r = request(loaded.browser, fields)
            await flush()
            loaded.browser.webRequest.onSendHeaders.fire(Object.assign({}, r.details, {requestHeaders: [{name: 'Accept', value: '*/*'}]}))
            await flush()
            loaded.browser.webRequest.onResponseStarted.fire(Object.assign({}, r.details, {responseHeaders: [{name: 'Content-Type', value: 'text/html'}]}))
            await flush()
            r.complete()
            await flush()
        }
        await flush()
        return loaded.packaged
    }
    const without = await capture(false)
    const withIt = await capture(true)
    assert.deepEqual(without.map(e=>e.url), [
        'http://app.test/catalogsearch/result/?q=x', 'http://app.test/api/items', 'http://app.test/review/delete'])
    assert.deepEqual(withIt, without)
})
