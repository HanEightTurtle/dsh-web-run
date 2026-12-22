/** Offline, identical HTML for both tools. No provider calls or network access. */
import assert from 'node:assert/strict'
import { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'
import { applyWebFetchTool, DEFAULT_FETCH_MAX_OUTPUT_CHARS, formatFetchOutput } from '@deepseek-ai/dsh-tool-web'
import { apply, Config, WebRunRuntime } from '../index.js'
import { browserCosts, offlineBrowser, recordsHtml, recordsUrl } from './browser-sample.mjs'

const price = (role, block) => TokenMeter.prototype.estimateMessage({ role, content: [block] })
const cost = (name, args, text) => ({
  call: price('assistant', { type: 'tool-call', name, arguments: JSON.stringify(args) }),
  result: price('tool', { type: 'text', text }),
})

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
const wideTable = '<table><tr><th>Key</th><th>Details</th><th>Price</th></tr>'
  + `<tr><td>item-4</td><td>${'details '.repeat(100)}</td><td>$42</td></tr></table>`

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

async function compare(task, html, target, { section = false, full = 0, direct = false, table = false, context, wording } = {}) {
  const url = html === recordsHtml ? recordsUrl : 'https://192.0.2.1/' + (html === article ? 'article' : 'many')
  const baseline = formatFetchOutput({ url, statusCode: 200, body: { kind: 'html', content: html }, truncated: false }, DEFAULT_FETCH_MAX_OUTPUT_CHARS)
  let requests = 0, calls = 0, runCall = 0, runResult = 0
  const runtime = new WebRunRuntime({}, Config({}), { http: { async fetch() {
    requests++
    return { url, statusCode: 200, kind: 'html', headers: new Headers(), html }
  } } })
  async function call(args) {
    const result = await runtime.execute(undefined, args)
    const step = cost('web_run', args, result)
    runCall += step.call
    runResult += step.result
    calls++
    return result
  }
  try {
    const pattern = wording ?? target.replace(/with$/, '')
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
      if (!open.includes(pattern) && !direct) answer = await call({ action: 'find', doc_id, pattern })
      if (section) {
        // Branch on the presence of heading evidence, not its expected text.
        if (!/^§ .+ \(L\d+\)$/m.test(answer)) {
          const line = Number(/L(\d+):/.exec(answer)[1])
          answer = await call({ action: 'read_range', doc_id, start: line - 2, end: line })
        }
        const heading = target.replace('Paragraph', 'Heading').replace(' with', '')
        assert.ok(baseline.includes(heading) && answer.includes(heading))
      }
      if (context) {
        const cursor = /Context: read_range start=(\d+) char_offset=(\d+)/.exec(answer)
        assert.ok(cursor, 'a deep hit must identify the context window')
        answer = await call({ action: 'read_range', doc_id, start: Number(cursor[1]), char_offset: Number(cursor[2]) })
        assert.ok(baseline.includes(context) && answer.includes(context), `missing context: ${task}`)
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
    if (html === wideTable) {
      for (const output of [baseline, answer]) {
        assert.match(output, /Key.*Details.*Price/)
        assert.match(output, /item-4.*\$42/)
      }
    }
    if (wording) {
      assert.match(baseline, /默认.*超时.*30秒/)
      assert.match(answer, /\(visible text\):\nL\d+: 默认超时为30秒/)
    }
    assert.ok(baseline.includes(target) && answer.includes(target), `missing evidence: ${task}`)
    assert.equal(requests, 1)
    const { call: fetchCall, result: fetchResult } = cost('web_fetch', { url }, baseline)
    const web_fetch = fetchCall + fetchResult
    const web_run = runCall + runResult
    return { task, fetchCall, fetchResult, web_fetch, runCall, runResult, web_run, calls, requests,
      saved: `${((1 - web_run / web_fetch) * 100).toFixed(1)}%` }
  } finally {
    await runtime.dispose()
  }
}

function nextRead(text) {
  return /\nMore: read_range start=(\d+)(?: char_offset=(\d+))?$/.exec(text)
}

/** Score the first reply against independent answer evidence, not the query
 * string or match count. Time repeated finds separately from conversion. */
async function searchEvidence() {
  const html = '<p>默认<strong>超时</strong>为30秒</p><p>默认<em>超时</em>为60秒</p>'
    + '<p><a href="/license">License</a> fee: $20</p><p>use <code>web_run</code> for pages</p>'
    + '<pre><code>rate=<span hidden>999</span>24</code>\n<code>beta=72</code></pre>'
    + '<p>web_run = 30; <code>web_run</code> = 45</p>'
    + Array.from({ length: 1000 }, (_, i) => `<p>opt_key entry ${i}: ${i * 17} ${'word '.repeat(10)}</p>`).join('')
  const cases = [
    ['默认超时', ['30秒', '60秒']], ['License fee', ['$20']], ['use web_run', ['for pages']],
    ['rate=', ['rate=24']], ['beta=', ['beta=72']], ['web_run =', ['= 30;']],
    ['entry 999:', ['16983']], ['opt_key entry 999', ['16983']],
    ['rate=999', []], ['entry 1000', []], ['missing option', []],
  ]
  let requests = 0, escalations = 0
  const runtime = new WebRunRuntime({}, Config({}), {
    http: { async fetch(url) {
      requests++
      const shell = `<div hidden>${'x'.repeat(360)}</div><main id="app">Loading…</main><script type="module" src="app.js"></script>`
      return { url: url.href, kind: 'html', statusCode: 200, html: url.pathname === '/shell' ? shell : html }
    } },
    browser: { async openLive(url) { escalations++; return offlineBrowser.openLive(url) } },
  })
  try {
    const open = await runtime.execute(undefined, { action: 'open', url: 'https://192.0.2.1/reference' })
    const doc_id = /doc_id=(\S+)/.exec(open)[1]
    const find = pattern => runtime.execute(undefined, { action: 'find', doc_id, pattern })
    let correct = 0, missing = 0, extra = 0
    for (const [pattern, expected] of cases) {
      const result = await find(pattern)
      const lines = Array.from(result.matchAll(/^L\d+: (.*)$/gm), m => m[1])
      const missed = expected.filter(value => !lines.some(line => line.includes(value))).length
      const unexpected = lines.filter(line => !expected.some(value => line.includes(value))).length
      missing += missed
      extra += unexpected
      if (!missed && !unexpected && lines.length === expected.length && (lines.length || result.includes('No matches'))) correct++
    }
    const times = []
    for (let i = 0; i < 10; i++) for (const [pattern] of cases) {
      const start = performance.now()
      await find(pattern)
      times.push(performance.now() - start)
    }
    times.sort((a, b) => a - b)
    const percentile = p => times[Math.ceil(p * times.length) - 1].toFixed(3)
    assert.equal(requests, 1)
    assert.equal(escalations, 0)
    const rendered = await runtime.execute(undefined, { action: 'open', url: 'https://192.0.2.1/shell', pattern: 'item-4' })
    assert.match(rendered, /item-4\|\$48/)
    assert.equal(requests, 2)
    assert.equal(escalations, 1)
    console.log(`First-find evidence: ${correct}/${cases.length} correct, ${missing} missing, ${extra} unexpected. `
      + `Same-document find (${times.length} samples): p50 ${percentile(.5)} ms, p95 ${percentile(.95)} ms. `
      + `HTTP requests: ${requests}; browser escalations: ${escalations} (loading page only).`)
    assert.equal(correct, cases.length)
  } finally {
    await runtime.dispose()
  }
}

console.log('DSH token estimates: call (arguments + framing) and result messages. Not billing or cache usage.')
console.log('Totals exclude schema, system prompt and replay. HTTP calls and mock requests count web_run only.')
await schemas()
const rows = [await compare('short', article, 'needle value')]
for (const [n, i] of [[30, 27], [300, 275]]) {
  const html = sections(n)
  rows.push(await compare(`find/${n}`, html, `Paragraph ${i} with`))
  rows.push(await compare(`open+pattern/${n}`, html, `Paragraph ${i} with`, { direct: true }))
  rows.push(await compare(`section-preview/${n}`, html, `Paragraph ${i} with`, { section: true }))
  rows.push(await compare(`section/${n}`, html, `Paragraph ${i} with`, { section: true, direct: true }))
  rows.push(await compare(`full/${n}`, html, `Paragraph ${n} with`, { full: n }))
}
rows.push(await compare('links/250', links, '/guide/249'))
const longLine = `<p>${'filler text '.repeat(750)}price-key ${'-'.repeat(120)} $48</p>`
rows.push(await compare('long-line', longLine, 'price-key', { direct: true, context: '$48' }))
for (const rich of [false, true]) {
  const html = reference(rich)
  const kind = rich ? 'rich' : 'plain'
  const { key } = entries[96]
  rows.push(await compare(`lookup/${kind}`, html, key, { direct: true, table: true }))
  rows.push(await compare(`full/${kind}`, html, key, { table: true }))
}
rows.push(await compare('records/lookup', recordsHtml, 'item-4', { direct: true }))
rows.push(await compare('lookup/wide', wideTable, 'item-4', { direct: true }))
rows.push(await compare('lookup/inline', '<p>默认<strong>超时</strong>为30秒</p>', '30秒', { direct: true, wording: '默认超时' }))
console.table(rows)
await searchEvidence()

const endpoint = (process.env.BROWSER_TEST_ENDPOINT ?? '').trim()
console.log(`Browser flows (${endpoint ? 'real endpoint' : 'offline DOM'}): estimated tokens per step; cleanup excluded.`)
console.table(await browserCosts(cost, endpoint))
