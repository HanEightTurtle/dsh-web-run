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
import { Config, WebRunRuntime } from '../index.js'
import { BrowserTier, playwrightProxy, playwrightBypass, resolveEndpoint, findLocalExecutable, localExecutables, resolveUserDataDir } from '../lib/browser.js'
import { sanitizeDiagnostic } from '../lib/fetch-utils.js'
import { BRIDGE_ERROR_HEADER, startProxyBridge } from '../lib/proxy-bridge.js'
import { snapshotControls } from '../lib/document.js'
import { offlineBrowser, recordsUrl } from './browser-sample.mjs'

const RENDERED = '<html><body><h1>from the fake browser</h1><p>' + 'x'.repeat(400) + '</p></body></html>'

/**
 * A fake playwright driver that records what the tier asked it to do.
 * @param {object} options - response overrides, failures and async driver hooks.
 * @returns {object} the driver plus its record.
 */
function fakeDriver(options = {}) {
  const record = {
    connected: [], connectCalls: [], cdpCalls: [],
    contexts: [], closed: 0, launched: [], persistent: [],
    pagesOpened: 0, pagesClosed: 0, pageCloseCalls: 0, pages: [], browsers: [],
    routePattern: undefined, routeHandler: undefined,
    pageRouteHandler: undefined, contextRouteHandler: undefined,
    pageRouteInstalled: 0, contextRouteInstalled: 0,
    wsRouteInstalled: 0, wsHandler: undefined, existingContexts: [],
  }
  const makePage = () => {
    record.pagesOpened += 1
    const handlers = new Map()
    const mainFrame = {}
    const emit = (event, ...args) => {
      for (const handler of [...(handlers.get(event) ?? [])]) handler(...args)
    }
    const page = {
      closed: false,
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, new Set())
        handlers.get(event).add(handler)
      },
      once(event, handler) {
        const wrapped = (...args) => {
          page.off(event, wrapped)
          handler(...args)
        }
        page.on(event, wrapped)
      },
      off(event, handler) {
        handlers.get(event)?.delete(handler)
      },
      emit(event, ...args) {
        emit(event, ...args)
      },
      listenerCount(event) {
        return handlers.get(event)?.size ?? 0
      },
      mainFrame() { return mainFrame },
      async route(pattern, handler) {
        record.routePattern = pattern
        record.routeHandler = handler
        record.pageRouteHandler = handler
        record.pageRouteInstalled += 1
      },
      async routeWebSocket(_pattern, handler) {
        if (typeof options.failRouteWebSocket === 'string') throw new Error(options.failRouteWebSocket)
        if (options.failRouteWebSocket === true) throw new Error('Another client is already routing WebSockets')
        record.wsRouteInstalled += 1
        record.wsHandler = handler
      },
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
          emit('response', candidate)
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
      async close() {
        record.pageCloseCalls += 1
        if (page.closed) return
        page.closed = true
        record.pagesClosed += 1
        emit('close')
      },
    }
    record.pages.push(page)
    return page
  }
  const makeContext = (settings, { existing = false, recordContext = true } = {}) => {
    const pages = new Set()
    const handlers = new Map()
    const context = {
      closed: false,
      isClosed() { return context.closed },
      async route(pattern, handler) {
        if (typeof options.failContextRouteTimes === 'number' && options.failContextRouteTimes > 0) {
          options.failContextRouteTimes -= 1
          throw new Error('context route install failed')
        }
        await options.beforeContextRoute?.()
        record.routePattern = pattern
        record.routeHandler = handler
        record.contextRouteHandler = handler
        record.contextRouteInstalled += 1
      },
      async routeWebSocket(_pattern, handler) {
        record.wsRouteInstalled += 1
        record.wsHandler = handler
      },
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, new Set())
        handlers.get(event).add(handler)
      },
      once(event, handler) {
        const wrapped = (...args) => {
          context.off(event, wrapped)
          handler(...args)
        }
        context.on(event, wrapped)
      },
      off(event, handler) {
        handlers.get(event)?.delete(handler)
      },
      listenerCount(event) {
        return handlers.get(event)?.size ?? 0
      },
      async newPage() {
        await options.beforeNewPage?.()
        if (context.closed) throw new Error('context is closed')
        const page = makePage()
        pages.add(page)
        page.once('close', () => pages.delete(page))
        return page
      },
      async close() {
        if (context.closed) return
        context.closed = true
        settings.closed = true
        settings.closeCount = (settings.closeCount ?? 0) + 1
        await Promise.all([...pages].map(page => page.close()))
        for (const handler of [...(handlers.get('close') ?? [])]) handler()
      },
      existing,
    }
    if (!existing && recordContext) record.contexts.push(settings)
    if (existing) record.existingContexts.push(context)
    return context
  }
  const makeBrowser = (kind) => {
    const allContexts = Array.isArray(options.defaultContexts)
      ? [...options.defaultContexts]
      : (options.withDefaultContext === true ? [makeContext({}, { existing: true })] : [])
    const browser = Object.assign(new EventEmitter(), {
      connected: true,
      isConnected() { return browser.connected },
      contexts() { return allContexts.filter(context => !context.closed) },
      async newContext(settings) {
        await options.beforeContext?.()
        const context = makeContext(settings)
        allContexts.push(context)
        return context
      },
      async close() {
        record.closed += 1
        browser.connected = false
        browser.emit('disconnected')
      },
      kind,
    })
    record.browsers.push(browser)
    return browser
  }
  return {
    record,
    module: {
      chromium: {
        executablePath() { return options.browserExecutablePath ?? process.execPath },
        async connect(endpoint, settings) {
          record.connectCalls.push({ endpoint, settings })
          await options.beforeConnect?.()
          return makeBrowser('endpoint')
        },
        async connectOverCDP(endpoint, settings) {
          record.connected.push(endpoint)
          record.cdpCalls.push({ endpoint, settings })
          await options.beforeConnect?.()
          return makeBrowser('cdp')
        },
        async launch(settings) {
          if (options.failLaunch === true) throw new Error('Executable doesn\'t exist')
          record.launched.push(settings)
          return makeBrowser('launch')
        },
        async launchPersistentContext(userDataDir, settings) {
          if (options.failLaunch === true) throw new Error('Executable doesn\'t exist')
          record.persistent.push({ userDataDir, settings })
          const browser = Object.assign(new EventEmitter(), {
            connected: true,
            isConnected() { return browser.connected },
          })
          const context = makeContext(settings, { existing: false, recordContext: false })
          context.browser = () => browser
          const originalClose = context.close
          context.close = async () => {
            if (context.closed) return
            await originalClose()
            record.closed += 1
            browser.connected = false
            browser.emit('disconnected')
          }
          return context
        },
      },
    },
  }
}

const baseConfig = Config({})

const ctx = { get: () => undefined, logger: { debug: () => {}, warn: () => {}, info: () => {} } }

/** Exercise the same open and close path as a short-lived web_run document. */
async function openAndClose(tier, url = 'https://example.test/', signal = AbortSignal.timeout(5000)) {
  const opened = await tier.openLive(url, { signal })
  if (opened.ok) await opened.session.close()
  return opened
}

test('only complete row labels carry a DOM row identity, independent of the control refs', async () => {
  const { session } = await offlineBrowser.openLive(recordsUrl)
  session.page.evaluate(() => {
    const rows = document.querySelectorAll('tr')
    rows[2].firstElementChild.textContent = rows[1].firstElementChild.textContent
    rows[3].firstElementChild.textContent = 'x'.repeat(41)
  })
  const { controls } = await snapshotControls(session.page, 6)
  assert.deepEqual(Array.from(controls, c => c.ref), [1, 2, 3, 4, 5, 6])
  assert.ok(controls[0].rowUid)
  assert.equal(controls[0].rowUid, controls[1].rowUid)
  assert.equal(controls[0].rowLabel, controls[2].rowLabel)
  assert.notEqual(controls[0].rowUid, controls[2].rowUid)
  assert.equal(controls[4].rowLabel, 'x'.repeat(40))
  assert.equal(controls[4].rowUid, undefined)
})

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
  const result = await openAndClose(tier)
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

test('openLive retains usable timeout responses but releases failed navigations', async t => {
  for (const [options, failure] of [
    [{ gotoTimeout: true }],
    [{ gotoTimeout: true, timeoutResponses: [] }, /Timeout/],
    [{ gotoTimeout: true, status: 302, headers: { location: '/next' } }, /Timeout/],
    [{ gotoTimeout: true, pageUrl: 'about:blank' }, /Timeout/],
    [{ failGoto: true }, /ERR_NAME_NOT_RESOLVED/],
    [{ nullResponse: true }, /no HTTP response/],
    [{ html: '' }, /empty document/],
  ]) {
    const fake = fakeDriver(options)
    const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
      driver: async () => fake.module,
    })
    t.after(() => tier.dispose())
    const result = await openAndClose(tier)
    if (failure) {
      assert.equal(result.ok, false)
      assert.match(result.reason, failure)
    } else {
      assert.equal(result.ok, true)
      assert.equal(result.timedOut, true)
      assert.equal(result.html, RENDERED)
    }
    assert.equal(fake.record.pageCloseCalls, 1)
    assert.equal(tier.pendingLive, 0)
    assert.equal(tier.liveSessions.size, 0)
    assert.equal(tier.activeLeases.size, 0)
    assert.equal(tier.activeRenders, 0)
  }
})

test('browserEndpoint WebSocket paths without /devtools/ auto-use chromium.connect', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    browserEndpoint: 'ws://browser.local:3000/chromium/playwright',
    connectMode: 'auto',
  }), {
    driver: async () => fake.module,
  })
  const result = await openAndClose(tier)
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
  await openAndClose(tier)
  assert.equal(fake.record.connectCalls.length, 1)
  assert.equal(fake.record.connected.length, 0)
  await tier.dispose()
})

test('resolveUserDataDir uses an explicit path or a per-user default directory', () => {
  const env = { HOME: '/home/alice', XDG_DATA_HOME: '/data/xdg' }
  assert.equal(resolveUserDataDir('', env, 'linux'), '/data/xdg/dsh-web-run/chromium-profile')
  assert.equal(resolveUserDataDir('', { HOME: '/home/alice' }, 'linux'), '/home/alice/.local/share/dsh-web-run/chromium-profile')
  assert.equal(resolveUserDataDir('~/profiles/run', env, 'linux'), '/home/alice/profiles/run')
  assert.equal(resolveUserDataDir('', { HOME: '/Users/alice' }, 'darwin'), '/Users/alice/Library/Application Support/dsh-web-run/chromium-profile')
  assert.equal(
    resolveUserDataDir('', { USERPROFILE: 'C:\\Users\\alice', LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' }, 'win32'),
    'C:\\Users\\alice\\AppData\\Local\\dsh-web-run\\chromium-profile',
  )
  assert.equal(resolveUserDataDir('/tmp/explicit-profile', env, 'linux'), '/tmp/explicit-profile')
})

test('default local launch opens an ordinary persistent profile with per-document pages', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({ chromeExecutablePath: process.execPath }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
    userDataDir: (config) => resolveUserDataDir(config.userDataDir, { HOME: '/home/tester' }, 'linux'),
  })
  const first = await openAndClose(tier, 'https://example.test/a')
  const second = await openAndClose(tier, 'https://example.test/b')
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(fake.record.persistent.length, 1)
  assert.equal(fake.record.persistent[0].userDataDir, '/home/tester/.local/share/dsh-web-run/chromium-profile')
  assert.equal(fake.record.contexts.length, 0, 'persistent mode must not create isolated contexts')
  assert.equal(fake.record.pagesOpened, 2)
  assert.equal(fake.record.pagesClosed, 2, 'each render closes only its page')
  assert.equal(fake.record.closed, 0, 'the shared persistent context stays open')
  await tier.dispose()
  assert.equal(fake.record.closed, 1)
})

test('a configured userDataDir is passed to launchPersistentContext', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({ chromeExecutablePath: process.execPath, userDataDir: '/tmp/custom-profile' }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const result = await openAndClose(tier)
  assert.equal(result.ok, true)
  assert.equal(fake.record.persistent[0].userDataDir, '/tmp/custom-profile')
  await tier.dispose()
})

test('isolated true restores the anonymous isolated-context path for local and endpoint', async () => {
  const localFake = fakeDriver()
  const local = new BrowserTier(ctx, Config({
    chromeExecutablePath: process.execPath,
    userDataDir: '/tmp/ignored-profile',
    isolated: true,
  }), {
    driver: async () => localFake.module,
    endpoint: async () => undefined,
  })
  const localResult = await openAndClose(local)
  assert.equal(localResult.ok, true)
  assert.equal(localFake.record.persistent.length, 0)
  assert.equal(localFake.record.launched.length, 1)
  assert.equal(localFake.record.contexts.length, 1)
  assert.equal(localFake.record.contexts[0].closed, true)
  await local.dispose()

  const endpointFake = fakeDriver({ withDefaultContext: true })
  const endpoint = new BrowserTier(ctx, { ...baseConfig, isolated: true, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => endpointFake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const endpointResult = await openAndClose(endpoint)
  assert.equal(endpointResult.ok, true)
  assert.equal(endpointFake.record.contexts.length, 1)
  assert.equal(endpointFake.record.contexts[0].closed, true)
  assert.equal(endpointFake.record.existingContexts.length, 1)
  assert.equal(endpointFake.record.pagesOpened, 1)
  await endpoint.dispose()
})

test('endpoint ordinary page reuses the existing default context and touches only its page', async () => {
  const fake = fakeDriver({ withDefaultContext: true })
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  await tier.browser()
  const existing = fake.record.existingContexts[0]
  const existingPage = await existing.newPage()
  const first = await openAndClose(tier, 'https://example.test/a')
  const second = await openAndClose(tier, 'https://example.test/b')
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(fake.record.contexts.length, 0, 'existing default context must be reused, not replaced')
  assert.equal(fake.record.contextRouteInstalled, 0, 'shared context must not receive context-wide routes')
  assert.equal(fake.record.pageRouteInstalled, 2, 'route policy should be page-scoped')
  assert.equal(existingPage.closed, false, 'pre-existing endpoint pages must stay open')
  assert.equal(fake.record.pagesOpened, 3)
  assert.equal(fake.record.pagesClosed, 2)
  assert.equal(existing.closed, false)
  await tier.dispose()
  assert.equal(existingPage.closed, false)
  assert.equal(existing.closed, false)
})

test('endpoint ordinary page ignores configured proxy and reuses the existing default context', async () => {
  const fake = fakeDriver({ withDefaultContext: true })
  const tier = new BrowserTier(ctx, Config({
    browserEndpoint: 'http://browser.local:3000',
    proxy: 'http://proxy.local:8080',
    isolated: false,
  }), {
    driver: async () => fake.module,
    endpoint: async (current) => current.browserEndpoint,
  })
  const outcome = await openAndClose(tier)
  assert.equal(outcome.ok, true)
  assert.equal(fake.record.contexts.length, 0, 'existing default context must be reused')
  assert.equal(fake.record.contexts[0], undefined)
  assert.equal(fake.record.pageRouteInstalled, 1)
  await tier.dispose()
})

test('endpoint ordinary page rejects context overrides that the existing context owns', async () => {
  for (const [config, pattern] of [
    [{ browserEndpoint: 'http://browser.local:3000', userAgent: 'custom-agent' }, /cannot apply userAgent/],
    [{ browserEndpoint: 'http://browser.local:3000', ignoreHttpsErrors: true }, /cannot apply ignoreHttpsErrors/],
  ]) {
    const fake = fakeDriver({ withDefaultContext: true })
    const tier = new BrowserTier(ctx, Config(config), {
      driver: async () => fake.module,
      endpoint: async (current) => current.browserEndpoint,
    })
    await assert.rejects(tier.probe(), pattern)
    const outcome = await openAndClose(tier)
    assert.equal(outcome.ok, false)
    assert.match(outcome.reason, pattern)
    assert.match(outcome.reason, /isolated: true/)
    assert.equal(fake.record.contexts.length, 0)
    await tier.dispose()
  }
})

test('endpoint ordinary page rejects a proxy route the existing context cannot apply', async () => {
  const fake = fakeDriver({ withDefaultContext: true })
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    proxyFor: () => 'http://proxy.local:8080',
  })
  const outcome = await openAndClose(tier)
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /DSH proxy route/)
  assert.match(outcome.reason, /isolated: true/)
  assert.equal(fake.record.contexts.length, 0)
  await tier.dispose()
})

async function callHandler(handler, url, { resourceType = 'document', frame = null } = {}) {
  const request = {
    url: () => url,
    isNavigationRequest: () => resourceType === 'document',
    frame: () => frame,
    resourceType: () => resourceType,
    redirectedFrom: () => undefined,
  }
  let action
  await handler({
    request: () => request,
    abort: async (reason) => { action = `abort:${reason}` },
    continue: async () => { action = 'continue' },
  })
  return action
}

test('plugin-created shared endpoint context stays plugin-owned across calls', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    browserEndpoint: 'http://browser.local:3000',
    userAgent: 'custom-agent',
  }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const first = await openAndClose(tier, 'https://example.test/a')
  const second = await openAndClose(tier, 'https://example.test/b')
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(fake.record.contexts.length, 1, 'plugin-created context should be reused')
  assert.equal(fake.record.contexts[0].userAgent, 'custom-agent')
  assert.equal(fake.record.contextRouteInstalled, 1)
  assert.equal(fake.record.pageRouteInstalled, 0)
  await tier.dispose()
  assert.equal(fake.record.contexts[0].closed, true)
})

test('plugin-created shared endpoint context ignores the configured proxy unless isolated', async () => {
  const ordinaryFake = fakeDriver()
  const ordinary = new BrowserTier(ctx, Config({
    browserEndpoint: 'http://browser.local:3000',
    proxy: 'http://proxy.local:8080',
    isolated: false,
  }), {
    driver: async () => ordinaryFake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const ordinaryResult = await openAndClose(ordinary)
  assert.equal(ordinaryResult.ok, true)
  assert.equal(ordinaryFake.record.contexts.length, 1)
  assert.notEqual(ordinaryFake.record.contexts[0].proxy?.server, 'http://proxy.local:8080')
  await ordinary.dispose()

  const isolatedFake = fakeDriver()
  const isolated = new BrowserTier(ctx, Config({
    browserEndpoint: 'http://browser.local:3000',
    proxy: 'http://proxy.local:8080',
    isolated: true,
  }), {
    driver: async () => isolatedFake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const isolatedResult = await openAndClose(isolated)
  assert.equal(isolatedResult.ok, true)
  assert.equal(isolatedFake.record.contexts.length, 1)
  assert.equal(isolatedFake.record.contexts[0].proxy?.server, 'http://proxy.local:8080')
  await isolated.dispose()
})

test('plugin-created shared endpoint context rejects a later incompatible proxy route', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    proxyFor: (url) => url.hostname === 'proxied.test' ? 'http://proxy.local:8080' : undefined,
  })
  const first = await openAndClose(tier, 'https://direct.test/')
  assert.equal(first.ok, true)
  const second = await openAndClose(tier, 'https://proxied.test/')
  assert.equal(second.ok, false)
  assert.match(second.reason, /cannot apply the proxy route/)
  assert.match(second.reason, /isolated: true/)
  assert.equal(fake.record.contexts.length, 1)
  await tier.dispose()
})

test('existing endpoint default context rejects later requests and sockets needing a DSH proxy', async () => {
  const fake = fakeDriver({ withDefaultContext: true })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    proxyFor: (url) => url.hostname === 'direct.test' ? undefined : 'http://proxy.local:8080',
    validateTarget: async (url) => new URL(url),
  })
  const opened = await tier.openLive('https://direct.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(opened.ok, true)
  assert.equal(await callHandler(fake.record.pageRouteHandler, 'https://needs-proxy.test/app.js', { resourceType: 'script' }), 'abort:blockedbyclient')
  assert.match(opened.session.blocked.reason, /existing default browser context cannot apply the DSH proxy route/)
  const wsClosed = []
  let wsConnected = false
  await fake.record.wsHandler({
    url: () => 'wss://needs-proxy.test/ws',
    close: (options) => { wsClosed.push(options) },
    connectToServer: () => { wsConnected = true },
  })
  assert.equal(wsClosed.length, 1)
  assert.equal(wsConnected, false)
  assert.match(opened.session.blocked.reason, /existing default browser context cannot apply the DSH proxy route/)
  await opened.session.close()
  const later = await openAndClose(tier, 'https://needs-proxy.test/')
  assert.equal(later.ok, false)
  assert.match(later.reason, /DSH proxy route/)
  await tier.dispose()
})

test('existing endpoint default context closes the page when a redirect hop needs a DSH proxy', async () => {
  const fake = fakeDriver({ withDefaultContext: true })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    proxyFor: (url) => url.hostname === 'direct.test' ? undefined : 'http://proxy.local:8080',
    validateTarget: async (url) => new URL(url),
  })
  const opened = await tier.openLive('https://direct.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(opened.ok, true)
  const page = opened.session.page
  const previous = { redirectedFrom: () => undefined }
  page.emit('request', {
    url: () => 'https://needs-proxy.test/redirected',
    redirectedFrom: () => previous,
    isNavigationRequest: () => true,
    frame: () => page.mainFrame(),
  })
  await setImmediate()
  assert.equal(page.closed, true)
  assert.match(opened.session.blocked.reason, /DSH proxy route/)
  assert.equal(opened.session.blocked.code, 'WEB_BLOCKED_URL')
  await tier.dispose()
})

test('owned contexts install context-level HTTP routes while external default contexts stay page-scoped', async () => {
  const isolatedFake = fakeDriver({ withDefaultContext: true })
  const isolated = new BrowserTier(ctx, Config({
    browserEndpoint: 'http://browser.local:3000',
    isolated: true,
  }), {
    driver: async () => isolatedFake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const opened = await isolated.openLive('https://direct.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(opened.ok, true)
  assert.equal(isolatedFake.record.contextRouteInstalled, 1)
  assert.equal(isolatedFake.record.pageRouteInstalled, 0)
  const unmanagedPage = { mainFrame: () => ({ popup: true }) }
  const popupAction = await callHandler(isolatedFake.record.contextRouteHandler, 'https://popup.test/', {
    frame: { page: () => unmanagedPage },
  })
  assert.equal(popupAction, 'abort:blockedbyclient')
  const opener = isolatedFake.record.pages[0]
  const managedAction = await callHandler(isolatedFake.record.contextRouteHandler, 'https://direct.test/app.js', {
    resourceType: 'script',
    frame: { page: () => opener },
  })
  assert.equal(managedAction, 'continue')
  await opened.session.close()
  await isolated.dispose()

  const externalFake = fakeDriver({ withDefaultContext: true })
  const external = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => externalFake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const externalOpened = await external.openLive('https://direct.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(externalOpened.ok, true)
  assert.equal(externalFake.record.contextRouteInstalled, 0)
  assert.equal(externalFake.record.pageRouteInstalled, 1)
  await externalOpened.session.close()
  await external.dispose()
})

test('cancelling while a shared page is being created closes the late page', async () => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fake = fakeDriver({
    withDefaultContext: true,
    beforeNewPage: () => {
      entered.resolve()
      return release.promise
    },
  })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const controller = new AbortController()
  const rendering = openAndClose(tier, 'https://direct.test/', controller.signal)
  await entered.promise
  controller.abort()
  release.resolve()
  const outcome = await rendering
  await setImmediate()
  assert.equal(outcome.ok, false)
  assert.equal(fake.record.pagesOpened, 1)
  assert.equal(fake.record.pagesClosed, 1)
  assert.equal(fake.record.pageCloseCalls, 1)
  await tier.dispose()
})

test('cancelling a probe while its shared page is being created closes the late page', async () => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fake = fakeDriver({
    withDefaultContext: true,
    beforeNewPage: () => {
      entered.resolve()
      return release.promise
    },
  })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const controller = new AbortController()
  const probing = tier.probe(controller.signal)
  await entered.promise
  controller.abort()
  release.resolve()
  await assert.rejects(probing, /closed|abort/i)
  await setImmediate()
  assert.equal(fake.record.pagesOpened, 1)
  assert.equal(fake.record.pagesClosed, 1)
  await tier.dispose()
})

test('dispose during a live open closes the page and returns failure', async () => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fake = fakeDriver({
    beforeGoto: () => {
      entered.resolve()
      return release.promise
    },
  })
  const tier = new BrowserTier(ctx, Config({ chromeExecutablePath: process.execPath }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const opening = tier.openLive('https://direct.test/', { signal: AbortSignal.timeout(5000) })
  await entered.promise
  const disposing = tier.dispose()
  release.resolve()
  const outcome = await opening
  await disposing
  assert.equal(outcome.ok, false)
  assert.equal(tier.liveSessions.size, 0)
  assert.equal(fake.record.pagesOpened, 1)
  assert.equal(fake.record.pagesClosed, 1)
})

test('a retry waits for an abandoned launch and its late close, but can itself be cancelled', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const closed = Promise.withResolvers()
  const fake = fakeDriver()
  const originalLaunch = fake.module.chromium.launch
  fake.module.chromium.launch = async (settings) => {
    const browser = await originalLaunch(settings)
    if (fake.record.launched.length === 1) {
      entered.resolve()
      await release.promise
      const close = browser.close
      browser.close = async () => { await close(); await closed.promise }
    }
    return browser
  }
  const tier = new BrowserTier(ctx, Config({
    chromeExecutablePath: process.execPath,
    isolated: true,
    browserIdleTimeoutMs: 0,
    maxBrowserConcurrency: 1,
  }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  t.after(() => tier.dispose())
  const controller = new AbortController()
  const opening = tier.openLive('https://example.test/', { signal: controller.signal })
  await entered.promise
  controller.abort()
  assert.equal((await opening).ok, false)
  assert.equal(tier.connection, undefined, 'the cancelled launch must not stay cached')
  assert.equal(tier.activeRenders, 0)

  const impatient = new AbortController()
  const waiting = openAndClose(tier, 'https://example.test/', impatient.signal)
  await setImmediate()
  assert.equal(fake.record.launched.length, 1, 'still launching')
  impatient.abort()
  assert.equal((await waiting).ok, false)

  const retry = openAndClose(tier)
  release.resolve()
  await setImmediate()
  assert.equal(fake.record.closed, 1, 'the late browser must be closed')
  t.mock.timers.tick(3001)
  await setImmediate()
  assert.equal(fake.record.launched.length, 1, 'the cleanup timeout must not unlock a pending close')
  closed.resolve()
  assert.equal((await retry).ok, true)
  assert.equal(fake.record.launched.length, 2)
  assert.equal(tier.consecutiveOpenFailures, 0)
  assert.equal(tier.activeRenders, 0)
})

test('dispose interrupts a retry and bounds its wait for an abandoned connection', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const fake = fakeDriver({ beforeConnect() { entered.resolve(); return release.promise } })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
  })
  const controller = new AbortController()
  const first = openAndClose(tier, 'https://example.test/', controller.signal)
  await entered.promise
  controller.abort()
  assert.equal((await first).ok, false)
  const retry = openAndClose(tier)
  await setImmediate()
  const disposing = tier.dispose()
  assert.equal((await retry).ok, false)
  await setImmediate()
  t.mock.timers.tick(3001)
  await disposing
  release.resolve()
  await setImmediate()
  assert.equal(fake.record.cdpCalls.length, 1)
  assert.equal(fake.record.closed, 1)
  assert.equal(tier.consecutiveOpenFailures, 0)
})

test('cancelling the first launch waiter does not abort the other open or count a failure', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const fake = fakeDriver({ beforeConnect() { entered.resolve(); return release.promise } })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
  })
  t.after(() => tier.dispose())
  const controller = new AbortController()
  const first = openAndClose(tier, 'https://example.test/first', controller.signal)
  await entered.promise
  const second = openAndClose(tier, 'https://example.test/second')
  await setImmediate()
  controller.abort()
  assert.equal((await first).ok, false)
  release.resolve()
  assert.equal((await second).ok, true)
  assert.equal(fake.record.cdpCalls.length, 1)
  assert.equal(tier.consecutiveOpenFailures, 0)
  assert.equal(tier.activeRenders, 0)
})

test('cancelling one waiter during shared context creation leaves it for other callers', async () => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fake = fakeDriver({
    beforeContext: () => {
      entered.resolve()
      return release.promise
    },
  })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const controller = new AbortController()
  const first = openAndClose(tier, 'https://direct.test/', controller.signal)
  await entered.promise
  controller.abort()
  const firstOutcome = await first
  assert.equal(firstOutcome.ok, false)
  release.resolve()
  const second = await openAndClose(tier, 'https://direct.test/')
  assert.equal(second.ok, true)
  assert.equal(fake.record.contexts.length, 1)
  await tier.dispose()
})

test('closing live documents removes shared context close listeners', async () => {
  const fake = fakeDriver({ withDefaultContext: true })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  for (let i = 0; i < 4; i++) {
    const opened = await tier.openLive(`https://direct.test/${i}`, { signal: AbortSignal.timeout(5000) })
    assert.equal(opened.ok, true)
    await opened.session.close()
  }
  assert.equal(tier.liveSessions.size, 0)
  assert.equal(fake.record.existingContexts[0].listenerCount('close'), 0)
  await tier.dispose()
})

test('external default context WebSocket binding conflict does not fail the page load', async () => {
  const fake = fakeDriver({ withDefaultContext: true, failRouteWebSocket: true })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const result = await openAndClose(tier, 'https://direct.test/')
  assert.equal(result.ok, true)
  await tier.dispose()
})

test('external default context other WebSocket route failures reject the page', async () => {
  const fake = fakeDriver({ withDefaultContext: true, failRouteWebSocket: 'unknown driver failure' })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const result = await openAndClose(tier, 'https://direct.test/')
  assert.equal(result.ok, false)
  assert.match(result.reason, /unknown driver failure/)
  await tier.dispose()
})

test('ordinary CDP connections preserve the existing default context with noDefaults', async () => {
  const fake = fakeDriver({ withDefaultContext: true })
  const tier = new BrowserTier(ctx, Config({
    browserEndpoint: 'http://browser.local:9222',
    connectMode: 'cdp',
  }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const result = await openAndClose(tier, 'https://direct.test/')
  assert.equal(result.ok, true)
  assert.equal(fake.record.cdpCalls[0].settings.noDefaults, true)
  await tier.dispose()
})

test('remote isolated probe does not apply a real target proxy route', async t => {
  await withProxyPolicy(t, {
    HTTPS_PROXY: 'http://tls.test:8012',
    https_proxy: 'http://tls.test:8012',
  }, async () => {
    const fake = fakeDriver()
    const tier = new BrowserTier(ctx, Config({
      browserEndpoint: 'ws://browser.local:3000/playwright',
      connectMode: 'endpoint',
      isolated: true,
    }), {
      driver: async () => fake.module,
      endpoint: async (config) => config.browserEndpoint,
    })
    const result = await tier.probe()
    assert.equal(result.ok, true)
    assert.equal(fake.record.contexts.length, 1)
    assert.equal(fake.record.contexts[0].proxy, undefined)
    await tier.dispose()
  })
})

test('local persistent probe uses a temporary profile outside the configured directory', async () => {
  const configured = '/tmp/should-not-be-used-profile'
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    chromeExecutablePath: process.execPath,
    userDataDir: configured,
  }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const result = await tier.probe()
  assert.equal(result.ok, true)
  const dir = fake.record.persistent[0].userDataDir
  assert.notEqual(dir, configured)
  assert.match(dir, /dsh-web-run-probe-/)
  assert.equal(existsSync(dir), false, 'the temporary probe profile is cleaned after the probe')
  const later = await openAndClose(tier)
  assert.equal(later.ok, true)
  assert.equal(fake.record.persistent.length, 2)
  assert.equal(fake.record.persistent[1].userDataDir, configured)
  await tier.dispose()
})

test('endpoint probe ignores the explicit HTTP proxy in ordinary mode', async () => {
  const fake = fakeDriver({ withDefaultContext: true })
  const tier = new BrowserTier(ctx, Config({
    browserEndpoint: 'http://browser.local:3000',
    proxy: 'http://proxy.local:8080',
  }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const result = await tier.probe()
  assert.equal(result.ok, true)
  await tier.dispose()
})

test('concurrent shared pages wait for one HTTP route installation', async () => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fake = fakeDriver({
    beforeContextRoute: () => {
      entered.resolve()
      return release.promise
    },
  })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const first = tier.openLive('https://direct.test/a', { signal: AbortSignal.timeout(5000) })
  const second = tier.openLive('https://direct.test/b', { signal: AbortSignal.timeout(5000) })
  await entered.promise
  await setImmediate()
  assert.equal(fake.record.contextRouteInstalled, 0)
  assert.equal(fake.record.goto, undefined, 'no page may navigate before the shared route is installed')
  release.resolve()
  const outcomes = await Promise.all([first, second])
  assert.ok(outcomes.every(outcome => outcome.ok))
  assert.equal(fake.record.contextRouteInstalled, 1)
  for (const outcome of outcomes) await outcome.session.close()
  await tier.dispose()
})

test('a failed shared route installation rejects waiters and retries on a later page', async () => {
  const fake = fakeDriver({ failContextRouteTimes: 1 })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const [first, concurrent] = await Promise.all([
    tier.openLive('https://direct.test/a', { signal: AbortSignal.timeout(5000) }),
    tier.openLive('https://direct.test/b', { signal: AbortSignal.timeout(5000) }),
  ])
  assert.equal(first.ok, false)
  assert.equal(concurrent.ok, false)
  assert.match(first.reason, /context route install failed/)
  assert.match(concurrent.reason, /context route install failed/)
  const second = await tier.openLive('https://direct.test/c', { signal: AbortSignal.timeout(5000) })
  assert.equal(second.ok, true)
  assert.equal(fake.record.contextRouteInstalled, 1)
  await second.session.close()
  await tier.dispose()
})

test('cancelling openLive exits while shared newPage is still pending and then closes the late page', async () => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fake = fakeDriver({
    withDefaultContext: true,
    beforeNewPage: () => {
      entered.resolve()
      return release.promise
    },
  })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const controller = new AbortController()
  const rendering = openAndClose(tier, 'https://direct.test/', controller.signal)
  await entered.promise
  controller.abort()
  const outcome = await Promise.race([
    rendering,
    new Promise(resolve => setTimeout(() => resolve('timeout'), 200)),
  ])
  assert.notEqual(outcome, 'timeout')
  assert.equal(outcome.ok, false)
  assert.equal(tier.activeRenders, 0)
  assert.equal(tier.activeLeases.size, 0)
  release.resolve()
  await setImmediate()
  assert.equal(fake.record.pagesOpened, 1)
  assert.equal(fake.record.pagesClosed, 1)
  assert.equal(fake.record.pageCloseCalls, 1)
  await tier.dispose()
})

test('dispose exits openLive while shared newPage is still pending and releases the slot', async () => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fake = fakeDriver({
    withDefaultContext: true,
    beforeNewPage: () => {
      entered.resolve()
      return release.promise
    },
  })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const opening = tier.openLive('https://direct.test/', { signal: AbortSignal.timeout(5000) })
  await entered.promise
  await tier.dispose()
  const outcome = await Promise.race([
    opening,
    new Promise(resolve => setTimeout(() => resolve('timeout'), 200)),
  ])
  assert.notEqual(outcome, 'timeout')
  assert.equal(outcome.ok, false)
  assert.equal(tier.activeRenders, 0)
  assert.equal(tier.activeLeases.size, 0)
  release.resolve()
  await setImmediate()
  assert.equal(fake.record.pagesOpened, 1)
  assert.equal(fake.record.pagesClosed, 1)
  assert.equal(fake.record.pageCloseCalls, 1)
})

test('endpoint disconnect during shared context creation discards the late context and recovers', async () => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fake = fakeDriver({
    beforeContext: () => {
      entered.resolve()
      return release.promise
    },
  })
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const rendering = openAndClose(tier, 'https://direct.test/')
  await entered.promise
  const oldBrowser = fake.record.browsers[0]
  oldBrowser.emit('disconnected')
  release.resolve()
  const outcome = await rendering
  assert.equal(outcome.ok, false)
  assert.match(outcome.reason, /disconnected while creating the shared context/)
  await setImmediate()
  assert.equal(fake.record.contexts.length, 1)
  assert.equal(fake.record.contexts[0].closed, true)
  assert.equal(tier.endpointSharedContext, undefined)

  const next = await openAndClose(tier, 'https://direct.test/')
  assert.equal(next.ok, true)
  assert.equal(fake.record.contexts.length, 2)
  assert.notEqual(fake.record.contexts[1], fake.record.contexts[0])
  await tier.dispose()
})

test('probe does not leave cached shared resources for later formal requests', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({ browserEndpoint: 'http://browser.local:3000' }), {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const probed = await tier.probe()
  assert.equal(probed.ok, true)
  assert.equal(fake.record.contexts.length, 1)
  assert.equal(fake.record.contexts[0].closed, true)
  const later = await tier.openLive('https://direct.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(later.ok, true)
  assert.equal(fake.record.contexts.length, 2)
  assert.equal(fake.record.contexts[1].closed, undefined)
  await later.session.close()
  await tier.dispose()
})

test('cancelling a local persistent probe before launch never uses the configured profile', async () => {
  const configured = '/fake/configured-profile'
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({
    chromeExecutablePath: process.execPath,
    userDataDir: configured,
  }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const originalBridge = tier.bridge.bind(tier)
  tier.bridge = async () => {
    entered.resolve()
    await release.promise
    return await originalBridge()
  }
  const controller = new AbortController()
  const probing = tier.probe(controller.signal)
  await entered.promise
  controller.abort()
  release.resolve()
  await assert.rejects(probing, /abort/i)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.deepEqual(fake.record.persistent, [], 'cancelled probe must not launch a conventional profile')
  assert.equal(tier.tempUserDataDir, undefined)
  await tier.dispose()
})

test('cancelling a local persistent probe after launch closes it and removes its temp profile', async () => {
  const configured = '/fake/configured-profile'
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const fake = fakeDriver()
  const originalLaunch = fake.module.chromium.launchPersistentContext
  fake.module.chromium.launchPersistentContext = async (userDataDir, settings) => {
    entered.resolve()
    await release.promise
    return await originalLaunch(userDataDir, settings)
  }
  const tier = new BrowserTier(ctx, Config({
    chromeExecutablePath: process.execPath,
    userDataDir: configured,
  }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const controller = new AbortController()
  const probing = tier.probe(controller.signal)
  await entered.promise
  controller.abort()
  release.resolve()
  await assert.rejects(probing, /abort/i)
  await new Promise(resolve => setTimeout(resolve, 30))
  const dirs = fake.record.persistent.map(entry => entry.userDataDir)
  assert.ok(dirs.every(dir => dir !== configured), 'a probe must never use the configured profile')
  if (dirs.length > 0) {
    assert.match(dirs[0], /dsh-web-run-probe-/)
    assert.equal(existsSync(dirs[0]), false, 'the cancelled probe temp profile is removed')
  }
  assert.equal(tier.tempUserDataDir, undefined)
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
  const result = await openAndClose(tier)
  assert.equal(result.ok, true)
  const settings = fake.record.persistent[0].settings
  assert.equal(settings.headless, false)
  assert.equal(settings.chromiumSandbox, false)
  assert.equal(settings.channel, 'chrome')
  assert.deepEqual(settings.args, ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage'])
  assert.equal(settings.acceptDownloads, false)
  assert.equal(settings.serviceWorkers, 'block')
  assert.equal(settings.ignoreHTTPSErrors, false)
  assert.match(settings.proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/)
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
  const result2 = await openAndClose(tier2)
  assert.equal(result2.ok, true)
  const settings2 = fake2.record.persistent[0].settings
  assert.equal(settings2.headless, true)
  assert.equal(settings2.chromiumSandbox, false)
  assert.equal(settings2.channel, 'chrome')
  assert.equal(settings2.executablePath, '/opt/custom/chrome')
  assert.deepEqual(settings2.args, ['--disable-blink-features=AutomationControlled', '--ignored-by-override', '--override-only'])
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
  await openAndClose(tier)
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
    await assert.rejects(resolveEndpoint({ ...baseConfig, browserSource: 'endpoint' }), /requires browserEndpoint/)
  } finally {
    if (previous === undefined) delete process.env.DSH_BROWSER_ENDPOINT
    else process.env.DSH_BROWSER_ENDPOINT = previous
  }
})

test('a CDP endpoint is connected once and reuses one shared context across fetches', async () => {
  const fake = fakeDriver({ status: 200 })
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const first = await openAndClose(tier, 'https://example.test/a')
  const second = await openAndClose(tier, 'https://example.test/b')
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.deepEqual(fake.record.connected, ['http://browser.local:3000'])
  assert.equal(fake.record.contexts.length, 1, 'the ordinary page should share one context')
  assert.equal(fake.record.contexts[0].closed, undefined)
  assert.equal(fake.record.pagesOpened, 2)
  assert.equal(fake.record.pagesClosed, 2, 'each render closes only its own page')
  assert.equal(fake.record.closed, 0, 'the shared browser was closed by a fetch')
  await tier.dispose()
  assert.equal(fake.record.contexts[0].closed, true)
  assert.equal(fake.record.closed, 1)
})






test('ordinary browser proxy routing ignores the configured proxy while isolated mode applies it', async t => {
  const origin = http.createServer((req, res) => { res.end('origin') })
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve))
  t.after(() => { origin.close(); origin.closeAllConnections?.() })
  const originUrl = `http://127.0.0.1:${origin.address().port}/resource`

  let proxyHits = 0
  const upstreamProxy = http.createServer((req, res) => {
    proxyHits += 1
    res.end('proxy')
  })
  await new Promise(resolve => upstreamProxy.listen(0, '127.0.0.1', resolve))
  t.after(() => { upstreamProxy.close(); upstreamProxy.closeAllConnections?.() })
  const proxyUrl = `http://127.0.0.1:${upstreamProxy.address().port}`

  const fetchThroughBridge = async (bridgeUrl) => await new Promise((resolve, reject) => {
    const target = new URL(originUrl)
    const req = http.request({
      host: '127.0.0.1',
      port: new URL(bridgeUrl).port,
      method: 'GET',
      path: target.href,
      headers: { host: target.host },
    }, (res) => {
      let body = ''
      res.on('data', chunk => { body += chunk })
      res.on('end', () => resolve(body))
    })
    req.on('error', reject)
    req.end()
  })

  const ordinary = new BrowserTier(ctx, {
    ...baseConfig,
    isolated: false,
    proxy: proxyUrl,
    browserEndpoint: 'http://127.0.0.1:9222',
  }, {
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const ordinaryBridge = await ordinary.bridge()
  assert.equal(await fetchThroughBridge(ordinaryBridge.url), 'origin')
  assert.equal(proxyHits, 0)
  await ordinary.dispose()

  const isolated = new BrowserTier(ctx, {
    ...baseConfig,
    isolated: true,
    proxy: proxyUrl,
    browserEndpoint: 'http://127.0.0.1:9222',
  }, {
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => new URL(url),
  })
  const isolatedBridge = await isolated.bridge()
  assert.equal(await fetchThroughBridge(isolatedBridge.url), 'proxy')
  assert.equal(proxyHits, 1)
  await isolated.dispose()
})

test('an isolated local explicit proxy goes through the bridge and remote authenticated proxies are refused', async () => {
  const fake = fakeDriver()
  const local = new BrowserTier(ctx, {
    ...baseConfig,
    isolated: true,
    proxy: 'http://user:pass@proxy.local:8080',
    browserEndpoint: 'http://127.0.0.1:9222',
  }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  await openAndClose(local)
  assert.match(fake.record.contexts[0].proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(fake.record.contexts[0].proxy.username, undefined)
  assert.equal(fake.record.contexts[0].ignoreHTTPSErrors, false)
  assert.equal(fake.record.contexts[0].acceptDownloads, false)
  assert.equal(fake.record.contexts[0].serviceWorkers, 'block')
  await local.dispose()

  const remoteFake = fakeDriver()
  const remote = new BrowserTier(ctx, {
    ...baseConfig,
    isolated: true,
    proxy: 'http://user:pass@proxy.local:8080',
    browserEndpoint: 'http://browser.local:3000',
  }, {
    driver: async () => remoteFake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  const outcome = await openAndClose(remote)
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
  await openAndClose(tier)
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
    await openAndClose(tier)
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
    await openAndClose(tier, 'https://inside.test/')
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
  const rendering = openAndClose(tier)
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
  const rendering = openAndClose(tier)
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
  await openAndClose(tier)
  assert.equal(fake.record.contexts[0].ignoreHTTPSErrors, true)
  await tier.dispose()
})









test('a missing local browser executable is reported clearly', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, Config({ chromeExecutablePath: '/definitely/not/a/browser' }), {
    driver: async () => fake.module,
    endpoint: async () => undefined,
  })
  const result = await openAndClose(tier)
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
  const result = await openAndClose(tier)
  assert.equal(result.ok, true)
  assert.equal(fake.record.launched.length, 0)
  assert.equal(fake.record.persistent.length, 1)
  assert.equal(fake.record.persistent[0].settings.headless, true)
  assert.equal(fake.record.persistent[0].settings.executablePath, process.execPath)
  assert.deepEqual(fake.record.persistent[0].settings.args, ['--disable-blink-features=AutomationControlled'])
  assert.equal(tier.mode, 'local patchright persistent')
  await tier.dispose()
})


test('a local browser always uses the bridge when no explicit proxy is configured', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    proxyFor: () => undefined,
  })
  await openAndClose(tier)
  assert.match(fake.record.contexts[0].proxy.server, /^http:\/\/127\.0\.0\.1:\d+$/)
  await tier.dispose()
})

test('browser route blocks private destinations, redirects over the cap and heavy resources', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, browserEndpoint: 'http://127.0.0.1:9222' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
    validateTarget: async (url) => {
      const parsed = new URL(url)
      if (parsed.hostname === '127.0.0.1') throw new Error('private destination blocked')
      return parsed
    },
  })
  const opened = await tier.openLive('https://example.test/', { signal: AbortSignal.timeout(5000) })
  assert.equal(opened.ok, true)
  const handler = fake.record.routeHandler
  const page = opened.session.page
  const mainFrame = page.mainFrame()
  const run = async (url, { resourceType = 'document', frame = mainFrame, redirects = 0 } = {}) => {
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
  assert.equal(await run('https://example.test/style.css', { resourceType: 'image' }), 'abort:blockedbyclient')
  assert.equal(await run('http://127.0.0.1:18765/', { resourceType: 'xhr' }), 'abort:blockedbyclient')
  assert.equal(await run('https://example.test/app.js', { resourceType: 'script' }), 'continue')
  assert.equal(await run('https://example.test/doc', { redirects: 5 }), 'continue')
  assert.equal(await run('https://example.test/doc', { redirects: 6 }), 'abort:blockedbyclient')
  assert.equal(opened.session.blocked.code, 'WEB_REDIRECT_BLOCKED')
  assert.match(opened.session.blocked.reason, /maximum of 5 redirects/)

  opened.session.blocked.reason = undefined
  opened.session.blocked.code = undefined
  const chain = []
  for (let i = 0; i < 6; i++) {
    const prev = chain.at(-1)
    chain.push({ redirectedFrom: () => prev })
  }
  page.emit('request', {
    url: () => 'https://example.test/redirected',
    redirectedFrom: () => chain.at(-1),
    isNavigationRequest: () => true,
    frame: () => mainFrame,
  })
  await setImmediate()
  assert.equal(page.closed, true)
  assert.equal(opened.session.blocked.code, 'WEB_REDIRECT_BLOCKED')
  await opened.session.close()
  await tier.dispose()
})

test('browser concurrency limit queues extra opens and releases on completion', async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const visits = []
  const fake = fakeDriver({
    async beforeGoto(url) {
      visits.push(url)
      if (url.endsWith('/slow')) {
        entered.resolve()
        await release.promise
      }
    },
  })
  const tier = new BrowserTier(ctx, { ...baseConfig, maxBrowserConcurrency: 1, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  t.after(() => tier.dispose())
  const first = openAndClose(tier, 'https://example.test/slow')
  await entered.promise
  const second = openAndClose(tier, 'https://example.test/fast')
  await setImmediate()
  assert.equal(tier.activeRenders, 1)
  assert.deepEqual(visits, ['https://example.test/slow'])
  release.resolve()
  assert.equal((await first).ok, true)
  assert.equal((await second).ok, true)
  assert.deepEqual(visits, ['https://example.test/slow', 'https://example.test/fast'])
  assert.equal(tier.activeRenders, 0)
  assert.equal(tier.liveSessions.size, 0)
  assert.equal(fake.record.pagesClosed, 2)
})

test('the first snapshot holds the last slot until publication or failure', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const fake = fakeDriver()
  const config = Config({ maxBrowserConcurrency: 1, browserEndpoint: 'http://browser.local:3000' })
  const browser = new BrowserTier(ctx, config, { driver: async () => fake.module })
  const runtime = new WebRunRuntime(ctx, config, { browser })
  t.after(() => runtime.dispose())
  const snapshot = runtime.snapshotLiveDocument.bind(runtime)
  runtime.snapshotLiveDocument = async (...args) => {
    entered.resolve()
    await release.promise
    return snapshot(...args)
  }
  const open = () => runtime.execute({}, { action: 'open', mode: 'browser', url: 'https://192.0.2.1/' })
  const first = open()
  await entered.promise
  const second = open()
  await setImmediate()
  assert.equal(fake.record.pagesOpened, 1)
  assert.equal(browser.renderWaiters.length, 1)
  release.resolve()
  await Promise.all([first, second])
  assert.equal(browser.activeRenders, 0)
  runtime.snapshotLiveDocument = async () => { throw new Error('snapshot failed') }
  await assert.rejects(open(), /snapshot failed/)
  assert.equal(browser.activeRenders, 0)
  assert.equal(browser.liveSessions.size, 2)
})

test('browser idle timeout closes the shared connection', async () => {
  const fake = fakeDriver()
  const tier = new BrowserTier(ctx, { ...baseConfig, browserIdleTimeoutMs: 30, browserEndpoint: 'http://browser.local:3000' }, {
    driver: async () => fake.module,
    endpoint: async (config) => config.browserEndpoint,
  })
  await openAndClose(tier)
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
    const outcome = await openAndClose(tier)
    assert.equal(outcome.ok, false)
  }
  assert.equal(attempts, 3)
  const outcome = await openAndClose(tier)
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
  const outcome = await openAndClose(tier, 'http://localtest.me/')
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
  const outcome = await openAndClose(tier)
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
  const result = await openAndClose(tier)
  assert.equal(result.ok, true)
  assert.equal(fake.record.persistent[0].settings.chromiumSandbox, true)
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
