import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { test } from 'node:test'
import { Config, validateConfig, validateProxy } from '../index.js'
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

function settingsHandler() {
  let handler
  const ctx = {
    logger: { warn() {}, debug() {} },
    inject(services, callback) {
      callback({
        connection: { rpc: { handle(path, fn) { assert.equal(path, RPC_PATH); handler = fn } } },
        webServer: { register() { return () => {} } },
        configEditor: {
          entries: () => [],
          configuration: () => [],
          documentPath: 'profile-patch',
          edit: async () => {},
        },
      })
    },
  }
  registerSettingsRoute(ctx, { config: Config({}), Config, validateConfig, validateProxy })
  assert.equal(typeof handler, 'function')
  return handler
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
  const handler = settingsHandler()
  const result = await handler('testProxy', { proxy: `http://127.0.0.1:${port}` }, undefined, owner)
  assert.equal(result.ok, true)
  assert.equal(result.value.reachable, true)
  assert.equal(result.value.host, '127.0.0.1')
  assert.equal(result.value.port, port)
})

test('testProxy RPC validates proxy strings and requires owner admission', async () => {
  const handler = settingsHandler()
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
  const handler = settingsHandler()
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

test('settings route uses only the Connection RPC channel', () => {
  let webRouteRegistrations = 0
  const ctx = {
    logger: { warn() {}, debug() {} },
    inject(services, callback) {
      callback({
        connection: { rpc: {} },
        webServer: { register() { webRouteRegistrations += 1; return () => {} } },
        configEditor: {
          entries: () => [],
          configuration: () => [],
          documentPath: 'profile-patch',
          edit: async () => {},
        },
      })
    },
  }
  registerSettingsRoute(ctx, { config: Config({}), Config, validateConfig, validateProxy })
  assert.equal(webRouteRegistrations, 0)

  let fallbackRoute = 0
  let registered
  const withRpc = {
    logger: { warn() {}, debug() {} },
    inject(services, callback) {
      callback({
        connection: { rpc: { handle(path, fn) { assert.equal(path, RPC_PATH); registered = fn; return async () => {} } } },
        webServer: { register() { fallbackRoute += 1; return () => {} } },
        configEditor: { entries: () => [], configuration: () => [], documentPath: 'profile-patch', edit: async () => {} },
      })
    },
  }
  registerSettingsRoute(withRpc, { config: Config({}), Config, validateConfig, validateProxy })
  assert.equal(typeof registered, 'function')
  assert.equal(fallbackRoute, 0)
})


test('settings load and save the profile row through the config editor', async () => {
  const endpoint = 'http://127.0.0.1:9222'
  let handler
  let written
  const edit = async (_entry, change) => {
    written = change({}, { browserEndpoint: endpoint })
  }
  const ctx = {
    logger: { warn() {}, debug() {} },
    inject(services, callback) {
      callback({
        connection: { rpc: { handle(path, fn) { assert.equal(path, RPC_PATH); handler = fn } } },
        webServer: { register() { return () => {} } },
        configEditor: {
          entries: () => [{ options: { id: 'web-run', name: 'dsh-web-run' } }],
          configuration: () => [{ entry: { options: { id: 'web-run' } }, inherited: { browserEndpoint: endpoint }, override: {} }],
          documentPath: 'profile-patch',
          edit,
        },
      })
    },
  }
  registerSettingsRoute(ctx, { config: Config({ browserEndpoint: endpoint }), Config, validateConfig, validateProxy })
  const loaded = await handler('load', {}, undefined, owner)
  assert.equal(loaded.ok, true)
  assert.equal(loaded.value.config.browserEndpoint, endpoint)

  const saved = await handler('save', { config: { ...loaded.value.config, maxDocuments: 9 }, changes: ['maxDocuments'] }, undefined, owner)
  assert.equal(saved.ok, true)
  assert.equal(saved.value.config.browserEndpoint, endpoint)
  assert.equal(written.browserEndpoint, endpoint)
  assert.equal(written.maxDocuments, 9)
})

test('settings save preserves raw !!js expressions for fields the user did not change', async () => {
  const expression = { __jsExpr: '`http://user:${process.env.PROXY_PASS}@proxy:8080`' }
  let handler
  let written
  const ctx = {
    logger: { warn() {}, debug() {} },
    inject(services, callback) {
      callback({
        connection: { rpc: { handle(path, fn) { assert.equal(path, RPC_PATH); handler = fn } } },
        webServer: { register() { return () => {} } },
        configEditor: {
          entries: () => [{ options: { id: 'web-run', name: 'dsh-web-run' } }],
          configuration: () => [{ entry: { options: { id: 'web-run' } }, inherited: {}, override: { proxy: expression } }],
          documentPath: 'profile-patch',
          edit: async (_entry, change) => {
            written = change({ proxy: expression, maxDocuments: 4 }, {})
          },
        },
      })
    },
  }
  const evaluated = Config({ proxy: 'http://user:REAL_SECRET@proxy:8080', maxDocuments: 4 })
  registerSettingsRoute(ctx, { config: evaluated, Config, validateConfig, validateProxy })
  const loaded = await handler('load', {}, undefined, owner)
  assert.equal(loaded.value.config.proxy, 'http://user:REAL_SECRET@proxy:8080')

  const saved = await handler('save', {
    config: { ...loaded.value.config, maxDocuments: 9 },
    changes: ['maxDocuments'],
  }, undefined, owner)
  assert.equal(saved.ok, true)
  assert.deepEqual(written.proxy, expression)
  assert.equal(written.maxDocuments, 9)
  assert.ok(!JSON.stringify(written).includes('REAL_SECRET'))
  assert.equal(saved.value.config.proxy, 'http://user:REAL_SECRET@proxy:8080')
  assert.equal(saved.value.config.maxDocuments, 9)
})

test('settings save returns the merged persisted config when another page saved concurrently', async () => {
  let handler
  let row = { isolated: false, maxDocuments: 8, browserSource: 'auto' }
  const ctx = {
    logger: { warn() {}, debug() {} },
    inject(services, callback) {
      callback({
        connection: { rpc: { handle(path, fn) { assert.equal(path, RPC_PATH); handler = fn } } },
        webServer: { register() { return () => {} } },
        configEditor: {
          entries: () => [{ options: { id: 'web-run', name: 'dsh-web-run' } }],
          configuration: () => [{ entry: { options: { id: 'web-run' } }, inherited: {}, override: { ...row } }],
          documentPath: 'profile-patch',
          edit: async (_entry, change) => {
            row = change(row, {})
          },
        },
      })
    },
  }
  const stale = Config(row)
  registerSettingsRoute(ctx, { config: stale, Config, validateConfig, validateProxy })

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
  assert.equal(row.isolated, true)
  assert.equal(row.maxDocuments, 9)
  assert.equal(second.value.config.isolated, true)
  assert.equal(second.value.config.maxDocuments, 9)
})

test('settings save prefers the reloaded entry effective config when the loader exposes it', async () => {
  let handler
  const entry = { options: { id: 'web-run', name: 'dsh-web-run' }, fiber: { effectiveConfig: Config({ isolated: false, maxDocuments: 8 }) } }
  const ctx = {
    logger: { warn() {}, debug() {} },
    inject(services, callback) {
      callback({
        connection: { rpc: { handle(path, fn) { assert.equal(path, RPC_PATH); handler = fn } } },
        webServer: { register() { return () => {} } },
        configEditor: {
          entries: () => [entry],
          configuration: () => [{ entry, inherited: {}, override: {} }],
          documentPath: 'profile-patch',
          edit: async () => {
            entry.fiber.effectiveConfig = Config({ isolated: true, maxDocuments: 9 })
          },
        },
      })
    },
  }
  const initial = Config({ isolated: false, maxDocuments: 8 })
  registerSettingsRoute(ctx, { config: initial, Config, validateConfig, validateProxy })
  const saved = await handler('save', {
    config: { ...initial, maxDocuments: 9 },
    changes: ['maxDocuments'],
  }, undefined, owner)
  assert.equal(saved.ok, true)
  assert.equal(saved.value.config.isolated, true)
  assert.equal(saved.value.config.maxDocuments, 9)
})

test('settings save rejects a missing changes list instead of literalizing the whole config', async () => {
  const handler = settingsHandler()
  const missing = await handler('save', { config: Config({}) }, undefined, owner)
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'bad-request')
  const unknown = await handler('save', { config: Config({}), changes: ['notAField'] }, undefined, owner)
  assert.equal(unknown.ok, false)
  assert.equal(unknown.error.code, 'bad-request')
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
  const handler = settingsHandler()
  const socks = await handler('testProxy', { proxy: 'socks5h://127.0.0.1:1080' }, undefined, owner)
  assert.equal(socks.ok, false)
  assert.match(socks.error.message, /SOCKS proxies are not supported/)
})

test('settings save keeps the other source fields when browserSource changes', async () => {
  const endpoint = 'ws://127.0.0.1:3000/chromium/playwright'
  let handler
  let written
  const ctx = {
    logger: { warn() {}, debug() {} },
    inject(services, callback) {
      callback({
        connection: { rpc: { handle(path, fn) { assert.equal(path, RPC_PATH); handler = fn } } },
        webServer: { register() { return () => {} } },
        configEditor: {
          entries: () => [{ options: { id: 'web-run', name: 'dsh-web-run' } }],
          configuration: () => [{
            entry: { options: { id: 'web-run' } },
            inherited: { browserSource: 'auto', autoTarget: 'endpoint', browserEndpoint: endpoint, chromeExecutablePath: '/usr/bin/chromium' },
            override: {},
          }],
          documentPath: 'profile-patch',
          edit: async (_entry, change) => {
            written = change(
              written ?? { browserSource: 'auto', autoTarget: 'endpoint', browserEndpoint: endpoint, chromeExecutablePath: '/usr/bin/chromium' },
              { browserSource: 'auto', autoTarget: 'endpoint', browserEndpoint: endpoint, chromeExecutablePath: '/usr/bin/chromium' },
            )
          },
        },
      })
    },
  }
  const initial = Config({ browserSource: 'auto', autoTarget: 'endpoint', browserEndpoint: endpoint, chromeExecutablePath: '/usr/bin/chromium' })
  registerSettingsRoute(ctx, { config: initial, Config, validateConfig, validateProxy })
  const config = { ...initial, browserSource: 'local', autoTarget: 'local' }
  const saved = await handler('save', { config, changes: ['browserSource', 'autoTarget'] }, undefined, owner)
  assert.equal(saved.ok, true)
  assert.equal(saved.value.config.browserSource, 'local')
  assert.equal(saved.value.config.autoTarget, 'local')
  assert.equal(saved.value.config.browserEndpoint, endpoint)
  assert.equal(saved.value.config.chromeExecutablePath, '/usr/bin/chromium')
  assert.equal(written.browserEndpoint, endpoint)
  assert.equal(written.chromeExecutablePath, '/usr/bin/chromium')
  const automatic = await handler('save', { config: { browserSource: 'auto' }, changes: ['browserSource'] }, undefined, owner)
  assert.equal(automatic.ok, true)
  assert.equal(automatic.value.config.browserSource, 'auto')
  assert.equal(automatic.value.config.autoTarget, 'endpoint')
  assert.equal(written.browserEndpoint, endpoint)
  assert.equal(written.autoTarget, 'endpoint')
})

test('settings save preserves stored isolated and userDataDir fields across switches', async () => {
  let handler
  let written
  let current = { userDataDir: '/data/profile', isolated: false, browserSource: 'local' }
  const ctx = {
    logger: { warn() {}, debug() {} },
    inject(services, callback) {
      callback({
        connection: { rpc: { handle(path, fn) { assert.equal(path, RPC_PATH); handler = fn } } },
        webServer: { register() { return () => {} } },
        configEditor: {
          entries: () => [{ options: { id: 'web-run', name: 'dsh-web-run' } }],
          configuration: () => [{ entry: { options: { id: 'web-run' } }, inherited: current, override: {} }],
          documentPath: 'profile-patch',
          edit: async (_entry, change) => {
            written = change(current, current)
            current = written
          },
        },
      })
    },
  }
  const initial = Config(current)
  registerSettingsRoute(ctx, { config: initial, Config, validateConfig, validateProxy })
  const loaded = await handler('load', {}, undefined, owner)
  assert.equal(loaded.value.config.userDataDir, '/data/profile')
  assert.equal(loaded.value.config.isolated, false)

  const saved = await handler('save', {
    config: { ...loaded.value.config, isolated: true },
    changes: ['isolated'],
  }, undefined, owner)
  assert.equal(saved.ok, true)
  assert.equal(written.isolated, true)
  assert.equal(written.userDataDir, '/data/profile')

  const restored = await handler('save', {
    config: { ...loaded.value.config, isolated: false, userDataDir: '/data/other-profile' },
    changes: ['isolated', 'userDataDir'],
  }, undefined, owner)
  assert.equal(restored.ok, true)
  assert.equal(restored.value.config.isolated, false)
  assert.equal(restored.value.config.userDataDir, '/data/other-profile')
  assert.equal(written.userDataDir, '/data/other-profile')
})
