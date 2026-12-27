import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createContext, runInContext } from 'node:vm'
import domino from '@mixmark-io/domino'
import {
  classifyContentType,
  decodeBody,
  requireContentType,
  truncateChars,
  validateFetchUrl,
  validateFetchDestination,
  isBlockedAddress,
  redactDisplayUrl,
  truncateHtml,
  stripNonContentHtml,
  prepareHtmlForConversion,
} from '../lib/policy.js'
import {
  challengeEvidence,
  convertedShell,
  escalationReason,
  looksLikeChallenge,
  looksLikeShell,
  visibleTextLength,
} from '../lib/classify.js'
import { analyzeContent, exceedsConversionDepth, extractControlsInPage, parseHtmlDocument, snapshotControls } from '../lib/document.js'

const headers = (entries = {}) => ({ get: (name) => entries[name.toLowerCase()] ?? null })

test('validateFetchUrl accepts public http and https and blocks private destinations by default', () => {
  assert.equal(validateFetchUrl('https://example.com/a?b=1').host, 'example.com')
  assert.throws(() => validateFetchUrl('http://127.0.0.1:8080/'), { code: 'WEB_BLOCKED_URL' })
  assert.throws(() => validateFetchUrl('http://169.254.169.254/latest/meta-data/'), { code: 'WEB_BLOCKED_URL' })
  assert.equal(validateFetchUrl('http://127.0.0.1:8080/', { allowPrivateAddresses: true }).protocol, 'http:')
})

test('isBlockedAddress covers IPv4/IPv6 private, loopback and embedded ranges', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', '::', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::a00:1']) {
    assert.equal(isBlockedAddress(address), true, address)
  }
  for (const address of [
    '8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8',
    // Other reserved ranges are not local/private and are allowed.
    '198.18.0.10', '192.0.2.1', '198.51.100.1', '203.0.113.1', '224.0.0.1',
    '2001:db8::1', '100::1', 'ff02::1', '::ffff:198.18.0.10',
  ]) {
    assert.equal(isBlockedAddress(address), false, address)
  }
  assert.equal(validateFetchUrl('http://127.0.0.1./', { allowPrivateAddresses: true }).hostname, '127.0.0.1')
  assert.throws(() => validateFetchUrl('http://127.0.0.1./'), { code: 'WEB_BLOCKED_URL' })
})

test('validateFetchDestination rejects hostnames resolving to private addresses', async () => {
  await assert.rejects(
    validateFetchDestination('https://rebind.example/', { lookup: async () => [{ address: '127.0.0.1', family: 4 }] }),
    { code: 'WEB_BLOCKED_URL' },
  )
  const url = await validateFetchDestination('https://public.example/', { lookup: async () => [{ address: '93.184.216.34', family: 4 }] })
  assert.equal(url.host, 'public.example')
})

test('validateFetchDestination allows fake-IP and other non-local reserved ranges while private answers stay blocked', async () => {
  const fake = await validateFetchDestination('https://fakeip.example/', {
    lookup: async () => [{ address: '198.18.0.10', family: 4 }],
  })
  assert.equal(fake.host, 'fakeip.example')
  assert.equal(validateFetchUrl('http://198.18.0.10/').host, '198.18.0.10')
  await assert.rejects(
    validateFetchDestination('https://mixed.example/', {
      lookup: async () => [
        { address: '198.18.0.10', family: 4 },
        { address: '10.0.0.5', family: 4 },
      ],
    }),
    { code: 'WEB_BLOCKED_URL' },
  )
  await assert.rejects(
    validateFetchDestination('https://private.example/', {
      lookup: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
    }),
    { code: 'WEB_BLOCKED_URL' },
  )
})

test('validateFetchUrl rejects unsupported shapes', () => {
  assert.equal(validateFetchUrl('https://example.com').href, 'https://example.com/')
  assert.throws(() => validateFetchUrl('   '), { code: 'WEB_INVALID_URL' })
  assert.throws(() => validateFetchUrl('ftp://example.com/'), { code: 'WEB_INVALID_URL' })
  assert.throws(() => validateFetchUrl('https://user:pass@example.com/'), { code: 'WEB_BLOCKED_URL' })
  assert.throws(() => validateFetchUrl(`https://example.com/${'a'.repeat(2100)}`), { code: 'WEB_INVALID_URL' })
})

test('classifyContentType maps media types to seam kinds', () => {
  assert.equal(classifyContentType('text/html; charset=utf-8'), 'html')
  assert.equal(classifyContentType('application/xhtml+xml'), 'html')
  assert.equal(classifyContentType('text/plain'), 'text')
  assert.equal(classifyContentType('application/json'), 'text')
  assert.equal(classifyContentType('application/ld+json'), 'text')
  assert.equal(classifyContentType('application/xml'), 'text')
  assert.equal(classifyContentType('application/pdf'), undefined)
  assert.equal(classifyContentType('image/png'), undefined)
  assert.equal(classifyContentType(undefined), undefined)
  assert.equal(classifyContentType('   '), undefined)
  assert.equal(classifyContentType('application/javascript'), undefined)
  assert.throws(() => requireContentType(undefined), { code: 'WEB_UNSUPPORTED_CONTENT_TYPE' })
})

test('decodeBody honors the declared charset, defaults to utf-8, and rejects unknown labels', () => {
  assert.equal(decodeBody(new Uint8Array([0x68, 0x69]), 'text/plain; charset=utf-8'), 'hi')
  assert.equal(decodeBody(new Uint8Array([0x68, 0x69]), 'text/plain; charset="utf-8"'), 'hi')
  assert.equal(decodeBody(new Uint8Array([0x68, 0x69]), 'text/plain'), 'hi')
  assert.equal(decodeBody(new Uint8Array([0x80]), 'text/plain; charset=windows-1252'), '€')
  assert.throws(
    () => decodeBody(new Uint8Array([0x68, 0x69]), 'text/plain; charset=not-a-label'),
    { code: 'WEB_UNSUPPORTED_CONTENT_TYPE' },
  )
  assert.equal(decodeBody(new Uint8Array([0x68, 0x69]), 'text/plain; charset=utf-8,gbk'), 'hi')
  assert.throws(
    () => decodeBody(new Uint8Array([0xff]), 'text/plain; charset=utf-8,gbk'),
    { code: 'WEB_UNSUPPORTED_CONTENT_TYPE' },
  )
  assert.equal(
    decodeBody(new Uint8Array([0xe4, 0xb8]), 'text/plain; charset=utf-8,gbk', { truncatedByBytes: true }),
    '',
  )
})

test('truncateChars reports the cut', () => {
  assert.deepEqual(truncateChars('abcd', 4), { text: 'abcd', truncated: false })
  assert.deepEqual(truncateChars('abcde', 4), { text: 'abcd', truncated: true })
})

test('text, HTML and title limits never split surrogate pairs', () => {
  const cut = truncateChars('a📘b', 2)
  assert.equal(cut.text, 'a')
  assert.equal(cut.truncated, true)
  assert.equal(cut.text.isWellFormed(), true)
  for (const [cap, text] of [[8, '<p>Hello'], [9, '<p>Hello'], [10, '<p>Hello📘']]) {
    assert.deepEqual(prepareHtmlForConversion('<p>Hello📘 world</p>', cap), { text, truncated: true })
  }
  const title = parseHtmlDocument(`<title>${'📘'.repeat(101)}</title>`, 'https://fixture.invalid/').title
  assert.equal(title.isWellFormed(), true)
  assert.ok(title.length <= 200)
})

test('redactDisplayUrl hides bracketed, camelCase, credential and fragment values', () => {
  assert.equal(redactDisplayUrl('https://x.test/?token[]=SECRET'), 'https://x.test/?token[]=[redacted]')
  assert.equal(redactDisplayUrl('https://x.test/?auth[token]=SECRET'), 'https://x.test/?auth[token]=[redacted]')
  assert.equal(redactDisplayUrl('https://x.test/?accessToken=SECRET'), 'https://x.test/?accessToken=[redacted]')
  assert.equal(redactDisplayUrl('https://alice:SECRET@x.test/path'), 'https://[redacted]@x.test/path')
  assert.equal(redactDisplayUrl('  //alice:SECRET@x.test/'), '  //[redacted]@x.test/')
  assert.equal(redactDisplayUrl('https://x.test/#access_token=SECRET'), 'https://x.test/#access_token=[redacted]')
  assert.equal(redactDisplayUrl('https://x.test/?author=alice&q=hello'), 'https://x.test/?author=alice&q=hello')
})

test('visibleTextLength ignores scripts, styles and markup', () => {
  const html = '<html><head><style>body{x:1}</style><script>var a = 1</script></head>'
    + '<body><!-- hidden --><h1>Hello</h1><p>world</p></body></html>'
  assert.equal(visibleTextLength(html), 'Hello world'.length)
})

test('a truncated script, style or comment cannot make a shell look populated', () => {
  for (const start of ['<script type="text/javascript">', '<style>', '<!--']) {
    const html = `<div id="root">loading</div>${start}${'x'.repeat(100_000)}`.slice(0, 100_000)
    assert.equal(visibleTextLength(html), 'loading'.length)
    assert.equal(looksLikeShell(html, 300), true)
  }
})

test('looksLikeShell detects an empty SPA shell only', () => {
  assert.equal(looksLikeShell('<div id="app"></div><script src="/app.js"></script>', 300), true)
  const shell = `<html><body><div id="root"></div>${' '.repeat(300)}<script src="a.js"></script>`
    + '<script src="b.js"></script><script src="c.js"></script></body></html>'
  assert.equal(looksLikeShell(shell, 300), true)
  assert.equal(looksLikeShell('<html><body><h1>Example Domain</h1></body></html>', 300), false)
  assert.equal(looksLikeShell(`${'<p>text</p>'.repeat(80)}<div id="root"></div>`, 300), false)
})

test('looksLikeChallenge recognizes error, soft and localized challenge pages', () => {
  const body = '<html><title>Just a moment...</title><body>checking your browser</body></html>'
  assert.equal(looksLikeChallenge(403, headers({ 'cf-mitigated': 'challenge' }), body), true)
  assert.equal(looksLikeChallenge(503, headers({ server: 'cloudflare' }), body), true)
  assert.equal(looksLikeChallenge(503, headers({ server: 'cloudflare' }), '<h1>Service maintenance</h1>'), false)
  assert.equal(looksLikeChallenge(200, headers({ server: 'cloudflare' }), body), true)
  assert.equal(looksLikeChallenge(200, headers(), '<html><body>请完成安全验证后继续访问</body></html>'), true)
  assert.equal(looksLikeChallenge(200, headers(), '<html><body>' + '作者讨论了 CAPTCHA 的历史与实现。'.repeat(80) + '</body></html>'), false)
  assert.equal(looksLikeChallenge(404, headers(), '<h1>gone</h1>'), false)
})

test('looksLikeChallenge ignores challenge words inside scripts and reports marker evidence', () => {
  const scriptOnly = '<html><head><title>Repo</title><script>var msg = "captcha challenge";</script></head>'
    + '<body><h1>Repository</h1><p>Normal small page</p></body></html>'
  assert.equal(looksLikeChallenge(200, headers(), scriptOnly), false)
  const evidence = challengeEvidence(200, headers(), '<html><title>Just a moment...</title><body>checking your browser</body></html>')
  assert.deepEqual(evidence, { kind: 'marker', marker: 'just a moment' })
  assert.equal(challengeEvidence(403, headers({ 'cf-mitigated': 'challenge' }), '<h1>blocked</h1>')?.kind, 'header')
})

test('challenge evidence ignores embedded CAPTCHA widgets and generic words on normal pages', () => {
  const login = '<html><head><title>Sign in</title><script src="https://js.hcaptcha.com/1/api.js"></script></head>'
    + '<body><h1>Sign in</h1><form><input name="email"><button>Continue</button></form></body></html>'
  assert.equal(looksLikeChallenge(200, headers(), login), false)
  const contact = '<html><head><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></head>'
    + '<body><h1>Contact us</h1><form><textarea></textarea><button>Send</button></form></body></html>'
  assert.equal(looksLikeChallenge(200, headers(), contact), false)
  assert.equal(looksLikeChallenge(200, headers(), '<html><body>Short article about CAPTCHA history.</body></html>'), false)
  assert.equal(looksLikeChallenge(403, headers(), '<html><body>CAPTCHA required</body></html>'), true)
})

test('escalationReason stays quiet for ordinary pages and text', () => {
  const text = { kind: 'text', statusCode: 200, headers: headers(), html: '' }
  assert.equal(escalationReason(text, 300), undefined)
  const notFound = { kind: 'html', statusCode: 404, headers: headers(), html: '<h1>gone</h1>' }
  assert.equal(escalationReason(notFound, 300), undefined)
  const challenge = { kind: 'html', statusCode: 403, headers: headers({ 'cf-mitigated': 'challenge' }), html: 'x' }
  assert.equal(escalationReason(challenge, 300), 'challenge')
  const shell = {
    kind: 'html',
    statusCode: 200,
    headers: headers(),
    html: `<div id="root"></div>${' '.repeat(300)}<script src="a.js"></script><script src="b.js"></script><script src="c.js"></script>`,
  }
  assert.equal(escalationReason(shell, 300), 'shell')
})


test('looksLikeShell detects modern SPA and document.write shells without analytics false positives', () => {
  const todomvc = '<section class="todoapp"></section><script type="module" src="/assets/index.js"></script>'
  assert.equal(looksLikeShell(todomvc, 300), true)
  const docWrite = '<html><body><script>document.write(\'<h1>Quotes</h1>\')</script></body></html>'
  assert.equal(looksLikeShell(docWrite, 300), true)
  const counters = '<html><body><h1>Hi</h1>' + '<script src="https://www.google-analytics.com/analytics.js"></script>'.repeat(3) + '</body></html>'
  assert.equal(looksLikeShell(counters, 300), false)
})

test('only complete loading HTML with application evidence gets a converted shell retry', () => {
  const http = { kind: 'html', statusCode: 200, html: '<main id="app">Loading…</main><script src="app.js"></script>' }
  const doc = { markdown: 'Loading…', truncated: false }
  assert.ok(convertedShell(http, doc, 300))
  assert.ok(convertedShell(http, { markdown: '' }, 300))
  assert.ok(!convertedShell(http, doc, 5))
  assert.ok(!convertedShell(http, { ...doc, truncated: true }, 300))
  assert.ok(!convertedShell(http, { markdown: 'Loading complete.' }, 300))
  for (const change of [{ statusCode: 404 }, { kind: 'text' }, { html: '<main id="app"></main>' },
    { html: '<script src="metrics.js"></script>' }, { html: '<script type="module" src="analytics.js"></script>' }]) {
    assert.ok(!convertedShell({ ...http, ...change }, doc, 300))
  }
})

test('truncateHtml cuts on a safe boundary and closes open raw-text blocks', () => {
  const html = '<div><p>hello</p><script>var x = "long string"</script><p>after</p></div>'
  const cut = truncateHtml(html, 26)
  assert.equal(cut.truncated, true)
  assert.match(cut.text, /<\/script>$/)
  assert.doesNotMatch(cut.text, /<p$/)
})


test('TodoMVC-style page with two app scripts and 155 visible chars escalates', () => {
  const html = '<section class="todoapp"></section><p>' + 'footer text '.repeat(15).trim() + '</p>'
    + '<script src="js/director.js"></script><script src="js/bundle.js"></script>'
  assert.equal(looksLikeShell(html, 300), true)
  assert.equal(looksLikeShell(html, 100), false)
})


test('a short static page with one ordinary script does not escalate', () => {
  const example = '<!doctype html><html><head><title>Example Domain</title></head><body>'
    + '<div><h1>Example Domain</h1><p>This domain is for use in illustrative examples in documents. '
    + 'You may use this domain in literature without prior coordination or asking for permission.</p>'
    + '<p><a href="https://www.iana.org/domains/example">More information...</a></p></div>'
    + '<script src="/s.js"></script></body></html>'
  assert.equal(looksLikeShell(example, 300), false)
  const inlineStatic = '<html><body><h1>Docs</h1><p>' + 'Short static content.'.repeat(5)
    + '</p><script>window.__theme = "dark"</script></body></html>'
  assert.equal(looksLikeShell(inlineStatic, 300), false)
  const singleWithEmptyMount = '<section class="todoapp"></section><p>footer</p><script src="/bundle.js"></script>'
  assert.equal(looksLikeShell(singleWithEmptyMount, 300), true)
})

test('empty mounts use both id and class regardless of attribute order', () => {
  for (const [attrs, expected] of [
    ['id="container" class="app"', true], ['class="app" id="container"', true],
    ["class='outer' id=mount", true], ['id="container" data-class="app"', false],
    ["id='container' title='example class=app'", false],
  ]) {
    const html = `<section ${attrs}></section><script src="/bundle.js"></script>`
    assert.equal(looksLikeShell(html, 300), expected, attrs)
    assert.equal(convertedShell({ kind: 'html', statusCode: 200, html }, { markdown: '' }, 300), expected, attrs)
  }
})

test('validateFetchDestination fails closed on direct DNS errors but allows proxied resolution and explicit opt-in', async () => {
  await assert.rejects(
    validateFetchDestination('https://missing.example/', { lookup: async () => { throw new Error('ENOTFOUND') } }),
    { code: 'WEB_PROVIDER_ERROR' },
  )
  await assert.rejects(
    validateFetchDestination('https://missing.example/', { lookup: async () => [] }),
    { code: 'WEB_PROVIDER_ERROR' },
  )
  const proxied = await validateFetchDestination('https://missing.example/', {
    lookup: async () => { throw new Error('ENOTFOUND') },
    allowDnsFailure: true,
  })
  assert.equal(proxied.host, 'missing.example')
  const allowed = await validateFetchDestination('http://private.example/', {
    lookup: async () => [{ address: '10.0.0.1', family: 4 }],
    allowPrivateAddresses: true,
  })
  assert.equal(allowed.host, 'private.example')
})

test('validateFetchDestination rejects promptly when its signal aborts while DNS is pending', async () => {
  const controller = new AbortController()
  const reason = new Error('deadline')
  let release
  const lookup = () => new Promise(resolve => { release = resolve })
  setTimeout(() => controller.abort(reason), 10)
  await assert.rejects(
    validateFetchDestination('https://slow.example/', { lookup, signal: controller.signal }),
    error => error === reason,
  )
  // Even a proxied route must not treat an aborted lookup as an allowed DNS failure.
  const proxiedController = new AbortController()
  proxiedController.abort(reason)
  await assert.rejects(
    validateFetchDestination('https://slow.example/', {
      lookup: () => new Promise(() => {}),
      allowDnsFailure: true,
      signal: proxiedController.signal,
    }),
    error => error === reason,
  )
  release?.([{ address: '93.184.216.34', family: 4 }])
  await new Promise(resolve => setTimeout(resolve, 10))
})

test('truncateHtml cuts before a trailing tag close and keeps raw-text blocks closed', () => {
  assert.deepEqual(truncateHtml('<a href="/x">go</a>', 12), { text: '', truncated: true })
  assert.deepEqual(truncateHtml('<a href="/x">go</a>', 13), { text: '<a href="/x">', truncated: true })
  const cut = truncateHtml('<p>hi</p><script>while(true){}</script>', 20)
  assert.equal(cut.truncated, true)
  assert.match(cut.text, /<script>/)
  assert.match(cut.text, /<\/script>$/)
})

test('stripNonContentHtml removes comments and non-content blocks while preserving visible content', () => {
  const html = '<html><head><title>Title</title><style>p{color:red}</style>'
    + '<script>const x = "<div>not content</div>"</script></head><body>'
    + '<!-- hidden comment --><h1>Visible</h1><svg><text>icon</text></svg>'
    + '<noscript>enable js</noscript><template><p>tpl</p></template>'
    + '<p>Body text</p></body></html>'
  const stripped = stripNonContentHtml(html)
  assert.match(stripped, /<title>Title<\/title>/)
  assert.match(stripped, /<h1>Visible<\/h1>/)
  assert.match(stripped, /<p>Body text<\/p>/)
  assert.doesNotMatch(stripped, /color:red|not content|hidden comment|icon|enable js|tpl/)
})

test('stripNonContentHtml respects raw-text, RCDATA and nested template semantics', () => {
  const title = stripNonContentHtml('<title>Using <script> on a page</title><body><p>Visible body</p></body>')
  assert.match(title, /Using <script> on a page/)
  assert.match(title, /Visible body/)

  const scriptTemplate = stripNonContentHtml('<script>var x = "<template>hidden</template>"</script><body><p>Visible body</p></body>')
  assert.match(scriptTemplate, /Visible body/)
  assert.doesNotMatch(scriptTemplate, /hidden/)

  const nested = stripNonContentHtml('<template><script>var x = "</template>"</script><p>Hidden</p></template><body><p>Visible body</p></body>')
  assert.match(nested, /Visible body/)
  assert.doesNotMatch(nested, /Hidden/)

  const textarea = stripNonContentHtml('<textarea><template>shown</template></textarea><body><p>Visible body</p></body>')
  assert.match(textarea, /<template>shown<\/template>/)
  assert.match(textarea, /Visible body/)

  const unicode = stripNonContentHtml('<p>\u0130</p><style>p{}</style><body><p>Visible body</p><script>x</script></body>')
  assert.match(unicode, /\u0130/)
  assert.match(unicode, /Visible body/)
  assert.doesNotMatch(unicode, /x<\/script>/)

  const unquotedSlash = stripNonContentHtml('<script data-base=/docs/>const hidden = 42;</script><p>Main</p>')
  assert.match(unquotedSlash, /<p>Main<\/p>/)
  assert.doesNotMatch(unquotedSlash, /hidden/)

  const templateSlash = stripNonContentHtml('<template data-base=/docs/><p>Hidden</p></template><p>Main</p>')
  assert.match(templateSlash, /<p>Main<\/p>/)
  assert.doesNotMatch(templateSlash, /Hidden/)

  const iframeRaw = stripNonContentHtml('<iframe><script></iframe><p>Visible body</p>')
  assert.match(iframeRaw, /Visible body/)
  assert.doesNotMatch(iframeRaw, /<iframe|<script/)

  const svgSelfClosing = stripNonContentHtml('<svg data-x="1"/><body><p>Visible body</p></body>')
  assert.match(svgSelfClosing, /Visible body/)
  assert.doesNotMatch(svgSelfClosing, /<svg/)

  const nestedSvgSelfClosing = stripNonContentHtml('<svg><title/></svg><p>Visible body</p>')
  assert.match(nestedSvgSelfClosing, /Visible body/)
  assert.doesNotMatch(nestedSvgSelfClosing, /<svg|<title/)

  const nestedSvgStyle = stripNonContentHtml('<svg><style/></svg><p>Visible body</p>')
  assert.match(nestedSvgStyle, /Visible body/)
  assert.doesNotMatch(nestedSvgStyle, /<style/)

  const htmlTemplateSlash = stripNonContentHtml('<template/><p>Hidden</p></template><p>Visible body</p>')
  assert.match(htmlTemplateSlash, /Visible body/)
  assert.doesNotMatch(htmlTemplateSlash, /Hidden/)
})

test('prepareHtmlForConversion keeps body content when a script head exceeds the cap', () => {
  const html = '<html><head><title>Large head</title><script>var pad = "' + 'x'.repeat(5000) + '";</script></head>'
    + '<body><h1>Visible main</h1><p>Body survives.</p></body></html>'
  const prepared = prepareHtmlForConversion(html, 300)
  assert.equal(prepared.truncated, false)
  assert.match(prepared.text, /Visible main/)
  assert.match(prepared.text, /Body survives/)
  assert.doesNotMatch(prepared.text, /var pad/)
})

test('analyzeContent ignores headings inside fenced code blocks', () => {
  const markdown = '# Real\n\n```bash\n# not a heading\necho hi\n```\n\n~~~\n# also not\n~~~\n## Second'
  const { headings } = analyzeContent(markdown)
  assert.deepEqual(headings.map(h => [h.level, h.text, h.line]), [[1, 'Real', 1], [2, 'Second', 11]])
})

test('heading names keep literal trailing hashes but not Markdown closing markers', () => {
  const { headings } = parseHtmlDocument('<h1>C#</h1><h2>F#</h2>', 'https://fixture.invalid/')
  assert.deepEqual(headings.map(h => h.text), ['C#', 'F#'])
  assert.equal(analyzeContent('## C# ###').headings[0].text, 'C#')
})

test('preformatted text loses only the first HTML newline and preserves blank lines', () => {
  const { lines } = parseHtmlDocument('<pre>\n\nstart</pre>', 'https://fixture.invalid/')
  assert.deepEqual(lines, ['```', '', 'start', '```'])
})

test('indented backticks stay inside the generated fence without hiding later prose', () => {
  const { lines, headings, codeBlocks } = parseHtmlDocument(
    '<pre>example\n  ```\n   ````\n# comment</pre><h2>Next</h2><p>Use <strong>program</strong></p>',
    'https://fixture.invalid/')
  assert.equal(lines[0], '`````')
  assert.deepEqual(codeBlocks, [{ start: 0, end: 5 }])
  assert.deepEqual(headings.map(h => h.text), ['Next'])
  assert.equal(lines.at(-1), 'Use **program**')
})

test('HTML depth scan keeps offsets after characters whose lowercase changes length', () => {
  const html = '<html><body><p>İ</p>' + '<p>ok</p>'.repeat(600) + '</body></html>'
  assert.equal(exceedsConversionDepth(html), false)
  const parsed = parseHtmlDocument(html, 'https://fixture.invalid/')
  assert.match(parsed.markdown, /ok/)
  assert.doesNotMatch(parsed.markdown, /HTML content omitted/)
})

test('reference tables keep one searchable row per example, not a blob of HTML', () => {
  const parsed = parseHtmlDocument(`<title>Markup</title><table class="reference">
    <caption>Examples</caption><thead><tr><th>Type</th><th align="center">Or</th><th>Result</th></tr></thead>
    <tbody><tr><td># Heading 1</td><td>Heading 1<br>===</td><td><h1>Heading 1</h1></td></tr>
    <tr><td>## Heading 2</td><td>Heading 2<br>---</td><td><h2>Heading 2</h2></td></tr>
    <tr><td><code>x||y</code></td><td></td><td><ul><li>One</li><li>Two</li></ul></td></tr>
    <tr><td><a href="/help?token=KEY">Guide</a></td><td>&nbsp;</td><td><img alt="Cat" src="cat.png?token=KEY"></td></tr>
    <tr hidden><td>Invisible</td></tr></tbody><tfoot style="display:none"><tr><td>Secret</td></tr></tfoot></table>`,
  'https://fixture.invalid/')
  assert.deepEqual(parsed.lines.slice(0, 4), ['Examples', '', '|Type|Or|Result|', '|---|:---:|---|'])
  assert.equal(parsed.lines.length, 8)
  assert.equal(parsed.lines.filter(line => /Heading/.test(line)).length, 2)
  assert.match(parsed.lines[4], /Heading 1<br>.*\|# Heading 1\|$/)
  assert.match(parsed.lines[5], /Heading 2<br>.*\|## Heading 2\|$/)
  assert.ok(parsed.lines[6].startsWith('|`x\\|\\|y`||'))
  assert.match(parsed.lines[6], /One<br>.*Two/)
  assert.equal(parsed.lines[7], '|[Guide](/help?token=[redacted])||![Cat](cat.png?token=[redacted])|')
  assert.doesNotMatch(parsed.markdown, /KEY|Invisible|Secret|<table|<td|joplin/)
  assert.deepEqual(parsed.headings, [])
  assert.deepEqual(parsed.links, [{ text: 'Guide', href: 'https://fixture.invalid/help?token=[redacted]' }])
})

test('merged cells retain spans without expanding them or turning example text into columns', () => {
  const { markdown, lines } = parseHtmlDocument(`<table class="layout"><tbody>
    <tr><th rowspan="2">Group</th><td>One</td></tr><tr><td>Two</td></tr>
    <tr><td style="color:blue" colspan="2">A &lt;/td&gt;&lt;td&gt;B</td></tr>
    <tr><td colspan="10000">End</td></tr></tbody></table>`, 'https://fixture.invalid/')
  assert.equal(lines.length, 6)
  assert.equal(lines[1], '<tr><th rowspan="2">Group</th><td>One</td></tr>')
  assert.equal(lines[2], '<tr><td>Two</td></tr>')
  assert.equal(lines[3], '<tr><td colspan="2">A &lt;/td>&lt;td>B</td></tr>')
  assert.equal(lines[4], '<tr><td colspan="10000">End</td></tr>')
  assert.doesNotMatch(markdown, /style|layout|joplin/)
})

test('nested tables, layout wrappers and multiline code keep content once and on the right lines', () => {
  const { markdown, headings } = parseHtmlDocument(`<table><tr><td><h2>Page</h2>
    <table><tr><td>Left<table><tr><td>Inner</td><td>42</td></tr></table></td>
    <td><pre><code class="language-py">if ready:\n    go()\n# comment</code></pre></td></tr></table>
    </td></tr></table>`, 'https://fixture.invalid/')
  assert.equal(markdown.match(/Inner/g).length, 1)
  assert.match(markdown, /Left[\s\S]*\|Inner\|42\|/)
  assert.ok(markdown.includes('\n```py\nif ready:\n    go()\n# comment\n```\n'))
  assert.deepEqual(headings.map(h => h.text), ['Page'])
})

test('parseHtmlDocument resolves links against <base> and skips hidden links', () => {
  const parsed = parseHtmlDocument(
    '<base href="/manual/"><a href="help">Help</a><a hidden href="/no">Hidden</a><a style="display:none" href="/no2">Gone</a>',
    'https://fixture.invalid/a',
  )
  assert.deepEqual(parsed.links, [{ text: 'Help', href: 'https://fixture.invalid/manual/help' }])
})

test('extractControlsInPage prefers visible interactive exact matches and fails soft on disabled controls', () => {
  const make = (tagName, attributes = {}, extra = {}) => {
    const attrs = new Map(Object.entries(attributes).map(([key, value]) => [key, String(value)]))
    const element = {
      tagName: tagName.toUpperCase(),
      value: extra.value ?? '',
      disabled: extra.disabled === true,
      innerText: extra.innerText ?? '',
      textContent: extra.textContent ?? extra.innerText ?? '',
      isContentEditable: false,
      getAttribute(name) { return attrs.get(name) ?? null },
      setAttribute(name, value) { attrs.set(name, String(value)) },
      removeAttribute(name) { attrs.delete(name) },
      hasAttribute(name) { return attrs.has(name) },
      getClientRects() { return [{}] },
      getBoundingClientRect() { return { width: 10, height: 10 } },
    }
    if (extra.id !== undefined) element.id = extra.id
    if (extra.labels !== undefined) element.labels = extra.labels
    if (extra.style !== undefined) element.style = extra.style
    return element
  }
  const checkbox = make('input', { type: 'checkbox', id: 'toggle-all' }, { style: { display: 'inline', visibility: 'visible', opacity: '0' } })
  const toggleLabel = make('label', { for: 'toggle-all' }, { innerText: 'Toggle All Input' })
  const allLink = make('a', { href: '#/' }, { innerText: 'All' })
  const searchInput = make('input', { type: 'search', placeholder: 'Search Wikipedia' })
  const searchButton = make('button', {}, { innerText: 'Search' })
  const disabledButton = make('button', { disabled: '' }, { innerText: 'Go', disabled: true })
  const colorSelect = make('select', {}, { innerText: '', labels: [{ innerText: 'Color' }] })
  const elements = [toggleLabel, checkbox, allLink, searchInput, searchButton, disabledButton, colorSelect]
  const document = {
    querySelectorAll() { return elements },
    getElementById(id) { return id === 'toggle-all' ? checkbox : null },
  }
  const window = {
    getComputedStyle: element => element?.style ?? { display: 'inline', visibility: 'visible', opacity: '1' },
  }
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  globalThis.document = document
  globalThis.window = window
  try {
    assert.equal(extractControlsInPage({ label: 'All', action: 'click' }), allLink)
    assert.equal(extractControlsInPage({ label: 'Toggle All Input', action: 'click' }), checkbox)
    assert.equal(extractControlsInPage({ label: 'Search', action: 'type' }), searchInput)
    assert.equal(extractControlsInPage({ label: 'Search', action: 'click' }), searchButton)
    assert.equal(extractControlsInPage({ label: 'Color', action: 'select' }), colorSelect)
    assert.equal(extractControlsInPage({ label: 'Search', action: 'select' }).found, false)

    const disabled = extractControlsInPage({ label: 'Go', action: 'click' })
    assert.deepEqual(disabled, { found: false, reason: 'disabled' })
    const partial = make('button', {}, { innerText: 'Go to checkout' })
    elements.unshift(partial)
    assert.deepEqual(extractControlsInPage({ label: 'Go', action: 'click' }), { found: false, reason: 'disabled' })
    const enabled = make('button', {}, { innerText: 'Go' })
    elements.push(enabled)
    assert.equal(extractControlsInPage({ label: 'Go', action: 'click' }), enabled)
    assert.equal(extractControlsInPage({ label: 'Missing', action: 'click' }).found, false)
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('extractControlsInPage matches aria-labelledby accessible names', () => {
  const attrs = new Map([['type', 'text'], ['aria-labelledby', 'lbl-1']])
  const input = {
    tagName: 'INPUT',
    value: '',
    disabled: false,
    innerText: '',
    textContent: '',
    isContentEditable: false,
    getAttribute(name) { return attrs.get(name) ?? null },
    setAttribute(name, value) { attrs.set(name, String(value)) },
    removeAttribute(name) { attrs.delete(name) },
    hasAttribute(name) { return attrs.has(name) },
    getClientRects() { return [{}] },
    getBoundingClientRect() { return { width: 10, height: 10 } },
  }
  const labelSpan = { innerText: 'Email address', textContent: 'Email address' }
  const document = {
    querySelectorAll() { return [input] },
    getElementById(id) { return id === 'lbl-1' ? labelSpan : null },
  }
  const window = { getComputedStyle: () => ({ display: 'inline', visibility: 'visible', opacity: '1' }) }
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  globalThis.document = document
  globalThis.window = window
  try {
    assert.equal(extractControlsInPage({ label: 'Email address', action: 'type' }), input)
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('extractControlsInPage fails fast for labels whose associated control is disabled', () => {
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  const document = domino.createDocument(
    '<label for="disabled-text">Disabled input</label>'
    + '<input id="disabled-text" type="text" disabled>'
    + '<label id="wrapped-label">Wrapped control<button disabled>Wrapped button</button></label>',
  )
  globalThis.document = document
  globalThis.window = { getComputedStyle: () => ({ display: 'inline', visibility: 'visible', opacity: '1' }) }
  try {
    const byFor = extractControlsInPage({ label: 'Disabled input', action: 'click' })
    assert.deepEqual(byFor, { found: false, reason: 'disabled' })
    const wrapped = extractControlsInPage({ label: 'Wrapped control', action: 'click' })
    assert.deepEqual(wrapped, { found: false, reason: 'disabled' })
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('extractControlsInPage never copies a password input value into its label', () => {
  const attributes = new Map([['type', 'password']])
  const input = {
    tagName: 'INPUT',
    value: 'demo-only',
    disabled: false,
    innerText: '',
    textContent: '',
    attributes,
    getAttribute(name) { return attributes.get(name) ?? null },
    setAttribute(name, value) { attributes.set(name, value) },
    hasAttribute(name) { return attributes.has(name) },
    getClientRects() { return [{}] },
    getBoundingClientRect() { return { width: 10, height: 10 } },
  }
  const document = {
    baseURI: 'https://fixture.invalid/',
    title: 'Login',
    querySelectorAll(selector) {
      return selector === '[data-dsh-web-run-ref]' ? [] : [input]
    },
  }
  const window = { getComputedStyle: () => ({ display: 'inline', visibility: 'visible', opacity: '1' }) }
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  globalThis.document = document
  globalThis.window = window
  try {
    const result = extractControlsInPage({ maxControls: 10, offset: 0 })
    assert.equal(result.controls.length, 1)
    assert.equal(result.controls[0].type, 'password')
    assert.equal(result.controls[0].label, '')
    assert.notEqual(result.controls[0].label, 'demo-only')
    assert.equal(result.controls[0].value, undefined)
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('extractControlsInPage prefers associated labels and does not use a text input value as its label', () => {
  const makeInput = (extra) => {
    const attributes = new Map(Object.entries(extra.attributes ?? {}))
    const element = {
      tagName: 'INPUT',
      value: extra.value,
      disabled: false,
      innerText: '',
      textContent: '',
      attributes,
      getAttribute(name) { return attributes.get(name) ?? null },
      setAttribute(name, value) { attributes.set(name, value) },
      hasAttribute(name) { return attributes.has(name) },
      getClientRects() { return [{}] },
      getBoundingClientRect() { return { width: 10, height: 10 } },
    }
    if (extra.labels !== undefined) element.labels = extra.labels
    return element
  }
  const labeled = makeInput({ attributes: { type: 'text', placeholder: 'Full name' }, value: 'Ada', labels: [{ innerText: 'Customer name', textContent: 'Customer name' }] })
  const unlabeled = makeInput({ attributes: { type: 'text' }, value: 'typed value' })
  const document = {
    baseURI: 'https://fixture.invalid/',
    title: 'Form',
    querySelectorAll(selector) {
      if (selector === '[data-dsh-web-run-ref]') return []
      return [labeled, unlabeled]
    },
  }
  const window = { getComputedStyle: () => ({ display: 'inline', visibility: 'visible', opacity: '1' }) }
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  globalThis.document = document
  globalThis.window = window
  try {
    const result = extractControlsInPage({ maxControls: 10, offset: 0 })
    assert.equal(result.controls.length, 2)
    assert.equal(result.controls[0].label, 'Customer name')
    assert.equal(result.controls[0].value, 'Ada')
    assert.equal(result.controls[1].label, '')
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  }
})

test('extractControlsInPage marks truncated control extraction at maxControls', () => {
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  const previousToken = globalThis.__dshWebRunDocToken
  const previousRefs = globalThis.__dshWebRunControlRefs
  globalThis.__dshWebRunDocToken = 'truncated-controls-test'
  delete globalThis.__dshWebRunControlRefs
  const document = domino.createDocument('<button>One</button><button>Two</button><button>Three</button>')
  globalThis.document = document
  globalThis.window = { getComputedStyle: () => ({ display: 'inline', visibility: 'visible', opacity: '1' }) }
  try {
    const limited = extractControlsInPage({ maxControls: 2, offset: 0 })
    assert.equal(limited.controls.length, 2)
    assert.equal(limited.truncated, true)
    const complete = extractControlsInPage({ maxControls: 3, offset: 0 })
    assert.equal(complete.controls.length, 3)
    assert.equal(complete.truncated, false)
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    if (previousToken === undefined) delete globalThis.__dshWebRunDocToken
    else globalThis.__dshWebRunDocToken = previousToken
    if (previousRefs === undefined) delete globalThis.__dshWebRunControlRefs
    else globalThis.__dshWebRunControlRefs = previousRefs
  }
})

test('serialized controls distinguish keyboard access, pointer exceptions and scrolled content before paging', async () => {
  const document = domino.createDocument(`
    <span role="button" style="pointer-events:none">Decoration</span>
    <span role="button" tabindex="invalid" style="pointer-events:none">Not focusable</span>
    <div inert><button>Inactive</button></div>
    <span role="link" style="clip-path:inset(50%)">Unavailable</span>
    <a href="#a" style="position:absolute;clip:rect(0px, 0px, 0px, 0px)">Jump</a>
    <button style="position:absolute;clip:rect(1px,10px,10px,1px)">Partial</button>
    <span role="button" tabindex="-1" style="clip-path:inset(50% 0px)">Focus</span>
    <button style="pointer-events:none"><span style="pointer-events:auto">Child</span></button>
    <button id="low" style="position:absolute">Below</button>
    <button id="scrolled" style="position:absolute">Above</button>
    <button id="outside" style="position:absolute">Outside</button>
    <a href="#b" id="fixed" style="position:fixed">Offscreen</a>
    <button style="pointer-events:none" disabled>Disabled hidden</button>
    <button disabled>Disabled</button>`)
  function place(id, left, top) {
    document.getElementById(id).getBoundingClientRect = () => ({ left, top, right: left + 10, bottom: top + 10, width: 10, height: 10 })
  }
  place('low', 0, 2000)
  place('scrolled', 0, -300)
  place('outside', -9999, 10)
  place('fixed', 0, -50)
  const window = { getComputedStyle: element => element.style, innerWidth: 500, innerHeight: 400, scrollX: 0, scrollY: 350 }
  const realm = createContext({ document, window, URL })
  const page = { evaluate: (fn, arg) => runInContext(`(${fn})`, realm)(arg) }
  const first = await snapshotControls(page, 3)
  assert.equal(first.truncated, true)
  const rest = await snapshotControls(page, 10, 3)
  assert.equal(rest.truncated, false)
  const all = [...first.controls, ...rest.controls]
  assert.deepEqual(all.map(c => c.label), ['Jump', 'Partial', 'Focus', 'Child', 'Below', 'Above', 'Outside', 'Offscreen', 'Disabled'])
  assert.deepEqual(all.filter(c => c.keyboardOnly).map(c => c.label), ['Jump', 'Focus', 'Outside', 'Offscreen'])
  assert.equal(all.at(-1).disabled, true)
  assert.deepEqual(all.map(c => c.ref), [1, 2, 3, 4, 5, 6, 7, 8, 9])
})

test('a clipped checkbox uses its visible label for click and its own keyboard target for press', () => {
  const document = domino.createDocument('<label for="accept">Accept</label><input id="accept" type="checkbox" style="clip-path:inset(50%)">')
  const realm = createContext({ document, window: { getComputedStyle: element => element.style } })
  const inspect = runInContext(`(${extractControlsInPage})`, realm)
  for (const [action, expected] of [['click', 'LABEL'], ['press', 'INPUT']]) {
    assert.equal(inspect({ label: 'Accept', action }).tagName, expected)
  }
})

test('label resolution does not replace an inert exact target or match a wrapped option', () => {
  const document = domino.createDocument('<button>Save as</button><div inert><button>Save</button></div>'
    + '<label id="theme">Theme<select aria-labelledby="theme"><option>Ocean</option></select></label>')
  const realm = createContext({ document, window: { getComputedStyle: element => element.style } })
  const inspect = runInContext(`(${extractControlsInPage})`, realm)
  assert.equal(inspect({ maxControls: 10, offset: 0 }).controls.at(-1).label, 'Theme')
  assert.equal(inspect({ label: 'Ocean', action: 'select' }).reason, 'not-found')
  for (const action of ['click', 'press']) {
    assert.equal(inspect({ label: 'Save', action }).reason, 'disabled')
    assert.equal(inspect({ label: 'Ocean', action }).reason, 'not-found')
  }
  assert.equal(inspect({ label: 'Theme', action: 'click' }), document.querySelector('select'))
})

test('image names participate in exact matching without exposing hidden alternatives', () => {
  const document = domino.createDocument('<button>Save as copy</button>'
    + '<button id="save" disabled><span><img alt="Save"></span><img aria-hidden="true" alt="Draft"></button>'
    + '<a href="/edit"><img alt="Edit"> profile<span style="display:none"><img alt="Hidden"></span></a>')
  const realm = createContext({ document, URL, window: { getComputedStyle: element => element.style } })
  const inspect = runInContext(`(${extractControlsInPage})`, realm)
  const snapshot = inspect({ maxControls: 10, offset: 0 })
  assert.deepEqual(Array.from(snapshot.controls, c => c.label), ['Save as copy', 'Save', 'Edit profile'])
  assert.equal(inspect({ label: 'Save', action: 'click' }).reason, 'disabled')
  document.getElementById('save').disabled = false
  assert.equal(inspect({ label: 'Save', action: 'click' }).id, 'save')
  assert.equal(inspect({ label: 'Edit profile', action: 'press' }), document.querySelector('a'))
})

test('filtered labels keep block boundaries without splitting inline words', () => {
  const document = domino.createDocument('<button disabled>Sa<span>ve</span><span style="display:block">draft</span><span aria-hidden="true">*</span></button>'
    + '<button>Save draft and send</button>')
  const realm = createContext({ document, window: { getComputedStyle: element => element.style } })
  const inspect = runInContext(`(${extractControlsInPage})`, realm)
  assert.equal(inspect({ maxControls: 2, offset: 0 }).controls[0].label, 'Save draft')
  assert.equal(inspect({ label: 'Save draft', action: 'click' }).reason, 'disabled')
})

test('snapshotControls pages by visible position and preserves off-window refs without trusting clones', async () => {
  const document = domino.createDocument('<button>One</button><input type="hidden"><button>Two</button>'
    + '<button style="display:none">Hidden</button><input aria-label="Delivery instructions"><input type="hidden">')
  const first = document.querySelector('button')
  Object.defineProperty(document, 'activeElement', { value: first, configurable: true })
  const realm = createContext({ document, window: { getComputedStyle: element => element.style } })
  const calls = []
  const page = {
    evaluate(fn, arg) {
      calls.push(arg)
      return runInContext(`(${fn})`, realm)(arg)
    },
  }
  const initial = await snapshotControls(page, 2)
  assert.deepEqual(Array.from(initial.controls, c => c.label), ['One', 'Two'])
  assert.equal(initial.truncated, true)
  const next = await snapshotControls(page, 2, 2)
  assert.deepEqual(calls, [{ maxControls: 2, offset: 0 }, { maxControls: 2, offset: 2 }])
  assert.deepEqual(Array.from(next.controls, c => c.label), ['Delivery instructions'])
  assert.equal(next.truncated, false)
  assert.equal(next.focus.ref, initial.controls[0].ref)
  const marker = 'data-dsh-web-run-ref'
  assert.equal(first.getAttribute(marker), String(initial.controls[0].ref))
  const later = document.querySelector('[aria-label]')
  const clone = first.cloneNode(true)
  document.body.appendChild(clone)
  const back = await snapshotControls(page, 2)
  assert.equal(back.controls[0].ref, initial.controls[0].ref)
  assert.equal(later.getAttribute(marker), String(next.controls[0].ref))
  assert.equal(clone.hasAttribute(marker), false)
  const last = await snapshotControls(page, 2, 3)
  assert.notEqual(last.controls[0].ref, initial.controls[0].ref)
  assert.equal(last.truncated, false)
  assert.equal((await snapshotControls(page, 2, 4)).controls.length, 0)
})

test('extractControlsInPage keeps stable non-reused refs and reports select labels, selection and focus', () => {
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  const previousToken = globalThis.__dshWebRunDocToken
  const previousRefs = globalThis.__dshWebRunControlRefs
  globalThis.__dshWebRunDocToken = 'stable-ref-test'
  delete globalThis.__dshWebRunControlRefs
  const document = domino.createDocument(
    '<label id="wrap">Pick color<select id="color" name="color"><option value="red">Red</option>'
    + '<option value="blue">Blue</option></select></label><button id="go">Go</button>',
  )
  const select = document.querySelector('select')
  select.value = 'blue'
  select.selectedIndex = 1
  Object.defineProperty(document, 'activeElement', { value: select, configurable: true })
  globalThis.document = document
  globalThis.window = { getComputedStyle: () => ({ display: 'inline', visibility: 'visible', opacity: '1' }) }
  try {
    const first = extractControlsInPage({ maxControls: 10, offset: 0 })
    const selectControl = first.controls.find(control => control.tag === 'select')
    const goControl = first.controls.find(control => control.tag === 'button')
    assert.equal(selectControl.label, 'Pick color')
    assert.equal(selectControl.value, 'blue')
    assert.equal(selectControl.selected, 'Blue')
    assert.equal(selectControl.ref, 1)
    assert.equal(goControl.ref, 2)
    assert.deepEqual(first.focus, { ref: 1, tag: 'select', label: 'Pick color' })

    select.remove()
    const replacement = document.createElement('button')
    replacement.textContent = 'New'
    document.body.appendChild(replacement)
    const second = extractControlsInPage({ maxControls: 10, offset: 0 })
    assert.deepEqual(second.controls.map(control => [control.label, control.ref]), [['Go', 2], ['New', 3]])
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
    if (previousToken === undefined) delete globalThis.__dshWebRunDocToken
    else globalThis.__dshWebRunDocToken = previousToken
    if (previousRefs === undefined) delete globalThis.__dshWebRunControlRefs
    else globalThis.__dshWebRunControlRefs = previousRefs
  }
})

test('ARIA menu/switch roles and contenteditable are addressable controls', async () => {
  const document = domino.createDocument(
    '<div role="menuitem" tabindex="0">Save</div>'
    + '<div role="switch" tabindex="0">Dark</div>'
    + '<div contenteditable="plaintext-only">Note</div>'
    + '<button title="Close dialog">Submit</button>'
    + '<a href="/x" title="Go home">Home</a>'
    + '<input type="submit" value="Send" title="Submit form">',
  )
  const realm = createContext({ document, window: { getComputedStyle: element => element.style } })
  const page = { evaluate: (fn, arg) => runInContext(`(${fn})`, realm)(arg) }
  const snapshot = await snapshotControls(page, 20)
  const labels = snapshot.controls.map(control => control.label)
  for (const expected of ['Save', 'Dark', 'Note', 'Submit', 'Home', 'Send']) {
    assert.ok(labels.includes(expected), `missing ${expected} in ${labels.join(', ')}`)
  }
  assert.ok(!labels.includes('Close dialog'))
  const inspect = runInContext(`(${extractControlsInPage})`, realm)
  assert.equal(inspect({ label: 'Save', action: 'click' }), document.querySelector('[role=menuitem]'))
  assert.equal(inspect({ label: 'Note', action: 'type' }), document.querySelector('[contenteditable]'))
})
