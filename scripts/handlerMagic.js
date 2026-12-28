

/**
 * Event Listener Hijack for accurate cause-effect logging. 
 * Key concept: Need to make sure logging event handlers fire BEFORE any dom changes take place to get an accurate picture of the DOM at event time.
 * 
 * See relevant stack overflow threads:
 * https://stackoverflow.com/questions/446892/how-to-find-event-listeners-on-a-dom-node-in-javascript-or-in-debugging/6434924#6434924
 * https://stackoverflow.com/questions/77434759/hijacking-addeventlistener-results-in-too-much-recursion-when-adding-a-react-inv/77439399#77439399
 */


if(!Node.prototype.realAddEventListener){ //Deeply important, see 2nd stackoverflow post.
    Node.prototype.realAddEventListener = Node.prototype.addEventListener
}

Node.prototype.addEventListener = function(a,b,c){
    //console.log('modified addEventListenerInvoked!')
    //console.log(this)
    
    this.realAddEventListener(a,b,c)
    
    if(!this.lastListenerInfo){
        this.lastListenerInfo = new Array()
    };
    this.lastListenerInfo.push({a:a, b:b, c:c})

    let logUIIndex = this.lastListenerInfo.findIndex(listener=>listener.b.toString().startsWith('function (browserEvent) {'))

    let logUIListener = this.lastListenerInfo[logUIIndex]

    if(logUIIndex !== -1 || logUIIndex === 0){
        let newLastListenerInfo = []
        //If we do have a LogUI handler here that's not already in first place. Let's ensure it executes first by:
        //removing all other listeners, adding the logUI listener, then adding the other listeners back.

        let otherListeners = this.lastListenerInfo.filter(listener=>!listener.b.toString().startsWith('function (browserEvent) {'))
        for (let listener of otherListeners){
          this.removeEventListener(listener.a, listener.b, listener.c)
        }
        this.realAddEventListener(logUIListener.a, logUIListener.b, logUIListener.c)
        newLastListenerInfo.push({a:logUIListener.a, b:logUIListener.b, c:logUIListener.c})
        
        for (let listener of otherListeners){
          this.realAddEventListener(listener.a, listener.b, listener.c)
          newLastListenerInfo.push({a:listener.a, b:listener.b, c:listener.c})
        }
        this.lastListenerInfo = newLastListenerInfo
    }

}

/**
 * Temporary Patch:
 * Confirm modals should be auto-accepted.
 * Naturally this is dangerous behavior, the real solution need to instrument confirm() modals
 * and integrate them into our navigational model. 
 * 
 * Some related SO posts.
 * 
 * https://stackoverflow.com/questions/43434547/overriding-javascript-alerts-in-chrome-extension
 * https://stackoverflow.com/questions/52006109/javascript-event-listener-for-alerts-and-confirm-boxes
 * 
 */

confirm = function(){
  return true;
};

/**
 * Diagnostics: what the page side of OdoX reports when OdoBot asks (GET_DIAGNOSTICS, through main.js). The scripts OdoX
 * injects mark on window.__odox when they run; errors thrown in the page are kept, since an error in LogUI or a page
 * script that breaks it shows up nowhere else; and LogUI reports its own state (LogUI.diagnostics()). Read-only: none
 * of this changes what OdoX records.
 */
(function(){
  const odox = window.__odox = window.__odox || {marks: {}, errors: []}
  odox.marks.handlerMagic = Date.now()

  const keep = function(error){
    odox.errors.push(error)
    if(odox.errors.length > 20){
      odox.errors.shift()
    }
  }
  window.addEventListener('error', (event)=>{
    const target = event.target
    if(target && target !== window && (target.src || target.href)){
      keep({message: `Failed to load ${target.localName} ${target.src || target.href}`, source: target.src || target.href, line: null, col: null, at: Date.now()})
      return
    }
    keep({message: String(event.message), source: event.filename, line: event.lineno, col: event.colno, at: Date.now()})
  }, true)
  window.addEventListener('unhandledrejection', (event)=>{
    const reason = event.reason
    keep({message: 'Unhandled rejection: ' + String(reason && reason.message ? reason.message : reason), source: reason && reason.stack ? String(reason.stack).split('\n')[1] : '', line: null, col: null, at: Date.now()})
  })

  //Kept from when this loads, in case the page replaces it.
  const CustomEvent = window.CustomEvent
  window.addEventListener('odox:to-page', (event)=>{
    const request = event.detail
    if(!request || request.origin !== 'main.js' || request.type !== 'ODOX_DIAGNOSTICS_REQUEST'){
      return
    }
    //The error that stopped logui.bundle.js from loading, which the bundle keeps itself (see log-ui-effects' rollup.config.js):
    //the page's error event only says "Script error." for it. {message, stack, at}, or null.
    const logui = {present: typeof window.LogUI !== 'undefined', loadError: odox.logUILoadError || null}
    try{
      if(logui.present){
        Object.assign(logui, window.LogUI.diagnostics ? window.LogUI.diagnostics() : {active: window.LogUI.isActive()})
        if(odox.marks.logui === undefined){
          odox.marks.logui = window.LogUI.loadedAt || Date.now()
        }
      }
    }catch(err){
      logui.lastError = String(err && err.message ? err.message : err)
    }
    window.dispatchEvent(new CustomEvent('odox:from-page', {detail: {
      origin: 'handlerMagic.js',
      type: 'ODOX_DIAGNOSTICS',
      id: request.id,
      report: {
        reachable: true,
        url: window.location.href,
        marks: Object.assign({}, odox.marks),
        logui: logui,
        domEffects: odox.domEffects ? Object.assign({}, odox.domEffects) : null,
        errors: odox.errors.slice()
      }
    }}))
  })
})()

console.log("handlerMagic.js ran")