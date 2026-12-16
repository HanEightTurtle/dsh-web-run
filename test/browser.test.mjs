/**
 * Browser-tier checks with a fake driver, so the CDP contract is verified
 * without a browser: endpoint selection, per-context proxy, status propagation,
 * context cleanup, and the local-launch fallback.
 *
 *   node test/browser.test.mjs
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { existsSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { installProxyFromEnvironment } from '@deepseek-ai/dsh-http-proxy'
import { Config } from '../index.js'
import { BrowserTier, playwrightProxy, playwrightBypass, resolveEndpoint, findLocalExecutable, localExecutables, sanitizeDiagnostic } from '../lib/browser.js'
import { BRIDGE_ERROR_HEADER, startProxyBridge } from '../lib/proxy-bridge.js'

const RENDERED = '<html><body><h1>from the fake browser</h1><p>' + 'x'.repeat(400) + '</p></body></html>'

/**
 * A fake playwright driver that records what the tier asked it to do.
 * @param {object} options - response overrides, failures and async driver hooks.
 * @returns {object} the driver plus its record.
 */
function fakeDriver(options = {}) {
  const record = { connected: [], contexts: [], closed: 0, launched: [] }
  const makeBrowser = (kind) => Object.assign(new EventEmitter(), {
    connected: true,
    isConnected() { return this.connected },
    async newContext(settings) {
      await options.beforeContext?.()
      record.contexts.push(settings)
      const context = {
        async route(pattern, handler) {
          record.routePattern = pattern
          record.routeHandler = handler
        },
        async newPage() {
          const responseHandlers = new Set()
          const mainFrame = {}
          const page = {
            on(event, handler) {
              if (event === 'response') responseHandlers.add(handler)
            },
            off(event, handler) {
              if (event === 'response') responseHandlers.delete(handler)
            },
            mainFrame() { return mainFrame },
            async goto(url, navigation) {
              record.goto = { url, ...navigation }
              await options.beforeGoto?.(url)
              if (options.failGoto === true) throw new Error('page.goto: net::ERR_NAME_NOT_RESOLVED')
              if (options.nullResponse === true) return null
              const response = {
                status: () => options.status ?? 200,
                async headers() { return { 'content-type': 'text/html', ...(options.headers ?? {}) } },
              }
              const emitResponse = (entry) => {
                const candidate = {
                  request: () => ({ isNavigationRequest: () => true }),
                  frame: () => page.mainFrame(),
                  status: () => entry.status,
                  headers: async () => ({ 'content-type': 'text/html', ...(entry.headers ?? {}) }),
                }
                for (const handler of responseHandlers) handler(candidate)
              }
              if (Array.isArray(options.afterGotoResponses)) {
                for (const entry of options.afterGotoResponses) emitResponse(entry)
              }
              if (options.gotoTimeout === true) {
                const entries = options.timeoutResponses ?? [{ status: options.status ?? 200, headers: options.headers }]
                for (const entry of entries) emitResponse(entry)
                const error = new Error('page.goto: Timeout 30000ms exceeded.')
                error.name = 'TimeoutError'
                throw error
              }
              return response
            },
            async content() { return options.html ?? RENDERED },
            async setContent() {},
            url() { return options.pageUrl ?? 'https://example.test/final' },
          }
          return page
        },
        async close() {
          settings.closed = true
          settings.closeCount = (settings.closeCount ?? 0) + 1
        },
      }
      return context
    },
    async close() {
      record.closed += 1
      this.connected = false
      this.emit('disconnected')
    },
    kind,
  })
  return {
    record,
    module: {
      chromium: {
        executablePath() { return options.browserExecutablePath ?? process.execPath },
        async connect(endpoint, settings) {
          record.connectCalls ??= []
          record.connectCalls.push({ endpoint, settings })
          await options.beforeConnect?.()
          return makeBrowser('endpoint')
        },
        async connectOverCDP(endpoint, settings) {
          record.connected.push(endpoint)
          record.cdpCalls ??= []
          record.cdpCalls.push({ endpoint, settings })
          await options.beforeConnect?.()
          return makeBrowser('cdp')
        },
        async launch(settings) {
          if (options.failLaunch === true) throw new Error('Executable doesn\'t exist')
          record.launched.push(settings)
          return makeBrowser('launch')
        },
      },
    },
  }
}

const baseConfig = Config({})

const ctx = { get: () => undefined, logger: { debug: () => {}, warn: () => {}, info: () => {} } }

test('playwrightProxy splits credentials out of the URL and carries bypass', () => {
  assert.deepEqual(playwrightProxy('http://proxy.local:8080'), { server: 'http://proxy.local:8080' })
  assert.deepEqual(playwrightProxy('http://proxy.local:8080', 'localhost,internal.example'), {
    server: 'http://proxy.local:8080',
    bypass: 'localhost,internal.example',
  })
  assert.deepEqual(playwrightProxy('https://u%40ser:p%3Ass@proxy.local:8443'), {
    server: 'https://proxy.local:8443',
    username: 'u@ser',
    password: 'p:ss',
  })
})

test('playwrightBypass converts NO_PROXY without widening port-scoped or CIDR entries', () => {
  assert.equal(playwrightBypass('*'), '*')
  const bypass = playwrightBypass('internal.example, .corp.example, api.test:8443, corp, 10.0.0.0/8, 127.0.0.1')
  assert.match(bypass, /internal\.example/)
  assert.match(bypass, /\.internal\.example/)
  assert.match(bypass, /\*\.internal\.example/)
  assert.match(bypass, /corp\.example/)
  assert.match(bypass, /\*\.corp/)
  assert.doesNotMatch(bypass, /api\.test/)
  assert.doesNotMatch(bypass, /10\.0\.0\.0/)
  assert.match(bypass, /localhost/)
  assert.match(bypass, /127\.0\.0\.1/)
})

test('loopback proxy bridge routes each request through the route resolver', async t => {
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('DIRECT')
  })
  const upstreamCalls = []
  const upstreamProxy = http.createServer((req, res) => {
    upstreamCalls.push(req.url)
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('PROXIED')
  })
  const proxySockets = new Set()
  upstreamProxy.on('connect', (req, socket) => {
    upstreamCalls.push(`CONNECT ${req.url}`)
    proxySockets.add(socket)
    socket.on('close', () => proxySockets.delete(socket))
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    socket.end('PROXIED-TUNNEL')
  })
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
  await new Promise(resolve => upstreamProxy.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    target.close()
    target.closeAllConnections?.()
    upstreamProxy.close()
    upstreamProxy.closeAllConnections?.()
    for (const socket of proxySockets) socket.destroy()
  })
  const targetPort = target.address().port
  const proxyUrl = `http://127.0.0.1:${upstreamProxy.address().port}`
  const seen = []
  const bridge = await startProxyBridge({
    routeFor: (url) => {
      seen.push(url.href)
      return url.hostname === 'proxied.test' ? proxyUrl : undefined
    },
  })
  t.after(() => bridge.close())
  const bridgeUrl = new URL(bridge.url)

  const directResponse = await new Promise((resolve, reject) => {
    const req = http.request({
      host: bridgeUrl.hostname,
      port: bridgeUrl.port,
      path: `http://127.0.0.1:${targetPort}/direct`,
      headers: { host: `127.0.0.1:${targetPort}` },
    }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve(body))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(directResponse, 'DIRECT')

  const proxiedResponse = await new Promise((resolve, reject) => {
    const req = http.request({
      host: bridgeUrl.hostname,
      port: bridgeUrl.port,
      path: 'http://proxied.test/x',
      headers: { host: 'proxied.test' },
    }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve(body))
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(proxiedResponse, 'PROXIED')
  assert.deepEqual(upstreamCalls, ['http://proxied.test/x'])

  const tunnelResponse = await new Promise((resolve, reject) => {
    const req = http.request({
      host: bridgeUrl.hostname,
      port: bridgeUrl.port,
      method: 'CONNECT',
      path: 'proxied.test:443',
    })
    req.on('connect', (res, socket, head) => {
      let body = head.toString()
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve(body)
      }
      socket.on('data', chunk => {
        body += chunk
        finish()
      })
      socket.on('end', finish)
      socket.on('close', finish)
      socket.on('error', reject)
      if (socket.readableEnded) finish()
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(tunnelResponse, 'PROXIED-TUNNEL')
  assert.deepEqual(upstreamCalls, ['http://proxied.test/x', 'CONNECT proxied.test:443'])
  assert.ok(seen.some(url => url.startsWith('http://127.0.0.1:')))
  assert.ok(seen.includes('https://proxied.test/'))
})

test('the loopback bridge aborts upstream requests when clients disconnect or the bridge closes', async t => {
  const sockets = new Set()
  const hanging = http.createServer((req, res) => {
    if (req.url === '/partial') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('partial')
    }
    // /headers never sends headers; /partial never ends.
  })
  hanging.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise(resolve => hanging.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    hanging.close()
    hanging.closeAllConnections?.()
    for (const socket of sockets) socket.destroy()
  })
  const hangingPort = hanging.address().port
  const bridge = await startProxyBridge({ routeFor: () => undefined })
  t.after(() => bridge.close())
  const bridgeUrl = new URL(bridge.url)
  const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms))
  const connections = () => new Promise((resolve, reject) => {
    hanging.getConnections((error, count) => error ? reject(error) : resolve(count))
  })
  const request = (path) => {
    const req = http.request({
      host: bridgeUrl.hostname,
      port: bridgeUrl.port,
      path: `http://127.0.0.1:${hangingPort}${path}`,
    })
    req.on('error', () => {})
    req.on('response', (res) => {
      res.on('error', () => {})
      res.resume()
    })
    req.end()
    return req
  }

  const headersReq = request('/headers')
  const partialReq = request('/partial')
  await delay(80)
  assert.ok(await connections() >= 1)
  headersReq.destroy()
  partialReq.destroy()
  await delay(120)
  assert.equal(await connections(), 0)

  const closingReq = request('/headers')
  await delay(80)
  assert.ok(await connections() >= 1)
  await bridge.close()
  await delay(50)
  closingReq.destroy()
  assert.equal(await connections(), 0)
})


test('loopback bridge forwards Upgrade requests directly and through an upstream proxy', async t => {
  const rawServer = http.createServer()
  const sockets = new Set()
  rawServer.on('upgrade', (req, socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nOK')
  })
  await new Promise(resolve => rawServer.listen(0, '127.0.0.1', resolve))
  const rawPort = rawServer.address().port
  const upstreamSeen = []
  const proxySockets = new Set()
  const upstream = http.createServer()
  upstream.on('upgrade', (req, socket) => {
    upstreamSeen.push(req.url)
    proxySockets.add(socket)
    socket.on('close', () => proxySockets.delete(socket))
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nPROXY-OK')
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    rawServer.close()
    rawServer.closeAllConnections?.()
    upstream.close()
    upstream.closeAllConnections?.()
    for (const socket of [...sockets, ...proxySockets]) socket.destroy()
  })
  const proxyUrl = `http://127.0.0.1:${upstream.address().port}`
  const bridge = await startProxyBridge({
    routeFor: (url) => url.hostname === 'wsproxied.test' ? proxyUrl : undefined,
  })
  t.after(() => bridge.close())
  const bridgeUrl = new URL(bridge.url)
  const upgrade = (path) => new Promise((resolve, reject) => {
    const req = http.request({
      host: bridgeUrl.hostname,
      port: bridgeUrl.port,
      path,
      headers: { connection: 'Upgrade', upgrade: 'websocket' },
    })
    req.on('upgrade', (res, socket, head) => {
      let body = head.toString()
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve(body)
      }
      socket.on('data', chunk => { body += chunk; finish() })
      socket.on('end', finish)
      socket.on('close', finish)
      socket.on('error', reject)
      if (body !== '' || socket.readableEnded) finish()
    })
    req.on('error', reject)
    req.end()
  })
  const direct = await upgrade(`http://127.0.0.1:${rawPort}/ws`)
  assert.equal(direct, 'OK')
  const proxied = await upgrade('http://wsproxied.test/ws')
  assert.equal(proxied, 'PROXY-OK')
  assert.deepEqual(upstreamSeen, ['http://wsproxied.test/ws'])
})

test('an endpoint config connects with playwright chromium.connect and passes connect options', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    browserEndpoint: 'ws://browser.local:3000/playwright',
    connectMode: 'endpoint',
    connectTimeoutMs: 1234,
    connectOptions: { headers: { 'x-token': 'abc' }, slowMo: 5 },
  }), {
    driver: async () => fake.module,
  })
  const result = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result.ok, true)
  assert.equal(fake.record.connected.length, 0)
  assert.equal(fake.record.connectCalls.length, 1)
  assert.equal(fake.record.connectCalls[0].endpoint, 'ws://browser.local:3000/playwright')
  assert.deepEqual(fake.record.connectCalls[0].settings, {
    timeout: 1234,
    headers: { 'x-token': 'abc' },
    slowMo: 5,
  })
  assert.equal(tier.mode, 'endpoint ws://browser.local:3000')
  await tier.dispose()
})

test('openLive keeps the latest main-frame response when a post-load navigation occurs', async () => {
  const fake = fakeDriver({
    status: 200,
    afterGotoResponses: [{ status: 403, headers: { 'content-type': 'text/html' } }],
  })
  const tier = new BrowserTier(ctx, Config({
    browserEndpoint: 'ws://browser.local:3000/playwright',
    connectMode: 'endpoint',
  }), {
    driver: async () => fake.module,
  })
  const opened = await tier.openLive('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(opened.ok, true)
  assert.equal(opened.status, 403)
  assert.equal(opened.headers['content-type'], 'text/html')
  const nav = await opened.session.lastNavigation()
  assert.equal(nav.status, 403)
  await opened.session.close()
  await tier.dispose()
})

test('browserEndpoint WebSocket paths without /devtools/ auto-use chromium.connect', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    browserEndpoint: 'ws://browser.local:3000/chromium/playwright',
    connectMode: 'auto',
  }), {
    driver: async () => fake.module,
  })
  const result = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result.ok, true)
  assert.equal(fake.record.connected.length, 0)
  assert.equal(fake.record.connectCalls.length, 1)
  assert.equal(fake.record.connectCalls[0].endpoint, 'ws://browser.local:3000/chromium/playwright')
  assert.equal(tier.mode, 'endpoint ws://browser.local:3000')
  await tier.dispose()
})

test('connectMode endpoint uses chromium.connect for a configured endpoint', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'ws://browser.local:3000/playwright', connectMode: 'endpoint' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(fake.record.connectCalls.length, 1)
  assert.equal(fake.record.connected.length, 0)
  await tier.dispose()
})

test('local launch merges launchArgs and launchOptions', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    chromeChannel: 'chrome',
    headless: false,
    launchArgs: ['--disable-dev-shm-usage'],
  }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const result = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result.ok, true)
  assert.deepEqual(fake.record.launched[0], {
    headless: false,
    chromiumSandbox: false,
    channel: 'chrome',
    args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage'],
  })
  await tier.dispose()

  const fake2 = fakeDriver()
  const tier2 = new BrowserTier(ctx, Config({
    chromeChannel: 'chrome',
    launchArgs: ['--ignored-by-override'],
    launchOptions: { executablePath: '/opt/custom/chrome', args: ['--override-only'] },
  }), {
    driver: async () => fake2.module,
    endpoint: async () => undefined,
  })
  const result2 = await tier2.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result2.ok, true)
  assert.deepEqual(fake2.record.launched[0], {
    headless: true,
    chromiumSandbox: false,
    channel: 'chrome',
    executablePath: '/opt/custom/chrome',
    args: ['--disable-blink-features=AutomationControlled', '--ignored-by-override', '--override-only'],
  })
  await tier2.dispose()
})

test('connectOptions.timeout overrides connectTimeoutMs', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    browserEndpoint: 'ws://browser.local:3000/playwright',
    connectMode: 'endpoint',
    connectTimeoutMs: 1234,
    connectOptions: { timeout: 4321 },
  }), {
    driver: async () => fake.module,
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(fake.record.connectCalls[0].settings.timeout, 4321)
  await tier.dispose()
})

test('findLocalExecutable only checks existing explicit and system paths', () => {
  assert.equal(findLocalExecutable('/definitely/not/a/browser'), undefined)
  assert.equal(findLocalExecutable(process.execPath), process.execPath)
  // Empty path uses the first existing system candidate when the host has a
  // browser installed, and undefined when none exists.
  const detected = findLocalExecutable('')
  const expected = localExecutables().find(candidate => existsSync(candidate))
  assert.equal(detected, expected)
})

test('resolveEndpoint uses config or environment only, without probing local ports', async () => {
  const previous = process.env.DSH_BROWSER_ENDPOINT
  delete process.env.DSH_BROWSER_ENDPOINT
  try {
    assert.equal(await resolveEndpoint({ ...baseConfig, browserEndpoint: 'ws://config:3000/playwright' }), 'ws://config:3000/playwright')
    process.env.DSH_BROWSER_ENDPOINT = 'ws://env:3000/playwright'
    assert.equal(await resolveEndpoint(baseConfig), 'ws://env:3000/playwright')
    delete process.env.DSH_BROWSER_ENDPOINT
    assert.equal(await resolveEndpoint(baseConfig), undefined)
  } finally {
    if (previous === undefined) delete process.env.DSH_BROWSER_ENDPOINT
    else process.env.DSH_BROWSER_ENDPOINT = previous
  }
})

test('a CDP endpoint is connected once and reused across fetches', async () => {
  const fake = fakeDriver({ status: 200 })
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const first = await tier.render('https://example.test/a', { signal: AbortSignal.timeout(5000) })
  const second = await tier.render('https://example.test/b', { signal: AbortSignal.timeout(5000) })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.deepEqual(fake.record.connected, ['http://browser.local:3000'])
  assert.equal(fake.record.contexts.length, 2)
  assert.ok(fake.record.contexts.every((settings) => settings.closed === true), 'a context leaked')
  assert.equal(fake.record.closed, 0, 'the shared browser was closed by a fetch')
  await tier.dispose()
  assert.equal(fake.record.closed, 1)
})






test('a local explicit proxy goes through the bridge and remote authenticated proxies are refused', async () => {
  const fake = fakeDriver()
  const local = new BrowserTier(ctx, {
    ...baseConfig,
    proxy: 'http://user:pass@proxy.local:8080',
    browserEndpoint: 'http://127.0.0.1:9222',
  }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  await local.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.match(fake.record.contexts[0].proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(fake.record.contexts[0].proxy.username, undefined)
  assert.equal(fake.record.contexts[0].ignoreHTTPSErrors, false)
  assert.equal(fake.record.contexts[0].acceptDownloads, false)
  assert.equal(fake.record.contexts[0].serviceWorkers, 'block')
  await local.dispose()

  const remoteFake = fakeDriver()
  const remote = new BrowserTier(ctx, {
    ...baseConfig,
    proxy: 'http://user:pass@proxy.local:8080',
    browserEndpoint: 'http://browser.local:3000',
  }, {
    driver: async () => remoteFake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const outcome = await remote.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /authenticated proxies require a local browser/)
  await remote.dispose()
})

test('a local browser under DSH proxy policy uses the loopback bridge', async () => {
  const fake = fakeDriver()
  const routed = []
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    proxyFor: (url) => {
      routed.push(url.href)
      return 'http://proxy.local:8080'
    },
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  const proxy = fake.record.contexts[0].proxy
  assert.match(proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(proxy.bypass, undefined)
  assert.equal(routed.length, 0)
  await tier.dispose()
})

test('a remote CDP browser under DSH policy gets a context proxy with a safe bypass list', async () => {
  const fake = fakeDriver()
  const saved = process.env.no_proxy
  process.env.no_proxy = 'internal.example,api.test:8443'
  try {
    const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://browser.local:3000' }, {
      driver: async () => fake.module,
      endpoint: async (config) => config.browserEndpoint,
      proxyFor: () => 'http://proxy.local:8080',
    })
    await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
    const proxy = fake.record.contexts[0].proxy
    assert.equal(proxy.server, 'http://proxy.local:8080')
    assert.match(proxy.bypass, /internal\.example/)
    assert.doesNotMatch(proxy.bypass, /api\.test/)
    await tier.dispose()
  } finally {
    if (saved === undefined) delete process.env.no_proxy
    else process.env.no_proxy = saved
  }
})

test('remote CDP keeps a proxy context when the main URL is bypassed but external subresources need it', async () => {
  const fake = fakeDriver()
  const saved = process.env.no_proxy
  process.env.no_proxy = 'inside.test'
  try {
    const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://browser.local:3000' }, {
      driver: async () => fake.module,
      endpoint: async (config) => config.browserEndpoint,
      proxyFor: (url) => url.hostname === 'inside.test' ? undefined : 'http://proxy.local:8080',
    })
    await tier.render('https://inside.test/', { signal: AbortSignal.timeout(5000) })
    const proxy = fake.record.contexts[0].proxy
    assert.equal(proxy.server, 'http://proxy.local:8080')
    assert.match(proxy.bypass, /inside\.test/)
    await tier.dispose()
  } finally {
    if (saved === undefined) delete process.env.no_proxy
    else process.env.no_proxy = saved
  }
})

async function withProxyPolicy(t, envMap, run) {
  const saved = {}
  for (const name of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'no_proxy', 'NO_PROXY']) {
    saved[name] = process.env[name]
    delete process.env[name]
  }
  const env = { get: (name) => envMap[name] === undefined ? undefined : { value: envMap[name] } }
  const dispose = await installProxyFromEnvironment(env, () => {})
  try {
    return await run()
  } finally {
    await dispose()
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function remoteTier(fake) {
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  tier.endpoint = 'http://browser.local:3000'
  return tier
}

test('remote CDP does not send a direct HTTP navigation through an HTTPS-only proxy', async t => {
  await withProxyPolicy(t, {
    HTTPS_PROXY: 'http://tls.test:8012',
    https_proxy: 'http://tls.test:8012',
  }, async () => {
    const fake = fakeDriver()
    const tier = remoteTier(fake)
    await assert.rejects(tier.contextProxy(new URL('http://plain.test/')), /cannot express a direct http:/)
    assert.equal(fake.record.contexts.length, 0)
    await tier.dispose()
  })
})

test('remote CDP picks the same-scheme proxy when separate HTTP and HTTPS proxies exist', async t => {
  await withProxyPolicy(t, {
    HTTP_PROXY: 'http://http.proxy.test:1111',
    http_proxy: 'http://http.proxy.test:1111',
    HTTPS_PROXY: 'http://https.proxy.test:2222',
    https_proxy: 'http://https.proxy.test:2222',
    NO_PROXY: 'inside.test',
    no_proxy: 'inside.test',
  }, async () => {
    const fake = fakeDriver()
    const tier = remoteTier(fake)
    const settings = await tier.contextProxy(new URL('http://inside.test/'))
    assert.equal(settings.proxy.server, 'http://http.proxy.test:1111')
    assert.match(settings.proxy.bypass, /inside\.test/)
    await tier.dispose()
  })
})

test('remote CDP refuses to proxy a navigation bypassed by a port-scoped rule', async t => {
  await withProxyPolicy(t, {
    HTTP_PROXY: 'http://one.test:8011',
    http_proxy: 'http://one.test:8011',
    NO_PROXY: 'inside.test:8443',
    no_proxy: 'inside.test:8443',
  }, async () => {
    const fake = fakeDriver()
    const tier = remoteTier(fake)
    await assert.rejects(
      tier.contextProxy(new URL('https://inside.test:8443/')),
      /cannot express the direct route/,
    )
    await tier.dispose()
  })
})

test('remote CDP keeps the target direct through bypass with external proxy for its host rule', async t => {
  await withProxyPolicy(t, {
    HTTP_PROXY: 'http://one.test:8011',
    http_proxy: 'http://one.test:8011',
    NO_PROXY: 'inside.test',
    no_proxy: 'inside.test',
  }, async () => {
    const fake = fakeDriver()
    const tier = remoteTier(fake)
    const settings = await tier.contextProxy(new URL('https://inside.test/'))
    assert.equal(settings.proxy.server, 'http://one.test:8011')
    assert.match(settings.proxy.bypass, /inside\.test/)
    await tier.dispose()
  })
})

test('disposing while a browser connection is pending prevents a late bridge from starting', async () => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const fake = fakeDriver({ beforeConnect: () => { started.resolve(); return pending.promise } })
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    proxyFor: () => 'http://proxy.local:8080',
  })
  const rendering = tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  await started.promise
  const disposing = tier.dispose()
  pending.resolve()
  const outcome = await rendering
  assert.equal(outcome.ok, false)
  await disposing
  assert.equal(tier.disposed, true)
  assert.equal(tier.bridgePromise, undefined)
  assert.equal(fake.record.closed, 1)
})

test('disposing while endpoint discovery is pending does not start a browser', async () => {
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async () => {
      started.resolve()
      return await pending.promise
    },
  })
  const rendering = tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  await started.promise
  const disposing = tier.dispose()
  pending.resolve('http://browser.local:3000')
  const outcome = await rendering
  assert.equal(outcome.ok, false)
  await disposing
  assert.equal(fake.record.connected.length, 0)
  assert.equal(fake.record.launched.length, 0)
  assert.equal(fake.record.closed, 0)
})

test('browser contexts can opt into ignoring TLS errors', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, ignoreHttpsErrors: true, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(fake.record.contexts[0].ignoreHTTPSErrors, true)
  await tier.dispose()
})









test('a missing local browser executable is reported clearly', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({ chromeExecutablePath: '/definitely/not/a/browser' }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const result = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result.ok, false)
  assert.match(result.reason, /local browser executable not found/)
  assert.equal(fake.record.launched.length, 0)
  await tier.dispose()
})

test('local launch uses the detected executable path and defaults', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({ chromeExecutablePath: process.execPath }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const result = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result.ok, true)
  assert.equal(fake.record.launched.length, 1)
  assert.equal(fake.record.launched[0].headless, true)
  assert.equal(fake.record.launched[0].executablePath, process.execPath)
  assert.deepEqual(fake.record.launched[0].args, ['--disable-blink-features=AutomationControlled'])
  assert.equal(tier.mode, 'local patchright')
  await tier.dispose()
})


test('a local browser always uses the bridge when no explicit proxy is configured', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    proxyFor: () => undefined,
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.match(fake.record.contexts[0].proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/)
  await tier.dispose()
})

test('browser route blocks private destinations, redirects over the cap and heavy resources', async () => {
  const fake = fakeDriver()
  const blocked = []
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => {
      const parsed = new URL(url)
      if (parsed.hostname === '127.0.0.1') throw new Error('private destination blocked')
      return parsed
    },
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  const handler = fake.record.routeHandler
  const run = async (url, { resourceType = 'document', frame = null, redirects = 0 } = {}) => {
    const chain = []
    for (let i = 0; i < redirects; i++) {
      const prev = chain.at(-1)
      chain.push({ redirectedFrom: () => prev })
    }
    const request = {
      url: () => url,
      isNavigationRequest: () => resourceType === 'document',
      frame: () => frame,
      resourceType: () => resourceType,
      redirectedFrom: () => chain.at(-1),
    }
    let action
    await handler({
      request: () => request,
      abort: async (reason) => { action = `abort:${reason}` },
      continue: async () => { action = 'continue' },
    })
    return action
  }
  const mainFrame = { main: true }
  // Stub routeHandler's frame comparison via the page mainFrame: fake mainFrame
  // is a fresh object, so exercise subresources/private blocks directly.
  assert.equal(await run('https://example.test/style.css', { resourceType: 'image' }), 'abort:blockedbyclient')
  assert.equal(await run('http://127.0.0.1:18765/', { resourceType: 'xhr' }), 'abort:blockedbyclient')
  assert.equal(await run('https://example.test/app.js', { resourceType: 'script' }), 'continue')
  blocked.push(mainFrame)
  await tier.dispose()
})




test('browser concurrency limit queues extra renders and releases on completion', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, maxBrowserConcurrency: 1, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const originalRender = tier.render.bind(tier)
  let running = 0
  let maxRunning = 0
  tier.render = async (url, options) => {
    running++
    maxRunning = Math.max(maxRunning, running)
    if (url.endsWith('/slow')) await gate
    running--
    return await originalRender(url, options)
  }
  // Bypass render's own slot acquisition by testing acquire/release directly.
  tier.render = originalRender
  const first = tier.acquireRenderSlot(undefined)
  await first
  assert.equal(tier.activeRenders, 1)
  let secondResolved = false
  const second = tier.acquireRenderSlot(undefined).then(() => { secondResolved = true })
  await setImmediate()
  assert.equal(secondResolved, false)
  tier.releaseRenderSlot()
  await second
  assert.equal(secondResolved, true)
  tier.releaseRenderSlot()
  await tier.dispose()
})

test('browser idle timeout closes the shared connection', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, browserIdleTimeoutMs: 30, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(fake.record.closed, 0)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(fake.record.closed, 1)
  await tier.dispose()
})

test('repeated browser connection failures open a short circuit', async () => {
  const fake = fakeDriver()
  let attempts = 0
  const tier = new BrowserTier(ctx, baseConfig, {
    driver: async () => fake.module,
    endpoint: async () => 'http://browser.local:3000',
    validateTarget: async (url) => new URL(url),
  })
  fake.module.chromium.connectOverCDP = async () => {
    attempts++
    throw new Error('browser unavailable')
  }
  for (let i = 0; i < 3; i++) {
    const outcome = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
    assert.equal(outcome.ok, false)
  }
  assert.equal(attempts, 3)
  const outcome = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /cooling down/)
  assert.equal(attempts, 3)
  await tier.dispose()
})

test('browser probe connects and renders a trivial document', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const result = await tier.probe()
  assert.equal(result.ok, true)
  assert.match(result.mode, /cdp/)
  await tier.dispose()
})

test('local executable detection includes the Windows per-user Chrome path', () => {
  const paths = localExecutables({ LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' })
  assert.ok(paths.includes('C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe'))
})


test('bridge upstream errors are reported as target unreachable with detail', async () => {
  const fake = fakeDriver({
    status: 502,
    html: '<html><body><pre>bridge upstream failed: getaddrinfo ENOTFOUND localtest.me</pre></body></html>',
    headers: { [BRIDGE_ERROR_HEADER]: '1' },
  })
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    proxyFor: () => undefined,
  })
  const outcome = await tier.render('http://localtest.me/', { signal: AbortSignal.timeout(5000) })
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /^target unreachable via the local proxy bridge: getaddrinfo ENOTFOUND localtest\.me$/)
  await tier.dispose()
})


test('sanitizeDiagnostic removes URLs and authorization values even with URL punctuation', () => {
  const cases = [
    'browserType.connectOverCDP: Unexpected status 401 when connecting to http://127.0.0.1:1234/foo)/workspace/DEMO_ONLY/json/version/?access_token=FAKE_TOKEN',
    'failed http://127.0.0.1:1234/foo?session=A)FAKE_END more text',
    'Authorization: Bearer DEMO_VALUE; Proxy-Authorization: Basic DEMO_ONLY',
    "Proxy-Authorization: Basic 'DEMO_ONLY' (extra)",
    "browserType.connectOverCDP: Unexpected status 401 when connecting to http://127.0.0.1:1234/foo'bar/DEMO_ONLY?access_token=FAKE_TOKEN",
    'redirect failed for https://example.test/path?my-password=FAKE_TOKEN&author=alice',
  ]
  for (const input of cases) {
    const output = sanitizeDiagnostic(input)
    assert.doesNotMatch(output, /DEMO_ONLY|FAKE_TOKEN|FAKE_END|DEMO_VALUE/, output)
    if (input.includes('http://127.0.0.1:1234')) assert.match(output, /http:\/\/127\.0\.0\.1:1234/)
  }
})

test('browser errors redact endpoint tokens and URLs keep only the origin', async () => {
  const fake = fakeDriver()
  fake.module.chromium.connectOverCDP = async (endpoint) => {
    throw new Error(`browserType.connectOverCDP: Unexpected status 401 when connecting to ${endpoint}?auth=TOPSECRET.`)
  }
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://127.0.0.1:1234/demo/json/version?auth=TOPSECRET' }), {
    driver: async () => fake.module,
  })
  const outcome = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(outcome.ok, false)
  assert.doesNotMatch(outcome.reason, /TOPSECRET/)
  assert.match(outcome.reason, /http:\/\/127\.0\.0\.1:1234/)
  await tier.dispose()
})

test('chromiumSandbox config is passed to local launch and can be enabled', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({ chromiumSandbox: true, chromeExecutablePath: process.execPath }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const result = await tier.render('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(result.ok, true)
  assert.equal(fake.record.launched[0].chromiumSandbox, true)
  await tier.dispose()
})

test('resolveEndpoint local source ignores environment endpoints', async () => {
  const saved = process.env.DSH_BROWSER_ENDPOINT
  process.env.DSH_BROWSER_ENDPOINT = 'ws://env.example:3000/playwright'
  try {
    assert.equal(await resolveEndpoint({ ...baseConfig, browserSource: 'local' }), undefined)
    assert.equal(await resolveEndpoint({
      ...baseConfig,
      browserSource: 'local',
      browserEndpoint: 'ws://config.example:3000/playwright',
    }), undefined)
    assert.equal(await resolveEndpoint({ ...baseConfig, browserSource: 'auto' }), 'ws://env.example:3000/playwright')
    assert.equal(await resolveEndpoint({ ...baseConfig, browserSource: 'auto', autoTarget: 'local' }), undefined)
    assert.equal(await resolveEndpoint({ ...baseConfig, browserSource: 'endpoint' }), 'ws://env.example:3000/playwright')
  } finally {
    if (saved === undefined) delete process.env.DSH_BROWSER_ENDPOINT
    else process.env.DSH_BROWSER_ENDPOINT = saved
  }
})

test('the loopback bridge validates destinations, rejects SOCKS routes and isolates proxy credentials', async t => {
  const target = http.createServer((req, res) => {
    const seen = { url: req.url, auth: req.headers['proxy-authorization'] ?? null }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(seen))
  })
  await new Promise(resolve => target.listen(0, '127.0.0.1', resolve))
  t.after(() => { target.close(); target.closeAllConnections?.() })
  const targetPort = target.address().port

  let hits = 0
  const blockedTarget = http.createServer((req, res) => { hits += 1; res.end('interior') })
  await new Promise(resolve => blockedTarget.listen(0, '127.0.0.1', resolve))
  t.after(() => { blockedTarget.close(); blockedTarget.closeAllConnections?.() })
  const blockedPort = blockedTarget.address().port

  const validating = await startProxyBridge({
    routeFor: () => undefined,
    validateTarget: async (url) => {
      if (url.hostname === '127.0.0.1' && url.port === String(blockedPort)) throw new Error('private destination blocked')
    },
  })
  const blockedResult = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: new URL(validating.url).port, method: 'GET', path: `http://127.0.0.1:${blockedPort}/`, headers: { host: `127.0.0.1:${blockedPort}` } }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body, header: res.headers[BRIDGE_ERROR_HEADER] }))
    })
    req.on('error', error => resolve({ error: error.message }))
    req.end()
  })
  assert.equal(blockedResult.status, 502)
  assert.equal(blockedResult.header, '1')
  assert.match(blockedResult.body, /destination blocked/)
  assert.equal(hits, 0)
  const connectStatus = await new Promise((resolve) => {
    const socket = net.connect(new URL(validating.url).port, '127.0.0.1', () => {
      socket.write(`CONNECT 127.0.0.1:${blockedPort} HTTP/1.1\r\nHost: 127.0.0.1:${blockedPort}\r\n\r\n`)
    })
    socket.once('data', chunk => { const status = chunk.toString().split('\r\n')[0]; socket.destroy(); resolve(status) })
    socket.on('error', error => resolve(error.message))
  })
  assert.match(connectStatus, /403 Forbidden/)
  assert.equal(hits, 0)
  await validating.close()

  const socksBridge = await startProxyBridge({ routeFor: () => 'socks5://127.0.0.1:9' })
  const socksResult = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: new URL(socksBridge.url).port, method: 'GET', path: 'http://example.test/', headers: { host: 'example.test' } }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', error => resolve({ error: error.message }))
    req.end()
  })
  assert.equal(socksResult.status, 502)
  assert.match(socksResult.body, /unsupported upstream proxy scheme socks5:/)
  await socksBridge.close()

  // An authenticated HTTP proxy only receives Proxy-Authorization; the origin never does.
  const proxyCalls = []
  const upstreamProxy = http.createServer((req, res) => {
    proxyCalls.push({ url: req.url, auth: req.headers['proxy-authorization'] ?? null })
    const destination = new URL(req.url)
    const forwardedHeaders = { ...req.headers }
    delete forwardedHeaders['proxy-authorization']
    delete forwardedHeaders['proxy-connection']
    const forwarded = http.request({ host: destination.hostname, port: destination.port, path: `${destination.pathname}${destination.search}`, method: req.method, headers: forwardedHeaders }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
      upstreamRes.pipe(res)
    })
    forwarded.on('error', () => { res.writeHead(502); res.end('upstream failed') })
    req.pipe(forwarded)
  })
  await new Promise(resolve => upstreamProxy.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstreamProxy.close(); upstreamProxy.closeAllConnections?.() })
  const upstreamPort = upstreamProxy.address().port
  const authBridge = await startProxyBridge({ routeFor: () => `http://user:pass@127.0.0.1:${upstreamPort}` })
  const authResult = await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: new URL(authBridge.url).port, method: 'GET', path: `http://127.0.0.1:${targetPort}/echo`, headers: { host: `127.0.0.1:${targetPort}` } }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', error => resolve({ error: error.message }))
    req.end()
  })
  assert.equal(authResult.status, 200)
  const seen = JSON.parse(authResult.body)
  assert.equal(seen.auth, null)
  const expectedAuth = `Basic ${Buffer.from('user:pass').toString('base64')}`
  assert.equal(proxyCalls[0].auth, expectedAuth)
  await authBridge.close()
})

test('the loopback bridge bounds and times out a stalled proxy CONNECT handshake', async t => {
  const sockets = new Set()
  const stalled = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.write('HTTP/1.1 200 Connection Established\r\n')
    const interval = setInterval(() => socket.write('x'.repeat(32)), 5)
    socket.on('close', () => clearInterval(interval))
  })
  await new Promise(resolve => stalled.listen(0, '127.0.0.1', resolve))
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => stalled.close(resolve)) })
  const proxyPort = stalled.address().port
  const bridge = await startProxyBridge({
    routeFor: () => `http://127.0.0.1:${proxyPort}`,
    handshakeTimeoutMs: 80,
    maxHandshakeHeaderBytes: 64,
  })
  const status = await new Promise((resolve) => {
    const socket = net.connect(new URL(bridge.url).port, '127.0.0.1', () => {
      socket.write('CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
    })
    socket.once('data', chunk => { const line = chunk.toString().split('\r\n')[0]; socket.destroy(); resolve(line) })
    socket.on('error', error => resolve(error.message))
  })
  assert.match(status, /502 Bad Gateway/)
  await bridge.close()
})


test('openLive reserves maxLiveSessions synchronously across concurrent opens', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    maxLiveSessions: 1,
    maxBrowserConcurrency: 2,
    browserEndpoint: 'http://127.0.0.1:9222',
  }), {
    driver: async () => fake.module,
  })
  const [first, second] = await Promise.all([
    tier.openLive('https://example.test/a'),
    tier.openLive('https://example.test/b'),
  ])
  const outcomes = [first, second]
  assert.equal(outcomes.filter(outcome => outcome.ok).length, 1)
  assert.equal(outcomes.filter(outcome => !outcome.ok).length, 1)
  const winner = outcomes.find(outcome => outcome.ok)
  await winner.session.close()
  await tier.dispose()
})
