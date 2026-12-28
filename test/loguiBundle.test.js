/**
 * libs/logui.bundle.js itself: that it loads on a page whose Content Security Policy forbids eval (Postmill), whether or
 * not the page defines regeneratorRuntime first, and that it reports what stopped it if it doesn't load.
 *
 * The bundle is built from the log-ui-effects repo (npm run build:nouglify:odo-sight); see its rollup.config.js.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const BUNDLE = path.join(__dirname, '..', 'libs', 'logui.bundle.js')

/**
 * Run the bundle in a page that blocks eval and Function().
 * @param {string} before a script the page runs first.
 * @returns evaluate(code), which reads the page's globals afterwards, and the error the bundle threw, if any.
 */
function runBundle(before = ''){
    const page = vm.createContext({}, {codeGeneration: {strings: false, wasm: false}})
    vm.runInContext(`
        var window = this, self = this
        var console = {log(){}, warn(){}, error(){}}
        var addEventListener = function(){}, removeEventListener = addEventListener, dispatchEvent = addEventListener
        var CustomEvent = class {}, Event = class {}
        var setTimeout = function(){}, clearTimeout = setTimeout, setInterval = setTimeout, clearInterval = setTimeout
        var location = {href: 'http://site/page'}, navigator = {userAgent: ''}
        var document = {
            addEventListener(){}, removeEventListener(){},
            querySelector(){return null}, querySelectorAll(){return []},
            createElement(){return {style: {}}}
        }
    `, page)
    vm.runInContext(before, page)
    let error = null
    try{
        vm.runInContext(fs.readFileSync(BUNDLE, 'utf8'), page, {filename: BUNDLE})
    }catch(err){
        error = err
    }
    return {evaluate: code=>vm.runInContext(code, page), error}
}

test('the sandbox blocks eval, as Postmill\'s CSP does', ()=>{
    const {evaluate} = runBundle()
    assert.equal(evaluate(`try{ Function('return 1')(); 'allowed' }catch(err){ err.name }`), 'EvalError')
})

test('the bundle loads without eval on a page that does not define regeneratorRuntime', ()=>{
    const {evaluate, error} = runBundle()
    assert.equal(error, null)
    assert.equal(evaluate('typeof window.LogUI.init'), 'function')
    assert.equal(evaluate('typeof window.LogUI.diagnostics'), 'function')
    assert.equal(evaluate('typeof window.__odox'), 'undefined', 'no load error is kept')
    assert.equal(evaluate('typeof regeneratorRuntime'), 'undefined', 'LogUI\'s runtime does not leak into the page')
})

test('the bundle leaves the page\'s own regeneratorRuntime alone', ()=>{
    const {evaluate, error} = runBundle(`var regeneratorRuntime = 'the page\\'s'`)
    assert.equal(error, null)
    assert.equal(evaluate('regeneratorRuntime'), 'the page\'s')
    assert.equal(evaluate('typeof window.LogUI.init'), 'function')
})

test('an error that stops the bundle from loading is kept for the diagnostics, and still thrown', ()=>{
    const {evaluate, error} = runBundle(`document.querySelector = undefined`)
    assert.equal(error?.name, 'TypeError')
    assert.equal(evaluate('typeof window.LogUI'), 'undefined')
    assert.match(evaluate('window.__odox.logUILoadError.message'), /^TypeError: /)
    assert.match(evaluate('window.__odox.logUILoadError.stack'), /logui\.bundle\.js/)
    assert.equal(evaluate('typeof window.__odox.logUILoadError.at'), 'number')
    assert.equal(evaluate('JSON.stringify([window.__odox.marks, window.__odox.errors])'), '[{},[]]', 'the shape handlerMagic.js expects')
})

test('an error does not replace what handlerMagic.js already keeps', ()=>{
    const {evaluate} = runBundle(`document.querySelector = undefined; window.__odox = {marks: {handlerMagic: 5}, errors: ['earlier']}`)
    assert.equal(evaluate('window.__odox.marks.handlerMagic'), 5)
    assert.equal(evaluate('window.__odox.errors.length'), 1)
    assert.match(evaluate('window.__odox.logUILoadError.message'), /^TypeError: /)
})
