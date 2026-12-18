/**
 * The browser tier: a real Chromium driven in-process by `patchright`.
 *
 * Two shapes, one driver:
 * - `browserEndpoint` connects to a browser that already runs — a CDP endpoint
 *   (`connectOverCDP`) or a Playwright browser server (`chromium.connect`) — so
 *   the plugin downloads nothing and inherits whatever that process does.
 * - otherwise it launches a local browser through `patchright`, using the
 *   configured executable path or the first executable detected on this machine.
 *
 * The connection is cached until idle/dispose. By default the tier opens an
 * ordinary page: a local launch uses one shared persistent profile
 * (`launchPersistentContext`, configured by `userDataDir`), and an endpoint
 * reuses the endpoint browser's existing default context when present or a
 * shared context created once for that connection. `isolated: true` restores
 * one anonymous context per render/live document so state never leaks.
 * @module dsh-web-run/lib/browser
 */

import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { proxyRouteFor } from '@deepseek-ai/dsh-http-proxy'
import { visibleText, visibleTextLength } from './classify.js'
import { MAX_REDIRECTS, validateFetchDestination } from './policy.js'
import { BRIDGE_ERROR_HEADER, startProxyBridge } from './proxy-bridge.js'

/** Default Chromium launch arguments for a local browser. */
export const DEFAULT_LAUNCH_ARGS = ['--disable-blink-features=AutomationControlled']

/** Common executable locations checked when no local browser path is configured. */
const LOCAL_EXECUTABLES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/opt/google/chrome/chrome',
  '/snap/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
]

/** Default subresource types a text render does not need. */
export const DEFAULT_BLOCKED_RESOURCE_TYPES = ['image', 'font', 'media']

/** Common executable locations for this process, adding per-user Windows installs. */
export function localExecutables(env = process.env) {
  const candidates = [...LOCAL_EXECUTABLES]
  const localAppData = typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : ''
  if (localAppData !== '') {
    candidates.push(
      `${localAppData}\\Google\\Chrome\\Application\\chrome.exe`,
      `${localAppData}\\Google\\Chrome SxS\\Application\\chrome.exe`,
      `${localAppData}\\Chromium\\Application\\chrome.exe`,
    )
  }
  return candidates
}

/** Default persistent profile path segments under the per-user data root. */
const DEFAULT_PROFILE_PARTS = ['dsh-web-run', 'chromium-profile']

/**
 * Resolve the persistent local browser profile directory. An explicit value may
 * start with `~`; an empty value uses a per-user application-data directory so
 * the plugin has an ordinary persistent profile without touching a desktop
 * browser's live profile.
 * @param {string|undefined} configured - configured `userDataDir`, or empty.
 * @param {NodeJS.ProcessEnv} [env] - environment providing HOME/XDG paths.
 * @param {NodeJS.Platform} [platform] - target platform.
 * @returns {string} the resolved absolute profile directory.
 */
export function resolveUserDataDir(configured, env = process.env, platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const raw = typeof configured === 'string' ? configured.trim() : ''
  const rawHome = platform === 'win32'
    ? (typeof env.USERPROFILE === 'string' && env.USERPROFILE !== ''
      ? env.USERPROFILE
      : (typeof env.HOME === 'string' ? env.HOME : ''))
    : (typeof env.HOME === 'string' && env.HOME !== ''
      ? env.HOME
      : (typeof env.USERPROFILE === 'string' ? env.USERPROFILE : ''))
  const home = rawHome !== '' ? rawHome : (platform === process.platform ? homedir() : '')
  if (raw !== '') {
    if (raw === '~') return pathApi.resolve(home)
    if (raw.startsWith('~/') || raw.startsWith('~\\')) return pathApi.resolve(home, raw.slice(2))
    return pathApi.resolve(raw)
  }
  if (platform === 'win32') {
    const localAppData = typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim() !== ''
      ? env.LOCALAPPDATA.trim()
      : pathApi.join(home, 'AppData', 'Local')
    return pathApi.resolve(localAppData, ...DEFAULT_PROFILE_PARTS)
  }
  if (platform === 'darwin') {
    return path.posix.resolve(home, 'Library', 'Application Support', ...DEFAULT_PROFILE_PARTS)
  }
  const xdg = typeof env.XDG_DATA_HOME === 'string' ? env.XDG_DATA_HOME.trim() : ''
  return path.posix.resolve(xdg !== '' ? xdg : path.posix.join(home, '.local', 'share'), ...DEFAULT_PROFILE_PARTS)
}

/** Default how long one connect attempt may take. */
const CONNECT_TIMEOUT_MS = 5000

/** Consecutive connection failures that open the short browser circuit. */
const BROWSER_FAILURE_THRESHOLD = 3

/** Time the browser tier stays skipped after repeated connection failures. */
const BROWSER_FAILURE_COOLDOWN_MS = 30_000

/** Validate a timeout value in Node's timer range. */
function validateTimeoutMs(name, value) {
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(`web-run: ${name} must be an integer between 1 and 2147483647 ms`)
  }
  return value
}

/** Validate a connection endpoint URL and scheme. */
export function validateEndpointUrl(name, value) {
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`web-run: ${name} requires a non-empty URL`)
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`web-run: ${name} must be a valid endpoint URL`)
  }
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.hostname === '') {
    throw new Error(`web-run: ${name} must start with http://, https://, ws:// or wss://`)
  }
  const port = url.port === '' ? undefined : Number(url.port)
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(`web-run: ${name} has an invalid port`)
  }
  return value
}

/** Render an endpoint without credentials, query, fragment or token-bearing path. */
export function displayEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.trim() === '') return ''
  try {
    const url = new URL(endpoint)
    return `${url.protocol}//${url.host}`
  } catch {
    return '[invalid endpoint]'
  }
}

/** Remove URL credentials/queries/fragments and auth headers from a diagnostic line. */
export function sanitizeDiagnostic(text) {
  return String(text ?? '')
    .replace(/\b(https?|wss?):\/\/[^\s"<>]+/gi, (match) => {
      try {
        const url = new URL(match)
        return `${url.protocol}//${url.host}`
      } catch {
        return '[url redacted]'
      }
    })
    .replace(/\b(proxy-authorization|authorization)\b\s*[:=]\s*.*/gi, '$1: [redacted]')
    .replace(/([?&][^=&#\s]*(?:pass(?:word|wd)?|pwd|token|secret|auth|key|apikey|session|signature|credential)[^=&#\s]*=)[^&#\s]*/gi, '$1[redacted]')
}

/** Race a promise or lazy operation against an AbortSignal. */
async function raceWithSignal(operation, signal) {
  const reason = signal?.reason ?? new DOMException('aborted', 'AbortError')
  if (signal?.aborted) {
    if (typeof operation !== 'function' && operation !== null && typeof operation?.then === 'function') {
      operation.then(() => {}, () => {})
    }
    throw reason
  }
  const promise = typeof operation === 'function' ? operation() : operation
  const cancelled = Promise.withResolvers()
  const onAbort = () => cancelled.reject(reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([promise, cancelled.promise])
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

/** Wait for a driver cleanup with a bounded timeout, consuming late rejections. */
async function boundedClose(promise, timeoutMs = 3000) {
  if (promise === null || promise === undefined || typeof promise.then !== 'function') return
  promise.then(() => {}, () => {})
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
    timer.unref?.()
  })
  await Promise.race([promise.catch(() => {}), timeout])
  if (timer !== undefined) clearTimeout(timer)
}

/** Close a resolved browser, bounding the wait and closing a late arrival. */
async function closeBrowserResolution(promise, timeoutMs = 3000) {
  if (promise === null || promise === undefined || typeof promise.then !== 'function') return
  let timer
  let timedOut = false
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(undefined) }, timeoutMs)
    timer.unref?.()
  })
  const resolved = promise.then(browser => browser, () => null)
  const browser = await Promise.race([resolved, timeout])
  if (timer !== undefined) clearTimeout(timer)
  if (browser === null) return
  if (timedOut) {
    promise.then((late) => { void boundedClose(late?.close?.(), timeoutMs) }, () => {})
    return
  }
  await boundedClose(browser?.close?.(), timeoutMs)
}

/** Close a resolved bridge, bounding the wait and closing a late arrival. */
async function closeBridgeResolution(promise, timeoutMs = 3000) {
  if (promise === null || promise === undefined || typeof promise.then !== 'function') return
  let timer
  let timedOut = false
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => { timedOut = true; resolve(undefined) }, timeoutMs)
    timer.unref?.()
  })
  const resolved = promise.then(bridge => bridge, () => null)
  const bridge = await Promise.race([resolved, timeout])
  if (timer !== undefined) clearTimeout(timer)
  if (bridge === null) return
  if (timedOut) {
    promise.then((late) => { void boundedClose(late?.close?.(), timeoutMs) }, () => {})
    return
  }
  await boundedClose(bridge?.close?.(), timeoutMs)
}

/** Wait for navigation response headers with a bounded fallback. */
async function boundedHeaders(response, timeoutMs = 2000) {
  if (response === null || response === undefined || typeof response.headers !== 'function') return {}
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({}), timeoutMs)
    timer.unref?.()
  })
  const headers = await Promise.race([
    Promise.resolve().then(() => response.headers()).catch(() => ({})),
    timeout,
  ])
  if (timer !== undefined) clearTimeout(timer)
  return headers ?? {}
}

/**
 * Split an HTTP(S) proxy URL into the shape Playwright expects. Credentials in
 * the URL become `username`/`password`, because Chromium's per-context proxy
 * takes them separately.
 * @param {string} raw - `http://` or `https://` proxy URL.
 * @param {string} [bypass] - Playwright/Chromium proxy bypass list.
 * @returns {{ server: string, bypass?: string, username?: string, password?: string }} the proxy option.
 */
export function playwrightProxy(raw, bypass) {
  const url = new URL(raw)
  const server = `${url.protocol}//${url.host}`
  const base = {
    server,
    ...(bypass === undefined || bypass === '' ? {} : { bypass }),
  }
  if (url.username === '' && url.password === '') return base
  return {
    ...base,
    ...(url.username === '' ? {} : { username: decodeURIComponent(url.username) }),
    ...(url.password === '' ? {} : { password: decodeURIComponent(url.password) }),
  }
}

/**
 * Convert a DSH/standard `NO_PROXY` list into a Chromium-compatible bypass list
 * for the fallback path used when the local loopback bridge cannot be reached
 * (a remote CDP endpoint). DSH bypasses a host and all its subdomains; Chromium
 * needs explicit `.domain`/`*.domain` entries. Port-scoped entries and CIDR
 * ranges are skipped rather than widened to whole hosts, because Chromium's
 * bypass list cannot express them safely. Loopback entries are always included
 * so Playwright does not inject its default `<-loopback>` rule.
 * @param {string|null|undefined} noProxy - comma- or whitespace-separated entries.
 * @returns {string} the Playwright `proxy.bypass` value.
 */
export function playwrightBypass(noProxy) {
  const entries = []
  const seen = new Set()
  const add = (entry) => {
    const key = entry.toLowerCase()
    if (key === '' || seen.has(key)) return
    seen.add(key)
    entries.push(entry)
  }
  for (const raw of String(noProxy ?? '').split(/[,\s]+/)) {
    const entry = raw.trim()
    if (entry === '') continue
    if (entry === '*') return '*'
    if (entry.includes('/')) continue
    let host = entry
    let portScoped = false
    if (host.startsWith('[')) {
      const close = host.indexOf(']')
      if (close !== -1) {
        if (host.length > close + 1) portScoped = true
        host = host.slice(1, close)
      }
    } else {
      const colon = host.indexOf(':')
      if (colon !== -1 && host.indexOf(':', colon + 1) === -1) {
        portScoped = true
        host = host.slice(0, colon)
      }
    }
    if (portScoped) continue
    host = host.toLowerCase().replace(/^\*\./, '').replace(/^\./, '').replace(/\.$/, '')
    if (host === '') continue
    add(host)
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(host) && host !== 'localhost') {
      add(`.${host}`)
      add(`*.${host}`)
    }
  }
  for (const host of ['localhost', '127.0.0.1', '::1', '[::1]']) add(host)
  return entries.join(',')
}

/** Whether a browser endpoint runs on this machine and can reach a loopback bridge. */
function isLocalEndpoint(endpoint) {
  try {
    const url = new URL(endpoint)
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase()
    return host === 'localhost' || host === '::1' || host === '0.0.0.0' || /^127\./.test(host)
  } catch {
    return false
  }
}

/**
 * Default per-URL route resolver: when isolated mode is on, an explicit proxy
 * config wins over the DSH policy; ordinary browser pages (isolated: false)
 * ignore the explicit proxy and follow the persistent/endpoint context's own
 * network settings plus the DSH proxy policy.
 */
function defaultProxyFor(config) {
  const explicit = config.isolated === true ? config.proxy : ''
  return (url) => {
    if (explicit !== '') return explicit
    const route = proxyRouteFor(url)
    return route.proxied ? route.proxy : undefined
  }
}

/**
 * Probe hostnames for finding a scheme proxy without touching the network.
 * Random labels avoid most explicit NO_PROXY entries; multiple suffixes cover
 * a bypass list that happens to block a stock domain.
 */
function probeHosts() {
  const token = Math.random().toString(36).slice(2, 10)
  return [
    `probe-${token}.dsh-web-run.invalid`,
    `probe-${token}.dsh-web-run.example`,
    `probe-${token}.dsh-web-run.test`,
    `probe-${token}.dsh-web-run.com`,
  ]
}

/** Whether a scheme has any proxy under the DSH policy. */
function proxyForScheme(proxyForUrl, protocol) {
  for (const host of probeHosts()) {
    let url
    try {
      url = new URL(`${protocol}//${host}/`)
    } catch {
      continue
    }
    const proxy = proxyForUrl(url)
    if (proxy !== undefined) return proxy
  }
  return undefined
}

/** Whether Chromium's bypass matcher keeps a URL direct. */
function bypassMatches(bypass, url) {
  if (bypass === '*') return true
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  for (const raw of String(bypass ?? '').split(',')) {
    let entry = raw.trim().toLowerCase()
    if (entry === '') continue
    if (entry.startsWith('[') && entry.endsWith(']')) entry = entry.slice(1, -1)
    entry = entry.replace(/^\*\./, '').replace(/^\./, '').replace(/\.$/, '')
    if (entry === '') continue
    if (host === entry || host.endsWith(`.${entry}`)) return true
  }
  return false
}

/** Whether a Playwright error came from a navigation replacing the document. */
export function isNavigationRaceError(error) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /Execution context was destroyed|Cannot find context with specified id|frame was detached|Unable to retrieve content because the page is navigating/i.test(message)
}

/**
 * Read the current page HTML, retrying when a client-side navigation replaces
 * the document while Playwright is reading it. Complex pages often trigger a
 * redirect or reload shortly after the load event; the caller wants the new
 * document, not a fatal "execution context destroyed" error.
 * @param {object} page - Playwright page.
 * @param {AbortSignal|undefined} signal - cancellation.
 * @param {number} timeoutMs - bound for the retry wait.
 * @returns {Promise<string>} the page HTML.
 */
async function readPageContentAfterNavigation(page, signal, timeoutMs) {
  let lastError
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await raceWithSignal(() => page.content(), signal)
    } catch (error) {
      lastError = error
      if (signal?.aborted) throw error
      if (!isNavigationRaceError(error) || attempt === 2) throw error
      if (typeof page.waitForLoadState === 'function') {
        try {
          await raceWithSignal(
            () => page.waitForLoadState('domcontentloaded', { timeout: Math.max(1, Math.min(timeoutMs, 5000)) }),
            signal,
          )
        } catch (waitError) {
          if (signal?.aborted) throw waitError
        }
      }
      if (typeof page.waitForTimeout === 'function') {
        try {
          await raceWithSignal(() => page.waitForTimeout(50), signal)
        } catch (waitError) {
          if (signal?.aborted) throw waitError
        }
      }
    }
  }
  throw lastError
}

/**
 * Resolve a remote-Playwright context proxy when the loopback bridge cannot be
 * reached. The main navigation must keep its DSH route: if the requested URL is
 * proxied, use that proxy; if it is direct because of an expressible no-proxy
 * rule, use a same-scheme proxy and rely on the bypass list to keep it direct.
 * If the route cannot be expressed, fail the browser tier rather than silently
 * sending the main navigation through a proxy or leaking external requests.
 */
function remoteProxyFor(proxyForUrl, targetUrl) {
  const direct = proxyForUrl(targetUrl)
  const bypass = playwrightBypass(process.env.no_proxy || process.env.NO_PROXY || '')
  if (direct !== undefined) return playwrightProxy(direct, bypass)

  const sameSchemeProxy = proxyForScheme(proxyForUrl, targetUrl.protocol)
  if (sameSchemeProxy === undefined) {
    const otherScheme = targetUrl.protocol === 'https:' ? 'http:' : 'https:'
    const otherProxy = proxyForScheme(proxyForUrl, otherScheme)
    if (otherProxy !== undefined) {
      throw new Error(`browser proxy routing cannot express a direct ${targetUrl.protocol} navigation while ${otherScheme} is proxied`)
    }
    return undefined
  }
  if (!bypassMatches(bypass, targetUrl)) {
    throw new Error(`browser proxy routing cannot express the direct route for ${targetUrl.origin}${targetUrl.pathname} (port-scoped, CIDR or loopback-range rule)`)
  }
  return playwrightProxy(sameSchemeProxy, bypass)
}

/** Whether a timed-out navigation produced a DOM with visible body content. */
function hasRenderableContent(html) {
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)(?:<\/body\s*>|$)/i.exec(html)
  const body = bodyMatch === null
    ? html.replace(/<head\b[\s\S]*?(?:<\/head\s*>|$)/gi, ' ').replace(/<title\b[\s\S]*?(?:<\/title\s*>|$)/gi, ' ')
    : bodyMatch[1]
  const stripped = body
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
  if (visibleTextLength(stripped) > 0) return true
  return /<(img|svg|canvas|video|audio|iframe|picture|object|embed)\b/i.test(stripped)
}

/**
 * Return the configured browser endpoint.
 * @param {object} config - resolved plugin config.
 * @returns {string} the configured endpoint, or `''` when none is set.
 */
export function configuredEndpoint(config) {
  return typeof config.browserEndpoint === 'string' ? config.browserEndpoint.trim() : ''
}

/**
 * Find a usable local Chromium executable. An explicit path wins; otherwise the
 * common system Chrome/Chromium install locations are checked. Only existing
 * executables are considered: the plugin never downloads a browser. No port or
 * protocol is probed.
 * @param {string} configuredPath - explicit executable path, or `''`.
 * @returns {string|undefined} an existing executable path, or `undefined`.
 */
export function findLocalExecutable(configuredPath, env = process.env) {
  const explicit = typeof configuredPath === 'string' ? configuredPath.trim() : ''
  if (explicit !== '') return existsSync(explicit) ? explicit : undefined
  for (const candidate of localExecutables(env)) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * Pick the endpoint to use: the configured one or the environment override.
 * An empty result means a local browser is used; no endpoint is probed.
 * @param {object} config - resolved plugin config.
 * @returns {Promise<string|undefined>} the endpoint, or `undefined` to launch locally.
 */
export async function resolveEndpoint(config) {
  if (config.browserSource === 'local') return undefined
  if (config.browserSource === 'auto' && config.autoTarget === 'local') return undefined
  const configuredInConfig = configuredEndpoint(config)
  if (configuredInConfig !== '') return configuredInConfig
  const configuredEnv = (process.env.DSH_BROWSER_ENDPOINT ?? '').trim()
  if (configuredEnv !== '') return configuredEnv
  if (config.browserSource === 'endpoint') {
    throw new Error('web-run: browserSource endpoint requires browserEndpoint or DSH_BROWSER_ENDPOINT')
  }
  return undefined
}

/**
 * Wrap a Playwright persistent BrowserContext in the small browser-like surface
 * `BrowserTier` caches. The persistent context is the only context in that
 * browser, so callers lease page-only facades instead of creating new contexts.
 * @param {object} context - BrowserContext returned by launchPersistentContext.
 * @returns {object} browser-like wrapper carrying `__persistentContext`.
 */
function wrapPersistentContext(context) {
  let underlyingBrowser
  try {
    underlyingBrowser = typeof context.browser === 'function' ? context.browser() : undefined
  } catch {
    underlyingBrowser = undefined
  }
  const eventSource = underlyingBrowser
    && (typeof underlyingBrowser.once === 'function' || typeof underlyingBrowser.on === 'function')
    ? underlyingBrowser
    : context
  return {
    __persistentContext: context,
    browser() { return underlyingBrowser },
    isConnected() {
      if (underlyingBrowser !== undefined
        && typeof underlyingBrowser.isConnected === 'function') {
        return underlyingBrowser.isConnected() !== false
      }
      if (typeof context.isClosed === 'function') return !context.isClosed()
      return true
    },
    on(event, handler) {
      const name = event === 'disconnected' && eventSource !== underlyingBrowser ? 'close' : event
      return eventSource.on?.(name, handler)
    },
    once(event, handler) {
      const name = event === 'disconnected' && eventSource !== underlyingBrowser ? 'close' : event
      return eventSource.once?.(name, handler)
    },
    async close() {
      await context.close?.()
    },
  }
}

/**
 * Create a page-owning facade over a shared BrowserContext. Each facade opens
 * pages in the shared context and closes only its own pages when released, so
 * sibling live documents and the user's existing endpoint pages stay open.
 * @param {object} shared - shared persistent/existing/default BrowserContext.
 * @returns {object} a page-owning context facade.
 */
function sharedContextFacade(shared) {
  const pages = new Set()
  let closed = false
  const latestPage = () => [...pages].at(-1)
  const dropPage = (page) => {
    pages.delete(page)
  }
  return {
    async newPage() {
      if (closed) throw new Error('browser context facade is closed')
      const page = await shared.newPage()
      if (closed) {
        await boundedClose(page?.close?.(), 3000)
        throw new Error('browser context facade is closed')
      }
      pages.add(page)
      if (typeof page.once === 'function') page.once('close', () => dropPage(page))
      return page
    },
    async close() {
      if (closed) return
      closed = true
      const closing = [...pages].map(page => Promise.resolve(page.close?.()).catch(() => {}))
      pages.clear()
      await Promise.all(closing)
    },
    isClosed() {
      return closed
    },
    on(event, handler) {
      return shared.on?.(event, handler)
    },
    once(event, handler) {
      return shared.once?.(event, handler)
    },
    off(event, handler) {
      return shared.off?.(event, handler)
    },
    route(pattern, handler) {
      const page = latestPage()
      if (typeof page?.route === 'function') return page.route(pattern, handler)
      return shared.route?.(pattern, handler)
    },
    routeWebSocket(pattern, handler) {
      const page = latestPage()
      if (typeof page?.routeWebSocket === 'function') return page.routeWebSocket(pattern, handler)
      return shared.routeWebSocket?.(pattern, handler)
    },
  }
}

export class BrowserTier {
  /**
   * @param {object} ctx - context that may carry the subprocess service.
   * @param {object} config - resolved plugin config.
   * @param {object} [deps] - injectable driver and endpoint resolver, for tests.
   * @param {() => Promise<object>} [deps.driver] - returns a patchright-compatible module.
   * @param {(config: object) => Promise<string|undefined>} [deps.endpoint] - resolves the browser endpoint.
   * @param {(url: URL) => string|undefined} [deps.proxyFor] - per-URL proxy route resolver.
   * @param {(url: URL|string) => Promise<URL>} [deps.validateTarget] - destination policy check for tests.
   */
  constructor(ctx, config, deps = {}) {
    this.ctx = ctx
    this.config = config
    this.loadDriver = deps.driver ?? (() => loadDriver())
    this.findEndpoint = deps.endpoint ?? resolveEndpoint
    if (config.launchOptions !== undefined && config.launchOptions !== null) {
      if (typeof config.launchOptions !== 'object' || Array.isArray(config.launchOptions)) {
        throw new Error('web-run: launchOptions must be an object')
      }
      if (config.launchOptions.args !== undefined
        && (!Array.isArray(config.launchOptions.args) || config.launchOptions.args.some(arg => typeof arg !== 'string'))) {
        throw new Error('web-run: launchOptions.args must be an array of strings')
      }
    }
    if (config.connectOptions !== undefined && config.connectOptions !== null
      && (typeof config.connectOptions !== 'object' || Array.isArray(config.connectOptions))) {
      throw new Error('web-run: connectOptions must be an object')
    }
    this.proxyForUrl = deps.proxyFor ?? defaultProxyFor(config)
    this.validateTarget = deps.validateTarget ?? ((url) => validateFetchDestination(url, {
      allowPrivateAddresses: config.allowPrivateAddresses === true,
    }))
    this.resolveUserDataDir = deps.userDataDir ?? ((current) => resolveUserDataDir(current.userDataDir))
    /** @type {Promise<object>|undefined} cached browser connection. */
    this.browserPromise = undefined
    /** @type {Promise<void>|undefined} shallow browser close in progress. */
    this.closingBrowserPromise = undefined
    /** Shared context created by the plugin for an endpoint without one. */
    this.endpointSharedContext = undefined
    /** Contexts/pages currently leased by an in-flight render, probe or live session. */
    this.activeLeases = new Set()
    /** Per-owned-context route state, keyed by the real BrowserContext. */
    this.ownedRouteStates = new WeakMap()
    /** Contexts created by this tier (excluded from user's existing contexts). */
    this.pluginContexts = new WeakSet()
    /** Aborted on dispose so pending context/browser waits settle promptly. */
    this.disposeController = new AbortController()
    /** Temporary profile directory created for a local persistent probe. */
    this.tempUserDataDir = undefined
    /** @type {string|undefined} how the browser was obtained, for diagnostics. */
    this.mode = undefined
    /** @type {string|undefined} browser endpoint when connected remotely, undefined for local launch. */
    this.endpoint = undefined
    /** @type {Promise<{ url: string, close: () => Promise<void> }>|undefined} loopback policy bridge. */
    this.bridgePromise = undefined
    /** Set by dispose(): no new browser connection or bridge may start afterwards. */
    this.disposed = false
    /** Number of renders holding a concurrency slot. */
    this.activeRenders = 0
    /** Live-page reservations made before navigation completes. */
    this.pendingLive = 0
    /** Live page sessions that keep their context open for web_run interactions. */
    this.liveSessions = new Set()
    /** @type {Array<{ resolve: () => void, reject: (error: unknown) => void, signal?: AbortSignal, onAbort?: () => void }>} */
    this.renderWaiters = []
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    this.idleTimer = undefined
    /** Consecutive connection/launch failures for the short circuit breaker. */
    this.consecutiveOpenFailures = 0
    /** Epoch milliseconds until which new browser connections are skipped. */
    this.circuitOpenUntil = 0
  }

  /** Combine a caller signal with this tier's dispose signal. */
  cancelSignal(signal) {
    const dispose = this.disposeController.signal
    if (signal === undefined || signal === null) return dispose
    return AbortSignal.any([signal, dispose])
  }

  /** Stop any pending idle-reclaim timer. */
  clearIdleTimer() {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  /** Close one plugin-created shared endpoint context once. */
  closeSharedEntryContext(entry) {
    if (entry === undefined || entry.context === undefined) return undefined
    if (entry.closePromise !== undefined) return entry.closePromise
    entry.closePromise = boundedClose(entry.context.close?.(), 3000)
    return entry.closePromise
  }

  /** Invalidate and await cleanup of a plugin-created shared endpoint context. */
  async waitCloseSharedEntry(entry) {
    if (entry === undefined) return
    entry.invalidated = true
    entry.controller?.abort(new Error('shared context closed'))
    if (entry.context !== undefined) {
      await this.closeSharedEntryContext(entry)
      return
    }
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, 3000)
      timer.unref?.()
    })
    const settled = entry.promise.then(() => true, () => false)
    await Promise.race([settled, timeout])
    if (timer !== undefined) clearTimeout(timer)
    if (entry.context !== undefined) await this.closeSharedEntryContext(entry)
  }

  /** Close the shared connection and bridge once no render is active. */
  async closeIdleBrowser() {
    if (this.disposed || this.activeRenders > 0 || this.liveSessions.size > 0) return
    if (this.closingBrowserPromise !== undefined) return await this.closingBrowserPromise
    const pending = this.browserPromise
    this.browserPromise = undefined
    const shared = this.endpointSharedContext
    this.endpointSharedContext = undefined
    const bridgePending = this.bridgePromise
    this.bridgePromise = undefined
    const closing = (async () => {
      await this.waitCloseSharedEntry(shared)
      await closeBrowserResolution(pending)
      await closeBridgeResolution(bridgePending)
      await this.removeTempUserDataDir()
    })()
    this.closingBrowserPromise = closing
    try {
      await closing
    } finally {
      if (this.closingBrowserPromise === closing) this.closingBrowserPromise = undefined
    }
  }

  /** Remove a temporary probe profile once its browser is closed. */
  async removeTempUserDataDir() {
    const dir = this.tempUserDataDir
    this.tempUserDataDir = undefined
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }

  /** Schedule the idle connection close after the last active render finishes. */
  scheduleIdleClose() {
    this.clearIdleTimer()
    const idleMs = this.config.browserIdleTimeoutMs ?? 60_000
    if (this.disposed || this.activeRenders > 0 || this.liveSessions.size > 0
      || !Number.isFinite(idleMs) || idleMs <= 0) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      void this.closeIdleBrowser()
    }, idleMs)
    this.idleTimer.unref?.()
  }

  /**
   * Wait for one concurrency slot in FIFO order.
   * @param {AbortSignal|undefined} signal - cancellation while queued.
   * @returns {Promise<void>} resolves when the slot is held.
   */
  async acquireRenderSlot(signal) {
    signal?.throwIfAborted?.()
    const max = this.config.maxBrowserConcurrency ?? 2
    if (this.activeRenders < max && this.renderWaiters.length === 0) {
      this.activeRenders += 1
      this.clearIdleTimer()
      return
    }
    return await new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => {
          signal?.removeEventListener('abort', onAbort)
          this.activeRenders += 1
          this.clearIdleTimer()
          resolve()
        },
        reject,
        signal,
      }
      const onAbort = () => {
        const index = this.renderWaiters.indexOf(waiter)
        if (index !== -1) this.renderWaiters.splice(index, 1)
        reject(signal?.reason ?? new Error('web run aborted'))
      }
      waiter.onAbort = onAbort
      signal?.addEventListener('abort', onAbort, { once: true })
      this.renderWaiters.push(waiter)
    })
  }

  /** Release a render slot and hand it to the next waiter, or start idle reclaim. */
  releaseRenderSlot() {
    this.activeRenders = Math.max(0, this.activeRenders - 1)
    while (this.renderWaiters.length > 0) {
      const waiter = this.renderWaiters.shift()
      if (waiter === undefined) break
      waiter.signal?.removeEventListener('abort', waiter.onAbort)
      if (waiter.signal?.aborted === true) {
        waiter.reject(waiter.signal.reason ?? new Error('web run aborted'))
        continue
      }
      waiter.resolve()
      return
    }
    this.scheduleIdleClose()
  }

  /** Start the loopback proxy bridge used for browser requests under DSH policy. */
  async bridge() {
    if (this.disposed) throw new Error('web-run browser tier is disposed')
    if (this.bridgePromise === undefined) {
      const created = startProxyBridge({
        routeFor: (url) => this.proxyForUrl(url),
        validateTarget: (url) => this.validateTarget(url),
        ignoreHttpsErrors: this.config.ignoreHttpsErrors === true,
      })
      this.bridgePromise = created
      created.catch(() => {
        if (this.bridgePromise === created) this.bridgePromise = undefined
      })
    }
    return await this.bridgePromise
  }

  /** Whether the browser can reach a loopback bridge owned by this process. */
  canUseBridge() {
    if (this.endpoint === undefined) return true
    return isLocalEndpoint(this.endpoint)
  }

  /**
   * Get the shared browser, connecting or launching once.
   * @returns {Promise<object>} the playwright Browser.
   */
  async browser(options = {}) {
    if (this.disposed) throw new Error('web-run browser tier is disposed')
    if (this.closingBrowserPromise !== undefined) await this.closingBrowserPromise
    if (this.disposed) throw new Error('web-run browser tier is disposed')
    if (this.circuitOpenUntil > Date.now()) {
      throw new Error('web-run browser tier is cooling down after repeated connection failures')
    }
    const cached = this.browserPromise
    if (cached !== undefined) {
      const browser = await cached
      if (browser.isConnected?.() !== false) return browser
      if (this.browserPromise === cached) this.browserPromise = undefined
    }
    // Concurrent requests can notice the same disconnect. A late event from
    // the old connection must never evict its replacement.
    if (this.browserPromise === undefined) {
      const invalidate = (browser) => {
        if (this.browserPromise !== pending) return
        this.browserPromise = undefined
        const shared = this.endpointSharedContext
        if (shared !== undefined && (browser === undefined || shared.browser === browser)) {
          this.endpointSharedContext = undefined
          shared.invalidated = true
          shared.controller?.abort(new Error('endpoint browser disconnected while creating the shared context'))
          if (shared.context !== undefined) void this.closeSharedEntryContext(shared)
        }
        for (const session of [...this.liveSessions]) {
          if (browser === undefined || session.browser === browser) {
            void session.close?.().catch?.(() => {})
          }
        }
        this.scheduleIdleClose()
      }
      const pending = this.open(options).then(browser => {
        this.consecutiveOpenFailures = 0
        this.circuitOpenUntil = 0
        browser.once?.('disconnected', () => invalidate(browser))
        return browser
      })
      this.browserPromise = pending
      pending.catch(() => {
        invalidate()
        this.consecutiveOpenFailures += 1
        if (this.consecutiveOpenFailures >= BROWSER_FAILURE_THRESHOLD) {
          this.circuitOpenUntil = Date.now() + BROWSER_FAILURE_COOLDOWN_MS
          this.consecutiveOpenFailures = 0
          this.ctx.logger?.warn?.('web-run: browser tier cooling down after repeated connection failures')
        }
      })
    }
    return this.browserPromise
  }

  /** Resolve which Playwright connection API an endpoint uses. */
  connectionKind(endpoint = this.endpoint) {
    if (this.config.connectMode === 'endpoint') return 'endpoint'
    if (this.config.connectMode === 'cdp') return 'cdp'
    if (typeof endpoint === 'string' && /^wss?:\/\//i.test(endpoint)) {
      try {
        const url = new URL(endpoint)
        if (!/\/devtools(?:\/|$)/i.test(url.pathname)) return 'endpoint'
      } catch {
        // Fall through to the CDP default for malformed URLs.
      }
    }
    return 'cdp'
  }

  /** Connect to the configured endpoint, else launch a local browser. */
  async open({ probe = false, signal } = {}) {
    const aborted = () => this.disposed || signal?.aborted === true
    const abortedError = () => {
      if (this.disposed) return new Error('web-run browser tier is disposed')
      return signal?.reason ?? new Error('web operation aborted')
    }
    if (this.disposed) throw new Error('web-run browser tier is disposed')
    const endpoint = await this.findEndpoint(this.config)
    if (aborted()) throw abortedError()
    if (endpoint !== undefined) {
      const kind = this.connectionKind(endpoint)
      this.mode = `${kind} ${displayEndpoint(endpoint)}`
      this.endpoint = endpoint
      const driver = await this.loadDriver()
      if (aborted()) throw abortedError()
      const timeout = validateTimeoutMs(
        'connectTimeoutMs',
        this.config.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
      )
      const options = {
        timeout,
        // Preserve an existing CDP default context's own download/focus/media
        // settings unless the user explicitly overrides connectOptions.
        ...(kind === 'cdp' ? { noDefaults: true } : {}),
        ...(this.config.connectOptions ?? {}),
      }
      const browser = kind === 'endpoint'
        ? await driver.chromium.connect(endpoint, options)
        : await driver.chromium.connectOverCDP(endpoint, options)
      if (aborted()) {
        await browser.close?.().catch?.(() => {})
        throw abortedError()
      }
      this.ctx.logger?.debug?.(`web-run: connected (${kind}) to ${displayEndpoint(endpoint)}`)
      return browser
    }
    this.mode = 'local launch'
    this.endpoint = undefined
    const driver = await this.loadDriver()
    if (aborted()) throw abortedError()
    const configuredPath = (this.config.chromeExecutablePath ?? '').trim()
    const channel = this.config.chromeChannel
    const executablePath = channel === ''
      ? findLocalExecutable(configuredPath)
      : (configuredPath === '' ? undefined : configuredPath)
    if (channel === '' && executablePath === undefined) {
      throw new Error(configuredPath === ''
        ? 'no local Chrome/Chromium executable found; set chromeExecutablePath or configure browserEndpoint (the plugin never downloads a browser)'
        : `local browser executable not found at "${configuredPath}"`)
    }
    const headless = this.config.headless ?? true
    const extraLaunchArgs = Array.isArray(this.config.launchOptions?.args)
      ? this.config.launchOptions.args
      : []
    const seenArgs = new Set()
    const args = []
    for (const arg of [
      ...DEFAULT_LAUNCH_ARGS,
      ...(this.config.launchArgs ?? []),
      ...extraLaunchArgs,
    ]) {
      if (!seenArgs.has(arg)) {
        seenArgs.add(arg)
        args.push(arg)
      }
    }
    const launchSettings = {
      headless,
      chromiumSandbox: this.config.chromiumSandbox === true,
      ...(executablePath !== undefined && executablePath !== '' ? { executablePath } : {}),
      ...(channel !== '' ? { channel } : {}),
      ...(this.config.launchOptions ?? {}),
      args,
    }
    if (this.config.isolated !== true) {
      const bridge = await this.bridge()
      if (aborted()) {
        throw abortedError()
      }
      let userDataDir
      let probeDir
      if (probe === true) {
        userDataDir = await mkdtemp(path.join(tmpdir(), 'dsh-web-run-probe-'))
        probeDir = userDataDir
        if (aborted()) {
          await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
          throw abortedError()
        }
        this.tempUserDataDir = userDataDir
      } else {
        userDataDir = this.resolveUserDataDir(this.config)
      }
      let context
      try {
        context = await driver.chromium.launchPersistentContext(userDataDir, {
          ...launchSettings,
          proxy: { server: bridge.url },
          ...(this.config.userAgent === '' ? {} : { userAgent: this.config.userAgent }),
          ignoreHTTPSErrors: this.config.ignoreHttpsErrors === true,
          acceptDownloads: false,
          serviceWorkers: 'block',
        })
      } catch (error) {
        if (probeDir !== undefined) {
          if (this.tempUserDataDir === probeDir) this.tempUserDataDir = undefined
          await rm(probeDir, { recursive: true, force: true }).catch(() => {})
        }
        throw error
      }
      if (aborted()) {
        await context.close?.().catch?.(() => {})
        if (probeDir !== undefined) {
          if (this.tempUserDataDir === probeDir) this.tempUserDataDir = undefined
          await rm(probeDir, { recursive: true, force: true }).catch(() => {})
        }
        throw abortedError()
      }
      this.mode = 'local patchright persistent'
      this.ctx.logger?.debug?.(`web-run: launched a persistent local browser (patchright${executablePath === undefined ? '' : `: ${executablePath}`}; profile: ${userDataDir})`)
      return wrapPersistentContext(context)
    }
    const browser = await driver.chromium.launch(launchSettings)
    if (aborted()) {
      await browser.close?.().catch?.(() => {})
      throw abortedError()
    }
    this.mode = 'local patchright'
    this.ctx.logger?.debug?.(`web-run: launched a local browser (patchright${executablePath === undefined ? '' : `: ${executablePath}`})`)
    return browser
  }

  /**
   * Resolve the browser context proxy option for the requested URL. Under the
   * DSH policy a local bridge gives exact per-request routing; a remote
   * browser endpoint gets a context proxy plus the best-effort bypass list.
   */
  async contextProxy(targetUrl, { probe = false } = {}) {
    if (this.canUseBridge()) {
      const bridge = await this.bridge()
      return { proxy: { server: bridge.url }, bridge: true, routing: 'bridge' }
    }
    let proxy
    let routing
    if (this.config.isolated === true && this.config.proxy !== '') {
      proxy = playwrightProxy(this.config.proxy)
      routing = 'explicit'
    } else if (probe) {
      proxy = undefined
      routing = 'probe'
    } else {
      proxy = remoteProxyFor(this.proxyForUrl, targetUrl)
      routing = 'policy'
    }
    if ((proxy?.username ?? '') !== '' || (proxy?.password ?? '') !== '') {
      throw new Error('authenticated proxies require a local browser connected through the loopback bridge; a remote browser cannot isolate proxy credentials from site authentication prompts')
    }
    return { proxy, bridge: false, routing }
  }

  /** Options used when creating a fresh browser context. */
  contextSettings(proxySettings) {
    return {
      ...(proxySettings.proxy === undefined ? {} : { proxy: proxySettings.proxy }),
      ...(this.config.userAgent === '' ? {} : { userAgent: this.config.userAgent }),
      ignoreHTTPSErrors: this.config.ignoreHttpsErrors === true,
      acceptDownloads: false,
      serviceWorkers: 'block',
    }
  }

  /** Existing default context on a connected endpoint browser, if any. */
  existingEndpointContext(browser) {
    if (typeof browser?.contexts !== 'function') return undefined
    let contexts
    try {
      contexts = browser.contexts()
    } catch {
      return undefined
    }
    if (!Array.isArray(contexts)) return undefined
    return contexts.find(context => context !== null && context !== undefined
      && !this.pluginContexts.has(context)
      && context !== this.endpointSharedContext?.context
      && !(typeof context.isClosed === 'function' && context.isClosed()))
  }

  /**
   * Fail closed when a normal endpoint page would silently ignore explicit
   * context-level overrides that the endpoint's existing context owns.
   */
  async assertEndpointNormalCompatible(targetUrl, { checkRoute = true } = {}) {
    const conflicts = []
    // An explicit proxy is ignored in ordinary mode (the field is disabled and
    // not applied); only overrides that would silently not take effect are
    // rejected here.
    if (this.config.userAgent !== '') conflicts.push('userAgent')
    if (this.config.ignoreHttpsErrors === true) conflicts.push('ignoreHttpsErrors')
    if (conflicts.length === 0 && checkRoute) {
      const route = await this.proxyForUrl(targetUrl)
      if (route !== undefined && route !== null) conflicts.push('the DSH proxy route')
    }
    if (conflicts.length > 0) {
      throw new Error(`web-run: an endpoint's existing default browser context cannot apply ${conflicts.join(', ')}; set isolated: true to use an isolated context with the configured browser settings`)
    }
  }

  /**
   * Check that a later URL/request can still use the fixed proxy context that
   * was already selected. Returns an error instead of silently misrouting.
   */
  async proxyCompatibilityError(targetUrl, proxySettings) {
    if (proxySettings === undefined || proxySettings === null) return undefined
    if (proxySettings.routing === 'bridge'
      || proxySettings.routing === 'explicit'
      || proxySettings.routing === 'probe') return undefined
    if (proxySettings.routing === 'existing') {
      let route
      try {
        route = await this.proxyForUrl(targetUrl)
      } catch (error) {
        return new Error(`web-run: this endpoint's existing default browser context cannot apply the proxy policy (${describe(error)}); set isolated: true to use an isolated context with the configured browser settings`)
      }
      if (route !== undefined && route !== null) {
        return new Error('web-run: this endpoint\'s existing default browser context cannot apply the DSH proxy route for a navigation or subresource; set isolated: true to use an isolated context with the configured browser settings')
      }
      return undefined
    }
    if (proxySettings.routing === 'policy') {
      let desired
      try {
        desired = remoteProxyFor(this.proxyForUrl, targetUrl)
      } catch (error) {
        return new Error(`web-run: this shared endpoint context cannot apply the proxy route (${describe(error)}); set isolated: true to use an isolated context with the configured browser settings`)
      }
      const expected = proxySettings.proxy
      if (desired === undefined) {
        if (expected === undefined) return undefined
        if (bypassMatches(expected.bypass ?? '', targetUrl)) return undefined
        return new Error(`web-run: this shared endpoint context is configured to proxy via ${expected.server} but ${targetUrl.hostname} requires a direct route; set isolated: true to use an isolated context with the configured browser settings`)
      }
      if (expected === undefined || expected.server !== desired.server) {
        return new Error(`web-run: this shared endpoint context cannot apply the proxy route for ${targetUrl.hostname} (requires ${desired.server}${expected === undefined ? '' : `, configured ${expected.server}`}); set isolated: true to use an isolated context with the configured browser settings`)
      }
      return undefined
    }
    return undefined
  }

  async assertSharedRouteCompatible(targetUrl, proxySettings) {
    const error = await this.proxyCompatibilityError(targetUrl, proxySettings)
    if (error !== undefined) throw error
  }

  /** Wait for a plugin-created shared context, racing its waiter against cancellation. */
  async waitSharedEndpointContext(entry, signal) {
    if (entry.invalidated) throw new Error('web-run: endpoint browser disconnected while creating the shared context')
    if (this.disposed) throw new Error('web-run browser tier is disposed')
    const waitSignal = signal === undefined || signal === null
      ? entry.controller.signal
      : AbortSignal.any([this.cancelSignal(signal), entry.controller.signal])
    const context = await raceWithSignal(entry.promise, waitSignal)
    if (this.disposed) throw new Error('web-run browser tier is disposed')
    if (entry.invalidated || this.endpointSharedContext !== entry) {
      throw new Error('web-run: endpoint browser disconnected while creating the shared context')
    }
    if (typeof context?.isClosed === 'function' && context.isClosed()) {
      if (this.endpointSharedContext === entry) this.endpointSharedContext = undefined
      return undefined
    }
    return context
  }

  async acquireSharedEndpointContext(entry, targetUrl, signal, { checkRoute = true } = {}) {
    const context = await this.waitSharedEndpointContext(entry, signal)
    if (context === undefined) return undefined
    if (checkRoute) await this.assertSharedRouteCompatible(targetUrl, entry.proxySettings)
    return {
      context: sharedContextFacade(context),
      proxySettings: entry.proxySettings,
      actualContext: context,
      ownedContext: true,
      shared: true,
    }
  }

  async createSharedEndpointContext(browser, proxySettings, signal) {
    signal?.throwIfAborted?.()
    if (this.disposed) throw new Error('web-run browser tier is disposed')
    const pending = browser.newContext(this.contextSettings(proxySettings))
    const entry = {
      browser,
      promise: pending,
      context: undefined,
      proxySettings,
      invalidated: false,
      controller: new AbortController(),
    }
    this.endpointSharedContext = entry
    pending.then((context) => {
      entry.context = context
      if (context !== null && typeof context === 'object') this.pluginContexts.add(context)
      if (entry.invalidated || this.disposed) {
        if (this.endpointSharedContext === entry) this.endpointSharedContext = undefined
        void this.closeSharedEntryContext(entry)
      }
    }, () => {
      if (this.endpointSharedContext === entry) this.endpointSharedContext = undefined
    })
    let context
    try {
      context = await raceWithSignal(pending, AbortSignal.any([this.cancelSignal(signal), entry.controller.signal]))
    } catch (error) {
      if (entry.invalidated) throw new Error('web-run: endpoint browser disconnected while creating the shared context')
      throw error
    }
    if (this.disposed) {
      if (this.endpointSharedContext === entry) this.endpointSharedContext = undefined
      entry.invalidated = true
      entry.controller.abort(new Error('web-run browser tier is disposed'))
      throw new Error('web-run browser tier is disposed')
    }
    if (entry.invalidated || this.endpointSharedContext !== entry) {
      throw new Error('web-run: endpoint browser disconnected while creating the shared context')
    }
    return {
      context: sharedContextFacade(context),
      proxySettings,
      actualContext: context,
      ownedContext: true,
      shared: true,
    }
  }

  /**
   * Acquire the context for one render/live session. Shared ordinary pages use
   * a page-owning facade over a persistent/default context; isolated mode
   * creates and owns a fresh context.
   * @param {object} browser - cached browser or persistent wrapper.
   * @param {URL} targetUrl - target page URL.
   * @param {AbortSignal|undefined} signal - cancellation.
   * @returns {Promise<object>} the context, proxy mode and ownership details.
   */
  async acquireContext(browser, targetUrl, signal, { checkRoute = true, forProbe = false } = {}) {
    signal?.throwIfAborted?.()
    if (this.disposed) throw new Error('web-run browser tier is disposed')
    if (browser?.__persistentContext !== undefined) {
      return {
        context: sharedContextFacade(browser.__persistentContext),
        proxySettings: { proxy: undefined, bridge: true, routing: 'bridge' },
        actualContext: browser.__persistentContext,
        ownedContext: true,
        shared: true,
      }
    }
    if (this.config.isolated !== true) {
      const cached = this.endpointSharedContext
      if (cached !== undefined && cached.browser === browser) {
        const acquired = await this.acquireSharedEndpointContext(cached, targetUrl, signal, { checkRoute: checkRoute && !forProbe })
        if (acquired !== undefined) return acquired
      }
      const existing = this.existingEndpointContext(browser)
      if (existing !== undefined) {
        if (!forProbe) await this.assertEndpointNormalCompatible(targetUrl, { checkRoute })
        return {
          context: sharedContextFacade(existing),
          proxySettings: { proxy: undefined, bridge: false, routing: 'existing' },
          actualContext: existing,
          ownedContext: false,
          shared: true,
        }
      }
    }
    const proxySettings = await this.contextProxy(targetUrl, { probe: forProbe })
    if (this.disposed) throw new Error('web-run browser tier is disposed')
    if (this.config.isolated !== true) {
      const raced = this.endpointSharedContext
      if (raced !== undefined && raced.browser === browser) {
        const acquired = await this.acquireSharedEndpointContext(raced, targetUrl, signal, { checkRoute: checkRoute && !forProbe })
        if (acquired !== undefined) return acquired
      }
      return await this.createSharedEndpointContext(browser, proxySettings, signal)
    }
    const pendingContext = browser.newContext(this.contextSettings(proxySettings))
    pendingContext.then((lateContext) => {
      if (signal?.aborted === true || this.disposed) void boundedClose(lateContext?.close?.(), 3000)
    }, () => {})
    const context = await raceWithSignal(pendingContext, this.cancelSignal(signal))
    if (this.disposed) {
      await boundedClose(context?.close?.(), 3000)
      throw new Error('web-run browser tier is disposed')
    }
    return {
      context,
      proxySettings,
      actualContext: context,
      ownedContext: true,
      shared: false,
    }
  }

  /** Record a main-frame/policy failure on the page's blocked sink. */
  recordBlocked(blocked, error, fallbackCode) {
    blocked.reason = error instanceof Error ? error.message : String(error)
    blocked.code = typeof error?.code === 'string' && error.code.startsWith('WEB_')
      ? error.code
      : fallbackCode
  }

  /** Find the managed page that owns a routed request. */
  pageOfRequest(request, state) {
    try {
      const frame = request?.frame?.()
      const page = typeof frame?.page === 'function' ? frame.page() : undefined
      if (page !== undefined && page !== null) return page
      for (const candidate of state.pages.keys()) {
        try {
          if (frame === candidate?.mainFrame?.()) return candidate
        } catch {
          // Ignore a fake or closing page.
        }
      }
      if ((frame === null || frame === undefined) && state.pages.size === 1) {
        return state.pages.keys().next().value
      }
    } catch {
      // An unreadable frame is treated as unmanaged.
    }
    return undefined
  }

  /** Validate one intercepted route request and forward or abort it. */
  async handleRoute(route, { page, blocked, proxySettings, unmanaged = false }) {
    const safeAbort = async () => { try { await route.abort?.('blockedbyclient') } catch {} }
    const safeContinue = async () => { try { await route.continue?.() } catch {} }
    if (unmanaged) {
      await safeAbort()
      return
    }
    let request
    let target
    try {
      request = route.request()
      target = new URL(request.url())
    } catch {
      await safeAbort()
      return
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      if (target.protocol === 'data:' || target.protocol === 'blob:' || target.protocol === 'about:') {
        await safeContinue()
      } else {
        await safeAbort()
      }
      return
    }
    let isMain = false
    try {
      isMain = request.isNavigationRequest?.() === true && request.frame?.() === page.mainFrame()
    } catch {
      isMain = false
    }
    let redirects = 0
    try {
      for (let previous = request.redirectedFrom?.(); previous; previous = previous.redirectedFrom?.()) {
        redirects += 1
        if (redirects > MAX_REDIRECTS) break
      }
    } catch {
      redirects = 0
    }
    if (isMain && redirects > MAX_REDIRECTS) {
      this.recordBlocked(blocked, `exceeded the maximum of ${MAX_REDIRECTS} redirects`, 'WEB_REDIRECT_BLOCKED')
      await safeAbort()
      return
    }
    const blockedTypes = new Set(Array.isArray(this.config.blockResourceTypes)
      ? this.config.blockResourceTypes
      : DEFAULT_BLOCKED_RESOURCE_TYPES)
    try {
      if (typeof request.resourceType === 'function' && blockedTypes.has(request.resourceType())) {
        await safeAbort()
        return
      }
    } catch {
      // Treat an unreadable resource type as a normal request.
    }
    const proxyError = await this.proxyCompatibilityError(target, proxySettings)
    if (proxyError !== undefined) {
      this.recordBlocked(blocked, proxyError, isMain ? 'WEB_BLOCKED_URL' : 'WEB_PROVIDER_ERROR')
      await safeAbort()
      return
    }
    try {
      await this.validateTarget(target.href)
    } catch (error) {
      if (isMain) this.recordBlocked(blocked, error, 'WEB_BLOCKED_URL')
      await safeAbort()
      return
    }
    await safeContinue()
  }

  /** Validate redirect hops that Playwright route handlers do not intercept. */
  async handleRedirectPolicy(request, { page, blocked, proxySettings }) {
    let target
    try {
      const url = request.url()
      let previous
      let redirects = 0
      try {
        previous = request.redirectedFrom?.()
        while (previous) {
          redirects += 1
          if (redirects > MAX_REDIRECTS) break
          previous = previous.redirectedFrom?.()
        }
      } catch {
        redirects = 0
      }
      if (redirects > MAX_REDIRECTS) {
        this.recordBlocked(blocked, `exceeded the maximum of ${MAX_REDIRECTS} redirects`, 'WEB_REDIRECT_BLOCKED')
        void page.close?.().catch?.(() => {})
        return
      }
      if (request.redirectedFrom?.() === undefined || request.redirectedFrom?.() === null) return
      target = new URL(url)
    } catch {
      return
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return
    const proxyError = await this.proxyCompatibilityError(target, proxySettings)
    if (proxyError !== undefined) {
      this.recordBlocked(blocked, proxyError, 'WEB_BLOCKED_URL')
      void page.close?.().catch?.(() => {})
      return
    }
    try {
      await this.validateTarget(target.href)
    } catch (error) {
      this.recordBlocked(blocked, error, 'WEB_BLOCKED_URL')
      void page.close?.().catch?.(() => {})
    }
  }

  /** Validate a WebSocket destination against the destination and proxy policy. */
  async handleWebSocket(ws, { blocked, proxySettings }) {
    let target
    try {
      const raw = typeof ws.url === 'function' ? ws.url() : ''
      const parsed = new URL(raw)
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') throw new Error('unsupported WebSocket scheme')
      target = new URL(parsed.href)
      target.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
    } catch {
      try { ws.close?.({ code: 1008, reason: 'blocked' }) } catch {}
      return
    }
    const proxyError = await this.proxyCompatibilityError(target, proxySettings)
    if (proxyError !== undefined) {
      this.recordBlocked(blocked, proxyError, 'WEB_BLOCKED_URL')
      try { ws.close?.({ code: 1008, reason: 'blocked' }) } catch {}
      return
    }
    try {
      await this.validateTarget(target.href)
    } catch (error) {
      this.recordBlocked(blocked, error, 'WEB_BLOCKED_URL')
      try { ws.close?.({ code: 1008, reason: 'blocked' }) } catch {}
      return
    }
    try { ws.connectToServer?.() } catch {}
  }

  /**
   * Install the per-request destination policy and blocked-resource filter.
   * Plugin-owned contexts get one context-level HTTP route so popup first
   * requests are also intercepted; an external endpoint default context gets
   * page-scoped routes so the user's other pages are never touched.
   * @param {object} actualContext - the real BrowserContext.
   * @param {object} page - main page belonging to the context.
   * @param {{ reason: string|undefined, code: string|undefined }} blocked - sink for policy failures.
   * @param {{ ownedContext: boolean, proxySettings: object }} options - ownership and routing mode.
   * @returns {Promise<void>} resolves after the route is installed.
   */
  async installRoutePolicy(actualContext, page, blocked, { ownedContext, proxySettings }) {
    if (typeof page.on === 'function') {
      page.on('popup', (popup) => {
        if (popup !== page) void popup.close?.().catch?.(() => {})
      })
      page.on('download', (download) => {
        void Promise.resolve(download?.cancel?.()).catch(() => {})
      })
    } else if (typeof actualContext.on === 'function') {
      actualContext.on('page', (newPage) => {
        if (newPage !== page) void newPage.close?.().catch?.(() => {})
      })
    }
    if (ownedContext) {
      let state = this.ownedRouteStates.get(actualContext)
      if (state === undefined) {
        state = { pages: new Map(), routeInstallation: undefined }
        this.ownedRouteStates.set(actualContext, state)
      }
      const sink = { blocked, proxySettings }
      state.pages.set(page, sink)
      if (typeof page.once === 'function') {
        page.once('close', () => {
          if (state.pages.get(page) === sink) state.pages.delete(page)
        })
      }
      if (typeof actualContext.route === 'function' && state.routeInstallation === undefined) {
        const installing = Promise.resolve().then(() => actualContext.route('**/*', async (route) => {
          const ownerPage = this.pageOfRequest(route.request?.(), state)
          const owner = ownerPage === undefined ? undefined : state.pages.get(ownerPage)
          if (owner === undefined) {
            await this.handleRoute(route, { page: undefined, blocked: { reason: undefined, code: undefined }, proxySettings, unmanaged: true })
            return
          }
          await this.handleRoute(route, { page: ownerPage, blocked: owner.blocked, proxySettings: owner.proxySettings })
        }))
        state.routeInstallation = installing
        installing.catch(() => {
          if (state.routeInstallation === installing) state.routeInstallation = undefined
        })
      }
      if (state.routeInstallation !== undefined) await state.routeInstallation
    } else if (typeof page.route === 'function') {
      await page.route('**/*', async (route) => {
        await this.handleRoute(route, { page, blocked, proxySettings })
      })
    }
    // Patchright's route handler is not called for redirect hops; inspect the
    // redirect chain separately so destination, proxy and hop limits still apply.
    if (typeof page.on === 'function') {
      page.on('request', (request) => {
        void this.handleRedirectPolicy(request, { page, blocked, proxySettings })
      })
    }
    // WebSockets bypass ordinary HTTP routing; validate their destination too.
    // Another client connected to an endpoint's existing default context may
    // already own the context-wide WebSocket binding; do not fail the page load
    // for that external-context conflict (owned contexts fail instead).
    if (typeof page.routeWebSocket === 'function') {
      try {
        await page.routeWebSocket('**/*', async (ws) => {
          await this.handleWebSocket(ws, { blocked, proxySettings })
        })
      } catch (error) {
        if (ownedContext || !/Another client is already routing WebSockets/i.test(String(error?.message ?? error))) throw error
        this.ctx.logger?.debug?.(`web-run: another client already routes WebSockets on the endpoint's existing context: ${describe(error)}`)
      }
    }
  }

  /**
   * Render one URL on an ordinary shared page or in a fresh isolated context.
   * @param {string} url - page URL.
   * @param {{ signal: AbortSignal }} options - cancellation.
   * @returns {Promise<{ ok: true, status: number, url: string, headers: object|undefined, html: string, truncated: boolean }
   *   | { ok: false, reason: string }>} the outcome.
   */
  async render(url, options) {
    const { signal } = options
    const opSignal = this.cancelSignal(signal)
    let context
    let closing
    let lease
    let slotHeld = false
    const close = () => {
      closing ??= context?.close().catch(() => {})
      return closing
    }
    try {
      opSignal.throwIfAborted()
      await this.acquireRenderSlot(opSignal)
      slotHeld = true
      opSignal.throwIfAborted()
      const browser = await raceWithSignal(() => this.browser(), opSignal)
      if (this.disposed) throw new Error('web-run browser tier is disposed')
      opSignal.throwIfAborted()
      const acquired = await this.acquireContext(browser, new URL(url), opSignal)
      context = acquired.context
      lease = context
      this.activeLeases.add(lease)
      const proxySettings = acquired.proxySettings
      // A context created after cancellation still belongs to this render and
      // is closed by finally. Never close the shared browser on cancellation.
      opSignal.throwIfAborted()
      opSignal.addEventListener('abort', close, { once: true })
      const pendingPage = acquired.context.newPage()
      if (!acquired.shared) {
        pendingPage.then((latePage) => {
          if (opSignal.aborted || this.disposed) void boundedClose(latePage?.close?.(), 3000)
        }, () => {})
      }
      const page = await raceWithSignal(pendingPage, opSignal)
      opSignal.throwIfAborted()
      if (this.disposed) throw new Error('web-run browser tier is disposed')

      // Apply the same destination policy to every browser request, including
      // redirects and subresources, and skip resource types a text render does
      // not need. The browser follows redirects itself, so re-check each hop.
      const blocked = { reason: undefined, code: undefined }
      await raceWithSignal(() => this.installRoutePolicy(acquired.actualContext, page, blocked, {
        ownedContext: acquired.ownedContext,
        proxySettings,
      }), opSignal)
      if (this.disposed) throw new Error('web-run browser tier is disposed')

      let lastMainResponse
      const onResponse = (candidate) => {
        try {
          if (candidate.request().isNavigationRequest() && candidate.frame() === page.mainFrame()) {
            lastMainResponse = candidate
          }
        } catch {
          // A closed page or malformed response candidate is not fatal here.
        }
      }
      page.on('response', onResponse)
      let response
      let navigationError
      try {
        response = await raceWithSignal(() => page.goto(url, {
          waitUntil: this.config.waitUntil,
          timeout: this.config.browserTimeoutMs,
        }), opSignal)
      } catch (error) {
        if (opSignal.aborted) throw error
        navigationError = error
      } finally {
        page.off?.('response', onResponse)
      }
      opSignal.throwIfAborted()
      if (blocked.reason !== undefined) {
        return { ok: false, reason: blocked.reason, code: blocked.code }
      }
      // A navigation timeout can leave a fully usable rendered document. Keep
      // only that case; other navigation errors (DNS, TLS, refused) still fail.
      const timedOut = navigationError !== undefined
        && (navigationError?.name === 'TimeoutError'
          || /Timeout \d+ms exceeded|timed out/i.test(String(navigationError?.message ?? navigationError)))
      const html = await readPageContentAfterNavigation(page, opSignal, this.config.browserTimeoutMs)
      opSignal.throwIfAborted()
      if (this.disposed) throw new Error('web-run browser tier is disposed')
      const pageUrl = page.url()
      const aboutBlank = pageUrl === '' || pageUrl.startsWith('about:')
      if (navigationError !== undefined) {
        if (!timedOut) throw navigationError
        if (lastMainResponse === undefined || lastMainResponse === null || aboutBlank || !hasRenderableContent(html)) {
          throw navigationError
        }
      }
      if (html.trim() === '') return { ok: false, reason: 'rendered an empty document' }
      let pageResponse
      if (navigationError === undefined) {
        if (response === null || response === undefined || aboutBlank) {
          return { ok: false, reason: 'navigation produced no HTTP response' }
        }
        pageResponse = lastMainResponse ?? response
      } else {
        pageResponse = lastMainResponse
      }
      const headers = await raceWithSignal(() => pageResponse.headers(), opSignal)
      const status = pageResponse.status()
      opSignal.throwIfAborted()
      // A timeout that stopped on an intermediate redirect has no final page.
      if (navigationError !== undefined && status >= 300 && status < 400 && headers.location !== undefined) {
        throw navigationError
      }
      // Never surface a bridge-generated error response as the target page.
      const bridgeError = proxySettings.bridge === true && Object.entries(headers)
        .some(([name, value]) => name.toLowerCase() === BRIDGE_ERROR_HEADER && value === '1')
      if (bridgeError) {
        const detail = visibleText(html).replace(/\s+/g, ' ').trim()
        const upstream = /^bridge upstream failed:\s*(.*)$/i.exec(detail)
        let reason = `proxy bridge failed (HTTP ${status})`
        if (upstream !== null) {
          reason = `target unreachable via the local proxy bridge${upstream[1] ? `: ${upstream[1]}` : ''}`
        } else if (detail !== '') {
          reason = `${reason}: ${detail}`
        }
        if (reason.length > 240) reason = `${reason.slice(0, 237)}...`
        return { ok: false, reason }
      }
      return {
        ok: true,
        status,
        url: pageUrl,
        headers,
        html,
        truncated: false,
        timedOut: navigationError !== undefined,
      }
    } catch (error) {
      return {
        ok: false,
        reason: describe(error),
        ...(typeof error?.code === 'string' && error.code.startsWith('WEB_') ? { code: error.code } : {}),
      }
    } finally {
      opSignal.removeEventListener('abort', close)
      if (lease !== undefined) this.activeLeases.delete(lease)
      await boundedClose(close(), 3000)
      if (slotHeld) this.releaseRenderSlot()
    }
  }

  /**
   * Open a live browser page and keep its context open for later interactions.
   * The destination/proxy policy is installed exactly like `render`, but the
   * context is retained until the returned session is closed.
   * @param {string} url - page URL.
   * @param {{ signal?: AbortSignal }} options - cancellation.
   * @returns {Promise<{ ok: true, status: number, url: string, headers: object|undefined, html: string, truncated: boolean, timedOut: boolean, session: object }
   *   | { ok: false, reason: string, code?: string }>} the opened session or a failure reason.
   */
  async openLive(url, options = {}) {
    const { signal } = options
    const opSignal = this.cancelSignal(signal)
    let context
    let closing
    let lease
    let slotHeld = false
    let keepOpen = false
    let reserved = false
    const releaseReservation = () => {
      if (!reserved) return
      reserved = false
      this.pendingLive = Math.max(0, this.pendingLive - 1)
    }
    const close = () => {
      if (closing === undefined) {
        const raw = context?.close?.()
        closing = boundedClose(raw, 3000)
      }
      return closing
    }
    const tier = this
    try {
      if (this.disposed) throw new Error('web-run browser tier is disposed')
      const maxLive = this.config.maxLiveSessions ?? 4
      if (this.liveSessions.size + this.pendingLive >= maxLive) {
        return {
          ok: false,
          reason: `maximum of ${maxLive} live browser pages is open; close one with action "close" before opening another`,
        }
      }
      // Reserve synchronously before the first await so concurrent opens cannot
      // all pass the cap check while their contexts are still being created.
      this.pendingLive += 1
      reserved = true
      opSignal.throwIfAborted()
      await this.acquireRenderSlot(opSignal)
      slotHeld = true
      const browser = await raceWithSignal(() => this.browser(), opSignal)
      if (this.disposed) throw new Error('web-run browser tier is disposed')
      opSignal.throwIfAborted()
      const acquired = await this.acquireContext(browser, new URL(url), opSignal)
      context = acquired.context
      lease = context
      this.activeLeases.add(lease)
      const proxySettings = acquired.proxySettings
      opSignal.throwIfAborted()
      opSignal.addEventListener('abort', close, { once: true })
      const pendingPage = context.newPage()
      if (!acquired.shared) {
        pendingPage.then((latePage) => {
          if (opSignal.aborted || this.disposed) void boundedClose(latePage?.close?.(), 3000)
        }, () => {})
      }
      const page = await raceWithSignal(pendingPage, opSignal)
      opSignal.throwIfAborted()
      if (this.disposed) throw new Error('web-run browser tier is disposed')

      const blocked = { reason: undefined, code: undefined }
      await raceWithSignal(() => this.installRoutePolicy(acquired.actualContext, page, blocked, {
        ownedContext: acquired.ownedContext,
        proxySettings,
      }), opSignal)
      if (this.disposed) throw new Error('web-run browser tier is disposed')

      // Track main-frame navigation responses for timeout retention and for
      // post-action challenge/bridge diagnostics.
      const nav = { seq: 0, response: null, status: null, headers: null, pending: Promise.resolve() }
      // Track document/fetch/xhr/script activity and main-frame navigations so
      // web_run can wait briefly for an async route transition after an action
      // without adding a fixed delay to every click.
      const activity = { seq: 0, lastActivity: Date.now(), pending: new Map() }
      const activityKey = (request) => {
        try {
          const type = typeof request?.resourceType === 'function' ? request.resourceType() : ''
          if (type !== 'document' && type !== 'fetch' && type !== 'xhr' && type !== 'script') return undefined
          return `${type} ${typeof request.url === 'function' ? request.url() : ''}`
        } catch {
          return undefined
        }
      }
      const onActivityRequest = (request) => {
        const key = activityKey(request)
        if (key === undefined) return
        activity.seq += 1
        activity.lastActivity = Date.now()
        activity.pending.set(key, (activity.pending.get(key) ?? 0) + 1)
      }
      const onActivityFinished = (request) => {
        const key = activityKey(request)
        if (key === undefined) return
        const count = activity.pending.get(key) ?? 0
        if (count <= 1) activity.pending.delete(key)
        else activity.pending.set(key, count - 1)
        activity.seq += 1
        activity.lastActivity = Date.now()
      }
      const onActivityNavigated = (frame) => {
        try {
          if (typeof page.mainFrame === 'function' && frame !== page.mainFrame()) return
        } catch {
          // Treat an unreadable frame as a main-frame navigation.
        }
        activity.seq += 1
        activity.lastActivity = Date.now()
      }
      page.on?.('request', onActivityRequest)
      page.on?.('requestfinished', onActivityFinished)
      page.on?.('requestfailed', onActivityFinished)
      page.on?.('framenavigated', onActivityNavigated)
      const onResponse = (candidate) => {
        try {
          if (candidate.request().isNavigationRequest() && candidate.frame() === page.mainFrame()) {
            nav.seq += 1
            nav.response = candidate
            nav.headers = null
            nav.status = typeof candidate.status === 'function' ? candidate.status() : null
            nav.pending = Promise.resolve(candidate.headers?.()).then((captured) => {
              if (nav.response === candidate) {
                nav.headers = captured
                nav.status = candidate.status()
              }
            }).catch(() => {})
          }
        } catch {
          // A closed page or malformed response candidate is not fatal here.
        }
      }
      page.on?.('response', onResponse)
      let response
      let navigationError
      try {
        response = await raceWithSignal(() => page.goto(url, {
          waitUntil: this.config.waitUntil,
          timeout: this.config.browserTimeoutMs,
        }), opSignal)
      } catch (error) {
        if (opSignal.aborted) throw error
        navigationError = error
      }
      opSignal.throwIfAborted()
      if (blocked.reason !== undefined) {
        return { ok: false, reason: blocked.reason, code: blocked.code }
      }
      const timedOut = navigationError !== undefined
        && (navigationError?.name === 'TimeoutError'
          || /Timeout \d+ms exceeded|timed out/i.test(String(navigationError?.message ?? navigationError)))
      const html = await readPageContentAfterNavigation(page, opSignal, this.config.browserTimeoutMs)
      opSignal.throwIfAborted()
      if (this.disposed) throw new Error('web-run browser tier is disposed')
      const pageUrl = page.url()
      const aboutBlank = pageUrl === '' || pageUrl.startsWith('about:')
      const lastMainResponse = nav.response
      if (navigationError !== undefined) {
        if (!timedOut) throw navigationError
        if (lastMainResponse === undefined || lastMainResponse === null || aboutBlank || !hasRenderableContent(html)) {
          throw navigationError
        }
      }
      if (html.trim() === '') return { ok: false, reason: 'rendered an empty document' }
      let pageResponse
      if (navigationError === undefined) {
        if (response === null || response === undefined || aboutBlank) {
          return { ok: false, reason: 'navigation produced no HTTP response' }
        }
        // A post-load client-side navigation has its own main-frame response;
        // keep the newest observed response instead of the original goto one.
        pageResponse = lastMainResponse ?? response
      } else {
        pageResponse = lastMainResponse
      }
      const headers = await raceWithSignal(() => boundedHeaders(pageResponse), opSignal)
      const status = pageResponse.status()
      opSignal.throwIfAborted()
      if (navigationError !== undefined && status >= 300 && status < 400 && headers.location !== undefined) {
        throw navigationError
      }
      nav.seq = Math.max(1, nav.seq)
      nav.response = pageResponse
      nav.headers = headers
      nav.status = status
      nav.pending = Promise.resolve()
      const bridgeError = proxySettings.bridge === true && Object.entries(headers)
        .some(([name, value]) => name.toLowerCase() === BRIDGE_ERROR_HEADER && value === '1')
      if (bridgeError) {
        const detail = visibleText(html).replace(/\s+/g, ' ').trim()
        const upstream = /^bridge upstream failed:\s*(.*)$/i.exec(detail)
        let reason = `proxy bridge failed (HTTP ${status})`
        if (upstream !== null) {
          reason = `target unreachable via the local proxy bridge${upstream[1] ? `: ${upstream[1]}` : ''}`
        } else if (detail !== '') {
          reason = `${reason}: ${detail}`
        }
        if (reason.length > 240) reason = `${reason.slice(0, 237)}...`
        return { ok: false, reason }
      }
      if (this.disposed) throw new Error('web-run browser tier is disposed')
      let closed = false
      const finalize = async () => {
        if (closed) return
        closed = true
        context.off?.('close', onContextClose)
        if (lease !== undefined) tier.activeLeases.delete(lease)
        tier.liveSessions.delete(session)
        tier.scheduleIdleClose()
        await boundedClose(context.close?.(), 3000)
      }
      const session = {
        page,
        context,
        browser,
        blocked,
        proxySettings,
        nav,
        activity,
        broken: false,
        isClosed: () => closed,
        async lastNavigation() {
          await boundedClose(nav.pending, 2000)
          return { seq: nav.seq, status: nav.status, headers: nav.headers, url: page.url() }
        },
        close: finalize,
      }
      page.once?.('close', () => { void finalize() })
      const onContextClose = () => {
        if (closed) return
        closed = true
        context.off?.('close', onContextClose)
        if (lease !== undefined) tier.activeLeases.delete(lease)
        tier.liveSessions.delete(session)
        tier.scheduleIdleClose()
      }
      context.on?.('close', onContextClose)
      this.liveSessions.add(session)
      releaseReservation()
      this.clearIdleTimer()
      keepOpen = true
      return {
        ok: true,
        status,
        url: pageUrl,
        headers,
        html,
        truncated: false,
        timedOut: navigationError !== undefined,
        session,
      }
    } catch (error) {
      return {
        ok: false,
        reason: describe(error),
        ...(typeof error?.code === 'string' && error.code.startsWith('WEB_') ? { code: error.code } : {}),
      }
    } finally {
      releaseReservation()
      opSignal.removeEventListener('abort', close)
      if (!keepOpen) {
        if (lease !== undefined) this.activeLeases.delete(lease)
        await boundedClose(close(), 3000)
      }
      if (slotHeld) this.releaseRenderSlot()
    }
  }

  /**
   * Verify that the configured browser can connect/launch and render a trivial
   * document. Used by the settings page's browser Test button; it does not
   * navigate to an external site or exercise the proxy route.
   * @returns {Promise<{ ok: true, mode: string }>} the connection mode on success.
   */
  async probe(signal) {
    const opSignal = this.cancelSignal(signal)
    const browserBefore = this.browserPromise
    const sharedBefore = this.endpointSharedContext
    let context
    let lease
    const close = () => { void boundedClose(context?.close?.(), 3000) }
    try {
      opSignal.throwIfAborted()
      const browser = await raceWithSignal(() => this.browser({ probe: true, signal: opSignal }), opSignal)
      opSignal.throwIfAborted()
      const acquired = await this.acquireContext(browser, new URL('http://example.invalid/'), opSignal, {
        checkRoute: false,
        forProbe: true,
      })
      context = acquired.context
      lease = context
      this.activeLeases.add(lease)
      opSignal.addEventListener('abort', close, { once: true })
      opSignal.throwIfAborted()
      const pendingPage = context.newPage()
      if (!acquired.shared) {
        pendingPage.then((latePage) => {
          if (opSignal.aborted || this.disposed) void boundedClose(latePage?.close?.(), 3000)
        }, () => {})
      }
      const page = await raceWithSignal(pendingPage, opSignal)
      opSignal.throwIfAborted()
      await raceWithSignal(() => page.setContent?.('<html><body><p>browser probe</p></body></html>'), opSignal)
      if (typeof page.setContent !== 'function') {
        await raceWithSignal(() => page.goto?.('data:text/html,<p>browser%20probe</p>', { timeout: this.config.browserTimeoutMs }), opSignal)
      }
      opSignal.throwIfAborted()
      if (this.disposed) throw new Error('web-run browser tier is disposed')
      return { ok: true, mode: this.mode ?? 'unknown' }
    } catch (error) {
      throw new Error(describe(error))
    } finally {
      opSignal.removeEventListener('abort', close)
      if (lease !== undefined) this.activeLeases.delete(lease)
      await boundedClose(context?.close?.(), 3000)
      // Do not leave probe-created shared resources cached for later formal
      // requests on the same tier.
      const shared = this.endpointSharedContext
      if (shared !== undefined && shared !== sharedBefore) {
        this.endpointSharedContext = undefined
        await this.waitCloseSharedEntry(shared)
      }
      if (browserBefore === undefined && this.browserPromise !== undefined
        && this.activeRenders === 0 && this.liveSessions.size === 0) {
        await this.closeIdleBrowser()
      }
    }
  }

  /** Disconnect from the shared browser, close the launched one, and stop the bridge. */
  async dispose() {
    this.disposed = true
    this.disposeController.abort(new Error('web-run browser tier is disposed'))
    this.clearIdleTimer()
    for (const session of [...this.liveSessions]) {
      try {
        await boundedClose(session.close?.(), 3000)
      } catch {
        // A page/context that already closed has nothing to clean up.
      }
    }
    this.liveSessions.clear()
    for (const lease of [...this.activeLeases]) {
      try {
        await boundedClose(lease?.close?.(), 3000)
      } catch {
        // A lease that already closed has nothing to clean up.
      }
    }
    this.activeLeases.clear()
    this.pendingLive = 0
    const waiters = this.renderWaiters.splice(0)
    for (const waiter of waiters) {
      waiter.signal?.removeEventListener('abort', waiter.onAbort)
      waiter.reject(new Error('web-run browser tier is disposed'))
    }
    const shared = this.endpointSharedContext
    this.endpointSharedContext = undefined
    const bridgePending = this.bridgePromise
    this.bridgePromise = undefined
    const pending = this.browserPromise
    this.browserPromise = undefined
    const closing = this.closingBrowserPromise
    await this.waitCloseSharedEntry(shared)
    await closeBridgeResolution(bridgePending)
    await closeBrowserResolution(pending)
    if (closing !== undefined) await closing.catch(() => {})
    await this.removeTempUserDataDir()
  }
}

/**
 * Turn a Playwright error into one short line. Playwright prefixes messages with
 * call logs; the caller only needs the reason.
 * @param {unknown} error - the thrown value.
 * @returns {string} a short reason.
 */
function describe(error) {
  const raw = (error instanceof Error ? error.message : String(error)).split('\n')[0].trim()
  const message = sanitizeDiagnostic(raw)
  return message.length > 240 ? `${message.slice(0, 237)}...` : message
}

/** Load the patchright driver through CommonJS so DSH's HMR loader sees one module graph. */
const requireDriver = createRequire(import.meta.url)

/**
 * Load the patchright driver module.
 * @returns {Promise<object>} the module exposing `chromium`.
 */
async function loadDriver() {
  return requireDriver('patchright')
}
