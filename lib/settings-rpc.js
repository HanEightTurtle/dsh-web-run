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

/** Whether a raw config value is an unevaluated `!!js` expression node. */
function isJsExpression(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof value.__jsExpr === 'string'
}

/** Replace raw `!!js` expression nodes with the corresponding evaluated value. */
function resolveRawValue(raw, fallback) {
  if (isJsExpression(raw)) return fallback === undefined ? undefined : cloneJson(fallback)
  if (Array.isArray(raw)) {
    const source = Array.isArray(fallback) ? fallback : []
    return raw.map((item, index) => resolveRawValue(item, source[index]) ?? null)
  }
  if (raw !== null && typeof raw === 'object') {
    const source = fallback !== null && typeof fallback === 'object' && !Array.isArray(fallback) ? fallback : {}
    const result = {}
    for (const [key, value] of Object.entries(raw)) {
      const resolved = resolveRawValue(value, source[key])
      if (resolved !== undefined) result[key] = resolved
    }
    return result
  }
  return cloneJson(raw)
}

/**
 * Build the effective config returned after a save from the actual merged raw
 * row and previously evaluated values for fields still stored as `!!js`.
 */
function savedConfigFrom(written, parsed, previous, Config) {
  const source = previous !== null && typeof previous === 'object' && !Array.isArray(previous) ? previous : {}
  const candidate = {}
  const writtenConfig = written !== null && typeof written === 'object' && !Array.isArray(written) ? written : {}
  for (const key of Object.keys(parsed)) {
    if (!Object.hasOwn(writtenConfig, key)) {
      candidate[key] = cloneJson(parsed[key])
      continue
    }
    const raw = writtenConfig[key]
    const fallback = Object.hasOwn(source, key) ? source[key] : parsed[key]
    const resolved = resolveRawValue(raw, fallback)
    if (resolved !== undefined) candidate[key] = resolved
  }
  return Config(candidate)
}

/** Parse, validate and normalize a settings candidate. */
function parseCandidate(raw, Config, validateConfig) {
  const parsed = Config(raw)
  validateConfig(parsed)
  return parsed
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
    const editor = scope.configEditor
    if (connection === undefined || connection === null
      || typeof connection.rpc?.handle !== 'function'
      || editor === undefined || editor === null) {
      log(ctx, 'warn', 'web-run: settings page unavailable (Connection RPC or configEditor missing)')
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
          let written
          await editor.edit(entry, (current, inheritedArg) => {
            const rawCurrent = current ?? {}
            const inherited = inheritedArg ?? inheritedSnapshot ?? {}
            if (changes.length === 0) {
              written = cloneJson(rawCurrent)
              return cloneJson(rawCurrent)
            }
            const next = { ...cloneJson(inherited), ...cloneJson(rawCurrent) }
            for (const key of changes) next[key] = cloneJson(parsed[key])
            // A legacy auto+local choice appears as local in the new form.
            // Explicitly switching back to auto restores endpoint discovery.
            if (changes.includes('browserSource') && parsed.browserSource === 'auto' && !changes.includes('autoTarget')) {
              next.autoTarget = 'endpoint'
            }
            written = cloneJson(next)
            return next
          })
          let saved
          const currentEntry = findEntry()
          const effective = currentEntry?.fiber?.effectiveConfig
          if (effective !== null && typeof effective === 'object' && !Array.isArray(effective)) {
            saved = cloneJson(effective)
          } else {
            saved = savedConfigFrom(written, parsed, config, Config)
          }
          return {
            ok: true,
            value: {
              config: saved,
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

    try {
      // Connection RPC owns authentication, body limits, the request/response
      // envelope and route disposal with this injection scope.
      connection.rpc.handle(RPC_PATH, handler)
    } catch (error) {
      log(ctx, 'warn', `web-run: Connection RPC channel unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}
