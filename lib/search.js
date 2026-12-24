/** Literal search, visible-text fallback and bounded local evidence. */
import { cutLength, searchableMarkdownLine } from './document.js'

/** Count original spans once even when escaped prose and literal code coexist.
 * Fallback snippets use the projected wording, cursors always point into source. */
function lineMatches(line, { patternRegex: regex, unescape }, code, visible) {
  if (visible && (code || !/[*_`~\[]/.test(line))) return
  const view = !code && (visible || (unescape && line.includes('\\'))) ? searchableMarkdownLine(line, visible) : undefined
  const rawSpans = view && !visible ? new Map() : undefined
  let first
  let count = 0
  function collect(text, map) {
    regex.lastIndex = 0
    let match
    while ((match = regex.exec(text)) !== null) {
      const index = map ? map[match.index] : match.index
      const end = map ? map[regex.lastIndex - 1] + 1 : regex.lastIndex
      if (map && rawSpans?.get(index) === end) continue
      if (!map) rawSpans?.set(index, end)
      if (!first || index < first.index) {
        first = { index, length: end - index }
        if (visible) first.display = { text, index: match.index, length: match[0].length }
      }
      count++
    }
  }
  if (!visible) collect(line)
  if (view) collect(view.text, view.map)
  return first && { ...first, count }
}

/** The next cursor is the first omitted matching line, independent of page size.
 * Only retain the lines to be shown, even when counting thousands of matches. */
function scan(doc, query, start, visible) {
  const hits = []
  let total = 0, matchedLines = 0, next, block = 0
  for (let i = start - 1; i < doc.lines.length; i++) {
    while (doc.codeBlocks[block]?.end < i) block++
    const code = doc.codeBlocks[block]?.start <= i
    const match = lineMatches(doc.lines[i], query, code, visible)
    if (!match) continue
    total += match.count
    matchedLines++
    if (hits.length < query.limit) hits.push({ i, match, code })
    else next ??= i + 1
  }
  return { hits, total, matchedLines, next, visible }
}

/** Build a snippet centered on a match, never exceeding the character limit. */
function snippet(line, { index, length }, width) {
  if (line.length <= width) return line
  const inner = width > 2 ? width - 2 : width
  const center = index + Math.floor(length / 2)
  const desired = Math.max(0, center - Math.floor(inner / 2))
  // Rounding the left boundary back over a surrogate pair must not drop
  // the end of the hit. At the right edge there is no trailing ellipsis.
  if (width > 2 && desired + inner >= line.length) return `…${line.slice(cutLength(line, line.length - inner))}`
  const start = cutLength(line, Math.min(desired, line.length - inner))
  const end = cutLength(line, start + inner)
  const text = line.slice(start, end)
  if (!text || width <= 2) return text || '…'
  return `${start > 0 ? '…' : ''}${text}${end < line.length ? '…' : ''}`
}

function clipped(text, width) {
  return text.length <= width ? text : text.slice(0, cutLength(text, width - 1)) + '…'
}

/** Recognize only regular pipe tables. Bound the backward walk to the
 * preceding hit so repeated matches in the same table cost one scan. */
function tableAt(lines, i, previous) {
  if (!lines[i].startsWith('|')) return
  let top = i
  while (top > 0 && top > (previous?.i ?? -1) && lines[top - 1].startsWith('|')) top--
  if (top === previous?.i) return previous.table
  // A header can itself match. Keep its table so later rows still fit by column.
  if (!/^\|(?: *:?-{3,}:? *\|)+$/.test(lines[top + 1])) return
  return { top, columns: lines[top + 1].split('|').length - 2 }
}

/** Keep separators aligned and spend spare room on longer cells only after
 * reserving the actual hit. If that can't fit, keep the ordinary snippet. */
function fitRow(line, columns, width, match) {
  if (line.length <= width) return line
  if (!line.endsWith('|') || 2 * columns + 1 > width) return
  const cells = line.slice(1, -1).split(/(?<!\\)\|/)
  if (cells.length !== columns) return
  let offset = 1, target = -1, local
  const sizes = cells.map((cell, index) => {
    const start = offset
    offset += cell.length + 1
    if (match && match.index >= start && match.index + match.length < offset) {
      target = index
      local = { index: match.index - start, length: match.length }
      return Math.min(cell.length, match.length + 2)
    }
    return Math.min(cell.length, 1)
  })
  let spare = width - columns - 1 - sizes.reduce((sum, size) => sum + size, 0)
  if (spare < 0 || (match && target < 0)) return
  // Keys and terminal values are often the only two needed fields. A large
  // number of equally verbose middle columns must not drown out both ends.
  const edgeBudget = Math.min(Math.floor(width / 4), Math.floor(spare / 2))
  for (const i of [0, cells.length - 1]) {
    const extra = Math.min(cells[i].length - sizes[i], edgeBudget)
    sizes[i] += extra
    spare -= extra
  }
  const order = cells.map((_, i) => i).sort((a, b) => cells[a].length - sizes[a] - (cells[b].length - sizes[b]))
  for (const [n, i] of order.entries()) {
    const extra = Math.min(cells[i].length - sizes[i], Math.floor(spare / (columns - n)))
    sizes[i] += extra
    spare -= extra
  }
  return '|' + cells.map((cell, i) => i === target ? snippet(cell, local, sizes[i]) : clipped(cell, sizes[i])).join('|') + '|'
}

/** Refs come only from a single, complete record in the current live window.
 * A row hint alone is never a target. The normal action path checks each ref. */
function rowActions(doc, hit, limit) {
  if (!hit?.table || hit.i <= hit.table.top + 1 || doc.truncated || hit.match.index !== 1) return
  const line = doc.lines[hit.i]
  const key = line.slice(1, 1 + hit.match.length)
  if (!line.startsWith(`|${key}|`) || key.includes('|')) return
  const row = doc.controls.filter(c => c.rowLabel === key)
  if (!row.length || row.length > 3 || !row[0].rowUid) return
  if ((doc.controlOffset && row[0] === doc.controls[0]) || (doc.controlsTruncated && row.at(-1) === doc.controls.at(-1))) return
  const labels = new Set()
  for (const c of row) {
    if (c.rowUid !== row[0].rowUid || doc.controls.indexOf(c) >= limit || c.disabled || c.keyboardOnly
      || !['a', 'button'].includes(c.tag) || !c.label || c.label.length > 24 || /[\[\]]/.test(c.label)
      || !line.includes(c.label) || labels.has(c.label.toLowerCase())) return
    labels.add(c.label.toLowerCase())
  }
  return row.map(c => `[${c.ref}] ${c.label}`).join(' ')
}

export function findMatches(doc, query, budgets, start) {
  if (!Number.isInteger(start) || start < 1) throw new Error('start must be a positive line number')
  const exact = scan(doc, query, start, false)
  const { hits, total, matchedLines, next, visible } = exact.total ? exact : scan(doc, query, start, true)
  const from = start === 1 ? '' : ` from line ${start}`
  const output = [total
    ? `Found ${total} match${total === 1 ? '' : 'es'} in ${matchedLines} line${matchedLines === 1 ? '' : 's'}${from}${visible ? ' (visible text)' : ''}:`
    : `No matches${from}.`]
  const width = budgets.findContextChars
  let previous
  for (const hit of hits) {
    const { i, match, code } = hit
    const line = doc.lines[i]
    const table = code ? undefined : tableAt(doc.lines, i, previous)
    hit.table = table
    if (table && i > table.top + 1 && previous?.table !== table && /[^|\s]/.test(doc.lines[table.top])) {
      const header = doc.lines[table.top]
      output.push(`Columns (line ${table.top + 1}): ${fitRow(header, table.columns, width) ?? clipped(header, width)}`)
    } else if (!table && matchedLines <= 3 && !line.startsWith('|')) {
      const heading = doc.headings.findLast(h => h.line <= i + 1)
      if (heading && heading.line <= i && heading.line > (previous?.i ?? -1) + 1 && heading.text !== doc.title) {
        output.push(`§ ${clipped(heading.text, Math.min(60, width))} (L${heading.line})`)
      }
    }
    const text = match.display ? snippet(match.display.text, match.display, width)
      : (table && fitRow(line, table.columns, width, match)) ?? snippet(line, match, width)
    output.push(`L${i + 1}: ${text}${match.count > 1 ? ` (${match.count} matches)` : ''}`)
    const available = budgets.shortRangeChars - `${i + 1}: `.length
    if (match.index && line.length > width && line.length > available && match.index + match.length > cutLength(line, available - 1)) {
      output.push(`Context: read_range start=${i + 1} char_offset=${cutLength(line, match.index)}`)
    }
    previous = hit
  }
  if (next !== undefined) {
    const remaining = matchedLines - hits.length
    output.push(`${remaining} more matching line${remaining === 1 ? '' : 's'}; find start=${next}`)
  }
  if (doc.tier === 'browser' && (doc.controls.length || doc.controlOffset)) {
    const refs = start === 1 && !visible && total === 1 && rowActions(doc, hits[0], budgets.maxControls)
    output.push(refs || 'For controls: outline.')
  }
  return output.join('\n')
}
