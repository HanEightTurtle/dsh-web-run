import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import domino from '@mixmark-io/domino'
import { Config, apply, WebRunRuntime } from '../index.js'
import { BrowserTier } from '../lib/browser.js'
import { snapshotControls } from '../lib/document.js'
import { offlineBrowser } from './browser-sample.mjs'
import { validateFetchDestination } from '../lib/policy.js'
import { formatScrollPosition, readScrollPositionInPage, scrollPageInPage, selectOptionInPage } from '../lib/web-run.js'

const ctx = { logger: { debug() {}, warn() {}, info() {} } }
const localConfig = (overrides = {}) => Config({ allowPrivateAddresses: true, actionSettleMs: 0, ...overrides })

/** Driver doubles without a DOM use their existing control implementation as a handle. */
async function refHandle(fn, arg) {
  const result = arg.label ? await this.evaluate(fn, arg) : undefined
  const target = this.locator(arg.label || `[data-dsh-web-run-ref="${arg}"]`)
  const missing = result?.found === false || await target.count?.() === 0
  return { asElement: () => missing ? null : target, jsonValue: () => result, async dispose() {} }
}

/** Local HTML server for the HTTP document model tests. */
async function htmlFixture(t) {
  const server = createServer((request, response) => {
    const pathname = new URL(request.url, 'http://fixture.invalid').pathname
    response.setHeader('content-type', pathname === '/markdown'
      ? 'text/markdown; charset=utf-8'
      : 'text/html; charset=utf-8')
    if (pathname === '/article') {
      response.end(`<!doctype html><html><head><title>Fixture article</title></head><body>
        <nav><a href="/home">Home</a></nav>
        <main><h1>Main title</h1><p>Alpha paragraph with needle value.</p>
        <h2>Details</h2><p>Second paragraph.</p>
        <a href="/more">More info</a></main></body></html>`)
    } else if (pathname === '/shell') {
      response.end('<div id="root">loading</div><script src="/app.js"></script>')
    } else if (pathname === '/classicshell') {
      response.end('<html><head><title>Index</title></head><body><div>Loading</div>'
        + '<script src="/js/a.js"></script><script src="/js/b.js"></script></body></html>')
    } else if (pathname === '/more') {
      response.end('<html><body><h1>More</h1><p>extra page</p></body></html>')
    } else if (pathname === '/long') {
      response.end('<html><body><p>' + 'A'.repeat(80) + '</p></body></html>')
    } else if (pathname === '/longhref') {
      response.end('<html><body><h1>Links</h1><a href="/' + 'x'.repeat(32000) + '">' + 'L'.repeat(200) + '</a></body></html>')
    } else if (pathname === '/secretlink') {
      response.end('<html><body><h1>Secret link</h1><a href="/next?token=TOPSECRET&author=alice">Next</a></body></html>')
    } else if (pathname === '/scripthead') {
      response.end('<html><head><title>Large head</title><script>var pad = "' + 'x'.repeat(5000) + '";</script></head>'
        + '<body><h1>Visible main</h1><p>Body survives.</p></body></html>')
    } else if (pathname === '/empty') {
      response.end('<html><head><title>Empty</title></head><body></body></html>')
    } else if (pathname === '/verylong') {
      response.end('<html><head><title>Long line</title></head><body><p>' + 'A'.repeat(1997) + '</p><p>Second line</p></body></html>')
    } else if (pathname === '/padding') {
      response.end('<html><head><title>Padding</title></head><body><div data-pad="' + 'x'.repeat(800) + '">Head</div><p>TAILMARKER</p></body></html>')
    } else if (pathname === '/many') {
      let body = '<html><head><title>Many headings</title></head><body>'
      for (let i = 1; i <= 30; i++) {
        body += `<h2>Heading ${i}</h2><p>Paragraph ${i} with <a href="/link/${i}">Link ${i}</a> and filler text.</p>`
      }
      body += '</body></html>'
      response.end(body)
    } else if (pathname === '/redirect') {
      response.writeHead(302, { location: 'http://slow.example/final' }).end()
    } else if (pathname === '/markdown') {
      response.end([
        '# Secret heading [doc](/head?token=HEAD_MARKER)',
        '',
        '[link](/download?token=TEST_MARKER&author=alice)',
        '![cover](https://example.invalid/image?password=TEST_MARKER&size=large)',
        '[ref][r]',
        '<https://example.invalid/auto?apikey=AUTO_MARKER>',
        '[angle](</angle?token=ANGLE_MARKER> "title")',
        '`[inline code](/code?token=CODE_MARKER)`',
        '',
        '[r]: /ref?secret=REF_MARKER "title"',
      ].join('\n'))
    } else if (pathname === '/escaped') {
      response.end('<html><head><title>Escaped text</title></head><body>'
        + '<h1>Escaped</h1><p>Check web_run and a_b and [x] visible text.</p></body></html>')
    } else if (pathname === '/codeblock') {
      response.end('<html><head><title>Code block</title></head><body><h1>Code</h1>'
        + '<pre><code><span class="line"><span class="token keyword">function</span> <span class="token function">Board</span>() {</span>'
        + '<span class="line">  return 1;</span><span class="line"></span><span class="line">}</span></code></pre>'
        + '<pre><code>alpha<br>beta</code></pre></body></html>')
    } else {
      response.writeHead(404).end('<h1>missing</h1>')
    }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.close()
    server.closeAllConnections?.()
  })
  return `http://127.0.0.1:${server.address().port}`
}

function docIdFrom(output) {
  const match = /doc_id=(d[0-9a-z]+-\d+)/.exec(output)
  assert.ok(match, `no doc_id in output: ${output}`)
  return match[1]
}

test('HTTP documents expose open/outline/find/read_range and reject interaction', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig())
  t.after(() => runtime.dispose())

  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/article', mode: 'http' })
  assert.match(opened, /doc_id=d[0-9a-z]+-1 \(http, HTTP 200\)/)
  assert.match(opened, /Title: Fixture article/)
  assert.match(opened, /# Main title/)
  assert.match(opened, /Second paragraph/)
  assert.doesNotMatch(opened, /Outline:|Links:|Preview:|More:|interactive actions/)
  assert.equal(opened.match(/Main title/g).length, 1)
  const id = docIdFrom(opened)

  const outline = await runtime.execute(undefined, { action: 'outline', doc_id: id })
  assert.match(outline, /Main title/)
  assert.match(outline, /Details/)
  assert.match(outline, /\[More info\]\(http:\/\/127\.0\.0\.1:\d+\/more\)/)

  const found = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'needle' })
  assert.match(found, /Found 1 match in 1 line/)
  assert.match(found, /L\d+: .*needle/)

  const noMatch = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'absent' })
  assert.match(noMatch, /No matches/)

  const range = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 8 })
  assert.match(range, new RegExp(`Read doc_id=${id} lines 1-8`))
  assert.match(range, /Main title/)
  assert.match(range, /Alpha paragraph/)

  const limited = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 999, maxRangeLines: undefined })
  assert.match(limited, /Reached the end of the document/)
  assert.doesNotMatch(limited, /Range truncated/)

  for (const action of ['click', 'type', 'select', 'press', 'scroll', 'back', 'forward', 'reload']) {
    await assert.rejects(
      runtime.execute(undefined, { action, doc_id: id, ref: 1, text: 'x', key: 'Enter' }),
      /requires a live browser page.*mode: "browser"/s,
      action,
    )
  }

  const closed = await runtime.execute(undefined, { action: 'close', doc_id: id })
  assert.match(closed, new RegExp(`Closed doc_id=${id}`))
  await assert.rejects(runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'x' }), /unknown doc_id/)
})

test('open can locate text in one call, and outline pages beyond the old 200-link cutoff', async t => {
  const url = 'https://192.0.2.1/manual'
  const html = Array.from({ length: 215 }, (_, i) => `<p><a href="/guide/${i}">Guide ${i}</a></p>`).join('')
  let requests = 0
  const http = { async fetch() {
    requests++
    return { url, statusCode: 200, kind: 'html', html }
  } }
  const runtime = new WebRunRuntime(ctx, Config({}), { http })
  t.after(() => runtime.dispose())
  const first = await runtime.execute(undefined, { action: 'open', url, pattern: 'Guide 21', max_matches: 1 })
  assert.match(first, /L43: \[Guide 21\]/)
  assert.doesNotMatch(first, /Preview:|Links:|Outline:/)
  const doc_id = docIdFrom(first)
  const start = Number(/find start=(\d+)/.exec(first)[1])
  const rest = await runtime.execute(undefined, { action: 'find', doc_id, pattern: 'Guide 21', start })
  assert.match(rest, /Guide 214/)
  assert.doesNotMatch(rest, /L43:/)
  const links = await runtime.execute(undefined, { action: 'outline', doc_id, start: 209 })
  assert.match(links, /Guide 214\]\(https:\/\/192.0.2.1\/guide\/214\)/)
  assert.doesNotMatch(links, /Guide 207|More: outline/)
  assert.equal(requests, 1)
})

test('table matches include the correct columns once per table and resume with context', async t => {
  const url = 'https://192.0.2.1/reference'
  const html = ['<th>Max</th><th>Default</th>', '<th>Default</th><th>Max</th>'].map(columns =>
    `<table><thead><tr><th>Option</th>${columns}</tr></thead><tbody>`
    + '<tr><td><ul><li>Unit</li></ul></td><td>ms</td><td>ms</td></tr>'
    + '<tr><td><code>timeout</code></td><td>600</td><td>100</td></tr>'
    + '<tr><td>idle timeout</td><td>60</td><td>10</td></tr></tbody></table>').join('')
  let opens = 0
  const http = { async fetch() { opens++; return { url, statusCode: 200, kind: 'html', html } } }
  const page = { url: () => url, content: async () => html, evaluate: async () => ({ controls: [] }) }
  const browser = { async openLive() {
    opens++
    return { ok: true, status: 200, html, url, session: { page, async close() {} } }
  } }
  const runtime = new WebRunRuntime(ctx, Config({ renderSettleMs: 0 }), { http, browser })
  t.after(() => runtime.dispose())
  for (const mode of ['http', 'browser']) {
    const pattern = 'timeout'
    const open = await runtime.execute(undefined, { action: 'open', mode, url, pattern, max_matches: 1 })
    const doc_id = docIdFrom(open)
    assert.match(open, /Found 4 matches in 4 lines/)
    assert.ok(open.includes('Columns (line 1): |Option|Max|Default|\nL4: |`timeout`|600|100|'))
    assert.match(open, /3 more matching lines; find start=5/)
    const next = await runtime.execute(undefined, { action: 'find', doc_id, pattern, start: 5 })
    assert.match(next, /Found 3 matches in 3 lines from line 5/)
    assert.equal(next.match(/Columns/g).length, 2)
    assert.ok(next.includes('Columns (line 1): |Option|Max|Default|\nL5: |idle timeout|60|10|'))
    assert.ok(next.includes('Columns (line 7): |Option|Default|Max|\nL10: |`timeout`|600|100|'))
    const range = await runtime.execute(undefined, { action: 'read_range', doc_id, start: 10, end: 10 })
    assert.ok(range.endsWith('10: |`timeout`|600|100|'))
    const headers = await runtime.execute(undefined, { action: 'find', doc_id, pattern: 'Default' })
    assert.doesNotMatch(headers, /Columns|<td/)
  }
  assert.equal(opens, 2)
})

test('wide tables preserve key and last value in order, without expanding snippet budgets', async t => {
  const url = 'https://192.0.2.1/prices'
  const html = `<table><tr><th>Key</th><th>${'Notes '.repeat(20)}</th><th>Price</th></tr>`
    + `<tr><td>item|4</td><td>${'📘'.repeat(90)}middle-value</td><td>$42</td></tr>`
    + `<tr><td>item|5</td><td>${'y'.repeat(120)}</td><td>$62</td></tr></table>`
  const http = { async fetch() { return { url, statusCode: 200, kind: 'html', html } } }
  const runtime = new WebRunRuntime(ctx, Config({}), { http })
  t.after(() => runtime.dispose())
  const open = await runtime.execute(undefined, { action: 'open', url, pattern: 'item|' })
  assert.match(open, /Columns \(line 1\): \|Key\|Notes .*…\|Price\|/)
  assert.equal(open.match(/Columns/g).length, 1)
  assert.match(open, /L3: \|item\\\|4\|📘+…\|\$42\|/u)
  assert.match(open, /L4: \|item\\\|5\|y+…\|\$62\|/)
  assert.ok(open.isWellFormed())
  for (const [, row] of open.matchAll(/^(?:Columns .*?|L\d+): (.+)$/gm)) assert.ok(row.length <= 75)
  const doc_id = docIdFrom(open)
  for (const pattern of ['middle-value', '$42']) {
    const result = await runtime.execute(undefined, { action: 'find', doc_id, pattern })
    assert.match(result, /L3: \|item\\\|4\|.*\|\$42\|/)
    assert.ok(result.includes(pattern))
  }
  const full = await runtime.execute(undefined, { action: 'read_range', doc_id, start: 3, end: 3 })
  assert.ok(full.includes('📘'.repeat(90)))
  // The first hit is the header itself. Don't lose the column budget on subsequent rows.
  const all = await runtime.execute(undefined, { action: 'find', doc_id, pattern: 'e' })
  assert.match(all, /L1: \|Key\|Notes .*…\|Price\|/)
  assert.match(all, /L3: .*\|\$42\|/)
  assert.doesNotMatch(all, /Columns/)
})

test('headerless tables keep their first data row and literal pipes searchable', async t => {
  const url = 'https://192.0.2.1/operators'
  const html = '<table><tr><td><code>a||b</code></td><td>OR</td></tr><tr><td>B</td><td>Second</td></tr></table>'
  const http = { async fetch() { return { url, statusCode: 200, kind: 'html', html } } }
  const runtime = new WebRunRuntime(ctx, Config({}), { http })
  t.after(() => runtime.dispose())
  const open = await runtime.execute(undefined, { action: 'open', url, pattern: 'a||b' })
  assert.ok(open.includes('L3: |`a\\|\\|b`|OR|'))
  assert.doesNotMatch(open, /Columns/)
})

test('find matches unescaped Markdown text and stored escaped text', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig(), {})
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/escaped', mode: 'http' })
  const id = docIdFrom(opened)

  const visible = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'web_run' })
  assert.match(visible, /Found 1 match in 1 line/)
  assert.match(visible, /L\d+: .*web\\_run/)

  const literal = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'web\\_run' })
  assert.match(literal, /Found 1 match in 1 line/)

  const underscore = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'a_b' })
  assert.match(underscore, /Found 1 match in 1 line/)

  const brackets = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: '[x]' })
  assert.match(brackets, /Found 1 match in 1 line/)
})

test('open and find merge source spans in escaped prose and inline code, earliest first', async t => {
  const url = 'https://192.0.2.1/mixed'
  const html = `<p>web_run = 30; ${'x'.repeat(120)} <code>web_run</code> = 45</p>`
  const http = { async fetch() { return { url, statusCode: 200, kind: 'html', html } } }
  const runtime = new WebRunRuntime(ctx, Config({}), { http })
  t.after(() => runtime.dispose())
  const pattern = 'web_run'
  const open = await runtime.execute(undefined, { action: 'open', url, pattern })
  const doc_id = docIdFrom(open)
  for (const output of [open, await runtime.execute(undefined, { action: 'find', doc_id, pattern })]) {
    assert.match(output, /Found 2 matches in 1 line:/)
    assert.match(output, /L1: web\\_run = 30; .* \(2 matches\)/)
    assert.doesNotMatch(output, /= 45|char_offset|find start=/)
  }
  for (const [term, count] of [['web\\_run', 1], ['_', 2], ['run', 2]]) {
    const output = await runtime.execute(undefined, { action: 'find', doc_id, pattern: term })
    assert.match(output, new RegExp(`Found ${count} match`))
  }
})

test('sparse hits include the nearest distinct heading once; broad queries pay no heading cost', async t => {
  const url = 'https://192.0.2.1/options'
  const html = '<h1>Options</h1><h2>HTTP</h2><p>timeout 30</p><p>timeout 45</p>'
    + '<h2>Browser</h2><p>timeout 90</p><p>time limit</p>'
  const http = { async fetch() { return { url, statusCode: 200, kind: 'html', html } } }
  const runtime = new WebRunRuntime(ctx, Config({}), { http })
  t.after(() => runtime.dispose())
  const open = await runtime.execute(undefined, { action: 'open', url, pattern: 'timeout' })
  assert.ok(open.includes('§ HTTP (L3)\nL5: timeout 30\nL7: timeout 45\n§ Browser (L9)\nL11: timeout 90'), open)
  const find = pattern => runtime.execute(undefined, { action: 'find', doc_id: docIdFrom(open), pattern, max_matches: 1 })
  assert.doesNotMatch(await find('time'), /§/)
  assert.doesNotMatch(await find('Browser'), /§/)
})

test('visible search follows exact misses across inline markup, preserving source cursors and paging', async t => {
  const url = 'https://192.0.2.1/guide'
  const prefix = '📘'.repeat(1200)
  const html = `<p>${prefix}默认<strong>超时</strong>为30秒</p><p>默认<em>超时</em>为60秒</p>`
    + '<p>use <code>web_run</code></p><p><a href="/license(v2)?token=SECRET">License</a> fee: 20</p>'
    + '<p>exact hit</p><p>exact <strong>hit</strong></p><p><code>raw**inside**</code></p>'
    + '<pre>默认**超时**\nraw\\_code</pre><p><code>raw\\_code</code></p>'
  const http = { async fetch() { return { url, statusCode: 200, kind: 'html', html } } }
  const runtime = new WebRunRuntime(ctx, Config({}), { http })
  t.after(() => runtime.dispose())
  const pattern = '默认超时'
  const open = await runtime.execute(undefined, { action: 'open', url, pattern, max_matches: 1 })
  assert.match(open, /Found 2 matches in 2 lines \(visible text\):/)
  assert.match(open, /L1: .*默认超时为30秒/)
  assert.ok(open.includes(`Context: read_range start=1 char_offset=${prefix.length}`))
  const doc_id = docIdFrom(open)
  const find = (pattern, options) => runtime.execute(undefined, { action: 'find', doc_id, pattern, ...options })
  const start = Number(/find start=(\d+)/.exec(open)[1])
  assert.equal(start, 3)
  assert.match(await find(pattern, { start }), /from line 3 \(visible text\):\nL3: 默认超时为60秒/)
  const range = await runtime.execute(undefined, { action: 'read_range', doc_id, start: 1, char_offset: prefix.length })
  assert.ok(range.includes('1: 默认**超时**为30秒'))
  assert.match(await find('use web_run'), /visible text.*\nL5: use web_run/)
  assert.match(await find('license fee'), /visible text.*\nL7: License fee: 20/)
  assert.match(await find('license fee', { case_sensitive: true }), /No matches/)
  const exact = await find('exact hit')
  assert.match(exact, /Found 1 match in 1 line:\nL9: exact hit/)
  assert.doesNotMatch(exact, /visible text/)
  assert.match(await find('rawinside'), /No matches/)
  assert.match(await find('raw_code'), /No matches/)
  assert.match(await find('raw\\_code'), /Found 2 matches/)
  const target = await find('/license')
  assert.match(target, /Found 1 match in 1 line:/)
  assert.doesNotMatch(target, /SECRET/)
})

test('visible search matches wording across strikethrough markup', async t => {
  const url = 'https://192.0.2.1/status'
  const html = '<p>Status <s>not</s> ready</p>'
  const http = { async fetch() { return { url, statusCode: 200, kind: 'html', html } } }
  const runtime = new WebRunRuntime(ctx, Config({}), { http })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url, pattern: 'Status not ready' })
  assert.match(opened, /Found 1 match in 1 line \(visible text\):/)
  assert.match(opened, /L1: Status not ready/)
  const id = docIdFrom(opened)
  const range = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 1 })
  assert.match(range, /1: Status ~~not~~ ready/)
})

test('preformatted code blocks preserve line breaks through wrappers and br', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig(), {})
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/codeblock', mode: 'http' })
  const id = docIdFrom(opened)
  const range = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 20 })
  assert.match(range, /3: ```/)
  assert.match(range, /4: function Board\(\) \{\n5:   return 1;\n6: \n7: \}/)
  assert.match(range, /alpha/)
  assert.match(range, /11: alpha\n12: beta/)
})

test('pre keeps all visible code siblings, indentation and blank lines, even in highlighted wrappers', async t => {
  const url = 'https://192.0.2.1/pre'
  const html = '<pre><code class="language-js">rate=<span hidden>999</span>24</code>\n'
    + '<code>  alpha<br>    <span>beta</span></code>\n\n\n\nlast</pre>'
    + '<div class="highlight-source-py"><pre><code>one<span aria-hidden="true">hidden</span>'
    + '<span style="display:none !important">hidden</span><br>two</code></pre></div>'
    + '<pre><code hidden class="language-hidden">hidden</code>visible</pre>'
  const http = { async fetch() { return { url, statusCode: 200, kind: 'html', html } } }
  const runtime = new WebRunRuntime(ctx, Config({}), { http })
  t.after(() => runtime.dispose())
  const doc_id = docIdFrom(await runtime.execute(undefined, { action: 'open', url }))
  const full = await runtime.execute(undefined, { action: 'read_range', doc_id, response_length: 'long' })
  assert.ok(full.includes('```js\nrate=24\n  alpha\n    beta\n\n\n\nlast\n```'), full)
  assert.ok(full.includes('```py\none\ntwo\n```'), full)
  assert.ok(full.includes('```\nvisible\n```'), full)
  assert.doesNotMatch(full, /hidden|rate=999/)
  assert.match(await runtime.execute(undefined, { action: 'find', doc_id, pattern: 'beta' }), /L4:     beta/)
  assert.match(await runtime.execute(undefined, { action: 'find', doc_id, pattern: '999' }), /No matches/)
})

test('HTTP mode reports a likely shell but never escalates by itself', async t => {
  const origin = await htmlFixture(t)
  let browserOpens = 0
  const browser = {
    async openLive() { browserOpens++; throw new Error('should not open browser') },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/shell', mode: 'http' })
  assert.match(opened, /HTTP content looks like a JavaScript shell/)
  assert.match(opened, /mode: "browser"/)
  assert.equal(browserOpens, 0)
})

test('auto rechecks hidden filler after conversion without a second HTTP request or a temporary slot', async t => {
  const url = 'https://192.0.2.1/hidden'
  const hidden = `<div hidden>${'x'.repeat(360)}</div>`
  const shell = `${hidden}<main id="app">Loading…</main><script type="module" src="app.js"></script>`
  let html = shell, requests = 0, opens = 0
  const http = { async fetch() { requests++; return { url, statusCode: 200, kind: 'html', html } } }
  const browser = { async openLive(url) {
    opens++
    if (opens === 1) return offlineBrowser.openLive(url)
    const page = { url: () => url, content: () => shell, evaluate: () => ({ controls: [] }) }
    return { ok: true, status: 200, url, html: shell, session: { page, async close() {} } }
  } }
  const runtime = new WebRunRuntime(ctx, Config({ maxDocuments: 1, renderSettleMs: 0 }), { http, browser })
  t.after(() => runtime.dispose())
  const open = mode => runtime.execute(undefined, { action: 'open', url, pattern: 'item-4', mode })
  assert.match(await open('http'), /HTTP content looks like a JavaScript shell/)
  assert.equal(opens, 0)
  const result = await open('auto')
  assert.match(result, /\(browser, live page.*Detected a likely JavaScript shell.*item-4\|\$48/s)
  assert.equal(requests, 2)
  assert.equal(opens, 1)
  await assert.rejects(open('auto'), /unresolved JavaScript shell/)
  const found = await runtime.execute(undefined, { action: 'find', doc_id: docIdFrom(result), pattern: 'item-4' })
  assert.match(found, /item-4\|\$48/)
  for (html of [shell.replace('Loading…', 'Useful'), `${hidden}<p>Loading…</p>`]) {
    assert.match(await open('auto'), /\(http, HTTP 200\)/)
  }
  assert.equal(opens, 2)
  assert.equal(requests, 5)
})

test('auto mode keeps ordinary pages on HTTP and escalates likely shells to a live page', async t => {
  const origin = await htmlFixture(t)
  const fake = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser: fake.tier })
  t.after(() => runtime.dispose())

  const ordinary = await runtime.execute(undefined, { action: 'open', url: origin + '/article', mode: 'auto' })
  assert.match(ordinary, /\(http, HTTP 200\)/)
  assert.equal(fake.record.opens, 0)

  const escalated = await runtime.execute(undefined, { action: 'open', url: origin + '/shell', mode: 'auto' })
  assert.match(escalated, /Detected a likely JavaScript shell/)
  assert.match(escalated, /\(browser, live page, HTTP 200\)/)
  assert.equal(fake.record.opens, 1)
})

test('auto distinguishes a short article with two scripts from a loading screen', async t => {
  const url = 'https://192.0.2.1/short'
  const html = '<h3>Add/Remove Elements</h3><button>Add Element</button><script src="/jquery.js"></script><script src="/ui.js"></script>'
  const fake = liveBrowserFixture()
  const http = { async fetch() { return { url, statusCode: 200, kind: 'html', html } } }
  const runtime = new WebRunRuntime(ctx, Config({}), { http, browser: fake.tier })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url })
  assert.match(opened, /\(http, HTTP 200\)/)
  assert.match(opened, /Add Element/)
  assert.equal(fake.record.opens, 0)
})

test('auto keeps readable server-rendered text and textless interactive forms after escalation', async t => {
  const url = 'https://192.0.2.1/short'
  for (const [body, controls, expected] of [
    ['<p>Useful details</p>', [], /Useful details/],
    ['<input aria-label="Search">', [{ ref: 1, tag: 'input', label: 'Search' }], /\[1\] input "Search"/],
  ]) {
    const html = `<div id="app">${body}</div>`
    const http = { async fetch() { return { url, statusCode: 200, kind: 'html', html } } }
    const page = { url: () => url, content: async () => html, evaluate: async () => ({ controls }) }
    const browser = { async openLive() { return { ok: true, status: 200, html, url, timedOut: true, session: { page, async close() {} } } } }
    const runtime = new WebRunRuntime(ctx, Config({ renderSettleMs: 0 }), { http, browser })
    t.after(() => runtime.dispose())
    const opened = await runtime.execute(undefined, { action: 'open', url })
    assert.match(opened, /browser, live page/)
    assert.match(opened, expected)
  }
})

test('auto mode waits for a slow classic-script shell to render before reporting unresolved', async t => {
  const origin = await htmlFixture(t)
  const shellHtml = '<html><head><title>Index</title></head><body><div>Loading</div>'
    + '<script src="/js/a.js"></script><script src="/js/b.js"></script></body></html>'
  const renderedHtml = '<html><head><title>Index</title></head><body><h1>Available pages</h1><ul>'
    + Array.from({ length: 12 }, (_, index) => `<li><a href="/page-${index}.html">Page ${index}</a></li>`).join('')
    + '</ul></body></html>'
  let polls = 0
  const page = {
    url: () => origin + '/classicshell',
    content: async () => polls >= 3 ? renderedHtml : shellHtml,
    evaluate: async (fn) => {
      if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok-slow', href: origin + '/classicshell', readyState: 'complete' }
      if (fn?.name === 'extractControlsInPage') {
        return {
          title: 'Index',
          docToken: 'tok-slow',
          href: origin + '/classicshell',
          readyState: 'complete',
          controls: polls >= 3 ? Array.from({ length: 12 }, (_, index) => ({ ref: index + 1, tag: 'a', label: `Page ${index}`, href: `${origin}/page-${index}.html` })) : [],
        }
      }
      return undefined
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => { polls += 1 },
  }
  const session = { page, blocked: { reason: undefined, code: undefined }, async close() {} }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: shellHtml, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0, renderSettleMs: 1000 }), { browser: fakeBrowser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/classicshell', mode: 'auto' })
  assert.match(opened, /Detected a likely JavaScript shell/)
  assert.match(opened, /\(browser, live page, HTTP 200\)/)
  assert.match(opened, /Available pages/)
  assert.ok(polls >= 3, `expected shell polling until render, got ${polls}`)
})

test('auto mode still reports an unresolved classic-script shell after the bounded wait', async t => {
  const origin = await htmlFixture(t)
  const shellHtml = '<html><head><title>Index</title></head><body><div>Loading</div>'
    + '<script src="/js/a.js"></script><script src="/js/b.js"></script></body></html>'
  let polls = 0
  const page = {
    url: () => origin + '/classicshell',
    content: async () => shellHtml,
    evaluate: async (fn) => {
      if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok-stuck', href: origin + '/classicshell', readyState: 'complete' }
      if (fn?.name === 'extractControlsInPage') return { title: 'Index', docToken: 'tok-stuck', href: origin + '/classicshell', readyState: 'complete', controls: [] }
      return undefined
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => { polls += 1 },
  }
  const session = { page, blocked: { reason: undefined, code: undefined }, async close() {} }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: shellHtml, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0, renderSettleMs: 250 }), { browser: fakeBrowser })
  t.after(() => runtime.dispose())
  await assert.rejects(
    runtime.execute(undefined, { action: 'open', url: origin + '/classicshell', mode: 'auto' }),
    /unresolved JavaScript shell \(HTTP 200\); browser render did not add visible content/,
  )
  assert.ok(polls > 0, 'expected the bounded shell wait to poll before failing')
})

test('auto shell wait extends past renderSettleMs while fetch activity is pending', async t => {
  const origin = await htmlFixture(t)
  const shellHtml = '<html><head><title>Index</title></head><body><div>Loading</div>'
    + '<script src="/js/a.js"></script><script src="/js/b.js"></script></body></html>'
  const renderedHtml = '<html><head><title>Index</title></head><body><h1>Loaded list</h1><ul>'
    + Array.from({ length: 12 }, (_, index) => `<li><a href="/page-${index}.html">Page ${index}</a></li>`).join('')
    + '</ul></body></html>'
  let polls = 0
  const activity = { seq: 1, lastActivity: Date.now(), pending: new Map([['fetch https://api.example.invalid/tree', 1]]) }
  const page = {
    url: () => origin + '/classicshell',
    content: async () => polls >= 5 ? renderedHtml : shellHtml,
    evaluate: async (fn) => {
      if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok-fetch', href: origin + '/classicshell', readyState: 'complete' }
      if (fn?.name === 'extractControlsInPage') return { title: 'Index', docToken: 'tok-fetch', href: origin + '/classicshell', readyState: 'complete', controls: [] }
      return undefined
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {
      polls += 1
      if (polls >= 5) {
        activity.pending.clear()
        activity.lastActivity = Date.now()
      }
    },
  }
  const session = { page, activity, blocked: { reason: undefined, code: undefined }, async close() {} }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: shellHtml, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({
    allowPrivateAddresses: true,
    actionSettleMs: 0,
    renderSettleMs: 100,
    browserTimeoutMs: 5000,
  }), { browser: fakeBrowser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/classicshell', mode: 'auto' })
  assert.match(opened, /Detected a likely JavaScript shell/)
  assert.match(opened, /Loaded list/)
  assert.ok(polls >= 5, `expected pending fetch activity to extend the wait, got ${polls}`)
})

test('auto shell wait still fails within browserTimeoutMs when network activity never resolves', async t => {
  const origin = await htmlFixture(t)
  const shellHtml = '<html><head><title>Index</title></head><body><div>Loading</div>'
    + '<script src="/js/a.js"></script><script src="/js/b.js"></script></body></html>'
  let polls = 0
  const activity = { seq: 1, lastActivity: Date.now(), pending: new Map([['fetch https://api.example.invalid/tree', 1]]) }
  const page = {
    url: () => origin + '/classicshell',
    content: async () => shellHtml,
    evaluate: async (fn) => {
      if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok-stuck', href: origin + '/classicshell', readyState: 'complete' }
      if (fn?.name === 'extractControlsInPage') return { title: 'Index', docToken: 'tok-stuck', href: origin + '/classicshell', readyState: 'complete', controls: [] }
      return undefined
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => { polls += 1 },
  }
  const session = { page, activity, blocked: { reason: undefined, code: undefined }, async close() {} }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: shellHtml, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({
    allowPrivateAddresses: true,
    actionSettleMs: 0,
    renderSettleMs: 100,
    browserTimeoutMs: 400,
  }), { browser: fakeBrowser })
  t.after(() => runtime.dispose())
  await assert.rejects(
    runtime.execute(undefined, { action: 'open', url: origin + '/classicshell', mode: 'auto' }),
    /unresolved JavaScript shell \(HTTP 200\); browser render did not add visible content/,
  )
  assert.ok(polls >= 1 && polls <= 6, `expected a bounded wait, got ${polls} polls`)
})

test('late content in the first snapshot is not accompanied by an unrendered-shell warning', async t => {
  const origin = await htmlFixture(t)
  const shellHtml = '<html><head><title>Index</title></head><body><div>Loading</div>'
    + '<script src="/js/a.js"></script><script src="/js/b.js"></script></body></html>'
  const renderedHtml = '<html><head><title>Index</title></head><body><h1>Loaded late</h1>'
    + '<p>' + 'rendered content '.repeat(20) + '</p></body></html>'
  let contentCalls = 0
  const page = {
    url: () => origin + '/classicshell',
    content: async () => {
      contentCalls += 1
      return contentCalls <= 2 ? shellHtml : renderedHtml
    },
    evaluate: async (fn) => {
      if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok-late', href: origin + '/classicshell', readyState: 'complete' }
      if (fn?.name === 'extractControlsInPage') return { title: 'Index', docToken: 'tok-late', href: origin + '/classicshell', readyState: 'complete', controls: [] }
      return undefined
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
  }
  const session = { page, activity: { seq: 1, lastActivity: Date.now(), pending: new Map() }, blocked: { reason: undefined, code: undefined }, async close() {} }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: shellHtml, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0, renderSettleMs: 100 }), { browser: fakeBrowser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/classicshell', mode: 'auto' })
  assert.match(opened, /Loaded late/)
  assert.doesNotMatch(opened, /still looks like an unrendered JavaScript shell/)
})

test('HTTP HTML caps strip a large script head instead of hiding the body', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig({ maxBodyChars: 300 }), {})
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/scripthead', mode: 'http' })
  assert.match(opened, /\(http, HTTP 200\)/)
  assert.doesNotMatch(opened, /\(truncated\)/)
  assert.match(opened, /Visible main/)
  const id = docIdFrom(opened)
  const range = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 20 })
  assert.match(range, /Body survives/)
})

test('HTTP conversion caps source HTML at maxHtmlChars before applying maxBodyChars to the document', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig({ maxBodyChars: 400, maxHtmlChars: 2000 }), {})
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/padding', mode: 'http' })
  assert.doesNotMatch(opened, /\(truncated\)/)
  const id = docIdFrom(opened)
  const range = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 5 })
  assert.match(range, /TAILMARKER/)

  const htmlCapped = new WebRunRuntime(ctx, localConfig({ maxHtmlChars: 500, maxBodyChars: 100000 }), {})
  t.after(() => htmlCapped.dispose())
  const byHtml = await htmlCapped.execute(undefined, { action: 'open', url: origin + '/verylong', mode: 'http' })
  assert.match(byHtml, /\(truncated\)/)
  assert.match(byHtml, /Truncation: .*maxHtmlChars/)
  assert.match(byHtml, /plugin configuration/)
  assert.match(byHtml, /Live browser snapshots use the same maxHtmlChars cap/)
  assert.doesNotMatch(byHtml, /reopen with mode: "browser"/)

  const bodyCapped = new WebRunRuntime(ctx, localConfig({ maxHtmlChars: 400000, maxBodyChars: 50 }), {})
  t.after(() => bodyCapped.dispose())
  const byBody = await bodyCapped.execute(undefined, { action: 'open', url: origin + '/verylong', mode: 'http' })
  assert.match(byBody, /Truncation: .*maxBodyChars/)
  const bodyId = docIdFrom(byBody)
  const missing = await bodyCapped.execute(undefined, { action: 'find', doc_id: bodyId, pattern: 'Second' })
  assert.match(missing, /No matches/)
  assert.match(missing, /Truncation: .*maxBodyChars/)
})

test('streamed text reports the actual byte and character limits across document actions', async t => {
  const url = 'https://192.0.2.1/stream'
  const body = `body\n${'x'.repeat(100)}TARGET`
  for (const [maxResponseBytes, maxBodyChars] of [[20, 200], [200, 20], [40, 20]]) {
    const runtime = new WebRunRuntime(ctx, Config({ maxResponseBytes, maxBodyChars }))
    t.after(() => runtime.dispose())
    // Real HTTP decoder, stream limits and document construction, no Content-Length.
    runtime.http.send = async () => new Response(body, { headers: { 'content-type': 'text/plain' } })
    const open = await runtime.execute(undefined, { action: 'open', url, mode: 'http' })
    const doc_id = docIdFrom(open)
    const find = await runtime.execute(undefined, { action: 'find', doc_id, pattern: 'TARGET' })
    assert.match(find, /No matches/)
    for (const output of [open, find, await runtime.execute(undefined, { action: 'read_range', doc_id }),
      await runtime.execute(undefined, { action: 'outline', doc_id })]) {
      assert.match(output, /Truncation: .*Later content is unavailable/)
      assert.equal(output.includes('maxResponseBytes'), maxResponseBytes < body.length)
      assert.equal(output.includes('maxBodyChars'), maxBodyChars < Math.min(body.length, maxResponseBytes))
      assert.doesNotMatch(output, /maxHtmlChars/)
    }
  }
})

test('explicit read_range end beyond the document reports the document end instead of truncation', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig(), {})
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/article', mode: 'http' })
  const id = docIdFrom(opened)
  const range = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 999 })
  assert.match(range, /Reached the end of the document at line \d+; requested end 999 is beyond/)
  assert.doesNotMatch(range, /Range truncated/)

  const clippedRuntime = new WebRunRuntime(ctx, localConfig({ maxRangeLines: 5 }), {})
  t.after(() => clippedRuntime.dispose())
  const many = await clippedRuntime.execute(undefined, { action: 'open', url: origin + '/many', mode: 'http' })
  const manyId = docIdFrom(many)
  const clipped = await clippedRuntime.execute(undefined, { action: 'read_range', doc_id: manyId, start: 1, end: 50 })
  assert.match(clipped, /Range truncated at line 5; continue with start=6\./)
})

test('auto mode reports a live-session capacity error without claiming an unresolved shell', async t => {
  const origin = await htmlFixture(t)
  const browser = {
    async openLive() {
      return { ok: false, reason: 'maximum of 4 live browser pages is open; close one with action "close" before opening another' }
    },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  await assert.rejects(
    runtime.execute(undefined, { action: 'open', url: origin + '/shell', mode: 'auto' }),
    error => /web_run browser failed: maximum of 4 live browser pages is open/.test(error.message)
      && !/unresolved JavaScript shell/.test(error.message),
  )
})

test('browser snapshots recover when a client-side navigation replaces the document', async t => {
  let currentUrl = 'http://127.0.0.1/old'
  let html = '<html><head><title>Old shell</title></head><body><div id="app">loading</div><script src="/app.js"></script></body></html>'
  let snapshotCalls = 0
  let outlineRace = false
  const session = {
    page: {
      url() { return currentUrl },
      async content() { return html },
      async evaluate() {
        snapshotCalls += 1
        if (snapshotCalls === 1) {
          currentUrl = 'http://127.0.0.1/new'
          throw new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation')
        }
        if (outlineRace) {
          outlineRace = false
          currentUrl = 'http://127.0.0.1/newer'
          html = '<html><head><title>Newer page</title></head><body><h1>Second navigation</h1></body></html>'
          throw new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation')
        }
        if (currentUrl.endsWith('/newer')) return { title: 'Newer page', controls: [] }
        return { title: 'Final page', controls: [{ ref: 1, tag: 'button', label: 'Go' }] }
      },
      async waitForLoadState() {},
      async waitForTimeout() {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() {},
  }
  const browser = {
    async openLive(url) {
      return { ok: true, status: 200, url, headers: {}, html, truncated: false, timedOut: false, session }
    },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig({ maxLiveSessions: 1 }), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/old', mode: 'browser' })
  assert.match(opened, /http:\/\/127\.0\.0\.1\/new\b/)
  assert.match(opened, /Title: Final page/)
  assert.match(opened, /\[1\] button "Go"/)
  const id = docIdFrom(opened)
  outlineRace = true
  const outline = await runtime.execute(undefined, { action: 'outline', doc_id: id })
  assert.match(outline, /http:\/\/127\.0\.0\.1\/newer\b/)
  assert.match(outline, /Title: Newer page/)
  assert.match(outline, /Second navigation/)
})

test('response_length scales output budgets without exceeding configured ceilings', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig(), {})
  t.after(() => runtime.dispose())

  const shortOpen = await runtime.execute(undefined, { action: 'open', url: origin + '/many', mode: 'http' })
  assert.doesNotMatch(shortOpen, /Outline:|Links:/)
  assert.match(shortOpen, /More: read_range start=7/)
  const id = docIdFrom(shortOpen)
  const firstPage = await runtime.execute(undefined, { action: 'outline', doc_id: id })
  assert.match(firstPage, /More: outline start=9/)
  assert.doesNotMatch(firstPage, /Heading 9|Link 9/)
  const nextPage = await runtime.execute(undefined, { action: 'outline', doc_id: id, start: 9 })
  assert.match(nextPage, /Heading 9/)
  assert.match(nextPage, /Link 9/)
  assert.doesNotMatch(nextPage, /Heading 8|Link 8/)

  const longOpen = await runtime.execute(undefined, { action: 'open', url: origin + '/many', mode: 'http', response_length: 'long' })
  assert.match(longOpen, /More: read_range start=13/)
  const longOutline = await runtime.execute(undefined, { action: 'outline', doc_id: id, response_length: 'long' })
  assert.match(longOutline, /Heading 30/)
  assert.match(longOutline, /Link 30/)
  assert.doesNotMatch(longOutline, /More: outline/)

  const shortFind = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'Heading', response_length: 'short' })
  assert.match(shortFind, /20 more matching lines; find start=41/)
  const longFind = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'Heading', response_length: 'long' })
  assert.match(longFind, /10 more matching lines; find start=81/)
  const remaining = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'Heading', start: 81 })
  assert.match(remaining, /L81: ## Heading 21/)
  assert.match(remaining, /L117: ## Heading 30/)
  assert.doesNotMatch(remaining, /Heading 20|more matching lines/)

  const longRead = await runtime.execute(undefined, { action: 'read_range', doc_id: id, response_length: 'long' })
  const shortRead = await runtime.execute(undefined, { action: 'read_range', doc_id: id, response_length: 'short' })
  assert.ok(shortRead.length < longRead.length)
  assert.match(shortRead, /Read doc_id=d[0-9a-z]+-\d+ lines 1-30 of 119/)
  assert.match(shortRead, /More: read_range start=31/)
  assert.match(longRead, /\n## Heading 1\n\nParagraph 1/)

  await assert.rejects(
    runtime.execute(undefined, { action: 'outline', doc_id: id, response_length: 'huge' }),
    /response_length must be one of short, medium, long/,
  )
  await assert.rejects(
    runtime.execute(undefined, { action: 'outline', doc_id: id, response_length: null }),
    /response_length must be one of short, medium, long/,
  )
  const outlineWithPlaceholder = await runtime.execute(undefined, { action: 'outline', doc_id: id, lineno: 2 })
  assert.match(outlineWithPlaceholder, /Heading 1/)

  const mediumOutline = await runtime.execute(undefined, { action: 'outline', doc_id: id, response_length: 'medium' })
  assert.match(mediumOutline, /More: outline start=19/)

  const fenced = new WebRunRuntime(ctx, localConfig({
    maxOutlineItems: 6,
    maxLinks: 5,
    maxControls: 3,
    maxRangeLines: 4,
    maxRangeChars: 500,
    maxFindMatches: 3,
    findContextChars: 20,
    openPreviewLines: 3,
    openPreviewChars: 100,
  }), {})
  t.after(() => fenced.dispose())
  const capped = await fenced.execute(undefined, { action: 'open', url: origin + '/many', mode: 'http', response_length: 'long' })
  assert.match(capped, /More: read_range start=4/)
  const cappedId = docIdFrom(capped)
  const cappedFind = await fenced.execute(undefined, { action: 'find', doc_id: cappedId, pattern: 'Heading', response_length: 'long' })
  assert.match(cappedFind, /27 more matching lines; find start=13/)
  for (const response_length of ['short', 'medium', 'long']) {
    const outline = await fenced.execute(undefined, { action: 'outline', doc_id: cappedId, response_length })
    assert.match(outline, /More: outline start=6/)
    assert.doesNotMatch(outline, /Heading 6|Link 6/)
  }
})

test('open retains the document when the requested preview is past the end', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig(), {})
  t.after(() => runtime.dispose())

  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/many', mode: 'http', lineno: 23 })
  assert.match(opened, /Preview:/)
  assert.match(opened, /23  Paragraph 6/)
  assert.doesNotMatch(opened, /20  /)

  const full = await runtime.execute(undefined, { action: 'open', url: origin + '/many', mode: 'http' })
  const lines = Number(/Size: (\d+) lines/.exec(full)[1])
  const past = await runtime.execute(undefined, { action: 'open', url: origin + '/many', mode: 'http', lineno: lines + 1 })
  assert.match(past, /past end; showing line 119/)
  assert.match(past, /Paragraph 30/)
  assert.match(await runtime.execute(undefined, { action: 'find', doc_id: docIdFrom(past), pattern: 'Paragraph 1 ' }), /L3:/)
  const placeholder = await runtime.execute(undefined, { action: 'open', url: origin + '/many', mode: 'http', lineno: 0 })
  assert.match(placeholder, /doc_id=d[0-9a-z]+-\d+ \(http, HTTP 200\)/)
  assert.match(placeholder, /Preview:/)
  await assert.rejects(
    runtime.execute(undefined, { action: 'open', url: origin + '/many', mode: 'http', lineno: -1 }),
    /lineno must be a positive line number/,
  )
  assert.equal(runtime.anonymous.docs.size, 4)

  const empty = await runtime.execute(undefined, { action: 'open', url: origin + '/empty', mode: 'http' })
  assert.match(empty, /empty document/)
  const emptyAnchor = await runtime.execute(undefined, { action: 'open', url: origin + '/empty', mode: 'http', lineno: 1 })
  assert.match(emptyAnchor, /empty document.*browser/)
  assert.ok(docIdFrom(emptyAnchor))
})

test('registered web_run accepts sparse and placeholder calls but rejects invalid integer types', async t => {
  const origin = await htmlFixture(t)
  const fake = liveBrowserFixture()
  t.mock.method(BrowserTier.prototype, 'openLive', fake.tier.openLive)
  let tool
  apply({
    tools: { register(definition) { tool = definition } },
    effect(factory) { t.after(factory().next().value) },
  }, localConfig())
  assert.deepEqual(tool.parameters.required, ['action'])
  const call = args => tool.execute(args, {})
  const placeholders = {
    amount: 0,
    case_sensitive: false,
    char_offset: 0,
    direction: 'down',
    doc_id: '',
    end: 0,
    key: '',
    label: '',
    lineno: 0,
    max_matches: 0,
    mode: 'auto',
    pattern: '',
    ref: 0,
    response_length: 'short',
    selector: '',
    start: 1,
    submit: false,
    text: '',
    url: '',
  }
  const opened = await call({ action: 'open', url: origin + '/article' })
  const id = docIdFrom(opened)
  const outline = await call({ ...placeholders, action: 'outline', doc_id: id })
  assert.match(outline, /Main title/)
  const found = await call({
    ...placeholders,
    action: 'find',
    doc_id: id,
    pattern: 'needle',
    max_matches: 3,
  })
  assert.match(found, /Found 1 match/)
  const read = { action: 'read_range', doc_id: id, end: 8 }
  const range = await call(read)
  assert.match(range, /Read doc_id=d[0-9a-z]+-\d+ lines 1-8/)
  assert.equal(await call({ ...placeholders, ...read, start: 0 }), range)
  for (const start of ['1', null]) {
    await assert.rejects(call({ ...read, start }), { name: 'ToolArgsError', message: /start.*integer/ })
  }
  const closed = await call({ ...placeholders, action: 'close', doc_id: id })
  assert.match(closed, /Closed doc_id=/)

  const browserOpen = await call({
    ...placeholders,
    action: 'open',
    mode: 'browser',
    url: origin + '/app',
    lineno: 1,
  })
  const browserId = docIdFrom(browserOpen)
  const clicked = await call({
    ...placeholders,
    action: 'click',
    doc_id: browserId,
    label: 'Go',
  })
  assert.match(clicked, /Action click completed/)
  const scrolled = await call({
    ...placeholders,
    action: 'scroll',
    doc_id: browserId,
    direction: 'down',
    amount: 0,
  })
  assert.match(scrolled, /Action scroll completed/)
  assert.match(scrolled, /Scroll position: x=0, y=600 \(page 1280x3000, viewport 1280x720\)/)
  assert.deepEqual(fake.record.scrolls.at(-1), [{ direction: 'down', amount: 600 }])
})

test('find and read_range respect exact character ceilings with usable continuation', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig({ findContextChars: 5, maxRangeChars: 2000, actionSettleMs: 0 }), {})
  t.after(() => runtime.dispose())

  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/verylong', mode: 'http' })
  const id = docIdFrom(opened)

  const found = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'AAAA', response_length: 'long' })
  const snippet = /L\d+: (.*?)(?: \(\d+ matches\))?$/m.exec(found)[1]
  assert.ok(snippet.length <= 5, `snippet length ${snippet.length}: ${snippet}`)

  const range = await runtime.execute(undefined, { action: 'read_range', doc_id: id, response_length: 'short' })
  const reported = Number(/(\d+) chars\)/.exec(range)[1])
  assert.ok(reported <= 2000, `reported chars ${reported}`)
  assert.match(range, /More: read_range start=2/)
  assert.doesNotMatch(range, /char_offset=0/)

  const tiny = new WebRunRuntime(ctx, localConfig({ maxRangeChars: 2 }), {})
  t.after(() => tiny.dispose())
  const tinyOpened = await tiny.execute(undefined, { action: 'open', url: origin + '/verylong', mode: 'http' })
  await assert.rejects(
    tiny.execute(undefined, { action: 'read_range', doc_id: docIdFrom(tinyOpened), end: 1, response_length: 'long' }),
    /read_range character budget \(2\) is too small/,
  )
})

test('deep matches give a UTF-16 read cursor independent of the next matching line', async t => {
  const url = 'https://192.0.2.1/long'
  const prefix = 'start: ' + 'a\\_b'.repeat(2300) + '📘'.repeat(21) + 'x'
  const body = `Summary\n${prefix}web\\_run${'y'.repeat(120)}answer=42 web_run\nweb_run`
  let requests = 0
  const http = { async fetch() { requests++; return { url, statusCode: 200, kind: 'text', body } } }
  const runtime = new WebRunRuntime(ctx, Config({}), { http })
  t.after(() => runtime.dispose())
  const pattern = 'web_run'
  const open = await runtime.execute(undefined, { action: 'open', url, pattern, max_matches: 1 })
  const doc_id = docIdFrom(open)
  const found = await runtime.execute(undefined, { action: 'find', doc_id, pattern, max_matches: 1 })
  for (const output of [open, found]) {
    assert.ok(output.isWellFormed())
    assert.match(output, /Found 3 matches in 2 lines:/)
    assert.match(output, /L2: .*web\\_run.* \(2 matches\)/)
    assert.ok(output.includes(`Context: read_range start=2 char_offset=${prefix.length}`))
    assert.doesNotMatch(output, /answer=42/)
    assert.match(output, /1 more matching line; find start=3/)
  }
  const [, line, offset] = /read_range start=(\d+) char_offset=(\d+)/.exec(found)
  const range = await runtime.execute(undefined, { action: 'read_range', doc_id, start: +line, char_offset: +offset })
  assert.match(range, /2: web\\_run.*answer=42/)
  const next = await runtime.execute(undefined, { action: 'find', doc_id, pattern, start: 3 })
  assert.match(next, /L3: web_run/)
  assert.doesNotMatch(next, /char_offset|find start=/)
  const near = await runtime.execute(undefined, { action: 'find', doc_id, pattern: 'a_b' })
  assert.doesNotMatch(near, /char_offset/)
  assert.equal(requests, 1)
})

test('preview and read_range offsets resume directly through subsequent lines', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig())
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/verylong' })
  const doc_id = docIdFrom(opened)
  const offset = Number(/start=1 char_offset=(\d+)/.exec(opened)[1])
  assert.equal(offset, /1  (A+)…/.exec(opened)[1].length)
  for (const end of [undefined, 3]) {
    const next = await runtime.execute(undefined, { action: 'read_range', doc_id, start: 1, char_offset: offset, end })
    assert.match(next, /3: Second line/)
    assert.equal(offset + /1: (A+)/.exec(next)[1].length, 1997)
  }
})

test('preview and range cursors do not split a surrogate pair', async t => {
  const url = 'https://192.0.2.1/text'
  const body = 'ABC📘DEF📘more'
  const http = { async fetch() { return { url, statusCode: 200, kind: 'text', body } } }
  const runtime = new WebRunRuntime(ctx, Config({ openPreviewChars: 8, maxRangeChars: 8 }), { http })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url })
  assert.match(opened, /ABC…\nMore: read_range start=1 char_offset=3/)
  const doc_id = docIdFrom(opened)
  const first = await runtime.execute(undefined, { action: 'read_range', doc_id })
  assert.match(first, /ABC…\nMore: read_range start=1 char_offset=3/)
  const rest = await runtime.execute(undefined, { action: 'read_range', doc_id, char_offset: 3 })
  assert.match(rest, /📘DE…/)
})

test('long reading returns complete lines and resumes at the first omitted one', async t => {
  const url = 'https://192.0.2.1/manual'
  const body = 'First line\nNext line\nThird line'
  const http = { async fetch() { return { url, statusCode: 200, kind: 'text', body } } }
  const runtime = new WebRunRuntime(ctx, Config({ maxRangeChars: 16 }), { http })
  t.after(() => runtime.dispose())
  const doc_id = docIdFrom(await runtime.execute(undefined, { action: 'open', url }))
  const args = { action: 'read_range', doc_id, response_length: 'long' }
  const first = await runtime.execute(undefined, args)
  assert.match(first, /\nFirst line\nMore: read_range start=2/)
  assert.doesNotMatch(first, /Next|char_offset/)
  const second = await runtime.execute(undefined, { ...args, start: 2 })
  assert.match(second, /\nNext line\nMore: read_range start=3/)
})

test('automatic eviction skips a document while a live operation holds it', async t => {
  const fake = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig({ maxDocuments: 1 }), { browser: fake.tier })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  const doc = runtime.anonymous.docs.get(docIdFrom(opened))
  await runtime.withDocLock(doc, undefined, async () => {
    doc.lastAccess = 0
    await runtime.sweepAll()
    await assert.rejects(runtime.storeDoc(undefined, {}), /documents are busy/)
    assert.equal(fake.record.closes, 0)
  })
  await runtime.storeDoc(undefined, {})
  assert.equal(fake.record.closes, 1)
})

test('a browser preview past the end still returns a usable live page and respects LRU', async t => {
  const origin = await htmlFixture(t)
  const fake = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig({ maxDocuments: 1 }), { browser: fake.tier })
  t.after(() => runtime.dispose())
  const first = await runtime.execute(undefined, { action: 'open', url: origin + '/app', mode: 'browser' })
  const id = docIdFrom(first)
  const second = await runtime.execute(undefined, { action: 'open', url: origin + '/app?2', mode: 'browser', lineno: 999 })
  assert.match(second, /lineno 999 past end/)
  assert.equal(fake.record.closes, 1)
  assert.equal(runtime.anonymous.docs.size, 1)
  assert.notEqual(docIdFrom(second), id)
  const stillLive = await runtime.execute(undefined, { action: 'click', doc_id: docIdFrom(second), ref: 1 })
  assert.match(stillLive, /Action click completed/)
})

test('browser action output reports control and heading changes', async t => {
  const origin = await htmlFixture(t)
  const fake = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser: fake.tier })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/app', mode: 'browser' })
  const id = docIdFrom(opened)

  const clicked = await runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 })
  assert.match(clicked, /Heading changes:/)
  assert.match(clicked, /Clicked title/)
  assert.match(clicked, /Content changed: \d+ lines, \d+ chars \(was \d+ lines, \d+ chars\)/)
  assert.match(clicked, /Controls: unchanged/)
  assert.doesNotMatch(clicked, /call outline/)
  assert.doesNotMatch(clicked, /Use only refs shown/)
  assert.doesNotMatch(clicked, /Controls:\n\[1\] button "Go"/)

  const typed = await runtime.execute(undefined, { action: 'type', doc_id: id, ref: 2, text: 'hello' })
  assert.match(typed, /Control changes/)
  assert.match(typed, /~ \[2\] input \(text\) "Search" value="hello"/)
})

test('browser action deltas detect reordered identical controls and duplicate heading removal', async t => {
  let state = '<html><head><title>Dup</title></head><body><h2>Dup</h2><p>x</p><h2>Dup</h2><button>Choose</button><button>Choose</button></body></html>'
  let reordered = false
  const controls = () => reordered
    ? [{ ref: 2, uid: 'c2', tag: 'button', label: 'Choose' }, { ref: 1, uid: 'c1', tag: 'button', label: 'Choose' }]
    : [{ ref: 1, uid: 'c1', tag: 'button', label: 'Choose' }, { ref: 2, uid: 'c2', tag: 'button', label: 'Choose' }]
  const session = {
    page: {
      url: () => 'http://127.0.0.1/app',
      content: async () => state,
      evaluate: async (fn) => {
        if (fn?.name === 'extractControlsInPage') return { title: 'Dup', controls: controls(), readyState: 'complete' }
        return undefined
      },
      evaluateHandle: refHandle,
      locator: () => ({
        first() { return this },
        async count() { return 1 },
        async click() {
          reordered = true
          state = '<html><head><title>Dup</title></head><body><h2>Dup</h2><p>x</p><button>Choose</button><button>Choose</button></body></html>'
        },
        async fill() {},
        async press() {},
      }),
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() {},
  }
  const browser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: state, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  const id = docIdFrom(opened)
  const clicked = await runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 })
  assert.match(clicked, /Heading changes:/)
  assert.match(clicked, /- ## Dup/)
  assert.doesNotMatch(clicked, /Controls: unchanged/)
  assert.match(clicked, /Controls reordered; see outline/)
  assert.doesNotMatch(clicked, /->|^[+-] \[/m)
  assert.doesNotMatch(clicked, /call outline/)
})

test('browser action deltas pair rebuilt controls and report same-size body changes', async t => {
  let state = '<html><head><title>Dup</title></head><body><h1>Alpha</h1><a href="/page?p=1">First</a><button>Go</button></body></html>'
  let generation = 0
  const controls = () => {
    const suffix = generation === 0 ? 'a' : 'b'
    const anchor = generation === 0
      ? { ref: 1, uid: `g${suffix}1`, tag: 'a', label: 'First', href: 'http://127.0.0.1/page?p=1' }
      : { ref: 1, uid: `g${suffix}1`, tag: 'a', type: 'button', label: 'First', href: 'http://127.0.0.1/page?p=1' }
    return [anchor, { ref: 2, uid: `g${suffix}2`, tag: 'button', label: 'Go' }]
  }
  const session = {
    page: {
      url: () => 'http://127.0.0.1/app',
      content: async () => state,
      evaluate: async (fn) => {
        if (fn?.name === 'extractControlsInPage') return { title: 'Dup', controls: controls(), readyState: 'complete' }
        return undefined
      },
      evaluateHandle: refHandle,
      locator: () => ({
        first() { return this },
        async count() { return 1 },
        async click() {
          generation = 1
          state = '<html><head><title>Dup</title></head><body><h1>Bravo</h1><a href="/page?p=1">First</a><button>Go</button></body></html>'
        },
        async fill() {},
        async press() {},
      }),
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() {},
  }
  const browser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: state, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  const id = docIdFrom(opened)
  const clicked = await runtime.execute(undefined, { action: 'click', doc_id: id, ref: 2 })
  assert.match(clicked, /Content changed: \d+ lines, \d+ chars \(was \d+ lines, \d+ chars\)/)
  assert.match(clicked, /Controls: unchanged/)
  assert.doesNotMatch(clicked, /^[+-] \[/m)
})

test('browser action deltas bound large change lists and point to outline', async t => {
  let changed = false
  const makeControls = (prefix) => Array.from({ length: 40 }, (_, index) => ({
    ref: index + 1,
    uid: `c${index + 1}`,
    tag: 'button',
    label: `${prefix}${index + 1}`,
  }))
  const makeHtml = (prefix) => {
    const headings = Array.from({ length: 30 }, (_, index) => `<h2>${prefix}${index + 1}</h2>`).join('')
    return `<html><head><title>Many</title></head><body>${headings}</body></html>`
  }
  let state = makeHtml('Old')
  const session = {
    page: {
      url: () => 'http://127.0.0.1/app',
      content: async () => state,
      evaluate: async (fn) => {
        if (fn?.name === 'extractControlsInPage') return { title: 'Many', controls: changed ? makeControls('New') : makeControls('Old'), readyState: 'complete' }
        return undefined
      },
      evaluateHandle: refHandle,
      locator: () => ({
        first() { return this },
        async count() { return 1 },
        async click() { changed = true; state = makeHtml('New') },
        async fill() {},
        async press() {},
      }),
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() {},
  }
  const browser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: state, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  const id = docIdFrom(opened)
  const clicked = await runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 })
  assert.match(clicked, /more heading changes; see outline/)
  assert.match(clicked, /more control changes; see outline/)
  assert.ok(clicked.length < 5000, `delta output too large: ${clicked.length}`)
  assert.doesNotMatch(clicked, /\+ ## New30/)
})

test('browser open rejects a snapshot whose URL keeps changing and closes the page', async t => {
  let flip = false
  let closed = 0
  const session = {
    page: {
      url: () => { flip = !flip; return flip ? 'http://127.0.0.1/a' : 'http://127.0.0.1/b' },
      content: async () => '<html><head><title>Page</title></head><body><h1>Body</h1></body></html>',
      evaluate: async (fn) => fn?.name === 'extractControlsInPage' ? { title: 'Page', controls: [], readyState: 'complete' } : undefined,
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() { closed += 1 },
  }
  const browser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: '', truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  await assert.rejects(
    runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/a', mode: 'browser' }),
    /kept navigating while taking a snapshot/,
  )
  assert.equal(closed, 1)
  assert.equal(runtime.anonymous.docs.size, 0)
  await assert.rejects(
    runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/a', mode: 'browser', lineno: 99 }),
    /kept navigating while taking a snapshot/,
  )
})

test('reloading a same-URL page with a new document token does not report unchanged controls', async t => {
  let token = 'doc1'
  let state = '<html><head><title>Rows</title></head><body><p>Alpha</p><p>Beta</p></body></html>'
  const session = {
    page: {
      url: () => 'http://127.0.0.1/app',
      content: async () => state,
      evaluate: async (fn) => {
        if (fn?.name === 'extractControlsInPage') {
          return {
            title: 'Rows',
            docToken: token,
            href: 'http://127.0.0.1/app',
            readyState: 'complete',
            controls: [
              { ref: 1, uid: `${token}:c1`, tag: 'button', label: 'Choose' },
              { ref: 2, uid: `${token}:c2`, tag: 'button', label: 'Choose' },
            ],
          }
        }
        if (fn?.name === 'readDocumentMarkerInPage') return { token, href: 'http://127.0.0.1/app', readyState: 'complete' }
        return undefined
      },
      async reload() {
        token = 'doc2'
        state = '<html><head><title>Rows</title></head><body><p>Gamma</p><p>Delta</p></body></html>'
      },
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() {},
  }
  const browser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: state, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  const id = docIdFrom(opened)
  const reloaded = await runtime.execute(undefined, { action: 'reload', doc_id: id })
  assert.match(reloaded, /Controls:/)
  assert.match(reloaded, /button "Choose" — \[1\] \[2\]/)
  assert.match(reloaded, /New page; use fresh refs/)
  assert.doesNotMatch(reloaded, /Controls: unchanged/)
})

test('same-URL document replacement during snapshot extraction is retried or rejected', async t => {
  let token = 'doc1'
  let extraction = 0
  let state = '<html><head><title>Title 1</title></head><body><h1>Body 1</h1></body></html>'
  const session = {
    nav: { seq: 1, response: null, status: 200, headers: {}, pending: Promise.resolve() },
    page: {
      url: () => 'http://127.0.0.1/app',
      content: async () => state,
      evaluate: async (fn) => {
        if (fn?.name === 'readDocumentMarkerInPage') return { token, href: 'http://127.0.0.1/app', readyState: 'complete' }
        if (fn?.name === 'extractControlsInPage') {
          extraction += 1
          // First snapshot after click: replace the document mid-extraction.
          if (extraction === 2) {
            token = 'doc2'
            session.nav.seq = 2
            state = '<html><head><title>Title 2</title></head><body><h1>Body 2</h1></body></html>'
          }
          if (token === 'doc2') {
            return { title: 'Title 2', docToken: 'doc2', href: 'http://127.0.0.1/app', readyState: 'complete', controls: [{ ref: 1, uid: 'doc2:c1', tag: 'button', label: 'Button 2' }] }
          }
          return { title: 'Title 1', docToken: 'doc1', href: 'http://127.0.0.1/app', readyState: 'complete', controls: [{ ref: 1, uid: 'doc1:c1', tag: 'button', label: 'Button 1' }] }
        }
        return undefined
      },
      evaluateHandle: refHandle,
      locator: () => ({
        first() { return this },
        async count() { return 1 },
        async click() {},
        async fill() {},
        async press() {},
      }),
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() {},
  }
  const browser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: state, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  const id = docIdFrom(opened)
  const clicked = await runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 })
  assert.match(clicked, /Title 2/)
  assert.match(clicked, /Body 2/)
  assert.doesNotMatch(clicked, /Body 1(?![^]*Body 2)/)
  assert.match(clicked, /Button 2/)
})

test('stable pages with text-fragment directives are accepted as coherent snapshots', async t => {
  const driverUrl = 'http://127.0.0.1/app#:~:text=Alpha'
  const markerUrl = 'http://127.0.0.1/app'
  const session = {
    nav: { seq: 1, response: null, status: 200, headers: {}, pending: Promise.resolve() },
    page: {
      url: () => driverUrl,
      content: async () => '<html><head><title>Directive</title></head><body><p>Alpha</p></body></html>',
      evaluate: async (fn) => {
        if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok1', href: markerUrl, readyState: 'complete' }
        if (fn?.name === 'extractControlsInPage') return { title: 'Directive', docToken: 'tok1', href: markerUrl, readyState: 'complete', controls: [] }
        return undefined
      },
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() {},
  }
  const browser = {
    async openLive(url) { return { ok: true, status: 200, url: driverUrl, headers: {}, html: '', truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: driverUrl, mode: 'browser' })
  assert.match(opened, /Title: Directive/)
  assert.match(opened, /Alpha/)
})

test('browser lookup exposes only the matching row refs; paged outlines keep every ref actionable', async t => {
  const url = 'https://192.0.2.1/records'
  const runtime = new WebRunRuntime(ctx, Config({ actionSettleMs: 0 }), { browser: offlineBrowser })
  t.after(() => runtime.dispose())
  const open = await runtime.execute(undefined, { action: 'open', mode: 'browser', url, pattern: 'item-4' })
  assert.match(open, /Columns .*\|Key\|Price\|Actions\|/)
  assert.match(open, /item-4\|\$48/)
  assert.match(open, /\[7\] Edit \[8\] View$/)
  assert.doesNotMatch(open, /For controls|Controls:|More controls|Preview:|link "Edit"|\[5\]/)
  const doc_id = docIdFrom(open)
  const find = pattern => runtime.execute(undefined, { action: 'find', doc_id, pattern })
  assert.match(await find('item-4'), /\[7\] Edit \[8\] View$/)
  for (const pattern of ['item-1', 'item-8', 'item-11', '$48', 'item-']) {
    assert.match(await find(pattern), /For controls: outline/, pattern)
  }
  const first = await runtime.execute(undefined, { action: 'outline', doc_id })
  assert.equal(first.match(/link "Edit"/g).length, 1)
  assert.equal(first.match(/link "View"/g).length, 1)
  assert.match(first, /link "Edit" .*\[7\] "item-4"/)
  assert.match(first, /More: outline start=16/)
  const rest = await runtime.execute(undefined, { action: 'outline', doc_id, start: 16 })
  assert.match(rest, /link "View" .*\[16\] "item-8"/)
  assert.doesNotMatch(rest, /More: outline/)
  assert.match(await find('item-4'), /For controls: outline/)
  assert.match(await find('item-11'), /\[21\] Edit \[22\] View$/)
  const refs = [...(first + rest).matchAll(/\[(\d+)\]/g)].map(match => Number(match[1]))
  assert.deepEqual(refs.sort((a, b) => a - b), Array.from({ length: 24 }, (_, i) => i + 1))
  const last = await runtime.execute(undefined, { action: 'outline', doc_id, start: 24 })
  assert.match(last, /\[24\] link "View" .*row "item-12"/)
  const clicked = await runtime.execute(undefined, { action: 'click', doc_id, ref: 7 })
  assert.match(clicked, /Edit: item-4/)
})

test('browser lookup defers ambiguous, truncated and split row refs to outline', async t => {
  const url = 'https://192.0.2.1/records'
  for (const [maxControls, key, duplicate] of [[7, 'item-4'], [30, 'item-5'], [30, 'x'.repeat(41)], [30, 'item-4', true]]) {
    const browser = { async openLive(url) {
      const opened = await offlineBrowser.openLive(url)
      opened.session.page.evaluate(({ key, duplicate }) => {
        const row = document.querySelectorAll('tr')[4]
        row.firstElementChild.textContent = key
        if (duplicate) row.querySelectorAll('a')[1].textContent = 'Edit'
      }, { key, duplicate })
      return opened
    } }
    const runtime = new WebRunRuntime(ctx, Config({ maxControls }), { browser })
    t.after(() => runtime.dispose())
    const open = await runtime.execute(undefined, { action: 'open', mode: 'browser', url, pattern: key })
    assert.match(open, /For controls: outline/)
    assert.doesNotMatch(open, /\[\d+\] Edit/)
  }
})

test('keyboard-only controls have distinct refs and live preflight never substitutes an action', async t => {
  const url = 'https://192.0.2.1/controls'
  const opened = await offlineBrowser.openLive(url)
  const page = opened.session.page
  page.evaluate(() => {
    document.body.innerHTML = '<button id="first">Save as</button>'
      + '<button id="save" style="pointer-events:none">Save</button>'
      + '<button id="jump" style="clip-path:inset(50%)">Jump</button>'
      + '<button id="normal">Jump</button><span role="button" id="dead" style="pointer-events:none">Noise</span>'
      + '<input aria-label="Search" style="pointer-events:none">'
      + '<select aria-label="Color" style="pointer-events:none"><option>Blue</option></select>'
  })
  const actions = []
  const locate = page.locator
  page.locator = selector => {
    const locator = locate(selector)
    const record = (method, arg) => actions.push([method, locator.evaluate(node => node.id || node.tagName), arg])
    return {
      ...locator,
      first() { return this },
      elementHandle() { return this },
      click() { record('click') },
      press(key) { record('press', key) },
      fill(text) { record('fill', text) },
      selectOption(option) { record('select', option.label); return [option.value] },
    }
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser: { openLive: () => opened } })
  t.after(() => runtime.dispose())
  const initial = await runtime.execute(undefined, { action: 'open', url, mode: 'browser' })
  const doc_id = docIdFrom(initial)
  const run = (action, args) => runtime.execute(undefined, { action, doc_id, ...args })
  assert.match(initial, /\[2\] button "Save" \[press, not click\]/)
  assert.match(initial, /\[3\] button "Jump" \[press, not click\]\n\[4\] button "Jump"\n/)
  assert.doesNotMatch(initial, /button "Noise"/)
  for (const args of [{ ref: 2 }, { selector: '#save' }, { label: 'Save' }]) {
    await assert.rejects(run('click', args), /pointer-events: none.*use press/)
  }
  await assert.rejects(run('click', { ref: 3 }), /fully clipped.*use press/)
  await assert.rejects(run('click', { selector: '#dead' }), /pointer-events: none.*outline/)
  await assert.rejects(run('press', { selector: '#dead', key: 'Enter' }), /not focusable/)
  page.evaluate(() => { document.getElementById('normal').style.pointerEvents = 'none' })
  await assert.rejects(run('click', { ref: 4 }), /pointer-events: none.*use press/)
  assert.deepEqual(actions, [])
  const changed = await run('press', { ref: 2, key: 'Enter' })
  assert.match(changed, /~ \[4\] button "Jump" \[press, not click\]/)
  page.evaluate(() => { document.getElementById('save').style.pointerEvents = 'auto' })
  const clicked = await run('click', { ref: 2 })
  assert.match(clicked, /~ \[2\] button "Save"(?:\n|$)/)
  await run('type', { label: 'Search', text: 'alpha' })
  await run('select', { label: 'Color', text: 'Blue' })
  assert.deepEqual(actions, [['press', 'save', 'Enter'], ['click', 'save', undefined], ['fill', 'INPUT', 'alpha'], ['select', 'SELECT', 'Blue']])
})

test('inline row refs defer to outline when a control needs keyboard interaction', async t => {
  const url = 'https://192.0.2.1/records'
  const opened = await offlineBrowser.openLive(url)
  opened.session.page.evaluate(() => { document.querySelectorAll('a')[6].style.pointerEvents = 'none' })
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser: { openLive: () => opened } })
  t.after(() => runtime.dispose())
  const result = await runtime.execute(undefined, { action: 'open', url, mode: 'browser', pattern: 'item-4' })
  assert.match(result, /For controls: outline/)
  assert.doesNotMatch(result, /\[7\] Edit/)
  const outline = await runtime.execute(undefined, { action: 'outline', doc_id: docIdFrom(result) })
  assert.match(outline, /\[7\] link "Edit" .*\[press, not click\] \(row "item-4"\)/)
})

test('a browser search miss still permits direct interaction without re-opening', async t => {
  const fake = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser: fake.tier })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'https://192.0.2.1/app', mode: 'browser', pattern: 'absent' })
  assert.match(opened, /No matches\.\nFor controls: outline\./)
  assert.doesNotMatch(opened, /button "Go"|Controls:/)
  const clicked = await runtime.execute(undefined, { action: 'click', doc_id: docIdFrom(opened), label: 'Go' })
  assert.match(clicked, /Clicked title/)
  assert.equal(fake.record.opens, 1)
})

test('control groups preserve state, raw destinations and row identity across rebuilds', async t => {
  const url = 'https://192.0.2.1/rows'
  let controls = [
    { ref: 1, uid: 'a', tag: 'button', label: 'Edit', rowLabel: 'Alpha' },
    { ref: 2, uid: 'b', tag: 'button', label: 'Edit', rowLabel: 'Beta' },
    { ref: 3, uid: 'c', tag: 'button', label: 'Edit', disabled: true },
    { ref: 4, uid: 'd', tag: 'a', label: 'Detail', href: '/view?token=SECRET1' },
    { ref: 5, uid: 'e', tag: 'a', label: 'Detail', href: '/view?token=SECRET2' },
    { ref: 6, uid: 'f', tag: 'input', type: 'checkbox', label: 'Pick', checked: true },
    { ref: 7, uid: 'g', tag: 'input', type: 'checkbox', label: 'Pick' },
  ]
  const html = '<h1>Rows</h1>'
  const page = {
    url: () => url, content: async () => html,
    evaluate: async fn => fn.name === 'extractControlsInPage' ? { controls } : undefined,
    evaluateHandle: refHandle,
    locator: () => ({ first() { return this }, async click() {} }),
  }
  const browser = { async openLive() { return { ok: true, status: 200, html, url, session: { page, blocked: {}, async close() {} } } } }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  const open = await runtime.execute(undefined, { action: 'open', url, mode: 'browser' })
  assert.match(open, /button "Edit" .*\[1\] "Alpha" \[2\] "Beta"/)
  assert.match(open, /\[3\] button "Edit" \[disabled\]/)
  assert.equal(open.match(/link "Detail"/g).length, 2)
  assert.doesNotMatch(open, /SECRET/)
  assert.match(open, /\[6\] input \(checkbox\) "Pick" \[checked\]\n\[7\] input \(checkbox\) "Pick"/)
  const doc_id = docIdFrom(open)
  controls = [{ ...controls[1], uid: 'new-b', ref: 8 }, { ...controls[0], uid: 'new-a', ref: 9 }, ...controls.slice(2)]
  const sorted = await runtime.execute(undefined, { action: 'click', doc_id, ref: 1 })
  assert.match(sorted, /\[2->8\] button "Edit" \(row "Beta"\)/)
  assert.match(sorted, /\[1->9\] button "Edit" \(row "Alpha"\)/)
  controls[0].rowLabel = 'Gamma'
  const recycled = await runtime.execute(undefined, { action: 'click', doc_id, ref: 8 })
  assert.match(recycled, /~ \[8\] button "Edit" \(row "Gamma"\)/)
})

test('browser mode opens a live page with controls and supports interaction', async t => {
  const origin = await htmlFixture(t)
  const fake = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser: fake.tier })
  t.after(() => runtime.dispose())

  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/app', mode: 'browser' })
  assert.match(opened, /\(browser, live page, HTTP 200\)/)
  assert.match(opened, /Controls:/)
  assert.match(opened, /\[1\] button "Go"/)
  assert.match(opened, /\[2\] input \(text\) "Search"/)
  const id = docIdFrom(opened)

  const clicked = await runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 })
  assert.match(clicked, /Action click completed/)
  assert.match(clicked, /Clicked title/)
  assert.equal(fake.record.clicks, 1)

  const clickedLabel = await runtime.execute(undefined, { action: 'click', doc_id: id, label: 'Go' })
  assert.match(clickedLabel, /Action click completed/)
  assert.equal(fake.record.clicks, 2)
  assert.deepEqual(fake.record.labelQueries.at(-1), { label: 'Go', action: 'click' })
  await assert.rejects(
    runtime.execute(undefined, { action: 'click', doc_id: id, label: 'Missing' }),
    /no visible control matches label "Missing"; call outline/,
  )
  await assert.rejects(
    runtime.execute(undefined, { action: 'click', doc_id: id, label: 'Disabled' }),
    /the control matching label "Disabled" is disabled; call outline/,
  )

  const typed = await runtime.execute(undefined, { action: 'type', doc_id: id, ref: 2, text: 'hello', submit: true })
  assert.match(typed, /Action type completed/)
  assert.equal(fake.record.fills[0], 'hello')
  assert.equal(fake.record.keys.at(-1), 'Enter')

  const typedLabel = await runtime.execute(undefined, { action: 'type', doc_id: id, label: 'Search', text: 'by label' })
  assert.match(typedLabel, /Action type completed/)
  assert.equal(fake.record.fills.at(-1), 'by label')
  assert.deepEqual(fake.record.labelQueries.at(-1), { label: 'Search', action: 'type' })

  const pressed = await runtime.execute(undefined, { action: 'press', doc_id: id, key: 'Escape' })
  assert.match(pressed, /Action press completed/)
  assert.equal(fake.record.keys.at(-1), 'Escape')

  const scrolled = await runtime.execute(undefined, { action: 'scroll', doc_id: id, direction: 'down', amount: 300 })
  assert.match(scrolled, /Action scroll completed/)
  assert.match(scrolled, /Scroll position: x=0, y=300 \(page 1280x3000, viewport 1280x720\)/)
  assert.deepEqual(fake.record.scrolls.at(-1), [{ direction: 'down', amount: 300 }])
  const scrolledBottom = await runtime.execute(undefined, { action: 'scroll', doc_id: id, direction: 'bottom' })
  assert.match(scrolledBottom, /Scroll position: x=0, y=2280 \(page 1280x3000, viewport 1280x720; at bottom\)/)
  const scrolledRight = await runtime.execute(undefined, { action: 'scroll', doc_id: id, direction: 'right', amount: 300 })
  assert.match(scrolledRight, /horizontal axis has no scroll range/)

  const back = await runtime.execute(undefined, { action: 'back', doc_id: id })
  assert.match(back, /Action back completed/)
  assert.match(back, /Previous page/)

  const forward = await runtime.execute(undefined, { action: 'forward', doc_id: id })
  assert.match(forward, /Action forward completed/)

  const reload = await runtime.execute(undefined, { action: 'reload', doc_id: id })
  assert.match(reload, /Action reload completed/)

  const found = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'Clicked' })
  assert.match(found, /Found 1 match/)

  await runtime.execute(undefined, { action: 'close', doc_id: id })
  assert.equal(fake.record.closes, 1)
})

test('scroll helper uses instant scrolling and reports the updated position without lag', () => {
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  const state = { x: 0, y: 0 }
  const maxY = 36414
  const observeInstant = (options) => {
    assert.equal(options.behavior, 'instant')
  }
  const windowStub = {
    get scrollX() { return state.x },
    get scrollY() { return state.y },
    get innerWidth() { return 1280 },
    get innerHeight() { return 720 },
    scrollTo(options) {
      observeInstant(options)
      state.x = Math.max(0, Math.min(0, options.left ?? state.x))
      state.y = Math.max(0, Math.min(maxY, options.top ?? state.y))
    },
    scrollBy(options) {
      observeInstant(options)
      state.x = Math.max(0, Math.min(0, state.x + (options.left ?? 0)))
      state.y = Math.max(0, Math.min(maxY, state.y + (options.top ?? 0)))
    },
  }
  const documentStub = {
    documentElement: { scrollWidth: 1265, scrollHeight: maxY + 720 },
    body: {},
  }
  globalThis.window = windowStub
  globalThis.document = documentStub
  try {
    assert.equal(scrollPageInPage({ direction: 'down', amount: 900 }).y, 900)
    assert.equal(scrollPageInPage({ direction: 'down', amount: 900 }).y, 1800)
    assert.equal(scrollPageInPage({ direction: 'bottom' }).y, maxY)
    assert.equal(scrollPageInPage({ direction: 'top' }).y, 0)
    assert.equal(readScrollPositionInPage().y, 0)
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test('scroll bottom uses max html/body height with client viewport and top preserves horizontal position', () => {
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  const state = { x: 350, y: 300 }
  const maxX = 2661 - 1265
  const maxY = 1650 - 705
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
  const windowStub = {
    get scrollX() { return state.x },
    get scrollY() { return state.y },
    get innerWidth() { return 1280 },
    get innerHeight() { return 720 },
    scrollTo(options) {
      assert.equal(options.behavior, 'instant')
      state.x = clamp(options.left ?? state.x, 0, maxX)
      state.y = clamp(options.top ?? state.y, 0, maxY)
    },
    scrollBy(options) {
      assert.equal(options.behavior, 'instant')
      state.x = clamp(state.x + (options.left ?? 0), 0, maxX)
      state.y = clamp(state.y + (options.top ?? 0), 0, maxY)
    },
  }
  const documentStub = {
    documentElement: { scrollWidth: 2661, scrollHeight: 705, clientWidth: 1265, clientHeight: 705 },
    body: { scrollWidth: 2661, scrollHeight: 1650 },
  }
  globalThis.window = windowStub
  globalThis.document = documentStub
  try {
    const bottom = scrollPageInPage({ direction: 'bottom' })
    assert.equal(bottom.x, 350)
    assert.equal(bottom.y, maxY)
    assert.equal(bottom.viewportWidth, 1265)
    assert.equal(bottom.viewportHeight, 705)
    assert.equal(
      formatScrollPosition(bottom, 'bottom'),
      'Scroll position: x=350, y=945 (page 2661x1650, viewport 1265x705; at bottom)',
    )

    const top = scrollPageInPage({ direction: 'top' })
    assert.equal(top.x, 350)
    assert.equal(top.y, 0)
    assert.match(formatScrollPosition(top, 'top'), /x=350, y=0 .*at top/)

    state.y = 500
    const read = readScrollPositionInPage()
    assert.equal(read.viewportWidth, 1265)
    assert.equal(read.viewportHeight, 705)
  } finally {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
})

test('select action chooses an option and reports selected text and focus changes', async t => {
  let state = { value: 'red', selected: 'Red', focused: false }
  const selectedCalls = []
  const session = {
    page: {
      url: () => 'http://127.0.0.1/form',
      content: async () => '<html><head><title>Form</title></head><body><label>Color<select><option>Red</option><option>Blue</option></select></label></body></html>',
      evaluate: async (fn, ...args) => {
        if (fn?.name === 'extractControlsInPage') {
          if (args[0]?.label) return { found: true }
          const selection = args[0]?.selection
          return {
            title: 'Form',
            controls: [{ ref: 1, uid: 'c1', tag: 'select', label: 'Color', value: state.value, selected: state.selected }],
            confirmed: selection?.value === state.value && selection.label === state.selected ? { ref: 1 } : undefined,
            focus: state.focused ? { ref: 1, tag: 'select', label: 'Color' } : undefined,
            readyState: 'complete',
            docToken: 'tok-form',
            href: 'http://127.0.0.1/form',
          }
        }
        return undefined
      },
      evaluateHandle: refHandle,
      locator: (selector) => {
        const locator = {
          first() { return locator },
          async count() { return 1 },
          async evaluate(fn, arg) {
            if (fn?.name !== 'selectOptionInPage') return undefined
            assert.match(selector, /data-dsh-web-run-ref="1"|^Color$/)
            if (arg === 'Blue' || arg === 'blue') return { ok: true, value: 'blue', label: 'Blue' }
            if (arg === 'Red' || arg === 'red') return { ok: true, value: 'red', label: 'Red' }
            if (arg === 'Disabled') return { ok: false, reason: 'option-disabled', value: 'disabled', label: 'Disabled' }
            if (arg === 'Private') return { ok: false, reason: 'option-disabled', value: '/go#accessToken=TEST_MARKER', label: 'Private' }
            return {
              ok: false,
              reason: 'not-found',
              options: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }, { value: 'disabled', label: 'Disabled', disabled: true }],
            }
          },
          async selectOption(option, options) {
            selectedCalls.push({ option, timeout: options?.timeout })
            state = { value: option.value, selected: option.label, focused: true }
            return [option.value]
          },
          async click() {},
          async fill() {},
          async press() {},
        }
        return locator
      },
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() {},
  }
  const browser = {
    async openLive(url) {
      return { ok: true, status: 200, url, headers: {}, html: '<html></html>', truncated: false, timedOut: false, session }
    },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/form', mode: 'browser' })
  assert.match(opened, /\[1\] select "Color" value="red" selected="Red"/)
  const id = docIdFrom(opened)

  const selected = await runtime.execute(undefined, { action: 'select', doc_id: id, ref: 1, text: 'Blue' })
  assert.match(selected, /Action select completed/)
  assert.match(selected, /Focus: \[1\] select "Color"/)
  assert.match(selected, /~ \[1\] select "Color" value="blue" selected="Blue"/)
  assert.doesNotMatch(selected, /Selected:/)
  assert.deepEqual(selectedCalls.at(-1).option, { value: 'blue', label: 'Blue' })

  const selectedByLabel = await runtime.execute(undefined, { action: 'select', doc_id: id, label: 'Color', text: 'red' })
  assert.match(selectedByLabel, /selected="Red"/)
  assert.doesNotMatch(selectedByLabel, /Focus:/)
  assert.deepEqual(selectedCalls.at(-1).option, { value: 'red', label: 'Red' })

  await assert.rejects(
    runtime.execute(undefined, { action: 'select', doc_id: id, ref: 1, text: 'Private' }),
    /option "Private" \(value "\/go#accessToken=\[redacted\]"\) is disabled/,
  )
  await assert.rejects(
    runtime.execute(undefined, { action: 'select', doc_id: id, ref: 1, text: 'Missing' }),
    /no option matches label or value "Missing"; available options: "Red" \(value "red"\), "Blue" \(value "blue"\), "Disabled" \(value "disabled"\) \[disabled\]/,
  )
  await assert.rejects(
    runtime.execute(undefined, { action: 'select', doc_id: id, ref: 1, text: 'Disabled' }),
    /option "Disabled" \(value "disabled"\) is disabled; choose an enabled option/,
  )
  assert.equal(selectedCalls.length, 2)
  state = { value: '/next?accessToken=VALUE_MARKER', selected: '/go#token=LABEL_MARKER' }
  const outline = await runtime.execute(undefined, { action: 'outline', doc_id: id })
  assert.doesNotMatch(outline, /MARKER/)
  assert.match(outline, /value="\/next\?accessToken=\[redacted\]" selected="\/go#token=\[redacted\]"/)
  await assert.rejects(
    runtime.execute(undefined, { action: 'select', doc_id: id, ref: 1, text: '' }),
    /select requires a non-empty option label or value in text/,
  )
})

test('control names and URL credentials stay redacted across the value cut', async t => {
  const url = 'https://192.0.2.1/form'
  const opened = await offlineBrowser.openLive(url)
  opened.session.page.evaluate(() => {
    document.body.innerHTML = '<select aria-label="/city#token=NAME_MARKER" disabled><option>City</option></select>'
    for (const at of [159, 160, 161]) {
      const input = document.createElement('input')
      input.value = '  ' + 'https://user:VALUE_MARKER'.padEnd(at, 'x') + '@example.test/'
      document.body.appendChild(input)
    }
  })
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser: { openLive: () => opened } })
  t.after(() => runtime.dispose())
  const result = await runtime.execute(undefined, { action: 'open', mode: 'browser', url })
  assert.doesNotMatch(result, /MARKER/)
  assert.match(result, /select "\/city#token=\[redacted\]"/)
  assert.match(result, /input value=".*\[redacted\]/)
  await assert.rejects(runtime.execute(undefined, { action: 'click', doc_id: docIdFrom(result), label: '/city#token=NAME_MARKER' }),
    /matching label "\/city#token=\[redacted\]" is disabled/)
})

test('selection confirmation requires the same connected node and a single matching option, even off-window', async () => {
  const { session: { page } } = await offlineBrowser.openLive('https://192.0.2.1/form')
  page.evaluate(() => {
    document.body.innerHTML = '<button>First</button><select><option label="Blue" value="blue">Blue</option></select>'
    const select = document.querySelector('select')
    select.selectedOptions = [select.options[0]]
  })
  await snapshotControls(page, 1)
  const choice = page.locator('select').evaluate(selectOptionInPage, 'Blue')
  const check = async () => (await snapshotControls(page, 1, 0, choice)).confirmed
  assert.ok(await check())
  page.evaluate(() => { document.querySelector('select').selectedOptions.push({ value: 'red', label: 'Red' }) })
  assert.equal(await check(), undefined)
  page.evaluate(() => { document.querySelector('select').selectedOptions = [{ value: 'blue', label: 'Other' }] })
  assert.equal(await check(), undefined)
  page.evaluate(() => {
    const select = document.querySelector('select')
    select.selectedOptions = [select.options[0]]
    const copy = select.cloneNode(true)
    copy.selectedOptions = [copy.options[0]]
    select.parentNode.replaceChild(copy, select)
  })
  assert.equal(await check(), undefined)
})

test('selectOptionInPage reports disabled options and disabled optgroups as option-disabled', () => {
  const document = domino.createDocument(
    '<select id="pick"><option value="a">Alpha</option><option value="b" disabled>Beta</option>'
    + '<optgroup label="Group" disabled><option value="c">Gamma</option></optgroup></select>',
  )
  const select = document.querySelector('select')
  assert.deepEqual(selectOptionInPage(select, 'Alpha'), { ok: true, value: 'a', label: 'Alpha' })
  assert.deepEqual(selectOptionInPage(select, 'b'), {
    ok: false,
    reason: 'option-disabled',
    value: 'b',
    label: 'Beta',
  })
  const grouped = selectOptionInPage(select, 'Gamma')
  assert.equal(grouped.ok, false)
  assert.equal(grouped.reason, 'option-disabled')
  assert.equal(grouped.label, 'Gamma')
  const missing = selectOptionInPage(select, 'Missing')
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'not-found')
  assert.equal(missing.options.find(option => option.value === 'b').disabled, true)
  assert.equal(selectOptionInPage(null, 'Alpha').reason, 'not-select')
})

test('type fails fast when its target or focused element is not editable', async t => {
  const { runInNewContext } = await import('node:vm')
  const input = domino.createDocument('<input readonly value="fixed">').querySelector('input')
  const document = { activeElement: input }
  let failFocus = false
  const typed = []
  const session = {
    page: {
      url: () => 'http://127.0.0.1/form',
      content: async () => '<html><head><title>Form</title></head><body><h1>Form</h1><input readonly value="fixed"></body></html>',
      evaluate: async (fn, arg) => {
        if (fn?.name === 'extractControlsInPage' && arg) {
          return { title: 'Form', controls: [{ ref: 1, tag: 'input', type: 'text', label: 'Fixed', value: 'fixed' }], readyState: 'complete', docToken: 'tok-form', href: 'http://127.0.0.1/form' }
        }
        if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok-form', href: 'http://127.0.0.1/form', readyState: 'complete' }
        if (fn?.name === 'extractControlsInPage') {
          if (failFocus) throw new Error('focus inspection failed')
          return runInNewContext(`(${fn})()`, { document, window: { getComputedStyle: element => element.style } })
        }
        return undefined
      },
      evaluateHandle: refHandle,
      locator: selector => {
        const locator = {
          first() { return locator },
          elementHandle() { return locator },
          async count() { return 1 },
          async evaluate(fn) {
            if (selector === '#missing') throw new Error('Timeout 15000ms exceeded during inspection')
            return runInNewContext(`(${fn})(input)`, { input, window: { getComputedStyle: element => element.style } })
          },
          async fill(text) { typed.push(text) },
          async click() { typed.push('clicked') },
          async press() {},
        }
        return locator
      },
      keyboard: { async type(text) { typed.push(text) }, async press() {} },
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() {},
  }
  const browser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: '<html></html>', truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/form', mode: 'browser' })
  const id = docIdFrom(opened)
  await assert.rejects(
    runtime.execute(undefined, { action: 'type', doc_id: id, text: 'nope' }),
    /type has no target and the focused element is not editable \(readonly\); focus an editable control or pass ref, selector, or label/,
  )
  await assert.rejects(
    runtime.execute(undefined, { action: 'type', doc_id: id, ref: 1, text: 'nope' }),
    /type target is not editable \(readonly\); choose an editable control/,
  )
  await assert.rejects(runtime.execute(undefined, { action: 'click', doc_id: id, selector: '#missing' }), /Timeout 15000ms exceeded during inspection/)
  failFocus = true
  await assert.rejects(runtime.execute(undefined, { action: 'type', doc_id: id, text: 'nope' }), /focus inspection failed/)
  failFocus = false
  input.removeAttribute('readonly')
  input.disabled = true
  await assert.rejects(runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 }), /click target is disabled/)
  assert.equal(typed.length, 0)
  input.disabled = false
  const ok = await runtime.execute(undefined, { action: 'type', doc_id: id, text: 'written' })
  assert.match(ok, /Action type completed/)
  assert.deepEqual(typed, ['written'])
})

test('ref actions reject a clone made after the last outline instead of redirecting the action', async t => {
  const { runInNewContext } = await import('node:vm')
  const runtime = new WebRunRuntime(ctx, localConfig())
  t.after(() => runtime.dispose())
  const document = domino.createDocument('<button data-dsh-web-run-ref="1">Save</button>')
  const original = document.querySelector('button')
  const refs = new WeakMap([[original, 1]])
  const page = { evaluateHandle(fn, ref) {
    const node = runInNewContext(`(${fn})(ref)`, { document, ref, __dshWebRunControlRefs: { refs } })
    return { asElement: () => node, async dispose() {} }
  } }
  const clone = original.cloneNode(true)
  document.body.insertBefore(clone, original)
  const element = await runtime.resolveTarget(page, { ref: 1 }, 'click')
  document.body.replaceChild(original.cloneNode(true), original)
  assert.equal(element, original)
  assert.equal(element.parentNode, null)
  await assert.rejects(runtime.resolveTarget(page, { ref: 1 }, 'click'), /ref 1 is no longer available/)
})

test('history actions accept a timeout only after the page navigated', async t => {
  const origin = await htmlFixture(t)
  const fake = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser: fake.tier })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/app', mode: 'browser' })
  const id = docIdFrom(opened)

  fake.record.backTimeout = 'stuck'
  await assert.rejects(
    runtime.execute(undefined, { action: 'back', doc_id: id }),
    /web_run back failed: .*Timeout 15000ms exceeded/,
  )
  fake.record.backTimeout = 'moved'
  fake.record.readyState = 'complete'
  const back = await runtime.execute(undefined, { action: 'back', doc_id: id })
  assert.match(back, /Action back completed/)
  assert.match(back, /Previous page/)
  assert.match(back, /\/previous/)
  assert.match(back, /Controls:\n\[1\] button "Go"/)
  assert.equal(fake.record.loadStateWaits, 0)

  fake.record.forwardTimeout = 'stuck'
  await assert.rejects(
    runtime.execute(undefined, { action: 'forward', doc_id: id }),
    /web_run forward failed: .*Timeout 15000ms exceeded/,
  )
  fake.record.forwardTimeout = 'moved'
  fake.record.readyState = 'interactive'
  const forward = await runtime.execute(undefined, { action: 'forward', doc_id: id })
  assert.match(forward, /Action forward completed/)
  assert.match(forward, /Forward page/)
  assert.match(forward, /\/forward/)
  assert.equal(fake.record.loadStateWaits, 1)
})

test('browser document URLs redact sensitive query values in output', async t => {
  const origin = await htmlFixture(t)
  const fake = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser: fake.tier })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, {
    action: 'open',
    url: origin + '/app?q=hello&my-password=secretpass&access_token=TOPSECRET&author=alice',
    mode: 'browser',
  })
  assert.match(opened, /q=hello/)
  assert.match(opened, /my-password=\[redacted\]/)
  assert.match(opened, /access_token=\[redacted\]/)
  assert.match(opened, /author=alice/)
  assert.match(opened, /-> \/reset\?access_token=\[redacted\]&author=alice/)
  assert.doesNotMatch(opened, /secretpass|TOPSECRET/)
})

test('HTTP document links redact sensitive query values in outline output', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig(), {})
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, {
    action: 'open',
    url: origin + '/secretlink?my-password=secretpass&author=alice',
    mode: 'http',
  })
  assert.match(opened, /my-password=\[redacted\]/)
  assert.match(opened, /author=alice/)
  assert.doesNotMatch(opened, /secretpass|TOPSECRET/)
  const id = docIdFrom(opened)
  const outline = await runtime.execute(undefined, { action: 'outline', doc_id: id })
  assert.match(outline, /token=\[redacted\]/)
  assert.match(outline, /author=alice/)
  assert.doesNotMatch(outline, /TOPSECRET/)
  const range = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 10 })
  assert.match(range, /\[Next\]\(\/next\?token=\[redacted\]&author=alice\)/)
  assert.doesNotMatch(range, /TOPSECRET/)
})

test('native Markdown link and image targets redact sensitive query values before building the document', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig(), {})
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/markdown', mode: 'http' })
  const id = docIdFrom(opened)
  assert.doesNotMatch(opened, /HEAD_MARKER|TEST_MARKER|AUTO_MARKER|ANGLE_MARKER|REF_MARKER/)
  assert.match(opened, /Secret heading \[doc\]\(\/head\?token=\[redacted\]\)/)
  assert.match(opened, /\[link\]\(\/download\?token=\[redacted\]&author=alice\)/)

  const outline = await runtime.execute(undefined, { action: 'outline', doc_id: id })
  assert.doesNotMatch(outline, /HEAD_MARKER/)
  assert.match(outline, /token=\[redacted\]/)

  const found = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'TEST_MARKER' })
  assert.match(found, /No matches/)
  const foundRedacted = await runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'redacted' })
  assert.match(foundRedacted, /Found/)

  const range = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 20 })
  assert.doesNotMatch(range, /HEAD_MARKER|TEST_MARKER|AUTO_MARKER|ANGLE_MARKER|REF_MARKER/)
  assert.match(range, /!\[cover\]\(https:\/\/example\.invalid\/image\?password=\[redacted\]&size=large\)/)
  assert.match(range, /<https:\/\/example\.invalid\/auto\?apikey=\[redacted\]>/)
  assert.match(range, /\[angle\]\(<\/angle\?token=\[redacted\]> "title"\)/)
  assert.match(range, /\[r\]: \/ref\?secret=\[redacted\] "title"/)
  assert.match(range, /CODE_MARKER/)
})

test('unknown refs fail clearly and a page snapshot updates after action', async t => {
  const origin = await htmlFixture(t)
  const fake = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig(), { browser: fake.tier })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/app', mode: 'browser' })
  const id = docIdFrom(opened)
  await assert.rejects(runtime.execute(undefined, { action: 'click', doc_id: id, ref: 99 }), /no longer available/)
  await assert.rejects(runtime.execute(undefined, { action: 'click', doc_id: id }), /requires ref, selector, or label/)
  await assert.rejects(runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1, label: 'Go' }), /only one of/)
})

test('HTTP diagnostics keep the raw error only in cause, including on escalation', async t => {
  const messages = []
  const error = new Error('unexpected reply for https://192.0.2.1/private?token=QUERY_MARKER\nAuthorization: HEADER_MARKER')
  const runtime = new WebRunRuntime({ logger: { debug: line => messages.push(line) } }, localConfig(), {
    http: { async fetch() { throw error } }, browser: liveBrowserFixture().tier,
  })
  t.after(() => runtime.dispose())
  const args = { action: 'open', url: 'https://192.0.2.1/report' }
  await assert.rejects(runtime.execute(undefined, { ...args, mode: 'http' }), failure => {
    assert.equal(failure.cause, error)
    assert.doesNotMatch(failure.message, /MARKER|private/)
    return true
  })
  assert.doesNotMatch(await runtime.execute(undefined, args), /MARKER|private/)
  assert.match(messages.join(' '), /HTTP tier failed/)
  assert.doesNotMatch(messages.join(' '), /MARKER|private/)
})

test('auto mode escalates a transport failure and reports a final DNS failure', async t => {
  const origin = await htmlFixture(t)
  const fake = liveBrowserFixture()
  const http = {
    async fetch(url) {
      if (url.pathname === '/transport') throw new Error('connect timed out')
      throw Object.assign(new Error('getaddrinfo ENOTFOUND missing.test'), { code: 'ENOTFOUND' })
    },
  }
  const runtime = new WebRunRuntime(ctx, localConfig(), { http, browser: fake.tier })
  t.after(() => runtime.dispose())
  const upgraded = await runtime.execute(undefined, { action: 'open', url: origin + '/transport', mode: 'auto' })
  assert.match(upgraded, /HTTP tier failed/)
  assert.match(upgraded, /\(browser, live page, HTTP 200\)/)
  await assert.rejects(
    runtime.execute(undefined, { action: 'open', url: origin + '/dns', mode: 'auto' }),
    /DNS lookup failed/,
  )
})

test('documents are bounded per agent, expire, and close browser pages on eviction/disposal', async t => {
  const origin = await htmlFixture(t)
  const fake = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig({ maxDocuments: 1, documentTtlMs: 30 }), { browser: fake.tier })
  const agent = { id: 'agent-a' }
  const first = await runtime.execute(agent, { action: 'open', url: origin + '/app', mode: 'browser' })
  const firstId = docIdFrom(first)
  const second = await runtime.execute(agent, { action: 'open', url: origin + '/app?2', mode: 'browser' })
  const secondId = docIdFrom(second)
  assert.match(secondId, /-2$/)
  assert.equal(fake.record.closes, 1)
  await assert.rejects(runtime.execute(agent, { action: 'find', doc_id: firstId, pattern: 'x' }), /unknown doc_id/)
  await new Promise(resolve => setTimeout(resolve, 60))
  await assert.rejects(runtime.execute(agent, { action: 'find', doc_id: secondId, pattern: 'x' }), /unknown doc_id/)
  assert.equal(fake.record.closes, 2)

  const another = await runtime.execute(agent, { action: 'open', url: origin + '/app?3', mode: 'browser' })
  assert.match(docIdFrom(another), /-3$/)
  await runtime.closeAgent(agent)
  assert.equal(fake.record.closes, 3)
  await runtime.dispose()
  assert.equal(fake.tier.disposed, true)
})

test('apply hides an inherited web_fetch tool per agent and restores it on unload', async () => {
  const listeners = new Map()
  const restrictions = []
  const shadowSections = []
  const visible = new Set(['web_fetch', 'web_search'])
  let disposedRestriction = 0
  let disposedSections = 0
  const agent = {
    id: 'agent-hide',
    ctx: {
      tools: {
        restrict(filter) {
          restrictions.push(filter)
          visible.delete('web_fetch')
          return () => { disposedRestriction += 1 }
        },
      },
      systemPrompt: {
        section(definition) {
          shadowSections.push(definition)
          return () => { disposedSections += 1 }
        },
      },
    },
  }
  const tools = {
    getAll() { return [] },
    register() { return () => {} },
    get(name, scope) {
      if (scope === agent && visible.has(name)) return { name }
      if (name === 'web_run') return { name: 'web_run' }
      return undefined
    },
  }
  let cleanup
  const harness = {
    logger: ctx.logger,
    tools,
    systemPrompt: {
      getSectionOrder(name) {
        if (name === 'TOOL_WEB_FETCH') return 2100
        if (name === 'TOOL_WEB_SEARCH') return 2000
        throw new Error('unexpected order name ' + name)
      },
      section() { return () => {} },
    },
    effect(factory) {
      const iterator = factory()
      const next = iterator.next()
      if (typeof next.value === 'function') cleanup = next.value
      return () => {}
    },
    on(event, handler) {
      listeners.set(event, handler)
      return () => {}
    },
    inject() {},
  }
  apply(harness, Config({}))
  listeners.get('agent/created')({ agent })
  assert.deepEqual(restrictions, [{ deny: ['web_fetch'] }])
  assert.deepEqual(shadowSections.map(section => section.name), ['tool:web_fetch', 'tool:web_search'])
  assert.equal(shadowSections[0].order, 2100)
  assert.equal(shadowSections[1].order, 2000)
  assert.equal(shadowSections[0].text(), '')
  assert.match(shadowSections[1].text(), /Use the returned source snippets/)
  assert.doesNotMatch(shadowSections[1].text(), /web_fetch/)
  visible.add('web_fetch')
  assert.match(shadowSections[0].text(), /web_fetch returns external/)
  visible.delete('web_search')
  assert.equal(shadowSections[1].text(), '')
  listeners.get('agent/created')({ agent })
  assert.equal(restrictions.length, 1)
  assert.equal(shadowSections.length, 2)
  listeners.get('agent/disposed')({ agent })
  assert.equal(disposedRestriction, 1)
  assert.equal(disposedSections, 2)
  assert.equal(typeof cleanup, 'function')
  await cleanup()
})

test('bundle patch overrides the DSH 0.3 Chat preset to offer web_run', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /- id: preset-chat/)
  assert.match(patch, /allow:\s*\[web_search,\s*web_run\]/)
  assert.match(patch, /fetch:\s*false/)
  assert.doesNotMatch(patch, /allow:\s*\[web_search,\s*web_fetch\]/)
})

test('plugin apply uses DSH 0.3 independent host, schema-described rules and agent-scoped prompt shadows', async () => {
  const listeners = new Map()
  const registered = []
  const restrictions = []
  const shadowSections = []
  const visible = new Set(['web_fetch', 'web_search'])
  let disposed = 0
  let disposedSections = 0
  const agent = {
    id: 'agent-modern',
    ctx: {
      tools: {
        restrict(filter) {
          restrictions.push(filter)
          visible.delete('web_fetch')
          return () => { disposed += 1 }
        },
      },
      systemPrompt: {
        section(definition) {
          shadowSections.push(definition)
          return () => { disposedSections += 1 }
        },
      },
    },
  }
  const harness = {
    logger: ctx.logger,
    tools: {
      getAll() { return [] },
      get(name, scope) {
        if (scope === agent && visible.has(name)) return { name }
        if (name === 'web_run') return { name: 'web_run' }
        return undefined
      },
      register(definition) { registered.push(definition); return () => {} },
    },
    systemPrompt: {
      getSectionOrder(name) {
        if (name === 'TOOL_WEB_FETCH') return 2100
        if (name === 'TOOL_WEB_SEARCH') return 2000
        throw new Error('unexpected order name ' + name)
      },
      section() { return () => {} },
    },
    effect(factory) {
      const iterator = factory()
      const next = iterator.next()
      if (typeof next.value === 'function') harness.cleanup = next.value
      return () => {}
    },
    on(event, handler) { listeners.set(event, handler); return () => {} },
    inject() {},
  }
  apply(harness, Config({}))
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'web_run')
  assert.equal(registered[0].host, 'independent')
  assert.equal(registered[0].guidance, undefined)
  assert.match(registered[0].description, /untrusted data/)
  assert.match(registered[0].description, /cite the URL/)
  assert.match(registered[0].description, /web_search/)
  assert.match(registered[0].parameters.properties.mode.description, /mode/)
  assert.match(registered[0].parameters.properties.response_length.description, /short/)
  assert.equal(listeners.has('tools/change'), true)
  listeners.get('agent/created')({ agent })
  assert.deepEqual(restrictions, [{ deny: ['web_fetch'] }])
  assert.deepEqual(shadowSections.map(section => section.name), ['tool:web_fetch', 'tool:web_search'])
  assert.equal(shadowSections[0].text(), '')
  assert.match(shadowSections[1].text(), /Use the returned source snippets/)
  listeners.get('agent/created')({ agent })
  assert.equal(restrictions.length, 1)
  assert.equal(shadowSections.length, 2)
  listeners.get('agent/disposed')({ agent })
  assert.equal(disposed, 1)
  assert.equal(disposedSections, 2)
  await harness.cleanup?.()
})

test('plugin apply registers web_run with model-facing rules in its schema and validates config', async () => {
  const registered = []
  let disposed = false
  const harness = {
    logger: ctx.logger,
    tools: {
      getAll() { return [] },
      register(definition) {
        registered.push(definition)
        return () => {}
      },
      get() { return { name: 'web_run' } },
    },
    systemPrompt: {
      getSectionOrder(name) { return name === 'TOOL_WEB_FETCH' ? 2100 : 2000 },
      section() { return () => {} },
    },
    effect(factory) {
      const iterator = factory()
      const value = iterator.next()
      if (typeof value.value === 'function') {
        // Run cleanup only when the test harness is disposed.
        harness.cleanup = value.value
      }
      return () => {}
    },
    on() { return () => {} },
    inject() {},
  }
  apply(harness, Config({}))
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, 'web_run')
  assert.deepEqual(registered[0].parameters.properties.response_length.enum, ['short', 'medium', 'long'])
  assert.ok(registered[0].parameters.properties.action.enum.includes('select'))
  assert.match(registered[0].parameters.properties.text.description, /select/)
  assert.equal(registered[0].parameters.properties.lineno.type, 'integer')
  assert.equal(registered[0].host, 'independent')
  assert.equal(registered[0].guidance, undefined)
  assert.match(registered[0].description, /untrusted data/)
  assert.match(registered[0].description, /cite the URL/)
  assert.match(registered[0].description, /web_search/)
  assert.match(registered[0].description, /Open with pattern/)
  assert.match(registered[0].description, /Omit unused or default arguments/)
  assert.match(registered[0].parameters.properties.start.description, /find.*outline/)
  assert.match(registered[0].parameters.properties.action.description, /mode: "browser"/)
  assert.match(registered[0].parameters.properties.response_length.description, /short/)
  assert.equal(typeof harness.cleanup, 'function')
  await harness.cleanup()
  disposed = true
  assert.equal(disposed, true)

  assert.throws(() => apply({ ...harness, logger: ctx.logger }, Config({ requestTimeoutMs: 0 })), /requestTimeoutMs/)
  assert.throws(() => apply(harness, Config({ maxRangeLines: 0 })), /maxRangeLines/)
  assert.throws(() => apply(harness, Config({ renderSettleMs: -1 })), /renderSettleMs/)
  assert.throws(() => apply(harness, Config({ proxy: 'socks5://u:p@127.0.0.1:1080' })), /SOCKS proxies are not supported/)
})

/** A fake BrowserTier with a mutable live page and interactive controls. */
function liveBrowserFixture() {
  const record = { opens: 0, clicks: 0, fills: [], keys: [], scrolls: [], closes: 0, labelQueries: [], backTimeout: null, forwardTimeout: null, readyState: undefined, loadStateWaits: 0 }
  const htmlBefore = '<html><head><title>App fixture</title></head><body><h1>Start</h1><button>Go</button><input name="q" placeholder="Search"></body></html>'
  const htmlClicked = '<html><head><title>App fixture</title></head><body><h1>Clicked title</h1><button>Go</button><input name="q" placeholder="Search"></body></html>'
  const htmlTyped = '<html><head><title>App fixture</title></head><body><h1>Clicked title</h1><button>Go</button><input name="q" placeholder="Search" value="hello"></body></html>'
  const htmlPrevious = '<html><head><title>App fixture</title></head><body><h1>Previous page</h1></body></html>'
  const htmlForward = '<html><head><title>App fixture</title></head><body><h1>Forward page</h1></body></html>'
  let state = htmlBefore
  record.closes = 0
  const tier = {
    disposed: false,
    async openLive(url, { signal } = {}) {
      signal?.throwIfAborted?.()
      record.opens += 1
      let closed = false
      const blocked = { reason: undefined, code: undefined }
      let currentUrl = url
      const controls = () => {
        const list = state.includes('Clicked title')
          ? [
              { ref: 1, tag: 'button', label: 'Go' },
              { ref: 2, tag: 'input', type: 'text', label: 'Search', value: state.includes('hello') ? 'hello' : '' },
            ]
          : [
              { ref: 1, tag: 'button', label: 'Go' },
              { ref: 2, tag: 'input', type: 'text', label: 'Search' },
            ]
        if (currentUrl.includes('access_token=')) {
          list.push({ ref: 3, tag: 'a', label: 'Reset', href: '/reset?access_token=TOPSECRET&author=alice' })
        }
        return list
      }
      const locatorFor = (selector) => {
        if (selector.includes('data-dsh-web-run-ref="99"')) {
          const missing = {
            first() { return missing },
            async count() { return 0 },
            async click() { throw new Error('missing') },
            async fill() { throw new Error('missing') },
            async press() { throw new Error('missing') },
          }
          return missing
        }
        if (selector.includes('missing-selector')) {
          const missing = {
            first() { return missing },
            async count() { return 0 },
            async click() { throw new Error('missing selector') },
            async fill() { throw new Error('missing selector') },
            async press() { throw new Error('missing selector') },
          }
          return missing
        }
        const locator = {
          first() { return locator },
          async count() { return 1 },
          async click() {
            record.clicks += 1
            state = htmlClicked
          },
          async fill(text) {
            record.fills.push(text)
            state = htmlTyped
          },
          async press(key) {
            record.keys.push(key)
          },
        }
        return locator
      }
      const page = {
        evaluateHandle: refHandle,
        locator(selector) {
          return locatorFor(selector)
        },
        async evaluate(fn, ...args) {
          if (fn?.name === 'extractControlsInPage') {
            const query = args[0]
            if (!query?.label) return { title: 'App fixture', controls: controls() }
            record.labelQueries.push(query)
            const label = String(query?.label ?? '').trim().toLowerCase()
            const action = query?.action
            if (label === 'go' && action !== 'type') return { found: true }
            if (label === 'search') return { found: true }
            if (label === 'disabled') return { found: false, reason: 'disabled' }
            return { found: false, reason: 'not-found' }
          }
          if (typeof fn === 'function' && String(fn).includes('document.readyState')) return record.readyState
          if (fn?.name === 'scrollPageInPage') {
            if (args.length > 1 || (args[0] !== undefined && (typeof args[0] !== 'object' || args[0] === null || Array.isArray(args[0])))) {
              throw new Error('Too many arguments. If you need to pass more than 1 argument to the function wrap them in an object.')
            }
            record.scrolls.push(args)
            const request = args[0] ?? {}
            const amount = request.amount ?? 600
            const y = request.direction === 'bottom'
              ? 2280
              : request.direction === 'top'
                ? 0
                : request.direction === 'up'
                  ? Math.max(0, 300 - amount)
                  : amount
            return { x: 0, y, scrollWidth: 1280, scrollHeight: 3000, viewportWidth: 1280, viewportHeight: 720 }
          }
          return undefined
        },
        keyboard: {
          async type(text) { record.fills.push(text) },
          async press(key) { record.keys.push(key) },
        },
        async waitForLoadState() { record.loadStateWaits += 1 },
        async waitForTimeout() {},
        async content() { return state },
        url() { return currentUrl },
        async goBack() {
          state = htmlPrevious
          if (record.backTimeout !== null) {
            const mode = record.backTimeout
            record.backTimeout = null
            if (mode === 'moved') currentUrl = url.replace(/\/app(?:\?.*)?$/, '/previous')
            const error = new Error('page.goBack: Timeout 15000ms exceeded.')
            error.name = 'TimeoutError'
            throw error
          }
          return { status: 200 }
        },
        async goForward() {
          state = htmlForward
          if (record.forwardTimeout !== null) {
            const mode = record.forwardTimeout
            record.forwardTimeout = null
            if (mode === 'moved') currentUrl = url.replace(/\/app(?:\?.*)?$/, '/forward')
            const error = new Error('page.goForward: Timeout 15000ms exceeded.')
            error.name = 'TimeoutError'
            throw error
          }
          return { status: 200 }
        },
        async reload() { state = htmlClicked; return { status: 200 } },
        async isClosed() { return closed },
      }
      const session = {
        page,
        blocked,
        async close() {
          if (closed) return
          closed = true
          record.closes += 1
        },
      }
      return {
        ok: true,
        status: 200,
        url: currentUrl,
        headers: {},
        html: state,
        truncated: false,
        timedOut: false,
        session,
      }
    },
    async dispose() {
      this.disposed = true
    },
    record,
  }
  return { tier, record }
}


test('request timeout covers a pending initial DNS lookup without masking it as a DNS error', async () => {
  const runtime = new WebRunRuntime(ctx, Config({ requestTimeoutMs: 25, actionSettleMs: 0 }), {})
  runtime.validateTarget = (target, signal) => validateFetchDestination(target, {
    lookup: () => new Promise((_, reject) => {
      setTimeout(() => reject(Object.assign(new Error('ENOTFOUND slow.example'), { code: 'ENOTFOUND' })), 75)
    }),
    signal,
  })
  const started = Date.now()
  await assert.rejects(
    runtime.execute(undefined, { action: 'open', url: 'http://slow.example/', mode: 'http' }),
    error => error?.code === 'WEB_FETCH_TIMEOUT',
  )
  assert.ok(Date.now() - started < 1000)
  await runtime.dispose()
})

test('request timeout covers HTTP-internal destination validation and redirect targets', async t => {
  const origin = await htmlFixture(t)
  const validated = []
  // Leave time for a cold HTTP client to reach the redirect when run alone.
  const runtime = new WebRunRuntime(ctx, localConfig({ requestTimeoutMs: 250 }))
  t.after(() => runtime.dispose())
  runtime.validateTarget = (target, signal) => {
    validated.push(String(target))
    if (new URL(String(target)).hostname === 'slow.example') {
      return validateFetchDestination(target, {
        lookup: () => new Promise((_, reject) => {
          setTimeout(() => reject(new Error('slow lookup completed')), 2000).unref()
        }),
        signal,
      })
    }
    return validateFetchDestination(target, { allowPrivateAddresses: true, signal })
  }
  const started = Date.now()
  await assert.rejects(
    runtime.execute(undefined, { action: 'open', url: origin + '/redirect', mode: 'http' }),
    error => error?.code === 'WEB_FETCH_TIMEOUT',
  )
  assert.ok(Date.now() - started < 1000, 'redirect DNS validation ignored the request deadline')
  assert.deepEqual(validated, [origin + '/redirect', 'http://slow.example/final'])
})

test('direct HTTP fetch validates each hop once and releases redirects before changing routes', async t => {
  const runtime = new WebRunRuntime(ctx, localConfig())
  t.after(() => runtime.dispose())
  const events = []
  const signal = AbortSignal.timeout(5000)
  runtime.http.send = async (url, proxy) => {
    events.push(['send', url.href, proxy])
    if (url.pathname === '/final') return new Response('done')
    const location = url.pathname === '/start' ? '/next' : 'https://other.test/final'
    const body = new ReadableStream({ cancel() { events.push(['cancel', url.href]) } })
    return new Response(body, { status: 302, headers: { location } })
  }
  const result = await runtime.http.fetch(new URL('https://site.test/start'), {
    signal,
    deadlineAt: Date.now() + 5000,
    proxyFor: url => url.hostname === 'other.test' ? 'http://proxy.test' : undefined,
    validateTarget: async (target, currentSignal) => {
      assert.equal(currentSignal, signal)
      events.push(['validate', target])
      return new URL(target)
    },
  })
  assert.equal(result.body, 'done')
  assert.deepEqual(events, [
    ['validate', 'https://site.test/start'], ['send', 'https://site.test/start', undefined],
    ['cancel', 'https://site.test/start'],
    ['validate', 'https://site.test/next'], ['send', 'https://site.test/next', undefined],
    ['cancel', 'https://site.test/next'],
    ['validate', 'https://other.test/final'], ['send', 'https://other.test/final', 'http://proxy.test'],
  ])
})

test('invalid redirect diagnostics do not echo the Location header', async t => {
  const runtime = new WebRunRuntime(ctx, localConfig())
  t.after(() => runtime.dispose())
  runtime.http.send = async () => new Response(null, { status: 302, headers: { location: 'https://[invalid/?token=MARKER' } })
  await assert.rejects(runtime.execute(undefined, { action: 'open', url: 'https://192.0.2.1/' }), {
    code: 'WEB_PROVIDER_ERROR', message: 'invalid redirect Location',
  })
})

test('ordinary browser proxy resolution ignores the configured proxy while HTTP keeps it', () => {
  const explicit = 'http://explicit.proxy:8080'
  const ordinary = new WebRunRuntime(ctx, localConfig({ proxy: explicit, isolated: false }), {
    browser: { async dispose() {} },
  })
  assert.equal(ordinary.proxyFor(new URL('https://example.test/')), explicit)
  assert.notEqual(ordinary.browserProxyFor(new URL('https://example.test/')), explicit)
  const isolated = new WebRunRuntime(ctx, localConfig({ proxy: explicit, isolated: true }), {
    browser: { async dispose() {} },
  })
  assert.equal(isolated.proxyFor(new URL('https://example.test/')), explicit)
  assert.equal(isolated.browserProxyFor(new URL('https://example.test/')), explicit)
})

test('read_range continues a truncated long line with char_offset', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig({ maxRangeChars: 24, maxRangeLines: 5 }), {})
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/long', mode: 'http' })
  const id = docIdFrom(opened)
  const first = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 1 })
  assert.match(first, /char_offset=(\d+)/)
  const offset = Number(/char_offset=(\d+)/.exec(first)[1])
  assert.ok(offset > 0)
  const second = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 1, char_offset: offset })
  assert.match(second, /: A+/)
  assert.notEqual(second, first)
})

test('documents expire actively and release live capacity without another access', async t => {
  const fake = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig({ documentTtlMs: 25, maxDocuments: 8, maxLiveSessions: 1 }), { browser: fake.tier })
  t.after(() => runtime.dispose())
  const agent = { id: 'ttl-agent' }
  const opened = await runtime.execute(agent, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  const id = docIdFrom(opened)
  assert.equal(fake.record.closes, 0)
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(fake.record.closes, 1)
  await assert.rejects(runtime.execute(agent, { action: 'find', doc_id: id, pattern: 'x' }), /unknown doc_id/)
})

test('plugin reload uses a new doc_id prefix so stale ids never refer to new documents', async t => {
  const origin = await htmlFixture(t)
  const firstRuntime = new WebRunRuntime(ctx, localConfig())
  const first = await firstRuntime.execute(undefined, { action: 'open', url: origin + '/article', mode: 'http' })
  const oldId = docIdFrom(first)
  await firstRuntime.dispose()

  const secondRuntime = new WebRunRuntime(ctx, localConfig())
  t.after(() => secondRuntime.dispose())
  const second = await secondRuntime.execute(undefined, { action: 'open', url: origin + '/more', mode: 'http' })
  const newId = docIdFrom(second)
  assert.notEqual(oldId, newId)
  assert.notEqual(oldId.split('-')[0], newId.split('-')[0])
  await assert.rejects(
    secondRuntime.execute(undefined, { action: 'read_range', doc_id: oldId, start: 1, end: 1 }),
    /unknown doc_id/,
  )
  assert.match(await secondRuntime.execute(undefined, { action: 'read_range', doc_id: newId, start: 1, end: 2 }), /More/)
})

test('open timeout and agent disposal during snapshot close the live page and commit nothing', async () => {
  let closeCount = 0
  let releaseSnapshot
  let snapshotStarted
  const started = new Promise(resolve => { snapshotStarted = resolve })
  const gate = new Promise(resolve => { releaseSnapshot = resolve })
  const session = () => ({
    page: {
      url: () => 'http://127.0.0.1/',
      content: async () => '<html><body><h1>Hi</h1></body></html>',
      evaluate: async () => {
        snapshotStarted()
        await gate
        return { title: 'Hi', controls: [] }
      },
    },
    blocked: { reason: undefined, code: undefined },
    async close() { closeCount += 1 },
  })
  const fakeBrowser = {
    disposed: false,
    async openLive(url) {
      const s = session()
      return { ok: true, status: 200, url, headers: {}, html: '<h1>Hi</h1>', truncated: false, timedOut: false, session: s }
    },
    async dispose() { this.disposed = true },
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, requestTimeoutMs: 30, browserTimeoutMs: 1000, actionSettleMs: 0 }), { browser: fakeBrowser })
  const startedAt = Date.now()
  await assert.rejects(
    runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/', mode: 'browser' }),
    /timed out/,
  )
  assert.ok(Date.now() - startedAt < 500, 'open timeout waited for stuck snapshot cleanup past the request deadline')
  assert.equal(closeCount, 1)
  releaseSnapshot()
  await runtime.dispose()

  // Agent disposed while snapshot is pending must not re-create agent state.
  let closeCount2 = 0
  let release2
  let started2
  const startedAgain = new Promise(resolve => { started2 = resolve })
  const gate2 = new Promise(resolve => { release2 = resolve })
  const fakeBrowser2 = {
    async openLive(url) {
      return {
        ok: true, status: 200, url, headers: {}, html: '<h1>Hi</h1>', truncated: false, timedOut: false,
        session: {
          page: {
            url: () => url,
            content: async () => '<h1>Hi</h1>',
            evaluate: async () => { started2(); await gate2; return { title: 'Hi', controls: [] } },
          },
          blocked: { reason: undefined, code: undefined },
          async close() { closeCount2 += 1 },
        },
      }
    },
    async dispose() {},
  }
  const runtime2 = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0 }), { browser: fakeBrowser2 })
  const agent = { id: 'dispose-during-snapshot' }
  const pending = runtime2.execute(agent, { action: 'open', url: 'http://127.0.0.1/', mode: 'browser' })
  await startedAgain
  await runtime2.closeAgent(agent)
  release2()
  await assert.rejects(pending, /disposed/)
  assert.equal(closeCount2, 1)
  assert.equal(runtime2.agents.size, 0)
  await runtime2.dispose()
})

test('an aborted live action closes the session and converges the underlying operation', async () => {
  let clicked = 0
  let closeCount = 0
  let clickStarted
  let releaseClick
  const started = new Promise(resolve => { clickStarted = resolve })
  const gate = new Promise(resolve => { releaseClick = resolve })
  const currentUrl = 'http://127.0.0.1/app'
  const session = {
    page: {
      url: () => currentUrl,
      content: async () => '<html><body><h1>Hi</h1><button>Go</button></body></html>',
      evaluate: async () => ({ title: 'Hi', controls: [{ ref: 1, tag: 'button', label: 'Go' }] }),
      evaluateHandle: refHandle,
      locator() {
        return {
          first() { return this },
          async count() { return 1 },
          async click() { clickStarted(); await gate; clicked += 1 },
        }
      },
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() { if (closeCount === 0) closeCount += 1 },
  }
  const fakeBrowser = {
    async openLive(url) {
      return { ok: true, status: 200, url, headers: {}, html: '<h1>Hi</h1>', truncated: false, timedOut: false, session }
    },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0, requestTimeoutMs: 5000 }), { browser: fakeBrowser })
  const opened = await runtime.execute(undefined, { action: 'open', url: currentUrl, mode: 'browser' })
  const id = docIdFrom(opened)
  const controller = new AbortController()
  const pending = runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 }, controller.signal)
  await started
  controller.abort()
  releaseClick()
  await assert.rejects(pending, /aborted/)
  assert.equal(closeCount, 1)
  await assert.rejects(runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 }), /no live browser page/)
  await runtime.dispose()
})

async function queuedPage(t) {
  const fake = liveBrowserFixture()
  const config = localConfig({ maxBrowserConcurrency: 1, maxDocuments: 1 })
  const browser = new BrowserTier(ctx, config)
  browser.openLive = fake.tier.openLive
  const runtime = new WebRunRuntime(ctx, config, { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  const doc_id = docIdFrom(opened)
  const run = (args, signal) => runtime.execute(undefined, { ...args, doc_id }, signal)
  return { browser, runtime, record: fake.record, run }
}

test('cancellation before and during slot handoff never leaks capacity or touches the page', async t => {
  const { browser, record, run } = await queuedPage(t)
  for (const handoff of [false, true]) {
    for (const args of [{ action: 'outline' }, { action: 'click', ref: 1 }]) {
      await browser.acquireRenderSlot()
      const controller = new AbortController()
      const pending = run(args, controller.signal)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(browser.renderWaiters.length, 1)
      if (handoff) browser.releaseRenderSlot()
      controller.abort()
      await assert.rejects(pending, /aborted/)
      if (!handoff) browser.releaseRenderSlot()
      assert.equal(browser.activeRenders, 0)
      assert.equal(browser.renderWaiters.length, 0)
      assert.equal(record.closes, 0)
      assert.equal(record.clicks, 0)
    }
  }
  assert.match(await run({ action: 'outline' }), /Controls:/)
})

test('a queued click reserves the document before reads, eviction and close', async t => {
  const { browser, runtime, record, run } = await queuedPage(t)
  await browser.acquireRenderSlot()
  const click = run({ action: 'click', ref: 1 })
  const find = run({ action: 'find', pattern: 'Clicked title' })
  const read = run({ action: 'read_range' })
  const close = run({ action: 'close' })
  const late = assert.rejects(run({ action: 'read_range' }), /unknown doc_id/)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(record.closes, 0)
  assert.equal(browser.renderWaiters.length, 1)
  await assert.rejects(runtime.storeDoc(undefined, {}), /documents are busy/)
  browser.releaseRenderSlot()
  assert.match(await click, /Action click completed/)
  assert.match(await find, /Found 1 match/)
  assert.match(await read, /Clicked title/)
  assert.match(await close, /Closed doc_id/)
  await late
  assert.equal(record.closes, 1)
  assert.equal(browser.activeRenders, 0)
})

test('a browser open stops waiting for another agent’s expired page at its deadline', async t => {
  const { tier, record } = liveBrowserFixture()
  const runtime = new WebRunRuntime(ctx, localConfig({ requestTimeoutMs: 30 }), { browser: tier })
  t.after(() => runtime.dispose())
  const gate = Promise.withResolvers()
  const expired = await runtime.storeDoc({}, { live: { close: () => gate.promise } })
  expired.lastAccess = 0
  const timer = setTimeout(gate.resolve, 1000)
  t.after(() => { clearTimeout(timer); gate.resolve() })
  const start = Date.now()
  await assert.rejects(runtime.execute({}, { action: 'open', mode: 'browser', url: 'https://192.0.2.1/' }), { code: 'WEB_FETCH_TIMEOUT' })
  assert.ok(Date.now() - start < 500)
  assert.equal(record.opens, 0)
})

test('close waits for an active live action instead of racing the page', async t => {
  const url = 'http://127.0.0.1/app'
  let closeCalls = 0
  let clicks = 0
  let started
  let releaseClick
  const clickStarted = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { releaseClick = resolve })
  const html = '<html><head><title>App</title></head><body><button>Go</button></body></html>'
  const session = {
    page: {
      url: () => url,
      content: async () => html,
      evaluate: async (fn) => {
        if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok', href: url, readyState: 'complete' }
        if (fn?.name === 'extractControlsInPage') {
          return {
            title: 'App',
            docToken: 'tok',
            href: url,
            readyState: 'complete',
            controls: [{ ref: 1, uid: 'c1', tag: 'button', label: 'Go' }],
          }
        }
        return undefined
      },
      evaluateHandle: refHandle,
      locator: () => ({
        first() { return this },
        async count() { return 1 },
        async evaluate() { return { disabled: false, blocked: false, focusable: true, editable: false, tag: 'button' } },
        async click() {
          started()
          await gate
          clicks += 1
        },
      }),
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    async close() { closeCalls += 1 },
  }
  const browser = {
    async openLive(target) {
      return { ok: true, status: 200, url: target, headers: {}, html, truncated: false, timedOut: false, session }
    },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig({ renderSettleMs: 0 }), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url, mode: 'browser' })
  const id = docIdFrom(opened)
  const clicking = runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 })
  await clickStarted
  let closed = false
  const closing = runtime.execute(undefined, { action: 'close', doc_id: id }).then((value) => {
    closed = true
    return value
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, false, 'close must wait for the active click')
  assert.equal(closeCalls, 0)
  releaseClick()
  assert.match(await clicking, /Action click completed/)
  assert.match(await closing, /Closed doc_id=/)
  assert.equal(clicks, 1)
  assert.equal(closeCalls, 1)
  await assert.rejects(runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 }), /unknown doc_id/)
})

test('request timeout bounds waiting for a busy document store lock', async t => {
  const url = 'https://192.0.2.1/a'
  const http = { async fetch() { return { url, statusCode: 200, kind: 'text', body: 'hello' } } }
  const runtime = new WebRunRuntime(ctx, Config({ requestTimeoutMs: 60, actionSettleMs: 0 }), { http })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url })
  const id = docIdFrom(opened)
  let release
  const held = runtime.withStateLock(runtime.anonymous, () => new Promise(resolve => { release = resolve }))
  await new Promise(resolve => setImmediate(resolve))
  const started = Date.now()
  await assert.rejects(
    runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'x' }),
    error => error?.code === 'WEB_FETCH_TIMEOUT',
  )
  assert.ok(Date.now() - started < 500, 'find waited for the state lock past the request deadline')
  release()
  await held
})

test('outline refreshes a live browser snapshot and updates refs', async () => {
  let state = '<html><head><title>Original</title></head><body><button>One</button></body></html>'
  const session = {
    page: {
      url: () => 'http://127.0.0.1/app',
      content: async () => state,
      evaluate: async () => state.includes('Changed')
        ? { title: 'Changed', controls: [{ ref: 1, tag: 'button', label: 'Two' }] }
        : { title: 'Original', controls: [{ ref: 1, tag: 'button', label: 'One' }] },
    },
    blocked: { reason: undefined, code: undefined },
    async close() {},
  }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: state, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0 }), { browser: fakeBrowser })
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  const id = docIdFrom(opened)
  assert.match(opened, /Title: Original/)
  state = '<html><head><title>Changed</title></head><body><button>Two</button></body></html>'
  const refreshed = await runtime.execute(undefined, { action: 'outline', doc_id: id })
  assert.match(refreshed, /Title: Changed/)
  assert.match(refreshed, /\[1\] button "Two"/)
  await runtime.dispose()
})

test('shell-like browser pages wait briefly for asynchronous rendering before the first snapshot', async t => {
  const shellHtml = '<html><head><title>SPA</title></head><body><div id="app">Loading</div><script src="/app.js"></script></body></html>'
  const loadedHtml = '<html><head><title>SPA</title></head><body><div id="app"><h1>Loaded title</h1><p>Async content arrived here after the shell.</p></div></body></html>'
  let content = shellHtml
  let polls = 0
  let networkIdleWait = 0
  const page = {
    url: () => 'http://127.0.0.1/spa',
    content: async () => {
      if (polls >= 2) content = loadedHtml
      return content
    },
    evaluate: async (fn) => {
      if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok-spa', href: 'http://127.0.0.1/spa', readyState: 'complete' }
      if (fn?.name === 'extractControlsInPage') return { title: 'SPA', docToken: 'tok-spa', href: 'http://127.0.0.1/spa', readyState: 'complete', controls: [] }
      return undefined
    },
    waitForLoadState: async (state) => {
      if (state === 'networkidle') networkIdleWait += 1
    },
    waitForTimeout: async () => {
      polls += 1
    },
  }
  const session = { page, blocked: { reason: undefined, code: undefined }, async close() {} }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: shellHtml, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({
    allowPrivateAddresses: true,
    actionSettleMs: 0,
    renderSettleMs: 2000,
    browserTimeoutMs: 1000,
  }), { browser: fakeBrowser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/spa', mode: 'browser' })
  assert.match(opened, /Title: SPA/)
  assert.match(opened, /Loaded title/)
  assert.match(opened, /Async content arrived here/)
  assert.doesNotMatch(opened, /still looks like an unrendered JavaScript shell/)
  assert.equal(networkIdleWait, 1)
  assert.ok(polls >= 2)
})

test('normal browser pages skip render settling and an unresolved shell gets a refresh hint', async t => {
  let waits = 0
  const normalPage = {
    url: () => 'http://127.0.0.1/normal',
    content: async () => '<html><head><title>Normal</title></head><body><h1>Ready immediately</h1><p>' + 'content '.repeat(60) + '</p></body></html>',
    evaluate: async (fn) => fn?.name === 'extractControlsInPage'
      ? { title: 'Normal', controls: [], readyState: 'complete' }
      : { token: 'tok-normal', href: 'http://127.0.0.1/normal', readyState: 'complete' },
    waitForLoadState: async () => { waits += 1 },
    waitForTimeout: async () => { waits += 1 },
  }
  const normalSession = { page: normalPage, blocked: { reason: undefined, code: undefined }, async close() {} }
  const normalBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: '<html></html>', truncated: false, timedOut: false, session: normalSession } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0, renderSettleMs: 500 }), { browser: normalBrowser })
  t.after(() => runtime.dispose())
  const normalOpened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/normal', mode: 'browser' })
  assert.match(normalOpened, /Ready immediately/)
  assert.equal(waits, 0, 'settle wait methods should not run for an already rendered page')

  const shellPage = {
    url: () => 'http://127.0.0.1/shell',
    content: async () => '<html><head><title>Shell</title></head><body><div id="root">Loading</div><script src="/app.js"></script></body></html>',
    evaluate: async (fn) => fn?.name === 'extractControlsInPage'
      ? { title: 'Shell', controls: [], readyState: 'complete' }
      : { token: 'tok-shell', href: 'http://127.0.0.1/shell', readyState: 'complete' },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
  }
  const shellSession = { page: shellPage, blocked: { reason: undefined, code: undefined }, async close() {} }
  const shellBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: '<div id="root">Loading</div><script src="/app.js"></script>', truncated: false, timedOut: false, session: shellSession } },
    async dispose() {},
  }
  const shellRuntime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0, renderSettleMs: 500 }), { browser: shellBrowser })
  t.after(() => shellRuntime.dispose())
  const shellOpened = await shellRuntime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/shell', mode: 'browser' })
  assert.match(shellOpened, /still looks like an unrendered JavaScript shell/)
  assert.match(shellOpened, /Call outline to refresh/)
  const doc_id = docIdFrom(shellOpened)
  const miss = await shellRuntime.execute(undefined, { action: 'find', doc_id, pattern: 'ready' })
  assert.match(miss, /Call outline to refresh.*\nNo matches/)
  assert.match(await shellRuntime.execute(undefined, { action: 'read_range', doc_id }), /Call outline to refresh/)
})

test('short rendered pages with script markers are not reported as unrendered shells', async t => {
  let waits = 0
  const page = {
    url: () => 'http://127.0.0.1/todo',
    content: async () => '<html><head><title>React • TodoMVC</title></head><body>'
      + '<div class="demo">This is just a demo of TodoMVC for testing, not the real TodoMVC app.</div>'
      + '<section><h1>todos</h1><input placeholder="What needs to be done?"></section>'
      + '<footer><p>Double-click to edit a todo</p><p>Created by Remo H. Jansen</p></footer>'
      + '<script src="js/director.js"></script><script src="js/bundle.js"></script></body></html>',
    evaluate: async (fn) => fn?.name === 'extractControlsInPage'
      ? { title: 'React • TodoMVC', controls: [{ ref: 1, tag: 'input', label: 'What needs to be done?' }], readyState: 'complete' }
      : { token: 'tok-todo', href: 'http://127.0.0.1/todo', readyState: 'complete' },
    waitForLoadState: async () => { waits += 1 },
    waitForTimeout: async () => { waits += 1 },
  }
  const session = { page, blocked: { reason: undefined, code: undefined }, async close() {} }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: '<div id="root"></div>', truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0, renderSettleMs: 500 }), { browser: fakeBrowser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/todo', mode: 'browser' })
  assert.match(opened, /# todos/)
  assert.doesNotMatch(opened, /still looks like an unrendered JavaScript shell/)
  assert.equal(waits, 0, 'rendered short pages should not trigger shell settling')
})

test('short static pages with two classic scripts are not reported as unrendered shells', async t => {
  let waits = 0
  const html = '<html><head><title>The Internet</title></head><body>'
    + '<a href="#content">Skip to content</a><h3>Add/Remove Elements</h3>'
    + '<button onclick="addElement()">Add Element</button>'
    + '<a href="https://elementalselenium.com/">Elemental Selenium</a>'
    + '<script src="/js/jquery.js"></script><script src="/js/functions.js"></script></body></html>'
  const page = {
    url: () => 'http://127.0.0.1/add_remove_elements/',
    content: async () => html,
    evaluate: async (fn) => fn?.name === 'extractControlsInPage'
      ? { title: 'The Internet', controls: [{ ref: 1, tag: 'button', label: 'Add Element' }], readyState: 'complete' }
      : { token: 'tok-internet', href: 'http://127.0.0.1/add_remove_elements/', readyState: 'complete' },
    waitForLoadState: async () => { waits += 1 },
    waitForTimeout: async () => { waits += 1 },
  }
  const session = { page, blocked: { reason: undefined, code: undefined }, async close() {} }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0, renderSettleMs: 500 }), { browser: fakeBrowser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/add_remove_elements/', mode: 'browser' })
  assert.match(opened, /Add\/Remove Elements/)
  assert.doesNotMatch(opened, /still looks like an unrendered JavaScript shell/)
  assert.equal(waits, 0)
})

test('browser outline can retrieve controls past maxControls and continue on that window', async t => {
  const controls = [
    { ref: 1, tag: 'button', label: 'One' },
    { ref: 2, tag: 'button', label: 'Two' },
  ]
  const page = {
    url: () => 'http://127.0.0.1/many-controls',
    content: async () => '<html><head><title>Many</title></head><body><h1>Form</h1><button>One</button><button>Two</button><button>Three</button></body></html>',
    evaluate: async (fn, arg) => {
      if (fn?.name === 'extractControlsInPage') {
        if (arg?.offset === 2) {
          return { title: 'Many', controls: [{ ref: 3, tag: 'button', label: 'Three' }], truncated: false, readyState: 'complete', docToken: 'tok-many', href: 'http://127.0.0.1/many-controls' }
        }
        return { title: 'Many', controls, truncated: true, readyState: 'complete', docToken: 'tok-many', href: 'http://127.0.0.1/many-controls' }
      }
      if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok-many', href: 'http://127.0.0.1/many-controls', readyState: 'complete' }
      return undefined
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {},
  }
  const session = { page, blocked: { reason: undefined, code: undefined }, async close() {} }
  const browser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: '<html></html>', truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, localConfig({ maxControls: 2 }), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/many-controls', mode: 'browser', response_length: 'long' })
  assert.match(opened, /More controls: outline start=3; headings: outline start=1/)
  const doc_id = docIdFrom(opened)
  const page2 = await runtime.execute(undefined, { action: 'outline', doc_id, start: 3 })
  assert.match(page2, /\[3\] button "Three"/)
  assert.doesNotMatch(page2, /More: outline|\[1\] button/)
  const first = await runtime.execute(undefined, { action: 'outline', doc_id })
  assert.match(first, /# Form \(line 1\)/)
  assert.match(first, /\[1\] button "One"/)
})

test('first browser snapshot waits briefly for hydration to replace DOM nodes', async t => {
  let hydrated = false
  let signatures = 0
  let waits = 0
  const initialHtml = '<html><head><title>Docs</title><script type="module" src="/app.js"></script></head>'
    + '<body><h1>Locators</h1><p>' + 'visible docs '.repeat(30) + '</p><button>Search (Meta+k)</button></body></html>'
  const hydratedHtml = initialHtml.replace('Search (Meta+k)', 'Search (Control+k)')
  const page = {
    url: () => 'http://127.0.0.1/docs',
    content: async () => hydrated ? hydratedHtml : initialHtml,
    evaluate: async (fn) => {
      if (fn?.name === 'readDocumentMarkerInPage') {
        return { token: 'tok-docs', href: 'http://127.0.0.1/docs', readyState: 'complete' }
      }
      if (fn?.name === 'readDomStabilitySignatureInPage') {
        signatures += 1
        if (signatures >= 2) hydrated = true
        return {
          signature: hydrated ? 'new' : 'old',
          href: 'http://127.0.0.1/docs',
          readyState: 'complete',
        }
      }
      if (fn?.name === 'extractControlsInPage') {
        return {
          title: 'Docs',
          docToken: 'tok-docs',
          href: 'http://127.0.0.1/docs',
          readyState: 'complete',
          controls: [{
            ref: 1,
            uid: hydrated ? 'new' : 'old',
            tag: 'button',
            label: hydrated ? 'Search (Control+k)' : 'Search (Meta+k)',
          }],
        }
      }
      return undefined
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => { waits += 1 },
  }
  const session = { page, blocked: { reason: undefined, code: undefined }, async close() {} }
  const browser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: initialHtml, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0, renderSettleMs: 2000 }), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/docs', mode: 'browser' })
  assert.match(opened, /Search \(Control\+k\)/)
  assert.doesNotMatch(opened, /Search \(Meta\+k\)/)
  assert.ok(waits >= 2, `expected hydration stability polls, got ${waits}`)
  assert.ok(signatures >= 3, `expected repeated signature reads, got ${signatures}`)
})

test('browser open waits for hydration after a shell finishes rendering', async t => {
  const url = 'http://127.0.0.1/app'
  const shellHtml = '<html><head><title>App</title><script type="module" src="/app.js"></script></head>'
    + '<body><div id="app">Loading</div></body></html>'
  const oldHtml = '<html><head><title>App</title><script type="module" src="/app.js"></script></head>'
    + '<body><h1>Loaded</h1><p>' + 'content '.repeat(30) + '</p><button>Old</button></body></html>'
  const newHtml = oldHtml.replace('Old', 'New')
  let phase = 'shell'
  let polls = 0
  let signatures = 0
  const page = {
    url: () => url,
    content: async () => phase === 'shell' ? shellHtml : (phase === 'old' ? oldHtml : newHtml),
    evaluate: async (fn) => {
      if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok', href: url, readyState: 'complete' }
      if (fn?.name === 'readDomStabilitySignatureInPage') {
        signatures += 1
        if (signatures >= 3) phase = 'new'
        return { signature: phase === 'new' ? 'new' : 'old', href: url, readyState: 'complete' }
      }
      if (fn?.name === 'extractControlsInPage') {
        return {
          title: 'App',
          docToken: 'tok',
          href: url,
          readyState: 'complete',
          controls: [{ ref: 1, uid: phase === 'new' ? 'c2' : 'c1', tag: 'button', label: phase === 'new' ? 'New' : 'Old' }],
        }
      }
      return undefined
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => {
      polls += 1
      if (phase === 'shell' && polls >= 1) phase = 'old'
    },
  }
  const session = { page, blocked: { reason: undefined, code: undefined }, async close() {} }
  const browser = {
    async openLive(target) {
      return { ok: true, status: 200, url: target, headers: {}, html: shellHtml, truncated: false, timedOut: false, session }
    },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({
    allowPrivateAddresses: true,
    actionSettleMs: 0,
    renderSettleMs: 2000,
    browserTimeoutMs: 2000,
  }), { browser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url, mode: 'browser' })
  assert.match(opened, /button "New"/)
  assert.doesNotMatch(opened, /button "Old"/)
  assert.ok(signatures >= 1, 'hydration signature was not polled after the shell rendered')
})

test('loading snapshots keep the refresh hint when HTML changes or settling is off', async t => {
  const url = 'http://127.0.0.1/load'
  for (const renderSettleMs of [500, 0]) {
    let polls = 0
    const loadingHtml = () => `<html><head><title>App</title></head><body>`
      + `<div id="app" class="load-${polls}">Loading ${polls}</div><script src="/app.js"></script></body></html>`
    const page = {
      url: () => url,
      content: async () => loadingHtml(),
      evaluate: async (fn) => {
        if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok', href: url, readyState: 'complete' }
        if (fn?.name === 'extractControlsInPage') {
          return { title: 'App', docToken: 'tok', href: url, readyState: 'complete', controls: [] }
        }
        return undefined
      },
      waitForLoadState: async () => {},
      waitForTimeout: async () => { polls += 1 },
    }
    const session = { page, blocked: { reason: undefined, code: undefined }, async close() {} }
    const html = loadingHtml()
    const browser = {
      async openLive(target) {
        return { ok: true, status: 200, url: target, headers: {}, html, truncated: false, timedOut: false, session }
      },
      async dispose() {},
    }
    const runtime = new WebRunRuntime(ctx, Config({
      allowPrivateAddresses: true,
      actionSettleMs: 0,
      renderSettleMs,
      browserTimeoutMs: 1000,
    }), { browser })
    try {
      const opened = await runtime.execute(undefined, { action: 'open', url, mode: 'browser' })
      assert.match(opened, /Call outline to refresh/, `renderSettleMs=${renderSettleMs}`)
    } finally {
      await runtime.dispose()
    }
  }
})

test('render settling polls for the full configured window', async t => {
  const url = 'http://127.0.0.1/slow'
  let polls = 0
  const loadingHtml = () => `<html><head><title>App</title></head><body>`
    + `<div id="app" class="load-${polls}">Loading</div><script src="/app.js"></script></body></html>`
  const page = {
    url: () => url,
    content: async () => loadingHtml(),
    evaluate: async (fn) => {
      if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok', href: url, readyState: 'complete' }
      if (fn?.name === 'extractControlsInPage') {
        return { title: 'App', docToken: 'tok', href: url, readyState: 'complete', controls: [] }
      }
      return undefined
    },
    waitForLoadState: async () => {},
    waitForTimeout: async () => { polls += 1 },
  }
  const session = { page, blocked: { reason: undefined, code: undefined }, async close() {} }
  const html = loadingHtml()
  const browser = {
    async openLive(target) {
      return { ok: true, status: 200, url: target, headers: {}, html, truncated: false, timedOut: false, session }
    },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({
    allowPrivateAddresses: true,
    actionSettleMs: 0,
    renderSettleMs: 12000,
    browserTimeoutMs: 15000,
  }), { browser })
  t.after(() => runtime.dispose())
  const started = Date.now()
  const opened = await runtime.execute(undefined, { action: 'open', url, mode: 'browser' })
  assert.ok(polls > 100, `expected more than 100 polls for a 12s window, got ${polls}`)
  assert.ok(Date.now() - started < 5000, 'the immediate fake waits should not take real time')
  assert.match(opened, /Call outline to refresh/)
})

test('actions wait for request and navigation activity triggered by the action before snapshotting', async t => {
  let currentUrl = 'http://127.0.0.1/repo'
  let state = '<html><head><title>Repo</title></head><body><h1>Repository</h1><p>' + 'repo content '.repeat(40) + '</p><a href="/repo/issues">Issues</a></body></html>'
  const activity = { seq: 0, lastActivity: Date.now(), pending: new Map() }
  const session = {
    activity,
    blocked: { reason: undefined, code: undefined },
    page: {
      url: () => currentUrl,
      content: async () => state,
      evaluate: async (fn) => {
        if (fn?.name === 'readDocumentMarkerInPage') return { token: 'tok-repo', href: currentUrl, readyState: 'complete' }
        if (fn?.name === 'extractControlsInPage') {
          return currentUrl.endsWith('/issues')
            ? { title: 'Issues', docToken: 'tok-repo', href: currentUrl, readyState: 'complete', controls: [{ ref: 1, tag: 'a', label: 'New issue' }] }
            : { title: 'Repo', docToken: 'tok-repo', href: currentUrl, readyState: 'complete', controls: [{ ref: 1, tag: 'a', label: 'Issues' }] }
        }
        return undefined
      },
      evaluateHandle: refHandle,
      locator: () => ({
        first() { return this },
        async count() { return 1 },
        async click() {
          activity.seq += 1
          activity.lastActivity = Date.now()
          activity.pending.set('fetch issues', 1)
          setTimeout(() => {
            currentUrl = 'http://127.0.0.1/repo/issues'
            state = '<html><head><title>Issues</title></head><body><h1>Issues</h1><p>' + 'issue rows '.repeat(40) + '</p></body></html>'
            activity.pending.delete('fetch issues')
            activity.seq += 1
            activity.lastActivity = Date.now()
          }, 60)
        },
        async fill() {},
        async press() {},
      }),
      waitForLoadState: async () => {},
      waitForTimeout: (ms) => new Promise(resolve => setTimeout(resolve, ms)),
    },
    async close() {},
  }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: state, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({
    allowPrivateAddresses: true,
    actionSettleMs: 0,
    renderSettleMs: 1000,
    browserTimeoutMs: 1000,
  }), { browser: fakeBrowser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: currentUrl, mode: 'browser' })
  const id = docIdFrom(opened)
  const clicked = await runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 })
  assert.match(clicked, /http:\/\/127\.0\.0\.1\/repo\/issues/)
  assert.match(clicked, /Title: Issues/)
  assert.doesNotMatch(clicked, /Title: Repo/)
  const range = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 5 })
  assert.match(range, /issue rows/)
})

test('live navigation into a challenge page is rejected without committing or leaving refs actionable', async t => {
  let state = '<html><body><h1>Normal</h1><button>Old button</button></body></html>'
  let nav = { seq: 1, status: 200, headers: { 'content-type': 'text/html' }, url: 'http://127.0.0.1/app' }
  let closed = 0
  let clicks = 0
  const session = {
    page: {
      url: () => nav.url,
      content: async () => state,
      evaluate: async () => state.includes('Normal') ? { title: '', controls: [{ ref: 1, tag: 'button', label: 'Old button' }] } : { title: '', controls: [{ ref: 1, tag: 'button', label: 'New button' }] },
      locator() {
        return {
          first() { return this },
          async count() { return 1 },
          async click() { clicks += 1 },
          async fill() {},
          async press() {},
        }
      },
      async reload() {
        state = '<html><head><title>Just a moment</title></head><body>Checking your browser</body></html>'
        nav = { seq: 2, status: 403, headers: { 'content-type': 'text/html' }, url: 'http://127.0.0.1/app' }
      },
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    lastNavigation: async () => nav,
    async close() { closed += 1 },
  }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: state, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0 }), { browser: fakeBrowser })
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  const id = docIdFrom(opened)
  await assert.rejects(runtime.execute(undefined, { action: 'reload', doc_id: id }), /anti-bot challenge/)
  assert.equal(closed, 1)
  const range = await runtime.execute(undefined, { action: 'read_range', doc_id: id })
  assert.match(range, /Normal/)
  assert.doesNotMatch(range, /Checking your browser|Just a moment/)
  await assert.rejects(runtime.execute(undefined, { action: 'click', doc_id: id, ref: 1 }), /no live browser page/)
  assert.equal(clicks, 0)
  await assert.rejects(runtime.execute(undefined, { action: 'outline', doc_id: id }), /no live browser page/)
})

test('only replace inherited web_fetch while web_run is available across preset switches', async () => {
  let available = false
  let disposed = 0
  const listeners = new Map()
  const restrictions = []
  const shadowSections = []
  const agent = {
    id: 'agent-dynamic',
    ctx: {
      tools: {
        restrict(filter) {
          restrictions.push(filter)
          listeners.get('tools/change')()
          return () => { disposed++; listeners.get('tools/change')() }
        },
      },
      systemPrompt: {
        section(definition) {
          shadowSections.push(definition)
          return () => {}
        },
      },
    },
  }
  const tools = {
    getAll() { return [] },
    register() { return () => {} },
    get(name) { return available && name === 'web_run' ? { name } : undefined },
  }
  const harness = {
    logger: ctx.logger,
    tools,
    systemPrompt: {
      getSectionOrder(name) { return name === 'TOOL_WEB_FETCH' ? 2100 : 2000 },
      section() { return () => {} },
    },
    effect(factory) {
      const iterator = factory()
      const next = iterator.next()
      harness.cleanup = typeof next.value === 'function' ? next.value : undefined
      return () => {}
    },
    on(event, handler) { listeners.set(event, handler); return () => {} },
    inject() {},
  }
  apply(harness, Config({}))
  assert.equal(listeners.has('tools/change'), true)
  listeners.get('agent/created')({ agent })
  assert.equal(restrictions.length, 0)
  assert.equal(shadowSections.length, 0)
  available = true
  listeners.get('tools/change')()
  assert.deepEqual(restrictions, [{ deny: ['web_fetch'] }])
  assert.deepEqual(shadowSections.map(section => section.name), ['tool:web_fetch', 'tool:web_search'])
  assert.equal(shadowSections[0].text(), '')
  assert.equal(shadowSections[1].text(), '')
  available = false
  listeners.get('tools/change')()
  assert.equal(disposed, 1)
  available = true
  listeners.get('tools/change')()
  assert.equal(restrictions.length, 2)
  await harness.cleanup?.()
  assert.equal(disposed, 2)
  assert.equal(restrictions.length, 2)
})

test('plugin apply installs agent guards on agents already live at load or reload', async () => {
  const restrictions = []
  const shadowSections = []
  let disposed = 0
  const agent = {
    id: 'agent-existing',
    ctx: {
      tools: {
        restrict(filter) {
          restrictions.push(filter)
          return () => { disposed += 1 }
        },
      },
      systemPrompt: {
        section(definition) {
          shadowSections.push(definition)
          return () => { disposed += 1 }
        },
      },
    },
  }
  const harness = {
    logger: ctx.logger,
    tools: {
      getAll() { return [] },
      register() { return () => {} },
      get(name) { return name === 'web_run' ? { name } : undefined },
    },
    systemPrompt: {
      getSectionOrder(name) { return name === 'TOOL_WEB_FETCH' ? 2100 : 2000 },
      section() { return () => {} },
    },
    effect(factory) {
      const iterator = factory()
      const next = iterator.next()
      harness.cleanup = typeof next.value === 'function' ? next.value : undefined
      return () => {}
    },
    on() { return () => {} },
    inject(_services, callback) {
      callback({ agents: { list: () => [agent] } })
    },
  }
  apply(harness, Config({}))
  assert.deepEqual(restrictions, [{ deny: ['web_fetch'] }])
  assert.deepEqual(shadowSections.map(section => section.name), ['tool:web_fetch', 'tool:web_search'])
  await harness.cleanup?.()
  assert.equal(disposed, 3)
})

test('prompt shadows read PTC root bindings when the root lookup only exposes run_code', async () => {
  const listeners = new Map()
  const shadowSections = []
  const bindings = new Set(['web_search', 'web_run'])
  const agent = {
    id: 'agent-ptc',
    ctx: {
      tools: {
        restrict() { return () => {} },
      },
      systemPrompt: {
        section(definition) {
          shadowSections.push(definition)
          return () => {}
        },
      },
    },
  }
  const harness = {
    logger: ctx.logger,
    tools: {
      getAll() { return [{ name: 'run_code' }] },
      get(name) { return name === 'run_code' ? { name } : undefined },
      selectRoot() {
        return {
          bindings(scope) {
            assert.equal(scope, agent)
            return [...bindings].map(name => ({ name }))
          },
        }
      },
      register() { return () => {} },
    },
    systemPrompt: {
      getSectionOrder(name) { return name === 'TOOL_WEB_FETCH' ? 2100 : 2000 },
      section() { return () => {} },
    },
    effect(factory) {
      const iterator = factory()
      const next = iterator.next()
      harness.cleanup = typeof next.value === 'function' ? next.value : undefined
      return () => {}
    },
    on(event, handler) { listeners.set(event, handler); return () => {} },
    inject() {},
  }
  apply(harness, Config({}))
  listeners.get('agent/created')({ agent })
  assert.deepEqual(shadowSections.map(section => section.name), ['tool:web_fetch', 'tool:web_search'])
  assert.equal(shadowSections[0].text(), '')
  assert.match(shadowSections[1].text(), /Use the returned source snippets/)
  assert.doesNotMatch(shadowSections[1].text(), /web_fetch/)
  bindings.add('web_fetch')
  assert.match(shadowSections[0].text(), /web_fetch returns external/)
  assert.match(shadowSections[1].text(), /Follow up with web_fetch/)
  bindings.clear()
  assert.equal(shadowSections[0].text(), '')
  assert.equal(shadowSections[1].text(), '')
  await harness.cleanup?.()
})

test('prompt shadows read PTC bindings through an execution-host wrapper without bindings()', async () => {
  const listeners = new Map()
  const shadowSections = []
  const agent = {
    id: 'agent-ptc-host',
    ctx: {
      tools: {
        restrict() { return () => {} },
      },
      systemPrompt: {
        section(definition) {
          shadowSections.push(definition)
          return () => {}
        },
      },
    },
  }
  const harness = {
    logger: ctx.logger,
    tools: {
      getAll() { return [{ name: 'run_code' }] },
      get(name) { return name === 'run_code' ? { name } : undefined },
      selectRoot() {
        // Shape of ExecHostToolRegistry: only get/getAll, no bindings().
        return {
          get() { return undefined },
          getAll() { return [{ name: 'run_code' }] },
        }
      },
      selectBaseRoot(scope) {
        assert.equal(scope, agent)
        return {
          bindings() {
            return [{ name: 'web_search' }, { name: 'web_run' }]
          },
        }
      },
      register() { return () => {} },
    },
    systemPrompt: {
      getSectionOrder(name) { return name === 'TOOL_WEB_FETCH' ? 2100 : 2000 },
      section() { return () => {} },
    },
    effect(factory) {
      const iterator = factory()
      const next = iterator.next()
      if (typeof next.value === 'function') harness.cleanup = next.value
      return () => {}
    },
    on(event, handler) { listeners.set(event, handler); return () => {} },
    inject() {},
  }
  apply(harness, Config({}))
  listeners.get('agent/created')({ agent })
  assert.deepEqual(shadowSections.map(section => section.name), ['tool:web_fetch', 'tool:web_search'])
  assert.equal(shadowSections[0].text(), '')
  assert.match(shadowSections[1].text(), /Use the returned source snippets/)
  assert.doesNotMatch(shadowSections[1].text(), /web_fetch/)
  await harness.cleanup?.()
})


test('output fields are bounded even for very long links and notice precedes page content', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig({ openPreviewChars: 12, openPreviewLines: 1, actionSettleMs: 0 }), {})
  t.after(() => runtime.dispose())
  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/longhref', mode: 'http' })
  assert.ok(opened.length < 2500, `output length ${opened.length}`)
  const noticeAt = opened.indexOf('External web content follows')
  assert.ok(noticeAt >= 0)
  assert.ok(noticeAt < opened.indexOf('Title:'))
  assert.doesNotMatch(opened, /Outline:|Links:/)
  const outline = await runtime.execute(undefined, { action: 'outline', doc_id: docIdFrom(opened) })
  assert.ok(outline.indexOf('External web content follows') >= 0)
  assert.ok(outline.indexOf('External web content follows') < outline.indexOf('Outline:'))
  const hugePattern = await runtime.execute(undefined, { action: 'find', doc_id: docIdFrom(opened), pattern: 'z'.repeat(5000) })
  assert.ok(hugePattern.length < 1000, `huge find pattern output ${hugePattern.length}`)
})
