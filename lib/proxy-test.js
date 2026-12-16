/**
 * Reachability probe for the settings page's proxy Test button. It runs in the
 * DSH Host process, so hostnames and loopback addresses are resolved from
 * DSH's network position rather than from the browser's.
 * @module dsh-web-run/lib/proxy-test
 */

import net from 'node:net'

const DEFAULT_TIMEOUT_MS = 5000
const SUPPORTED_SCHEMES = new Set(['http:', 'https:'])

function defaultPort(protocol) {
  return protocol === 'https:' ? 443 : 80
}

function stripBrackets(host) {
  return host.replace(/^\[|\]$/g, '')
}

function errorMessage(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 300 ? `${text.slice(0, 297)}...` : text
}

function connectSocket(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener('connect', onConnect)
      socket.removeListener('error', onError)
      if (error === undefined) resolve(socket)
      else {
        socket.destroy()
        reject(error)
      }
    }
    const onConnect = () => finish()
    const onError = (error) => finish(error)
    const timer = setTimeout(() => finish(new Error(`connection timed out after ${timeoutMs} ms`)), timeoutMs)
    socket.once('connect', onConnect)
    socket.once('error', onError)
  })
}

/**
 * Test whether an explicit proxy is reachable from the DSH Host process.
 * @param {string} rawProxy - proxy URL (`http://` or `https://`).
 * @param {{ timeoutMs?: number }} [options] - probe timeout, in milliseconds.
 * @returns {Promise<{ reachable: boolean, host: string, port: number, scheme: string, latencyMs?: number, message?: string }>} the probe result.
 */
export async function testProxyConnectivity(rawProxy, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let url
  try {
    url = new URL(rawProxy)
  } catch {
    return { reachable: false, host: '', port: 0, scheme: '', message: 'proxy is not a valid URL' }
  }
  const scheme = url.protocol.slice(0, -1).toLowerCase()
  const host = stripBrackets(url.hostname)
  const port = Number(url.port) || defaultPort(url.protocol)
  if (!SUPPORTED_SCHEMES.has(url.protocol)) {
    return { reachable: false, host, port, scheme, message: 'proxy must start with http:// or https://' }
  }
  if (host === '') return { reachable: false, host, port, scheme, message: 'proxy URL has no host' }

  const started = Date.now()
  const deadlineAt = started + timeoutMs
  const remaining = () => Math.max(1, deadlineAt - Date.now())
  let socket
  try {
    socket = await connectSocket(host, port, remaining())
    return {
      reachable: true,
      host,
      port,
      scheme,
      latencyMs: Math.max(0, Date.now() - started),
    }
  } catch (error) {
    return {
      reachable: false,
      host,
      port,
      scheme,
      message: errorMessage(error),
    }
  } finally {
    socket?.destroy()
  }
}
