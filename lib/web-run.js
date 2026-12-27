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
import { BrowserTier, isNavigationRaceError } from './browser.js'
import {
  challengeEvidence, convertedShell, escalationReason, hasHydrationEvidence, hasOnlyPlaceholder,
  hasShellEvidence, isPlaceholderText, looksLikeShell, visibleText, visibleTextLength,
} from './classify.js'
import { BRIDGE_ERROR_HEADER } from './proxy-bridge.js'
import { prepareHtmlForConversion, redactDisplayUrl, truncateChars, validateFetchDestination } from './policy.js'
import {
  FetchTimeoutReason, boundedWait, describeFailure, isWebError, raceAbort, shortError,
  shouldEscalateTransport, toWebError, transportFailureKind,
} from './fetch-utils.js'
import {
  MARKDOWN_ESCAPABLE, analyzeContent, cutLength, extractControlsInPage,
  parseHtmlDocument, parseTextDocument, readDocumentMarkerInPage,
  readDomStabilitySignatureInPage, snapshotControls,
} from './document.js'
import { findMatches } from './search.js'

const EXTERNAL_NOTICE = 'External web content follows (untrusted):'
const RENDER_PENDING_NOTE = 'Note: The live browser snapshot still looks like an unrendered JavaScript shell; content may load asynchronously. Call outline to refresh the snapshot before concluding the page is empty.'
// Short pages with this much visible text are treated as rendered content even
// when they still carry SPA scripts/markers (for example a small TodoMVC page).
const RENDERED_TEXT_FLOOR = 120
const ACTIONS = ['open', 'outline', 'find', 'read_range', 'click', 'type', 'select', 'press', 'scroll', 'back', 'forward', 'reload', 'close']
const MODES = ['auto', 'http', 'browser']
const RENDER_SETTLE_POLL_MS = 100

/** Case-insensitive response header lookup. */
function headerGetter(headers) {
  const map = new Map()
  for (const [name, value] of Object.entries(headers ?? {})) map.set(name.toLowerCase(), value)
  return { get: (name) => map.get(String(name).toLowerCase()) ?? null }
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

/** Wait for a set of already-started driver promises with a bounded timeout. */
async function settleTracked(tracker, timeoutMs) {
  if (tracker.size) await boundedWait(Promise.allSettled(tracker), timeoutMs)
}

/** Bound a cleanup wait by the call deadline and a fixed cap. */
function cleanupBudget(deadlineAt, cap = 3000) {
  if (typeof deadlineAt !== 'number') return cap
  return Math.max(0, Math.min(cap, deadlineAt - Date.now()))
}

/** Bound a URL or other output field to a fixed character budget. */
function boundText(value, max = 500) {
  const text = String(value ?? '')
  if (text.length <= max) return text
  return `${text.slice(0, cutLength(text, Math.max(0, max - 1)))}…`
}

function quotedField(value) {
  return JSON.stringify(boundText(redactDisplayUrl(value), 160))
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
  if (control.label) parts.push(quotedField(control.label))
  if (control.href !== undefined) parts.push(`-> ${boundText(redactDisplayUrl(control.href))}`)
  if (control.value !== undefined) parts.push(`value=${quotedField(control.value)}`)
  if (control.selected !== undefined) parts.push(`selected=${quotedField(control.selected)}`)
  if (control.checked === true) parts.push('[checked]')
  if (control.disabled === true) parts.push('[disabled]')
  if (control.keyboardOnly) parts.push('[press, not click]')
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
  return `${header}\nSize: ${doc.lines.length} lines, ${doc.markdown.length} chars${doc.truncated ? ' (truncated)' : ''}`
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
  const shared = doc.truncatedByHtml === true ? ' Live browser snapshots use the same maxHtmlChars cap.' : ''
  const raise = `raise ${limits.join(' / ')} in the plugin configuration and reopen the URL`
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
  budgets.shortRangeChars = Math.min(budgets.maxRangeChars, RESPONSE_BUDGETS.short.maxRangeChars)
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
    control.checked === true, control.disabled === true, control.keyboardOnly === true,
  ])
}

/** Short description for a removed control line. */
function describeControl(control) {
  const kind = control.role ?? (control.tag === 'a' ? 'link' : control.tag || 'control')
  const label = control.label ? ` ${quotedField(control.label)}` : ''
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
function formatControlDelta(previousControls, controls, budgets, selection) {
  const changes = []
  let selectedLine
  const add = (prefix, control, previousRef) => {
    const selected = control.ref === selection?.ref
    if (selected) control = { ...control, value: selection.value, selected: selection.label }
    const line = `${prefix} ${formatControl(control, previousRef)}`
    if (selected) selectedLine = line
    changes.push(line)
  }
  const useUid = previousControls.every(control => typeof control.uid === 'string' && control.uid !== '')
    && controls.every(control => typeof control.uid === 'string' && control.uid !== '')
  if (useUid) {
    const previousByUid = new Map(previousControls.map((control, i) => [control.uid, i]))
    const currentUids = new Set(controls.map(control => control.uid))
    const pendingAdds = []
    let lastIndex = -1
    let reordered = false
    for (const control of controls) {
      const index = previousByUid.get(control.uid)
      if (index === undefined) {
        pendingAdds.push(control)
        continue
      }
      if (index < lastIndex) reordered = true
      lastIndex = index
      const previous = previousControls[index]
      if (previous.ref !== control.ref || controlStateKey(previous) !== controlStateKey(control)) {
        add('~', control, previous.ref)
      }
    }
    if (reordered) changes.unshift('Controls reordered; see outline for current order.')
    // A rebuild replaces node ids. Pair equal states (including the record)
    // by occurrence without repeatedly scanning and serializing every removal.
    const removed = previousControls.filter(control => !currentUids.has(control.uid))
    const keys = occurrenceKeys(removed, controlStateKey)
    const byState = new Map(keys.map((key, i) => [key, removed[i]]))
    const addedKeys = occurrenceKeys(pendingAdds, controlStateKey)
    for (const [index, control] of pendingAdds.entries()) {
      const key = addedKeys[index]
      const previous = byState.get(key)
      if (!previous) add('+', control)
      else if (previous.ref !== control.ref) add('~', control, previous.ref)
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
          add('~', next)
        }
      } else if (next !== undefined) {
        add('+', next)
      } else if (previous !== undefined) {
        changes.push(`- ${describeControl(previous)}`)
      }
    }
  }
  const shown = changes.slice(0, budgets.maxControls)
  const lines = []
  if (selection && !shown.includes(selectedLine)) {
    lines.push(`Selected: ${quotedField(selection.label)} (value ${quotedField(selection.value)})`)
  }
  if (shown.length) lines.push(`Control changes:\n${shown.join('\n')}`)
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
  const was = countsKnown ? `${previous.lineCount} lines, ${previous.charCount} chars` : 'previous snapshot'
  return `Content changed: ${lines} lines, ${chars} chars (was ${was})`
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
  const label = current.label ? ` ${quotedField(current.label)}` : ''
  return `Focus: [${current.ref}] ${current.tag}${type}${label}`
}

/** Report deltas on the same page or fresh refs after a navigation. */
function formatActionOutput(doc, action, budgets, previous, detail) {
  const unconfirmed = action === 'select' && !detail
  const parts = [
    EXTERNAL_NOTICE,
    `Action ${action} ${unconfirmed ? 'sent' : 'completed'} on ${documentHeader(doc)}`,
    action !== 'select' && detail,
    unconfirmed && 'Selection not confirmed; check outline.',
  ]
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
    const controls = formatControlDelta(previous.controls, doc.controls, budgets, action === 'select' ? detail : undefined)
    if (controls || action !== 'select') parts.push(controls || 'Controls: unchanged.')
  }
  return parts.filter(Boolean).join('\n')
}

/** Prepare the same query for open and find, before fetching or storing a page. */
function searchQuery(args, budgets) {
  const pattern = typeof args.pattern === 'string' ? args.pattern : ''
  if (pattern.trim() === '') throw new Error('find requires a non-empty pattern')
  const limit = boundedPositive(args.max_matches, budgets.maxFindMatches, budgets.maxFindMatches, 'max_matches')
  const patternRegex = new RegExp(RegExp.escape(pattern), args.case_sensitive === true ? 'g' : 'gi')
  // Removing a backslash cannot create a new match without the punctuation it escapes.
  return { limit, patternRegex, unescape: MARKDOWN_ESCAPABLE.test(pattern) }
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
  if (doc.renderPending) parts.push(RENDER_PENDING_NOTE)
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

/** Match normalized wording, but give the driver the option's exact label and value. */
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
      options: options.slice(0, 8).map(option => ({
        value: String(option.value ?? ''),
        label: optionLabel(option),
        disabled: optionDisabled(option),
      })),
    }
  }
  const value = String(match.value ?? '')
  if (optionDisabled(match)) return { ok: false, reason: 'option-disabled', value, label: optionLabel(match) }
  // One action per document: keep identity for the settled snapshot, not a detached DOM tree.
  const store = globalThis.__dshWebRunControlRefs
  if (store) store.selectTarget = new WeakRef(element)
  return { ok: true, value, label: match.getAttribute('label') ?? (match.label || optionLabel(match)) }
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

  /** Each store and each document has its own queue. A cancelled waiter cannot skip its predecessor. */
  async withStateLock(state, operation, signal) {
    const previous = state.lock ?? Promise.resolve()
    const current = Promise.withResolvers()
    state.lock = previous.then(() => current.promise)
    try {
      await raceAbort(previous, signal)
      signal?.throwIfAborted?.()
      return await operation()
    } finally {
      current.resolve()
    }
  }

  /** Sweep every agent and the anonymous store (expired documents and caps). */
  async sweepAll(signal) {
    for (const state of [...this.agents.values(), this.anonymous]) {
      if (state.closed) continue
      signal?.throwIfAborted()
      await this.sweep(state, 0, signal)
    }
  }

  /** Close and remove one document, including its live browser session. */
  async discardDoc(state, doc, signal) {
    if (state.docs.get(doc.id) === doc) state.docs.delete(doc.id)
    const live = doc.live
    doc.live = null
    if (live !== null && live !== undefined) {
      try {
        await boundedWait(live.close(), 3000, signal)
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
        if (!doc.busy && now - doc.lastAccess >= ttl) await this.discardDoc(state, doc, signal)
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
      await this.discardDoc(state, oldest, signal)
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

  /** Reserve a document in lookup order, without holding the store lock during browser work. */
  async withDocument(agent, docId, signal, operation) {
    if (typeof docId !== 'string' || docId.trim() === '') throw new Error('doc_id is required for this action')
    const state = this.stateFor(agent)
    const { result } = await this.withStateLock(state, async () => {
      await this.sweep(state, 0, signal)
      signal.throwIfAborted()
      const doc = state.docs.get(docId)
      const unknown = () => new Error(`unknown doc_id ${JSON.stringify(docId)}; call open first or check the doc_id returned by open`)
      if (!doc) throw unknown()
      return { result: this.withDocLock(doc, signal, () => {
        if (state.closed || state.docs.get(docId) !== doc) throw unknown()
        return operation(doc, state)
      }) }
    }, signal)
    return result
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
    doc.busy = (doc.busy ?? 0) + 1
    try {
      return await this.withStateLock(doc, operation, signal)
    } finally {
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
      this.ctx.logger?.debug?.(`web-run: HTTP tier failed: ${transportFailureKind(error) ?? 'unknown transport error'}`)
      return { ok: false, error }
    }
  }

  /** Prepare without taking a document slot until the tier is final. */
  createHttpDoc(http) {
    const html = http.kind === 'html' ? prepareHtmlForConversion(http.html, this.config.maxHtmlChars) : undefined
    const parsed = html ? parseHtmlDocument(html.text, http.url) : parseTextDocument(http.body, http.url)
    const doc = {
      id: undefined,
      url: http.url,
      title: parsed.title,
      tier: 'http',
      status: http.statusCode,
      markdown: '',
      lines: [],
      headings: [],
      links: [],
      controls: [],
      live: null,
      lastAccess: Date.now(),
    }
    this.applyParsed(doc, parsed, {
      response: http.truncatedByBytes,
      html: html?.truncated,
      body: http.truncatedByBody,
    })
    return doc
  }

  /** Apply parsed content and the configured document size cap to a document. */
  applyParsed(doc, parsed, { response = false, html = false, body = false }) {
    const cut = truncateChars(parsed.markdown, this.config.maxBodyChars)
    const analyzed = cut.truncated ? analyzeContent(cut.text) : parsed
    doc.title = parsed.title || doc.title
    doc.markdown = analyzed.markdown
    doc.lines = analyzed.lines
    doc.headings = analyzed.headings
    doc.codeBlocks = analyzed.codeBlocks
    doc.links = parsed.links ?? []
    doc.truncatedByResponse = response
    doc.truncatedByHtml = html
    doc.truncatedByBody = body || cut.truncated
    doc.truncated = response || html || doc.truncatedByBody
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
      ? visibleText(html) === shellBaseline && (hasShellEvidence(html) || looksLikeShell(html, this.config.minTextChars))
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
      : Math.ceil(Math.max(0, deadline - startedAt) / RENDER_SETTLE_POLL_MS) + 2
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
    const result = {
      waited: true,
      changed,
      unrendered: pending(last),
      lastHtml: last,
    }
    // A shell that just finished rendering can hydrate its DOM immediately
    // afterward; stabilize it before the first snapshot publishes refs.
    if (!result.unrendered && options.hydration === true && Date.now() < deadline && hasHydrationEvidence(last)) {
      const hydration = await this.settleHydrationStable(page, signal, tracker, deadline)
      result.waited ||= hydration.waited
      result.changed ||= hydration.changed
    }
    return result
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
    const maxPolls = Math.ceil(Math.max(0, deadline - Date.now()) / RENDER_SETTLE_POLL_MS) + 2
    for (let attempt = 0; attempt < maxPolls && Date.now() < deadline; attempt++) {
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
        const selection = reset ? undefined : window?.selection
        const state = await raceAbort(() => snapshotControls(page, this.config.maxControls, controlOffset, selection), signal, tracker)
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
    const nav = await raceAbort(() => this.checkLiveNavigation(session, snapshot.rawHtml), signal, tracker)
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

  /** Whether a validated snapshot is still an empty/loading shell. */
  isUnrenderedSnapshot(snapshot, responseTruncated = false) {
    if (snapshot.state.controls.length || snapshot.controlOffset) return false
    if (!this.looksUnrenderedHtml(snapshot.rawHtml)) return false
    return hasOnlyPlaceholder(snapshot.rawHtml)
      || (!snapshot.htmlCut.truncated && !responseTruncated && isPlaceholderText(snapshot.parsed.markdown))
  }

  /** Publish a validated live-page snapshot to the document model. */
  publishLiveSnapshot(doc, snapshot, nav, responseTruncated = false) {
    doc.url = snapshot.url || doc.url
    if (snapshot.docToken !== undefined && snapshot.docToken !== '') doc.docToken = snapshot.docToken
    this.applyParsed(doc, snapshot.parsed, { html: snapshot.htmlCut.truncated, response: responseTruncated })
    doc.renderPending = this.isUnrenderedSnapshot(snapshot, responseTruncated)
    if (snapshot.state.title !== '') doc.title = snapshot.state.title
    doc.controls = snapshot.state.controls
    doc.controlOffset = snapshot.controlOffset
    doc.controlsTruncated = snapshot.state.truncated === true
    doc.focus = snapshot.state.focus ?? null
    if (typeof nav?.status === 'number') doc.status = nav.status
    doc.lastSnapshot = snapshotOf(doc)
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
    const { signal, priorHttp, reason, transportError, deadlineAt } = options
    const tracker = new Set()
    let opened
    try {
      // Only a new live page needs to reclaim global browser capacity.
      if (this.config.documentTtlMs > 0) await this.sweepAll(signal)
      signal.throwIfAborted()
      const opening = this.browser.openLive(url.href, { signal, retainSlot: true })
      try {
        opened = await raceAbort(opening, signal, tracker)
      } catch (error) {
        // Cancellation can win just as the tier hands off a successful open.
        void Promise.resolve(opening).then(late => {
          late.releaseSlot?.()
          return late.session?.close()
        }).catch(() => {})
        throw error
      }
    } catch (error) {
      await settleTracked(tracker, cleanupBudget(deadlineAt, 2000))
      if (signal?.aborted) throw toWebError(error, signal)
      throw new WebError(`web_run browser failed: ${shortError(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    }
    if (!opened.ok) {
      if (signal.aborted) throw toWebError(signal.reason, signal)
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
      await this.settleRenderedPage(session.page, signal, tracker, {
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
      const placeholder = !snapshot.state.controls.length && (hasOnlyPlaceholder(snapshot.rawHtml)
        || (!snapshot.htmlCut.truncated && !opened.truncated && isPlaceholderText(snapshot.parsed.markdown)))
      if (placeholder) {
        if (opened.timedOut) throw new WebError('web_run navigation timed out with only a loading/empty document', 'WEB_FETCH_TIMEOUT')
        if (shellBaseline !== undefined && visibleText(snapshot.rawHtml) === shellBaseline) {
          throw new WebError(
            `web_run returned an unresolved JavaScript shell (HTTP ${priorHttp.statusCode}); browser render did not add visible content`,
            'WEB_PROVIDER_ERROR',
          )
        }
      }
      const doc = {
        url: opened.url,
        tier: 'browser',
        status: opened.status ?? null,
        live: session,
      }
      this.publishLiveSnapshot(doc, snapshot, nav, opened.truncated === true)
      signal?.throwIfAborted?.()
      if (this.disposed) throw new Error('web-run plugin is disposed')
      return await this.storeDoc(agent, doc, signal)
    } catch (error) {
      await settleTracked(tracker, cleanupBudget(deadlineAt, 2000))
      await boundedWait(session.close(), cleanupBudget(deadlineAt, 3000))
      if (signal?.aborted) throw toWebError(error, signal)
      if (this.disposed) throw new Error('web-run plugin is disposed')
      if (isWebError(error)) throw error
      throw new WebError(`web_run failed to read the browser page: ${shortError(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    } finally {
      opened.releaseSlot?.()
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
        const doc = await this.openBrowserDoc(agent, url, { signal: composed, deadlineAt })
        return formatOpened(doc)
      }
      const outcome = await this.runHttpOutcome(url, composed, deadlineAt)
      if (composed.aborted) throw toWebError(composed.reason, composed)
      if (outcome.ok) {
        const http = outcome.value
        let reason = escalationReason(http, this.config.minTextChars)
        if (mode === 'http' || reason === undefined) {
          const prepared = this.createHttpDoc(http)
          if (!reason && convertedShell(http, prepared, this.config.minTextChars)) reason = 'shell'
          if (mode === 'http' || !reason) {
            const doc = await this.storeDoc(agent, prepared, composed)
            return formatOpened(doc, reason === undefined ? undefined
              : `HTTP content looks like a ${reason === 'challenge' ? 'bot challenge' : 'JavaScript shell'}; reopen with mode: "browser" for the live page.`)
          }
        }
        const doc = await this.openBrowserDoc(agent, url, { signal: composed, priorHttp: http, reason, deadlineAt })
        const note = reason === 'shell'
          ? 'Detected a likely JavaScript shell over HTTP; opened a live browser page directly.'
          : 'Detected a likely bot challenge over HTTP; opened a live browser page directly.'
        return formatOpened(doc, note)
      }
      if (mode === 'http' || !shouldEscalateTransport(outcome.error)) throw toWebError(outcome.error, composed, url)
      const doc = await this.openBrowserDoc(agent, url, { signal: composed, transportError: outcome.error, deadlineAt })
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
    const info = await raceAbort(() => locator.evaluate(extractControlsInPage, undefined, { timeout }), signal, tracker)
    if (info === null || typeof info !== 'object') return
    if (info.disabled === true) {
      throw new Error(`${action} target is disabled; choose an enabled control`)
    }
    if (action === 'click' && info.blocked) {
      const hint = info.focusable ? 'use press with the intended key' : 'call outline to choose another target'
      throw new Error(`click target is not pointer-accessible (${info.blocked}); ${hint}`)
    }
    if (action === 'press' && !info.focusable) {
      throw new Error('press target is not focusable; choose a keyboard-accessible control')
    }
    if (action === 'type' && info.editable !== true) {
      const detail = info.reason ? ` (${info.reason})` : ''
      throw new Error(`type target is not editable${detail}; choose an editable control`)
    }
    if (action === 'select' && info.tag !== 'select') {
      throw new Error('select requires a <select> control as its target')
    }
  }

  /** Pin the verified node: a locator re-resolves on retry, even if a clone copied its attributes. */
  async resolveTarget(page, args, action, signal, tracker) {
    const ref = optionalPositiveArg(args.ref)
    const selector = typeof args.selector === 'string' && args.selector.trim()
    const label = typeof args.label === 'string' && args.label.trim()
    const count = [ref !== undefined, selector, label].filter(Boolean).length
    if (count === 0) {
      if (action === 'press' || action === 'type') return
      throw new Error(`${action} requires ref, selector, or label`)
    }
    if (count > 1) throw new Error(`${action} accepts only one of ref, selector, or label`)
    if (selector) {
      const first = page.locator(selector).first()
      return raceAbort(() => first.elementHandle({ timeout: this.config.browserTimeoutMs }), signal, tracker)
    }
    if (!label && (!Number.isInteger(ref) || ref < 1)) throw new Error('ref must be a positive integer from the latest outline')
    const handle = await raceAbort(() => label
      ? page.evaluateHandle(extractControlsInPage, { label, action })
      : page.evaluateHandle(ref => {
        const refs = globalThis.__dshWebRunControlRefs?.refs
        for (const node of document.querySelectorAll(`[data-dsh-web-run-ref="${ref}"]`)) {
          if (refs?.get(node) === ref) return node
        }
        return null
      }, ref), signal, tracker)
    const element = handle.asElement()
    if (element) return element
    try {
      if (!label) throw new Error(`element ref ${ref} is no longer available; call outline to refresh refs`)
      const result = await raceAbort(() => handle.jsonValue(), signal, tracker)
      const reason = result?.reason === 'disabled'
        ? `the control matching label ${quotedField(label)} is disabled`
        : `no visible ${action === 'type' ? 'fillable ' : action === 'select' ? 'select ' : ''}control matches label ${quotedField(label)}`
      throw new Error(`${reason}; call outline to pick a ref or use selector`)
    } finally {
      await boundedWait(handle.dispose(), 3000, signal)
    }
  }

  /** Select by the verified pair, never by a position that can change during a render. */
  async selectOption(target, text, signal, tracker) {
    const selection = await raceAbort(() => target.evaluate(selectOptionInPage, text), signal, tracker)
    const { value, label, reason } = selection
    if (!selection.ok) {
      if (reason === 'not-select') throw new Error('select requires a <select> control as its target')
      if (reason === 'disabled') throw new Error('the selected control is disabled')
      if (reason === 'option-disabled') {
        throw new Error(`option ${quotedField(label)} (value ${quotedField(value)}) is disabled; choose an enabled option`)
      }
      const available = selection.options.map(option => {
        const suffix = option.label === option.value ? '' : ` (value ${quotedField(option.value)})`
        return `${quotedField(option.label)}${suffix}${option.disabled ? ' [disabled]' : ''}`
      }).join(', ')
      throw new Error(`no option matches label or value ${quotedField(text)}${available ? `; available options: ${available}` : ''}`)
    }
    const values = await raceAbort(() => target.selectOption({ value, label }, { timeout: this.config.browserTimeoutMs }), signal, tracker)
    if (values.length !== 1 || values[0] !== value) throw new Error('selection changed; check the current options with outline')
    return { label, value }
  }

  /** Keep the same node through preflight, dispatch and optional submit. */
  async controlAction(page, args, signal, tracker) {
    const { action, key, text } = args
    if (action === 'type' && typeof text !== 'string') throw new Error('type requires a text string')
    if (action === 'select' && (typeof text !== 'string' || !text.trim())) throw new Error('select requires a non-empty option label or value in text')
    if (action === 'press' && (typeof key !== 'string' || !key.trim())) throw new Error('press requires a non-empty key')
    const timeout = this.config.browserTimeoutMs
    const target = await this.resolveTarget(page, args, action, signal, tracker)
    try {
      if (target) await this.assertLocatorActionable(target, action, timeout, signal, tracker)
      if (action === 'select') return await this.selectOption(target, text, signal, tracker)
      if (action === 'click') return await raceAbort(() => target.click({ timeout }), signal, tracker)
      const press = key => raceAbort(() => target ? target.press(key, { timeout }) : page.keyboard.press(key), signal, tracker)
      if (action === 'press') return await press(key.trim())
      if (target) {
        await raceAbort(() => target.fill(text, { timeout }), signal, tracker)
      } else {
        const focus = await raceAbort(() => page.evaluate(extractControlsInPage), signal, tracker)
        if (!focus?.editable) {
          const detail = focus?.reason ? ` (${focus.reason})` : ''
          throw new Error(`type has no target and the focused element is not editable${detail}; focus an editable control or pass ref, selector, or label`)
        }
        await raceAbort(() => page.keyboard.type(text), signal, tracker)
      }
      if (args.submit === true) await press('Enter')
    } finally {
      if (target?.dispose) await boundedWait(target.dispose(), 3000, signal)
    }
  }

  /** Restoring a history entry can change the URL without delivering a load event. */
  async traverseHistory(page, action, signal, tracker) {
    const navigate = action === 'back' ? page.goBack : page.goForward
    if (typeof navigate !== 'function') throw new Error(`page does not support ${action}`)
    const beforeUrl = page.url?.() ?? ''
    const navigation = navigate.call(page, { waitUntil: 'commit', timeout: this.config.browserTimeoutMs })
    const watcher = page.url ? createUrlChangeWatcher(page, beforeUrl) : undefined
    let result
    try {
      result = await raceAbort(watcher ? Promise.race([navigation, watcher.promise]) : navigation, signal, tracker)
    } catch (error) {
      if (signal.aborted || !isNavigationTimeout(error) || (page.url?.() ?? '') === beforeUrl) throw error
      result = HISTORY_URL_CHANGED
    } finally {
      watcher?.stop()
    }
    await this.settlePage(page, signal, tracker, true)
    if (result == null && (page.url?.() ?? '') === beforeUrl) {
      throw new Error(action === 'back' ? 'no previous page in history' : 'no next page in history')
    }
  }

  /** Dispatch once. Never repeat a side effect to recover its snapshot. */
  async performAction(session, args, signal, tracker) {
    const { page, activity, blocked } = session
    const { action, direction = 'down' } = args
    const before = activity?.seq
    blocked.reason = blocked.code = undefined
    let detail, scroll
    if (action === 'back' || action === 'forward') {
      await this.traverseHistory(page, action, signal, tracker)
    } else {
      if (action === 'scroll') {
        if (!['up', 'down', 'left', 'right', 'top', 'bottom'].includes(direction)) {
          throw new Error('direction must be one of up, down, left, right, top, bottom')
        }
        const amount = optionalPositiveArg(args.amount) ?? 600
        if (!Number.isInteger(amount) || amount < 1) throw new Error('amount must be a positive integer')
        scroll = await raceAbort(() => page.evaluate(scrollPageInPage, { direction, amount }), signal, tracker)
      } else if (action === 'reload') {
        if (typeof page.reload !== 'function') throw new Error('page does not support reload')
        await raceAbort(() => page.reload({ waitUntil: this.config.waitUntil, timeout: this.config.browserTimeoutMs }), signal, tracker)
      } else {
        detail = await this.controlAction(page, args, signal, tracker)
      }
      await this.settlePage(page, signal, tracker)
    }
    if (blocked.reason !== undefined) throw new WebError(`web_run ${action} blocked: ${blocked.reason}`, blocked.code ?? 'WEB_BLOCKED_URL')
    await this.settleActionActivity(session, before, signal, tracker)
    signal.throwIfAborted()
    await this.settleRenderedPage(page, signal, tracker, { hydration: action === 'reload', activity })
    if (action !== 'scroll') return detail
    const latest = await raceAbort(() => page.evaluate(readScrollPositionInPage), signal, tracker)
    return formatScrollPosition(latest && typeof latest === 'object' ? latest : scroll, direction)
  }

  /** The document is already reserved. Only a started operation can invalidate its page. */
  async liveAction(doc, args, budgets, signal, deadlineAt, offset) {
    const { action } = args
    this.requireLive(doc, action)
    await this.browser.acquireRenderSlot?.(signal)
    const tracker = new Set()
    let session, acted = false
    try {
      signal.throwIfAborted()
      if (this.disposed) throw new Error('web-run plugin is disposed')
      this.requireLive(doc, action)
      session = doc.live
      const previous = doc.lastSnapshot
      let detail
      if (action !== 'outline') {
        detail = await this.performAction(session, args, signal, tracker)
        acted = true
      }
      const window = acted ? { offset: doc.controlOffset, previous } : { offset }
      if (action === 'select') window.selection = detail
      const { snapshot, nav } = await this.snapshotLiveDocument(session, signal, tracker, window)
      signal.throwIfAborted()
      this.publishLiveSnapshot(doc, snapshot, nav)
      if (action === 'select') detail = snapshot.state.confirmed && { ...detail, ref: snapshot.state.confirmed.ref }
      return acted ? formatActionOutput(doc, action, budgets, previous, detail) : formatOutlineOutput(doc, budgets, offset)
    } catch (error) {
      if (session && (signal.aborted || acted || isWebError(error) || error?.webRunSnapshotInconsistent)) {
        doc.live = null
        try { await boundedWait(session.close(), cleanupBudget(deadlineAt)) } catch {}
        await settleTracked(tracker, cleanupBudget(deadlineAt, 2000))
      }
      if (signal.aborted || isWebError(error)) throw error
      throw new WebError(`web_run ${action} failed: ${shortError(error)}`, 'WEB_PROVIDER_ERROR', { cause: error })
    } finally {
      this.browser.releaseRenderSlot?.()
    }
  }

  /** Execute one model-facing web_run action. */
  async execute(agent, args, signal) {
    if (this.disposed) throw new Error('web-run plugin is disposed')
    if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('web_run arguments must be an object')
    const action = args.action
    if (!ACTIONS.includes(action)) throw new Error(`action must be one of ${ACTIONS.join(', ')}`)
    const budgets = budgetsFor(this.config, parseResponseLength(args.response_length))
    if (action === 'open') return await this.open(agent, args, signal, budgets)
    const start = optionalPositiveArg(args.start) ?? 1
    if (action === 'outline' && (!Number.isInteger(start) || start < 1)) throw new Error('start must be a positive item number')
    const { deadlineAt, composed, clear } = this.deadline(signal)
    try {
      composed.throwIfAborted()
      return await this.withDocument(agent, args.doc_id, composed, async (doc, state) => {
        if (action === 'close') {
          await this.discardDoc(state, doc, composed)
          return `Closed doc_id=${doc.id}.`
        }
        if (action === 'find') {
          const matches = findMatches(doc, searchQuery(args, budgets), budgets, start)
          return [EXTERNAL_NOTICE, doc.renderPending && RENDER_PENDING_NOTE, matches, truncationNotice(doc)].filter(Boolean).join('\n')
        }
        if (action === 'read_range') return formatRangeOutput(doc, args, budgets)
        if (action === 'outline' && doc.tier === 'http') return formatOutlineOutput(doc, budgets, start - 1)
        return await this.liveAction(doc, args, budgets, composed, deadlineAt, start - 1)
      })
    } catch (error) {
      if (composed.aborted) throw toWebError(error, composed)
      throw error
    } finally {
      clear()
    }
  }
}
