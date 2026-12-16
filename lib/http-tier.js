/**
 * Tier 1: anonymous HTTP through impit when a proxy is chosen, and through the
 * process-wide DSH fetch dispatcher for direct requests. Direct requests must
 * not let impit read ambient proxy environment variables: impit applies
 * reqwest's own environment proxy handling, which bypasses neither the whole
 * `127.0.0.0/8` range nor an explicit DSH policy decision. Redirects are
 * followed manually so every hop is revalidated and re-routed under the DSH
 * proxy policy, and the body is bounded by bytes and characters.
 * @module dsh-web-run/lib/http-tier
 */

import { WebError } from '@deepseek-ai/dsh-web'
import { MAX_REDIRECTS, decoderForCharset, requireContentType, truncateChars, validateFetchDestination } from './policy.js'

/** Whether ambient proxy variables are set and could influence impit. */
function hasProxyEnvironment() {
  return ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']
    .some(name => {
      const value = process.env[name]
      return typeof value === 'string' && value.trim() !== ''
    })
}

/** Whether a response status is a redirect carrying a Location. */
function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

/** Cancel a response body, ignoring cleanup failures. */
async function cancelBody(response) {
  await response.body?.cancel?.().catch(() => {})
}

export class HttpTier {
  /**
   * @param {object} config - resolved plugin config.
   */
  constructor(config) {
    this.config = config
    /** @type {Map<string, Promise<object>>} one impit client per explicit proxy route. */
    this.clients = new Map()
  }

  /**
   * Get (or build) an impit client. An explicit proxy overrides impit's
   * environment proxy handling. The no-proxy client is only used when no
   * ambient proxy variables exist; a direct decision while ambient proxies are
   * present goes through the process fetch dispatcher instead.
   * @param {string|undefined} proxy - proxy URL, or undefined for a no-env direct client.
   * @returns {Promise<object>} the client.
   */
  async client(proxy) {
    const key = proxy ?? ''
    const existing = this.clients.get(key)
    if (existing !== undefined) return await existing
    const created = (async () => {
      const { Impit } = await import('impit')
      return new Impit({
        browser: 'chrome',
        vanillaFallback: true,
        followRedirects: false,
        http3: false,
        timeout: null,
        ...(proxy === undefined ? {} : { proxyUrl: proxy }),
      })
    })()
    this.clients.set(key, created)
    created.catch(() => this.clients.delete(key))
    return await created
  }

  /**
   * Send one GET without following redirects.
   * @param {URL} url - validated destination.
   * @param {string|undefined} proxy - explicit proxy, or undefined for direct.
   * @param {{ headers: Record<string, string>, signal: AbortSignal, deadlineAt: number }} options - request options.
   * @returns {Promise<object>} a Response-like object.
   */
  async send(url, proxy, options) {
    if (proxy === undefined && hasProxyEnvironment()) {
      // In a DSH process the global fetch dispatcher is the installed proxy
      // policy, so a URL that proxyRouteFor() marked direct connects directly.
      return await globalThis.fetch(url.href, {
        method: 'GET',
        redirect: 'manual',
        headers: options.headers,
        signal: options.signal,
      })
    }
    const client = await this.client(proxy)
    const remaining = Math.max(1, Math.ceil(options.deadlineAt - Date.now()))
    // The unified request deadline owns WEB_FETCH_TIMEOUT classification; an
    // earlier transport-level timeout is a transport failure and may escalate.
    return await client.fetch(url.href, {
      method: 'GET',
      redirect: 'manual',
      signal: options.signal,
      // impit's wrapper races its own signal against the native call but only
      // aborts the native request after response headers arrive. The native
      // timeout (kept slightly past the composed deadline so the JS deadline
      // wins first) bounds the request phase so an aborted call cannot leak a
      // connection indefinitely.
      timeout: remaining + 25,
      headers: options.headers,
    })
  }

  /**
   * Fetch one URL and decode it, following redirects manually so every hop is
   * revalidated and routed through the proxy policy for its own URL.
   * @param {URL} url - validated destination.
   * @param {{ proxyFor: (url: URL) => string|undefined, signal: AbortSignal, deadlineAt: number }} options - per-hop route resolver, cancellation, and deadline.
   * @returns {Promise<object>} the decoded result.
   */
  async fetch(url, options) {
    /** @type {Record<string, string>} */
    const headers = {}
    if (this.config.userAgent !== '') headers['user-agent'] = this.config.userAgent

    let currentUrl = url
    let response
    let redirectsFollowed = 0

    for (;;) {
      const proxy = options.proxyFor(currentUrl)
      // Validate every hop against the route chosen for that exact URL. A
      // direct route fails closed when DNS cannot answer; a proxied route may
      // rely on the trusted upstream resolver.
      if (typeof options.validateTarget === 'function') {
        currentUrl = await options.validateTarget(currentUrl.href, options.signal)
      } else {
        currentUrl = await validateFetchDestination(currentUrl.href, {
          allowPrivateAddresses: this.config.allowPrivateAddresses === true,
          allowDnsFailure: proxy !== undefined,
          signal: options.signal,
        })
      }
      response = await this.send(currentUrl, proxy, { headers, signal: options.signal, deadlineAt: options.deadlineAt })

      if (!isRedirectStatus(response.status)) break
      if (redirectsFollowed >= MAX_REDIRECTS) {
        await cancelBody(response)
        throw new WebError(`exceeded the maximum of ${MAX_REDIRECTS} redirects`, 'WEB_REDIRECT_BLOCKED')
      }
      const location = response.headers.get('location')
      if (location === null) {
        await cancelBody(response)
        throw new WebError(`redirect response (HTTP ${response.status}) without a Location header`, 'WEB_PROVIDER_ERROR')
      }
      let target
      try {
        let resolved
        try {
          resolved = new URL(location, currentUrl)
        } catch (error) {
          throw new WebError(`invalid redirect Location "${location}"`, 'WEB_PROVIDER_ERROR', { cause: error })
        }
        target = typeof options.validateTarget === 'function'
          ? await options.validateTarget(resolved.href, options.signal)
          : await validateFetchDestination(resolved.href, {
            allowPrivateAddresses: this.config.allowPrivateAddresses === true,
            signal: options.signal,
          })
      } catch (error) {
        await cancelBody(response)
        throw error
      }
      await cancelBody(response)
      currentUrl = target
      redirectsFollowed += 1
    }

    const contentType = response.headers.get('content-type')
    let kind
    let decode
    try {
      kind = requireContentType(contentType)
      // Validate the charset declaration before reading any body bytes.
      decode = decoderForCharset(contentType)
    } catch (error) {
      await cancelBody(response)
      throw error
    }
    const { bytes, truncated: truncatedByBytes } = await this.readCapped(response)
    const decoded = decode(bytes, { truncatedByBytes })
    // HTML is kept full here so shell/challenge classification sees every app
    // script and marker; the document layer strips non-content blocks before
    // applying maxBodyChars, so a large head does not crowd out the body.
    const textCut = kind === 'html' ? undefined : truncateChars(decoded, this.config.maxBodyChars)
    return {
      url: response.url || currentUrl.href,
      statusCode: response.status,
      kind,
      html: kind === 'html' ? decoded : '',
      body: kind === 'html' ? decoded : textCut.text,
      truncated: truncatedByBytes || (textCut?.truncated === true),
      headers: response.headers,
    }
  }

  /**
   * Read at most `maxResponseBytes` from the response stream. A declared
   * oversized body is rejected before reading; an undeclared one is cut.
   * @param {object} response - the response.
   * @returns {Promise<{ bytes: Uint8Array, truncated: boolean }>} collected bytes.
   */
  async readCapped(response) {
    const cap = this.config.maxResponseBytes
    const declared = response.headers.get('content-length')
    if (declared !== null) {
      const length = Number(declared)
      if (Number.isFinite(length) && length > cap) {
        await cancelBody(response)
        throw new WebError(`response exceeds the maximum of ${cap} bytes`, 'WEB_FETCH_TOO_LARGE')
      }
    }
    if (response.body === null || response.body === undefined) return { bytes: new Uint8Array(0), truncated: false }

    const reader = response.body.getReader()
    /** @type {Uint8Array[]} */
    const chunks = []
    let total = 0
    let truncated = false
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const remaining = cap - total
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining))
          total += remaining
          truncated = true
          break
        }
        chunks.push(value)
        total += value.byteLength
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return { bytes, truncated }
  }
}
