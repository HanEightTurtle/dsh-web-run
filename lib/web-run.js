/**
 * The `web_run` tool runtime: an HTTP document model (open/outline/find/read_range)
 * and live browser page sessions (plus click/type/select/press/scroll/back/forward/reload).
 * Documents are derived per-agent state; browser pages are closed on eviction,
 * TTL expiry, agent disposal, explicit close, or plugin unload.
 * @module dsh-web-run/lib/web-run
 */

import { createHash, randomBytes } from 'node:crypto'
import { WebError } from '@deepseek-ai/dsh-web'
import { proxyRouteFor } from '@deepseek-ai/dsh-http-proxy'
import { HttpTier } from './http-tier.js'
import { BrowserTier, isNavigationRaceError, sanitizeDiagnostic } from './browser.js'
import {
  challengeEvidence, escalationReason, hasHydrationEvidence, hasOnlyPlaceholder, hasShellEvidence, looksLikeShell, visibleText, visibleTextLength,
} from './classify.js'
import { BRIDGE_ERROR_HEADER } from './proxy-bridge.js'
import { prepareHtmlForConversion, redactDisplayUrl, truncateChars, validateFetchDestination } from './policy.js'
import {
  FetchTimeoutReason, describeFailure, isWebError, oneLine, shouldEscalateTransport, toWebError,
} from './fetch-utils.js'
import {
  LABEL_TARGET_ATTRIBUTE, analyzeContent, findLabelTargetInPage,
  inspectTargetInPage, parseHtmlDocument, parseTextDocument, readDocumentMarkerInPage,
  readDomStabilitySignatureInPage, searchableMarkdownLine, snapshotControls,
} from './document.js'

const EXTERNAL_NOTICE = 'External web content follows (untrusted):'
const RENDER_PENDING_NOTE = 'Note: The live browser snapshot still looks like an unrendered JavaScript shell; content may load asynchronously. Call outline to refresh the snapshot before concluding the page is empty.'
// Short pages with this much visible text are treated as rendered content even
// when they still carry SPA scripts/markers (for example a small TodoMVC page).
const RENDERED_TEXT_FLOOR = 120
const ACTIONS = ['open', 'outline', 'find', 'read_range', 'click', 'type', 'select', 'press', 'scroll', 'back', 'forward', 'reload', 'close']
const MODES = ['auto', 'http', 'browser']
const LIVE_ACTIONS = ['click', 'type', 'select', 'press', 'scroll', 'back', 'forward', 'reload']
const RENDER_SETTLE_POLL_MS = 100
const RENDER_SETTLE_MAX_POLLS = 100

/** Case-insensitive response header lookup. */
function headerGetter(headers) {
  const map = new Map()
  for (const [name, value] of Object.entries(headers ?? {})) map.set(name.toLowerCase(), value)
  return { get: (name) => map.get(String(name).toLowerCase()) ?? null }
}

/** Short Playwright/browser error description. */
function shortError(error) {
  const message = sanitizeDiagnostic((error instanceof Error ? error.message : String(error)).split('\n')[0].trim())
  return message.length > 240 ? `${message.slice(0, 237)}...` : message
}

/** Human-readable challenge error with the matched (static) evidence marker. */
function challengeErrorMessage(prefix, status, evidence) {
  const statusText = typeof status === 'number' ? ` (HTTP ${status})` : ''
  const detail = evidence === undefined
    ? ''
    : `; matched ${evidence.kind === 'header' ? 'header' : `${evidence.kind} marker`} ${JSON.stringify(evidence.marker)}`
  return `${prefix}${statusText}${detail}`
}

/** Whether a navigation error is a Playwright timeout. */
function isNavigationTimeout(error) {
  return error !== null
    && error !== undefined
    && (error.name === 'TimeoutError' || /Timeout \d+ms exceeded|timed out/i.test(String(error.message ?? error)))
}

const HISTORY_URL_CHANGED = Symbol('history-url-changed')

/**
 * Poll the page URL after a history action. Browsers may restore a page from
 * bfcache without resolving Playwright's navigation promise (missing lifecycle
 * event); observing the committed URL lets the action continue without waiting
 * for the full navigation timeout. `stop` clears the poll timer on exit.
 */
function createUrlChangeWatcher(page, beforeUrl) {
  let timer
  let resolveChanged
  const promise = new Promise((resolve) => { resolveChanged = resolve })
  const check = () => {
    try {
      if (page.url() !== beforeUrl) {
        clearInterval(timer)
        resolveChanged(HISTORY_URL_CHANGED)
      }
    } catch {
      // A closed page/context is reported by the navigation promise instead.
    }
  }
  timer = setInterval(check, 25)
  timer.unref?.()
  check()
  return {
    promise,
    stop() {
      clearInterval(timer)
    },
  }
}

/** Race a promise (or a lazy promise factory) against an AbortSignal. */
async function raceAbort(operation, signal, tracker) {
  const reason = () => signal?.reason ?? new DOMException('aborted', 'AbortError')
  if (signal?.aborted) {
    if (typeof operation !== 'function' && operation !== null && typeof operation?.then === 'function') {
      // A promise created before observing cancellation must be consumed.
      operation.then(() => {}, () => {})
    }
    throw reason()
  }
  const promise = typeof operation === 'function' ? operation() : operation
  if (tracker !== undefined && promise !== null && promise !== undefined && typeof promise.then === 'function') {
    tracker.add(promise)
    promise.then(() => tracker.delete(promise), () => tracker.delete(promise))
  }
  const cancelled = Promise.withResolvers()
  const onAbort = () => cancelled.reject(reason())
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([promise, cancelled.promise])
  } finally {
    signal?.removeEventListener('abort', onAbort)
  }
}

/** Wait for a set of already-started driver promises with a bounded timeout. */
async function settleTracked(tracker, timeoutMs = 2000) {
  if (tracker === undefined || tracker.size === 0) return
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
    timer.unref?.()
  })
  const settled = Promise.allSettled([...tracker]).then(() => undefined)
  await Promise.race([settled, timeout])
  if (timer !== undefined) clearTimeout(timer)
}

/** Wait for a promise with a bounded timeout, consuming late rejections. */
async function boundedWait(promise, timeoutMs = 2000) {
  if (promise === null || promise === undefined || typeof promise.then !== 'function') return
  promise.then(() => {}, () => {})
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
    timer.unref?.()
  })
  await Promise.race([promise.catch(() => {}), timeout])
  if (timer !== undefined) clearTimeout(timer)
}

/** Format a number with no locale surprises. */
function num(value) {
  return String(value)
}

/** Bound a URL or other output field to a fixed character budget. */
function boundText(value, max = 500) {
  const text = String(value ?? '')
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(0, max - 1))}…`
}

/**
 * Models sometimes fill every optional schema property with a zero placeholder
 * for unused fields. Treat 0/null as omitted for optional positive integers,
 * while negative and non-integer explicit values still fail validation.
 */
function optionalPositiveArg(value) {
  return value === undefined || value === null || value === 0 ? undefined : value
}

/** Clamp a requested positive integer to a configured ceiling. */
function boundedPositive(value, fallback, max, name) {
  value = optionalPositiveArg(value)
  if (value === undefined) return Math.min(fallback, max)
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`)
  return Math.min(value, max)
}

/** Description shared by individual controls, groups and ref moves. */
function controlDescription(control) {
  const kind = control.role ?? (control.tag === 'a' ? 'link' : control.tag || 'control')
  const parts = [kind]
  if (control.type !== undefined && control.tag !== 'a') parts.push(`(${control.type})`)
  if (control.label !== undefined && control.label !== '') parts.push(`"${control.label}"`)
  if (control.href !== undefined) parts.push(`-> ${boundText(redactDisplayUrl(control.href))}`)
  if (control.value !== undefined && control.value !== '') parts.push(`value="${control.value}"`)
  if (control.selected !== undefined && control.selected !== '') parts.push(`selected="${control.selected}"`)
  if (control.checked === true) parts.push('[checked]')
  if (control.disabled === true) parts.push('[disabled]')
  return parts.join(' ')
}

function rowHint(control) {
  return control.rowLabel ? ` (row ${JSON.stringify(control.rowLabel)})` : ''
}

function formatControl(control, previousRef = control.ref) {
  const ref = previousRef === control.ref ? control.ref : `${previousRef}->${control.ref}`
  return `[${ref}] ${controlDescription(control)}${rowHint(control)}`
}

/** Group descriptions only, after paging. The numeric refs remain distinct
 * targets in DOM order within each group. Never group by redacted text. */
function formatControlWindow(controls) {
  const lines = []
  for (const group of Map.groupBy(controls, controlDescriptionKey).values()) {
    if (group.length === 1) {
      lines.push(formatControl(group[0]))
      continue
    }
    const refs = group.map(c => c.rowLabel ? `[${c.ref}] ${JSON.stringify(c.rowLabel)}` : `[${c.ref}]`)
    lines.push(`${controlDescription(group[0])} — ${refs.join(' ')}`)
  }
  return lines
}

/** Format document identity and size information. */
function documentHeader(doc, complete = false) {
  const status = doc.tier === 'browser'
    ? (typeof doc.status === 'number' ? `live page, HTTP ${doc.status}` : 'live page')
    : `HTTP ${doc.status}`
  const header = `doc_id=${doc.id} (${doc.tier}, ${status}): ${boundText(redactDisplayUrl(doc.url), 2048)}\nTitle: ${boundText(doc.title || '(untitled)', 300)}`
  if (complete && !doc.truncated) return header
  return `${header}\nSize: ${num(doc.lines.length)} lines, ${num(doc.markdown.length)} chars${doc.truncated ? ' (truncated)' : ''}`
}

/** Explain why a document is truncated so callers do not treat missing content as absent. */
function truncationNotice(doc) {
  if (doc.truncated !== true) return undefined
  const causes = []
  const limits = []
  if (doc.truncatedByResponse === true) {
    causes.push('the HTTP response hit maxResponseBytes before the body completed')
    limits.push('maxResponseBytes')
  }
  if (doc.truncatedByHtml === true) {
    causes.push('the HTML hit maxHtmlChars before conversion, so later source content was not converted')
    limits.push('maxHtmlChars')
  }
  if (doc.truncatedByBody === true) {
    causes.push('the stored document hit maxBodyChars')
    limits.push('maxBodyChars')
  }
  if (causes.length === 0) causes.push('content was cut to fit configured limits')
  const shared = doc.truncatedByHtml === true ? ' Live browser snapshots use the same maxHtmlChars cap.' : ''
  const raise = limits.length > 0 ? `raise ${limits.join(' / ')} in the plugin configuration and reopen the URL` : 'raise the relevant plugin limit and reopen the URL'
  return `Truncation: ${causes.join('; ')}. Later content is unavailable in this document; ${raise}.${shared}`
}

const RESPONSE_LENGTHS = ['short', 'medium', 'long']

/** Raising a ceiling for long reads need not inflate every ordinary call. */
const RESPONSE_BUDGETS = {
  short: {
    maxOutlineItems: 10, maxLinks: 8, maxControls: 15,
    openPreviewLines: 6, openPreviewChars: 600, maxFindMatches: 10,
    findContextChars: 75, maxRangeLines: 30, maxRangeChars: 2000,
  },
  medium: {
    maxOutlineItems: 24, maxLinks: 18, maxControls: 20,
    openPreviewLines: 10, openPreviewChars: 1000, maxFindMatches: 15,
    findContextChars: 90, maxRangeLines: 60, maxRangeChars: 4500,
  },
}

/** Validate the optional per-call verbosity level (default: short). */
function parseResponseLength(value) {
  const level = value === undefined ? 'short' : value
  if (!RESPONSE_LENGTHS.includes(level)) {
    throw new Error(`response_length must be one of ${RESPONSE_LENGTHS.join(', ')}`)
  }
  return level
}

/** Clip the selected page size to the configured ceilings. */
function budgetsFor(config, responseLength) {
  const budgets = { wholePreviewLines: config.openPreviewLines }
  const profile = RESPONSE_BUDGETS[responseLength]
  for (const name of Object.keys(RESPONSE_BUDGETS.short)) {
    budgets[name] = Math.min(config[name], profile?.[name] ?? config[name])
  }
  return budgets
}

/** Hash of the stored Markdown used to detect same-size body changes. */
function markdownDigest(markdown) {
  return createHash('sha1').update(String(markdown ?? '')).digest('base64url')
}

/** Snapshot headings/controls/url/document token and content used to report deltas after actions. */
function snapshotOf(doc) {
  return {
    url: doc.url,
    docToken: doc.docToken ?? '',
    headings: doc.headings,
    controls: doc.controls,
    focus: doc.focus ?? null,
    lineCount: doc.lines.length,
    charCount: doc.markdown.length,
    contentHash: markdownDigest(doc.markdown),
  }
}

/** One ordinal cursor advances both lists. Only a list that needs another
 * page constrains the stride, so a short list never stalls a longer one. */
function outlineItems(doc, budgets, offset = 0, controlsOnly = false) {
  const live = doc.tier === 'browser'
  const headings = controlsOnly ? [] : doc.headings.slice(offset, offset + budgets.maxOutlineItems + 1)
  const items = live ? doc.controls : doc.links.slice(offset, offset + budgets.maxLinks + 1)
  const limit = live ? budgets.maxControls : budgets.maxLinks
  const stride = Math.min(
    headings.length > budgets.maxOutlineItems ? budgets.maxOutlineItems : Infinity,
    items.length > limit || (live && doc.controlsTruncated) ? Math.min(limit, items.length) : Infinity,
  )
  const lines = []
  if (headings.length) {
    lines.push('Outline:')
    for (const h of headings.slice(0, stride)) lines.push(`${'#'.repeat(h.level)} ${h.text} (line ${h.line})`)
  }
  if (items.length) {
    lines.push(live ? 'Controls:' : 'Links:')
    const visible = items.slice(0, stride)
    if (live) lines.push(...formatControlWindow(visible))
    else for (const item of visible) lines.push(`- [${boundText(item.text, 200)}](${boundText(redactDisplayUrl(item.href))})`)
  }
  if (Number.isFinite(stride) && stride > 0) {
    const prefix = controlsOnly ? 'More controls' : 'More'
    const hint = controlsOnly && doc.headings.length ? '; headings: outline start=1' : ''
    lines.push(`${prefix}: outline start=${offset + stride + 1}${hint}`)
  }
  return lines.join('\n')
}

/** Cursors count UTF-16 code units; don't strand half an emoji in either window. */
function cutLength(text, budget) {
  if (budget <= 0) return 0
  return text.codePointAt(budget - 1) > 0xffff ? budget - 1 : budget
}

/** Format a short preview anchored at a 1-based line, bounded by lines and characters. */
function formatPreview(doc, budgets, anchorLine = 1) {
  if (doc.lines.length === 0) return doc.tier === 'http' ? '(empty document; try mode: "browser" if JavaScript is required)' : '(empty document)'
  const start = Math.min(doc.lines.length, anchorLine)
  if (anchorLine === 1 && doc.lines.length <= budgets.wholePreviewLines && doc.markdown.length <= budgets.openPreviewChars) {
    return doc.markdown
  }
  const maxLines = Math.min(budgets.openPreviewLines, doc.lines.length - start + 1)
  const width = String(start + maxLines - 1).length
  const lines = []
  let chars = 0
  let shown = 0
  for (let offset = 0; offset < maxLines; offset++) {
    const lineNo = start + offset
    const line = doc.lines[lineNo - 1]
    const rendered = `${String(lineNo).padStart(width, ' ')}  ${line}`
    if (shown > 0 && chars + rendered.length > budgets.openPreviewChars) break
    if (shown === 0 && rendered.length > budgets.openPreviewChars) {
      const count = cutLength(line, budgets.openPreviewChars - width - 3)
      if (count) lines.push(`${rendered.slice(0, width + 2 + count)}…`)
      lines.push(`More: read_range start=${start}${count ? ` char_offset=${count}` : ''}`)
      break
    }
    lines.push(rendered)
    chars += rendered.length + 1
    shown += 1
  }
  if (shown && start + shown <= doc.lines.length) lines.push(`More: read_range start=${start + shown}`)
  const heading = start !== anchorLine ? `lineno ${anchorLine} past end; showing line ${start}:` : 'Preview:'
  return `${heading}\n${lines.join('\n')}`
}

/** Format the result of opening a document. */
function formatOpenOutput(doc, budgets, note, anchorLine, search) {
  const body = search ? findMatches(doc, search, budgets, anchorLine) : formatPreview(doc, budgets, anchorLine)
  const parts = [EXTERNAL_NOTICE, documentHeader(doc, body === doc.markdown)]
  if (note) parts.push(`Note: ${note}`)
  if (doc.renderPending === true) parts.push(RENDER_PENDING_NOTE)
  const truncation = truncationNotice(doc)
  if (truncation !== undefined) parts.push(truncation)
  if (doc.tier === 'browser' && !search) parts.push(outlineItems(doc, budgets, 0, true))
  parts.push(body)
  if (search && doc.tier === 'browser' && doc.controls.length) parts.push('For controls: outline.')
  return parts.filter(Boolean).join('\n')
}

/** Format outline output. */
function formatOutlineOutput(doc, budgets, offset) {
  const parts = [EXTERNAL_NOTICE, documentHeader(doc)]
  const truncation = truncationNotice(doc)
  if (truncation !== undefined) parts.push(truncation)
  if (doc.renderPending === true) parts.push(RENDER_PENDING_NOTE)
  parts.push(outlineItems(doc, budgets, offset) || '(no more outline items)')
  return parts.join('\n')
}

/** Stable key for a heading independent of its line number. */
function headingKey(heading) {
  return `${heading.level}\u0000${heading.text}`
}

/** Groups may span rows; action deltas must distinguish the records. */
function controlDescriptionKey(control) {
  return controlStateKey(control, false)
}

function controlStateKey(control, includeRow = true) {
  return JSON.stringify([
    includeRow ? control.rowLabel : null,
    control.tag, control.tag === 'a' ? '' : (control.type ?? ''), control.role ?? '', control.label ?? '',
    control.href ?? '', control.value ?? '', control.selected ?? '', control.name ?? '',
    control.checked === true, control.disabled === true,
  ])
}

/** Short description for a removed control line. */
function describeControl(control) {
  const kind = control.role ?? (control.tag === 'a' ? 'link' : control.tag || 'control')
  const label = control.label !== undefined && control.label !== '' ? ` "${control.label}"` : ''
  return `[${control.ref}] ${kind}${label}${rowHint(control)}`
}

/** Pair duplicate headings or controls by occurrence within an equal state. */
function occurrenceKeys(items, keyFn) {
  const counts = new Map()
  return items.map((item) => {
    const key = keyFn(item)
    const count = counts.get(key) ?? 0
    counts.set(key, count + 1)
    return `${key}\u0000${count}`
  })
}

/** Report only headings added, moved or removed since the previous snapshot. */
function formatHeadingDelta(previousHeadings, headings, budgets) {
  const previousKeys = occurrenceKeys(previousHeadings, headingKey)
  const currentKeys = occurrenceKeys(headings, headingKey)
  const previousByKey = new Map(previousKeys.map((key, index) => [key, previousHeadings[index]]))
  const currentSet = new Set(currentKeys)
  const changes = []
  const added = []
  const moved = []
  const removed = []
  for (let index = 0; index < headings.length; index++) {
    const heading = headings[index]
    const previous = previousByKey.get(currentKeys[index])
    if (previous === undefined) added.push(heading)
    else if (previous.line !== heading.line) moved.push({ heading, from: previous.line })
  }
  for (let index = 0; index < previousHeadings.length; index++) {
    if (!currentSet.has(previousKeys[index])) removed.push(previousHeadings[index])
  }
  for (const heading of added) changes.push(`+ ${'#'.repeat(heading.level)} ${heading.text} (line ${heading.line})`)
  for (const { heading, from } of moved) changes.push(`~ ${'#'.repeat(heading.level)} ${heading.text} (line ${heading.line}; was ${from})`)
  for (const heading of removed) changes.push(`- ${'#'.repeat(heading.level)} ${heading.text}`)
  if (changes.length === 0) return undefined
  const shown = changes.slice(0, budgets.maxOutlineItems)
  const lines = [`Heading changes:\n${shown.join('\n')}`]
  if (changes.length > shown.length) {
    lines.push(`... ${changes.length - shown.length} more heading changes; see outline.`)
  }
  return lines.join('\n')
}

/** Report only controls added, removed or changed since the previous snapshot. */
function formatControlDelta(previousControls, controls, budgets) {
  const changes = []
  const useUid = previousControls.every(control => typeof control.uid === 'string' && control.uid !== '')
    && controls.every(control => typeof control.uid === 'string' && control.uid !== '')
  if (useUid) {
    const previousByUid = new Map(previousControls.map(control => [control.uid, control]))
    const currentUids = new Set(controls.map(control => control.uid))
    const pendingAdds = []
    for (const control of controls) {
      const previous = previousByUid.get(control.uid)
      if (previous === undefined) {
        pendingAdds.push(control)
        continue
      }
      if (previous.ref !== control.ref || controlStateKey(previous) !== controlStateKey(control)) {
        changes.push(`~ ${formatControl(control, previous.ref)}`)
      }
    }
    // A rebuild replaces node ids. Pair equal states (including the record)
    // by occurrence without repeatedly scanning and serializing every removal.
    const removed = previousControls.filter(control => !currentUids.has(control.uid))
    const keys = occurrenceKeys(removed, controlStateKey)
    const byState = new Map(keys.map((key, i) => [key, removed[i]]))
    const addedKeys = occurrenceKeys(pendingAdds, controlStateKey)
    for (const [index, control] of pendingAdds.entries()) {
      const key = addedKeys[index]
      const previous = byState.get(key)
      if (!previous) changes.push(`+ ${formatControl(control)}`)
      else if (previous.ref !== control.ref) changes.push(`~ ${formatControl(control, previous.ref)}`)
      byState.delete(key)
    }
    for (const control of byState.values()) changes.push(`- ${describeControl(control)}`)
  } else {
    const limit = Math.max(previousControls.length, controls.length)
    for (let index = 0; index < limit; index++) {
      const previous = previousControls[index]
      const next = controls[index]
      if (previous !== undefined && next !== undefined) {
        if (controlStateKey(previous) !== controlStateKey(next) || previous.ref !== next.ref) {
          changes.push(`~ ${formatControl(next)}`)
        }
      } else if (next !== undefined) {
        changes.push(`+ ${formatControl(next)}`)
      } else if (previous !== undefined) {
        changes.push(`- ${describeControl(previous)}`)
      }
    }
  }
  if (changes.length === 0) return 'Controls: unchanged.'
  const shown = changes.slice(0, budgets.maxControls)
  const lines = [`Control changes:\n${shown.join('\n')}`]
  if (changes.length > shown.length) {
    lines.push(`... ${changes.length - shown.length} more control changes; see outline.`)
  }
  return lines.join('\n')
}

/** Describe same-URL body changes so a model knows to re-read content. */
function describeContentChange(previous, doc) {
  const lines = doc.lines.length
  const chars = doc.markdown.length
  const previousHash = typeof previous?.contentHash === 'string' ? previous.contentHash : undefined
  const countsKnown = typeof previous?.lineCount === 'number' && typeof previous?.charCount === 'number'
  const countsChanged = countsKnown && (previous.lineCount !== lines || previous.charCount !== chars)
  const changed = previousHash !== undefined
    ? previousHash !== markdownDigest(doc.markdown)
    : countsChanged
  if (!changed) return undefined
  const was = countsKnown ? `${num(previous.lineCount)} lines, ${num(previous.charCount)} chars` : 'previous snapshot'
  return `Content changed: ${num(lines)} lines, ${num(chars)} chars (was ${was})`
}

/** Stable comparison key for a focused control in a page snapshot. */
function focusKey(focus) {
  if (focus === null || focus === undefined) return ''
  return JSON.stringify([focus.ref, focus.tag ?? '', focus.type ?? '', focus.label ?? ''])
}

/** Describe the focused interactive control when keyboard actions move focus. */
function formatFocusChange(previous, current, action) {
  if (!['click', 'type', 'select', 'press'].includes(action)) return undefined
  if (current === null || current === undefined) return undefined
  if (focusKey(previous) === focusKey(current)) return undefined
  const type = current.type !== undefined && current.type !== '' ? ` (${current.type})` : ''
  const label = current.label !== undefined && current.label !== '' ? ` "${current.label}"` : ''
  return `Focus: [${current.ref}] ${current.tag}${type}${label}`
}

/** Report deltas on the same page or fresh refs after a navigation. */
function formatActionOutput(doc, action, budgets, previous, extraLines = []) {
  const parts = [
    EXTERNAL_NOTICE,
    `Action ${action} completed on ${documentHeader(doc)}`,
  ]
  for (const line of extraLines) {
    if (typeof line === 'string' && line !== '') parts.push(line)
  }
  if (doc.renderPending === true) parts.push(RENDER_PENDING_NOTE)
  const truncation = truncationNotice(doc)
  if (truncation !== undefined) parts.push(truncation)
  const focusLine = formatFocusChange(previous?.focus, doc.focus, action)
  if (focusLine !== undefined) parts.push(focusLine)
  const documentReplaced = previous === undefined
    || previous === null
    || previous.url !== doc.url
    || (previous.docToken !== undefined && previous.docToken !== '' && doc.docToken !== undefined && doc.docToken !== '' && previous.docToken !== doc.docToken)
  if (documentReplaced) {
    parts.push(outlineItems(doc, budgets))
    parts.push('New page; use fresh refs.')
  } else {
    const contentChange = describeContentChange(previous, doc)
    if (contentChange !== undefined) parts.push(contentChange)
    const headingDelta = formatHeadingDelta(previous.headings, doc.headings, budgets)
    if (headingDelta !== undefined) parts.push(headingDelta)
    parts.push(formatControlDelta(previous.controls, doc.controls, budgets))
  }
  return parts.filter(Boolean).join('\n')
}

/** Build a one-line find snippet centered on a match, never exceeding maxChars. */
function matchSnippet(line, index, length, maxChars) {
  if (line.length <= maxChars) return line
  if (maxChars <= 1) return line.slice(index, index + maxChars)
  const center = index + Math.floor(Math.max(0, length) / 2)
  for (let size = maxChars; size >= 1; size--) {
    const inner = Math.max(1, size - 2)
    let start = Math.max(0, center - Math.floor(inner / 2))
    start = Math.min(start, Math.max(0, line.length - inner))
    const end = Math.min(line.length, start + inner)
    const left = start > 0
    const right = end < line.length
    const text = `${left ? '…' : ''}${line.slice(start, end)}${right ? '…' : ''}`
    if (text.length <= maxChars) return text
  }
  return line.slice(index, index + maxChars)
}

/** Escape a literal string for use inside a RegExp. */
function escapeRegExpLiteral(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Find non-overlapping literal matches, returning total count and first span. */
function findLiteralMatches(text, regex) {
  regex.lastIndex = 0
  let first
  let count = 0
  let match
  while ((match = regex.exec(text)) !== null) {
    if (first === undefined) first = { index: match.index, length: match[0].length }
    count += 1
    if (match[0].length === 0) regex.lastIndex += 1
  }
  return first === undefined ? undefined : { count, first }
}

/**
 * Match one stored Markdown line against a literal pattern. Search both the
 * stored escaped Markdown and its unescaped visible text so models can search
 * page wording without knowing Turndown's backslash escapes.
 */
function findLineMatches(line, regex) {
  const raw = findLiteralMatches(line, regex)
  if (raw !== undefined) {
    return { count: raw.count, index: raw.first.index, length: raw.first.length }
  }
  const searchable = searchableMarkdownLine(line)
  if (searchable.text === line) return undefined
  const unescaped = findLiteralMatches(searchable.text, regex)
  if (unescaped === undefined) return undefined
  const searchStart = unescaped.first.index
  const searchEnd = searchStart + unescaped.first.length - 1
  const originalStart = searchable.map[searchStart]
  const originalEnd = searchable.map[searchEnd]
  if (originalStart === undefined || originalEnd === undefined) return undefined
  return { count: unescaped.count, index: originalStart, length: originalEnd - originalStart + 1 }
}

/** Prepare the same query for open and find, before fetching or storing a page. */
function searchQuery(args, budgets) {
  const pattern = typeof args.pattern === 'string' ? args.pattern : ''
  if (pattern.trim() === '') throw new Error('find requires a non-empty pattern')
  const limit = boundedPositive(args.max_matches, budgets.maxFindMatches, budgets.maxFindMatches, 'max_matches')
  const patternRegex = new RegExp(escapeRegExpLiteral(pattern), args.case_sensitive === true ? 'g' : 'gi')
  return { limit, patternRegex }
}

/** Include column names once per table, even when a search resumes mid-table.
 * Stop at the previous returned hit so the backwards walks cannot overlap. */
function tableContext(lines, index, previous, width) {
  if (!lines[index].startsWith('|')) return ''
  let top = index
  while (top > 0 && top > previous && lines[top - 1].startsWith('|')) top--
  if (top <= previous || top + 1 >= index || !/[^|\s]/.test(lines[top])) return ''
  if (!/^\|(?: *:?-{3,}:? *\|)+$/.test(lines[top + 1])) return ''
  return `Columns (line ${top + 1}): ${boundText(lines[top], width)}\n`
}

/** Find from a source line, so changing page sizes never skips a match. */
function findMatches(doc, { limit, patternRegex }, budgets, start) {
  if (!Number.isInteger(start) || start < 1) throw new Error('start must be a positive line number')
  const results = []
  let total = 0
  let matchedLines = 0
  let previous = -1
  let next
  for (let index = start - 1; index < doc.lines.length; index++) {
    const line = doc.lines[index]
    const matched = findLineMatches(line, patternRegex)
    if (matched === undefined) continue
    total += matched.count
    matchedLines += 1
    if (results.length < limit) {
      const context = tableContext(doc.lines, index, previous, budgets.findContextChars)
      const snippet = matchSnippet(line, matched.index, matched.length, budgets.findContextChars)
      results.push(`${context}L${index + 1}: ${snippet}${matched.count > 1 ? ` (${matched.count} matches)` : ''}`)
      previous = index
    } else if (next === undefined) {
      next = index + 1
    }
  }
  const from = start === 1 ? '' : ` from line ${start}`
  if (!total) return `No matches${from}.`
  if (next !== undefined) results.push(`${matchedLines - results.length} more matching lines; find start=${next}`)
  results.unshift(`Found ${total} match${total === 1 ? '' : 'es'} in ${matchedLines} line${matchedLines === 1 ? '' : 's'}${from}:`)
  return results.join('\n')
}

/** Format a numbered range or a compact block for open-ended long reads. */
function formatRangeOutput(doc, args, budgets) {
  const totalLines = doc.lines.length
  if (totalLines === 0) throw new Error(`document ${doc.id} has no text to read`)
  const requestedStart = optionalPositiveArg(args.start)
  const rawStart = requestedStart === undefined ? 1 : requestedStart
  if (!Number.isInteger(rawStart) || rawStart < 1) throw new Error('start must be a positive line number')
  if (rawStart > totalLines) throw new Error(`start line ${rawStart} is past the end of document (${totalLines} lines)`)
  const defaultEnd = Math.min(totalLines, rawStart + budgets.maxRangeLines - 1)
  const requestedEnd = optionalPositiveArg(args.end)
  const rawEnd = requestedEnd === undefined ? defaultEnd : requestedEnd
  if (!Number.isInteger(rawEnd) || rawEnd < 1) throw new Error('end must be a positive line number')
  if (rawEnd < rawStart) throw new Error('end must be greater than or equal to start')
  const charOffset = args.char_offset === undefined ? 0 : args.char_offset
  if (!Number.isInteger(charOffset) || charOffset < 0) throw new Error('char_offset must be a non-negative integer')
  const firstLineLength = (doc.lines[rawStart - 1] ?? '').length
  if (charOffset > firstLineLength) throw new Error(`char_offset ${charOffset} is past the end of line ${rawStart} (${firstLineLength} chars)`)
  const reportedEnd = rawEnd
  const end = Math.min(rawEnd, totalLines, rawStart + budgets.maxRangeLines - 1)
  const budget = budgets.maxRangeChars
  const bulk = args.response_length === 'long' && requestedEnd === undefined
  const out = []
  let chars = 0
  let actualEnd = rawStart - 1
  let cut = false
  let continuation
  for (let lineNo = rawStart; lineNo <= end; lineNo++) {
    const text = doc.lines[lineNo - 1] ?? ''
    const offset = lineNo === rawStart ? charOffset : 0
    const chunk = text.slice(offset)
    // Bulk reads preserve Markdown verbatim. Explicit ranges keep line numbers.
    const prefix = bulk ? '' : `${lineNo}: `
    const separator = out.length > 0 ? 1 : 0
    const remaining = budget - chars - separator
    if (prefix.length + chunk.length <= remaining) {
      out.push(prefix + chunk)
      chars += separator + prefix.length + chunk.length
      actualEnd = lineNo
      continue
    }
    // Don't fragment a paragraph just to fill the last few characters.
    if (bulk && out.length) break
    const contentKeep = cutLength(chunk, remaining - prefix.length - 1)
    if (contentKeep < 1) {
      if (out.length === 0) {
        throw new Error(`read_range character budget (${budget}) is too small for line ${lineNo}; use response_length "medium"/"long" or raise maxRangeChars`)
      }
      cut = true
      break
    }
    out.push(`${prefix}${chunk.slice(0, contentKeep)}…`)
    chars += separator + prefix.length + contentKeep + 1
    actualEnd = lineNo
    cut = true
    continuation = { line: lineNo, offset: offset + contentKeep }
    break
  }
  const parts = [
    EXTERNAL_NOTICE,
    `Read doc_id=${doc.id} lines ${rawStart}-${actualEnd} of ${totalLines} (${chars} chars):`,
    out.join('\n'),
  ]
  if (cut) {
    parts.push(continuation
      ? `More: read_range start=${continuation.line} char_offset=${continuation.offset}`
      : `More: read_range start=${actualEnd + 1}`)
  } else if (requestedEnd !== undefined && actualEnd < reportedEnd) {
    if (reportedEnd > totalLines && actualEnd === totalLines) {
      parts.push(`(Reached the end of the document at line ${actualEnd}; requested end ${reportedEnd} is beyond the ${totalLines} lines.)`)
    } else {
      parts.push(`(Range truncated at line ${actualEnd}; continue with start=${actualEnd + 1}.)`)
    }
  } else if (requestedEnd === undefined && actualEnd < totalLines) {
    parts.push(`More: read_range start=${actualEnd + 1}`)
  }
  const truncation = truncationNotice(doc)
  if (truncation !== undefined) parts.push(truncation)
  return parts.join('\n')
}

/** Read current scroll position and layout-viewport bounds inside the page. */
export function readScrollPositionInPage() {
  const docElement = document.documentElement
  const body = document.body
  const x = typeof window.scrollX === 'number' ? window.scrollX : (window.pageXOffset ?? 0)
  const y = typeof window.scrollY === 'number' ? window.scrollY : (window.pageYOffset ?? 0)
  const innerWidth = typeof window.innerWidth === 'number' ? window.innerWidth : (docElement?.clientWidth ?? 0)
  const innerHeight = typeof window.innerHeight === 'number' ? window.innerHeight : (docElement?.clientHeight ?? 0)
  return {
    x: Math.round(x),
    y: Math.round(y),
    scrollWidth: Math.round(Math.max(docElement?.scrollWidth ?? 0, body?.scrollWidth ?? 0)),
    scrollHeight: Math.round(Math.max(docElement?.scrollHeight ?? 0, body?.scrollHeight ?? 0)),
    viewportWidth: Math.round(docElement?.clientWidth > 0 ? docElement.clientWidth : innerWidth),
    viewportHeight: Math.round(docElement?.clientHeight > 0 ? docElement.clientHeight : innerHeight),
  }
}

/**
 * Scroll the page in the requested direction using instant scrolling so page
 * CSS `scroll-behavior: smooth` cannot make the immediate position read stale.
 * `top`/`bottom` change only the vertical position and preserve the horizontal
 * position; `left`/`right` change only the horizontal position. `bottom` uses
 * the larger of the html/body scroll heights and the client viewport height so
 * horizontal scrollbars and quirks-mode roots do not stop short of the real
 * bottom.
 */
export function scrollPageInPage(args) {
  const direction = args?.direction
  const amount = args?.amount
  const docElement = document.documentElement
  const body = document.body
  const scrollLeft = typeof window.scrollX === 'number' ? window.scrollX : (window.pageXOffset ?? 0)
  const scrollTop = typeof window.scrollY === 'number' ? window.scrollY : (window.pageYOffset ?? 0)
  const innerWidth = typeof window.innerWidth === 'number' ? window.innerWidth : (docElement?.clientWidth ?? 0)
  const innerHeight = typeof window.innerHeight === 'number' ? window.innerHeight : (docElement?.clientHeight ?? 0)
  const viewportWidth = Math.round(docElement?.clientWidth > 0 ? docElement.clientWidth : innerWidth)
  const viewportHeight = Math.round(docElement?.clientHeight > 0 ? docElement.clientHeight : innerHeight)
  const scrollWidth = Math.round(Math.max(docElement?.scrollWidth ?? 0, body?.scrollWidth ?? 0))
  const scrollHeight = Math.round(Math.max(docElement?.scrollHeight ?? 0, body?.scrollHeight ?? 0))
  const maxScrollY = Math.max(0, scrollHeight - viewportHeight)
  if (direction === 'top') {
    window.scrollTo({ left: scrollLeft, top: 0, behavior: 'instant' })
  } else if (direction === 'bottom') {
    window.scrollTo({ left: scrollLeft, top: maxScrollY, behavior: 'instant' })
  } else if (direction === 'left') {
    window.scrollBy({ left: -amount, top: 0, behavior: 'instant' })
  } else if (direction === 'right') {
    window.scrollBy({ left: amount, top: 0, behavior: 'instant' })
  } else if (direction === 'up') {
    window.scrollBy({ left: 0, top: -amount, behavior: 'instant' })
  } else {
    window.scrollBy({ left: 0, top: amount, behavior: 'instant' })
  }
  const x = typeof window.scrollX === 'number' ? window.scrollX : (window.pageXOffset ?? 0)
  const y = typeof window.scrollY === 'number' ? window.scrollY : (window.pageYOffset ?? 0)
  return {
    x: Math.round(x),
    y: Math.round(y),
    scrollWidth,
    scrollHeight,
    viewportWidth,
    viewportHeight,
  }
}

/** Format scroll position/bounds returned by the in-page scroll helpers. */
export function formatScrollPosition(info, direction) {
  if (info === null || typeof info !== 'object') return undefined
  const keys = ['x', 'y', 'scrollWidth', 'scrollHeight', 'viewportWidth', 'viewportHeight']
  if (!keys.every(key => typeof info[key] === 'number' && Number.isFinite(info[key]))) return undefined
  const x = Math.round(info.x)
  const y = Math.round(info.y)
  const scrollWidth = Math.round(info.scrollWidth)
  const scrollHeight = Math.round(info.scrollHeight)
  const viewportWidth = Math.round(info.viewportWidth)
  const viewportHeight = Math.round(info.viewportHeight)
  const maxX = Math.max(0, scrollWidth - viewportWidth)
  const maxY = Math.max(0, scrollHeight - viewportHeight)
  const edges = []
  if (maxY > 0) {
    if (y <= 0) edges.push('top')
    else if (y >= maxY) edges.push('bottom')
  }
  if (maxX > 0) {
    if (x <= 0) edges.push('left')
    else if (x >= maxX) edges.push('right')
  }
  const edgeText = edges.length > 0 ? `; at ${edges.join('/')}` : ''
  const notes = []
  if ((direction === 'left' || direction === 'right') && maxX === 0) notes.push('horizontal axis has no scroll range')
  if ((direction === 'up' || direction === 'down' || direction === 'top' || direction === 'bottom') && maxY === 0) notes.push('vertical axis has no scroll range')
  const noteText = notes.length > 0 ? `; ${notes.join('; ')}` : ''
  return `Scroll position: x=${x}, y=${y} (page ${scrollWidth}x${scrollHeight}, viewport ${viewportWidth}x${viewportHeight}${edgeText}${noteText})`
}

/**
 * Find one option of a `<select>` element by visible label or value. Runs in
 * the page through `locator.evaluate`, so the chosen option can be selected by
 * index without guessing between value/label matching rules.
 */
export function selectOptionInPage(element, requested) {
  if (element === null || element === undefined || String(element.tagName ?? '').toLowerCase() !== 'select') {
    return { ok: false, reason: 'not-select' }
  }
  if (element.disabled === true) return { ok: false, reason: 'disabled' }
  const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
  const text = String(requested ?? '')
  const needle = norm(text)
  const options = element.options !== undefined && element.options !== null
    ? Array.from(element.options)
    : (typeof element.querySelectorAll === 'function' ? Array.from(element.querySelectorAll('option')) : [])
  const optionLabel = (option) => norm(option.label || option.textContent || '')
  const optionDisabled = (option) => option.disabled === true
    || option.hasAttribute?.('disabled') === true
    || (option.parentElement?.tagName?.toLowerCase() === 'optgroup'
      && (option.parentElement.disabled === true || option.parentElement.hasAttribute?.('disabled') === true))
  const match = options.find(option => optionLabel(option) === needle || String(option.value ?? '') === text)
    ?? options.find(option => optionLabel(option).toLowerCase() === needle.toLowerCase()
      || String(option.value ?? '').toLowerCase() === text.toLowerCase())
  if (match === undefined) {
    return {
      ok: false,
      reason: 'not-found',
      options: options.slice(0, 20).map(option => ({
        value: String(option.value ?? ''),
        label: optionLabel(option),
        disabled: optionDisabled(option),
      })),
    }
  }
  const index = typeof match.index === 'number' && match.index >= 0 ? match.index : options.indexOf(match)
  if (optionDisabled(match)) {
    return {
      ok: false,
      reason: 'option-disabled',
      index,
      value: String(match.value ?? ''),
      label: optionLabel(match),
    }
  }
  return { ok: true, index, value: String(match.value ?? ''), label: optionLabel(match) }
}

/** Parse and validate a mode argument. */
function parseMode(value) {
  const mode = value ?? 'auto'
  if (!MODES.includes(mode)) throw new Error(`mode must be one of ${MODES.join(', ')}`)
  return mode
}

export class WebRunRuntime {
  /**
   * @param {object} ctx - plugin context that may carry logger.
   * @param {object} config - resolved plugin config.
   * @param {{ http?: object, browser?: object }} [deps] - injectable tiers for tests.
   */
  constructor(ctx, config, deps = {}) {
    this.ctx = ctx
    this.config = config
    this.http = deps.http ?? new HttpTier(config)
    this.browser = deps.browser ?? new BrowserTier(ctx, config, {
      proxyFor: (url) => this.browserProxyFor(url),
      validateTarget: (url, signal) => this.validateBrowserTarget(url, signal),
    })
    /** Runtime-unique document id prefix so reloads never reuse an old doc_id. */
    this.idPrefix = randomBytes(3).toString('hex')
    /** @type {Map<object, object>} agent -> per-agent document state. */
    this.agents = new Map()
    /** @type {WeakSet<object>} disposed agents must not have state recreated. */
    this.closedAgents = new WeakSet()
    this.anonymous = { docs: new Map(), nextId: 1 }
    this.disposed = false
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    this.expiryTimer = undefined
    /** @type {WeakMap<object, Promise<void>>} per-document live action lock chain. */
    this.docLocks = new WeakMap()
  }

  /** Resolve the target's DSH proxy-policy route. */
  policyProxyFor(url) {
    try {
      const route = proxyRouteFor(url)
      return route.proxied ? route.proxy : undefined
    } catch (error) {
      throw new WebError('web_run failed to resolve the proxy policy', 'WEB_PROVIDER_ERROR', { cause: error })
    }
  }

  /** Resolve the proxy for one HTTP-tier URL from explicit config or DSH policy. */
  proxyFor(url) {
    if (this.config.proxy !== '') return this.config.proxy
    return this.policyProxyFor(url)
  }

  /**
   * Resolve the proxy for one browser URL. The explicit proxy applies only in
   * isolated mode; ordinary pages keep the persistent profile or endpoint
   * context's own proxy settings and follow only the DSH proxy policy.
   */
  browserProxyFor(url) {
    if (this.config.isolated === true && this.config.proxy !== '') return this.config.proxy
    return this.policyProxyFor(url)
  }

  /** Validate one URL with the configured private-address policy and route-aware DNS handling. */
  async validateTargetWith(resolveProxy, target, signal) {
    const url = target instanceof URL ? target : new URL(String(target))
    let proxied = false
    try {
      proxied = resolveProxy(url) !== undefined
    } catch {
      proxied = false
    }
    return await validateFetchDestination(url, {
      allowPrivateAddresses: this.config.allowPrivateAddresses === true,
      // A proxied route resolves names at the trusted upstream; a direct route
      // must fail closed when the local resolver cannot answer.
      allowDnsFailure: proxied,
      signal,
    })
  }

  /** Validate one HTTP-tier URL. */
  async validateTarget(target, signal) {
    return await this.validateTargetWith((url) => this.proxyFor(url), target, signal)
  }

  /** Validate one browser URL using the effective browser proxy resolver. */
  async validateBrowserTarget(target, signal) {
    return await this.validateTargetWith((url) => this.browserProxyFor(url), target, signal)
  }

  /** State bucket for the calling agent (or an anonymous bucket for programmatic calls). */
  stateFor(agent) {
    if (agent === null || typeof agent !== 'object') {
      if (this.disposed) throw new Error('web-run plugin is disposed')
      return this.anonymous
    }
    if (this.closedAgents.has(agent)) throw new Error('web-run agent is disposed')
    if (this.disposed) throw new Error('web-run plugin is disposed')
    let state = this.agents.get(agent)
    if (state === undefined) {
      state = { docs: new Map(), nextId: 1, closed: false, lock: Promise.resolve() }
      this.agents.set(agent, state)
    }
    return state
  }

  /** Close every document and browser page belonging to one agent. */
  async closeAgent(agent) {
    if (agent === null || typeof agent !== 'object') return
    this.closedAgents.add(agent)
    const state = this.agents.get(agent)
    if (state === undefined) return
    state.closed = true
    this.agents.delete(agent)
    await (state.lock ?? Promise.resolve()).catch(() => {})
    await Promise.all([...state.docs.values()].map(doc => this.discardDoc(state, doc)))
    this.scheduleExpiry()
  }

  /** Close all documents and dispose the shared browser connection. */
  async dispose() {
    this.disposed = true
    this.clearExpiryTimer()
    const states = [...this.agents.values(), this.anonymous]
    for (const state of states) state.closed = true
    this.agents.clear()
    this.anonymous = { docs: new Map(), nextId: 1, closed: false, lock: Promise.resolve() }
    for (const state of states) await (state.lock ?? Promise.resolve()).catch(() => {})
    await Promise.all(states.flatMap(state => [...state.docs.values()].map(doc => this.discardDoc(state, doc))))
    await this.browser.dispose?.()
  }

  /** Stop the active document expiry timer. */
  clearExpiryTimer() {
    if (this.expiryTimer !== undefined) {
      clearTimeout(this.expiryTimer)
      this.expiryTimer = undefined
    }
  }

  /** Schedule a timer for the earliest document expiry across all agents. */
  scheduleExpiry() {
    this.clearExpiryTimer()
    if (this.disposed) return
    const ttl = this.config.documentTtlMs ?? 0
    if (!(ttl > 0)) return
    let earliest
    for (const state of [...this.agents.values(), this.anonymous]) {
      for (const doc of state.docs.values()) {
        if (doc.busy) continue
        const at = doc.lastAccess + ttl
        if (earliest === undefined || at < earliest) earliest = at
      }
    }
    if (earliest === undefined) return
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = undefined
      void this.sweepAll().finally(() => this.scheduleExpiry())
    }, Math.max(1, earliest - Date.now()))
    this.expiryTimer.unref?.()
  }

  /** Serialize mutations for one agent document store. */
  async withStateLock(state, operation, signal) {
    const previous = state.lock ?? Promise.resolve()
    let release
    const current = new Promise((resolve) => { release = resolve })
    state.lock = previous.then(() => current)
    try {
      await raceAbort(previous, signal)
      signal?.throwIfAborted?.()
      return await operation()
    } finally {
      release()
    }
  }

  /** Sweep every agent and the anonymous store (expired documents and caps). */
  async sweepAll() {
    for (const state of [...this.agents.values(), this.anonymous]) {
      if (state.closed) continue
      await this.sweep(state)
    }
  }

  /** Close and remove one document, including its live browser session. */
  async discardDoc(state, doc) {
    if (state.docs.get(doc.id) === doc) state.docs.delete(doc.id)
    const live = doc.live
    doc.live = null
    if (live !== null && live !== undefined) {
      try {
        await boundedWait(live.close(), 3000)
      } catch {
        // A closed page/context has nothing to clean up.
      }
    }
    this.scheduleExpiry()
  }

  /** Drop expired documents and keep the per-agent document count bounded. */
  async sweep(state, reserve = 0, signal) {
    const now = Date.now()
    const ttl = this.config.documentTtlMs ?? 0
    if (ttl > 0) {
      for (const doc of [...state.docs.values()]) {
        signal?.throwIfAborted?.()
        if (!doc.busy && now - doc.lastAccess >= ttl) await this.discardDoc(state, doc)
      }
    }
    const limit = Math.max(1, this.config.maxDocuments ?? 8)
    while (state.docs.size + reserve > limit) {
      signal?.throwIfAborted?.()
      let oldest
      for (const doc of state.docs.values()) {
        if (doc.busy) continue
        if (oldest === undefined || doc.lastAccess < oldest.lastAccess) oldest = doc
      }
      if (oldest === undefined) throw new Error('All open documents are busy; finish an action before opening another page')
      await this.discardDoc(state, oldest)
    }
  }

  /** Register a document after making room in the agent's store. */
  async storeDoc(agent, doc, signal) {
    const state = this.stateFor(agent)
    return await this.withStateLock(state, async () => {
      signal?.throwIfAborted?.()
      if (state.closed || this.disposed) throw new Error('web-run state was disposed before the document could be stored')
      await this.sweep(state, 1, signal)
      signal?.throwIfAborted?.()
      if (state.closed || this.disposed) throw new Error('web-run state was disposed before the document could be stored')
      doc.id = `d${this.idPrefix}-${state.nextId++}`
      doc.lastAccess = Date.now()
      state.docs.set(doc.id, doc)
      this.scheduleExpiry()
      return doc
    }, signal)
  }

  /** Look up a document for the calling agent. */
  async docFor(agent, docId) {
    if (typeof docId !== 'string' || docId.trim() === '') throw new Error('doc_id is required for this action')
    const state = this.stateFor(agent)
    return await this.withStateLock(state, async () => {
      await this.sweep(state)
      const doc = state.docs.get(docId)
      if (doc === undefined) {
        throw new Error(`unknown doc_id ${JSON.stringify(docId)}; call open first or check the doc_id returned by open`)
      }
      doc.lastAccess = Date.now()
      this.scheduleExpiry()
      return { state, doc }
    })
  }

  /** Require a live browser document for an interactive action. */
  requireLive(doc, action) {
    if (doc.tier !== 'browser') {
      throw new Error(`doc_id=${doc.id} is a static HTTP document; web_run ${action} requires a live browser page. Reopen the URL with mode: "browser" to interact with it.`)
    }
    if (doc.live === null || doc.live === undefined || doc.live.isClosed?.() === true) {
      doc.live = null
      throw new Error(`doc_id=${doc.id} has no live browser page; reopen the URL with mode: "browser" to interact with it.`)
    }
  }

  /** Run one operation serialized per document. */
  async withDocLock(doc, signal, operation) {
    const previous = this.docLocks.get(doc) ?? Promise.resolve()
    let release
    const current = new Promise((resolve) => { release = resolve })
    this.docLocks.set(doc, previous.then(() => current))
    doc.busy = (doc.busy ?? 0) + 1
    try {
      await raceAbort(previous, signal)
      signal?.throwIfAborted?.()
      return await operation()
    } finally {
      release()
      if (--doc.busy === 0) {
        doc.lastAccess = Date.now()
        this.scheduleExpiry()
      }
    }
  }

  /** Build the deadline signal for one tool call. */
  deadline(signal) {
    const timeoutMs = this.config.requestTimeoutMs
    const deadlineAt = Date.now() + timeoutMs
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(new FetchTimeoutReason(timeoutMs)), timeoutMs)
    timer.unref?.()
    const composed = signal === undefined ? deadline.signal : AbortSignal.any([signal, deadline.signal])
    return {
      deadlineAt,
      composed,
      clear: () => clearTimeout(timer),
    }
  }

  /** Run HTTP and return an outcome rather than throwing non-WebError failures. */
  async runHttpOutcome(url, signal, deadlineAt) {
    try {
      const value = await this.http.fetch(url, {
        initialValidated: true,
        proxyFor: target => this.proxyFor(target),
        validateTarget: (target, signal) => this.validateTarget(target, signal),
        signal,
        deadlineAt,
      })
      return { ok: true, value }
    } catch (error) {
      if (signal.aborted || isWebError(error)) throw toWebError(error, signal)
      this.ctx.logger?.debug?.(`web-run: HTTP tier failed: ${oneLine(error instanceof Error ? error.message : String(error))}`)
      return { ok: false, error }
    }
  }

  /** Build a document from an HTTP tier result. */
  async createHttpDoc(agent, http, signal) {
    let parsed
    const responseTruncated = http.truncated === true
    let htmlTruncated = false
    let bodyTruncated = false
    if (http.kind === 'html') {
      const htmlCut = prepareHtmlForConversion(http.html, this.config.maxHtmlChars)
      parsed = parseHtmlDocument(htmlCut.text, http.url)
      htmlTruncated = htmlCut.truncated
    } else {
      parsed = parseTextDocument(http.body, http.url)
      bodyTruncated = responseTruncated
    }
    const doc = {
      id: undefined,
      url: http.url,
      finalUrl: http.url,
      title: parsed.title,
      tier: 'http',
      status: http.statusCode,
      markdown: '',
      lines: [],
      headings: [],
      links: [],
      controls: [],
      truncated: false,
      live: null,
      lastAccess: Date.now(),
    }
    this.applyParsed(doc, parsed, responseTruncated || htmlTruncated, {
      response: responseTruncated && http.kind === 'html',
      html: htmlTruncated,
      body: bodyTruncated,
    })
    return await this.storeDoc(agent, doc, signal)
  }

  /** Apply parsed content and the configured document size cap to a document. */
  applyParsed(doc, parsed, baseTruncated, reasons = {}) {
    const cut = truncateChars(parsed.markdown, this.config.maxBodyChars)
    const analyzed = cut.truncated ? analyzeContent(cut.text) : parsed
    doc.title = parsed.title || doc.title
    doc.markdown = analyzed.markdown
    doc.lines = analyzed.lines
    doc.headings = analyzed.headings
    doc.links = parsed.links ?? []
    doc.truncated = baseTruncated || cut.truncated
    doc.truncatedByResponse = reasons.response === true
    doc.truncatedByHtml = reasons.html === true
    doc.truncatedByBody = cut.truncated || reasons.body === true
  }

  /** Whether live HTML still looks like an unrendered client-side shell. */
  looksUnrenderedHtml(html) {
    if (typeof html !== 'string' || html === '') return false
    if (visibleTextLength(html) >= Math.min(this.config.minTextChars, RENDERED_TEXT_FLOOR)) return false
    if (!hasShellEvidence(html)) return false
    return looksLikeShell(html, this.config.minTextChars)
  }

  /**
   * Wait briefly for a shell-like live page to finish asynchronous rendering.
   * When `options.hydration` is requested, also wait briefly for framework
   * pages to finish replacing DOM nodes during hydration before the first
   * snapshot. When `options.shellBaseline` is provided (an auto-mode HTTP
   * shell), wait until the live page's visible text differs from that
   * baseline or is no longer shell-like, using the same predicate as HTTP
   * escalation and without early stable-poll exits, so slow-rendering pages
   * are not misreported as unresolved shells. Pages without a signal return
   * immediately. The wait is bounded by renderSettleMs/browserTimeoutMs and
   * observes the call's abort signal.
   */
  async settleRenderedPage(page, signal, tracker, options = {}) {
    const configured = this.config.renderSettleMs ?? 0
    const skipped = { waited: false, changed: false, unrendered: false }
    if (!(configured > 0) || typeof page?.content !== 'function') return skipped
    signal?.throwIfAborted?.()
    let initial
    try {
      initial = await raceAbort(() => page.content(), signal, tracker)
    } catch (error) {
      if (signal?.aborted) throw error
      return skipped
    }
    const startedAt = Date.now()
    const deadline = startedAt + Math.min(configured, this.config.browserTimeoutMs)
    // An auto-mode shell with active network activity (for example an inline
    // fetch that populates the page) may need longer than renderSettleMs; let
    // pending fetch/xhr/script/document activity extend the wait up to
    // browserTimeoutMs, still bounded by the call's abort deadline.
    const activity = options.activity
    const activityActive = () => {
      if (activity === undefined || activity === null) return false
      if ((activity.pending?.size ?? 0) > 0) return true
      const last = activity.lastActivity
      return typeof last === 'number' && Date.now() - last < 300
    }
    const hardDeadline = startedAt + Math.max(0, this.config.browserTimeoutMs)
    const shellBaseline = typeof options.shellBaseline === 'string' ? options.shellBaseline : undefined
    const pending = (html) => shellBaseline !== undefined
      ? looksLikeShell(html, this.config.minTextChars) && visibleText(html) === shellBaseline
      : this.looksUnrenderedHtml(html)
    if (!pending(initial)) {
      if (options.hydration === true && hasHydrationEvidence(initial)) {
        return await this.settleHydrationStable(page, signal, tracker, deadline)
      }
      return skipped
    }
    let networkIdle = false
    if (typeof page.waitForLoadState === 'function') {
      const remaining = Math.max(1, deadline - Date.now())
      try {
        await raceAbort(() => page.waitForLoadState('networkidle', { timeout: remaining }), signal, tracker)
        networkIdle = true
      } catch (error) {
        if (signal?.aborted) throw error
      }
    }
    signal?.throwIfAborted?.()
    let last = initial
    let stable = 0
    let changed = false
    const maxAttempts = shellBaseline !== undefined
      ? Math.ceil(Math.max(0, hardDeadline - startedAt) / RENDER_SETTLE_POLL_MS) + 2
      : RENDER_SETTLE_MAX_POLLS
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const now = Date.now()
      if (shellBaseline !== undefined) {
        if (now >= hardDeadline) break
        if (now >= deadline && !activityActive()) break
      } else if (now >= deadline) {
        break
      }
      if (typeof page.waitForTimeout === 'function') {
        await raceAbort(() => page.waitForTimeout(RENDER_SETTLE_POLL_MS), signal, tracker)
      } else {
        await raceAbort(() => new Promise(resolve => setTimeout(resolve, RENDER_SETTLE_POLL_MS)), signal, tracker)
      }
      signal?.throwIfAborted?.()
      let current
      try {
        current = await raceAbort(() => page.content(), signal, tracker)
      } catch (error) {
        if (signal?.aborted) throw error
        break
      }
      if (current !== last) {
        last = current
        stable = 0
        changed = true
        if (!pending(current)) break
        continue
      }
      if (!pending(current)) break
      // Baseline-shell mode keeps waiting while renderSettleMs remains or
      // network activity is still active; the normal unrendered-shell mode
      // keeps the bounded stable-poll exits.
      if (shellBaseline !== undefined) continue
      stable += 1
      if (changed && stable >= 2) break
      if (!changed && networkIdle && stable >= 2) break
    }
    return {
      waited: true,
      changed,
      unrendered: !changed && pending(last),
      lastHtml: last,
    }
  }

  /**
   * Wait a bounded number of polls for a hydration-capable page's DOM node
   * identities to stay stable for two consecutive polls before the first
   * snapshot, so early refs do not point at nodes replaced by hydration.
   */
  async settleHydrationStable(page, signal, tracker, deadline) {
    const skipped = { waited: false, changed: false, unrendered: false }
    if (typeof page?.evaluate !== 'function') return skipped
    const readSignature = async () => {
      try {
        return await raceAbort(() => page.evaluate(readDomStabilitySignatureInPage), signal, tracker)
      } catch (error) {
        if (signal?.aborted) throw error
        return undefined
      }
    }
    let last = await readSignature()
    if (last === null || last === undefined || typeof last !== 'object' || typeof last.signature !== 'string') return skipped
    let stable = 0
    let changed = false
    let waited = false
    for (let attempt = 0; attempt < RENDER_SETTLE_MAX_POLLS && Date.now() < deadline; attempt++) {
      if (typeof page.waitForTimeout === 'function') {
        await raceAbort(() => page.waitForTimeout(RENDER_SETTLE_POLL_MS), signal, tracker)
      } else {
        await raceAbort(() => new Promise(resolve => setTimeout(resolve, RENDER_SETTLE_POLL_MS)), signal, tracker)
      }
      waited = true
      signal?.throwIfAborted?.()
      const current = await readSignature()
      if (current === null || current === undefined || typeof current !== 'object' || typeof current.signature !== 'string') break
      if (current.signature !== last.signature || (current.href ?? '') !== (last.href ?? '')) {
        last = current
        changed = true
        stable = 0
        continue
      }
      last = current
      stable += 1
      if (stable >= 2) break
    }
    return { waited, changed, unrendered: false }
  }

  /**
   * Wait briefly for request/navigation activity triggered by an action to go
   * quiet before snapshotting. Actions with no new activity return immediately.
   */
  async settleActionActivity(session, beforeSeq, signal, tracker) {
    const configured = this.config.renderSettleMs ?? 0
    const activity = session?.activity
    if (!(configured > 0) || activity === undefined) return
    if ((activity.seq ?? 0) === beforeSeq) return
    const quietMs = 150
    const pollMs = 50
    const deadline = Date.now() + Math.min(configured, this.config.browserTimeoutMs)
    const page = session.page
    while (Date.now() < deadline) {
      signal?.throwIfAborted?.()
      const pending = activity.pending?.size ?? 0
      if (pending === 0 && Date.now() - (activity.lastActivity ?? 0) >= quietMs) return
      if (typeof page?.waitForTimeout === 'function') {
        await raceAbort(() => page.waitForTimeout(pollMs), signal, tracker)
      } else {
        await raceAbort(() => new Promise(resolve => setTimeout(resolve, pollMs)), signal, tracker)
      }
    }
  }

  /**
   * Snapshot the current live page into parsed HTML and controls, retrying when
   * a client-side redirect or reload replaces the document mid-snapshot. If the
   * URL and DOM still disagree after the retry budget, fail rather than return
   * a page whose title/body belong to different documents.
   */
  async snapshotLivePage(session, signal, tracker, window) {
    const page = session.page
    const inconsistent = (message) => Object.assign(new Error(message), { webRunSnapshotInconsistent: true })
    for (let attempt = 0; attempt < 4; attempt++) {
      signal?.throwIfAborted?.()
      try {
        const urlBefore = typeof page.url === 'function' ? page.url() : ''
        const navSeqBefore = typeof session.nav?.seq === 'number' ? session.nav.seq : undefined
        let markerBefore
        if (typeof page.evaluate === 'function') {
          try {
            const marker = await raceAbort(() => page.evaluate(readDocumentMarkerInPage), signal, tracker)
            if (marker !== null && typeof marker === 'object'
              && typeof marker.token === 'string' && marker.token !== ''
              && typeof marker.href === 'string') {
              markerBefore = marker
            }
          } catch (error) {
            if (signal?.aborted) throw error
            if (!isNavigationRaceError(error)) throw error
            if (attempt < 3) {
              await this.settlePage(page, signal, tracker)
              continue
            }
            throw inconsistent(`web_run browser page kept navigating while taking a snapshot: ${shortError(error)}`)
          }
        }
        signal?.throwIfAborted?.()
        const rawHtml = await raceAbort(() => page.content(), signal, tracker)
        signal?.throwIfAborted?.()
        const htmlCut = prepareHtmlForConversion(rawHtml, this.config.maxHtmlChars)
        const parsed = parseHtmlDocument(htmlCut.text, markerBefore?.href || urlBefore)
        // Retain the current control window across actions, but restart it on navigation.
        const reset = window?.previous && (window.previous.url !== urlBefore
          || (markerBefore?.token && window.previous.docToken && markerBefore.token !== window.previous.docToken))
        const controlOffset = reset ? 0 : (window?.offset ?? 0)
        const state = await raceAbort(() => snapshotControls(page, this.config.maxControls, controlOffset), signal, tracker)
        signal?.throwIfAborted?.()
        const urlAfter = typeof page.url === 'function' ? page.url() : urlBefore
        const navSeqAfter = typeof session.nav?.seq === 'number' ? session.nav.seq : undefined
        const markerHref = markerBefore?.href ?? ''
        // Compare in-page hrefs with each other and driver URLs with each other:
        // Chromium's page.url() can keep a #:~:text= fragment directive that
        // Location.href strips, so cross-comparing them would reject a stable page.
        const markerHrefConsistent = markerHref === '' || state.href === '' || markerHref === state.href
        const sameDocument = markerBefore === undefined
          || state.docToken === ''
          || markerBefore.token === state.docToken
        const consistent = urlAfter === urlBefore
          && markerHrefConsistent
          && sameDocument
          && (navSeqBefore === undefined || navSeqAfter === undefined || navSeqBefore === navSeqAfter)
          && state.readyState !== 'loading'
        if (!consistent) {
          if (attempt < 3) {
            await this.settlePage(page, signal, tracker)
            continue
          }
          throw inconsistent('web_run browser page kept navigating while taking a snapshot')
        }
        const docToken = state.docToken !== '' ? state.docToken : (markerBefore?.token ?? '')
        return { url: urlAfter || urlBefore, rawHtml, htmlCut, parsed, state, docToken, controlOffset, navSeq: navSeqAfter }
      } catch (error) {
        if (signal?.aborted) throw error
        if (error?.webRunSnapshotInconsistent === true) throw error
        if (!isNavigationRaceError(error)) throw error
        if (attempt === 3) {
          throw inconsistent(`web_run browser page kept navigating while taking a snapshot: ${shortError(error)}`)
        }
        await this.settlePage(page, signal, tracker)
      }
    }
    throw inconsistent('web_run browser page kept navigating while taking a snapshot')
  }

  /**
   * Take a fresh live-page snapshot and validate it before anything is
   * published to the document store.
   */
  async snapshotLiveDocument(session, signal, tracker, window) {
    signal?.throwIfAborted?.()
    const snapshot = await this.snapshotLivePage(session, signal, tracker, window)
    signal?.throwIfAborted?.()
    if (session.blocked?.reason !== undefined) {
      throw new WebError(`web_run blocked: ${session.blocked.reason}`, session.blocked.code ?? 'WEB_BLOCKED_URL')
    }
    const nav = await this.checkLiveNavigation(session, snapshot.rawHtml)
    signal?.throwIfAborted?.()
    const urlNow = typeof session.page?.url === 'function' ? session.page.url() : snapshot.url
    const navSeqNow = typeof session.nav?.seq === 'number' ? session.nav.seq : undefined
    if (urlNow !== snapshot.url
      || (typeof snapshot.navSeq === 'number' && navSeqNow !== undefined && navSeqNow !== snapshot.navSeq)) {
      const error = new Error('web_run browser page kept navigating while taking a snapshot')
      error.webRunSnapshotInconsistent = true
      throw error
    }
    return { snapshot, nav }
  }

  /** Publish a validated live-page snapshot to the document model. */
  publishLiveSnapshot(doc, snapshot, nav, options = {}) {
    doc.url = snapshot.url || doc.url
    doc.finalUrl = doc.url
    if (snapshot.docToken !== undefined && snapshot.docToken !== '') doc.docToken = snapshot.docToken
    this.applyParsed(doc, snapshot.parsed, snapshot.htmlCut.truncated, { html: snapshot.htmlCut.truncated })
    doc.renderPending = !snapshot.state.controls.length && !snapshot.controlOffset && options.renderPending === true
    if (snapshot.state.title !== '') doc.title = snapshot.state.title
    doc.controls = snapshot.state.controls
    doc.controlOffset = snapshot.controlOffset
    doc.controlsTruncated = snapshot.state.truncated === true
    doc.focus = snapshot.state.focus ?? null
    if (typeof nav?.status === 'number') doc.status = nav.status
    doc.lastAccess = Date.now()
    this.scheduleExpiry()
  }

  /** Reject challenge/bridge-error responses observed after a live action. */
  async checkLiveNavigation(session, html) {
    if (typeof session.lastNavigation !== 'function') return { seq: 0, status: undefined, headers: null, url: undefined }
    const nav = await session.lastNavigation()
    const headers = headerGetter(nav.headers)
    const challenge = typeof nav.status === 'number' ? challengeEvidence(nav.status, headers, html ?? '') : undefined
    if (challenge !== undefined) {
      this.ctx.logger?.debug?.(`web-run: live action challenge evidence kind=${challenge.kind} marker=${JSON.stringify(challenge.marker)}`)
      throw new WebError(
        challengeErrorMessage('web_run was blocked by an anti-bot challenge', nav.status, challenge),
        'WEB_BLOCKED_URL',
      )
    }
    if (session.proxySettings?.bridge === true && headers.get(BRIDGE_ERROR_HEADER) === '1') {
      const detail = visibleText(html ?? '').replace(/\s+/g, ' ').trim().slice(0, 240)
      throw new WebError(`web_run browser proxy bridge failed: ${detail || 'destination unreachable'}`, 'WEB_PROVIDER_ERROR')
    }
    return nav
  }

  /** Open a live browser page, convert failures to WebError, and build its document. */
  async openBrowserDoc(agent, url, options) {
    const { signal, priorHttp, reason, transportError } = options
    const tracker = new Set()
    let opened
    try {
      // Only a new live page needs to reclaim global browser capacity.
      if (this.config.documentTtlMs > 0) await this.sweepAll()
      opened = await raceAbort(() => this.browser.openLive(url.href, { signal }), signal, tracker)
    } catch (error) {
      await settleTracked(tracker)
      if (signal?.aborted) throw toWebError(error, signal)
      throw new WebError(`web_run browser failed: ${shortError(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
    if (!opened.ok) {
      const code = opened.code ?? 'WEB_PROVIDER_ERROR'
      if (/maximum of \d+ live browser pages is open/.test(String(opened.reason ?? ''))) {
        throw new WebError(`web_run browser failed: ${opened.reason}`, code)
      }
      if (priorHttp !== undefined && (reason === 'challenge' || (opened.reason ?? '').toLowerCase().includes('challenge'))) {
        throw new WebError(
          `web_run could not load the page: blocked by an anti-bot challenge (HTTP ${priorHttp.statusCode}); ${opened.reason}`,
          code,
        )
      }
      if (priorHttp !== undefined && reason === 'shell') {
        throw new WebError(
          `web_run returned an unresolved JavaScript shell (HTTP ${priorHttp.statusCode}); ${opened.reason}`,
          'WEB_PROVIDER_ERROR',
        )
      }
      if (transportError !== undefined) {
        throw new WebError(
          `web_run failed: HTTP tier: ${describeFailure(transportError, url)}; browser tier: ${opened.reason}`,
          'WEB_PROVIDER_ERROR',
          { cause: transportError },
        )
      }
      throw new WebError(`web_run browser failed: ${opened.reason}`, code)
    }
    const session = opened.session
    try {
      signal?.throwIfAborted?.()
      const headers = headerGetter(opened.headers)
      const challenge = challengeEvidence(opened.status, headers, opened.html)
      if (challenge !== undefined) {
        this.ctx.logger?.debug?.(`web-run: browser open challenge evidence kind=${challenge.kind} marker=${JSON.stringify(challenge.marker)}`)
        throw new WebError(
          challengeErrorMessage('web_run was blocked by an anti-bot challenge', opened.status, challenge),
          opened.code ?? 'WEB_BLOCKED_URL',
        )
      }
      const shellBaseline = reason === 'shell' && priorHttp !== undefined
        ? visibleText(priorHttp.html ?? '')
        : undefined
      const renderSettle = await this.settleRenderedPage(session.page, signal, tracker, {
        hydration: true,
        shellBaseline,
        activity: session.activity,
      })
      signal?.throwIfAborted?.()
      const prepared = await this.snapshotLiveDocument(session, signal, tracker)
      const { snapshot, nav } = prepared
      signal?.throwIfAborted?.()
      // A framework marker warrants another look, not rejection of useful
      // server-rendered text or a form with no visible text.
      const placeholder = !snapshot.state.controls.length && hasOnlyPlaceholder(snapshot.rawHtml)
      if (placeholder) {
        if (opened.timedOut) throw new WebError('web_run navigation timed out with only a loading/empty document', 'WEB_FETCH_TIMEOUT')
        if (shellBaseline !== undefined && visibleText(snapshot.rawHtml) === shellBaseline) {
          throw new WebError(
            `web_run returned an unresolved JavaScript shell (HTTP ${priorHttp.statusCode}); browser render did not add visible content`,
            'WEB_PROVIDER_ERROR',
          )
        }
      }
      const finalUrl = snapshot.url || opened.url
      const status = typeof nav.status === 'number'
        ? nav.status
        : (typeof opened.status === 'number' ? opened.status : null)
      const doc = {
        id: undefined,
        url: finalUrl,
        finalUrl,
        title: snapshot.parsed.title,
        tier: 'browser',
        status,
        markdown: '',
        lines: [],
        headings: [],
        links: [],
        controls: snapshot.state.controls,
        controlsTruncated: snapshot.state.truncated === true,
        focus: snapshot.state.focus ?? null,
        truncated: opened.truncated === true || snapshot.htmlCut.truncated,
        live: session,
        lastAccess: Date.now(),
      }
      this.applyParsed(doc, snapshot.parsed, doc.truncated, {
        html: snapshot.htmlCut.truncated,
        response: opened.truncated === true,
      })
      if (snapshot.state.title) doc.title = snapshot.state.title
      doc.renderPending = placeholder && renderSettle.unrendered === true
        && renderSettle.lastHtml === snapshot.rawHtml
        && this.looksUnrenderedHtml(snapshot.rawHtml)
      doc.docToken = snapshot.docToken ?? ''
      doc.lastSnapshot = snapshotOf(doc)
      signal?.throwIfAborted?.()
      if (this.disposed) throw new Error('web-run plugin is disposed')
      return await this.storeDoc(agent, doc, signal)
    } catch (error) {
      await settleTracked(tracker)
      await boundedWait(session.close(), 3000)
      if (signal?.aborted) throw toWebError(error, signal)
      if (this.disposed) throw new Error('web-run plugin is disposed')
      if (isWebError(error)) throw error
      throw new WebError(`web_run failed to read the browser page: ${shortError(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
  }

  /** Handle `open`: HTTP document, live browser document, or auto escalation. */
  async open(agent, args, signal, budgets) {
    if (typeof args.url !== 'string' || args.url.trim() === '') throw new Error('open requires a non-empty url')
    const mode = parseMode(args.mode)
    const anchorLine = optionalPositiveArg(args.lineno) ?? 1
    if (!Number.isInteger(anchorLine) || anchorLine < 1) throw new Error('lineno must be a positive line number')
    const search = typeof args.pattern === 'string' && args.pattern.trim() ? searchQuery(args, budgets) : undefined
    const formatOpened = (doc, note) => formatOpenOutput(doc, budgets, note, anchorLine, search)
    const { deadlineAt, composed, clear } = this.deadline(signal)
    try {
      if (composed.aborted) throw toWebError(composed.reason, composed)
      let url
      try {
        url = await raceAbort(() => mode === 'browser'
          ? this.validateBrowserTarget(args.url, composed)
          : this.validateTarget(args.url, composed), composed)
      } catch (error) {
        throw toWebError(error, composed)
      }
      if (composed.aborted) throw toWebError(composed.reason, composed)
      if (mode === 'browser') {
        const doc = await this.openBrowserDoc(agent, url, { signal: composed })
        return formatOpened(doc)
      }
      const outcome = await this.runHttpOutcome(url, composed, deadlineAt)
      if (composed.aborted) throw toWebError(composed.reason, composed)
      if (outcome.ok) {
        const http = outcome.value
        const reason = escalationReason(http, this.config.minTextChars)
        if (mode === 'http' || reason === undefined) {
          const doc = await this.createHttpDoc(agent, http, composed)
          return formatOpened(doc, reason === undefined ? undefined
            : `HTTP content looks like a ${reason === 'challenge' ? 'bot challenge' : 'JavaScript shell'}; reopen with mode: "browser" for the live page.`)
        }
        const doc = await this.openBrowserDoc(agent, url, { signal: composed, priorHttp: http, reason })
        const note = reason === 'shell'
          ? 'Detected a likely JavaScript shell over HTTP; opened a live browser page directly.'
          : 'Detected a likely bot challenge over HTTP; opened a live browser page directly.'
        return formatOpened(doc, note)
      }
      if (mode === 'http' || !shouldEscalateTransport(outcome.error)) throw toWebError(outcome.error, composed, url)
      const doc = await this.openBrowserDoc(agent, url, { signal: composed, transportError: outcome.error })
      return formatOpened(doc, `HTTP tier failed (${describeFailure(outcome.error, url)}); opened a live browser page.`)
    } finally {
      clear()
    }
  }

  /**
   * Wait for load/network changes after a browser action. After a history
   * action the restored document can already be complete while Playwright's
   * lifecycle waiter never resolves (bfcache), so skip that wait when
   * `document.readyState` is already complete.
   */
  async settlePage(page, signal, tracker, historyNavigation = false) {
    signal?.throwIfAborted?.()
    let skipLoadState = false
    if (historyNavigation && typeof page.evaluate === 'function') {
      try {
        const readyState = await raceAbort(() => page.evaluate(() => document.readyState), signal, tracker)
        skipLoadState = readyState === 'complete'
      } catch {
        if (signal?.aborted) signal.throwIfAborted?.()
      }
    }
    if (!skipLoadState && typeof page.waitForLoadState === 'function') {
      await raceAbort(() => page.waitForLoadState('domcontentloaded', { timeout: this.config.browserTimeoutMs }), signal, tracker).catch(() => {
        if (signal?.aborted) signal.throwIfAborted?.()
      })
    }
    if (this.config.actionSettleMs > 0) {
      if (typeof page.waitForTimeout === 'function') {
        await raceAbort(() => page.waitForTimeout(this.config.actionSettleMs), signal, tracker)
      } else {
        await raceAbort(() => new Promise(resolve => setTimeout(resolve, Math.min(this.config.actionSettleMs, 50))), signal)
      }
    }
    signal?.throwIfAborted?.()
  }

  /**
   * Inspect a resolved target before acting so a disabled or non-editable
   * target fails immediately instead of waiting for the Playwright action
   * timeout. Locators without evaluate (fake drivers) skip the check.
   */
  async assertLocatorActionable(locator, action, timeout, signal, tracker) {
    if (typeof locator?.evaluate !== 'function') return
    const info = await raceAbort(() => locator.evaluate(inspectTargetInPage, undefined, { timeout }), signal, tracker)
    if (info === null || typeof info !== 'object') return
    if (info.disabled === true) {
      throw new Error(`${action} target is disabled; choose an enabled control`)
    }
    if (action === 'type' && info.editable !== true) {
      const detail = info.reason ? ` (${info.reason})` : ''
      throw new Error(`type target is not editable${detail}; choose an editable control`)
    }
    if (action === 'select' && info.tag !== 'select') {
      throw new Error('select requires a <select> control as its target')
    }
  }

  /** Resolve a click/type/select/press target from ref, selector or visible text. */
  async resolveLocator(page, args, action, signal, tracker) {
    const ref = optionalPositiveArg(args.ref)
    const hasRef = ref !== undefined
    const hasSelector = typeof args.selector === 'string' && args.selector.trim() !== ''
    const hasLabel = typeof args.label === 'string' && args.label.trim() !== ''
    const count = [hasRef, hasSelector, hasLabel].filter(Boolean).length
    if (count === 0) throw new Error(`${action} requires ref, selector, or label`)
    if (count > 1) throw new Error(`${action} accepts only one of ref, selector, or label`)
    if (hasRef) {
      if (!Number.isInteger(ref) || ref < 1) throw new Error('ref must be a positive integer from the latest outline')
      const locator = page.locator(`[data-dsh-web-run-ref="${ref}"]`)
      // Check identity instead of counting matches: a clone made since the
      // last snapshot can copy a ref, but cannot inherit the original node id.
      if (typeof locator.evaluateAll === 'function') {
        const found = await raceAbort(() => locator.evaluateAll((nodes, ref) => {
          const refs = globalThis.__dshWebRunControlRefs?.refs
          let found = false
          for (const node of nodes) {
            if (refs?.get(node) === ref) found = true
            else node.removeAttribute('data-dsh-web-run-ref')
          }
          return found
        }, ref), signal, tracker)
        if (!found) throw new Error(`element ref ${ref} is no longer available; call outline to refresh refs`)
        return locator
      }
      const first = locator.first()
      if (typeof first.count === 'function' && await raceAbort(() => first.count(), signal, tracker) === 0) {
        throw new Error(`element ref ${ref} is no longer available; call outline to refresh refs`)
      }
      return first
    }
    if (hasSelector) return page.locator(args.selector.trim()).first()
    const label = args.label.trim()
    if (typeof page.evaluate === 'function') {
      const result = await raceAbort(
        () => page.evaluate(findLabelTargetInPage, { label, action }),
        signal,
        tracker,
      )
      if (result?.found !== true) {
        const reason = result?.reason === 'disabled'
          ? `the control matching label ${JSON.stringify(label)} is disabled`
          : `no visible ${action === 'type' ? 'fillable ' : action === 'select' ? 'select ' : ''}control matches label ${JSON.stringify(label)}`
        throw new Error(`${reason}; call outline to pick a ref or use selector`)
      }
      const locator = page.locator(`[${LABEL_TARGET_ATTRIBUTE}="1"]`).first()
      if (typeof locator.count === 'function' && await raceAbort(() => locator.count(), signal, tracker) === 0) {
        throw new Error(`label target ${JSON.stringify(label)} disappeared; call outline to refresh controls`)
      }
      return locator
    }
    if (typeof page.getByText === 'function') return page.getByText(label, { exact: false }).first()
    return page.locator(`text=${label}`).first()
  }

  /** Mark an aborted live session unusable, close it, and wait for the operation to settle. */
  async abortLiveSession(doc, session, operation, tracker) {
    if (session !== null && session !== undefined) {
      session.broken = true
      if (doc.live === session) doc.live = null
      try { await boundedWait(session.close(), 3000) } catch {}
    }
    if (tracker !== undefined && tracker.size > 0) await settleTracked(tracker)
    if (operation !== undefined) await boundedWait(operation, 2000)
  }

  /** Run one interactive browser action, then refresh the document snapshot. */
  async liveAction(agent, args, action, signal, budgets) {
    const { doc } = await this.docFor(agent, args.doc_id)
    this.requireLive(doc, action)
    const session = doc.live
    const { composed, clear } = this.deadline(signal)
    const tracker = new Set()
    let operation
    let slotHeld = false
    let started = false
    let scrollMetrics
    let scrollDirection
    try {
      if (composed.aborted) throw toWebError(composed.reason, composed)
      if (typeof this.browser.acquireRenderSlot === 'function') {
        await raceAbort(() => this.browser.acquireRenderSlot(composed), composed)
        slotHeld = true
      }
      operation = this.withDocLock(doc, composed, async () => {
        started = true
        composed.throwIfAborted?.()
        if (this.disposed) throw new Error('web-run plugin is disposed')
        this.requireLive(doc, action)
        if (doc.live !== session) throw new Error(`doc_id=${doc.id} live page changed; reopen it`)
        session.blocked.reason = undefined
        session.blocked.code = undefined
        const previous = doc.lastSnapshot
        const page = session.page
        const timeout = this.config.browserTimeoutMs
        const activityBefore = session.activity?.seq
        if (action === 'click') {
          const locator = await this.resolveLocator(page, args, action, composed, tracker)
          composed.throwIfAborted?.()
          await this.assertLocatorActionable(locator, action, timeout, composed, tracker)
          composed.throwIfAborted?.()
          await raceAbort(() => locator.click({ timeout }), composed, tracker)
          await this.settlePage(page, composed, tracker)
        } else if (action === 'type') {
          if (typeof args.text !== 'string') throw new Error('type requires a text string')
          const hasTarget = optionalPositiveArg(args.ref) !== undefined || (typeof args.selector === 'string' && args.selector.trim() !== '') || (typeof args.label === 'string' && args.label.trim() !== '')
          const locator = hasTarget ? await this.resolveLocator(page, args, action, composed, tracker) : undefined
          composed.throwIfAborted?.()
          if (locator !== undefined) {
            await this.assertLocatorActionable(locator, action, timeout, composed, tracker)
            composed.throwIfAborted?.()
            await raceAbort(() => locator.fill(args.text, { timeout }), composed, tracker)
          } else {
            if (typeof page.evaluate === 'function') {
              const focusInfo = await raceAbort(() => page.evaluate(inspectTargetInPage), composed, tracker)
              if (focusInfo?.editable !== true) {
                const detail = focusInfo?.reason ? ` (${focusInfo.reason})` : ''
                throw new Error(
                  `type has no target and the focused element is not editable${detail}; focus an editable control or pass ref, selector, or label`,
                )
              }
            }
            composed.throwIfAborted?.()
            await raceAbort(() => page.keyboard.type(args.text), composed, tracker)
          }
          if (args.submit === true) {
            composed.throwIfAborted?.()
            if (locator !== undefined) await raceAbort(() => locator.press('Enter', { timeout }), composed, tracker)
            else await raceAbort(() => page.keyboard.press('Enter'), composed, tracker)
          }
          await this.settlePage(page, composed, tracker)
        } else if (action === 'select') {
          if (typeof args.text !== 'string' || args.text.trim() === '') {
            throw new Error('select requires a non-empty option label or value in text')
          }
          const locator = await this.resolveLocator(page, args, action, composed, tracker)
          composed.throwIfAborted?.()
          await this.assertLocatorActionable(locator, action, timeout, composed, tracker)
          composed.throwIfAborted?.()
          let selection
          if (typeof locator.evaluate === 'function') {
            selection = await raceAbort(
              () => locator.evaluate(selectOptionInPage, args.text),
              composed,
              tracker,
            )
          }
          if (selection !== undefined) {
            if (selection?.ok !== true) {
              if (selection?.reason === 'not-select') {
                throw new Error('select requires a <select> control as its target')
              }
              if (selection?.reason === 'disabled') {
                throw new Error('the selected control is disabled')
              }
              if (selection?.reason === 'option-disabled') {
                throw new Error(
                  `option ${JSON.stringify(selection.label ?? selection.value ?? '')} (value ${JSON.stringify(selection.value ?? '')}) is disabled; choose an enabled option`,
                )
              }
              const available = Array.isArray(selection?.options)
                ? selection.options.slice(0, 8).map(option => `${option.label === option.value
                  ? JSON.stringify(option.label)
                  : `${JSON.stringify(option.label)} (value ${JSON.stringify(option.value)})`}${option.disabled === true ? ' [disabled]' : ''}`).join(', ')
                : ''
              throw new Error(
                `no option matches label or value ${JSON.stringify(args.text)}${available === '' ? '' : `; available options: ${available}`}`,
              )
            }
            await raceAbort(() => locator.selectOption({ index: selection.index }, { timeout }), composed, tracker)
          } else {
            await raceAbort(() => locator.selectOption(args.text, { timeout }), composed, tracker)
          }
          await this.settlePage(page, composed, tracker)
        } else if (action === 'press') {
          if (typeof args.key !== 'string' || args.key.trim() === '') throw new Error('press requires a non-empty key')
          const hasTarget = optionalPositiveArg(args.ref) !== undefined || (typeof args.selector === 'string' && args.selector.trim() !== '') || (typeof args.label === 'string' && args.label.trim() !== '')
          if (hasTarget) {
            const locator = await this.resolveLocator(page, args, action, composed, tracker)
            composed.throwIfAborted?.()
            await this.assertLocatorActionable(locator, action, timeout, composed, tracker)
            composed.throwIfAborted?.()
            await raceAbort(() => locator.press(args.key.trim(), { timeout }), composed, tracker)
          } else {
            composed.throwIfAborted?.()
            await raceAbort(() => page.keyboard.press(args.key.trim()), composed, tracker)
          }
          await this.settlePage(page, composed, tracker)
        } else if (action === 'scroll') {
          const direction = args.direction ?? 'down'
          if (!['up', 'down', 'left', 'right', 'top', 'bottom'].includes(direction)) {
            throw new Error('direction must be one of up, down, left, right, top, bottom')
          }
          const requestedAmount = optionalPositiveArg(args.amount)
          const amount = requestedAmount === undefined ? 600 : requestedAmount
          if (!Number.isInteger(amount) || amount < 1) throw new Error('amount must be a positive integer')
          composed.throwIfAborted?.()
          scrollDirection = direction
          scrollMetrics = await raceAbort(() => page.evaluate(scrollPageInPage, { direction, amount }), composed, tracker)
          await this.settlePage(page, composed, tracker)
        } else if (action === 'back' || action === 'forward') {
          const navigate = action === 'back' ? page.goBack : page.goForward
          if (typeof navigate !== 'function') throw new Error(`page does not support ${action}`)
          const beforeUrl = typeof page.url === 'function' ? page.url() : ''
          composed.throwIfAborted?.()
          let result
          let timedOut = false
          const navigation = navigate.call(page, { waitUntil: 'commit', timeout })
          // A URL-change win leaves the Playwright promise pending in some
          // bfcache restores; consume its eventual settlement/timeout here.
          navigation.then(() => {}, () => {})
          const watcher = typeof page.url === 'function' ? createUrlChangeWatcher(page, beforeUrl) : undefined
          try {
            // History traversal can restore a page from bfcache or a same-document
            // entry where the load event never fires; resolve on commit or URL
            // change, then settle and refresh from the restored document.
            const outcome = await raceAbort(
              () => watcher === undefined ? navigation : Promise.race([navigation, watcher.promise]),
              composed,
              tracker,
            )
            if (outcome !== HISTORY_URL_CHANGED) result = outcome
          } catch (error) {
            if (composed.aborted) throw error
            const afterTimeoutUrl = typeof page.url === 'function' ? page.url() : beforeUrl
            if (!isNavigationTimeout(error) || afterTimeoutUrl === beforeUrl) throw error
            timedOut = true
          } finally {
            watcher?.stop()
          }
          await this.settlePage(page, composed, tracker, true)
          const afterUrl = typeof page.url === 'function' ? page.url() : ''
          if (!timedOut && (result === null || result === undefined) && afterUrl === beforeUrl) {
            throw new Error(action === 'back' ? 'no previous page in history' : 'no next page in history')
          }
        } else if (action === 'reload') {
          if (typeof page.reload !== 'function') throw new Error('page does not support reload')
          composed.throwIfAborted?.()
          await raceAbort(() => page.reload({ waitUntil: this.config.waitUntil, timeout }), composed, tracker)
          await this.settlePage(page, composed, tracker)
        } else {
          throw new Error(`unsupported browser action ${JSON.stringify(action)}`)
        }
        composed.throwIfAborted?.()
        if (session.blocked.reason !== undefined) {
          const blockedError = new WebError(`web_run ${action} blocked: ${session.blocked.reason}`, session.blocked.code ?? 'WEB_BLOCKED_URL')
          if (!composed.aborted) await this.abortLiveSession(doc, session, undefined, tracker)
          throw blockedError
        }
        await this.settleActionActivity(session, activityBefore, composed, tracker)
        composed.throwIfAborted?.()
        const renderSettle = await this.settleRenderedPage(page, composed, tracker, {
          hydration: action === 'reload',
          activity: session.activity,
        })
        composed.throwIfAborted?.()
        if (action === 'scroll' && typeof page.evaluate === 'function') {
          const latestScroll = await raceAbort(() => page.evaluate(readScrollPositionInPage), composed, tracker)
          if (latestScroll !== null && typeof latestScroll === 'object') scrollMetrics = latestScroll
          composed.throwIfAborted?.()
        }
        let prepared
        try {
          prepared = await this.snapshotLiveDocument(session, composed, tracker, { offset: doc.controlOffset, previous })
        } catch (error) {
          if (!composed.aborted) await this.abortLiveSession(doc, session, undefined, tracker)
          throw error
        }
        composed.throwIfAborted?.()
        this.publishLiveSnapshot(doc, prepared.snapshot, prepared.nav, {
          renderPending: renderSettle.unrendered === true
            && renderSettle.lastHtml === prepared.snapshot.rawHtml
            && this.looksUnrenderedHtml(prepared.snapshot.rawHtml),
        })
        composed.throwIfAborted?.()
        const scrollLine = action === 'scroll' ? formatScrollPosition(scrollMetrics, scrollDirection) : undefined
        const output = formatActionOutput(doc, action, budgets, previous, scrollLine === undefined ? [] : [scrollLine])
        doc.lastSnapshot = snapshotOf(doc)
        return output
      })
      return await raceAbort(operation, composed)
    } catch (error) {
      if (composed.aborted) {
        // Cancellation while waiting for a render slot or the document lock
        // must only cancel this call; the existing page was never touched.
        if (started) await this.abortLiveSession(doc, session, operation, tracker)
        throw toWebError(error, composed)
      }
      if (isWebError(error)) throw error
      throw new WebError(`web_run ${action} failed: ${shortError(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    } finally {
      if (slotHeld) this.browser.releaseRenderSlot?.()
      clear()
    }
  }

  /** Execute one model-facing web_run action. */
  async execute(agent, args, signal) {
    if (this.disposed) throw new Error('web-run plugin is disposed')
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('web_run arguments must be an object')
    const action = args.action
    if (!ACTIONS.includes(action)) throw new Error(`action must be one of ${ACTIONS.join(', ')}`)
    const budgets = budgetsFor(this.config, parseResponseLength(args.response_length))
    switch (action) {
      case 'open':
        return await this.open(agent, args, signal, budgets)
      case 'outline': {
        const start = optionalPositiveArg(args.start) ?? 1
        if (!Number.isInteger(start) || start < 1) throw new Error('start must be a positive item number')
        const offset = start - 1
        const { doc } = await this.docFor(agent, args.doc_id)
        if (doc.tier === 'browser' && doc.live !== null && doc.live !== undefined) {
          const session = doc.live
          const { composed, clear } = this.deadline(signal)
          const tracker = new Set()
          let operation
          let slotHeld = false
          let started = false
          try {
            if (composed.aborted) throw toWebError(composed.reason, composed)
            if (typeof this.browser.acquireRenderSlot === 'function') {
              await raceAbort(() => this.browser.acquireRenderSlot(composed), composed)
              slotHeld = true
            }
            operation = this.withDocLock(doc, composed, async () => {
              started = true
              composed.throwIfAborted?.()
              if (doc.live !== session) throw new Error(`doc_id=${doc.id} live page changed; reopen it`)
              let prepared
              try {
                prepared = await this.snapshotLiveDocument(session, composed, tracker, { offset })
              } catch (error) {
                if (!composed.aborted && isWebError(error)) await this.abortLiveSession(doc, session, undefined, tracker)
                throw error
              }
              composed.throwIfAborted?.()
              this.publishLiveSnapshot(doc, prepared.snapshot, prepared.nav, {
                renderPending: this.looksUnrenderedHtml(prepared.snapshot.rawHtml),
              })
              doc.lastSnapshot = snapshotOf(doc)
              return formatOutlineOutput(doc, budgets, offset)
            })
            return await raceAbort(operation, composed)
          } catch (error) {
            if (composed.aborted) {
              if (started) await this.abortLiveSession(doc, session, operation, tracker)
              throw toWebError(error, composed)
            }
            if (isWebError(error)) throw error
            if (error?.webRunSnapshotInconsistent === true) {
              await this.abortLiveSession(doc, session, undefined, tracker)
              throw new WebError(`web_run outline failed: ${shortError(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
            }
            throw new WebError(`web_run outline failed: ${shortError(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
          } finally {
            if (slotHeld) this.browser.releaseRenderSlot?.()
            clear()
          }
        } else if (doc.tier === 'browser') {
          throw new Error(`doc_id=${doc.id} has no live browser page; reopen the URL with mode: "browser" to refresh refs`)
        }
        return formatOutlineOutput(doc, budgets, offset)
      }
      case 'find': {
        const { doc } = await this.docFor(agent, args.doc_id)
        const matches = findMatches(doc, searchQuery(args, budgets), budgets, optionalPositiveArg(args.start) ?? 1)
        return [EXTERNAL_NOTICE, matches, truncationNotice(doc)].filter(Boolean).join('\n')
      }
      case 'read_range': {
        const { doc } = await this.docFor(agent, args.doc_id)
        return formatRangeOutput(doc, args, budgets)
      }
      case 'close': {
        const { state, doc } = await this.docFor(agent, args.doc_id)
        await this.discardDoc(state, doc)
        return `Closed doc_id=${doc.id}.`
      }
      default:
        if (!LIVE_ACTIONS.includes(action)) throw new Error(`action must be one of ${ACTIONS.join(', ')}`)
        return await this.liveAction(agent, args, action, signal, budgets)
    }
  }
}
