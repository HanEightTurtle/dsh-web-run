/**
 * Host half of the plugin-page settings UI. The browser page reads the
 * effective row config and saves a validated candidate through the profile's
 * configEditor, so changing a field follows the normal Loader restart path.
 * @module dsh-web-run/lib/settings-rpc
 */

import { testProxyConnectivity } from './proxy-test.js'
import { BrowserTier, displayEndpoint } from './browser.js'

/** Same-origin RPC prefix used by the browser settings page. */
export const RPC_PATH = '/web-run-rpc'

/** Profile row this bundle inserts. */
export const ENTRY_ID = 'web-run'

const MAX_REQUEST_BYTES = 1024 * 1024
const ENDPOINT_PATTERN = /^[A-Za-z0-9_$.-]+$/

function log(ctx, level, message) {
  try {
    ctx?.logger?.[level]?.(message)
  } catch {
    /* logging must never break the route */
  }
}

function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } }
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/** Parse, validate and normalize a settings candidate. */
function parseCandidate(raw, Config, validateConfig) {
  const parsed = Config(raw)
  validateConfig(parsed)
  return parsed
}

/** The endpoint name of a request path under {@link RPC_PATH}, else undefined. */
function endpointOf(rawUrl) {
  let pathname
  try {
    pathname = new URL(String(rawUrl), 'http://dsh.internal').pathname
  } catch {
    return undefined
  }
  if (!pathname.startsWith(`${RPC_PATH}/`)) return undefined
  const endpoint = pathname.slice(RPC_PATH.length + 1)
  return ENDPOINT_PATTERN.test(endpoint) ? endpoint : undefined
}

/** Read a JSON request body, bounded before the whole body is buffered. */
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = error => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', chunk => {
      if (settled) return
      size += chunk.length
      if (size > MAX_REQUEST_BYTES) {
        const error = new Error('request body too large')
        error.code = 'BODY_TOO_LARGE'
        fail(error)
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', fail)
  })
}

/**
 * Direct HTTP route fallback for Hosts whose Connection RPC cannot reach
 * webServer. It keeps the same client-request/server-response envelope and
 * owner-only admission.
 */
function createDirectRoute(connection, handler) {
  return async (req, res) => {
    let admission
    try {
      admission = typeof connection.admit === 'function' ? connection.admit(req) : undefined
    } catch {
      res.writeHead(500)
      res.end('admission failed')
      return
    }
    if (admission !== undefined && admission !== null && 'rejection' in admission) {
      res.writeHead(admission.rejection)
      res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
      return
    }
    const peer = admission?.peer
    if (peer === undefined || peer === null || peer.principal?.kind !== 'owner') {
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    const endpoint = endpointOf(req.url)
    if (req.method !== 'POST' || endpoint === undefined) {
      res.writeHead(404)
      res.end('not found')
      return
    }
    const mediaType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
    if (mediaType !== 'application/json') {
      res.writeHead(415)
      res.end('content type must be application/json')
      return
    }
    let body
    try {
      body = await readJson(req)
    } catch (error) {
      if (error?.code === 'BODY_TOO_LARGE') {
        res.writeHead(413, { connection: 'close' })
        res.end()
        req.destroy()
        return
      }
      res.writeHead(400)
      res.end('body is not JSON')
      return
    }
    const rpcId = body !== null && typeof body === 'object' && typeof body.rpcId === 'string' ? body.rpcId : 'invalid-request'
    const respond = result => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ type: 'server-response', rpcId, result }))
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)
      || body.type !== 'client-request' || typeof body.rpcId !== 'string' || typeof body.method !== 'string') {
      respond(failure('gateway/bad-request', 'invalid client-request message'))
      return
    }
    if (body.method !== endpoint) {
      respond(failure('gateway/bad-request', `method ${JSON.stringify(body.method)} does not match endpoint ${JSON.stringify(endpoint)}`))
      return
    }
    try {
      respond(await handler(endpoint, body.payload, undefined, peer))
    } catch (error) {
      res.writeHead(500)
      res.end(`handler failure: ${String(error)}`)
    }
  }
}

/**
 * Register the same-origin settings endpoint used by the plugin page.
 * @param {object} ctx - plugin context.
 * @param {{ config: object, Config: Function, validateConfig: Function, validateProxy?: Function }} options - live config and validation helpers.
 */
export function registerSettingsRoute(ctx, options) {
  if (typeof ctx?.inject !== 'function') return
  const { config, Config, validateConfig, validateProxy } = options
  ctx.inject(['connection', 'webServer', 'configEditor'], scope => {
    const connection = scope.connection
    const webServer = scope.webServer
    const editor = scope.configEditor
    if (connection === undefined || connection === null
      || webServer === undefined || webServer === null || typeof webServer.register !== 'function'
      || editor === undefined || editor === null) {
      log(ctx, 'warn', 'web-run: settings page unavailable (connection, webServer or configEditor missing)')
      return
    }
    const defaults = Config({})
    const findEntry = () => editor.entries().find(entry => entry.options.id === ENTRY_ID)
    let activeProbes = 0

    const handler = async (endpoint, payload, signal, peer) => {
      if (peer === undefined || peer === null || peer.principal?.kind !== 'owner') {
        return failure('forbidden', 'owner access required')
      }
      try {
        if (endpoint === 'load') {
          const entry = findEntry()
          const envEndpoint = displayEndpoint((process.env.DSH_BROWSER_ENDPOINT ?? '').trim())
          const displayed = Config(config)
          return {
            ok: true,
            value: {
              config: cloneJson(displayed),
              defaults: cloneJson(defaults),
              documentPath: editor.documentPath,
              entryFound: entry !== undefined,
              envEndpoint,
            },
          }
        }
        if (endpoint === 'testProxy') {
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)
            || typeof payload.proxy !== 'string') {
            return failure('bad-request', 'testProxy payload must carry a proxy string')
          }
          const proxy = payload.proxy.trim()
          if (proxy === '') return failure('bad-request', 'proxy is empty')
          try {
            if (typeof validateProxy === 'function') validateProxy(proxy)
            else validateConfig(Config({ ...config, proxy }))
          } catch (error) {
            return failure('bad-request', error instanceof Error ? error.message : String(error))
          }
          const timeoutMs = Math.min(Math.max(1000, Number(config.connectTimeoutMs) || 5000), 15000)
          const result = await testProxyConnectivity(proxy, { timeoutMs })
          return { ok: true, value: result }
        }
        if (endpoint === 'testBrowser') {
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)
            || payload.config === null || typeof payload.config !== 'object' || Array.isArray(payload.config)) {
            return failure('bad-request', 'testBrowser payload must carry a config object')
          }
          if (activeProbes >= 2) return failure('busy', 'another browser test is already running')
          let candidate
          try {
            candidate = parseCandidate(payload.config, Config, validateConfig)
          } catch (error) {
            return failure('bad-request', error instanceof Error ? error.message : String(error))
          }
          activeProbes += 1
          let tier
          try {
            tier = new BrowserTier(ctx, candidate)
            const timeoutMs = Math.min(Math.max(2000, candidate.browserTimeoutMs + 1000), 30000)
            const timeoutSignal = AbortSignal.timeout(timeoutMs)
            const probeSignal = signal === undefined ? timeoutSignal : AbortSignal.any([signal, timeoutSignal])
            const value = await tier.probe(probeSignal)
            return { ok: true, value }
          } catch (error) {
            return { ok: true, value: { ok: false, message: error instanceof Error ? error.message : String(error) } }
          } finally {
            activeProbes -= 1
            await tier?.dispose().catch(() => {})
          }
        }
        if (endpoint === 'save') {
          if (payload === null || typeof payload !== 'object' || Array.isArray(payload)
            || payload.config === null || typeof payload.config !== 'object' || Array.isArray(payload.config)
            || !Array.isArray(payload.changes) || payload.changes.some(key => typeof key !== 'string')) {
            return failure('bad-request', 'save payload must carry a config object and a changes string array')
          }
          let parsed
          try {
            parsed = parseCandidate(payload.config, Config, validateConfig)
          } catch (error) {
            return failure('bad-request', error instanceof Error ? error.message : String(error))
          }
          const changes = [...new Set(payload.changes)]
          if (changes.some(key => !Object.hasOwn(parsed, key))) {
            return failure('bad-request', 'save changes name an unknown config field')
          }
          const entry = findEntry()
          if (entry === undefined) return failure('no-entry', `profile entry "${ENTRY_ID}" is no longer available`)
          const row = editor.configuration().find(candidate => candidate.entry.options.id === ENTRY_ID)
          const inheritedSnapshot = row?.inherited ?? {}
          await editor.edit(entry, (current, inheritedArg) => {
            const rawCurrent = current ?? {}
            const inherited = inheritedArg ?? inheritedSnapshot ?? {}
            if (changes.length === 0) return cloneJson(rawCurrent)
            const next = { ...cloneJson(inherited), ...cloneJson(rawCurrent) }
            for (const key of changes) next[key] = cloneJson(parsed[key])
            return next
          })
          return {
            ok: true,
            value: {
              config: cloneJson(parsed),
              documentPath: editor.documentPath,
            },
          }
        }
        return failure('gateway/bad-request', 'unknown method')
      } catch (error) {
        log(ctx, 'warn', `web-run: settings request failed: ${error instanceof Error ? error.message : String(error)}`)
        return failure('internal', error instanceof Error ? error.message : String(error))
      }
    }

    if (typeof connection.rpc?.handle === 'function') {
      try {
        connection.rpc.handle(RPC_PATH, handler)
        return
      } catch (error) {
        log(ctx, 'warn', `web-run: Connection RPC channel unavailable (${error instanceof Error ? error.message : String(error)}); using the direct settings route`)
      }
    }
    try {
      const route = { kind: 'prefix', path: RPC_PATH, handler: createDirectRoute(connection, handler) }
      if (typeof scope.effect === 'function') {
        scope.effect(() => webServer.register(route), 'web-run: settings route')
      } else {
        webServer.register(route)
      }
    } catch (error) {
      log(ctx, 'warn', `web-run: settings route unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}
