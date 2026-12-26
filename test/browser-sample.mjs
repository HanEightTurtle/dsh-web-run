/** Same 24 controls for the offline runtime benchmark and opt-in Chromium run. */
import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import domino from '@mixmark-io/domino'
import { Config, WebRunRuntime } from '../index.js'

function choose(link) {
  const row = link.closest('tr').firstElementChild.textContent
  link.ownerDocument.querySelector('h1').textContent = `${link.textContent}: ${row}`
}

const link = label => `<a href="#${label}" onclick="event.preventDefault();choose(this)">${label}</a>`
export const recordsHtml = '<title>Records</title><h1>Records</h1><table><tr><th>Key</th><th>Price</th><th>Actions</th></tr>'
  + Array.from({ length: 12 }, (_, i) => `<tr><td>item-${i + 1}</td><td>$${(i + 1) * 12}</td><td>${link('Edit')} ${link('View')}</td></tr>`).join('')
  + `</table><script>${choose}</script>`

/** Only the page transport is stubbed. Use the plugin's actual serialized
 * callbacks for extracting, verifying and refreshing refs in this fixture. */
export const offlineBrowser = {
  async openLive(url) {
    const document = domino.createDocument(recordsHtml)
    Object.defineProperties(document, {
      baseURI: { value: url }, readyState: { value: 'complete' }, activeElement: { value: null, writable: true },
    })
    const realm = createContext({ document, location: { href: url }, URL, window: { getComputedStyle: node => node.style } })
    const evaluate = (fn, ...args) => runInContext(`(${fn})`, realm)(...args)
    const page = {
      url: () => url, content: () => document.documentElement.outerHTML, evaluate,
      evaluateHandle(fn, arg) {
        const result = evaluate(fn, arg)
        return { asElement: () => result?.nodeType === 1 ? page.locator(result) : null, jsonValue: () => result, async dispose() {} }
      },
      locator(selector) {
        const element = typeof selector === 'string' ? document.querySelector(selector) : selector
        return {
          evaluate: (fn, arg) => evaluate(fn, element, arg),
          async dispose() {},
          click() { document.activeElement = element; choose(element) },
        }
      },
    }
    return { ok: true, status: 200, html: recordsHtml, url, session: { page, blocked: {}, async close() {} } }
  },
}

/** A sidecar browser needs an address it can reach outside its own loopback. */
export function fixtureHost(endpoint) {
  const host = new URL(endpoint).hostname
  if (['127.0.0.1', 'localhost', '[::1]'].includes(host)) return '127.0.0.1'
  const address = Object.values(networkInterfaces()).flat().find(entry => entry?.family === 'IPv4' && !entry.internal)
  assert.ok(address, 'no non-loopback IPv4 address for the browser to reach')
  return address.address
}

export const recordsUrl = 'http://192.0.2.1:12345/records'

export async function browserCosts(cost, endpoint = '') {
  let url = recordsUrl
  let server
  let requests = 0
  const runtime = new WebRunRuntime({}, Config({ browserEndpoint: endpoint, isolated: true,
    allowPrivateAddresses: true, actionSettleMs: 0, renderSettleMs: 0 }), endpoint ? {} : { browser: offlineBrowser })
  try {
    if (endpoint) {
      const host = fixtureHost(endpoint)
      server = createServer((req, res) => {
        if (req.url !== '/records') return res.writeHead(404).end()
        requests++
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(recordsHtml)
      })
      server.listen(0, host)
      await once(server, 'listening')
      url = `http://${host}:${server.address().port}/records`
    }
    const results = []
    for (const task of ['lookup', 'open → click', 'lookup → click', 'lookup → outline → click']) {
      const steps = {}
      requests = 0
      let calls = 0, callTokens = 0, resultTokens = 0
      async function call(args) {
        const result = await runtime.execute(undefined, args)
        const step = cost('web_run', args, result)
        calls++
        callTokens += step.call
        resultTokens += step.result
        steps[args.action] = (steps[args.action] ?? 0) + step.call + step.result
        return result
      }
      const args = { action: 'open', mode: 'browser', url }
      if (task.startsWith('lookup')) args.pattern = 'item-4'
      const open = await call(args)
      const doc_id = /doc_id=(\S+)/.exec(open)[1]
      if (args.pattern) {
        assert.ok(open.includes('|Key|Price|Actions|'))
        assert.ok(open.includes('|item-4|$48|'))
      }
      if (task.endsWith('click')) {
        const inline = /^\[(\d+)\] Edit\b/m.exec(open)
        let ref = Number(inline?.[1])
        if (!ref || task.includes('outline')) {
          const controls = args.pattern ? await call({ action: 'outline', doc_id }) : open
          const edits = controls.split('\n').find(line => line.includes('link "Edit"'))
          ref = Number(/\[(\d+)\] "item-4"/.exec(edits)?.[1])
        }
        assert.ok(ref, 'item-4 must be paired with its own Edit ref')
        const changed = await call({ action: 'click', doc_id, ref })
        assert.match(changed, /Edit: item-4/)
      }
      results.push({ task, ...steps, callTokens, resultTokens, total: callTokens + resultTokens, calls, requests })
      await runtime.execute(undefined, { action: 'close', doc_id })
    }
    return results
  } finally {
    server?.closeAllConnections()
    if (server) await new Promise(resolve => server.close(resolve))
    await runtime.dispose()
  }
}
