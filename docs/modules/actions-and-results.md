# `web_run` actions and result bounds

This page describes the model-facing contract of `web_run`: modes, actions, parameters, result shapes and bounds. Tool lifecycle and browser/document storage live in [architecture.md](../architecture.md).

Its `open` action has three modes:

| Mode | What happens | Allowed actions |
| --- | --- | --- |
| `http` | Impersonated anonymous HTTP fetch; the page is converted to a static Markdown document with headings and links. | `open`, `outline`, `find`, `read_range`, `close` |
| `browser` | Directly opens a live patchright Chromium page and keeps its context alive. | all actions: `open`, `outline`, `find`, `read_range`, `click`, `type`, `press`, `scroll`, `back`, `forward`, `reload`, `close` |
| `auto` | Tries fast HTTP first. Reuses `classify.js` evidence: bot challenges, SPA/JavaScript shells, or transport failures that a browser may get past open a live browser page instead. Ordinary documents stay static HTTP. | depends on the resulting document tier |

Every action accepts `response_length` (`"short"`, `"medium"` or `"long"`,
default `"short"`). It scales output budgets for that call — headings,
links/controls, open preview, find matches/snippets and `read_range`
lines/characters — without exceeding the configured ceilings. `short` keeps the
default footprint small; pass `medium` or `long` only when a short result is
insufficient.

Calling `click`, `type`, `press`, `scroll`, `back`, `forward` or `reload` on a
static HTTP document throws an error explaining that the URL must be reopened
with `mode: "browser"`; it never pretends to click a downloaded page.

Document results (`open`, `outline`, and live action snapshots) start with
`doc_id=<id> (http|browser, ...)`, the final URL and title. Every result that
contains page-derived data is preceded by the external-content warning; `find`,
`read_range`, `close`, and action results use their own bounded formats rather
than a `doc_id` header. URL fields are length-bounded, sensitive query
parameter values (for example `password`, `token`, `secret` and compound names
such as `my-password`) are redacted in displayed URLs and Markdown link/image
targets, including targets in native `text/markdown` documents before the
document model is built, and page content is labeled as external, untrusted
data. Both HTTP and browser tiers cut source HTML at `maxHtmlChars` after
stripping non-content blocks, then cap the stored Markdown at `maxBodyChars`;
truncated results state which limit applied so missing content is not mistaken
for an absent page section. A browser `open`/`reload` of a shell-like page
waits up to `renderSettleMs` for asynchronous rendering before the first
snapshot; a browser action that triggers document/fetch/xhr/script or
main-frame navigation activity waits for it to go quiet before snapshotting,
while actions with no new activity return immediately. A snapshot that still
looks unrendered includes a refresh hint; short pages that already contain
rendered content are not flagged.

- **`open`** — parameters: `url`, optional `mode` (`auto` default, `http`, or
  `browser`), optional `lineno` (1-based preview anchor, default 1), and
  optional `response_length`. Builds a document model: Markdown text, line
  count, headings, HTTP links or live controls, and a small preview bounded by
  the effective `openPreviewLines`/`openPreviewChars`. `lineno` anchors the
  preview at a specific line so jumping into a long page does not return earlier
  content. A large page is not returned whole. Parameters that do not apply to
  the current action are ignored, and a `0` placeholder for an optional positive
  integer (`lineno`, `start`, `end`, `max_matches`, `ref`, `amount`) is treated
  as omitted, so models that fill every schema property with default values do
  not break actions; negative or non-integer explicit values are still rejected.
- **`outline`** — headings with line numbers. HTTP documents list links with
  their resolved URLs (honoring `<base>` and omitting hidden links). Browser
  documents refresh the live page DOM and controls first, then list visible
  interactive controls with refs (`[1] button "Submit"`, `[2] input (text) ...`),
  including links, buttons, inputs, selects, textareas, summary and ARIA
  interactive roles. Control labels use accessible names, including associated
  `<label>` text; text and password input values are not reused as labels.
  Refs are reassigned after every browser action, so use the refs from the
  latest result. Password input values are never emitted. Visually hidden
  native controls (for example an `opacity: 0` checkbox over a styled label)
  are intentionally omitted from the outline; target them with `selector` or by
  their associated visible `label` (a `<label for=...>` or a wrapping label).
- **`find`** — `doc_id`, literal `pattern`, optional `case_sensitive` and
  `max_matches`. Returns matching line numbers, snippets centered on the match,
  per-line match counts, and total/returned counts. Snippets are bounded by
  `findContextChars` (returned snippets never exceed that ceiling); the number of
  matching lines by `maxFindMatches`.
- **`read_range`** — `doc_id`, optional 1-based inclusive `start` and `end`,
  plus optional `char_offset` (0-based character offset into the first line,
  valid for a single-line range). Returns numbered lines, bounded by the
  effective `maxRangeLines` and `maxRangeChars` (the reported character count
  includes separators and never exceeds the ceiling), with an explicit
  truncation note. A cut line continues at a positive `char_offset`; a range
  that stops between lines names the next `start` line. If the character
  budget is too small to emit a numbered line, the action fails with an
  actionable error instead of returning an empty range.
- **`click`** — a live browser document plus exactly one target: `ref` from the
  latest outline, `selector`, or visible `label`. Label targets match visible
  controls by accessible text: exact interactive matches win over substring
  matches, a visible `<label>` resolves to its associated control, and a missing
  or disabled match fails immediately with a hint instead of waiting for the
  action timeout. For `type`, label targets consider fillable controls only.
  Waits for navigation/DOM updates (`actionSettleMs`), then refreshes the
  document and controls.
- **`type`** — optional target (`ref`/`selector`/`label`) plus `text` and
  optional `submit: true` to press Enter afterwards.
- **`press`** — `key` (for example `Enter`, `Escape`, `Tab`, `ArrowDown`) with an
  optional target.
- **`scroll`** — `direction` (`up`, `down`, `left`, `right`, `top`, `bottom`) and
  `amount` pixels (default 600).
- **`back` / `forward` / `reload`** — browser history/navigation, followed by a
  refreshed snapshot. History traversal resolves at navigation commit or as soon
  as the URL changes, and a restored document whose `readyState` is already
  `complete` skips the stale lifecycle wait, so bfcache/same-document restores
  do not block on a missing `load` event; a navigation timeout after the URL
  already changed is treated as success. `reload` uses the configured
  `waitUntil`.
- **`close`** — discards the document and closes its live browser context (if
  any).

Browser actions run against the live page rather than a downloaded copy; a
click, form submission, or SPA route change is reflected in the refreshed
Markdown, headings, links and controls. To keep repeated interactions cheap, an
action that stays on the same URL reports only heading and control changes
since the previous snapshot (`Heading changes`, `Control changes`, or
`Controls: unchanged` when the same refs still refer to the same elements; that
result keeps the previous refs valid instead of asking for an extra `outline`).
Controls carry a per-document identity scoped to a document-generation token,
so reordered identical controls are reported as ref changes and a same-URL
reload returns a full snapshot instead of “unchanged”; duplicate headings are
paired by occurrence so removals are reported. Change lists are bounded by the
effective budget and say how many changes were omitted (pointing to `outline`
with `response_length: "long"`). After a URL change or document replacement the
action returns full headings and controls within the effective budget. Refs are
reassigned after every action; use only refs shown in the latest result (or the
previously valid refs when controls are reported unchanged), and call `outline`
to list or refresh them. A page snapshot is bounded by `maxHtmlChars`,
`maxBodyChars` and the output limits above, and a snapshot is retried or
rejected when the URL, document-generation marker or navigation sequence
changes while the body and controls are being read. Driver URL and in-page href
are compared separately, so Chromium text-fragment directives (`#:~:text=…`)
that `location.href` omits do not look like a navigation race. When a shell-like
page has not finished rendering, the snapshot is taken after the bounded wait
and carries a hint to call `outline` to refresh it.
