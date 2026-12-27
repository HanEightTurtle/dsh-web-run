/**
 * Host half of the plugin-page settings UI. The browser page reads the
 * effective row config and saves a validated candidate through the profile's
 * configEditor, so changing a field follows the normal Loader restart path.
 * @module dsh-web-run/lib/settings-rpc
 */

import { testProxyConnectivity } from './proxy-test.js'
import { BrowserTier, displayEndpoint, endpointFromSettings, validateEndpointUrl } from './browser.js'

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

// The Loader interpolates nested !!js nodes before schema validation.
function hasExpression(value) {
  return value !== null && typeof value === 'object'
    && (typeof value.__jsExpr === 'string' || Object.values(value).some(hasExpression))
}

class InvalidSettings extends Error {}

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
    const probes = new AbortController()
    scope.effect(() => () => probes.abort(), 'web-run browser tests')
    let activeProbes = 0

    function parseCandidate(raw, checkEndpoint, fiber) {
      try {
        const parsed = fiber ? fiber.resolveConfig(raw) : Config(raw)
        validateConfig(parsed)
        if (checkEndpoint && parsed.browserSource === 'endpoint') {
          validateEndpointUrl('browserEndpoint', endpointFromSettings(parsed))
        }
        return parsed
      } catch (error) {
        throw new InvalidSettings(error instanceof Error ? error.message : String(error))
      }
    }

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
          const candidate = parseCandidate(payload.config, true)
          activeProbes += 1
          let tier
          try {
            tier = new BrowserTier(ctx, candidate)
            const timeoutMs = Math.min(Math.max(2000, candidate.browserTimeoutMs + 1000), 30000)
            const signals = [probes.signal, AbortSignal.timeout(timeoutMs)]
            if (signal) signals.push(signal)
            const value = await tier.probe(AbortSignal.any(signals))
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
          const changes = new Set(payload.changes)
          for (const key of changes) {
            if (!Object.hasOwn(defaults, key) || !Object.hasOwn(payload.config, key)) {
              return failure('bad-request', 'save changes name an unknown or missing config field')
            }
            if (hasExpression(payload.config[key])) {
              return failure('bad-request', 'save changes must not include JavaScript expressions')
            }
          }
          const entry = findEntry()
          if (!entry?.fiber?.effectiveConfig) return failure('no-entry', `profile entry "${ENTRY_ID}" is no longer available`)
          if (changes.size) {
            await editor.edit(entry, current => {
              const next = { ...current }
              for (const key of changes) next[key] = payload.config[key]
              const checkEndpoint = changes.has('browserSource') || changes.has('browserEndpoint')
              const parsed = parseCandidate(next, checkEndpoint, entry.fiber)
              for (const key of changes) next[key] = parsed[key]
              if (changes.has('browserSource') && parsed.browserSource === 'auto'
                && parsed.autoTarget === 'local' && !changes.has('autoTarget')) {
                next.autoTarget = 'endpoint'
                parseCandidate(next, true, entry.fiber)
              }
              return next
            })
          }
          const effective = findEntry()?.fiber?.effectiveConfig
          if (!effective) {
            log(ctx, 'warn', `web-run: no effective config for ${ENTRY_ID} after settings save`)
            return failure('no-entry', `profile entry "${ENTRY_ID}" is unavailable after saving; reload settings`)
          }
          return { ok: true, value: { config: cloneJson(effective) } }
        }
        return failure('gateway/bad-request', 'unknown method')
      } catch (error) {
        if (error instanceof InvalidSettings) return failure('bad-request', error.message)
        log(ctx, 'warn', `web-run: settings ${endpoint} failed (${error?.code ?? error?.name ?? 'Error'})`)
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
