# Web run

`dsh-web-run` adds one model-facing tool, `web_run`, and disables the official
`web_fetch` tool from `@deepseek-ai/dsh-tool-web`. The official `web_search`
tool stays enabled and is the discovery step of the intended workflow:

```text
web_search → take source URLs → web_run open → outline / find / read_range (or browser actions)
```

`web_run` never implements search itself, so there is no second search stack.
The bundle patch disables the host `tool-web` fetch tool (`fetch: false`,
`search: true`), and the plugin also hides an inherited `web_fetch` tool per
agent so the shipped Web app presets lose it too; unloading the plugin restores
it. `web_search` is never touched.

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

Open **Plugins → Web run** to configure the browser backend and limits. The
page reads the running row config and saves a validated candidate through the
profile's configEditor; the plugin restarts after a save. The basic form shows
browser source (`auto`, `local`, or `endpoint`) and, when the source is `auto`,
an **Auto browser target** selector (`local` or `endpoint`) that reveals the
matching local executable path or connection protocol/endpoint fields. Source
and target fields share one draft, so switching between `auto`, `local` and
`endpoint` keeps already filled local and endpoint values without clearing the
other side. The proxy row has a **Test** button that probes reachability from
the DSH Host process, and the visible local/endpoint row has a **Test browser**
button that connects/launches the configured browser and renders a trivial probe
document. All limits and advanced fields are folded under **Advanced options**.

## `web_run` actions and result bounds

Document results (`open`, `outline`, and live action snapshots) start with
`doc_id=<id> (http|browser, ...)`, the final URL and title. Every result that
contains page-derived data is preceded by the external-content warning; `find`,
`read_range`, `close`, and action results use their own bounded formats rather
than a `doc_id` header. URL fields are length-bounded, sensitive query
parameter values (for example `password`, `token`, `secret` and compound names
such as `my-password`) are redacted in displayed URLs and Markdown link/image
targets, and page content is labeled as external, untrusted data.

- **`open`** — parameters: `url`, optional `mode` (`auto` default, `http`, or
  `browser`), optional `lineno` (1-based preview anchor, default 1), and
  optional `response_length`. Builds a document model: Markdown text, line
  count, headings, HTTP links or live controls, and a small preview bounded by
  the effective `openPreviewLines`/`openPreviewChars`. `lineno` anchors the
  preview at a specific line so jumping into a long page does not return earlier
  content. A large page is not returned whole.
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
that `location.href` omits do not look like a navigation race.

## Document and browser lifecycle

- Documents are stored per agent/session, not in the session log. They survive
  across tool calls until closed, evicted, expired, the agent is disposed, or
  the plugin unloads.
- `maxDocuments` (default 8) bounds open documents per agent; when exceeded the
  least recently used document (and its live page) is closed first.
- `documentTtlMs` (default 1,800,000 ms) discards idle documents/pages; an
  internal timer actively closes expired pages across agents, and `new open`
  sweeps expired documents before checking live capacity. `0` disables expiry.
- `maxLiveSessions` (default 4) bounds live browser pages globally. When the cap
  is reached, opening another live page fails with an actionable message; use
  `close` or reuse an open document.
- The shared browser connection stays open while any live page exists. When no
  render or live page remains, `browserIdleTimeoutMs` (default 60,000 ms; `0`
  disables) closes the connection and loopback proxy bridge. Browser disconnect,
  page/context close, popups, and agent disposal release live-session state.
- Plugin unload / agent disposal closes every live context and its browser
  connection.
- Concurrency is bounded by `maxBrowserConcurrency` (FIFO waiters) for browser
  work, including live actions and outline refreshes; one `web_run` call mutates
  its live page serially. Calls on the same document are serialized; a cancelled
  action closes its live page and waits for the underlying operation to settle.

## Destination policy

Both tiers enforce the same destination policy. By default, loopback, private,
link-local and shared/carrier-grade NAT IPv4/IPv6 ranges are rejected with
`WEB_BLOCKED_URL`, including hostnames that resolve to such addresses
(`validateFetchDestination`). Only those local/private ranges are blocked; other
non-public IANA ranges (including `198.18.0.0/15` fake-IP/benchmarking,
documentation ranges and multicast) are not blocked. IPv4 fake-IP DNS answers
in `198.18.0.0/15` from local fake-IP resolvers (Clash/Mihomo, sing-box, Surge)
therefore work, as do literal URLs in that range; because a fake-IP answer is
synthetic, routing and real-destination enforcement in such a setup depend on
the local proxy/TUN rules. IPv6 fake-IP addresses inside ULA (for example
`fc00::/18`) are still private and blocked; disable IPv6 fake-IP or enable
`allowPrivateAddresses` when needed. The check covers:

- the initial URL;
- every HTTP redirect hop;
- every browser request, including main-frame redirects and subresources:
  the local loopback bridge validates each HTTP request, CONNECT destination and
  Upgrade target before connecting; Playwright routing validates visible requests;
  redirect requests are inspected separately and the page is closed on a blocked
  destination or after five redirects, WebSocket destinations are validated,
  service workers are blocked, and popups are closed;
- a redirect hop cap of five for the HTTP tier: the sixth hop is rejected before
  it is sent. The browser tier observes redirects passively (visible Playwright
  requests) and closes the page when more than five redirect ancestors are
  reported; the local bridge validates every HTTP request destination but does
  not count redirect hops and cannot see redirects inside an HTTPS CONNECT
  tunnel. A redirect may therefore be dispatched before a passive observer can
  stop it; use a trusted network egress policy when a hard network-level cap or
  in-tunnel destination enforcement is required.

Direct DNS resolution failures fail closed. For proxied routes, the direct URL is
still checked for a private literal/resolved answer, while a local DNS failure may
be left to the trusted upstream proxy resolver. A remote browser endpoint cannot
use the loopback bridge: its routing checks are best-effort and the deployment
must provide a trusted network egress policy for it.

Set `allowPrivateAddresses: true` to permit local/intranet destinations when the
deployment intentionally browses them.

## How a fetch is served

The HTTP tier uses `impit` with a Chrome TLS/HTTP2 fingerprint and manual
redirects so every hop is revalidated and re-routed under the DSH proxy policy.
When ambient proxy variables exist but the DSH policy decides a URL is direct,
the request goes through the process-wide DSH fetch dispatcher instead. Response
bytes and characters are capped. Before HTML is parsed and capped for
conversion, comments and non-content blocks (`script`, `style`, `noscript`,
`template`, `svg`, `iframe`) are stripped so a large head or inline bundle does
not crowd out the visible body; the unstripped response (up to
`maxResponseBytes`) is still used for shell/challenge classification. The
stripper follows HTML raw-text/RCDATA container semantics (for example
`<title>`, `<textarea>`, `<iframe>`), quoted/unquoted attribute values ending in
`/`, and nested `<template>`/`<svg>` content. HTML truncation then cuts on a
safe boundary and closes open raw-text blocks. A missing `Content-Type`, unknown
charset, or unsupported media type is reported as a structured `WebError`.

`auto` uses `classify.js` on the HTTP bytes, so escalation costs no extra
request:

| Evidence | Result |
| --- | --- |
| Transport failure that is not DNS, refused/unreachable, or certificate failure | Live browser page |
| DNS failure, refused/unreachable connection, certificate error, unsupported/missing media type, unsupported charset, or declared response size above the HTTP cap | Original error with a short diagnostic; raw transport details stay in `cause` and debug logs |
| Caller cancellation or request deadline | `WEB_ABORTED` or `WEB_FETCH_TIMEOUT` |
| Challenge response (`cf-mitigated: challenge`, error status with a challenge marker, or a 200/202 soft challenge page with a strong marker or localized phrase and little visible text) | Live browser page |
| 2xx HTML below `minTextChars` with framework markup, a dynamic/module script, at least two non-analytics app scripts, or one non-analytics script with an empty app mount point | Live browser page |
| Any other response, including ordinary 404/500 pages, text and JSON | Static HTTP document |

When the browser tier fails after a challenge-page HTTP result, the call throws
a `WebError` describing the anti-bot challenge rather than returning the
challenge page as content. A shell whose rendered visible text is unchanged
from the HTTP shell is reported as an unresolved shell error; equal-length
content changes such as `Loading...` to `Sync JS` count as rendered content.

The browser tier drives a real Chromium in-process through `patchright` only
(same API as Playwright, patched against automation detection). It snapshots
and refreshes live pages with retries when a client-side redirect or reload
replaces the document mid-read, so post-load regional redirects and SPA
navigation settle to the new page instead of failing with an execution-context
error. Rendered HTML is preprocessed like HTTP HTML before `maxHtmlChars` is
applied. The browser tier gets its browser in one of two ways:

1. **An existing endpoint.** Used when `browserSource` is `endpoint`, or `auto`
   with `autoTarget: endpoint`. `browserEndpoint` or `$DSH_BROWSER_ENDPOINT` is
   used; an `auto` source falls back to a local launch when neither is set. No
   local port or protocol is probed. CDP endpoints use `connectOverCDP`;
   Playwright browser-server endpoints use `chromium.connect`. `connectMode:
   auto` picks `endpoint` for WebSocket URLs without `/devtools/`, otherwise
   CDP.
2. **A local launch.** Used when `browserSource` is `local`, or `auto` with
   `autoTarget: local`, or `auto` with no endpoint configured. It launches the
   local Chromium with `patchright`. `chromeExecutablePath` selects the binary; empty auto-detects
   an installed system Chrome/Chromium executable by file existence only,
   including per-user Windows paths under `%LOCALAPPDATA%`. `chromeChannel`
   can select a channel instead. The plugin never downloads a browser
   automatically. Defaults are headless, `chromiumSandbox: false` (for broad
   container compatibility; enabling Chromium's sandbox is recommended when the
   host supports it), an empty User-Agent (each tier keeps its own identity),
   and `--disable-blink-features=AutomationControlled`; launch arguments from
   `launchArgs` and `launchOptions.args` are merged so the AutomationControlled
   default stays.

Each live document has its own isolated browser context, so cookies and storage
never leak between documents. Downloads are disabled (`acceptDownloads: false`),
service workers are blocked (`serviceWorkers: 'block'`), popups are closed, and
WebSocket destinations are validated. The context blocks `blockResourceTypes`
(default `image`, `font`, `media`) and applies the destination policy to every
request before it is sent; blocked main-frame requests fail the open/action.

### Browser proxy routing

- A local launch or loopback CDP endpoint always points its browser context at
  the in-process loopback bridge. For each HTTP request, CONNECT tunnel and
  Upgrade the bridge validates the destination and asks the explicit `proxy`
  config or the DSH proxy policy (`proxyRouteFor`) for the route, then forwards
  directly or through the selected HTTP(S) upstream proxy. Proxy credentials are
  added by the bridge only on requests to the upstream proxy; they are never
  placed in browser context credentials and are not sent to origin sites.
- Only HTTP(S) upstream proxies (`http://` or `https://`) are supported. Explicit
  SOCKS/SOCKS5h proxies are rejected at configuration and bridge layers. Upstream
  proxy TLS certificates are always verified; `ignoreHttpsErrors` applies only to
  page target TLS.
- A remote (non-loopback) endpoint cannot reach the loopback bridge. There, a
  proxied context gets the upstream proxy plus a bypass list built from
  `NO_PROXY`; direct decisions that Chromium's bypass list cannot represent make
  the call fail rather than silently route differently. Remote endpoints with
  authenticated proxies are refused because the driver cannot isolate proxy
  credentials from site authentication prompts.
- If policy resolution fails, the call fails with `WEB_PROVIDER_ERROR` rather
  than silently connecting directly.

The browser tier verifies TLS certificates by default. `ignoreHttpsErrors` opts
in to ignoring certificate errors for pages rendered through the browser, which
weakens HTTPS verification and should be used only for trusted targets.

A navigation timeout still returns the rendered page only when a final
main-frame HTTP response arrived (not an intermediate redirect), the committed
page URL is not `about:blank`, and the document has more than a loading/empty
shell; the response's real status is kept. A navigation with no HTTP response is
reported as a browser failure rather than fabricated as HTTP 200.

## Requirements

- **DeepSeek Harness** `0.2.2-rc.5` with its `@deepseek-ai/dsh-web`,
  `@deepseek-ai/dsh-http-proxy`, `@deepseek-ai/dsh-tools` and
  `@deepseek-ai/schemastery` peers, and Node.js `>=24.9.0`.
- **A browser** for live pages or forced browser mode: either a running CDP
  endpoint or Playwright browser server, or an existing local Chrome/Chromium
  executable (configured by path or auto-detected in common system install
  locations and per-user Windows paths). Static HTTP documents never need one.
  A Playwright browser server and the bundled client should use a compatible
  Playwright version (this bundle pins the patchright/Playwright 1.62 line,
  matching DSH's bundled Playwright gateway).
- Runtime npm dependencies: `impit`, `patchright`, `turndown`,
  `@joplin/turndown-plugin-gfm`, `@mixmark-io/domino`.

## Configuration

Set fields under the `web-run` row in the profile patch. Every field has a
default.

| Field | Default | Meaning |
| --- | --- | --- |
| `browserSource` | `auto` | `auto` follows `autoTarget`; `local` forces local launch and ignores endpoint sources; `endpoint` requires an endpoint. Switching source keeps the other source fields stored for later reuse. |
| `autoTarget` | `endpoint` | Target for `browserSource: auto`: `endpoint` uses `browserEndpoint` or `$DSH_BROWSER_ENDPOINT` and falls back to local launch when neither is set; `local` forces local launch and ignores endpoint sources. |
| `browserEndpoint` | `""` | Existing browser endpoint: a CDP URL (`http://host:port`, `ws://host/devtools/browser/…`) or a Playwright browser-server URL (`ws://host:port/…`). Empty uses `$DSH_BROWSER_ENDPOINT` when source resolves to endpoint, otherwise launches locally. Stored even when source is `local` so switching back reuses it. |
| `connectMode` | `auto` | `cdp` connects with `connectOverCDP`; `endpoint` connects with `chromium.connect`; `auto` infers from the endpoint URL. |
| `chromeExecutablePath` | `""` | Local Chrome/Chromium executable path; empty auto-detects an installed browser. The plugin never downloads one. |
| `connectOptions` | `{}` | Extra options for Playwright `connect`/`connectOverCDP`. |
| `connectTimeoutMs` | `5000` | Connection timeout in milliseconds. |
| `launchOptions` | `{}` | Extra options for local `chromium.launch`; `launchOptions.args` is merged after derived args. |
| `launchArgs` | `[]` | Additional Chromium launch arguments; the AutomationControlled default is always kept. |
| `headless` | `true` | Whether a local launch is headless. |
| `chromiumSandbox` | `false` | Enable Chromium sandbox for local launches; requires host support and weakens isolation when off. |
| `chromeChannel` | `""` | Local launch channel, e.g. `chrome` or `chromium`. |
| `waitUntil` | `load` | Navigation condition: `load`, `domcontentloaded`, `networkidle` or `commit`. |
| `browserTimeoutMs` | `15000` | Navigation/action timeout in milliseconds. |
| `maxResponseBytes` | `5000000` | HTTP body byte cap. |
| `maxBodyChars` | `100000` | Decoded body and stored document character cap; non-content HTML blocks are stripped before an HTML cap is applied for conversion. |
| `maxHtmlChars` | `400000` | Rendered HTML character cap processed from the browser tier, applied after non-content blocks are stripped. |
| `minTextChars` | `300` | Visible-text threshold for the JavaScript-shell check. |
| `userAgent` | `""` | User-Agent for both tiers; empty keeps each tier's own identity. |
| `ignoreHttpsErrors` | `false` | Ignore TLS certificate errors in the browser tier. |
| `proxy` | `""` | Explicit HTTP(S) proxy URL (`http://` or `https://`); empty follows the DSH proxy policy. SOCKS proxies are rejected. |
| `requestTimeoutMs` | `30000` | Overall safety deadline for one `web_run` call; also the tool-call timeout budget. |
| `allowPrivateAddresses` | `false` | Permit loopback, private, link-local and shared/CGNAT destinations. |
| `maxBrowserConcurrency` | `2` | Maximum concurrent browser renders; extra work waits FIFO. |
| `browserIdleTimeoutMs` | `60000` | Idle milliseconds before closing the shared browser when no live page is open; `0` disables. |
| `blockResourceTypes` | `["image","font","media"]` | Playwright resource types aborted in the browser tier. |
| `maxLiveSessions` | `4` | Maximum live browser pages globally. |
| `maxDocuments` | `8` | Maximum open documents per agent/session; LRU evicted. |
| `documentTtlMs` | `1800000` | Idle expiry for documents and live pages; `0` disables. |
| `actionSettleMs` | `250` | Wait after a browser interaction before snapshotting. |
| `maxOutlineItems` | `40` | Ceiling for outline headings per result; scaled by `response_length` (short 10, medium 24). |
| `maxControls` | `30` | Ceiling for browser controls extracted and assigned refs per snapshot; displayed controls are scaled by `response_length` (short 15, medium 20). Use `outline` with `response_length: "long"` to show more. |
| `maxLinks` | `30` | Ceiling for HTTP links shown in outline; scaled by `response_length` (short 8, medium 18). |
| `maxFindMatches` | `20` | Ceiling for matching lines returned by `find`; scaled by `response_length` (short 10, medium 15). |
| `findContextChars` | `100` | Ceiling for characters per `find` snippet; scaled by `response_length` (short 75, medium 90). |
| `maxRangeLines` | `120` | Ceiling for lines returned by `read_range`; scaled by `response_length` (short 30, medium 60). |
| `maxRangeChars` | `8000` | Ceiling for characters returned by `read_range`; scaled by `response_length` (short 2000, medium 4500). |
| `openPreviewLines` | `12` | Ceiling for preview lines in an `open` result; scaled by `response_length` (short 6, medium 10). |
| `openPreviewChars` | `1200` | Ceiling for preview characters in an `open` result; scaled by `response_length` (short 600, medium 1000). |

Timeout fields require integer milliseconds in their valid ranges; positive
limits require positive integers. `launchOptions.timeout` is also checked when
present. The tool-call timeout policy still applies to the registered tool.
Example browser connection settings:

```yaml
- id: web-run
  name: dsh-web-run
  config:
    browserEndpoint: 'ws://127.0.0.1:3000/playwright'
    connectMode: endpoint
    connectOptions:
      headers: { Authorization: 'Bearer <token>' }
    # Or a CDP endpoint:
    # browserEndpoint: 'http://127.0.0.1:9222'
    # connectMode: cdp
```

Playwright browser servers use `connectMode: endpoint` (`chromium.connect`); CDP
endpoints use `connectMode: cdp` (`connectOverCDP`). `connectMode: auto` infers
the protocol from the endpoint URL.

The bundle patch disables the official fetch tool while keeping search:

```yaml
- id: tool-web
  name: '@deepseek-ai/dsh-tool-web'
  config:
    search: true
    fetch: false
    searchTimeoutMs: 60000
```

## Limitations

- `web_run` has no `search` action by design; use the official `web_search`.
- No screenshot/image action is implemented; results are text and bounded
  document state.
- An endpoint started by someone else is only as stealthy as that browser.
  `patchright` only patches a browser it launches; use a stealth Chromium image
  or a stealth browser behind the endpoint when that matters.
- A browserless/Chromium image does not solve Cloudflare interactive challenges
  by itself. A page that remains behind a challenge is reported as an error
  instead of being returned as if it were content.
- Ref-based browser targets are tied to the latest snapshot; after a navigation
  or DOM-changing action, call `outline` (or use the refreshed refs returned by
  the action) before clicking another element.
- **Remote browser routing is best-effort.** A browser on another machine or
  container cannot reach the loopback bridge. The context gets at most one
  unauthenticated HTTP(S) proxy and a Chromium bypass list; redirects and
  subresources cannot be validated at the local connection layer. Use a trusted
  network egress policy with remote endpoints; authenticated proxies are refused
  for remote endpoints.
- **Local browser sandbox is off by default.** `chromiumSandbox: false` keeps
  container compatibility; untrusted pages should run with sandboxing enabled
  where supported, or in an isolated remote browser.
- **Interactive browser actions can mutate site state.** `web_run` uses the
  same tool permissions as other tools; deployments that need read-only
  browsing should restrict the tool or require approval. Service workers are
  blocked, and popups are closed, which may break some sites.
- **Rendered DOM is serialized before caps apply.** `maxHtmlChars` and
  `maxBodyChars` truncate after `page.content()` and non-content stripping, so a
  very large DOM can still consume memory before truncation. Browser downloads
  are disabled.
- **The destination check is done before transport and on each browser/HTTP
  hop; it does not pin the DNS answer used by the transport against a later
  DNS rebind.** For strict SSRF isolation combine this policy with network
  egress controls. For a proxied route, final name resolution is delegated to
  the trusted upstream proxy; a local DNS failure is fail-closed only for
  direct routes. Non-local reserved ranges are allowed; with a fake-IP resolver
  the egress rules of the local proxy/TUN decide the actual destination.
- Document state is derived in memory, not in the session log; after a DSH
  restart or plugin reload, old `doc_id`s are gone and the model must reopen the
  URL.

## Tests

`npm run check` runs syntax checks plus the manifest/locale/icon checker.
`npm test` runs policy, local HTTP, settings and fake-driver suites covering
destination blocking and fail-closed DNS, response limits, redirects and
per-hop proxy resolution, shell/challenge detection, cancellation/timeouts,
live-session reservations and cleanup, active document TTL expiry, proxy bridge
routing and credential isolation, TLS defaults, navigation timeout retention,
browser lifecycle, live page interactions (including scroll, outline refresh,
challenge detection, label-target matching, diagnostic redaction,
displayed-URL/password-label redaction, associated control labels and
`aria-labelledby` matching, snapshot retry/coherence across client-side
navigation, delta action output with duplicate headings, reordered identical
controls and bounded change lists, `response_length` budget scaling and
small-ceiling handling, `open` line-anchored preview with pre-commit
validation, rejected-refresh non-commit and ref invalidation, non-content HTML
stripping with raw-text/RCDATA/template semantics, capacity-error diagnostics,
long-line and exact character-budget continuation, document store bounds,
HTTP-vs-browser mode rules, settings load/save, dynamic `web_fetch` hiding, and
tool registration. Real Chromium coverage remains an opt-in smoke test
(`BROWSER_TEST_ENDPOINT`).

Set `BROWSER_TEST_ENDPOINT` to include the real-browser smoke test, for
example
`BROWSER_TEST_ENDPOINT=http://127.0.0.1:9222 npm test` or
`BROWSER_TEST_ENDPOINT=ws://127.0.0.1:3000/chromium/playwright npm test`. The
smoke test checks SPA escalation, live controls, clicking a real page, and
proxying a browser script through a local fixture proxy. With no endpoint set,
the suite reports this test as skipped.
