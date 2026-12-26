/**
 * Cheap, side-effect-free evidence that a response is not the page the model
 * asked for: a bot challenge, or a client-rendered shell whose content never
 * arrived. Classification itself uses the already-fetched bytes.
 * @module dsh-web-run/lib/classify
 */

/** Markers that are specific to challenge/interstitial pages on any status. */
const STRONG_CHALLENGE_MARKERS = [
  'cf-chl',
  'challenge-platform',
  'cf_chl_opt',
  'captcha-delivery',
  'px-captcha',
  '__cf_chl',
  'ddos-guard',
]

/** Markers only a challenge/interstitial body carries. */
const CHALLENGE_MARKERS = [
  'just a moment',
  'attention required',
  'enable javascript and cookies',
  'please enable cookies',
  'checking your browser',
  'verify you are human',
  'verify you are a human',
  'verifying you are human',
  'please wait while we verify',
  'human verification',
  'bot verification',
  'security check',
  // Common non-English challenge wording.
  '安全验证',
  '人机验证',
  '验证您是真人',
  '验证您是人类',
  '请完成验证',
  '正在验证',
  '访问过于频繁',
  '请稍候',
  '稍等片刻',
  '検証しています',
  'ロボットではありません',
  'アクセスが集中',
  'しばらくお待ちください',
  '自動アクセス',
  '로봇이 아닙니다',
  '잠시만 기다려',
]

/** Generic words normal pages also use; only an error status makes them challenge evidence. */
const ERROR_STATUS_CHALLENGE_MARKERS = ['captcha', '인증']

/** Markers that a document is a client-rendered shell. */
const SHELL_MARKERS = [
  '__next_data__',
  '__nuxt__',
  'id="root"',
  "id='root'",
  'id="app"',
  "id='app'",
  'id="__next"',
  'ng-version=',
  'ng-app=',
  'data-reactroot',
  'window.__initial_state__',
  'window.__apollo_state__',
  'data-v-',
  '__sveltekit',
  'astro-island',
  'data-turbo',
  '__remixcontext',
  '__vite__',
]

/** Inline script operations that usually build the page at runtime. */
const DYNAMIC_SCRIPT_PATTERN = /document\.write(?:ln)?\s*\(|innerhtml\s*=|insertadjacenth?tml\s*\(|appendchild\s*\(|createelement\s*\(|createroot\s*\(|hydrateroot\s*\(|reactdom\.|vue\.createapp|angular\.bootstrap|svelte\.|alpine\.data/i

/** Third-party counters/analytics scripts that should not count as an app shell. */
const ANALYTICS_SCRIPT_PATTERN = /google-analytics|googletagmanager|gtag\/js|doubleclick|facebook\.net|connect\.facebook|hotjar|clarity\.ms|matomo|piwik|plausible|umami|segment\.com|mixpanel|cloudflareinsights|optimizely|newrelic|nr-data|sentry|analytics/i

/**
 * Normalized visible text of a document, ignoring scripts, styles, comments and
 * markup.
 * @param {string} html - the response body.
 * @returns {string} normalized visible text.
 */
export function visibleText(html) {
  // A byte or character cap can leave the last non-visible block unclosed.
  const text = html
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<[^>]+(?:>|$)/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&(amp|lt|gt|quot|#39);/gi, 'x')
  return text.replace(/\s+/g, ' ').trim()
}

/**
 * Length of the document's visible text. A rough size signal, not a renderer.
 * @param {string} html - the response body.
 * @returns {number} visible character count.
 */
export function visibleTextLength(html) {
  return visibleText(html).length
}

/** The title isn't evidence that a loading screen has rendered its body. */
export function hasOnlyPlaceholder(html) {
  const text = visibleText(html.replace(/<title\b[^>]*>[\s\S]*?<\/title\s*>/gi, ' '))
  return isPlaceholderText(text)
}

/** Check already converted text without parsing it again as HTML. */
export function isPlaceholderText(text) {
  return !text || /^(?:loading|please wait|(?:正在)?加载中?|请稍候)(?:[\s.…!！]|\d+%?)*$/i.test(text)
}

/**
 * Whether the document contains an empty app mount element such as
 * `<section class="todoapp"></section>` or `<div id="app"></div>`, which is a
 * strong signal that a script is expected to populate it.
 * @param {string} html - the response body.
 * @returns {boolean} true when a recognized empty mount element exists.
 */
export function hasEmptyMountPoint(html) {
  const pattern = /<(div|section|main|article|ul|ol)\b([^>]*)>\s*<\/\1\s*>/gi
  const attributes = /\s([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g
  const marker = /(?:^|[\s_-])(?:root|app|main|mount|todo|todoapp|react|vue|next|nuxt|svelte|sveltekit|astro|remix)(?:$|[\s_-])|__next|__nuxt|todoapp/i
  for (const [, , attrs] of html.matchAll(pattern)) {
    for (const [, name, double, single, bare] of attrs.matchAll(attributes)) {
      if (/^(?:id|class)$/i.test(name) && marker.test(double ?? single ?? bare)) return true
    }
  }
  return false
}

/**
 * Summarize the scripts in a document without executing them.
 * @param {string} html - the response body.
 * @returns {{ total: number, appScripts: number, dynamic: boolean, module: boolean }} script signals.
 */
export function inspectScripts(html) {
  let total = 0
  let appScripts = 0
  let dynamic = false
  let module = false
  const pattern = /<script\b([^>]*)>([\s\S]*?)(?:<\/script\s*>|$)/gi
  for (const match of html.matchAll(pattern)) {
    total += 1
    const attrs = match[1] ?? ''
    const body = match[2] ?? ''
    const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
    const source = src === null ? '' : src[1] ?? src[2] ?? src[3] ?? ''
    const isAnalytics = source !== '' && ANALYTICS_SCRIPT_PATTERN.test(source)
    if (!isAnalytics) appScripts += 1
    if (/\btype\s*=\s*(?:"module"|'module'|module)/i.test(attrs)) module = true
    if (body !== '' && DYNAMIC_SCRIPT_PATTERN.test(body)) dynamic = true
  }
  return { total, appScripts, dynamic, module }
}

/**
 * Evidence that a status/header/body combination is a bot challenge rather
 * than the requested content. Weak challenge phrasing is matched against
 * visible text only, so inline scripts/data mentioning a CAPTCHA do not turn
 * a normal page into a challenge.
 * @param {number} statusCode - HTTP status of the response.
 * @param {{ get(name: string): string | null } | undefined} headers - response headers, when the tier has them.
 * @param {string} html - response body.
 * @returns {{ kind: 'header'|'strong'|'marker', marker: string } | undefined} challenge evidence.
 */
export function challengeEvidence(statusCode, headers, html) {
  const mitigated = headers?.get?.('cf-mitigated')?.toLowerCase()
  if (mitigated === 'challenge') return { kind: 'header', marker: 'cf-mitigated: challenge' }
  const head = html.slice(0, 50_000).toLowerCase()
  const strongMarker = STRONG_CHALLENGE_MARKERS.find(marker => head.includes(marker))
  const visible = visibleText(html).toLowerCase()
  const visibleLength = visible.length
  const strong = strongMarker !== undefined
  const errorStatus = statusCode === 403 || statusCode === 429 || statusCode === 503 || statusCode === 0
  const weakCandidates = errorStatus
    ? [...CHALLENGE_MARKERS, ...ERROR_STATUS_CHALLENGE_MARKERS]
    : CHALLENGE_MARKERS
  const weakMarker = weakCandidates.find(candidate => visible.includes(candidate))
  const marker = weakMarker !== undefined
  if (errorStatus) {
    if (strong) return { kind: 'strong', marker: strongMarker }
    if (marker) return { kind: 'marker', marker: weakMarker }
    return undefined
  }
  // Soft challenges can be served with 200/202. Require either a strong
  // challenge marker or a challenge phrase on a page with little visible text,
  // so a normal article mentioning "captcha" does not trigger a browser launch.
  if (statusCode >= 200 && statusCode < 300 && (strong || marker)) {
    if (strong && visibleLength < 2500) return { kind: 'strong', marker: strongMarker }
    if (marker && visibleLength < 1200) return { kind: 'marker', marker: weakMarker }
  }
  return undefined
}

/**
 * Whether a status/header/body combination looks like a bot challenge rather
 * than the requested content.
 * @param {number} statusCode - HTTP status of the response.
 * @param {{ get(name: string): string | null } | undefined} headers - response headers, when the tier has them.
 * @param {string} html - response body.
 * @returns {boolean} true when a browser is worth trying.
 */
export function looksLikeChallenge(statusCode, headers, html) {
  return challengeEvidence(statusCode, headers, html) !== undefined
}

/**
 * Whether a document carries an explicit client-rendered shell signal (an app
 * mount marker, an empty mount point, framework markup, or a dynamic/module
 * script). The weaker "two app scripts on a short page" heuristic is left to
 * HTTP escalation only and does not flag already-rendered short pages.
 * @param {string} html - response body.
 * @param {ReturnType<typeof inspectScripts>} [scripts] - signals if already inspected.
 * @returns {boolean} true when shell evidence is present.
 */
export function hasShellEvidence(html, scripts) {
  const head = String(html ?? '').slice(0, 200_000).toLowerCase()
  if (SHELL_MARKERS.some(marker => head.includes(marker))) return true
  scripts ??= inspectScripts(html)
  if (scripts.dynamic || scripts.module) return true
  return hasEmptyMountPoint(html)
}

/** Hidden markup can inflate the cheap character estimate. A second chance
 * requires a complete, successful conversion and an actual application script. */
export function convertedShell(http, doc, minTextChars) {
  if (http.kind !== 'html' || http.statusCode < 200 || http.statusCode >= 300 || doc.truncated
    || doc.markdown.length >= minTextChars || !isPlaceholderText(doc.markdown)) return false
  const scripts = inspectScripts(http.html)
  return scripts.appScripts > 0 && hasShellEvidence(http.html, scripts)
}

/**
 * Whether a rendered document carries evidence of client-side hydration or
 * framework rendering (framework markers, module or dynamic scripts). Such
 * pages can replace their DOM nodes shortly after load, so a first snapshot
 * waits briefly for DOM identity to stabilize. Classic-only scripts are not
 * treated as hydration evidence.
 * @param {string} html - response or live page HTML.
 * @returns {boolean} true when hydration evidence is present.
 */
export function hasHydrationEvidence(html) {
  const head = String(html ?? '').slice(0, 200_000).toLowerCase()
  if (SHELL_MARKERS.some(marker => head.includes(marker))) return true
  const scripts = inspectScripts(html)
  return scripts.dynamic || scripts.module
}

/**
 * Whether a 2xx HTML document is a client-rendered shell: little visible text
 * plus framework markup, a dynamic inline script, a module script, or app
 * scripts. Analytics/counter scripts are ignored when deciding this.
 * @param {string} html - response body.
 * @param {number} minTextChars - visible-text threshold.
 * @returns {boolean} true when rendering could add content.
 */
export function looksLikeShell(html, minTextChars) {
  const visible = visibleTextLength(html)
  if (visible >= minTextChars) return false
  const head = html.slice(0, 200_000).toLowerCase()
  if (SHELL_MARKERS.some(marker => head.includes(marker))) return true
  const scripts = inspectScripts(html)
  if (scripts.dynamic || scripts.module) return true
  // Classic scripts can simply enhance an already rendered page.
  return (scripts.appScripts >= 1 && hasEmptyMountPoint(html))
    || (scripts.appScripts >= 2 && hasOnlyPlaceholder(html))
}

/**
 * Decide whether an HTTP result should be retried through a browser.
 * @param {object} result - a successful HTTP tier result.
 * @param {number} result.statusCode - HTTP status.
 * @param {object} result.headers - response headers.
 * @param {string} result.html - decoded body, when the body is HTML.
 * @param {number} minTextChars - visible-text threshold.
 * @returns {'challenge'|'shell'|undefined} the escalation reason.
 */
export function escalationReason(result, minTextChars) {
  if (result.kind !== 'html') return undefined
  if (looksLikeChallenge(result.statusCode, result.headers, result.html)) return 'challenge'
  if (result.statusCode >= 200 && result.statusCode < 300 && looksLikeShell(result.html, minTextChars)) return 'shell'
  return undefined
}
