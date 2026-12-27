import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { Config, validateConfig, validateProxy } from '../index.js'
import { BrowserTier } from '../lib/browser.js'
import { RPC_PATH, registerSettingsRoute } from '../lib/settings-rpc.js'
import { testProxyConnectivity } from '../lib/proxy-test.js'

function tcpFixture(t, handler) {
  const sockets = new Set()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    handler?.(socket)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      t.after(async () => {
        for (const socket of sockets) socket.destroy()
        await new Promise((done) => server.close(done))
      })
      resolve(port)
    })
  })
}

function settingsFixture(raw = {}, resolve = Config) {
  const options = { id: 'web-run', name: 'dsh-web-run' }
  const activate = row => ({ options, fiber: { effectiveConfig: resolve(row), resolveConfig: resolve } })
  const fixture = { raw, inherited: {}, entry: activate(raw) }
  const ctx = {
    inject(services, callback) {
      callback({
        effect(factory) { fixture.dispose = factory() },
        connection: { rpc: { handle(path, fn) { assert.equal(path, RPC_PATH); fixture.handler = fn } } },
        webServer: { register() { assert.fail('expected Connection RPC only') } },
        configEditor: {
          entries: () => [fixture.entry],
          async edit(entry, change) {
            assert.equal(entry, fixture.entry)
            const next = change(structuredClone(fixture.raw), fixture.inherited)
            fixture.entry = activate(next)
            fixture.raw = next
          },
        },
      })
    },
  }
  registerSettingsRoute(ctx, { config: fixture.entry.fiber.effectiveConfig, Config, validateConfig, validateProxy })
  assert.equal(typeof fixture.handler, 'function')
  return fixture
}

const owner = { principal: { kind: 'owner' } }

test('testProxyConnectivity reports a reachable TCP proxy with host, port and latency', async (t) => {
  let connections = 0
  const port = await tcpFixture(t, () => { connections++ })
  const result = await testProxyConnectivity(`http://127.0.0.1:${port}`, { timeoutMs: 1000 })
  assert.equal(result.reachable, true)
  assert.equal(result.host, '127.0.0.1')
  assert.equal(result.port, port)
  assert.equal(result.scheme, 'http')
  assert.equal(connections, 1)
  assert.equal(typeof result.latencyMs, 'number')
  assert.ok(result.latencyMs >= 0)
})

test('testProxyConnectivity reports a refused port and an invalid URL as unreachable', async (t) => {
  const server = createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  const refused = await testProxyConnectivity(`http://127.0.0.1:${port}`, { timeoutMs: 1000 })
  assert.equal(refused.reachable, false)
  assert.match(refused.message, /refused|ECONNREFUSED/i)

  const invalid = await testProxyConnectivity('not a url', { timeoutMs: 1000 })
  assert.equal(invalid.reachable, false)
  assert.match(invalid.message, /valid URL/)
})

test('testProxyConnectivity rejects non-HTTP(S) proxy schemes', async () => {
  const result = await testProxyConnectivity('socks5://127.0.0.1:1080', { timeoutMs: 1000 })
  assert.equal(result.reachable, false)
  assert.match(result.message, /http:\/\/ or https:\/\//)
})

test('testProxy RPC checks the candidate proxy from the Host process', async (t) => {
  const port = await tcpFixture(t)
  const { handler } = settingsFixture()
  const result = await handler('testProxy', { proxy: `http://127.0.0.1:${port}` }, undefined, owner)
  assert.equal(result.ok, true)
  assert.equal(result.value.reachable, true)
  assert.equal(result.value.host, '127.0.0.1')
  assert.equal(result.value.port, port)
})

test('testProxy RPC validates proxy strings and requires owner admission', async () => {
  const { handler } = settingsFixture()
  const empty = await handler('testProxy', { proxy: '   ' }, undefined, owner)
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'bad-request')
  assert.match(empty.error.message, /proxy is empty/)

  const invalid = await handler('testProxy', { proxy: 'ftp://proxy.local:21' }, undefined, owner)
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'bad-request')
  assert.match(invalid.error.message, /proxy must start/)

  const authenticatedSocks = await handler('testProxy', { proxy: 'socks5://u:p@proxy.local:1080' }, undefined, owner)
  assert.equal(authenticatedSocks.ok, false)
  assert.match(authenticatedSocks.error.message, /SOCKS proxies are not supported/)

  const wrongShape = await handler('testProxy', { proxy: 42 }, undefined, owner)
  assert.equal(wrongShape.ok, false)
  assert.equal(wrongShape.error.code, 'bad-request')

  const denied = await handler('testProxy', { proxy: 'http://127.0.0.1:1' }, undefined, { principal: { kind: 'guest' } })
  assert.deepEqual(denied, { ok: false, error: { code: 'forbidden', message: 'owner access required', details: {} } })

  const missingPeer = await handler('testProxy', { proxy: 'http://127.0.0.1:1' }, undefined, undefined)
  assert.deepEqual(missingPeer, { ok: false, error: { code: 'forbidden', message: 'owner access required', details: {} } })
})


test('testBrowser RPC validates its candidate config before launching anything', async () => {
  const { handler } = settingsFixture()
  const missing = await handler('testBrowser', {}, undefined, owner)
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'bad-request')
  const invalid = await handler('testBrowser', { config: { maxBrowserConcurrency: 0 } }, undefined, owner)
  assert.equal(invalid.ok, false)
  assert.equal(invalid.error.code, 'bad-request')
  const denied = await handler('testBrowser', { config: Config({}) }, undefined, { principal: { kind: 'guest' } })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'forbidden')
})

test('disposing settings cancels both pending browser tests and releases their tiers', async t => {
  const fixture = settingsFixture()
  const gate = Promise.withResolvers()
  const probes = []
  t.mock.method(BrowserTier.prototype, 'probe', async function (signal) {
    probes.push({ tier: this, signal })
    await gate.promise
    signal.throwIfAborted()
  })
  const probe = signal => fixture.handler('testBrowser', { config: {} }, signal, owner)
  const calls = [probe(), probe(new AbortController().signal)]
  const busy = await probe()
  assert.equal(busy.error.code, 'busy')
  fixture.dispose()
  gate.resolve()
  for (const result of await Promise.all(calls)) assert.equal(result.value.ok, false)
  assert.equal(probes.length, 2)
  for (const { tier, signal } of probes) {
    assert.equal(signal.aborted, true)
    assert.equal(tier.disposed, true)
  }
})

test('settings route never falls back to direct HTTP when RPC is missing', () => {
  const ctx = {
    inject(services, callback) {
      callback({
        connection: { rpc: {} },
        webServer: { register() { assert.fail('expected Connection RPC only') } },
        configEditor: {},
      })
    },
  }
  registerSettingsRoute(ctx, { config: Config({}), Config, validateConfig, validateProxy })
})

test('settings save changes the complete current row without restoring shadowed fields', async () => {
  const endpoint = 'http://127.0.0.1:9222'
  const fixture = settingsFixture({ browserEndpoint: endpoint, maxDocuments: 8 })
  fixture.inherited = { isolated: true }
  const { handler } = fixture
  const loaded = await handler('load', {}, undefined, owner)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.value.config.browserEndpoint, endpoint)
  assert.equal(loaded.value.config.isolated, false)

  const saved = await handler('save', { config: { ...loaded.value.config, maxDocuments: 9 }, changes: ['maxDocuments'] }, undefined, owner)
  assert.equal(saved.ok, true)
  assert.equal(saved.value.config.browserEndpoint, endpoint)
  assert.equal(saved.value.config.isolated, false)
  assert.deepEqual(fixture.raw, { browserEndpoint: endpoint, maxDocuments: 9 })
})

test('settings save preserves raw !!js expressions for fields the user did not change', async () => {
  const expression = { __jsExpr: '`http://user:${process.env.PROXY_PASS}@proxy:8080`' }
  let proxy = 'http://user:INITIAL@proxy:8080'
  const fixture = settingsFixture({ proxy: expression, maxDocuments: 4 }, raw => Config({ ...raw, proxy }))
  const { handler } = fixture
  const loaded = await handler('load', {}, undefined, owner)
  assert.equal(loaded.value.config.proxy, proxy)

  proxy = 'http://user:RELOADED@proxy:8080'
  const saved = await handler('save', {
    config: { ...loaded.value.config, maxDocuments: 9 },
    changes: ['maxDocuments'],
  }, undefined, owner)
  assert.equal(saved.ok, true)
  assert.deepEqual(fixture.raw, { proxy: expression, maxDocuments: 9 })
  assert.equal(saved.value.config.proxy, proxy)
  assert.equal(saved.value.config.maxDocuments, 9)
})

test('settings save returns the merged persisted config when another page saved concurrently', async () => {
  const fixture = settingsFixture({ isolated: false, maxDocuments: 8, browserSource: 'auto' })
  const { handler } = fixture
  const stale = fixture.entry.fiber.effectiveConfig

  const first = await handler('save', {
    config: { ...stale, isolated: true },
    changes: ['isolated'],
  }, undefined, owner)
  assert.equal(first.ok, true)
  assert.equal(first.value.config.isolated, true)

  const second = await handler('save', {
    config: { ...stale, maxDocuments: 9 },
    changes: ['maxDocuments'],
  }, undefined, owner)
  assert.equal(second.ok, true)
  assert.equal(fixture.raw.isolated, true)
  assert.equal(fixture.raw.maxDocuments, 9)
  assert.equal(second.value.config.isolated, true)
  assert.equal(second.value.config.maxDocuments, 9)
})

test('settings save reports an unavailable reloaded config instead of echoing the draft', async () => {
  const { handler, entry } = settingsFixture({}, raw => raw.maxDocuments === 9 ? undefined : Config(raw))
  entry.fiber.resolveConfig = Config
  const saved = await handler('save', { config: { maxDocuments: 9 }, changes: ['maxDocuments'] }, undefined, owner)
  assert.equal(saved.error.code, 'no-entry')
})

function clearEndpoint(t) {
  const original = process.env.DSH_BROWSER_ENDPOINT
  t.after(() => {
    if (original === undefined) delete process.env.DSH_BROWSER_ENDPOINT
    else process.env.DSH_BROWSER_ENDPOINT = original
  })
  delete process.env.DSH_BROWSER_ENDPOINT
}

for (const available of [true, false]) {
  test(`endpoint saves re-evaluate an untouched !!js URL that ${available ? 'appeared' : 'disappeared'}`, async t => {
    clearEndpoint(t)
    const expression = { __jsExpr: 'process.env.BROWSER_URL ?? ""' }
    const url = 'ws://browser.test/playwright'
    let endpoint = available ? '' : url
    const fixture = settingsFixture({ browserSource: 'local', browserEndpoint: expression }, raw =>
      Config({ ...raw, browserEndpoint: raw.browserEndpoint?.__jsExpr ? endpoint : raw.browserEndpoint }))
    const config = { ...fixture.entry.fiber.effectiveConfig, browserSource: 'endpoint' }
    endpoint = available ? url : ''
    const saved = await fixture.handler('save', { config, changes: ['browserSource'] }, undefined, owner)
    assert.equal(saved.ok, available)
    if (available) assert.equal(saved.value.config.browserEndpoint, url)
    else {
      assert.equal(saved.error.code, 'bad-request')
      assert.match(saved.error.message, /requires browserEndpoint or DSH_BROWSER_ENDPOINT/)
    }
    assert.deepEqual(fixture.raw, { browserSource: available ? 'endpoint' : 'local', browserEndpoint: expression })
  })
}

test('endpoint saves check the current row and environment, not another tab’s stale draft', async t => {
  clearEndpoint(t)
  const fixture = settingsFixture()
  const save = (config, ...changes) => fixture.handler('save', { config, changes }, undefined, owner)
  const endpoint = 'ws://browser.test/playwright'
  const switchSource = () => save({ browserSource: 'endpoint', browserEndpoint: endpoint }, 'browserSource')
  const missing = await switchSource()
  assert.equal(missing.error.code, 'bad-request')
  assert.match(missing.error.message, /requires browserEndpoint or DSH_BROWSER_ENDPOINT/)
  assert.deepEqual(fixture.raw, {})

  process.env.DSH_BROWSER_ENDPOINT = 'invalid'
  assert.equal((await switchSource()).error.code, 'bad-request')
  process.env.DSH_BROWSER_ENDPOINT = endpoint
  assert.equal((await switchSource()).ok, true)
  assert.deepEqual(fixture.raw, { browserSource: 'endpoint' })

  delete process.env.DSH_BROWSER_ENDPOINT
  assert.equal((await save({ maxDocuments: 3 }, 'maxDocuments')).ok, true)
  assert.equal((await save({ browserEndpoint: endpoint }, 'browserEndpoint')).ok, true)
  const cleared = await save({ browserSource: 'local', browserEndpoint: '' }, 'browserEndpoint')
  assert.equal(cleared.error.code, 'bad-request')
  assert.deepEqual(fixture.raw, { browserSource: 'endpoint', maxDocuments: 3, browserEndpoint: endpoint })
})

test('settings save rejects RPC expression nodes before asking the Loader to resolve them', async t => {
  const fixture = settingsFixture()
  const resolve = t.mock.method(fixture.entry.fiber, 'resolveConfig')
  const expression = { __jsExpr: '"ws://browser.test/playwright"' }
  for (const config of [expression, { browserEndpoint: expression }, { connectOptions: { headers: [expression] } }]) {
    const saved = await fixture.handler('save', { config, changes: Object.keys(config) }, undefined, owner)
    assert.equal(saved.error?.code, 'bad-request')
  }
  assert.equal(resolve.mock.callCount(), 0)
  assert.deepEqual(fixture.raw, {})
})

test('settings save rejects a missing changes list instead of literalizing the whole config', async () => {
  const fixture = settingsFixture({ maxDocuments: 9 })
  const { handler } = fixture
  const missing = await handler('save', { config: Config({}) }, undefined, owner)
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'bad-request')
  for (const candidate of [
    { config: { notAField: true }, changes: ['notAField'] },
    { config: {}, changes: ['maxDocuments'] },
    { config: { maxDocuments: 0 }, changes: ['maxDocuments'] },
  ]) {
    const result = await handler('save', candidate, undefined, owner)
    assert.equal(result.error.code, 'bad-request')
  }
  assert.deepEqual(fixture.raw, { maxDocuments: 9 })
})

test('settings keep source fields when switching and reject invalid endpoints or SOCKS proxies', async () => {
  assert.doesNotThrow(() => validateConfig(Config({
    browserSource: 'local',
    browserEndpoint: 'http://127.0.0.1:9222',
    chromeExecutablePath: '/usr/bin/chromium',
    autoTarget: 'local',
  })))
  assert.throws(
    () => validateConfig({ ...Config({}), autoTarget: 'invalid' }),
    /autoTarget must be one of local, endpoint/,
  )
  assert.doesNotThrow(() => validateConfig(Config({ browserSource: 'local', browserEndpoint: 'ws://' })))
  assert.throws(() => validateConfig(Config({ browserEndpoint: 'ws://' })), /valid endpoint URL/)
  assert.throws(() => validateConfig(Config({ launchOptions: { timeout: -1 } })), /launchOptions.timeout/)
  assert.throws(() => validateConfig({ ...Config({}), isolated: 'yes' }), /isolated must be a boolean/)
  assert.throws(() => validateConfig({ ...Config({}), userDataDir: 5 }), /userDataDir must be a string/)
  const { handler } = settingsFixture()
  const socks = await handler('testProxy', { proxy: 'socks5h://127.0.0.1:1080' }, undefined, owner)
  assert.equal(socks.ok, false)
  assert.match(socks.error.message, /SOCKS proxies are not supported/)
})

test('settings save keeps the other source fields when browserSource changes', async () => {
  const endpoint = 'ws://127.0.0.1:3000/chromium/playwright'
  const fixture = settingsFixture({ browserSource: 'auto', browserEndpoint: endpoint, chromeExecutablePath: '/usr/bin/chromium' })
  const { handler } = fixture
  const config = { browserSource: 'local', autoTarget: 'local' }
  const saved = await handler('save', { config, changes: ['browserSource', 'autoTarget'] }, undefined, owner)
  assert.equal(saved.ok, true)
  assert.equal(saved.value.config.browserSource, 'local')
  assert.equal(saved.value.config.autoTarget, 'local')
  assert.equal(saved.value.config.browserEndpoint, endpoint)
  assert.equal(saved.value.config.chromeExecutablePath, '/usr/bin/chromium')
  assert.equal(fixture.raw.browserEndpoint, endpoint)
  assert.equal(fixture.raw.chromeExecutablePath, '/usr/bin/chromium')
  const automatic = await handler('save', { config: { browserSource: 'auto' }, changes: ['browserSource'] }, undefined, owner)
  assert.equal(automatic.ok, true)
  assert.equal(automatic.value.config.browserSource, 'auto')
  assert.equal(automatic.value.config.autoTarget, 'endpoint')
  assert.equal(fixture.raw.browserEndpoint, endpoint)
  assert.equal(fixture.raw.autoTarget, 'endpoint')
})

test('settings save preserves stored isolated and userDataDir fields across switches', async () => {
  const fixture = settingsFixture({ userDataDir: '/data/profile', isolated: false, browserSource: 'local' })
  const { handler } = fixture
  const loaded = await handler('load', {}, undefined, owner)
  assert.equal(loaded.value.config.userDataDir, '/data/profile')
  assert.equal(loaded.value.config.isolated, false)

  const saved = await handler('save', {
    config: { ...loaded.value.config, isolated: true },
    changes: ['isolated'],
  }, undefined, owner)
  assert.equal(saved.ok, true)
  assert.equal(fixture.raw.isolated, true)
  assert.equal(fixture.raw.userDataDir, '/data/profile')

  const restored = await handler('save', {
    config: { ...loaded.value.config, isolated: false, userDataDir: '/data/other-profile' },
    changes: ['isolated', 'userDataDir'],
  }, undefined, owner)
  assert.equal(restored.ok, true)
  assert.equal(restored.value.config.isolated, false)
  assert.equal(restored.value.config.userDataDir, '/data/other-profile')
  assert.equal(fixture.raw.userDataDir, '/data/other-profile')
})
