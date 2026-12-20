/**
 * Opt-in check against a real browser or Playwright browser server. Run with
 * BROWSER_TEST_ENDPOINT=http://127.0.0.1:9222 npm test or
 * BROWSER_TEST_ENDPOINT=ws://127.0.0.1:3000/chromium/playwright npm test
 */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { test } from 'node:test'
import { Config, WebRunRuntime } from '../index.js'

const endpoint = (process.env.BROWSER_TEST_ENDPOINT ?? '').trim()

/** A sidecar browser needs an address it can reach outside its own loopback. */
function fixtureHost(endpoint) {
  const host = new URL(endpoint).hostname
  if (['127.0.0.1', 'localhost', '[::1]'].includes(host)) return '127.0.0.1'
  const address = Object.values(networkInterfaces()).flat().find(entry => entry?.family === 'IPv4' && !entry.internal)
  assert.ok(address, 'no non-loopback IPv4 address for the browser to reach')
  return address.address
}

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
      response.end('<h1>Counter</h1><button onclick="document.querySelector(\'h1\').textContent=\'Counted\'">Count</button>')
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
    const config = Config({ browserEndpoint: endpoint, proxy, isolated, waitUntil: 'networkidle', requestTimeoutMs: 30_000, browserTimeoutMs: 20_000, actionSettleMs: 80, allowPrivateAddresses: true })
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
  assert.match(outline, /Controls:/)

  const interactive = await runtime.execute(undefined, { action: 'open', url: origin + '/interactive', mode: 'browser' })
  assert.match(interactive, /\(browser, live page, HTTP 200\)/)
  const interactiveId = /doc_id=(d[0-9a-z]+-\d+)/.exec(interactive)[1]
  const clicked = await runtime.execute(undefined, { action: 'click', doc_id: interactiveId, ref: 1 })
  assert.match(clicked, /Counted/)
  const scrolled = await runtime.execute(undefined, { action: 'scroll', doc_id: interactiveId, direction: 'down', amount: 10 })
  assert.match(scrolled, /Action scroll completed/)
  assert.match(scrolled, /Scroll position:/)

  const proxied = await runtimeFor(origin, true).execute(undefined, { action: 'open', url: proxyOrigin + '/spa', mode: 'auto' })
  assert.match(proxied, /Rendered by JS/)
  assert.ok(proxyPaths.includes('/app.js'), 'the browser did not fetch the script through the proxy')
})
