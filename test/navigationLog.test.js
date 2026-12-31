/**
 * scripts/navigationLog.js: every change of the address bar is reported, with whole addresses and its cause. The sequences
 * of browser events are those Firefox 156 was seen to send.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const {loadScript} = require('./sandbox')

const A = 'http://site/a?x=1#top'

function loadLog(){
    const event = ()=>{const listeners = []; return {addListener: l=>listeners.push(l), fire: d=>listeners.forEach(l=>l(d))}}
    const names = ['onBeforeNavigate', 'onCommitted', 'onCompleted', 'onErrorOccurred', 'onHistoryStateUpdated', 'onReferenceFragmentUpdated', 'onCreatedNavigationTarget']
    const nav = Object.fromEntries(names.map(name=>[name, event()]))
    const tabs = {onActivated: event(), onRemoved: event()}
    const reports = []
    const GuidanceConnector = {packageCustomEvent: (details, time)=>reports.push(Object.assign({time: time.getTime()}, details))}
    loadScript('navigationLog.js', {globals: {browser: {webNavigation: nav, tabs}, GuidanceConnector}})
    const at = (url, more = {})=>Object.assign({tabId: 1, frameId: 0, url, timeStamp: 1000, transitionType: 'link', transitionQualifiers: []}, more)
    const open = (url, more)=>{nav.onBeforeNavigate.fire(at(url, more)); nav.onCommitted.fire(at(url, more)); nav.onCompleted.fire(at(url, more))}
    return {nav, tabs, reports, at, open}
}

test('a load is reported with its addresses, cause and the browser\'s time', ()=>{
    const {nav, reports, at, open} = loadLog()
    open(A)
    nav.onBeforeNavigate.fire(at('http://site/post'))
    nav.onCommitted.fire(at('http://site/done', {timeStamp: 2000.4, transitionType: 'form_submit', transitionQualifiers: ['server_redirect']}))
    assert.equal(reports.length, 2)
    assert.equal(reports[0].from, null)
    assert.deepEqual({...reports[1]}, {time: 2000, name: 'NAVIGATION', kind: 'document', from: A, to: 'http://site/done', requestedUrl: 'http://site/post',
        transitionType: 'form_submit', transitionQualifiers: ['server_redirect'], tabId: 1, openerTabId: null})
})

test('changes without a load are reported, also if the address stays the same', ()=>{
    const {nav, reports, at, open} = loadLog()
    open(A)
    nav.onHistoryStateUpdated.fire(at('http://site/b'))
    nav.onReferenceFragmentUpdated.fire(at('http://site/b#end'))
    nav.onHistoryStateUpdated.fire(at('http://site/b#end'))
    open('http://site/b#end', {transitionType: 'reload'})
    assert.deepEqual(reports.slice(1).map(r=>[r.kind, r.from, r.to]), [
        ['history', A, 'http://site/b'], ['fragment', 'http://site/b', 'http://site/b#end'],
        ['history', 'http://site/b#end', 'http://site/b#end'], ['document', 'http://site/b#end', 'http://site/b#end']])
})

test('loads that lead to no new page, and frames, are not reported', ()=>{
    const {nav, reports, at, open} = loadLog()
    open(A)
    nav.onBeforeNavigate.fire(at('http://site/204'))
    nav.onErrorOccurred.fire(at('http://site/204'))
    nav.onBeforeNavigate.fire(at('http://site/download'))
    nav.onCompleted.fire(at('http://site/download'))
    open('http://site/frame', {frameId: 9})
    assert.equal(reports.length, 1)

    //Firefox commits a failed connection without onBeforeNavigate: the earlier requests don't stick to it.
    nav.onCommitted.fire(at('http://dead/'))
    assert.equal(reports[1].requestedUrl, null)
})

test('a new tab is reported with its opener once it has a page, and so is changing tabs', ()=>{
    const {nav, tabs, reports, at, open} = loadLog()
    open(A)
    nav.onCommitted.fire(at('about:blank', {tabId: 2}))
    nav.onCreatedNavigationTarget.fire({tabId: 2, sourceTabId: 1, url: 'http://site/b'})
    tabs.onActivated.fire({tabId: 2, previousTabId: 1})
    assert.equal(reports.length, 1)
    open('http://site/b', {tabId: 2})
    assert.deepEqual([reports[1].from, reports[1].to, reports[1].openerTabId], [null, 'http://site/b', 1])
    tabs.onActivated.fire({tabId: 1, previousTabId: 2})
    assert.deepEqual([reports[2].kind, reports[2].from, reports[2].to], ['tab', 'http://site/b', A])
})
