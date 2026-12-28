/**
 * scripts/guidance.js: queryDom, which gives OdoBot the items of a list with their xpaths.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const {loadPageScript, until} = require('./sandbox')

const PREFIX = '//html/body/ul'
const list = (...names)=>({childNodes: names.map(name=>({localName: 'li', outerHTML: `<li id="${name}"></li>`}))})

/**
 * Ask for the items of a list on a page that changes while OdoX scrolls it.
 * @returns the items, as OdoBot gets them.
 */
async function query(before, after){
    const page = loadPageScript()
    let current = before
    page.sandbox.getElementByXpath = xpath=>xpath === PREFIX? current : undefined
    page.sandbox.hasScrollableParent = ()=>undefined
    page.sandbox.scrollToEndOrMax = async ()=>{current = after}
    page.fromOdoBot({type: 'EXECUTE', id: 'q1', action: 'queryDom', xpath: {prefix: PREFIX, dynamicTag: 'li', suffix: '/a'}})
    await until(()=>page.toOdoBot.length > 0)
    assert.equal(page.toOdoBot[0].type, 'EXECUTION_RESULT')
    //Copied, since arrays of the sandbox are never equal to arrays made here.
    return JSON.parse(JSON.stringify(page.toOdoBot[0].queryResults)).map(({xpath, html})=>[xpath, html.match(/id="(\w+)"/)[1]])
}

test('the items are read in the order they have after scrolling, if the page replaced the list meanwhile', async ()=>{
    assert.deepEqual(await query(list('a', 'b', 'c'), list('c', 'a', 'b')),
        [[`${PREFIX}/li/a`, 'c'], [`${PREFIX}/li[2]/a`, 'a'], [`${PREFIX}/li[3]/a`, 'b']])
})

test('a list that is gone after scrolling has no items', async ()=>{
    assert.deepEqual(await query(list('a'), null), [])
})
