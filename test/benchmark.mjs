/** Offline, identical HTML for both tools. No provider calls or network access. */
import assert from 'node:assert/strict'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import { applyWebFetchTool, DEFAULT_FETCH_MAX_OUTPUT_CHARS, formatFetchOutput } from '@deepseek-ai/dsh-tool-web'
import { apply, Config, WebRunRuntime } from '../index.js'
import { browserCosts, recordsHtml, recordsUrl } from './browser-sample.mjs'

const price = (role, block) => TokenMeter.prototype.estimateMessage({ role, content: [block] })
const cost = (name, args, text) => price('assistant', { type: 'tool-call', name, arguments: JSON.stringify(args) })
  + price('tool', { type: 'text', text })

// Capture actual registrations, projecting only the schema visible to the model.
async function schemas() {
  let run, dispose
  const ctx = {
    tools: { register(tool) { run = tool }, include() {} },
    agents: { list: () => [] }, systemPrompt: { section() {}, getSectionOrder: () => 1 },
    on() {}, inject() {}, effect(fn) { dispose = fn()?.next?.().value ?? dispose },
  }
  apply(ctx, Config({}))
  const registry = applyWebFetchTool(ctx, 30_000, DEFAULT_FETCH_MAX_OUTPUT_CHARS)
  const agent = {}
  registry.set(agent, ['web_fetch'])
  for (const tool of [registry.get('web_fetch', agent), run]) {
    const chars = JSON.stringify([projectToolSchema(tool, true)]).length
    // Same formula as dsh-token-meter/src/estimate.ts:estimateToolsTokens.
    console.log(`${tool.name} schema: ${chars} chars, ~${Math.ceil(chars / 4) + 4} tokens`)
  }
  await dispose?.()
}

const article = `<html><head><title>Fixture article</title></head><body>
  <nav><a href="/home">Home</a></nav><main><h1>Main title</h1><p>Alpha paragraph with needle value.</p>
  <h2>Details</h2><p>Second paragraph.</p><a href="/more">More info</a></main></body></html>`
const sections = n => '<html><head><title>Many headings</title></head><body>'
  + Array.from({ length: n }, (_, index) => {
    const i = index + 1
    return `<h2>Heading ${i}</h2><p>Paragraph ${i} with <a href="/link/${i}">Link ${i}</a> and filler text.</p>`
  }).join('') + '</body></html>'
const links = Array.from({ length: 250 }, (_, i) => `<p><a href="/guide/${i}">Guide ${i}</a></p>`).join('')

// An API reference: the key and the answer are in different cells. Look up
// the key, not the answer, and require the value in the returned evidence.
const entries = Array.from({ length: 100 }, (_, i) => {
  const id = String(i + 1).padStart(3, '0')
  return { key: `option-${id}`, value: `${(i + 1) * 37} ms`, guide: `Guide ${id}` }
})
function reference(rich) {
  const rows = entries.map(({ key, value, guide }, i) => {
    const link = `<a href="/docs/${key.slice(-3)}">${guide}</a>`
    // Even a single list in an unrelated row used to switch the entire table to HTML.
    const details = rich && i === 0 ? `<ul><li>${link}</li><li>Required</li></ul>` : link
    return `<tr><td class="parameter"><code>${key}</code></td>`
      + `<td class="default-value">${value}</td><td>${details}</td></tr>`
  })
  return '<table><thead><tr><th>Option</th><th>Default</th><th>Details</th></tr></thead><tbody>' + rows.join('') + '</tbody></table>'
}

async function compare(task, html, target, { section = false, full = 0, direct = false, table = false } = {}) {
  const url = html === recordsHtml ? recordsUrl : 'https://192.0.2.1/' + (html === article ? 'article' : 'many')
  const baseline = formatFetchOutput({ url, statusCode: 200, body: { kind: 'html', content: html }, truncated: false }, DEFAULT_FETCH_MAX_OUTPUT_CHARS)
  let requests = 0, total = 0, calls = 0
  const runtime = new WebRunRuntime({}, Config({}), { http: { async fetch() {
    requests++
    return { url, statusCode: 200, kind: 'html', headers: new Headers(), html, body: html, truncated: false }
  } } })
  async function call(args) {
    const result = await runtime.execute(undefined, args)
    total += cost('web_run', args, result)
    calls++
    return result
  }
  try {
    const pattern = target.replace(/with$/, '')
    const open = await call(direct ? { action: 'open', url, pattern } : { action: 'open', url })
    const doc_id = /doc_id=(\S+)/.exec(open)[1]
    let answer = open
    if (full || (table && !direct)) {
      let cursor = nextRead(open)
      while (cursor) {
        const [, line, offset] = cursor
        const args = { action: 'read_range', doc_id, start: Number(line), response_length: 'long' }
        if (offset) args.char_offset = Number(offset)
        const part = await call(args)
        const next = nextRead(part)
        assert.ok(!next || +next[1] > +line || (+next[1] === +line && +next[2] > Number(offset ?? 0)), 'read cursor must advance')
        const body = part.split('\n').slice(2, next ? -1 : undefined).join('\n')
        answer = offset ? answer.replace(/…(?:\nMore: read_range .*)?$/, '') + body : answer + '\n' + body
        cursor = next
      }
      for (let i = 1; i <= full; i++) {
        for (const text of [`## Heading ${i}`, `Paragraph ${i} with [Link ${i}](/link/${i}) and filler text.`]) {
          assert.ok(baseline.includes(text) && answer.includes(text), `missing evidence: ${task} ${text}`)
        }
      }
    } else {
      if (!open.includes(target) && !direct) answer = await call({ action: 'find', doc_id, pattern })
      if (section) {
        const line = Number(/L(\d+):/.exec(answer)[1])
        answer = await call({ action: 'read_range', doc_id, start: line - 2, end: line })
        assert.ok(answer.includes(target.replace('Paragraph', 'Heading').replace(' with', '')))
      }
    }
    if (table) {
      // A hit is only useful if its column and row can be identified. The
      // expected value verifies the result; it never decides when to stop.
      const wanted = direct ? entries.filter(row => row.key === target) : entries
      for (const output of [baseline, answer]) {
        assert.match(output, /Option.*Default.*Details/)
        const lines = output.split('\n')
        for (const { key, value, guide } of wanted) {
          const row = lines.find(line => line.includes(key)) ?? ''
          const start = row.indexOf(key)
          const end = row.indexOf(guide, start)
          assert.ok(end > start && row.slice(start, end).includes(value), `missing row: ${task} ${key}`)
        }
        if (!direct && html.includes('<ul>')) assert.ok(output.includes('Required'))
      }
    }
    if (html === recordsHtml) {
      for (const output of [baseline, answer]) {
        assert.match(output, /Key.*Price.*Actions/)
        assert.match(output, /item-4.*\$48/)
      }
    }
    assert.ok(baseline.includes(target) && answer.includes(target), `missing evidence: ${task}`)
    assert.equal(requests, 1)
    const fetch = cost('web_fetch', { url }, baseline)
    return { task, web_fetch: fetch, web_run: total, calls, saved: `${((1 - total / fetch) * 100).toFixed(1)}%` }
  } finally {
    await runtime.dispose()
  }
}

function nextRead(text) {
  return /\nMore: read_range start=(\d+)(?: char_offset=(\d+))?$/.exec(text)
}

console.log('DSH estimates: call + result messages; excludes schema, system prompt and replay. Not billed tokens.')
await schemas()
const rows = [await compare('short', article, 'needle value')]
for (const [n, i] of [[30, 27], [300, 275]]) {
  const html = sections(n)
  rows.push(await compare(`find/${n}`, html, `Paragraph ${i} with`))
  rows.push(await compare(`open+pattern/${n}`, html, `Paragraph ${i} with`, { direct: true }))
  rows.push(await compare(`section/${n}`, html, `Paragraph ${i} with`, { section: true }))
  rows.push(await compare(`full/${n}`, html, `Paragraph ${n} with`, { full: n }))
}
rows.push(await compare('links/250', links, '/guide/249'))
for (const rich of [false, true]) {
  const html = reference(rich)
  const kind = rich ? 'rich' : 'plain'
  const { key } = entries[96]
  rows.push(await compare(`lookup/${kind}`, html, key, { direct: true, table: true }))
  rows.push(await compare(`full/${kind}`, html, key, { table: true }))
}
rows.push(await compare('records/lookup', recordsHtml, 'item-4', { direct: true }))
console.table(rows)

const endpoint = (process.env.BROWSER_TEST_ENDPOINT ?? '').trim()
console.log(`Browser flows (${endpoint ? 'real endpoint' : 'offline DOM'}): estimated tokens per step; cleanup excluded.`)
console.table(await browserCosts(cost, endpoint))
