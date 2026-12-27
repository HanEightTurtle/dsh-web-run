/**
 * HTML/text to a bounded, searchable document model. The same HTML→Markdown
 * conversion serves the HTTP tier and live browser snapshots so line numbers,
 * `find` and `read_range` behave consistently in both modes.
 * @module dsh-web-run/lib/document
 */

import TurndownService from 'turndown'
import { strikethrough, taskListItems } from '@joplin/turndown-plugin-gfm'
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
turndown.use([strikethrough, taskListItems])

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
function preformattedBlock(root) {
  let out = ''
  let language
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (node.nodeType === 3) {
      out += node.data ?? ''
      return
    }
    if (node.nodeType !== 1) return
    const tag = String(node.nodeName ?? '').toLowerCase()
    if (tag === 'code') language ??= /language-(\S+)/.exec(node.className)?.[1]
    if (tag === 'br') {
      out += '\n'
      return
    }
    const block = isPreBlockElement(node)
    if (block && out !== '' && !out.endsWith('\n')) out += '\n'
    const before = out.length
    const children = Array.from(node.childNodes).filter(child => child.nodeType !== 1 || !isNonContentElement(child))
    const hasLineWrappers = children.some(child => child.nodeType === 1 && isPreBlockElement(child))
    for (const child of children) {
      // Ignore markup padding between line wrappers, not indentation after <br>.
      if (hasLineWrappers && child.nodeType === 3 && /^\s*$/.test(child.data)) continue
      walk(child)
    }
    if (block && (out.length === before || !out.endsWith('\n'))) out += '\n'
  }
  walk(root)
  language ??= /language-(\S+)/.exec(root.className)?.[1]
    ?? /highlight-(?:text|source)-([a-z0-9]+)/.exec(root.parentElement?.className)?.[1] ?? ''
  return { code: out.replace(/\r\n?/g, '\n'), language }
}

turndown.addRule('preformattedBlock', {
  filter: 'pre',
  replacement(content, node) {
    // Read the whole pre, including text between code nodes. The GFM GitHub
    // wrapper rule would replace this result with unfiltered textContent.
    const { code, language } = preformattedBlock(node)
    if (!code) return ''
    let fenceSize = 3
    for (const [, run] of code.matchAll(/^ {0,3}(`{3,})/gm)) fenceSize = Math.max(fenceSize, run.length + 1)
    const fence = '`'.repeat(fenceSize)
    return `\n\n${fence}${language}\n${code.replace(/\n$/, '')}\n${fence}\n\n`
  },
})

function isNonContentElement(node) {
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
}

turndown.addRule('removeNonVisibleContent', {
  filter: isNonContentElement,
  replacement: () => '',
})

/** Test a single character or a whole query for Markdown-escapable punctuation. */
export const MARKDOWN_ESCAPABLE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/

/** Cursors count UTF-16 code units; don't strand half an emoji in either window. */
export function cutLength(text, budget) {
  if (budget <= 0) return 0
  return text.codePointAt(budget - 1) > 0xffff ? budget - 1 : budget
}

/** Map a search view back to stored UTF-16 positions. Only the fallback
 * hides paired inline markup and link targets. Code contents are literal;
 * the table renderer escapes pipes even inside code spans. */
export function searchableMarkdownLine(line, visible = false) {
  const skip = new Map()
  const emphasis = new Map()
  const brackets = visible && line.includes('](') ? matchingBrackets(line) : undefined
  const table = line.startsWith('|') && line.endsWith('|')
  for (let i = 0; i < line.length; i++) {
    if (skip.has(i)) {
      i = skip.get(i) - 1
    } else if (line[i] === '\\' && MARKDOWN_ESCAPABLE.test(line[i + 1])) {
      skip.set(i, i + 1)
      i++
    } else if (line[i] === '`') {
      let start = i + 1
      while (line[start] === '`') start++
      const size = start - i
      const end = line.indexOf(line.slice(i, start), start)
      if (end < 0) {
        i = start - 1
        continue
      }
      if (visible) {
        skip.set(i, start)
        skip.set(end, end + size)
      }
      if (table) {
        for (let j = start; j < end; j++) if (line[j] === '\\' && line[j + 1] === '|') skip.set(j, j + 1)
      }
      i = end + size - 1
    } else if (brackets?.has(i) && line[i - 1] !== '!') {
      const close = brackets.get(i)
      if (line[close + 1] !== '(') continue
      const target = parseInlineDestination(line, close + 1)
      if (!target) continue
      skip.set(i, i + 1)
      skip.set(close, target.closeIndex + 1)
    } else if (visible && (line[i] === '*' || line[i] === '_' || line[i] === '~')) {
      let end = i + 1
      while (line[end] === line[i]) end++
      const marker = line.slice(i, end)
      const tildes = line[i] === '~'
      const insideWord = !tildes && line[i] === '_' && /\w/.test(line[i - 1] ?? '') && /\w/.test(line[end] ?? '')
      if (!insideWord && (tildes ? marker.length === 2 : marker.length <= 3)) {
        if (emphasis.has(marker) && !/\s/.test(line[i - 1])) {
          const open = emphasis.get(marker)
          skip.set(open, open + marker.length)
          skip.set(i, end)
          emphasis.delete(marker)
        } else if (!/\s/.test(line[end])) emphasis.set(marker, i)
      }
      i = end - 1
    }
  }
  if (!skip.size) return undefined
  let text = ''
  const map = []
  for (let i = 0; i < line.length;) {
    if (skip.has(i)) i = skip.get(i)
    else {
      map.push(i)
      text += line[i++]
    }
  }
  return { text, map }
}

/** Collapse whitespace and trim a label to a bounded length. */
export function normalizeText(text, maxLength = 200) {
  const collapsed = String(text ?? '').replace(/\s+/g, ' ').trim()
  return collapsed.length > maxLength ? `${collapsed.slice(0, cutLength(collapsed, maxLength - 1))}…` : collapsed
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
    const name = html.slice(nameStart, cursor).toLowerCase()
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

/** Normalize prose and derive 1-based headings without folding whitespace in code. */
export function analyzeContent(content) {
  const source = String(content ?? '').replace(/\r\n?/g, '\n').trim()
  const lines = []
  const headings = []
  const codeBlocks = []
  let fence
  for (let line of source === '' ? [] : source.split('\n')) {
    if (!fence) {
      line = line.replace(/\u00a0/g, ' ').trimEnd()
      if (!line && lines.at(-1) === '' && lines.at(-2) === '') continue
    }
    lines.push(line)
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]
      if (fence === undefined) {
        fence = { char: marker[0], length: marker.length }
        codeBlocks.push({ start: lines.length - 1, end: Infinity })
      } else if (marker[0] === fence.char && marker.length >= fence.length && fenceMatch[2].trim() === '') {
        codeBlocks.at(-1).end = lines.length - 1
        fence = undefined
      }
      continue
    }
    if (fence !== undefined) continue
    const match = /^(#{1,6})\s+(.+?)(?:\s#+)?$/.exec(line)
    if (!match) continue
    const text = normalizeText(match[2], 200)
    if (text !== '') headings.push({ level: match[1].length, text, line: lines.length })
  }
  return { markdown: lines.join('\n'), lines, headings, codeBlocks }
}

/** Whether an element or an ancestor is visually hidden. */
function isHiddenElement(element) {
  for (let node = element; node !== null && node !== undefined; node = node.parentElement) {
    if (isNonContentElement(node)) return true
  }
  return false
}

/** Extract bounded title, links and Markdown from an HTML document. */
export function parseHtmlDocument(html, baseUrl) {
  let title = ''
  const links = []
  let body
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
    body = document.body ?? document.documentElement
  } catch {
    // Fall back to converting the raw HTML when DOM construction fails.
  }
  let markdown
  try {
    // Parsing serialized HTML a second time would remove another leading newline from <pre>.
    markdown = exceedsConversionDepth(body?.innerHTML ?? html)
      ? '[HTML content omitted: unable to convert safely.]'
      : turndown.turndown(body ?? html)
  } catch {
    markdown = '[HTML content omitted: unable to convert safely.]'
  }
  const analyzed = analyzeContent(markdown)
  return {
    title: title === '' ? defaultTitle(baseUrl) : title,
    ...analyzed,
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
    ...analyzed,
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
    '[role="combobox"]', '[role="tab"]', '[role="menuitem"]', '[role="menuitemcheckbox"]',
    '[role="menuitemradio"]', '[role="option"]', '[role="switch"]', '[role="slider"]',
    '[role="spinbutton"]', '[role="searchbox"]', '[role="textbox"]', '[role="treeitem"]',
    '[contenteditable=""]', '[contenteditable="true"]', '[contenteditable="plaintext-only"]',
    '[onclick]',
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
 * Playwright serializes just the callback. Use one page-local implementation
 * for a control window, a label lookup, an element handle, or focus
 * (no argument). No injected helpers or cached decisions between evaluations.
 */
export function extractControlsInPage(input) {
  function inert(element) {
    return element.closest?.('[inert]') != null
  }

  function disabled(element) {
    return element.disabled === true || element.matches?.(':disabled') === true
      || element.getAttribute('aria-disabled')?.toLowerCase() === 'true' || inert(element)
  }

  function fillable(element, tag, type) {
    return tag === 'textarea' || editableContent(element)
      || (tag === 'input' && ['', 'text', 'search', 'url', 'tel', 'email', 'password', 'number',
        'date', 'time', 'datetime-local', 'month', 'week'].includes(type))
  }

  function editableContent(element) {
    const declared = element.getAttribute?.('contenteditable')
    if (declared !== null && declared !== undefined) {
      const value = String(declared).toLowerCase()
      if (value === 'false') return false
      if (value === '' || value === 'true' || value === 'plaintext-only') return true
    }
    return element.isContentEditable === true
  }

  function labelControl(label) {
    if (label.control !== undefined) return label.control
    const id = label.getAttribute('for')
    return id ? document.getElementById?.(id) : label.querySelector?.('input,select,textarea,button')
  }

  function clipped(style) {
    // Only recognize empty shapes. A partial clip can still accept clicks.
    if (style.position === 'absolute' || style.position === 'fixed') {
      const rect = /^rect\(([^)]+)\)$/.exec(style.clip)
      if (rect) {
        const [top, right, bottom, left] = rect[1].split(/[,\s]+/).map(parseFloat)
        if (right <= left || bottom <= top) return true
      }
    }
    const inset = /^inset\(([^)]+)\)$/.exec(style.clipPath)
    if (!inset) return false
    const values = inset[1].trim().split(/\s+/)
    if (!values.every(v => v === '0' || v === '0px' || v.endsWith('%'))) return false
    const [top, right = top, bottom = top, left = right] = values.map(parseFloat)
    return top + bottom >= 100 || left + right >= 100
  }

  function outsideScrollRange(element, style, rect) {
    if (!rect || !['absolute', 'fixed'].includes(style.position)) return false
    // Don't reject below-fold elements, scrolled-away content or nested scrollers.
    const root = document.documentElement
    const parent = element.offsetParent
    if (parent && parent !== document.body && parent !== root) return false
    if (style.position === 'fixed') {
      return !parent && (rect.right <= 0 || rect.bottom <= 0
        || rect.left >= window.innerWidth || rect.top >= window.innerHeight)
    }
    return rect.bottom + window.scrollY <= 0
      || (rect.right + window.scrollX <= 0 && style.direction !== 'rtl' && window.getComputedStyle(root).direction !== 'rtl')
  }

  // A child may opt back into pointer events. Avoid scanning arbitrary subtrees
  // in full: if uncertain, leave actionability to the browser driver.
  function pointerDisabled(element) {
    if (element.shadowRoot) return false
    if (!element.firstElementChild) return true
    const descendants = element.getElementsByTagName('*')
    for (let i = 0; descendants[i]; i++) {
      const child = descendants[i]
      if (i >= 32 || child.shadowRoot || window.getComputedStyle(child).pointerEvents !== 'none') return false
    }
    return true
  }

  function access(element, tag, type) {
    const style = window.getComputedStyle(element)
    if ((tag === 'input' && type === 'hidden')
      || style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility)
      || element.checkVisibility?.({ checkVisibilityCSS: true }) === false) {
      return { blocked: 'hidden' }
    }
    const rect = element.getBoundingClientRect?.()
    // tabIndex === -1 also describes non-focusable elements with an invalid attribute.
    const focusable = element.tabIndex >= 0 || /^[+-]?\d+$/.test(element.getAttribute('tabindex')?.trim()) || editableContent(element)
      || ['button', 'input', 'textarea', 'select', 'summary'].includes(tag) || (tag === 'a' && element.hasAttribute('href'))
    let blocked
    if (clipped(style)) blocked = 'fully clipped'
    else if (outsideScrollRange(element, style, rect)) blocked = 'outside scroll range'
    else if (rect && (rect.width === 0 || rect.height === 0) && !element.childElementCount) blocked = 'empty box'
    else if (style.pointerEvents === 'none' && pointerDisabled(element)) blocked = 'pointer-events: none'
    // Transparent native inputs may sit *over* a visible label and receive
    // its clicks. Opacity alone isn't a reason to reject an explicit target.
    const transparent = style.opacity !== '' && Number(style.opacity) === 0
    return { listed: !transparent || (blocked && focusable), focusable, blocked }
  }

  if (input === undefined || input.nodeType === 1) {
    const element = input ?? document.activeElement
    if (!element || (input === undefined && (element === document.body || element === document.documentElement))) {
      return { editable: false, reason: 'no focused editable control' }
    }
    const tag = element.tagName.toLowerCase()
    const type = (element.getAttribute('type') || '').toLowerCase()
    const associated = tag === 'label' && labelControl(element)
    if (disabled(element) || (associated && disabled(associated))) return { disabled: true, reason: 'disabled' }
    const readOnly = element.readOnly || element.hasAttribute('readonly') || element.getAttribute('aria-readonly')?.toLowerCase() === 'true'
    const editable = !readOnly && fillable(element, tag, type)
    const reason = readOnly ? 'readonly' : tag === 'input' ? `input type ${type} is not fillable` : `${tag} is not editable`
    return { tag, editable, reason: editable ? undefined : reason, ...access(element, tag, type) }
  }

  const selector = [
    'a[href]', 'button', 'input', 'select', 'textarea', 'summary',
    '[role="button"]', '[role="link"]', '[role="checkbox"]', '[role="radio"]',
    '[role="combobox"]', '[role="tab"]', '[role="menuitem"]', '[role="menuitemcheckbox"]',
    '[role="menuitemradio"]', '[role="option"]', '[role="switch"]', '[role="slider"]',
    '[role="spinbutton"]', '[role="searchbox"]', '[role="textbox"]', '[role="treeitem"]',
    '[contenteditable=""]', '[contenteditable="true"]', '[contenteditable="plaintext-only"]',
    '[onclick]',
  ].join(',')
  const normalizeLabel = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
  // innerText omits image names and includes option text in wrapping labels.
  const hidden = 'script,style,[hidden],[aria-hidden="true"]'
  const labelText = (label, caption = true) => {
    const omit = caption ? `input,select,textarea,button,option,optgroup,datalist,${hidden}` : hidden
    if (!label?.firstElementChild || !label.querySelector(`img[alt],${omit}`)) {
      return normalizeLabel(label?.innerText ?? label?.textContent)
    }
    const parts = []
    const visit = (parent) => {
      for (const child of parent.childNodes) {
        if (child.nodeType === 3) parts.push(child.data)
        else if (child.nodeType === 1 && !child.matches(omit)) {
          const style = window.getComputedStyle(child)
          if (style.display === 'none' || ['hidden', 'collapse'].includes(style.visibility)) continue
          if (child.tagName === 'IMG' && child.alt) parts.push(` ${child.alt} `)
          else if (child.tagName === 'BR') parts.push(' ')
          else {
            const block = style.display && style.display !== 'contents' && !style.display.startsWith('inline')
            if (block) parts.push(' ')
            visit(child)
            if (block) parts.push(' ')
          }
        }
      }
    }
    visit(label)
    return normalizeLabel(parts.join(''))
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
      const text = labelText(node)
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
  const namesOf = (element, tag, type) => {
    const candidates = [
      element.getAttribute('aria-label'),
      labelledByText(element),
      associatedLabelText(element, tag),
    ]
    if (tag === 'input' && ['submit', 'button', 'reset', 'image'].includes(type)) candidates.push(element.value)
    if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') {
      candidates.push(labelText(element, tag === 'label'))
    }
    candidates.push(element.getAttribute('placeholder'))
    candidates.push(element.getAttribute('title'))
    candidates.push(element.getAttribute('alt'))
    return candidates.map(normalizeLabel).filter(Boolean)
  }
  const fieldText = (value, limit) => {
    const text = String(value ?? '').trimStart()
    // A cut before the @ would hide URL credentials from the host redactor.
    if (text.includes('@', limit) && /^(?:[a-z][a-z0-9+.-]*:)?\/\/[^/?#]*@/i.test(text)) return '[redacted]'
    return text.slice(0, limit)
  }
  const controlLabel = (element, tag, type) => fieldText(namesOf(element, tag, type)[0], 140)

  if (input.label !== undefined) {
    const needle = normalizeLabel(input.label).toLowerCase()
    if (!needle) return { found: false, reason: 'empty' }
    const { action } = input
    let best, disabledMatch = false, disabledExact = false
    for (const element of document.querySelectorAll(selector + ',label')) {
      const tag = element.tagName.toLowerCase()
      const type = (element.getAttribute('type') || '').toLowerCase()
      if (action === 'type' && !fillable(element, tag, type)) continue
      if (action === 'select' && tag !== 'select') continue
      const associated = tag === 'label' && labelControl(element)
      if (tag === 'label' && !associated) continue
      const state = access(element, tag, type)
      if (!state.listed) continue
      const names = namesOf(element, tag, type).map(name => name.toLowerCase())
      const exact = names.includes(needle)
      if (!exact && !names.some(name => name.includes(needle))) continue
      if (disabled(element) || (associated && disabled(associated))) {
        disabledMatch = true
        if (exact) disabledExact = true
        continue
      }
      // Never trade an exact match for a clickable substring. Prefer a visible
      // associated label over a clipped native input for a pointer action.
      const usable = action === 'click' ? !state.blocked : action !== 'press' || state.focusable
      const score = (exact ? 4 : 0) + (usable ? 2 : 0) + (associated ? 0 : 1)
      if (!best || score > best.score) best = { element, associated, exact, score }
    }
    if (!best || (disabledExact && !best.exact)) {
      return { found: false, reason: disabledMatch ? 'disabled' : 'not-found' }
    }
    let { element, associated } = best
    if (associated) {
      const state = access(associated, associated.tagName.toLowerCase(), associated.getAttribute('type')?.toLowerCase())
      if ((action === 'press' && state.focusable) || (action === 'click' && !state.blocked)) element = associated
    }
    return element
  }

  const { maxControls, offset, selection } = input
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
  let eligible = 0
  for (const element of document.querySelectorAll(selector)) {
    // Omit inert subtrees from the outline, but keep their exact names in
    // label resolution so an inert Save can never redirect to Save as.
    if (inert(element)) continue
    const tag = element.tagName.toLowerCase()
    const type = (element.getAttribute('type') || '').toLowerCase()
    const state = access(element, tag, type)
    if (!state.listed || (state.blocked && (!state.focusable || disabled(element)))) continue
    if (eligible++ < offset) continue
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
    const row = element.closest?.('tr')
    const cell = row?.firstElementChild
    if (cell && !cell.contains(element) && !cell.hidden && cell.getAttribute('aria-hidden') !== 'true'
      && cell.getClientRects?.().length !== 0) {
      const text = normalizeLabel(cell.innerText)
      if (text && text !== label) {
        control.rowLabel = text.slice(0, 40)
        if (text.length <= 40) control.rowUid = uidFor(row)
      }
    }
    const role = element.getAttribute('role')
    if (role) control.role = role
    if (type && ['input', 'button', 'select', 'textarea'].includes(tag)) control.type = type
    if (element.getAttribute('href')) {
      try {
        const href = new URL(element.getAttribute('href'), document.baseURI)
        if (href.protocol === 'http:' || href.protocol === 'https:') control.href = fieldText(href.href, 500)
      } catch {}
    }
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || element.isContentEditable) {
      if (type !== 'password') control.value = fieldText(element.value, 160)
      if (type === 'checkbox' || type === 'radio') control.checked = Boolean(element.checked)
      if (element.getAttribute('name')) control.name = element.getAttribute('name')
    }
    if (tag === 'select') {
      const options = element.options ?? (typeof element.querySelectorAll === 'function' ? element.querySelectorAll('option') : [])
      const selected = options !== undefined && options !== null && element.selectedIndex >= 0
        ? options[element.selectedIndex]
        : undefined
      if (selected !== undefined && selected !== null) {
        control.selected = fieldText(normalizeLabel(selected.label || selected.textContent), 140)
      }
    }
    if (disabled(element)) control.disabled = true
    else if (state.blocked) control.keyboardOnly = true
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
  // Check the original node even if it is outside the controls window.
  let confirmed
  const target = selection && refStore.selectTarget?.deref()
  if (target?.isConnected && target.ownerDocument === document) {
    const options = target.selectedOptions
    if (options?.length === 1 && options[0].value === selection.value && options[0].label === selection.label) {
      confirmed = { ref: refStore.refs.get(target) }
    }
  }
  const href = typeof location === 'object' && location !== null ? String(location.href ?? '') : ''
  return { title: document.title || '', controls, truncated, readyState: document.readyState || '', docToken, href, focus, confirmed }
}

/**
 * Extract addressable controls from a live Playwright page and mark
 * them with `data-dsh-web-run-ref` attributes for subsequent actions.
 * @param {object} page - Playwright page.
 * @param {number} maxControls - maximum controls.
 * @param {number} offset - visible controls to skip, not the previous ref number.
 * @param {object} [selection] - requested label/value pair to verify after dispatch.
 * @returns {Promise<{ title: string, controls: object[] }>} page state.
 */
export async function snapshotControls(page, maxControls, offset = 0, selection) {
  if (typeof page?.evaluate !== 'function') return { title: '', controls: [] }
  const args = { maxControls, offset }
  if (selection) args.selection = selection
  const raw = await page.evaluate(extractControlsInPage, args)
  const result = raw !== null && typeof raw === 'object' ? raw : {}
  const controls = Array.isArray(result.controls) ? result.controls : []
  return {
    title: normalizeText(result.title ?? '', 200),
    controls: controls.map(control => normalizeControl(control)).filter(Boolean),
    readyState: typeof result.readyState === 'string' ? result.readyState : '',
    docToken: typeof result.docToken === 'string' ? result.docToken : '',
    href: typeof result.href === 'string' ? result.href : '',
    focus: normalizeFocus(result.focus),
    confirmed: result.confirmed,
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
  if (normalized.rowLabel && normalized.rowLabel === control.rowLabel && typeof control.rowUid === 'string') {
    normalized.rowUid = control.rowUid.slice(0, 64)
  }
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
  if (control.keyboardOnly === true) normalized.keyboardOnly = true
  return normalized
}
