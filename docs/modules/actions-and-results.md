# `web_run` actions and result bounds

Use `web_search` for discovery. `web_run` opens a URL and keeps a reusable document. All actions after `open` require its `doc_id`. Reuse that ID rather than repeating the request.

| Opening mode | Result | Available operations |
| --- | --- | --- |
| `http` | Anonymous HTTP document converted to Markdown | `open`, `outline`, `find`, `read_range`, `close` |
| `browser` | Live Chromium page | All document operations plus interaction and navigation |
| `auto` (default) | HTTP first; [escalation](../architecture.md#how-a-fetch-is-served) on a likely shell, challenge or recoverable transport failure | Depends on the resulting tier |

When interaction is known to be necessary, use `mode: "browser"` immediately. Interactive actions on a static document explain how to reopen it. They never pretend to perform actions on a downloaded copy.

Page-derived results start with an external-content warning. Document headers identify the ID, tier, status when known, final URL and title. Displayed URLs and Markdown link/image targets (including native Markdown) redact sensitive query values. URLs are length-bounded. Preformatted code preserves source line breaks including syntax-highlighting wrappers and `<br>`.

## Reading

`response_length` selects a page size: `short` by default, `medium` for more context, `long` for the [configured ceilings](configuration.md#configuration). Omitted or irrelevant fields do not need placeholders. A zero placeholder for an optional positive integer is treated as omitted. Page sizes are independent of the source and storage limits: if `maxResponseBytes`, `maxHtmlChars` or `maxBodyChars` cut the document, the result names the applicable limit; reading another window cannot recover discarded source.

- **`open`**: `url`, optional `mode`, `lineno` (1-based, default 1) and `pattern`. A nonblank pattern returns literal hits from `lineno` instead of a preview, using the same `case_sensitive` and `max_matches` as `find`. Otherwise a short document fitting the character budget and configured preview line ceiling is returned directly. Longer documents show their size, a numbered preview and the next read position. An out-of-range preview shows the last line instead of discarding a successful fetch. An empty HTTP page retains its ID and suggests browser mode. Without a pattern, live pages also show the first window of controls. With a pattern, the result points to `outline` for available controls instead of printing them, even when no text matches. The page stays interactive: a known selector or label works directly.
- **`find`**: literal `pattern`, optional `case_sensitive`, `max_matches` and `start` (first source line). Matches stored Markdown and unescaped wording, so `web_run` finds `web\_run`. Returns matching lines, snippets centered on the first match, per-line counts and totals from that position. The next `start` is the first omitted matching line; reuse the pattern.
- **`read_range`**: optional 1-based inclusive `start` and `end`, plus `char_offset` (0-based offset into the first line only). Reading continues normally on subsequent lines. Returns numbered lines, except that `long` without `end` returns Markdown without a number column for bulk reading. The header identifies the line range. A cut line gives both `start` and `char_offset`; a complete line gives the next `start`. A character budget too small to make progress produces an error rather than an empty loop.
- **`outline`**: headings with source line numbers plus HTTP links or live controls. `start` is the 1-based item position in both lists, not a source line or ref. Follow the returned cursor; the two lists advance together while both have more entries. HTTP links honor `<base>` and omit hidden anchors. Browser outlines refresh the live DOM. `maxControls` limits one extraction window, not the reachable controls. Earlier refs remain valid for the same elements after paging.
- **`close`**: discard the document and close its live page or isolated context. Other ordinary pages and pre-existing endpoint contexts are not closed. See [lifecycle](../architecture.md#document-and-browser-lifecycle).

For a table lookup, pass the row key as `pattern`. A regular table uses one Markdown line per row, with `<br>` for line breaks inside cells. `open` and `find` show column names once per matching table when available. These are context, not extra hits. For example:

```text
Found 1 match in 1 line:
Columns (line 1): |Option|Max|Default|
L4: |timeout|600|100|
```

Use `read_range` on the indicated line numbers if the heading or value is clipped. Tables with merged cells, uneven rows, nested tables or preformatted blocks retain structural tags instead of forcing values into the wrong columns.

For example, to locate a setting and read its surroundings:

```json
{"action":"open","url":"https://example.org/guide","pattern":"timeout"}
```

If the match is on line 72, substitute the returned ID and request only the necessary context:

```json
{"action":"read_range","doc_id":"d123abc-1","start":69,"end":76}
```

## Interaction and navigation

Target a control with one of `ref`, `selector` (CSS) or `label` (accessible text). Visible controls include links, buttons, form fields, summary and interactive ARIA roles. Labels take associated text into account, not option lists or typed input as a name. Password values are never returned. Visually hidden native controls may be addressed by selector or their visible associated label. Exact matches take precedence over substrings; a disabled exact match does not redirect the action to a different, partially matching control.

The control window counts individual targets before grouping. Identical descriptions share a line, with one clickable ref per element in page order within the group. Quoted text beside a ref is a short hint from the first visible cell of that record when available. For example:

```text
link "Edit" -> https://example.org/records#Edit — [1] "item-1" [3] "item-2"
```

Use `ref: 3` to edit the second record. The hint is not a new control label. Use the continuation's `start`, not the last displayed ref, to page through the outline.

- **`click`**: click the target. Disabled targets, including a label's disabled associated control, fail before dispatch.
- **`type`**: fill `text` in an editable target or type into an already focused editable control. Optional `submit: true` presses Enter. A readonly or missing focus does not count as a successful fill.
- **`select`**: set a native select using `text` as option label or value, exact first then case-insensitive. Disabled options or optgroups are rejected. A missing option reports up to eight choices. Results show the selected label and value.
- **`press`**: press `key` on a target or current focus. Click, type, select and press report focus changes when available.
- **`scroll`**: `direction` is `down` (default), `up`, `left`, `right`, `top` or `bottom`; `amount` defaults to 600 pixels. Movement is instant, preserving the other axis. Results include settled position, layout viewport, dimensions and edge or no-scroll information.
- **`back` / `forward` / `reload`**: history traversal accepts committed navigation or a changed URL and does not wait for stale load events on a restored document. Reload uses `waitUntil`.

Actions report content, heading and control changes on the same page. Use the delta directly; use `outline` for omitted details, later asynchronous content or stale targets. Ref numbers belong to one document generation. A surviving node keeps its ref; a removed node's number is not reused. On URL change or document replacement the result lists current headings and controls; use fresh refs after reload, even at the same URL. A snapshot crossing a navigation is retried or rejected before it can mix text and controls from different pages.
