/**
 * Opt-in check against a real browser or Playwright browser server. Run with
 * BROWSER_TEST_ENDPOINT=http://127.0.0.1:9222 npm test or
 * BROWSER_TEST_ENDPOINT=ws://127.0.0.1:3000/chromium/playwright npm test
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Config, WebRunRuntime } from '../index.js'
import { fixtureHost } from './browser-sample.mjs'

const endpoint = (process.env.BROWSER_TEST_ENDPOINT ?? '').trim()

test('real browser renders asynchronous and short synchronous pages and proxies the browser script', {
  skip: endpoint ? false : 'set BROWSER_TEST_ENDPOINT to run the real-browser smoke test',
}, async t => {
  const host = fixtureHost(endpoint)
  const proxyOrigin = 'http://fixture.test'
  const proxyPaths = []
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    if (url.origin === proxyOrigin) proxyPaths.push(url.pathname)
    response.setHeader('cache-control', 'no-store')
    if (url.pathname === '/app.js') {
      response.writeHead(200, { 'content-type': 'application/javascript' })
      response.end("setTimeout(() => { document.getElementById('root').innerHTML = '<h1>Rendered by JS</h1>' }, 50)")
    } else if (url.pathname === '/spa') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<div id="root">loading</div><script src="/app.js"></script>')
    } else if (url.pathname === '/spa-sync') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<div id="root">loading</div><script>document.getElementById("root").textContent="Sync JS"</script>')
    } else if (url.pathname === '/todomvc.js') {
      response.writeHead(200, { 'content-type': 'application/javascript' })
      response.end("document.querySelector('.todoapp').innerHTML = '<h1>Todo</h1>'")
    } else if (url.pathname === '/noop.js') {
      response.writeHead(200, { 'content-type': 'application/javascript' })
      response.end('void 0')
    } else if (url.pathname === '/todomvc') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<section class="todoapp"></section><p>' + 'footer text '.repeat(15).trim()
        + '</p><script src="/todomvc.js"></script><script src="/noop.js"></script>')
    } else if (url.pathname === '/interactive') {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end(`<h1>Counter</h1>
        <span role="button" style="pointer-events:none">Decorative</span>
        <button onclick="document.querySelector('h1').textContent='Counted'">Count</button>
        <a href="#details" style="position:absolute;clip-path:inset(50%)"
           onclick="event.preventDefault();document.querySelector('h1').textContent='Jumped'">Jump</a>
        <button style="pointer-events:none" onclick="document.querySelector('h1').textContent='Child clicked'">
          <span style="pointer-events:auto">Child</span>
        </button>
        <button style="position:absolute;left:-9999px">Away</button>
        <div style="height:200vh"></div>
        <button id="details" onclick="document.querySelector('h1').textContent='Below clicked'">Below</button>
        <button disabled><img alt="Save" src="data:,"></button><button>Save as copy</button>
        <label id="city">City<select aria-labelledby="city"><option value="">Pick</option>
          <option value="sea">Seattle</option><option value="oak">Oakland</option></select></label>
        <button disabled><span style="display:block">Save</span><span style="display:block">draft</span><span aria-hidden="true">*</span></button>
        <button>Save draft and send</button>`)
    } else {
      response.writeHead(404).end()
    }
  })
  server.listen(0, host)
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const origin = `http://${host}:${server.address().port}`
  const runtimeFor = (proxy = '', isolated = false) => {
    const config = Config({ browserEndpoint: endpoint, proxy, isolated, waitUntil: 'networkidle', requestTimeoutMs: 30_000, browserTimeoutMs: 20_000, actionSettleMs: 80, allowPrivateAddresses: true, maxControls: 5 })
    const runtime = new WebRunRuntime({}, config)
    t.after(() => runtime.dispose())
    return runtime
  }

  const runtime = runtimeFor()
  const spa = await runtime.execute(undefined, { action: 'open', url: origin + '/spa', mode: 'auto' })
  assert.match(spa, /Rendered by JS/)
  const sync = await runtime.execute(undefined, { action: 'open', url: origin + '/spa-sync', mode: 'auto' })
  assert.match(sync, /Sync JS/)
  const todo = await runtime.execute(undefined, { action: 'open', url: origin + '/todomvc', mode: 'auto' })
  assert.match(todo, /Todo/)
  const docId = /doc_id=(d[0-9a-z]+-\d+)/.exec(todo)[1]
  const outline = await runtime.execute(undefined, { action: 'outline', doc_id: docId })
  assert.match(outline, /# Todo \(line 1\)/)

  const interactive = await runtime.execute(undefined, { action: 'open', url: origin + '/interactive', mode: 'browser' })
  assert.match(interactive, /\(browser, live page, HTTP 200\)/)
  const interactiveId = /doc_id=(d[0-9a-z]+-\d+)/.exec(interactive)[1]
  const clicked = await runtime.execute(undefined, { action: 'click', doc_id: interactiveId, ref: 1 })
  assert.match(clicked, /Counted/)
  assert.match(interactive, /\[2\] link "Jump" .*\[press, not click\]/)
  assert.match(interactive, /\[4\] button "Away" \[press, not click\]/)
  for (const target of [{ ref: 2 }, { selector: 'a' }, { label: 'Jump' }]) {
    await assert.rejects(runtime.execute(undefined, { action: 'click', doc_id: interactiveId, ...target }), /fully clipped.*use press/)
  }
  const jumped = await runtime.execute(undefined, { action: 'press', doc_id: interactiveId, ref: 2, key: 'Enter' })
  assert.match(jumped, /Jumped/)
  const child = await runtime.execute(undefined, { action: 'click', doc_id: interactiveId, ref: 3 })
  assert.match(child, /Child clicked/)
  const below = await runtime.execute(undefined, { action: 'click', doc_id: interactiveId, ref: 5 })
  assert.match(below, /Below clicked/)
  const scrolled = await runtime.execute(undefined, { action: 'scroll', doc_id: interactiveId, direction: 'down', amount: 10 })
  assert.match(scrolled, /Action scroll completed/)
  assert.match(scrolled, /Scroll position:/)

  const act = args => runtime.execute(undefined, { doc_id: interactiveId, ...args })
  assert.doesNotMatch(interactive, /\[\d+\] select /)
  await assert.rejects(act({ action: 'click', label: 'Save' }), /is disabled/)
  await assert.rejects(act({ action: 'click', label: 'Save draft' }), /is disabled/)
  await assert.rejects(act({ action: 'select', label: 'Seattle', text: 'Oakland' }), /no visible select/)
  const page = runtime.anonymous.docs.get(interactiveId).live.page
  // Change the page at the two exact dispatch boundaries, without timing sleeps.
  const check = runtime.assertLocatorActionable.bind(runtime)
  t.mock.method(runtime, 'assertLocatorActionable', async (target, action, ...args) => {
    await check(target, action, ...args)
    if (action === 'select') {
      const select = target.selectOption.bind(target)
      t.mock.method(target, 'selectOption', async (...params) => {
        await page.evaluate(() => {
          const options = document.querySelector('select').options
          options[1].before(options[2])
        })
        return select(...params)
      })
    } else {
      await page.evaluate(() => {
        const original = document.querySelector('#details')
        original.replaceWith(original.cloneNode(true))
        document.querySelector('h1').textContent = 'Not clicked'
      })
    }
  })
  const selected = await act({ action: 'select', label: 'City', text: 'Seattle' })
  assert.match(selected, /Selected: "Seattle" \(value "sea"\)/)
  assert.doesNotMatch(selected, /Controls: unchanged/)
  assert.equal(await page.locator('select').inputValue(), 'sea')
  await page.evaluate(() => {
    const select = document.querySelector('select')
    select.onchange = () => { select.value = 'sea' }
  })
  const reverted = await act({ action: 'select', selector: 'select', text: 'Oakland' })
  assert.equal(await page.locator('select').inputValue(), 'sea')
  assert.match(reverted, /Selection not confirmed/)
  assert.doesNotMatch(reverted, /Selected:|select completed/)
  await page.evaluate(() => {
    const select = document.querySelector('select')
    select.onchange = null
    select.add(new Option('Continue', '/next?accessToken=TEST_MARKER'))
  })
  const sensitive = await act({ action: 'select', label: 'City', text: 'Continue' })
  assert.match(sensitive, /Selected: "Continue" .*accessToken=\[redacted\]/)
  assert.doesNotMatch(sensitive, /TEST_MARKER/)
  assert.equal(await page.locator('select').inputValue(), '/next?accessToken=TEST_MARKER')
  const controls = await act({ action: 'outline', start: 6 })
  assert.match(controls, /accessToken=\[redacted\]/)
  assert.doesNotMatch(controls, /TEST_MARKER/)
  const pick = await act({ action: 'select', ref: Number(/\[(\d+)\] select "City"/.exec(controls)[1]), text: 'Pick' })
  assert.match(pick, /value="" selected="Pick"/)
  assert.doesNotMatch(pick, /Selected:|not confirmed/)
  await page.evaluate(() => {
    const select = document.querySelector('select')
    select.onchange = () => select.replaceWith(select.cloneNode(true))
  })
  const replaced = await act({ action: 'select', label: 'City', text: 'Oakland' })
  assert.match(replaced, /Selection not confirmed/)
  assert.doesNotMatch(replaced, /Selected:|select completed/)
  await assert.rejects(act({ action: 'click', ref: 5 }), /not attached|detached/i)
  assert.equal(await page.locator('h1').textContent(), 'Not clicked')

  const proxied = await runtimeFor(origin, true).execute(undefined, { action: 'open', url: proxyOrigin + '/spa', mode: 'auto' })
  assert.match(proxied, /Rendered by JS/)
  assert.ok(proxyPaths.includes('/app.js'), 'the browser did not fetch the script through the proxy')
})
