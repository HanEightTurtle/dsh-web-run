# `web_run` actions and result bounds

Use `web_search` for discovery. `web_run` opens a URL and keeps a reusable document. All actions after `open` require its `doc_id`. Reuse that ID rather than repeating the request.

| Opening mode | Result | Available operations |
| --- | --- | --- |
| `http` | Anonymous HTTP document converted to Markdown | `open`, `outline`, `find`, `read_range`, `close` |
| `browser` | Live Chromium page | All document operations plus interaction and navigation |
| `auto` (default) | HTTP first; [escalation](../architecture.md#how-a-fetch-is-served) on a likely shell, challenge or recoverable transport failure | Depends on the resulting tier |

When interaction is known to be necessary, use `mode: "browser"` immediately. Interactive actions on a static document explain how to reopen it. They never pretend to perform actions on a downloaded copy.

Page-derived results start with an external-content warning. Document headers identify the ID, tier, status when known, final URL and title. Displayed URLs and Markdown link/image targets (including native Markdown) redact sensitive query, fragment and embedded-credential values, including bracketed or camelCase parameter names. URLs are length-bounded. Preformatted blocks retain all visible code siblings, indentation and source line breaks including syntax-highlighting wrappers and `<br>`; hidden descendants are omitted.

## Reading

`response_length` selects a page size: `short` by default, `medium` for more context, `long` for the [configured ceilings](configuration.md#configuration). Omit unused fields. A zero placeholder for an optional positive integer is treated as omitted; DSH rejects `null` and quoted numbers for integer fields before execution. Page sizes are independent of the source and storage limits: if `maxResponseBytes`, `maxHtmlChars` or `maxBodyChars` cut the document, the result names the applicable limit; reading another window cannot recover discarded source.

- **`open`**: `url`, optional `mode`, `lineno` (1-based, default 1) and `pattern`. A nonblank pattern searches from `lineno` instead of returning a preview, using the same matching rules, `case_sensitive` and `max_matches` as `find`. Otherwise a short document fitting the character budget and configured preview line ceiling is returned directly. Longer documents show their size, a numbered preview and the next read position. An out-of-range preview shows the last line instead of discarding a successful fetch. An empty HTTP page retains its ID and suggests browser mode. Without a pattern, live pages also show the first window of controls. The page stays interactive: a known selector or label works directly.
- **`find`**: literal `pattern`, optional `case_sensitive`, `max_matches` and `start` (first source line). Matches both stored Markdown and unescaped wording, so `web_run` finds `web\_run` even on lines that also contain `web_run`. Counts each source span once. Returns matching lines, snippets centered on the earliest match, per-line counts and totals from that position. `find start=…` identifies the first omitted matching line; reuse the pattern. If the first hit on a line is too deep for a default read from column zero, `open` and `find` include a separate `Context: read_range start=… char_offset=…` pointing directly at that hit.
- **`read_range`**: optional 1-based inclusive `start` and `end`, plus `char_offset` (0-based UTF-16 code-unit offset in the first stored line only). Reading continues normally on subsequent lines. Returns numbered lines, except that `long` without `end` returns Markdown without a number column for bulk reading. The header identifies the line range. A cut line gives both `start` and `char_offset`; a complete line gives the next `start`. A character budget too small to make progress produces an error rather than an empty loop.
- **`outline`**: headings with source line numbers plus HTTP links or live controls. `start` is the 1-based item position in both lists, not a source line or ref. Follow the returned cursor; the two lists advance together while both have more entries. HTTP links honor `<base>` and omit hidden anchors. Browser outlines refresh the live DOM. `maxControls` limits one extraction window, not the reachable controls. Earlier refs remain valid for the same elements after paging.
- **`close`**: discard the document and close its live page or isolated context. Other ordinary pages and pre-existing endpoint contexts are not closed. See [lifecycle](../architecture.md#document-and-browser-lifecycle).

### Search evidence

Only when the requested range has no literal hits, `open` and `find` try the same phrase across paired emphasis (including strikethrough), inline code delimiters and inline links. A `(visible text)` result shows that wording, not the underlying formatting. `use web_run` can thus match ``use `web_run` ``. Matching stays on one line, respects case settings and leaves code contents literal. This is not fuzzy search or a full Markdown renderer. Line numbers and offsets always refer to the stored original; use the supplied `find start=…` to stay in the same search mode.

For up to three matching lines, `§ Heading (L7)` gives the nearest preceding heading when useful, once per section. For a table lookup, pass the row key as `pattern`. A regular table uses one Markdown line per row, with `<br>` for line breaks inside cells. `open` and `find` show column names once per matching table when available. These are context, not extra hits. For example:

```text
Found 1 match in 1 line:
Columns (line 1): |Option|Max|Default|
L4: |timeout|600|100|
```

Wide rows shorten cells within the same snippet budget to keep separators, the matched field and both ends in view. If the columns cannot fit, a normal hit snippet takes precedence. Use `read_range` on the indicated line numbers if the heading or value is clipped. Tables with merged cells, uneven rows, nested tables or preformatted blocks retain structural tags instead of forcing values into the wrong columns.

On live pages, one exact hit for a complete first-cell key can include up to three short link/button refs, such as `[7] Edit [8] View`. They must belong to one identifiable row in the current control window. Ambiguous, incomplete or off-window associations defer to `outline`. This does not refresh the snapshot or bypass target checks.

`find` and `read_range` use the stored snapshot. If a live page still looks like a loading screen, the result repeats the `outline` refresh hint; a miss on that snapshot does not establish that the rendered page lacks the text.

For example, to locate a setting and read its surroundings:

```json
{"action":"open","url":"https://example.org/guide","pattern":"timeout"}
```

If the match is on line 72, substitute the returned ID and request only the necessary context:

```json
{"action":"read_range","doc_id":"d123abc-1","start":69,"end":76}
```

## Interaction and navigation

Target a control with one of `ref`, `selector` (CSS) or `label` (accessible text). Visible controls include links, buttons, form fields, summary, contenteditable editors and interactive ARIA roles. Names preserve word breaks between blocks and include associated labels and image alternatives, not a wrapped select's options or typed input. Password values are never returned. URL redaction applies to displayed control and option fields, not to values sent to the page. Visually hidden native controls may be addressed by selector or their visible associated label. Exact matches take precedence over substrings; a disabled or inert exact match does not redirect the action to a different, partially matching control.

Hidden or inert controls and targets with neither pointer nor keyboard access are omitted before paging. A focusable target that cannot receive a click keeps its ref and shows `[press, not click]`. For example, a fully clipped jump link can still be activated explicitly with `press` and `key: "Enter"`. Such rows defer compact search refs to `outline`. The marker does not prevent `type` or `select` on suitable fields.

The control window counts individual targets before grouping. Identical descriptions and interaction states share a line, with one ref per element in page order within the group. Quoted text beside a ref is a short hint from the first visible cell of that record when available. For example:

```text
link "Edit" -> https://example.org/records#Edit — [1] "item-1" [3] "item-2"
```

Use `ref: 3` to edit the second record. The hint is not a new control label. Use the continuation's `start`, not the last displayed ref, to page through the outline.

- **`click`**: recheck the resolved element before dispatch. Disabled targets, a label's disabled associated control and clearly absent pointer targets fail immediately. The tool does not force clicks, choose a key or retry the action.
- **`type`**: fill `text` in an editable target or type into an already focused editable control. Optional `submit: true` presses Enter. A readonly or missing focus does not count as a successful fill.
- **`select`**: set a native select using `text` as option label or value, exact first then case-insensitive. The driver matches the chosen label and value together, not the option's position. Disabled options or optgroups are rejected. A missing option reports up to eight choices. The settled snapshot must confirm the pair on the original control. A visible change row shows it once; otherwise `Selected:` reports it even outside the window. `Selection not confirmed` means the action was sent but the result could not be verified. Inspect the page before acting again.
- **`press`**: press `key` on a focusable target or, without a target, the current focus. Click, type, select and press report focus changes when available.
- **`scroll`**: `direction` is `down` (default), `up`, `left`, `right`, `top` or `bottom`; `amount` defaults to 600 pixels. Movement is instant, preserving the other axis. Results include settled position, layout viewport, dimensions and edge or no-scroll information.
- **`back` / `forward` / `reload`**: history traversal accepts committed navigation or a changed URL and does not wait for stale load events on a restored document. Reload uses `waitUntil`.

Actions report content, heading and control changes on the same page, including changes in the order of surviving controls. Use `outline` for the new order, omitted details, later asynchronous content or stale targets. Ref numbers belong to one document generation. A surviving node keeps its ref; replacing it with a copy invalidates the old ref, even during an action. On URL change or document replacement the result lists current headings and controls; use fresh refs after reload, even at the same URL. A snapshot crossing a navigation is retried or rejected before it can mix text and controls from different pages.
