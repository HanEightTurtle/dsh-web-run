/**
 * Shared error translation and transport-failure classification for the HTTP
 * and browser tiers. Raw transport errors are logged and kept in `cause`; the
 * model only sees a short diagnostic.
 * @module dsh-web-run/lib/fetch-utils
 */

import { WebError } from '@deepseek-ai/dsh-web'

/** Marker reason for this tool's overall request deadline. */
export class FetchTimeoutReason extends Error {
  constructor(timeoutMs) {
    super(`web run timed out after ${timeoutMs}ms`)
    this.name = 'WebRunTimeout'
  }
}

/**
 * Collapse a multi-line transport message into one bounded line.
 * @param {string} text - raw message.
 * @returns {string} one line, at most 300 characters.
 */
export function oneLine(text) {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > 300 ? `${collapsed.slice(0, 297)}...` : collapsed
}

/**
 * Identify a transport failure family from a native transport error message
 * and code.
 * @param {unknown} error - the transport error.
 * @returns {'dns'|'tls'|'refused'|'unreachable'|'timeout'|'connection'|undefined} the family.
 */
export function transportFailureKind(error) {
  const message = oneLine(error instanceof Error ? error.message : String(error)).toLowerCase()
  const code = String(error?.code ?? error?.cause?.code ?? '').toUpperCase()
  if (/certificate|cert_|self.signed|unable_to_verify|err_tls_cert|unknownissuer|sslerror/.test(message)
    || /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|CERT_/.test(code)) return 'tls'
  if (/enotfound|nxdomain|eai_again|eai_noname|name or service not known|no such host|dns error|dns lookup|failed to lookup address|unknown host|不知道这样的主机/.test(message)
    || /ENOTFOUND|NXDOMAIN|EAI_AGAIN/.test(code)) return 'dns'
  if (/econnrefused|connection refused|connect refused/.test(message) || code === 'ECONNREFUSED') return 'refused'
  if (/socket hang up|empty reply|connection reset|econnreset|connection closed|connection aborted|unexpected eof|remote protocol error|protocol error|broken pipe|epipe|network is unreachable|no route to host/i.test(message)
    || /ECONNRESET|EPIPE|EHOSTUNREACH|ENETUNREACH/.test(code)) return 'unreachable'
  if (/timed? out|timeout|etimedout/.test(message) || /ETIMEDOUT/.test(code)) return 'timeout'
  if (/tls handshake|connect|network|socket/i.test(message)) return 'connection'
  return undefined
}

/**
 * A short model-facing reason for a failed HTTP attempt.
 * @param {unknown} error - the HTTP tier failure.
 * @param {URL} [url] - the destination, when known.
 * @returns {string} a short reason.
 */
export function describeFailure(error, url) {
  const kind = transportFailureKind(error)
  const host = url?.host
  const suffix = typeof host === 'string' && host !== '' ? ` for "${host}"` : ''
  if (kind === 'dns') return `DNS lookup failed${suffix}`
  if (kind === 'tls') return `TLS certificate verification failed${suffix}`
  if (kind === 'refused') return `connection refused${suffix}`
  if (kind === 'unreachable') return `connection failed${suffix}`
  if (kind === 'timeout') return `connection timed out${suffix}`
  if (kind === 'connection') return `failed to connect${suffix}`
  const message = oneLine(error instanceof Error ? error.message : String(error))
  return message.length > 160 ? `${message.slice(0, 157)}...` : message
}

/** Includes WebErrors from a different copy of the harness package. */
export function isWebError(error) {
  return error instanceof WebError || (typeof error?.code === 'string' && error.code.startsWith('WEB_'))
}

/**
 * Whether a transport failure is a kind a browser may plausibly get past.
 * @param {unknown} error - the HTTP transport error.
 * @returns {boolean} true when escalating to the browser is worthwhile.
 */
export function shouldEscalateTransport(error) {
  const kind = transportFailureKind(error)
  return kind !== 'dns' && kind !== 'tls' && kind !== 'refused' && kind !== 'unreachable'
}

/**
 * Translate any tier failure into the seam's error vocabulary. Only our own
 * deadline maps to `WEB_FETCH_TIMEOUT`; an outer caller's `TimeoutError` is
 * cancellation.
 * @param {unknown} error - the thrown value.
 * @param {AbortSignal|undefined} signal - the composed deadline signal.
 * @param {URL} [url] - the destination, when known.
 * @returns {WebError} the classified error.
 */
export function toWebError(error, signal, url) {
  const reason = signal?.reason
  if (signal?.aborted) {
    if (reason instanceof FetchTimeoutReason) return new WebError('web run timed out', 'WEB_FETCH_TIMEOUT', { cause: error })
    return new WebError('web run aborted', 'WEB_ABORTED', { cause: error })
  }
  if (isWebError(error)) return error
  if (error instanceof FetchTimeoutReason) return new WebError('web run timed out', 'WEB_FETCH_TIMEOUT', { cause: error })
  const message = url === undefined ? oneLine(error instanceof Error ? error.message : String(error)) : describeFailure(error, url)
  return new WebError(`web run failed: ${message}`, 'WEB_PROVIDER_ERROR', { cause: error })
}
