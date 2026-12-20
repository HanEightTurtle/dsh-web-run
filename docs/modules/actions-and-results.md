# `web_run` actions and result bounds

This page describes the model-facing contract of `web_run`: modes, actions, parameters, result shapes and bounds. Tool lifecycle and browser/document storage live in [architecture.md](../architecture.md).

Its `open` action has three modes:

| Mode | What happens | Allowed actions |
| --- | --- | --- |
| `http` | Impersonated anonymous HTTP fetch; the page is converted to a static Markdown document with headings and links. | `open`, `outline`, `find`, `read_range`, `close` |
| `browser` | Directly opens a live patchright Chromium page and keeps its context alive. | all actions: `open`, `outline`, `find`, `read_range`, `click`, `type`, `select`, `press`, `scroll`, `back`, `forward`, `reload`, `close` |
| `auto` | Tries fast HTTP first. Reuses `classify.js` evidence: bot challenges, SPA/JavaScript shells, or transport failures that a browser may get past open a live browser page instead. Ordinary documents stay static HTTP. | depends on the resulting document tier |

Every action accepts `response_length` (`"short"`, `"medium"` or `"long"`,
default `"short"`). It scales output budgets for that call — headings,
links/controls, open preview, find matches/snippets and `read_range`
lines/characters — without exceeding the configured ceilings. `short` keeps the
default footprint small; pass `medium` or `long` only when a short result is
insufficient.

Calling `click`, `type`, `select`, `press`, `scroll`, `back`, `forward` or `reload` on a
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
  Opening an HTTP document that extracted no readable text (0 lines) with an
  explicit `lineno` fails with a hint that the page may require JavaScript
  rendering (or be empty) and suggests `mode: "browser"` or `"auto"`.
- **`outline`** — headings with line numbers. HTTP documents list links with
  their resolved URLs (honoring `<base>` and omitting hidden links). Browser
  documents refresh the live page DOM and controls first, then list visible
  interactive controls with refs (`[1] button "Submit"`, `[2] input (text) ...`),
  including links, buttons, inputs, selects, textareas, summary and ARIA
  interactive roles. Control labels use accessible names, including associated
  `<label>` text with embedded controls/option text stripped; text and password
  input values are not reused as labels. Select controls also report the
  selected option's visible text (`value="blue" selected="Blue"`). Refs are
  stable element ids for the document generation: existing controls keep their
  ref, and removed refs are never reused by later controls, so a stale ref fails
  instead of targeting a different element. Password input values are never
  emitted. When extraction reaches `maxControls`, the controls list adds a note
  that additional visible controls may exist without refs (target them with
  `selector` or `label`, or raise `maxControls`). Visually hidden
  native controls (for example an `opacity: 0` checkbox over a styled label)
  are intentionally omitted from the outline; target them with `selector` or by
  their associated visible `label` (a `<label for=...>` or a wrapping label).
- **`find`** — `doc_id`, literal `pattern`, optional `case_sensitive` and
  `max_matches`. Returns matching line numbers, snippets centered on the match,
  per-line match counts, and total/returned counts. Matching covers both the
  stored Markdown and its unescaped visible text, so searching `web_run` finds a
  line stored as `web\_run` while searching the escaped form still works;
  reported lines and snippets always come from the stored Markdown. Snippets are
  bounded by `findContextChars` (returned snippets never exceed that ceiling); the
  number of matching lines by `maxFindMatches`.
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
  action timeout; a visible `<label>` whose associated control is disabled also
  counts as a disabled match. A resolved target that is disabled fails fast
  before the browser action runs. For `type`, label targets consider fillable
  controls only;
  for `select`, only `<select>` controls match a label target.
  Waits for navigation/DOM updates (`actionSettleMs`), then refreshes the
  document and controls.
- **`type`** — optional target (`ref`/`selector`/`label`) plus `text` and
  optional `submit: true` to press Enter afterwards. A target that is disabled
  or not editable (for example a readonly input or non-form element) fails fast
  instead of waiting for an action timeout. Without a target, typing uses the
  current focus only when the focused element is editable; otherwise the action
  fails with a hint to focus an editable control or pass a target, instead of
  reporting success for keystrokes that write nothing.
- **`select`** — a target (`ref`/`selector`/`label`) plus `text` naming the
  option to choose by visible label or value (exact match first, then
  case-insensitive). Selection is applied by option index; missing options fail
  immediately with up to eight available options listed, and a non-`<select>`
  target or disabled select is rejected. A matched option that is itself
  disabled, or inside a disabled `<optgroup>`, fails fast as a disabled option
  instead of waiting for the action timeout. Waits for page settling and reports
  the control change with both value and selected option text.
- **`press`** — `key` (for example `Enter`, `Escape`, `Tab`, `ArrowDown`) with an
  optional target.
- **`scroll`** — `direction` (`up`, `down`, `left`, `right`, `top`, `bottom`) and
  `amount` pixels (default 600). Scrolling uses explicit instant scroll behavior
  so page `scroll-behavior: smooth` cannot make the position read lag behind;
  `top`/`bottom` change only the vertical position and preserve the horizontal
  position, while `left`/`right` change only the horizontal position. `bottom`
  uses the larger of the html/body scroll heights and the client viewport
  height, and position/bounds use the layout viewport excluding scrollbars, so
  horizontal scrollbars and quirks-mode roots do not stop short or misreport
  the bottom. The position is re-read after action settling. The action result
  includes the resulting scroll position, page and viewport dimensions,
  top/bottom/left/right edge state when scrollable on that axis, and an
  explicit note when the requested axis has no scroll range.
- **`back` / `forward` / `reload`** — browser history/navigation, followed by a
  refreshed snapshot. History traversal resolves at navigation commit or as soon
  as the URL changes, and a restored document whose `readyState` is already
  `complete` skips the stale lifecycle wait, so bfcache/same-document restores
  do not block on a missing `load` event; a navigation timeout after the URL
  already changed is treated as success. `reload` uses the configured
  `waitUntil`.
- **`close`** — discards the document and closes its live browser context (if
  any).

Click, type, select, and press results include a `Focus: [ref] ...` line when
the focused interactive control changed, making keyboard navigation verifiable
without a follow-up action.

Browser actions run against the live page rather than a downloaded copy; a
click, form submission, or SPA route change is reflected in the refreshed
Markdown, headings, links and controls. To keep repeated interactions cheap, an
action that stays on the same URL reports only heading and control changes
since the previous snapshot, plus a `Content changed` line when the stored body
changed (`Heading changes`, `Control changes`, or
`Controls: unchanged` when the same refs still refer to the same elements; that
result keeps the previous refs valid instead of asking for an extra `outline`).
Refs are per-document stable element ids scoped to a document-generation token:
reordered or rebuilt controls that are still the same elements keep their ref
and a same-URL reload returns a full snapshot instead of “unchanged”; removed
refs are never reused; duplicate headings are paired by occurrence so removals
are reported. When a DOM rebuild replaces
identical controls with new nodes, unmatched additions and removals are paired
by rendered state, so an unchanged rebuild is reported as unchanged and a ref
move as a `~ [old->new]` change instead of add/remove churn. Change lists are
bounded by the effective budget and say how many changes were omitted (pointing
to `outline` with `response_length: "long"`). After a URL change or document
replacement the action returns full headings and controls within the effective
budget. Use refs from the latest outline/result and call `outline` after
DOM-changing actions to confirm current controls and refs. Same-URL action
results state that existing control refs remain valid unless removed; after a
URL change or document replacement the full snapshot states that ref numbering
is fresh for the new document. A page snapshot is bounded by `maxHtmlChars`,
`maxBodyChars` and the output limits above, and a snapshot is retried or
rejected when the URL, document-generation marker or navigation sequence
changes while the body and controls are being read. Driver URL and in-page href
are compared separately, so Chromium text-fragment directives (`#:~:text=…`)
that `location.href` omits do not look like a navigation race. When a shell-like
page has not finished rendering, the snapshot is taken after the bounded wait
and carries a hint to call `outline` to refresh it.

HTML→Markdown conversion preserves source line breaks inside `<pre>`/`<code>`
blocks, including syntax-highlighted markup that wraps each line in a block or
line-class element and `<br>` separators. Truncation notices name the configured
limit to raise (`maxResponseBytes`, `maxHtmlChars`, or `maxBodyChars`); live
browser snapshots share the `maxHtmlChars` cap, so reopening in browser mode
does not bypass it.

Challenge detection matches weak challenge phrases against visible text only,
so inline scripts/data mentioning "captcha" do not turn an ordinary page into a
challenge; strong markers/headers still apply. Challenge errors include the
matched (static) marker, and the same evidence kind/marker is written to debug
logs. Live-page render-pending hints require explicit shell evidence (app mount
marker, empty mount point, dynamic/module script or framework markup), not just
two classic scripts on a short static page.

For a browser `open` or `reload` of a page with hydration/framework evidence
(framework markers, module or dynamic scripts), the first snapshot waits a
bounded number of polls until DOM node identities are stable for two
consecutive polls, so refs returned by `open` do not immediately go stale when
hydration replaces DOM nodes. The wait is bounded by `renderSettleMs` and the
request deadline, and pages without such evidence skip it.

An `auto`-mode HTTP shell waits until the live page's visible text differs from
the HTTP shell or is no longer shell-like, using the same shell predicate as
HTTP escalation, before an unresolved-shell error is reported. The wait starts
with `renderSettleMs` and is extended while tracked fetch/xhr/document/script
activity is still pending (including a short quiet window after the last
activity), bounded by `browserTimeoutMs` and the request deadline; slow-rendering
shell pages are therefore retried within the wait instead of failing on the
first snapshot. A render-pending hint is emitted from the actual snapshot, so
content that arrives between the wait and the snapshot does not produce an
unrendered-shell warning alongside full content.
