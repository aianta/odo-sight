/**
 * scripts/main.js, the content script, and how it talks to the page: by CustomEvent, copied for the other side, in order.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const {flush} = require('./sandbox')

/**
 * Load main.js into a tab that records.
 * @returns toPage, every message the page got; fromPage(message), which sends one as a page script; toBackground, what was
 * relayed; bundleLoaded(), logui.bundle.js's load event; storageChanged(changes); copied, what cloneInto was used on.
 */
function loadMain(){
    const listeners = {}
    const toPage = []
    const toBackground = []
    const copied = []
    const storage = []
    const scripts = []
    class CustomEvent { constructor(type, {detail} = {}){ this.type = type; this.detail = detail } }
    const window = {
        location: {href: 'http://site/', origin: 'http://site'},
        addEventListener: (type, listener)=>{(listeners[type] ??= []).push(listener)},
        removeEventListener: (type, listener)=>{listeners[type] = (listeners[type] ?? []).filter(l=>l !== listener)},
        dispatchEvent: event=>{
            if(event.type === 'odox:to-page'){
                toPage.push(event.detail)
            }
            ;[...(listeners[event.type] ?? [])].forEach(listener=>listener(event))
        }
    }
    const sandbox = {
        window, CustomEvent, console: {log(){}, error(){}}, setTimeout, clearTimeout,
        cloneInto: (value, target)=>{copied.push({value, target}); return structuredClone(value)},
        document: {
            head: {prepend(){}},
            createElement: ()=>{const script = {addEventListener(){}, remove(){}, isConnected: true}; scripts.push(script); return script}
        },
        stateManager: {
            shouldRecord: async ()=>true, shouldTrace: async ()=>false, sessionReady: async ()=>true, guidanceMode: async ()=>false,
            logUIConfig: async ()=>({odoSettings: {}}), sessionData: async data=>data ?? {sessionID: 's', fresh: true}
        },
        browser: {
            runtime: {getURL: url=>url, sendMessage: async message=>{toBackground.push(message)}, onMessage: {addListener(){}}},
            storage: {local: {onChanged: {addListener: listener=>storage.push(listener)}}}
        }
    }
    vm.createContext(sandbox)
    const file = path.join(__dirname, '..', 'scripts', 'main.js')
    vm.runInContext(fs.readFileSync(file, 'utf8'), sandbox, {filename: file})
    return {
        window, toPage, toBackground, copied, listeners,
        fromPage: message=>window.dispatchEvent(new CustomEvent('odox:from-page', {detail: message})),
        bundleLoaded: ()=>scripts.find(script=>script.src?.includes('logui')).onload.call({remove(){}}),
        storageChanged: changes=>storage.forEach(listener=>listener(changes))
    }
}

const starts = tab=>tab.toPage.filter(message=>message.type === 'START_LOGUI')

test('LogUI is started as part of the page load when its bundle has loaded', async ()=>{
    const tab = loadMain()
    tab.bundleLoaded()
    await flush()
    assert.equal(starts(tab).length, 1)
    assert.equal(starts(tab)[0].pageLoad, true)
    assert.equal(starts(tab)[0].config.odoSettings.captureSetContent, true)
    assert.equal(tab.copied.at(-1).target, tab.window, 'the page gets a copy it may read')
})

test('LogUI that starts because recording started on an open page isn\'t part of a page load', async ()=>{
    const tab = loadMain()
    tab.storageChanged({sessionReady: {newValue: true}})
    await flush()
    assert.equal(starts(tab).length, 1)
    assert.equal(starts(tab)[0].pageLoad, false)
})

test('events of the page are relayed at once and in order', ()=>{
    const tab = loadMain()
    for(const n of [1, 2, 3]){
        tab.fromPage({origin: 'logui.bundle.js', type: 'LOGUI_EVENT', payload: {n}})
        assert.equal(tab.toBackground.length, n, 'without waiting')
    }
    assert.deepEqual(tab.toBackground.map(message=>message.payload.n), [1, 2, 3])
})

test('events carry the address of the page they happened on', ()=>{
    const tab = loadMain()
    const send = ()=>tab.fromPage({origin: 'logui.bundle.js', type: 'LOGUI_EVENT', payload: {eventDetails: {name: 'ELEMENT_CLICK'}}})
    send()
    tab.window.location.href = 'http://site/next?q=1#end'
    send()
    assert.deepEqual(tab.toBackground.map(message=>message.payload.eventDetails.pageUrl), ['http://site/', 'http://site/next?q=1#end'])
})

test('window messages are no longer listened to', ()=>{
    assert.equal(loadMain().listeners.message, undefined)
})

test('LogUI gets the session\'s details when it asks for them', async ()=>{
    const tab = loadMain()
    tab.fromPage({origin: 'logui.bundle.js', type: 'GET_SESSION_INFO'})
    await flush()
    assert.equal(tab.toPage.find(message=>message.type === 'SESSION_INFO').sessionData.sessionID, 's')
})
