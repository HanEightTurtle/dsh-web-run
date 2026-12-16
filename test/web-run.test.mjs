import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { Config, apply, WebRunRuntime } from '../index.js'
import { validateFetchDestination } from '../lib/policy.js'

const ctx = { logger: { debug() {}, warn() {}, info() {} } }
const localConfig = (overrides = {}) => Config({ allowPrivateAddresses: true, actionSettleMs: 0, ...overrides })

/** Local HTML server for the HTTP document model tests. */
async function htmlFixture(t) {
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'text/html; charset=utf-8')
    const pathname = new URL(request.url, 'http://fixture.invalid').pathname
    if (pathname === '/article') {
      response.end(`<!doctype html><html><head><title>Fixture article</title></head><body>
        <nav><a href="/home">Home</a></nav>
        <main><h1>Main title</h1><p>Alpha paragraph with needle value.</p>
        <h2>Details</h2><p>Second paragraph.</p>
        <a href="/more">More info</a></main></body></html>`)
    } else if (pathname === '/shell') {
      response.end('<div id="root">loading</div><script src="/app.js"></script>')
    } else if (pathname === '/more') {
      response.end('<html><body><h1>More</h1><p>extra page</p></body></html>')
    } else if (pathname === '/long') {
      response.end('<html><body><p>' + 'A'.repeat(80) + '</p></body></html>')
    } else if (pathname === '/longhref') {
      response.end('<html><body><h1>Links</h1><a href="/' + 'x'.repeat(32000) + '">' + 'L'.repeat(200) + '</a></body></html>')
    } else if (pathname === '/secretlink') {
      response.end('<html><body><h1>Secret link</h1><a href="/next?token=TOPSECRET&author=alice">Next</a></body></html>')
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
  const match = /doc_id=(d\d+)/.exec(output)
  assert.ok(match, `no doc_id in output: ${output}`)
  return match[1]
}

test('HTTP documents expose open/outline/find/read_range and reject interaction', async t => {
  const origin = await htmlFixture(t)
  const runtime = new WebRunRuntime(ctx, localConfig())
  t.after(() => runtime.dispose())

  const opened = await runtime.execute(undefined, { action: 'open', url: origin + '/article', mode: 'http' })
  assert.match(opened, /doc_id=d1 \(http, HTTP 200\)/)
  assert.match(opened, /Title: Fixture article/)
  assert.match(opened, /# Main title \(line/)
  assert.match(opened, /Preview:/)
  assert.match(opened, /static HTTP document/i)
  const id = docIdFrom(opened)
  assert.ok(!opened.includes('Second paragraph') || opened.includes('Preview:'))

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
  assert.match(range, /Read doc_id=d1 lines 1-8/)
  assert.match(range, /Main title/)
  assert.match(range, /Alpha paragraph/)

  const limited = await runtime.execute(undefined, { action: 'read_range', doc_id: id, start: 1, end: 999, maxRangeLines: undefined })
  assert.match(limited, /Range truncated at line/)

  for (const action of ['click', 'type', 'press', 'scroll', 'back', 'forward', 'reload']) {
    await assert.rejects(
      runtime.execute(undefined, { action, doc_id: id, ref: 1, text: 'x', key: 'Enter' }),
      /requires a live browser page.*mode: "browser"/s,
      action,
    )
  }

  const closed = await runtime.execute(undefined, { action: 'close', doc_id: id })
  assert.match(closed, /Closed doc_id=d1/)
  await assert.rejects(runtime.execute(undefined, { action: 'find', doc_id: id, pattern: 'x' }), /unknown doc_id/)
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
  assert.deepEqual(fake.record.scrolls.at(-1), [{ direction: 'down', amount: 300 }])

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
  assert.match(second, /doc_id=d2/)
  assert.equal(fake.record.closes, 1)
  await assert.rejects(runtime.execute(agent, { action: 'find', doc_id: firstId, pattern: 'x' }), /unknown doc_id/)
  await new Promise(resolve => setTimeout(resolve, 60))
  await assert.rejects(runtime.execute(agent, { action: 'find', doc_id: 'd2', pattern: 'x' }), /unknown doc_id/)
  assert.equal(fake.record.closes, 2)

  const another = await runtime.execute(agent, { action: 'open', url: origin + '/app?3', mode: 'browser' })
  assert.match(another, /doc_id=d3/)
  await runtime.closeAgent(agent)
  assert.equal(fake.record.closes, 3)
  await runtime.dispose()
  assert.equal(fake.tier.disposed, true)
})

test('apply hides an inherited web_fetch tool per agent and restores it on unload', async () => {
  const listeners = new Map()
  const restrictions = []
  let disposedRestriction = 0
  const agent = {
    id: 'agent-hide',
    ctx: {
      tools: {
        restrict(filter) {
          restrictions.push(filter)
          return () => { disposedRestriction += 1 }
        },
      },
    },
  }
  const tools = {
    register() { return () => {} },
    get(name, scope) {
      if (name === 'web_fetch' && scope === agent) return { name: 'web_fetch' }
      if (name === 'web_run') return { name: 'web_run' }
      return undefined
    },
  }
  let cleanup
  const harness = {
    logger: ctx.logger,
    tools,
    systemPrompt: {
      getSectionOrder() { return 2100 },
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
  listeners.get('agent/created')({ agent })
  assert.equal(restrictions.length, 1)
  listeners.get('agent/disposed')({ agent })
  assert.equal(disposedRestriction, 1)
  assert.equal(typeof cleanup, 'function')
  await cleanup()
})

test('plugin apply registers web_run, prompt guidance and validates config', async () => {
  const registered = []
  const sections = []
  let disposed = false
  const harness = {
    logger: ctx.logger,
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
      get() { return { name: 'web_run' } },
    },
    systemPrompt: {
      getSectionOrder(name) { assert.equal(name, 'TOOL_WEB_FETCH'); return 2100 },
      section(section) { sections.push(section); return () => {} },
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
  assert.equal(sections.length, 1)
  assert.equal(sections[0].name, 'tool:web_run')
  assert.match(sections[0].text({}), /web_search/)
  assert.match(sections[0].text({}), /mode: "browser"/)
  assert.equal(typeof harness.cleanup, 'function')
  await harness.cleanup()
  disposed = true
  assert.equal(disposed, true)

  assert.throws(() => apply({ ...harness, logger: ctx.logger }, Config({ requestTimeoutMs: 0 })), /requestTimeoutMs/)
  assert.throws(() => apply(harness, Config({ maxRangeLines: 0 })), /maxRangeLines/)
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
        locator(selector) {
          return locatorFor(selector)
        },
        getByText() {
          return locatorFor('label')
        },
        async evaluate(fn, ...args) {
          if (typeof fn === 'function' && String(fn).includes('document.readyState')) return record.readyState
          if (fn?.name === 'extractControlsInPage') return { title: 'App fixture', controls: controls() }
          if (fn?.name === 'findLabelTargetInPage') {
            const query = args[0]
            record.labelQueries.push(query)
            const label = String(query?.label ?? '').trim().toLowerCase()
            const action = query?.action
            if (label === 'go' && action !== 'type') return { found: true }
            if (label === 'search') return { found: true }
            if (label === 'disabled') return { found: false, reason: 'disabled' }
            return { found: false, reason: 'not-found' }
          }
          if (fn?.name === 'scrollPageInPage') {
            if (args.length > 1 || (args[0] !== undefined && (typeof args[0] !== 'object' || args[0] === null || Array.isArray(args[0])))) {
              throw new Error('Too many arguments. If you need to pass more than 1 argument to the function wrap them in an object.')
            }
            record.scrolls.push(args)
            return undefined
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
  await runtime.execute(agent, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  assert.equal(fake.record.closes, 0)
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.equal(fake.record.closes, 1)
  await assert.rejects(runtime.execute(agent, { action: 'find', doc_id: 'd1', pattern: 'x' }), /unknown doc_id/)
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
  await assert.rejects(
    runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/', mode: 'browser' }),
    /timed out/,
  )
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

test('live navigation into a challenge page is rejected after reload', async () => {
  let state = '<html><body><h1>Normal</h1></body></html>'
  let nav = { seq: 1, status: 200, headers: { 'content-type': 'text/html' }, url: 'http://127.0.0.1/app' }
  const session = {
    page: {
      url: () => nav.url,
      content: async () => state,
      evaluate: async () => ({ title: '', controls: [] }),
      async reload() {
        state = '<html><head><title>Just a moment</title></head><body>Checking your browser</body></html>'
        nav = { seq: 2, status: 403, headers: { 'content-type': 'text/html' }, url: 'http://127.0.0.1/app' }
      },
      waitForLoadState: async () => {},
      waitForTimeout: async () => {},
    },
    blocked: { reason: undefined, code: undefined },
    lastNavigation: async () => nav,
    async close() {},
  }
  const fakeBrowser = {
    async openLive(url) { return { ok: true, status: 200, url, headers: {}, html: state, truncated: false, timedOut: false, session } },
    async dispose() {},
  }
  const runtime = new WebRunRuntime(ctx, Config({ allowPrivateAddresses: true, actionSettleMs: 0 }), { browser: fakeBrowser })
  const opened = await runtime.execute(undefined, { action: 'open', url: 'http://127.0.0.1/app', mode: 'browser' })
  const id = docIdFrom(opened)
  await assert.rejects(runtime.execute(undefined, { action: 'reload', doc_id: id }), /anti-bot challenge/)
  await runtime.dispose()
})

test('tools/change installs the web_fetch restriction when a later preset introduces it', async () => {
  const listeners = new Map()
  const restrictions = []
  let fetchVisible = false
  const agent = {
    id: 'agent-dynamic',
    ctx: {
      tools: {
        restrict(filter) {
          restrictions.push(filter)
          return () => {}
        },
      },
    },
  }
  const tools = {
    register() { return () => {} },
    get(name, scope) {
      if (name === 'web_fetch' && scope === agent && fetchVisible) return { name: 'web_fetch' }
      if (name === 'web_run') return { name: 'web_run' }
      return undefined
    },
  }
  const harness = {
    logger: ctx.logger,
    tools,
    systemPrompt: { getSectionOrder() { return 2100 }, section() { return () => {} } },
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
  assert.equal(restrictions.length, 0)
  fetchVisible = true
  listeners.get('tools/change')()
  assert.deepEqual(restrictions, [{ deny: ['web_fetch'] }])
  listeners.get('tools/change')()
  assert.equal(restrictions.length, 1)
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
  assert.ok(noticeAt < opened.indexOf('Outline:'))
  const outline = await runtime.execute(undefined, { action: 'outline', doc_id: docIdFrom(opened) })
  assert.ok(outline.indexOf('External web content follows') >= 0)
  assert.ok(outline.indexOf('External web content follows') < outline.indexOf('Outline:'))
})
