/**
 * URL, media-type and text policy shared by both tiers. Kept separate from the
 * transport so the rules are unit-testable without a network or a browser.
 * @module dsh-web-run/lib/policy
 */

import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { WebError } from '@deepseek-ai/dsh-web'

/** Fixed URL ceiling, matching the official web_fetch limits. */
export const MAX_URL_LENGTH = 2048

/** Maximum redirect hops followed by the HTTP tier; the browser tier enforces the same cap. */
export const MAX_REDIRECTS = 5

/** Hostnames that are local by definition and need no DNS answer to reject. */
const LOCAL_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data',
])

/** Strip IPv6 brackets and a trailing root dot, and lower-case a hostname. */
function normalizeHost(host) {
  return String(host ?? '')
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .toLowerCase()
}

/** Whether an IPv4 address belongs to a loopback, private, link-local or shared (CGNAT) range. */
function isBlockedIPv4(a, b, c) {
  return a === 0
    || a === 10
    || (a === 100 && b >= 64 && b <= 127)
    || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
}

/** Parse an IPv4 address into four octets, or undefined when malformed. */
function parseIPv4(address) {
  if (isIP(address) !== 4) return undefined
  const parts = address.split('.').map(Number)
  return parts.length === 4 && parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255)
    ? parts
    : undefined
}

/** Parse an IPv6 address into sixteen bytes, handling `::` and embedded IPv4. */
function parseIPv6(address) {
  if (isIP(address) !== 6) return undefined
  if (address.includes('%')) return undefined
  let text = address.toLowerCase()
  // Turn an embedded dotted-quad tail into two hexadecimal groups.
  const lastColon = text.lastIndexOf(':')
  const tail = text.slice(lastColon + 1)
  if (tail.includes('.')) {
    const octets = parseIPv4(tail)
    if (octets === undefined) return undefined
    text = `${text.slice(0, lastColon + 1)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`
  }
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const parseHalf = (half) => half === '' ? [] : half.split(':')
  const left = parseHalf(halves[0])
  const right = halves.length === 2 ? parseHalf(halves[1]) : []
  const missing = 8 - left.length - right.length
  if (halves.length === 1 && missing !== 0) return undefined
  if (halves.length === 2 && missing < 1) return undefined
  const groups = [
    ...left,
    ...Array.from({ length: missing }, () => '0'),
    ...right,
  ]
  if (groups.length !== 8) return undefined
  const bytes = []
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return undefined
    const value = Number.parseInt(group, 16)
    bytes.push(value >> 8, value & 0xff)
  }
  return bytes
}

/** Whether an IPv4 address encoded in four IPv6 bytes is blocked. */
function isBlockedEmbeddedIPv4(bytes, offset) {
  return isBlockedIPv4(bytes[offset], bytes[offset + 1], bytes[offset + 2])
}

/**
 * Whether an IP literal is a loopback, private, link-local or shared (CGNAT)
 * address that a model-supplied fetch must not reach. Other reserved ranges
 * (documentation, benchmarking/fake-IP, multicast) are not blocked.
 * @param {string} address - an IPv4 or IPv6 literal (no brackets or zone id).
 * @returns {boolean} true when the address is a local or private destination.
 */
export function isBlockedAddress(address) {
  const ip = normalizeHost(address)
  const family = isIP(ip)
  if (family === 4) {
    const octets = parseIPv4(ip)
    return octets === undefined || isBlockedIPv4(octets[0], octets[1], octets[2])
  }
  if (family === 6) {
    const bytes = parseIPv6(ip)
    if (bytes === undefined) return true
    if (bytes.every(byte => byte === 0)) return true // ::
    if (bytes.slice(0, 15).every(byte => byte === 0) && bytes[15] === 1) return true // ::1
    if ((bytes[0] & 0xfe) === 0xfc) return true // fc00::/7 unique local
    if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true // fe80::/10 link-local
    // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::/96).
    const mapped = bytes.slice(0, 10).every(byte => byte === 0) && bytes[10] === 0xff && bytes[11] === 0xff
    const compatible = bytes.slice(0, 12).every(byte => byte === 0)
    const nat64 = bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b
      && bytes.slice(4, 12).every(byte => byte === 0)
    if (mapped || compatible || nat64) return isBlockedEmbeddedIPv4(bytes, 12)
    // 6to4 (2002::/16) embeds the IPv4 address in bytes 2..5.
    if (bytes[0] === 0x20 && bytes[1] === 0x02) return isBlockedEmbeddedIPv4(bytes, 2)
    return false
  }
  return false
}

/**
 * Whether a hostname is a local name or a blocked IP literal. Hostnames that
 * are not literals return false here; {@link validateFetchDestination} checks
 * their DNS answers too.
 * @param {string} hostname - URL hostname, with or without IPv6 brackets.
 * @returns {boolean} true when the host is blocked without resolving it.
 */
export function isBlockedHostname(hostname) {
  const host = normalizeHost(hostname)
  if (host === '' || host.includes('%')) return true
  if (LOCAL_HOSTNAMES.has(host) || host.endsWith('.localhost') || host.endsWith('.local')) return true
  if (isIP(host) !== 0) return isBlockedAddress(host)
  return false
}

/**
 * Validate one model-supplied URL before any transport is chosen. By default
 * loopback, private, link-local and shared (CGNAT) destinations are rejected.
 * @param {string} input - the raw URL.
 * @param {{ allowPrivateAddresses?: boolean }} [options] - explicit opt-in for local/intranet targets.
 * @returns {URL} the parsed URL.
 */
export function validateFetchUrl(input, options = {}) {
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new WebError('url must be a non-empty string', 'WEB_INVALID_URL')
  }
  if (input.length > MAX_URL_LENGTH) {
    throw new WebError(`URL exceeds the maximum of ${MAX_URL_LENGTH} characters`, 'WEB_INVALID_URL')
  }
  let url
  try {
    url = new URL(input)
  } catch (error) {
    throw new WebError(`invalid URL "${input}"`, 'WEB_INVALID_URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebError(`unsupported URL scheme "${url.protocol}"`, 'WEB_INVALID_URL')
  }
  if (url.username !== '' || url.password !== '') {
    throw new WebError('URLs with embedded credentials are not fetched', 'WEB_BLOCKED_URL')
  }
  if (options.allowPrivateAddresses !== true && isBlockedHostname(url.hostname)) {
    throw new WebError(`destination "${url.hostname}" is a loopback, private, link-local or shared address`, 'WEB_BLOCKED_URL')
  }
  return url
}

/**
 * Resolve one fetch target and reject any loopback, private, link-local or
 * shared (CGNAT) address. DNS lookup failures are left to the transport (a
 * proxied request may resolve names remotely); any resolved local/private
 * answer blocks the target.
 * @param {string|URL} input - the URL to validate.
 * @param {{ allowPrivateAddresses?: boolean, lookup?: Function, signal?: AbortSignal, allowDnsFailure?: boolean }} [options] - policy options, injectable resolver and cancellation.
 * @returns {Promise<URL>} the parsed URL.
 */
export async function validateFetchDestination(input, options = {}) {
  const url = validateFetchUrl(typeof input === 'string' ? input : input.href, options)
  if (options.allowPrivateAddresses === true) return url
  const host = normalizeHost(url.hostname)
  if (isIP(host) !== 0) return url
  const resolver = options.lookup ?? dnsLookup
  const signal = options.signal
  if (signal?.aborted) throw signal.reason ?? new Error('aborted')
  let records
  try {
    const pending = Promise.resolve().then(() => resolver(host, { all: true, verbatim: true }))
    if (signal === undefined) {
      records = await pending
    } else {
      records = await new Promise((resolve, reject) => {
        let settled = false
        const onAbort = () => {
          if (settled) return
          settled = true
          reject(signal.reason ?? new Error('aborted'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
        pending.then(
          (value) => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', onAbort)
            resolve(value)
          },
          (error) => {
            if (settled) return
            settled = true
            signal.removeEventListener('abort', onAbort)
            reject(error)
          },
        )
        if (signal.aborted) onAbort()
      })
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    if (options.allowDnsFailure === true) return url
    throw new WebError(`destination "${url.hostname}" could not be resolved: ${error instanceof Error ? error.message : String(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
  }
  const list = Array.isArray(records) ? records : []
  if (list.length === 0) {
    if (options.allowDnsFailure === true) return url
    throw new WebError(`destination "${url.hostname}" could not be resolved`, 'WEB_PROVIDER_ERROR')
  }
  for (const record of list) {
    const address = typeof record === 'string' ? record : record?.address
    if (typeof address === 'string' && isBlockedAddress(address)) {
      throw new WebError(`destination "${url.hostname}" resolves to a loopback, private, link-local or shared address`, 'WEB_BLOCKED_URL')
    }
  }
  return url
}

/** Sensitive query-parameter names whose values are hidden in displayed URLs. */
const SENSITIVE_QUERY_NAME = /(?:^|[-_.])(?:pass(?:word|wd)?|pwd|token|secret|auth|key|apikey|session|signature|credential)(?:$|[-_.])/i

/**
 * Redact sensitive query-parameter values from a URL shown in output, keeping
 * the original absolute or relative URL text and its fragment intact.
 * @param {unknown} raw - the URL or URL fragment to display.
 * @returns {string} the bounded display text with sensitive values hidden.
 */
export function redactDisplayUrl(raw) {
  const text = String(raw ?? '')
  const queryStart = text.indexOf('?')
  if (queryStart === -1) return text
  const hashStart = text.indexOf('#', queryStart)
  const queryEnd = hashStart === -1 ? text.length : hashStart
  const query = text.slice(queryStart + 1, queryEnd)
  const redacted = query.replace(/(^|&)([^=&]+)=([^&]*)/g, (match, separator, name) => {
    let decoded = name
    try { decoded = decodeURIComponent(name) } catch {}
    return SENSITIVE_QUERY_NAME.test(decoded) ? `${separator}${name}=[redacted]` : match
  })
  if (redacted === query) return text
  return text.slice(0, queryStart + 1) + redacted + text.slice(queryEnd)
}

/**
 * Classify a response media type into the seam's body kinds.
 * @param {string|null|undefined} contentType - the raw `Content-Type` header.
 * @returns {'html'|'text'|undefined} the body kind, or `undefined` when unsupported.
 */
export function classifyContentType(contentType) {
  if (contentType === null || contentType === undefined || contentType.trim() === '') return undefined
  const mediaType = contentType.split(';', 1)[0].trim().toLowerCase()
  if (mediaType === 'text/html' || mediaType === 'application/xhtml+xml') return 'html'
  if (mediaType.startsWith('text/')) return 'text'
  if (mediaType === 'application/json' || mediaType.endsWith('+json')) return 'text'
  if (mediaType === 'application/xml' || mediaType.endsWith('+xml')) return 'text'
  return undefined
}

/**
 * Extract the declared charset from a `Content-Type` header.
 * @param {string|null|undefined} contentType - the raw header.
 * @returns {string|undefined} the lower-cased charset parameter.
 */
export function parseCharset(contentType) {
  const match = /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType ?? '')
  return match?.[1]?.trim().toLowerCase()
}

/** Whether a label names UTF-8, including its standard aliases. */
function isUtf8Label(label) {
  try {
    return new TextDecoder(label).encoding === 'utf-8'
  } catch {
    return false
  }
}

/**
 * Validate the declared charset and return a decoder bound to its mode.
 * Unknown declarations are rejected before any body bytes are read. A
 * malformed comma- or whitespace-joined declaration containing a UTF-8 label
 * uses strict UTF-8 recovery.
 * @param {string|null|undefined} contentType - the raw `Content-Type` header.
 * @returns {(bytes: Uint8Array, options?: { truncatedByBytes?: boolean }) => string} the decoder.
 */
export function decoderForCharset(contentType) {
  const declared = parseCharset(contentType) ?? 'utf-8'
  try {
    const decoder = new TextDecoder(declared)
    return (bytes) => decoder.decode(bytes)
  } catch (error) {
    const labels = declared.split(/[\s,]+/).filter(Boolean)
    if (labels.some(isUtf8Label)) {
      const strict = new TextDecoder('utf-8', { fatal: true })
      return (bytes, options = {}) => {
        try {
          return strict.decode(bytes, { stream: options.truncatedByBytes === true })
        } catch (strictError) {
          throw new WebError(
            'response body is not valid UTF-8 for the malformed charset declaration',
            'WEB_UNSUPPORTED_CONTENT_TYPE',
            { cause: strictError },
          )
        }
      }
    }
    throw new WebError(`unsupported charset "${declared}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE', { cause: error })
  }
}

/**
 * Decode bytes with the declared charset, defaulting to UTF-8 when absent.
 * @param {Uint8Array} bytes - the collected body bytes.
 * @param {string|null|undefined} contentType - the raw `Content-Type` header.
 * @param {{ truncatedByBytes?: boolean }} [options] - whether the byte cap cut the body.
 * @returns {string} the decoded text.
 */
export function decodeBody(bytes, contentType, options = {}) {
  return decoderForCharset(contentType)(bytes, options)
}

/**
 * Cut text to a character cap.
 * @param {string} text - the source text.
 * @param {number} maxChars - the cap.
 * @returns {{ text: string, truncated: boolean }} the bounded text and whether it was cut.
 */
export function truncateChars(text, maxChars) {
  if (text.length <= maxChars) return { text, truncated: false }
  return { text: text.slice(0, maxChars), truncated: true }
}

/**
 * Cut HTML at a safe boundary so the result does not end inside a tag, an
 * entity, or an unclosed script/style block. The cut is the last boundary at or
 * below `maxChars`; script/style blocks cut before their end are closed.
 * @param {string} html - the source HTML.
 * @param {number} maxChars - the cap.
 * @returns {{ text: string, truncated: boolean }} bounded HTML.
 */
export function truncateHtml(html, maxChars) {
  if (html.length <= maxChars) return { text: html, truncated: false }
  let end = Math.max(0, maxChars)
  const last = end - 1
  const lt = last < 0 ? -1 : html.lastIndexOf('<', last)
  const gt = last < 0 ? -1 : html.lastIndexOf('>', last)
  if (lt > gt) end = lt
  const amp = end - 1 < 0 ? -1 : html.lastIndexOf('&', end - 1)
  if (amp !== -1 && !html.slice(amp, end).includes(';') && end - amp <= 12) end = amp
  let text = html.slice(0, end)
  for (const tag of ['script', 'style', 'textarea', 'title']) {
    const opens = (text.match(new RegExp(`<${tag}\\b`, 'gi')) ?? []).length
    const closes = (text.match(new RegExp(`</${tag}\\s*>`, 'gi')) ?? []).length
    if (opens > closes) text += `</${tag}>`
  }
  return { text, truncated: true }
}

/**
 * Reject a body the seam cannot represent as text.
 * @param {string|null|undefined} contentType - the raw header.
 * @returns {'html'|'text'} the supported kind.
 */
export function requireContentType(contentType) {
  const kind = classifyContentType(contentType)
  if (kind === undefined) {
    throw new WebError(`unsupported content type "${contentType ?? 'unknown'}"`, 'WEB_UNSUPPORTED_CONTENT_TYPE')
  }
  return kind
}
