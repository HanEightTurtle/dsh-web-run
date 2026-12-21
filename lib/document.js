/**
 * HTML/text to a bounded, searchable document model. The same HTML→Markdown
 * conversion serves the HTTP tier and live browser snapshots so line numbers,
 * `find` and `read_range` behave consistently in both modes.
 * @module dsh-web-run/lib/document
 */

import TurndownService from 'turndown'
import { highlightedCodeBlock, strikethrough, taskListItems } from '@joplin/turndown-plugin-gfm'
import domino from '@mixmark-io/domino'
import { redactDisplayUrl } from './policy.js'

/** Maximum HTML nesting depth accepted by the synchronous converter. */
const MAX_CONVERSION_DEPTH = 512

/** Elements that never carry readable page content. */
const NON_CONTENT_TAGS = ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED', 'SVG']

/** Void elements that never take a closing tag in the depth scan. */
const VOID_ELEMENTS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta',
  'param', 'source', 'track', 'wbr',
])

/** Elements whose contents HTML parses as text until a matching end tag. */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'noscript'])

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
})
turndown.use([highlightedCodeBlock, strikethrough, taskListItems])

// The GFM plugin returns outerHTML for an entire table if even one cell
// contains a list, quote or heading. Retain Turndown's bottom-up Markdown
// instead. Hidden cells, rows and groups never run this rule.
const tableParts = new WeakMap()
turndown.addRule('tableParts', {
  filter: ['caption', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td'],
  replacement(content, node) {
    tableParts.set(node, content.trim())
    return ''
  },
})

// Domino's rows/cells include descendants of nested tables. Direct children
// keep those in their own cell and avoid a second conversion of each subtree.
function visibleParts(node) {
  return Array.from(node.children).filter(child => tableParts.has(child))
}

function structuralCell(cell) {
  const across = cell.colSpan > 1 ? ` colspan="${cell.colSpan}"` : ''
  const down = cell.rowSpan !== 1 ? ` rowspan="${cell.rowSpan}"` : ''
  // Literal HTML examples must not manufacture extra cells. Block Markdown
  // needs its own lines, especially the opening/closing fences around code.
  const text = tableParts.get(cell).replace(/<(?=\/?(?:table|caption|thead|tbody|tfoot|tr|th|td)\b)/gi, '&lt;')
  const body = text.includes('\n') ? `\n${text}\n` : text
  return `<${cell.localName}${across}${down}>${body}</${cell.localName}>`
}

function pipeRow(cells) {
  return `|${cells.join('|')}|`
}

function pipeCell(cell) {
  return tableParts.get(cell).replace(/(?:  )?\n/g, '<br>').replaceAll('|', '\\|')
}

function renderTable(table) {
  const rows = []
  let caption = ''
  for (const part of visibleParts(table)) {
    if (part.nodeName === 'CAPTION') {
      caption = tableParts.get(part)
      continue
    }
    for (const row of part.nodeName === 'TR' ? [part] : visibleParts(part)) {
      const cells = visibleParts(row)
      if (cells.length) rows.push(cells)
    }
  }
  const lines = caption ? [caption, ''] : []
  const first = rows[0]
  if (!first) return caption
  const irregular = rows.some(row => row.length !== first.length
    || row.some(cell => cell.colSpan > 1 || cell.rowSpan !== 1))
  if (!irregular && rows.length === 1 && first.length === 1) {
    // Layout wrappers should not turn articles into single giant lines.
    lines.push(tableParts.get(first[0]))
  } else if (irregular || table.querySelector('table, pre')) {
    // Pipes cannot express merged cells, nested tables or fenced code. Keep
    // only structural tags, not original markup or repeated spanned values.
    lines.push('<table>')
    for (const row of rows) lines.push(`<tr>${row.map(structuralCell).join('')}</tr>`)
    lines.push('</table>')
  } else {
    const header = first[0].parentNode.parentNode.nodeName === 'THEAD' || first.every(cell => cell.nodeName === 'TH')
    const divider = first.map(cell => {
      switch (cell.getAttribute('align')?.toLowerCase()) {
        case 'left': return ':---'
        case 'center': return ':---:'
        case 'right': return '---:'
        default: return '---'
      }
    })
    if (!header) lines.push(pipeRow(first.map(() => '')), pipeRow(divider))
    for (const row of rows) {
      lines.push(pipeRow(row.map(pipeCell)))
      if (header && row === first) lines.push(pipeRow(divider))
    }
  }
  return lines.join('\n')
}

turndown.addRule('table', {
  filter: 'table',
  replacement: (_, node) => `\n\n${renderTable(node)}\n\n`,
})

/** Block-ish elements inside a code block that likely start/end a source line. */
const PRE_BLOCK_TAGS = new Set([
  'div', 'p', 'li', 'tr', 'section', 'article', 'header', 'footer', 'blockquote',
  'table', 'thead', 'tbody', 'tfoot', 'ul', 'ol', 'dl', 'dt', 'dd', 'figure',
  'figcaption', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
])

/** Class names used by common syntax highlighters to wrap one source line. */
const PRE_LINE_CLASS = /(?:^|[\s_-])(?:line|code-line|token-line|highlighted-line|line-content|ec-line|cm-line)(?:$|[\s_-])/i

/** Whether an element inside a preformatted block starts/ends a source line. */
function isPreBlockElement(node) {
  const tag = String(node.nodeName ?? '').toLowerCase()
  if (PRE_BLOCK_TAGS.has(tag)) return true
  const style = node.getAttribute?.('style') ?? ''
  if (/display\s*:\s*(?:block|list-item|table-row|flex|grid)\b/i.test(style)) return true
  const className = node.getAttribute?.('class') ?? ''
  return PRE_LINE_CLASS.test(className)
}

/**
 * Extract preformatted text while preserving line breaks from block/line
 * wrapper elements and `<br>`. Highlighted code often puts each line in a
 * `<span>` without literal newlines, which `textContent` collapses.
 */
function preformattedText(root) {
  let out = ''
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (node.nodeType === 3) {
      out += node.data ?? ''
      return
    }
    if (node.nodeType !== 1) return
    const tag = String(node.nodeName ?? '').toLowerCase()
    if (tag === 'br') {
      out += '\n'
      return
    }
    const block = isPreBlockElement(node)
    if (block && out !== '' && !out.endsWith('\n')) out += '\n'
    const before = out.length
    const children = Array.from(node.childNodes ?? [])
    const hasBlockChild = children.some(child => child.nodeType === 1
      && (child.nodeName.toLowerCase() === 'br' || isPreBlockElement(child)))
    for (const child of children) {
      // Pretty-printed markup between line wrappers is not source content.
      if (hasBlockChild && child.nodeType === 3 && /^\s*$/.test(child.data ?? '')) continue
      walk(child)
    }
    if (block && (out.length === before || !out.endsWith('\n'))) out += '\n'
  }
  walk(root)
  return out.replace(/\r\n?/g, '\n')
}

turndown.addRule('preformattedBlock', {
  filter: 'pre',
  replacement(content, node, options) {
    const codeElement = node.firstChild !== null && node.firstChild !== undefined
      && node.firstChild.nodeName === 'CODE'
      ? node.firstChild
      : (typeof node.querySelector === 'function' ? node.querySelector('code') : null) ?? node
    const className = `${codeElement.getAttribute?.('class') ?? ''} ${node.getAttribute?.('class') ?? ''}`
    const language = (className.match(/language-(\S+)/) || [null, ''])[1]
    const code = preformattedText(codeElement)
    const fenceChar = (options?.fence ?? '```').charAt(0) || '`'
    let fenceSize = 3
    const fenceInCode = new RegExp(`^${fenceChar}{3,}`, 'gm')
    let match
    while ((match = fenceInCode.exec(code)) !== null) {
      if (match[0].length >= fenceSize) fenceSize = match[0].length + 1
    }
    const fence = fenceChar.repeat(fenceSize)
    return `\n\n${fence}${language}\n${code.replace(/\n$/, '')}\n${fence}\n\n`
  },
})

turndown.addRule('removeNonVisibleContent', {
  filter(node) {
    if (NON_CONTENT_TAGS.includes(node.nodeName)) return true
    if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden')?.toLowerCase() === 'true') return true
    if (node.nodeName === 'INPUT' && node.getAttribute('type')?.toLowerCase() === 'hidden') return true
    const declarations = node.getAttribute('style')?.split(';') ?? []
    return declarations.some((declaration) => {
      const separator = declaration.indexOf(':')
      if (separator === -1) return false
      const property = declaration.slice(0, separator).trim().toLowerCase()
      const value = declaration.slice(separator + 1).trim().toLowerCase().replace(/\s*!important\s*$/u, '')
      return (property === 'display' && value === 'none')
        || (property === 'visibility' && (value === 'hidden' || value === 'collapse'))
    })
  },
  replacement() {
    return ''
  },
})

/** Punctuation characters that Markdown backslash escapes can precede. */
const MARKDOWN_ESCAPABLE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/

/**
 * Build a searchable view of one Markdown line with Markdown backslash
 * escapes removed, plus a map from searchable indices back to the original
 * line so snippets and line numbers still point at the stored Markdown.
 * @param {string} line - one stored Markdown line.
 * @returns {{ text: string, map: number[] }} unescaped text and index map.
 */
export function searchableMarkdownLine(line) {
  const source = String(line ?? '')
  let text = ''
  const map = []
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (char === '\\' && index + 1 < source.length && MARKDOWN_ESCAPABLE.test(source[index + 1])) {
      index += 1
      map.push(index)
      text += source[index]
    } else {
      map.push(index)
      text += char
    }
  }
  return { text, map }
}

/** Collapse whitespace and trim a label to a bounded length. */
export function normalizeText(text, maxLength = 200) {
  const collapsed = String(text ?? '').replace(/\s+/g, ' ').trim()
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength - 1)}…` : collapsed
}

/** Resolve a possibly relative link, returning undefined for unusable schemes. */
export function resolveLink(href, baseUrl) {
  if (typeof href !== 'string' || href.trim() === '') return undefined
  try {
    const url = new URL(href.trim(), baseUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.href
  } catch {
    return undefined
  }
}

/** Whether a character can follow a raw-text end-tag name. */
function isTagBoundary(char) {
  return char === undefined || char === '>' || char === '/' || /\s/.test(char)
}

/**
 * Conservatively reject HTML whose lexical element stack crosses the
 * conversion depth ceiling, matching the bounded work of the built-in web tool.
 * @param {string} html - decoded HTML.
 * @returns {boolean} whether the nesting ceiling is exceeded.
 */
export function exceedsConversionDepth(html) {
  const lowerHtml = html.toLowerCase()
  const openElements = []
  let offset = 0
  let inComment = false
  while (offset < html.length) {
    const start = html.indexOf('<', offset)
    if (inComment) {
      const end = html.indexOf('-->', offset)
      if (end !== -1 && (start === -1 || end < start)) {
        inComment = false
        offset = end + 3
        continue
      }
    }
    if (start === -1) break
    if (!inComment && html.startsWith('<!--', start)) {
      inComment = true
      offset = start + 4
      continue
    }
    let cursor = start + 1
    const closing = html[cursor] === '/'
    if (closing) cursor += 1
    const nameStart = cursor
    while (/[a-zA-Z0-9-]/.test(html[cursor] ?? '')) cursor += 1
    if (cursor === nameStart || !/[a-zA-Z]/.test(html.charAt(nameStart))) {
      offset = start + 1
      continue
    }
    const name = lowerHtml.slice(nameStart, cursor)
    let quote
    while (cursor < html.length) {
      const char = html[cursor]
      cursor += 1
      if (quote !== undefined) {
        if (char === quote) quote = undefined
      } else if (char === '"' || char === "'") quote = char
      else if (char === '>') break
    }
    if (html[cursor - 1] !== '>') break
    if (RAW_TEXT_ELEMENTS.has(name) && !closing) {
      const close = html.indexOf(`</${name}`, cursor)
      if (close === -1) break
      offset = close
      while (offset < html.length && !isTagBoundary(html[offset + name.length + 2])) offset += 1
      if (offset >= html.length) break
      const end = html.indexOf('>', offset)
      if (end === -1) break
      offset = end + 1
      continue
    }
    if (closing) {
      if (openElements.at(-1) === name) openElements.pop()
    } else {
      let last = cursor - 2
      while (/\s/.test(html.charAt(last))) last -= 1
      if (!VOID_ELEMENTS.has(name) && html[last] !== '/') {
        openElements.push(name)
        if (openElements.length > MAX_CONVERSION_DEPTH) return true
      }
    }
    offset = cursor
  }
  return false
}

/** Normalize Markdown line endings and trim outer blank space. */
function normalizeMarkdown(markdown) {
  return String(markdown ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
}

/** Split content into lines and derive Markdown heading entries with 1-based lines. */
export function analyzeContent(content) {
  const markdown = normalizeMarkdown(content)
  const lines = markdown === '' ? [] : markdown.split('\n')
  const headings = []
  let fence
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]
      if (fence === undefined) {
        fence = { char: marker[0], length: marker.length }
      } else if (marker[0] === fence.char && marker.length >= fence.length && fenceMatch[2].trim() === '') {
        fence = undefined
      }
      continue
    }
    if (fence !== undefined) continue
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (!match) continue
    const text = normalizeText(match[2], 200)
    if (text !== '') headings.push({ level: match[1].length, text, line: index + 1 })
  }
  return { markdown, lines, headings }
}

/** Whether an element or an ancestor is visually hidden. */
function isHiddenElement(element) {
  for (let node = element; node !== null && node !== undefined; node = node.parentElement) {
    if (typeof node.hasAttribute === 'function' && (node.hasAttribute('hidden') || node.getAttribute('aria-hidden')?.toLowerCase() === 'true')) {
      return true
    }
    const style = node.getAttribute?.('style') ?? ''
    if (/display\s*:\s*none\b|visibility\s*:\s*(hidden|collapse)\b/i.test(style)) return true
  }
  return false
}

/** Extract bounded title, links and Markdown from an HTML document. */
export function parseHtmlDocument(html, baseUrl) {
  let title = ''
  let links = []
  let bodyHtml = html
  try {
    const document = domino.createDocument(html)
    title = normalizeText(document.querySelector('title')?.textContent ?? '', 200)
    if (title === '') title = normalizeText(document.querySelector('h1')?.textContent ?? '', 200)
    let documentBase = baseUrl
    const baseElement = document.querySelector('base[href]')
    if (baseElement !== null) {
      const resolvedBase = resolveLink(baseElement.getAttribute('href'), baseUrl)
      if (resolvedBase !== undefined) documentBase = resolvedBase
    }
    const seen = new Set()
    for (const anchor of document.querySelectorAll('a[href]')) {
      if (isHiddenElement(anchor)) continue
      const resolved = resolveLink(anchor.getAttribute('href'), documentBase)
      if (resolved === undefined) continue
      const href = redactDisplayUrl(resolved)
      const text = normalizeText(anchor.textContent || anchor.getAttribute('aria-label') || anchor.getAttribute('title') || '', 160)
      const key = `${text}\n${href}`
      if (seen.has(key)) continue
      seen.add(key)
      links.push({ text: text === '' ? normalizeText(href, 160) : text, href })
    }
    // Keep secrets out of Markdown link/image targets as well as the link list.
    for (const element of document.querySelectorAll('a[href]')) {
      const href = element.getAttribute('href')
      const redacted = redactDisplayUrl(href)
      if (redacted !== href) element.setAttribute('href', redacted)
    }
    for (const element of document.querySelectorAll('img[src]')) {
      const source = element.getAttribute('src')
      const redacted = redactDisplayUrl(source)
      if (redacted !== source) element.setAttribute('src', redacted)
    }
    if (typeof document.body?.innerHTML === 'string') bodyHtml = document.body.innerHTML
    else if (typeof document.documentElement?.outerHTML === 'string') bodyHtml = document.documentElement.outerHTML
  } catch {
    // Fall back to converting the raw HTML when DOM construction fails.
  }
  let markdown
  try {
    markdown = exceedsConversionDepth(bodyHtml)
      ? '[HTML content omitted: unable to convert safely.]'
      : turndown.turndown(bodyHtml)
  } catch {
    markdown = '[HTML content omitted: unable to convert safely.]'
  }
  const analyzed = analyzeContent(markdown)
  return {
    title: title === '' ? defaultTitle(baseUrl) : title,
    markdown: analyzed.markdown,
    lines: analyzed.lines,
    headings: analyzed.headings,
    links,
  }
}

/** Whether a character is preceded by an odd number of backslashes. */
function isEscaped(text, index) {
  let count = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) count += 1
  return count % 2 === 1
}

/** Map each opening `[` to its matching `]`, respecting escapes and inline code. */
function matchingBrackets(text) {
  const matches = new Map()
  const open = []
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (char === '\\') {
      i += 1
      continue
    }
    if (char === '`') {
      let run = 0
      while (text[i + run] === '`') run += 1
      const marker = '`'.repeat(run)
      const close = text.indexOf(marker, i + run)
      i = close === -1 ? i + run - 1 : close + run - 1
      continue
    }
    if (char === '[') open.push(i)
    else if (char === ']') {
      const start = open.pop()
      if (start !== undefined) matches.set(start, i)
    }
  }
  return matches
}

/** Parse one inline Markdown destination and its closing `)`. */
function parseInlineDestination(text, openParen) {
  let i = openParen + 1
  while (i < text.length && /[ \t\r\n]/.test(text[i])) i += 1
  if (i >= text.length) return undefined
  let destStart
  let destEnd
  if (text[i] === '<') {
    let j = i + 1
    while (j < text.length) {
      const char = text[j]
      if (char === '\n' || char === '\r') return undefined
      if (char === '>' && !isEscaped(text, j)) break
      if (char === '<' && !isEscaped(text, j)) return undefined
      j += 1
    }
    if (text[j] !== '>') return undefined
    destStart = i + 1
    destEnd = j
    i = j + 1
  } else {
    let depth = 0
    const start = i
    while (i < text.length) {
      const char = text[i]
      if (char === '\\') {
        i += 2
        continue
      }
      if (char === '(') {
        depth += 1
        i += 1
        continue
      }
      if (char === ')') {
        if (depth === 0) break
        depth -= 1
        i += 1
        continue
      }
      if (/[ \t\r\n]/.test(char)) break
      i += 1
    }
    if (i === start) return undefined
    destStart = start
    destEnd = i
  }
  let j = i
  while (j < text.length && /[ \t\r\n]/.test(text[j])) j += 1
  if (text[j] !== ')') {
    const quote = text[j]
    if (quote !== '"' && quote !== "'" && quote !== '(') return undefined
    const close = quote === '(' ? ')' : quote
    j += 1
    while (j < text.length) {
      const char = text[j]
      if (char === '\\') {
        j += 2
        continue
      }
      if (char === close) break
      j += 1
    }
    if (text[j] !== close) return undefined
    j += 1
    while (j < text.length && /[ \t\r\n]/.test(text[j])) j += 1
    if (text[j] !== ')') return undefined
  }
  return { destStart, destEnd, closeIndex: j }
}

/** Redact one already-isolated destination token, preserving angle brackets. */
function redactDestination(destination, angle) {
  const redacted = redactDisplayUrl(destination)
  if (redacted === destination) return angle ? `<${destination}>` : destination
  return angle ? `<${redacted}>` : redacted
}

/**
 * Redact sensitive query-parameter values from Markdown link, image, reference
 * and autolink targets before a text/Markdown document model is built, so
 * previews, headings, search and range reads all see the redacted target.
 * Fenced and inline code spans are left untouched.
 * @param {string} markdown - raw Markdown or plain text.
 * @returns {string} Markdown with sensitive link/image targets redacted.
 */
export function redactMarkdownLinks(markdown) {
  return redactMarkdownSegment(String(markdown ?? ''), 0)
}

function redactMarkdownSegment(text, depth) {
  let output = ''
  let index = 0
  let lineStart = true
  let fence
  const brackets = matchingBrackets(text)
  while (index < text.length) {
    if (lineStart) {
      const rest = text.slice(index)
      if (fence !== undefined) {
        const line = rest.split('\n', 1)[0]
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line)
        if (close !== null && close[1][0] === fence.char && close[1].length >= fence.length) fence = undefined
        const newline = text.indexOf('\n', index)
        const end = newline === -1 ? text.length : newline + 1
        output += text.slice(index, end)
        index = end
        lineStart = true
        continue
      }
      const fenceMatch = /^( {0,3})(`{3,}|~{3,})/.exec(rest)
      if (fenceMatch !== null) {
        const marker = fenceMatch[2]
        fence = { char: marker[0], length: marker.length }
        const newline = text.indexOf('\n', index)
        const end = newline === -1 ? text.length : newline + 1
        output += text.slice(index, end)
        index = end
        lineStart = true
        continue
      }
      const reference = /^( {0,3}\[[^\]\n]+\]:[ \t]*)(<[^\n>]*>|\S+)(.*)$/.exec(rest.split('\n', 1)[0])
      if (reference !== null) {
        const token = reference[2]
        const angle = token.startsWith('<') && token.endsWith('>')
        const destination = angle ? token.slice(1, -1) : token
        const redacted = redactDestination(destination, angle)
        const line = reference[1] + redacted + reference[3]
        const consumed = reference[0].length
        output += line
        index += consumed
        lineStart = false
        continue
      }
    }
    const char = text[index]
    if (char === '\n') {
      output += char
      index += 1
      lineStart = true
      continue
    }
    if (char === '`') {
      let run = 0
      while (text[index + run] === '`') run += 1
      const marker = '`'.repeat(run)
      const close = text.indexOf(marker, index + run)
      const end = close === -1 ? index + run : close + run
      output += text.slice(index, end)
      index = end
      lineStart = false
      continue
    }
    if (char === '<') {
      const match = /^<(https?:\/\/[^\s<>]+)>/i.exec(text.slice(index))
      if (match !== null) {
        const redacted = redactDisplayUrl(match[1])
        output += redacted === match[1] ? match[0] : `<${redacted}>`
        index += match[0].length
        lineStart = false
        continue
      }
    }
    if (char === '[') {
      const closeBracket = brackets.get(index)
      if (closeBracket !== undefined && text[closeBracket + 1] === '(') {
        const parsed = parseInlineDestination(text, closeBracket + 1)
        if (parsed !== undefined) {
          const label = text.slice(index + 1, closeBracket)
          const processedLabel = depth < 32 ? redactMarkdownSegment(label, depth + 1) : label
          const rawDestination = text.slice(parsed.destStart, parsed.destEnd)
          output += `[${processedLabel}]${text.slice(closeBracket + 1, parsed.destStart)}`
            + redactDestination(rawDestination, false)
            + text.slice(parsed.destEnd, parsed.closeIndex + 1)
          index = parsed.closeIndex + 1
          lineStart = false
          continue
        }
      }
    }
    output += char
    index += 1
    lineStart = false
  }
  return output
}

/** Build a plain-text document model. */
export function parseTextDocument(text, baseUrl) {
  const analyzed = analyzeContent(redactMarkdownLinks(text))
  const firstLine = analyzed.lines.find(line => line.trim() !== '')
  const title = firstLine === undefined ? defaultTitle(baseUrl) : normalizeText(firstLine.replace(/^#+\s*/, ''), 200)
  return {
    title: title === '' ? defaultTitle(baseUrl) : title,
    markdown: analyzed.markdown,
    lines: analyzed.lines,
    headings: analyzed.headings,
    links: [],
  }
}

/** A readable, bounded fallback title from the URL. */
export function defaultTitle(url) {
  try {
    const parsed = new URL(url)
    const title = parsed.pathname === '/' || parsed.pathname === '' ? parsed.hostname : `${parsed.hostname}${parsed.pathname}`
    return normalizeText(title, 200)
  } catch {
    return normalizeText(String(url ?? ''), 200)
  }
}

/**
 * Read a stable per-document token from the live page. A reload or new
 * document creates a new realm (and token), so callers can detect same-URL
 * document replacement. Self-contained for `page.evaluate`.
 * @returns {{ token: string, href: string, readyState: string }} page marker.
 */
export function readDocumentMarkerInPage() {
  let token = ''
  try {
    if (!globalThis.__dshWebRunDocToken) {
      const origin = typeof performance === 'object' && performance !== null && typeof performance.timeOrigin === 'number'
        ? performance.timeOrigin
        : Date.now()
      const random = Math.random().toString(36).slice(2, 10)
      globalThis.__dshWebRunDocToken = `${Math.round(origin * 1000)}-${random}`
    }
    token = String(globalThis.__dshWebRunDocToken)
  } catch {
    token = ''
  }
  const href = typeof location === 'object' && location !== null ? String(location.href ?? '') : ''
  const ready = typeof document !== 'undefined' ? String(document.readyState ?? '') : ''
  return { token, href, readyState: ready }
}

/**
 * Cheap node-identity signature used to detect client-side hydration replacing
 * DOM controls shortly after load. Self-contained for `page.evaluate`.
 * @returns {{ signature: string, controlCount: number, href: string, readyState: string }} DOM identity snapshot.
 */
export function readDomStabilitySignatureInPage() {
  const state = globalThis.__dshWebRunDomIds ?? (globalThis.__dshWebRunDomIds = { ids: new WeakMap(), seq: 0 })
  const idOf = (node) => {
    let id = state.ids.get(node)
    if (id === undefined) {
      state.seq += 1
      id = state.seq
      state.ids.set(node, id)
    }
    return id
  }
  const selector = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
    '[role="combobox"]', '[role="tab"]', '[contenteditable="true"]', '[onclick]',
  ].join(',')
  let controls = []
  try {
    controls = Array.from(document.querySelectorAll(selector))
  } catch {
    controls = []
  }
  let bodyChildren = []
  try {
    bodyChildren = Array.from(document.body?.children ?? [])
  } catch {
    bodyChildren = []
  }
  const sampledControls = controls.slice(0, 80).map(idOf)
  const sampledBodyChildren = bodyChildren.slice(0, 20).map(idOf)
  const href = typeof location === 'object' && location !== null ? String(location.href ?? '') : ''
  const readyState = typeof document !== 'undefined' ? String(document.readyState ?? '') : ''
  return {
    signature: `${sampledControls.join(',')}|${sampledBodyChildren.join(',')}`,
    controlCount: controls.length,
    href,
    readyState,
  }
}

/**
 * locator.evaluate supplies the target; page.evaluate with no argument checks
 * keyboard focus. Both serialize just this function, not its module scope.
 */
export function inspectTargetInPage(element) {
  if (element === undefined) {
    element = document.activeElement
    if (!element || element === document.body || element === document.documentElement) {
      return { editable: false, reason: 'no focused editable control' }
    }
  }
  if (element === null) return { editable: false, reason: 'no element' }
  const tag = String(element.tagName ?? '').toLowerCase()
  const type = String(element.getAttribute?.('type') ?? '').toLowerCase()
  let disabled = element.disabled === true
  if (!disabled && typeof element.matches === 'function') {
    try {
      disabled = element.matches(':disabled')
    } catch {
      disabled = false
    }
  }
  if (!disabled && element.getAttribute?.('aria-disabled')?.toLowerCase() === 'true') disabled = true
  const readOnly = element.readOnly === true || element.hasAttribute?.('readonly') === true
    || element.getAttribute?.('aria-readonly')?.toLowerCase() === 'true'
  const contentEditable = element.isContentEditable === true
    || (element.getAttribute?.('contenteditable') !== null
      && element.getAttribute?.('contenteditable') !== undefined
      && element.getAttribute('contenteditable').toLowerCase() !== 'false')
  let editable
  let reason
  if (disabled) {
    editable = false
    reason = 'disabled'
  } else if (tag === 'textarea') {
    editable = !readOnly
    reason = readOnly ? 'readonly' : undefined
  } else if (tag === 'input') {
    const inputType = type === '' ? 'text' : type
    const fillable = ['text', 'search', 'url', 'tel', 'email', 'password', 'number',
      'date', 'time', 'datetime-local', 'month', 'week']
    if (!fillable.includes(inputType)) {
      editable = false
      reason = `input type ${inputType} is not fillable`
    } else if (readOnly) {
      editable = false
      reason = 'readonly'
    } else {
      editable = true
    }
  } else if (contentEditable) {
    editable = true
  } else {
    editable = false
    reason = `${tag || 'element'} is not editable`
  }
  return {
    editable,
    tag,
    ...(type === '' ? {} : { type }),
    disabled,
    readOnly,
    ...(reason === undefined ? {} : { reason }),
  }
}

/** Attribute marking the element chosen by a label target for the next action. */
export const LABEL_TARGET_ATTRIBUTE = 'data-dsh-web-run-label-target'

/**
 * Called inside the live page by Playwright's `page.evaluate`. It must be
 * self-contained: no module-scope references survive serialization.
 * @param {number|{maxControls: number, offset: number}} options - visible control window.
 * @returns {{ title: string, controls: object[] }} visible controls with refs.
 */
export function extractControlsInPage(options) {
  const { maxControls, offset = 0 } = typeof options === 'number' ? { maxControls: options } : options
  const previousLabels = document.querySelectorAll('[data-dsh-web-run-label-target]')
  for (const node of previousLabels) node.removeAttribute('data-dsh-web-run-label-target')
  const selector = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
    '[role="combobox"]', '[role="tab"]', '[contenteditable="true"]', '[onclick]',
  ].join(',')
  const controls = []
  let truncated = false
  // Persist element identity across snapshots in this page realm so a reorder
  // of identical controls is detected instead of being reported as unchanged.
  // The token scopes identities to this document generation (new on reload).
  let docToken = ''
  try {
    if (!globalThis.__dshWebRunDocToken) {
      const origin = typeof performance === 'object' && performance !== null && typeof performance.timeOrigin === 'number'
        ? performance.timeOrigin
        : Date.now()
      const random = Math.random().toString(36).slice(2, 10)
      globalThis.__dshWebRunDocToken = `${Math.round(origin * 1000)}-${random}`
    }
    docToken = String(globalThis.__dshWebRunDocToken)
  } catch {
    docToken = ''
  }
  const identity = globalThis.__dshWebRunControlIds ?? (globalThis.__dshWebRunControlIds = { ids: new WeakMap(), seq: 0 })
  const uidFor = (element) => {
    let id = identity.ids.get(element)
    if (id === undefined) {
      identity.seq += 1
      id = identity.seq
      identity.ids.set(element, id)
    }
    return `${docToken}:c${id}`
  }
  // Refs are stable element ids for this document generation and are never
  // reused after a control disappears, so a stale ref cannot silently target
  // a different control that later occupied the same position.
  let refStore = globalThis.__dshWebRunControlRefs
  if (refStore === undefined || refStore.token !== docToken) {
    refStore = { token: docToken, refs: new WeakMap(), seq: 0 }
    globalThis.__dshWebRunControlRefs = refStore
  }
  // Keep refs on other pages of the outline. cloneNode copies attributes but
  // not WeakMap identity, so discard copied or stale markers in every window.
  for (const node of document.querySelectorAll('[data-dsh-web-run-ref]')) {
    if (refStore.refs.get(node) !== Number(node.getAttribute('data-dsh-web-run-ref'))) {
      node.removeAttribute('data-dsh-web-run-ref')
    }
  }
  const refFor = (element) => {
    let ref = refStore.refs.get(element)
    if (ref === undefined) {
      refStore.seq += 1
      ref = refStore.seq
      refStore.refs.set(element, ref)
    }
    return ref
  }
  const normalizeLabel = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
  const nodeText = (node) => normalizeLabel(node?.innerText || node?.textContent || '')
  // A wrapping <label> can contain its control and all <option> text; strip
  // interactive/option descendants so the label is the form control's caption.
  const labelText = (label) => {
    if (label === null || label === undefined) return ''
    if (typeof label.cloneNode === 'function' && typeof label.querySelectorAll === 'function') {
      try {
        const clone = label.cloneNode(true)
        for (const child of Array.from(clone.querySelectorAll('input,select,textarea,button,option,optgroup,datalist,script,style'))) {
          child.remove?.()
        }
        return normalizeLabel(clone.innerText || clone.textContent || '')
      } catch {
        // Fall through to the element's own text.
      }
    }
    return nodeText(label)
  }
  let allLabels
  const labelsForId = (id) => {
    if (allLabels === undefined) {
      allLabels = typeof document.querySelectorAll === 'function'
        ? Array.from(document.querySelectorAll('label'))
        : []
    }
    return allLabels.filter(label => label.getAttribute?.('for') === id)
  }
  const labelledByText = (element) => {
    const ids = element.getAttribute('aria-labelledby')
    if (!ids) return ''
    const texts = []
    for (const id of String(ids).split(/\s+/)) {
      if (id === '') continue
      const node = typeof document.getElementById === 'function' ? document.getElementById(id) : null
      const text = nodeText(node)
      if (text !== '') texts.push(text)
    }
    return texts.join(' ')
  }
  const associatedLabelText = (element, tag) => {
    if (!['input', 'select', 'textarea', 'button'].includes(tag)) return ''
    if (element.labels !== undefined && element.labels !== null && element.labels.length > 0) {
      for (const label of Array.from(element.labels)) {
        const text = labelText(label)
        if (text !== '') return text
      }
    }
    const id = element.getAttribute('id')
    if (id) {
      for (const label of labelsForId(id)) {
        const text = labelText(label)
        if (text !== '') return text
      }
    }
    if (typeof element.closest === 'function') {
      const wrapper = element.closest('label')
      const text = labelText(wrapper)
      if (text !== '') return text
    }
    return ''
  }
  const controlLabel = (element, tag, type) => {
    const candidates = [
      element.getAttribute('aria-label'),
      labelledByText(element),
      associatedLabelText(element, tag),
      element.getAttribute('placeholder'),
      element.getAttribute('title'),
    ]
    if (tag === 'input' && ['submit', 'button', 'reset', 'image'].includes(type)) candidates.push(element.value)
    if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') {
      candidates.push(element.innerText, element.textContent)
    }
    candidates.push(element.getAttribute('alt'))
    for (const candidate of candidates) {
      const text = normalizeLabel(candidate)
      if (text !== '') return text.slice(0, 140)
    }
    return ''
  }
  let visible = 0
  for (const element of document.querySelectorAll(selector)) {
    const tag = element.tagName.toLowerCase()
    const type = (element.getAttribute('type') || '').toLowerCase()
    if (tag === 'input' && type === 'hidden') continue
    const style = window.getComputedStyle(element)
    if (!style || style.display === 'none' || style.visibility === 'hidden'
      || (style.opacity !== '' && Number(style.opacity) === 0)) continue
    const rects = element.getClientRects ? element.getClientRects() : []
    if (rects.length === 0 && typeof element.getBoundingClientRect === 'function') {
      const rect = element.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) continue
    }
    if (visible++ < offset) continue
    if (controls.length >= maxControls) {
      truncated = true
      break
    }
    const ref = refFor(element)
    if (element.getAttribute('data-dsh-web-run-ref') !== String(ref)) element.setAttribute('data-dsh-web-run-ref', String(ref))
    const label = controlLabel(element, tag, type)
    const control = { ref, tag, label, uid: uidFor(element) }
    // Use visible row text only as a hint for repeated actions, not a name
    // or identity. Never read input values or a hidden cell's textContent.
    const cell = element.closest?.('tr')?.firstElementChild
    if (cell && !cell.contains(element) && !cell.hidden && cell.getAttribute('aria-hidden') !== 'true'
      && cell.getClientRects?.().length !== 0) {
      const text = normalizeLabel(cell.innerText)
      if (text && text !== label) control.rowLabel = text.slice(0, 40)
    }
    const role = element.getAttribute('role')
    if (role) control.role = role
    if (type && ['input', 'button', 'select', 'textarea'].includes(tag)) control.type = type
    if (element.getAttribute('href')) {
      try {
        const href = new URL(element.getAttribute('href'), document.baseURI)
        if (href.protocol === 'http:' || href.protocol === 'https:') control.href = href.href.slice(0, 500)
      } catch {}
    }
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || element.isContentEditable) {
      if (type !== 'password') control.value = String(element.value ?? '').slice(0, 160)
      if (type === 'checkbox' || type === 'radio') control.checked = Boolean(element.checked)
      if (element.getAttribute('name')) control.name = element.getAttribute('name')
    }
    if (tag === 'select') {
      const options = element.options ?? (typeof element.querySelectorAll === 'function' ? element.querySelectorAll('option') : [])
      const selected = options !== undefined && options !== null && element.selectedIndex >= 0
        ? options[element.selectedIndex]
        : undefined
      if (selected !== undefined && selected !== null) {
        control.selected = normalizeLabel(selected.label || selected.textContent || '').slice(0, 140)
      }
    }
    if (element.disabled || element.getAttribute('aria-disabled')?.toLowerCase() === 'true') control.disabled = true
    controls.push(control)
  }
  let focus
  const active = typeof document.querySelector === 'function' ? document.activeElement : undefined
  const activeRef = refStore.refs.get(active)
  if (activeRef !== undefined) {
    const tag = active.tagName.toLowerCase()
    const type = (active.getAttribute('type') || '').toLowerCase()
    const label = controlLabel(active, tag, type)
    focus = { ref: activeRef, tag }
    if (type) focus.type = type
    if (label) focus.label = label
  }
  const href = typeof location === 'object' && location !== null ? String(location.href ?? '') : ''
  return { title: document.title || '', controls, truncated, readyState: document.readyState || '', docToken, href, focus }
}

/**
 * Find and mark one visible control matching a visible text label in a live
 * page. Interactive controls match first (exact text/accessible name before a
 * substring); a visible `<label>` with an associated control is the fallback.
 * For `action: "type"` only fillable controls are considered.
 * @param {{ label: string, action?: string }} args - label and requested action.
 * @returns {{ found: boolean, reason?: string }} whether a target was marked.
 */
export function findLabelTargetInPage(args) {
  const rawLabel = args !== null && typeof args === 'object' ? args.label : args
  const action = args !== null && typeof args === 'object' ? args.action : undefined
  const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  const needle = normalize(rawLabel)
  const clearMarkers = () => {
    for (const node of Array.from(document.querySelectorAll('[data-dsh-web-run-label-target]'))) {
      node.removeAttribute('data-dsh-web-run-label-target')
    }
  }
  if (needle === '') return { found: false, reason: 'empty' }
  clearMarkers()
  const selector = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
    '[role="combobox"]', '[role="tab"]', '[contenteditable="true"]', '[onclick]',
    'label',
  ].join(',')
  const isVisible = (element) => {
    if (typeof element.checkVisibility === 'function'
      && !element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
    const style = window.getComputedStyle(element)
    if (!style || style.display === 'none' || style.visibility === 'hidden'
      || (style.opacity !== '' && Number(style.opacity) === 0)) return false
    const rects = element.getClientRects ? element.getClientRects() : []
    if (rects.length === 0 && typeof element.getBoundingClientRect === 'function') {
      const rect = element.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) return false
    }
    return true
  }
  const associatedLabel = (element) => {
    const tag = element.tagName.toLowerCase()
    if (!['input', 'select', 'textarea', 'button'].includes(tag)) return null
    if (element.labels && element.labels.length > 0) return element.labels[0]
    const id = element.getAttribute('id')
    if (id) {
      for (const candidate of Array.from(document.querySelectorAll('label'))) {
        if (candidate.getAttribute('for') === id) return candidate
      }
    }
    return typeof element.closest === 'function' ? element.closest('label') : null
  }
  const labelText = (label) => {
    if (label === null || label === undefined) return ''
    if (typeof label.cloneNode === 'function' && typeof label.querySelectorAll === 'function') {
      try {
        const clone = label.cloneNode(true)
        for (const child of Array.from(clone.querySelectorAll('input,select,textarea,button,option,optgroup,datalist,script,style'))) {
          child.remove?.()
        }
        return normalize(clone.innerText || clone.textContent || '')
      } catch {
        // Fall through to the element's own text.
      }
    }
    return normalize(label.innerText || label.textContent || '')
  }
  const labelledByText = (element) => {
    const ids = element.getAttribute('aria-labelledby')
    if (!ids) return ''
    const texts = []
    for (const id of String(ids).split(/\s+/)) {
      if (id === '') continue
      const node = typeof document.getElementById === 'function' ? document.getElementById(id) : null
      const text = node === null || node === undefined ? '' : String(node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim()
      if (text !== '') texts.push(text)
    }
    return texts.join(' ')
  }
  const labelControl = (element) => {
    if (element.control) return element.control
    const forId = element.getAttribute('for')
    if (forId && typeof document.getElementById === 'function') {
      const control = document.getElementById(forId)
      if (control) return control
    }
    return typeof element.querySelector === 'function'
      ? element.querySelector('input,select,textarea,button')
      : null
  }
  const fillableTypes = new Set([
    'text', 'search', 'url', 'tel', 'email', 'password', 'number',
    'date', 'time', 'datetime-local', 'month', 'week',
  ])
  const isFillable = (element) => {
    const tag = element.tagName.toLowerCase()
    if (element.isContentEditable) return true
    if (tag === 'textarea') return true
    if (tag !== 'input') return false
    const type = (element.getAttribute('type') || 'text').toLowerCase()
    return fillableTypes.has(type)
  }
  const isDisabled = (element) => {
    if (element === null || element === undefined) return false
    if (element.disabled === true) return true
    if (element.getAttribute?.('aria-disabled')?.toLowerCase() === 'true') return true
    if (typeof element.matches === 'function') {
      try {
        if (element.matches(':disabled')) return true
      } catch {
        // Ignore selectors unsupported by the fake DOM.
      }
    }
    return false
  }
  const namesOf = (element) => {
    const names = []
    const tag = element.tagName.toLowerCase()
    const type = (element.getAttribute('type') || '').toLowerCase()
    const add = (value) => {
      const normalized = normalize(value)
      if (normalized !== '' && !names.includes(normalized)) names.push(normalized)
    }
    add(element.getAttribute('aria-label'))
    add(labelledByText(element))
    add(element.getAttribute('title'))
    if (tag === 'input') {
      add(element.getAttribute('placeholder'))
      if (['submit', 'button', 'reset', 'image'].includes(type)) add(element.value)
      add(element.getAttribute('alt'))
    }
    const text = typeof element.innerText === 'string' && element.innerText !== ''
      ? element.innerText
      : element.textContent
    if (tag !== 'select' && tag !== 'textarea' && tag !== 'input') add(text)
    const label = associatedLabel(element)
    if (label) add(labelText(label))
    return names
  }
  let disabledMatch = false
  let disabledExact = false
  let best
  for (const element of Array.from(document.querySelectorAll(selector))) {
    const tag = element.tagName.toLowerCase()
    const type = (element.getAttribute('type') || '').toLowerCase()
    if (tag === 'input' && type === 'hidden') continue
    if (tag === 'label' && labelControl(element) === null) continue
    if (!isVisible(element)) continue
    if (action === 'type' && !isFillable(element)) continue
    if (action === 'select' && tag !== 'select') continue
    const names = namesOf(element)
    if (names.length === 0) continue
    const exact = names.includes(needle)
    const partial = !exact && names.some(name => name.includes(needle))
    if (!exact && !partial) continue
    // A visible <label> whose associated control is disabled cannot perform a
    // click/type/select and Playwright would wait for actionability forever.
    const labelTargetDisabled = tag === 'label' && isDisabled(labelControl(element))
    if (isDisabled(element) || labelTargetDisabled) {
      disabledMatch = true
      if (exact) disabledExact = true
      continue
    }
    const interactive = tag !== 'label'
    const score = (exact ? 400 : 200) + (interactive ? 100 : 0)
    if (best === undefined || score > best.score) best = { element, exact, score }
  }
  // An exact but disabled "Save" is never permission to click "Save as…".
  if (best === undefined || (disabledExact && !best.exact)) {
    return { found: false, reason: disabledMatch ? 'disabled' : 'not-found' }
  }
  let target = best.element
  if (target.tagName.toLowerCase() === 'label') {
    // Prefer the associated form control when it still occupies a pointer box
    // (a visually hidden opacity-0 checkbox over its label); Playwright's
    // actionability check sees that control intercepting clicks aimed at the
    // label. A zero-size control has no box, so keep the visible label.
    const control = labelControl(target)
    if (control && !isDisabled(control)) {
      const style = window.getComputedStyle(control)
      const rects = control.getClientRects ? control.getClientRects() : []
      const rect = typeof control.getBoundingClientRect === 'function'
        ? control.getBoundingClientRect()
        : undefined
      const hasBox = rects.length > 0 || (rect !== undefined && rect.width > 0 && rect.height > 0)
      if (style && style.display !== 'none' && style.visibility !== 'hidden' && hasBox) {
        target = control
      }
    }
  }
  target.setAttribute('data-dsh-web-run-label-target', '1')
  return { found: true }
}

/**
 * Extract visible interactive controls from a live Playwright page and mark
 * them with `data-dsh-web-run-ref` attributes for subsequent actions.
 * @param {object} page - Playwright page.
 * @param {number} maxControls - maximum controls.
 * @param {number} offset - visible controls to skip, not the previous ref number.
 * @returns {Promise<{ title: string, controls: object[] }>} page state.
 */
export async function snapshotControls(page, maxControls, offset = 0) {
  if (typeof page?.evaluate !== 'function') return { title: '', controls: [] }
  const raw = await page.evaluate(extractControlsInPage, offset === 0 ? maxControls : { maxControls, offset })
  const result = raw !== null && typeof raw === 'object' ? raw : {}
  const controls = Array.isArray(result.controls) ? result.controls : []
  return {
    title: normalizeText(result.title ?? '', 200),
    controls: controls.map(control => normalizeControl(control)).filter(Boolean),
    readyState: typeof result.readyState === 'string' ? result.readyState : '',
    docToken: typeof result.docToken === 'string' ? result.docToken : '',
    href: typeof result.href === 'string' ? result.href : '',
    focus: normalizeFocus(result.focus),
    truncated: result.truncated === true,
  }
}

/** Keep only stable, bounded fields of a focused browser control. */
function normalizeFocus(focus) {
  if (focus === null || typeof focus !== 'object') return undefined
  const ref = Number(focus.ref)
  if (!Number.isInteger(ref) || ref < 1) return undefined
  const normalized = {
    ref,
    tag: normalizeText(focus.tag ?? '', 20),
  }
  if (typeof focus.type === 'string' && focus.type !== '') normalized.type = normalizeText(focus.type, 30)
  if (typeof focus.label === 'string' && focus.label !== '') normalized.label = normalizeText(focus.label, 140)
  return normalized
}

/** Keep only stable, bounded fields of a browser control. */
function normalizeControl(control) {
  if (control === null || typeof control !== 'object') return undefined
  const ref = Number(control.ref)
  if (!Number.isInteger(ref) || ref < 1) return undefined
  const normalized = {
    ref,
    tag: normalizeText(control.tag ?? '', 20),
    label: normalizeText(control.label ?? '', 140),
  }
  if (typeof control.rowLabel === 'string' && control.rowLabel !== '') normalized.rowLabel = normalizeText(redactDisplayUrl(control.rowLabel), 40)
  if (typeof control.uid === 'string' && control.uid !== '') normalized.uid = control.uid.slice(0, 64)
  if (typeof control.role === 'string' && control.role !== '') normalized.role = normalizeText(control.role, 30)
  if (typeof control.type === 'string' && control.type !== '') normalized.type = normalizeText(control.type, 30)
  if (typeof control.href === 'string' && control.href !== '') normalized.href = control.href.slice(0, 500)
  if (typeof control.value === 'string' && control.value !== '' && normalized.type !== 'password' && !(normalized.tag === 'input' && normalized.type === 'password')) {
    normalized.value = normalizeText(control.value, 160)
  }
  if (typeof control.selected === 'string' && control.selected !== '') {
    normalized.selected = normalizeText(control.selected, 140)
  }
  if (typeof control.name === 'string' && control.name !== '') normalized.name = normalizeText(control.name, 80)
  if (control.checked === true) normalized.checked = true
  if (control.disabled === true) normalized.disabled = true
  return normalized
}
