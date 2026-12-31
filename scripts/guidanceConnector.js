/*
    Dispatcher component from LogUI Client, hacked apart by Alexandru Ianta for use in odo-sight.
    The Local Dispatcher stores events locally in the extension's storage. It is used for passive recording 
    of recent user interaction events that are later used to locate the user in the odo-bot application model when 
    the user asks for help.  


    Original header comment below:
------------------------------------------------------------
    LogUI Client Library
    WebSocket-based Dispatcher

    A WebSocket-based dispatcher that communicates with a LogUI server implementation.

    @module: WebSocket-based Dispatcher
    @author: David Maxwell
    @date: 2021-03-08
*/


var GuidanceConnector = (function() {
    var _public = {};
    var _isActive = false;
    var _cacheSize = 2500 // The maximum number of stored events that can be in the cache before flushing.
    var _libraryLoadTimestamp = null;  // The time at which the dispatcher loads -- for measuring the beginning of a session more accurately.
    var _sessionID = null;
    var _sessionStartTimestamp = null;
    var _libraryStartTimestamp = null;
    var _cache = [];
    var _transmit = false;
    var _seq = 0; //The number of the next event sent to OdoBot. OdoBot detects lost events by gaps in these numbers.

    /**
     * For diagnostics: what reached the background from content scripts, and what became of it here. An event whose
     * session isn't the background's is dropped without a word, and one that arrives while not transmitting is cached;
     * both are counted.
     */
    var _stats = {
        fromContent: {count: 0, lastAt: null, byType: {}},
        transmitted: 0,
        cached: 0,
        wrongSession: 0,
        lastWrongSessionId: null,
        eventsSent: 0,
        lastSentAt: null
    }


    _public.dispatcherType = 'guidance';

    /**
     * Captures the visible part of the active tab of the current window.
     * @returns {Promise<{screenshot: string, url: string}>} the screenshot as a base64 encoded PNG, and the tab's url as shown in the
     * address bar.
     */
    var _captureActiveTab = async function(){
        const currentWindow = await browser.windows.getCurrent({populate: true})
        const imageUrl = await browser.tabs.captureVisibleTab(currentWindow.id, {format: 'png'})
        const imageBytes = await fetch(imageUrl).then(response=>response.arrayBuffer())
        const activeTab = currentWindow.tabs.find(tab=>tab.active)
        return {
            screenshot: new Uint8Array(imageBytes).toBase64(),
            url: activeTab?.url
        }
    }

    /**
     * Observes the active tab of the current window: captures it and takes its page's DOM snapshot at the same time, so
     * the two show the same moment.
     * @returns {Promise<{screenshot: string, url: string, domSnapshot: string|null, diagnostics: object}>} as
     * _captureActiveTab, the page's DOM snapshot, a JSON string of {outerHTML, outerText}, or null if the page couldn't
     * give one, and OdoX's diagnostics for that tab (see _public.diagnostics), taken at the same time. The diagnostics say
     * whether the observed page logs events at all: a page whose LogUI never started sends none, so an observation is
     * the only thing that can carry the report. A healthy page answers at once; one whose scripts are dead delays the
     * observation by at most the diagnostics' own timeouts (1.5 s for the page, 2.5 s for the content script).
     */
    var _observeActiveTab = async function(){
        const currentWindow = await browser.windows.getCurrent({populate: true})
        const activeTab = currentWindow.tabs.find(tab=>tab.active)
        const domSnapshot = activeTab === undefined? Promise.resolve(null) :
            browser.tabs.sendMessage(activeTab.id, {type: 'GET_DOM_SNAPSHOT'}, {frameId: 0})
                .then(reply=>reply?.domSnapshot ?? null)
                .catch(err=>{
                    console.error("[guidanceConnector.js] Failed to take the page's DOM snapshot, observing without one", err)
                    return null
                })
        const diagnostics = _public.diagnostics(activeTab)
            .catch(err=>({error: String(err?.message ?? err)}))
        const imageUrl = await browser.tabs.captureVisibleTab(currentWindow.id, {format: 'png'})
        const imageBytes = await fetch(imageUrl).then(response=>response.arrayBuffer())
        return {
            screenshot: new Uint8Array(imageBytes).toBase64(),
            url: activeTab?.url,
            domSnapshot: await domSnapshot,
            diagnostics: await diagnostics
        }
    }

    /**
     * Waits until the active tab of the current window has settled, see pageActivity.js.
     * @param {{settleMs?: number, settleMaxMs?: number}} request the GET_SCREENSHOT request, which may set the timing.
     * @returns {Promise<{waitedMs: number, cappedOut: boolean, pending: Array}|null>} PageActivity.whenSettled's result, or
     * null if there is no PageActivity or it failed, so the tab is observed without waiting.
     */
    var _settleActiveTab = async function(request){
        try{
            if(typeof PageActivity === 'undefined'){
                console.warn("[guidanceConnector.js] PageActivity is not loaded, observing without waiting for the page to settle")
                return null
            }
            const currentWindow = await browser.windows.getCurrent({populate: true})
            const activeTab = currentWindow.tabs.find(tab=>tab.active)
            if(activeTab === undefined){
                return null
            }
            const settle = await PageActivity.whenSettled(activeTab.id, {settleMs: request?.settleMs, maxWaitMs: request?.settleMaxMs})
            if(settle.cappedOut){
                console.warn("[guidanceConnector.js] The page was still busy after", settle.waitedMs, "ms, observing it anyway", settle.pending)
            }
            return settle
        }catch(err){
            console.error("[guidanceConnector.js] Failed to wait for the page to settle, observing without waiting", err)
            return null
        }
    }

    /**
     * Whether an event gets a screenshot: interaction events, and TinyMCE edits, which LogUI sends as INPUT_CHANGE custom events.
     */
    var _hasScreenshot = function(objectToSend){
        if(objectToSend.eventType === 'interactionEvent'){
            return true
        }
        const details = objectToSend.eventDetails
        return objectToSend.eventType === 'customEvent' && details?.name === 'INPUT_CHANGE' && details?.source === 'tinyMCE'
    }

    /**
     * The 'event' channel of OdoX's socket to OdoBot, see odoBotSocket.js.
     */
    var eventChannel = {
        sendEvent: async function(event){
            const pathsRequestId = await stateManager.activePathsRequestId()
            _stats.eventsSent++
            _stats.lastSentAt = Date.now()
            //Numbered as it is sent, so the numbers follow the order OdoBot receives events in.
            OdoBotSocket.send('event', 'EVENT', {
                seq: _seq++,
                pathsRequestId: pathsRequestId,
                event: event
            })
        },
        onMessage: async function(data){
            console.log(`[guidanceConnector.js] Event channel got ${data.type}`)
            switch(data.type){
                case "GET_SCREENSHOT":

                    //OdoBot asks for a screenshot once OdoX has sent no event for a while after an uncharted step, and
                    //gets the page's DOM snapshot with it. A slow load sends no event until it completes, so first wait
                    //until the active tab has settled: no top-frame navigation pending and no relevant request in
                    //flight, then idle for settleMs, at most settleMaxMs (see pageActivity.js for what counts). The
                    //reply's `settle` says how long that took ({waitedMs, cappedOut, pending}); it is null when
                    //PageActivity is missing or failed, in which case the tab is captured at once.
                    _settleActiveTab(data)
                        .then(settle=>_observeActiveTab().then(observation=>Object.assign(observation, {settle: settle})))
                        .then(({screenshot, url, domSnapshot, diagnostics, settle})=>{
                            OdoBotSocket.reply(data, 'SCREENSHOT', {
                                screenshot: screenshot,
                                userLocation: url,
                                domSnapshot: domSnapshot,
                                diagnostics: diagnostics,
                                settle: settle
                            })
                        })
                        .catch(err=>console.error("[guidanceConnector.js] Failed to capture a screenshot", err))


                    break;
                case "PATH_COMPLETE":

                    await stateManager.shouldTransmit(false)
                    await stateManager.clearActivePathsRequestId()

                    OdoBotSocket.reply(data, 'PATH_COMPLETE_ACK')

                    break
                case "START_TRANSMISSION":
                    /**
                     * To allow the server to initiate requests we need to be able to set the activePathsRequestId from
                     * a server given value. This has to happen before any event is sent, since sending an event reads it.
                     */
                    if(!await stateManager.exists('activePathsRequestId')){
                        await stateManager.activePathsRequestId(data['pathsRequestId'])
                    }

                    /**
                     * The first event the server receives after transmission starts is an Observation of the page. The tab is
                     * captured first. Then queueing the Observation, clearing the cache and switching transmission on happen in
                     * one synchronous step, so no event is sent ahead of the Observation.
                     */
                    const observation = await _observeActiveTab()
                        .then(({screenshot, url, domSnapshot, diagnostics})=>_public.packageObservation(url, screenshot, domSnapshot, diagnostics))
                        .catch(err=>{
                            console.error("[guidanceConnector.js] Failed to capture the tab for the Observation", err)
                            return _public.packageObservation(undefined, undefined, undefined)
                        })
                    _seq = 0 //The events of a transmission are numbered from 0, starting with the Observation.
                    const observationSent = eventChannel.sendEvent(observation)
                        .catch(err=>console.error("[guidanceConnector.js] Failed to send the Observation", err))
                    _cache = [] //Events recorded before transmission started are not sent.
                    _transmit = true
                    await stateManager.shouldTransmit(true)

                    const startedPathsRequestId = await stateManager.activePathsRequestId()

                    await observationSent

                    console.log("Sending transmission started confirmation!")

                    OdoBotSocket.reply(data, 'TRANSMISSION_STARTED', {pathsRequestId: startedPathsRequestId})
                    break
                case "GET_DIAGNOSTICS":
                    _public.diagnostics()
                        .then(report=>OdoBotSocket.reply(data, 'DIAGNOSTICS', report))
                        .catch(err=>{
                            console.error("[guidanceConnector.js] Failed to gather diagnostics", err)
                            OdoBotSocket.reply(data, 'DIAGNOSTICS', {error: String(err?.message ?? err)})
                        })
                    break
                case "STOP_TRANSMISSION":
                    _transmit = false
                    await stateManager.shouldTransmit(false)

                    OdoBotSocket.reply(data, 'TRANSMISSION_STOPPED', {pathsRequestId: await stateManager.activePathsRequestId()})
                    break
            }

        }
    }


    _public.init = function() {
        _cache = [];
        _isActive = true;

        const sessionData = {
            sessionID: crypto.randomUUID(),
            fresh: true,
            sessionStartTimestamp: Date.now(),
            libraryStartTimestamp: Date.now()
        }
        

        _sessionID = sessionData.sessionID;

        return stateManager.sessionId(sessionData.sessionID)
        .then(_=>stateManager.sessionData(sessionData)
        .then(_=>stateManager.sessionReady(true)))
        .then(_=>console.log(`Session data set up! ${sessionData}`))
        
    };

    _public.stop = async function() {
        _cache = [];
        _isActive = false;
        _sessionID = null;
        
    };

    _public.isActive = function() {
        return _isActive !== null && _isActive
    };

    _public.sendObject = function(objectToSend) {
        console.log('got send object')

        if(objectToSend.sessionID === _sessionID){

            if(_transmit){
                _stats.transmitted++
                
                //Capture a screenshot for interaction events and TinyMCE edits.
                if(_hasScreenshot(objectToSend)){
                    _captureActiveTab()
                    .then(({screenshot})=>{
                        objectToSend.eventDetails.screenshot = screenshot
                    })
                    .catch(err=>console.error("[guidanceConnector.js] Failed to capture a screenshot, sending the event without one", err))
                    .then(()=>eventChannel.sendEvent(objectToSend))
                }else{
                    eventChannel.sendEvent(objectToSend)
                }

                
            }else{
                _stats.cached++
                _cache.push(objectToSend);
                console.log("cache size: ", _cache.length)

                if (_cache.length >= _cacheSize) {
                    _cache.shift()
                }
            }

            return;
        }
      


        //An event of another session, e.g. a page whose LogUI started before this session: dropped, but counted.
        _stats.wrongSession++
        _stats.lastWrongSessionId = objectToSend.sessionID ?? null

        //throw Error('You cannot send a message when LogUI is not active.');
    };

    var _getMessageObject = function(messageType, payload) {
        return {
            sender: 'logUIClient',
            type: messageType,
            payload: payload,
        };
    };
    

    /**
     * Count an event a content script relayed to the background, see background.js.
     */
    _public.noteFromContent = function(payload){
        const stats = _stats.fromContent
        stats.count++
        stats.lastAt = Date.now()
        const type = `${payload?.eventType}/${payload?.eventDetails?.name ?? payload?.eventDetails?.type ?? ''}`
        stats.byType[type] = (stats.byType[type] ?? 0) + 1
    }

    /**
     * The app's tab: the active tab of the current window, unless that is one of OdoX's own pages (its controls), in
     * which case the last web page tab.
     */
    var _appTab = async function(){
        const currentWindow = await browser.windows.getCurrent({populate: true})
        const tabs = currentWindow.tabs ?? []
        const isWebPage = tab=>/^https?:/.test(tab?.url ?? '')
        const active = tabs.find(tab=>tab.active)
        return isWebPage(active)? active : tabs.filter(isWebPage).pop()
    }

    /**
     * OdoX's diagnostics, for OdoBot's Trajectory Debugger: the background's state, and the content script's and page's,
     * which the app tab's content script reports. A content script that doesn't answer is reported as unreachable.
     * @param observedTab the tab to report on, for the diagnostics of an observation. Left out, the app tab is used.
     */
    _public.diagnostics = async function(observedTab){
        const socket = OdoBotSocket.diagnostics? OdoBotSocket.diagnostics() : {state: OdoBotSocket.isOpen()? 'open' : 'closed'}
        const background = {
            socket: socket,
            transmitting: _transmit,
            active: _isActive,
            sessionId: _sessionID,
            pathsRequestId: await stateManager.activePathsRequestId().catch(()=>null),
            eventsSent: _stats.eventsSent,
            lastSeq: _seq - 1,
            lastSentAt: _stats.lastSentAt,
            outbox: socket.outbox ?? null,
            dropped: socket.dropped ?? null,
            fromContent: _stats.fromContent,
            transmitted: _stats.transmitted,
            cached: _stats.cached,
            wrongSession: _stats.wrongSession,
            lastWrongSessionId: _stats.lastWrongSessionId
        }

        let content
        try{
            const tab = observedTab ?? await _appTab()
            if(tab === undefined){
                content = {reachable: false, error: 'No web page is open'}
            }else{
                const timeout = new Promise(resolve=>setTimeout(()=>resolve({reachable: false, error: 'The content script did not answer within 2500 ms'}), 2500))
                content = await Promise.race([
                    browser.tabs.sendMessage(tab.id, {type: 'GET_DIAGNOSTICS'}, {frameId: 0})
                        .then(reply=>reply ?? {reachable: false, error: 'The content script gave no answer'}),
                    timeout
                ])
                content.tabUrl = tab.url
            }
        }catch(err){
            content = {reachable: false, error: String(err?.message ?? err)}
        }

        return {
            version: browser.runtime?.getManifest ? browser.runtime.getManifest().version : null,
            background: background,
            content: content
        }
    }

    /**
     * @param {Date} time when it happened, if that wasn't just now.
     */
    _public.packageCustomEvent = function(eventDetails, time){
        let packageObject = _public.getBasicPackageObject()
        if(time !== undefined){
            packageObject.timestamps.eventTimestamp = time
        }

        packageObject.eventType = 'customEvent'
        packageObject.eventDetails = eventDetails
        _public.sendObject(packageObject)
    }

    /**
     * The Observation that tells the server what the page looked like when transmission started. OdoBot makes the observations of
     * uncharted steps itself, from GET_SCREENSHOT.
     * @param userLocation the url in the address bar.
     * @param screenshot a base64 encoded PNG of the visible part of the page.
     * @param domSnapshot the page's DOM snapshot, a JSON string of {outerHTML, outerText}, taken with the screenshot.
     * @param diagnostics OdoX's diagnostics for the observed tab, taken with the screenshot.
     */
    _public.packageObservation = function(userLocation, screenshot, domSnapshot, diagnostics){
        let packageObject = _public.getBasicPackageObject()

        packageObject.eventType = 'customEvent'
        packageObject.eventDetails = {
            name: 'OBSERVATION',
            trigger: 'START_TRANSMISSION',
            userLocation: userLocation,
            screenshot: screenshot,
            domSnapshot: domSnapshot,
            diagnostics: diagnostics
        }

        return packageObject
    }

    _public.getBasicPackageObject = function(){
        let currentTimestamp = new Date();
        let sessionStartTimestamp = _sessionStartTimestamp
        let libraryStartTimestamp = _libraryStartTimestamp
        
        return {
            eventType: null,
            eventDetails: {},
            sessionID: _sessionID,
            timestamps: {
                eventTimestamp: currentTimestamp,
                sinceSessionStartMillis: currentTimestamp - sessionStartTimestamp,
                sinceLogUILoadMillis: currentTimestamp - libraryStartTimestamp,
            }
            //applicationSpecificData: Config.applicationSpecificData.get(), TODO - consider supporting this feature in the future.
        }
    }

    _public.handleStateChange = function(changes){

        if('shouldRecord' in changes && changes['shouldRecord'].newValue){
            _public.init()
        
        }

        if('shouldTransmit' in changes && changes['shouldTransmit'].newValue){
            _transmit = true
        }

        
        if('shouldTransmit' in changes && !changes['shouldTransmit'].newValue){
            _transmit = false
        }

    }

    OdoBotSocket.on('event', eventChannel.onMessage)

    return _public;
})();


browser.storage.local.onChanged.addListener(GuidanceConnector.handleStateChange)

