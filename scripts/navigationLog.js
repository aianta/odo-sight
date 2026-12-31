/**
 * navigationLog.js: tells OdoBot of every change of the address bar, as the browser itself reports it.
 *
 * OdoBot notices page changes by the address that comes with the events of a page (pageUrl, see main.js), and never acts on
 * these reports. They only go into the raw events, where OdoBot checks its own findings against them, and where later
 * rules for page changes find what they need: the whole addresses, and what caused the change.
 *
 * Each is a NAVIGATION custom event, with the time the browser gives:
 *   kind                  'document' (a page was loaded, or came back from the cache), 'history' (pushState, replaceState,
 *                         or back and forward between those), 'fragment' (only the part after # changed), or 'tab' (another
 *                         tab became the active one).
 *   from, to              the addresses, as they are. They are the same after a reload. from is null in a new tab. For
 *                         'tab', they are those of the two tabs, and from is null if the previous one had no web page.
 *   requestedUrl          for 'document', the address that was asked for, before any redirects. Null if unknown.
 *   transitionType,       the browser's reasons, such as link, form_submit or reload, and server_redirect or forward_back.
 *   transitionQualifiers  Null for 'tab'.
 *   tabId, openerTabId    the tab, and the one it was opened from, or null.
 *
 * Only web pages (http, https) in the tab itself count, not those in its frames.
 */
var NavigationLog = (function(){

    /** tabId -> the address of its last web page. */
    const urls = new Map()
    /** tabId -> the address the pending load asked for. */
    const requested = new Map()
    /** tabId -> the tab it was opened from. */
    const openers = new Map()

    function report(kind, tabId, from, to, time, details = {}){
        GuidanceConnector.packageCustomEvent({
            name: 'NAVIGATION',
            kind: kind,
            from: from ?? null,
            to: to,
            requestedUrl: details.requestedUrl ?? null,
            transitionType: details.transitionType ?? null,
            transitionQualifiers: details.transitionQualifiers ?? null,
            tabId: tabId,
            openerTabId: openers.get(tabId) ?? null
        }, new Date(time))
    }

    function onNavigated(kind){
        return (details)=>{
            if(details.frameId !== 0){
                return
            }
            const requestedUrl = kind === 'document'? requested.get(details.tabId) : null
            if(kind === 'document'){
                requested.delete(details.tabId)
            }
            if(!/^https?:/i.test(details.url)){
                return
            }
            const from = urls.get(details.tabId)
            urls.set(details.tabId, details.url)
            report(kind, details.tabId, from, details.url, details.timeStamp, Object.assign({}, details, {requestedUrl: requestedUrl}))
        }
    }

    browser.webNavigation.onCommitted.addListener(onNavigated('document'))
    browser.webNavigation.onHistoryStateUpdated.addListener(onNavigated('history'))
    browser.webNavigation.onReferenceFragmentUpdated.addListener(onNavigated('fragment'))

    browser.webNavigation.onBeforeNavigate.addListener(details=>{
        if(details.frameId === 0){
            requested.set(details.tabId, details.url)
        }
    })
    //A load can end without a new page: it was stopped, had no content, or was a download.
    const forgetRequested = details=>{
        if(details.frameId === 0){
            requested.delete(details.tabId)
        }
    }
    browser.webNavigation.onErrorOccurred.addListener(forgetRequested)
    browser.webNavigation.onCompleted.addListener(forgetRequested)

    browser.webNavigation.onCreatedNavigationTarget.addListener(details=>openers.set(details.tabId, details.sourceTabId))
    //A tab without a web page yet is reported once it has one.
    browser.tabs.onActivated.addListener(({tabId, previousTabId})=>{
        if(urls.has(tabId)){
            report('tab', tabId, urls.get(previousTabId), urls.get(tabId), Date.now())
        }
    })
    browser.tabs.onRemoved.addListener(tabId=>{
        urls.delete(tabId)
        requested.delete(tabId)
        openers.delete(tabId)
    })
})();
