/**
 * pageActivity.js: knows when a tab is still loading, so an uncharted step's observation shows the page the step led to.
 *
 * OdoBot asks for each uncharted step's observation with GET_SCREENSHOT once OdoX has sent no event for a while (its
 * quiet period, UnchartedStepObserver). That alone misses slow loads: OdoX sends a NETWORK_EVENT only when a request
 * completes, so while a slow request is in flight the page looks quiet and the screenshot shows the old page (e.g. a
 * Magento search taking 3-4 s). So guidanceConnector.js answers GET_SCREENSHOT only once PageActivity.whenSettled says
 * the observed tab has settled.
 *
 * BUSY. The observed tab is busy while either holds:
 *   - a top-frame navigation of the tab is pending: webNavigation.onBeforeNavigate (frameId 0) has fired, and neither
 *     onCompleted nor onErrorOccurred (frameId 0) has yet. onCompleted fires on the page's load event, so this also
 *     covers the images, stylesheets and scripts of the new page;
 *   - a RELEVANT REQUEST is in flight.
 *
 * RELEVANT REQUEST. A request keeps the observed tab busy only if all of these hold:
 *   1. It belongs to the observed tab: its tabId is the tab being screenshotted (the active tab). Requests of other
 *      tabs, and the browser's own (tabId -1: telemetry, updates, service workers), never count.
 *   2. It is a web request: its URL is http:// or https:// (not data:, blob:, moz-extension:, ...).
 *   3. It goes to the application: it passes matchesTargetHost(record, targetHost, ownHosts) from background.js, the
 *      same check the charted NETWORK_EVENTs use: its URL contains one of the configured target hosts, or, with the
 *      target host '*', any host but OdoBot's own (guidance host, LogUI host, endpoint, OdoSight support host).
 *   4. Its resource type could change what the page shows: any method, any webRequest type except EXCLUDED_TYPES
 *      (websocket, media, beacon, ping, csp_report, speculative; see there for why). So main_frame, sub_frame,
 *      xmlhttprequest (fetch() included), script, stylesheet, image, imageset, font, object, xslt, web_manifest and
 *      other all count.
 *   5. It is in flight: onBeforeRequest has fired, and neither onCompleted nor onErrorOccurred yet. A redirect keeps its
 *      requestId, so it counts as the same request until its final completion.
 *   6. It is not stale: it started less than STALE_AFTER_MS (60 s) ago.
 * Rules 2 and 4 are applied when a request starts, rules 1, 3 and 6 when waiting.
 *
 * NOT THE CHARTED NETWORK FILTER. Which requests become charted NETWORK_EVENTs is decided in background.js, and is
 * neither used nor changed here:
 *
 *                       charted NETWORK_EVENT (background.js)      relevant request (here, waiting only)
 *   tab                 any tab                                    the observed tab only
 *   host                matchesTargetHost                          matchesTargetHost (the same check)
 *   type and method     main_frame or xmlhttprequest, or non-GET   any, but EXCLUDED_TYPES
 *   recorded            on completion, with headers and body       start and end only, nothing is sent to OdoBot
 *
 * The broader type set is deliberate: resources still loading change the screenshot, but they are not interactions
 * with the application, so they stay out of the charted trajectory.
 *
 * This script only listens. Its webRequest listeners are not blocking and filter no responses, it keeps its own map,
 * and it sends nothing to OdoBot, so it cannot change what background.js captures.
 */
var PageActivity = (function(){

    /**
     * Request types that never keep a tab busy (rule 4).
     */
    const EXCLUDED_TYPES = new Set([
        'websocket',    //stays open for as long as the page lives
        'media',        //audio and video stream for as long as they play
        'beacon',       //navigator.sendBeacon: fire-and-forget analytics, the page never waits on it
        'ping',         //<a ping>: fire-and-forget
        'csp_report',   //fire-and-forget violation reports
        'speculative'   //a speculative pre-connection, not a request the page waits on
    ])

    /**
     * A request or navigation older than this no longer keeps a tab busy (rule 6): a missing completion event must not
     * hold every later observation up to the cap. Entries this old are also forgotten.
     */
    const STALE_AFTER_MS = 60000

    const DEFAULT_SETTLE_MS = 500
    const DEFAULT_MAX_WAIT_MS = 30000
    const DEFAULT_POLL_MS = 100
    const MAX_PENDING_REPORTED = 10

    /** requestId -> {tabId, url, type, startedAt}, for requests passing rules 2 and 4. */
    const requests = new Map()
    /** tabId -> {url, startedAt}, the tab's pending top-frame navigation. */
    const navigations = new Map()

    function isWebUrl(url){
        return typeof url === 'string' && /^https?:\/\//i.test(url)
    }

    function onRequestStarted(details){
        //Rules 2 and 4; a redirect calls this again with the same requestId and keeps the first entry.
        if(!isWebUrl(details.url) || EXCLUDED_TYPES.has(details.type) || requests.has(details.requestId)){
            return
        }
        requests.set(details.requestId, {tabId: details.tabId, url: details.url, type: details.type, startedAt: Date.now()})
    }

    function onRequestEnded(details){
        requests.delete(details.requestId)
    }

    function onNavigationStarted(details){
        if(details.frameId === 0){
            navigations.set(details.tabId, {url: details.url, startedAt: Date.now()})
        }
    }

    function onNavigationEnded(details){
        if(details.frameId === 0){
            navigations.delete(details.tabId)
        }
    }

    browser.webRequest.onBeforeRequest.addListener(onRequestStarted, {urls: ['<all_urls>']})
    browser.webRequest.onCompleted.addListener(onRequestEnded, {urls: ['<all_urls>']})
    browser.webRequest.onErrorOccurred.addListener(onRequestEnded, {urls: ['<all_urls>']})
    browser.webNavigation.onBeforeNavigate.addListener(onNavigationStarted)
    browser.webNavigation.onCompleted.addListener(onNavigationEnded)
    browser.webNavigation.onErrorOccurred.addListener(onNavigationEnded)

    /**
     * Forget entries older than STALE_AFTER_MS (rule 6).
     */
    function forgetStale(now){
        for(const [id, request] of requests){
            if(now - request.startedAt >= STALE_AFTER_MS){
                requests.delete(id)
            }
        }
        for(const [tabId, navigation] of navigations){
            if(now - navigation.startedAt >= STALE_AFTER_MS){
                navigations.delete(tabId)
            }
        }
    }

    /**
     * The target-host settings matchesTargetHost needs (rule 3), read once per wait. Without background.js's helpers
     * (never in OdoX, only in a partial setup) every web request of the tab counts.
     */
    async function hostRule(){
        if(typeof networkCaptureState !== 'function' || typeof matchesTargetHost !== 'function'){
            return ()=>true
        }
        const state = await networkCaptureState()
        return record=>matchesTargetHost(record, state.targetHost, state.ownHosts)
    }

    /**
     * What keeps the tab busy now: its pending navigation and its relevant requests in flight (rules 1, 3, 5, 6).
     */
    function busyWith(tabId, toApplication, now){
        forgetStale(now)
        const pending = []
        const navigation = navigations.get(tabId)
        if(navigation){
            pending.push({url: navigation.url, type: 'navigation', ageMs: now - navigation.startedAt})
        }
        for(const request of requests.values()){
            if(request.tabId === tabId && toApplication(request)){
                pending.push({url: request.url, type: request.type, ageMs: now - request.startedAt})
            }
        }
        return pending
    }

    /**
     * Wait until a tab has settled: nothing has kept it busy (see the top of this file) for settleMs, or maxWaitMs has
     * passed. Checked every pollMs.
     * @param {number} tabId the tab about to be observed.
     * @param {{settleMs?: number, maxWaitMs?: number, pollMs?: number}} options settleMs: how long the tab must stay idle
     * (default 500); maxWaitMs: when to stop waiting even if the tab is still busy (default 30000, as OdoBot
     * sends; keep it below OdoBot's screenshot reply timeout, 60 s); pollMs: how often to check (default 100).
     * @returns {Promise<{waitedMs: number, cappedOut: boolean, pending: Array<{url: string, type: string, ageMs: number}>}>}
     * waitedMs: how long it waited; cappedOut: whether it stopped at maxWaitMs with the tab still busy; pending: what
     * still kept it busy then (at most 10; empty unless cappedOut). type is a webRequest type, or 'navigation'.
     */
    async function whenSettled(tabId, {settleMs, maxWaitMs, pollMs} = {}){
        settleMs = Number.isFinite(settleMs) && settleMs >= 0 ? settleMs : DEFAULT_SETTLE_MS
        maxWaitMs = Number.isFinite(maxWaitMs) && maxWaitMs >= 0 ? maxWaitMs : DEFAULT_MAX_WAIT_MS
        pollMs = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : DEFAULT_POLL_MS

        const start = Date.now()
        const toApplication = await hostRule()
        let idleSince = null

        return new Promise(resolve=>{
            const check = ()=>{
                const now = Date.now()
                const pending = busyWith(tabId, toApplication, now)
                if(pending.length === 0){
                    idleSince = idleSince ?? now
                    if(now - idleSince >= settleMs){
                        resolve({waitedMs: now - start, cappedOut: false, pending: []})
                        return
                    }
                }else{
                    idleSince = null
                }
                if(now - start >= maxWaitMs){
                    resolve({waitedMs: now - start, cappedOut: pending.length > 0, pending: pending.slice(0, MAX_PENDING_REPORTED)})
                    return
                }
                setTimeout(check, pollMs)
            }
            check()
        })
    }

    return {
        whenSettled: whenSettled,
        EXCLUDED_TYPES: EXCLUDED_TYPES,
        STALE_AFTER_MS: STALE_AFTER_MS
    }
})();
