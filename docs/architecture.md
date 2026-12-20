# Architecture-level description

## Plugin and DSH boundary

`dsh-web-run` adds one model-facing tool, `web_run`, and disables the official `web_fetch` tool from `@deepseek-ai/dsh-tool-web`. The official `web_search` tool stays enabled and is the discovery step of the intended workflow:

```text
web_search → take source URLs → web_run open → outline / find / read_range (or browser actions)
```

`web_run` never implements search itself, so there is no second search stack. The bundle patch disables the host `tool-web` fetch tool (`fetch: false`, `search: true`), overrides DSH 0.3's `preset-chat` allow list to offer `web_search` and `web_run` with `fetch: false`, and the plugin also hides an inherited `web_fetch` tool per agent so the other shipped Web app presets lose it too; unloading the plugin restores it. The `web_search` tool itself is never touched. The per-agent deny is installed unconditionally (unknown deny names are accepted, covering presets and PTC roots and surviving preset switches without a `tools/change` listener). DSH 0.3.0-rc.3 `dsh-tool-web` decides its prompt sections from its own Agent tool registry instead of resolved tool visibility, so the same agent scope shadows the `tool:web_fetch` section (empty while hidden) and the `tool:web_search` section (search-only while `web_fetch` is hidden, official follow-up text if both are visible); visibility falls back to PTC root bindings, including through an execution-host wrapper, and unloading restores the official sections. The tool carries `host: 'independent'` and states its rules in its description and parameter descriptions instead of a `ToolDefinition.guidance` section.

The model-facing modes, actions, parameters and result bounds are documented in [modules/actions-and-results.md](modules/actions-and-results.md).

## Components and modules

| Component | Source | Responsibility |
| --- | --- | --- |
| Tool lifecycle | `index.js`, `lib/web-run.js` | `Config` schema, tool registration, document store, actions, tool hiding |
| HTTP tier | `lib/http-tier.js`, `lib/document.js`, `lib/fetch-utils.js` | Impersonated HTTP fetch, HTML preprocessing, Markdown document model and bounds |
| Browser tier | `lib/browser.js` | Local/persistent/endpoint/isolated contexts, routing, snapshots, action helpers, lifecycle |
| Classification/policy | `lib/classify.js`, `lib/policy.js` | Challenge/shell detection, destination validation, media/charset policy |
| Proxy routing | `lib/proxy-bridge.js`, `lib/proxy-test.js` | Loopback policy bridge; settings proxy/browser probes |
| Settings | `lib/settings-rpc.js`, `client.js` | `/web-run-rpc` over the Connection RPC channel, settings page draft/save and probe controls |
| Manifest/docs checks | `scripts/check-manifest.mjs` | Version/files/exports/peer/locale/icons/awesome entry checks |

## Component and action surface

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
  `<label>` text with embedded controls/option text stripped; text and password
  input values are not reused as labels. Select controls also report the
  selected option's visible text (`value="blue" selected="Blue"`). Refs are
  stable element ids for the document generation: existing controls keep their
  ref, and removed refs are never reused by later controls, so a stale ref fails
  instead of targeting a different element. Password input values are never
  emitted. Visually hidden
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
  action timeout; a visible `<label>` whose associated control is disabled also
  counts as disabled. Resolved disabled targets fail fast before the browser
  action runs. For `type`, label targets consider fillable controls only;
  for `select`, only `<select>` controls match a label target.
  Waits for navigation/DOM updates (`actionSettleMs`), then refreshes the
  document and controls.
- **`type`** — optional target (`ref`/`selector`/`label`) plus `text` and
  optional `submit: true` to press Enter afterwards. Disabled or non-editable
  targets fail fast; without a target, typing requires the focused element to be
  editable or fails with a hint instead of reporting empty keystrokes as success.
- **`select`** — a target (`ref`/`selector`/`label`) plus `text` naming the
  option to choose by visible label or value (exact match first, then
  case-insensitive). Selection is applied by option index; missing options fail
  immediately with up to eight available options listed, and a non-`<select>`
  target, disabled select, or disabled option/optgroup option is rejected fast.
- **`press`** — `key` (for example `Enter`, `Escape`, `Tab`, `ArrowDown`) with an
  optional target.
- **`scroll`** — `direction` (`up`, `down`, `left`, `right`, `top`, `bottom`) and
  `amount` pixels (default 600). Scrolling uses explicit instant scroll behavior
  and re-reads the final position after action settling. `top`/`bottom` preserve
  the horizontal position; `left`/`right` preserve the vertical position.
  `bottom` uses the larger of the html/body scroll heights and the client
  viewport height; viewport dimensions/bounds exclude scrollbars. Results
  include position, page/viewport dimensions, edge state and a no-scroll-range
  note for the requested axis.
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
the focused interactive control changed.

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
are reported. When a DOM rebuild replaces identical controls with new nodes,
unmatched additions and removals are paired by rendered state. Change lists are
bounded by the effective budget and say how many changes were omitted (pointing
to `outline` with `response_length: "long"`). After a URL change or document
replacement the action returns full headings and controls within the effective
budget. Use refs from the latest outline/result and call `outline` after
DOM-changing actions to confirm current controls and refs. Same-URL action
results state that existing control refs remain valid unless removed; a
document replacement returns a full snapshot and states that ref numbering is
fresh for the new document. A page snapshot is bounded by `maxHtmlChars`,
`maxBodyChars` and the output limits above, and a snapshot is retried or
rejected when the URL, document-generation marker or navigation sequence
changes while the body and controls are being read. Driver URL and in-page href
are compared separately, so Chromium text-fragment directives (`#:~:text=…`)
that `location.href` omits do not look like a navigation race. Shell-like live
pages get a bounded conditional wait (`renderSettleMs`, capped by
`browserTimeoutMs`) for asynchronous rendering before snapshots, and action-
triggered request/navigation activity must go quiet first; a snapshot that
still looks unrendered says to call `outline` to refresh it. A browser
`open`/`reload` of a hydration-capable page (framework markers, module or
dynamic scripts) also polls a cheap DOM node-identity signature for two
consecutive stable polls before the first snapshot, bounded by
`renderSettleMs` and the request deadline, so early refs survive hydration node
replacement.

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
  disables) closes the connection, a plugin-created shared endpoint context,
  persistent profile and loopback proxy bridge. With an endpoint's existing
  default context, only the pages opened by this plugin are closed; pre-existing
  pages and the endpoint's default context stay open. Browser disconnect,
  page/context close, popups, and agent disposal release live-session state.
- Agent disposal closes that agent's documents and their pages/live contexts,
  but leaves the shared browser connection to normal idle reclaim. Plugin
  unload / runtime dispose closes every live document's page (or its isolated
  context), in-flight render/probe pages, the plugin-owned browser/persistent
  profile connection and any plugin-created shared endpoint context; an
  endpoint's pre-existing default context and its other pages are left running.
- Ordinary pages are shared across documents, agents and sessions while the
  profile/shared context lives; a plugin-created endpoint context fallback is
  shared only for that browser connection and is not persisted across reconnects.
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
  plugin-owned contexts use a context-level route so popup first requests are
  also intercepted; an external endpoint default context uses page-scoped routes
  so the user's other pages are untouched (its popup first requests and
  already-registered service workers are outside that route); the local loopback
  bridge validates each HTTP request, CONNECT destination and Upgrade target
  before connecting; Playwright routing validates visible requests and rejects
  requests whose DSH proxy route cannot be applied by the existing/shared
  context; redirect requests are inspected separately and the page is closed on
  a blocked destination, proxy mismatch or after five redirects; WebSocket
  destinations are validated where routing is available (owned contexts always,
  external contexts unless another client owns the WebSocket binding); service
  workers are blocked in plugin-owned contexts (not in an external endpoint
  default context), and popups are closed;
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
challenge page as content; the error/debug evidence names the matched static
marker (weak phrases are matched against visible text only, not inline scripts).
For an HTTP-classified shell, the browser first waits (bounded by
`renderSettleMs`, extended while tracked request activity is pending up to
`browserTimeoutMs`/deadline) until the live page's visible text differs from the
HTTP shell or is no longer shell-like, using the same shell predicate as HTTP
escalation, so slow-rendering classic-script pages are not misreported. A shell
whose rendered visible text is still unchanged after that wait is reported as
an unresolved shell error; equal-length content changes such as `Loading...` to
`Sync JS` count as rendered content.

The browser tier drives a real Chromium in-process through `patchright` only
(same API as Playwright, patched against automation detection). It snapshots
and refreshes live pages with retries when a client-side redirect or reload
replaces the document mid-read, so post-load regional redirects and SPA
navigation settle to the new page instead of failing with an execution-context
error. Rendered HTML is preprocessed like HTTP HTML and both tiers apply the
same pre-conversion `maxHtmlChars` cap before `maxBodyChars` bounds the stored
document. The browser tier gets its browser in one of two ways:

1. **An existing endpoint.** Used when `browserSource` is `endpoint`, or `auto`
   with `autoTarget: endpoint`. `browserEndpoint` or `$DSH_BROWSER_ENDPOINT` is
   used; an `auto` source falls back to a local launch when neither is set. No
   local port or protocol is probed. CDP endpoints use `connectOverCDP`;
   Playwright browser-server endpoints use `chromium.connect`. `connectMode:
   auto` picks `endpoint` for WebSocket URLs without `/devtools/`, otherwise
   CDP. By default this opens an ordinary page in the endpoint browser's
   existing default context (`browser.contexts()[0]`); if the endpoint exposes
   no context, the plugin creates and reuses one shared context for that
   connection. Each render/live document opens its own page/tab and closes only
   that page, leaving pre-existing endpoint pages and the default context open.
   The existing context keeps the endpoint browser's own proxy, User-Agent, TLS,
   download and service-worker settings. In this ordinary mode the explicit
   plugin `proxy` setting is ignored (the settings field is disabled and shows
   the reason; HTTP static fetches still use the proxy), while explicit
   `userAgent` or `ignoreHttpsErrors` overrides and a DSH proxy route the
   existing context cannot apply are rejected with a hint to set
   `isolated: true`. With `isolated: true`, every render/live document gets a
   fresh isolated context that is closed when done, and the explicit proxy
   applies to those browser contexts.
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
   default stays. By default a local launch uses
   `chromium.launchPersistentContext` with one shared ordinary persistent
   profile, so cookies, local storage and logins survive between calls. Each
   render/live document opens its own page/tab in that profile and closes only
   that page; the profile is closed after the idle timeout when no live page
   remains. `userDataDir` selects the profile directory; when empty the plugin
   uses the per-user application-data directory
   (`~/.local/share/dsh-web-run/chromium-profile` on Linux,
   `~/Library/Application Support/dsh-web-run/chromium-profile` on macOS,
   `%LOCALAPPDATA%\dsh-web-run\chromium-profile` on Windows). Pointing it at a
   desktop browser's live profile is discouraged because a running browser holds
   the profile lock. The explicit proxy setting is ignored for the ordinary
   persistent profile (the loopback bridge still enforces the DSH proxy policy
   and destination checks); with `isolated: true`, a local launch uses
   `chromium.launch`, creates an anonymous isolated context per document,
   ignores `userDataDir`, and applies the explicit proxy when configured.

In isolated contexts and persistent local launches, downloads are disabled
(`acceptDownloads: false`), service workers are blocked (`serviceWorkers:
'block'`), and popups are closed. Plugin-owned contexts (isolated, persistent
local, and a plugin-created shared endpoint context) install one context-level
HTTP route so popup first requests are also validated and blocked before
dispatch; the page's own popup/download handlers close popups and cancel
downloads. For an endpoint's external existing default context the route is
page-scoped, so the user's other pages are untouched, but a popup's first
request cannot be intercepted, redirect hops are observed only after being
dispatched, and WebSocket routing may be unavailable when another client
already owns that context's WebSocket binding; use `isolated: true` when that
boundary matters. `blockResourceTypes`
(default `image`, `font`, `media`) is enforced on managed page requests; every
request that can be intercepted by routing is checked against the destination
and proxy policy before it is allowed through, redirect hops are checked as
they are observed, and blocked main-frame requests fail the open/action. The
shared endpoint's
existing default context can still contain service workers registered by the
user's browser, which page-level routing does not see; use `isolated: true` when
strict destination enforcement is required.

### Browser proxy routing

- A plugin-owned local launch or loopback CDP context (isolated context,
  persistent local profile, or a plugin-created shared endpoint context) points
  its browser context at the in-process loopback bridge. For each HTTP request,
  CONNECT tunnel and Upgrade the bridge validates the destination and asks the
  DSH proxy policy (`proxyRouteFor`) for the route; in `isolated: true` mode an
  explicit `proxy` config takes precedence. It then forwards directly or through
  the selected HTTP(S) upstream proxy. Proxy credentials are added by the bridge
  only on requests to the upstream proxy; they are never placed in browser
  context credentials and are not sent to origin sites. A persistent local
  launch configures this bridge on the shared context when it is launched;
  isolated local/loopback-endpoint contexts configure it per context. A loopback
  CDP endpoint whose existing default context is reused does not receive the
  bridge because changing that context's proxy would affect the user's other
  pages; its explicit `proxy` config is ignored in ordinary mode and every page
  request is checked against the DSH proxy route instead (a required route is
  rejected with a hint to set `isolated: true`).
- Only HTTP(S) upstream proxies (`http://` or `https://`) are supported. Explicit
  SOCKS/SOCKS5h proxies are rejected at configuration and bridge layers. Upstream
  proxy TLS certificates are always verified; `ignoreHttpsErrors` applies only to
  page target TLS.
- A remote (non-loopback) endpoint cannot reach the loopback bridge. In
  `isolated: true` mode an explicit or policy-proxied context gets the upstream
  proxy plus a bypass list built from `NO_PROXY`; in ordinary mode a
  plugin-created shared endpoint context follows only the DSH proxy policy
  (explicit proxy ignored). Direct decisions that Chromium's bypass list cannot
  represent make the call fail rather than silently route differently.
  Authenticated proxies are refused because the driver cannot isolate proxy
  credentials from site authentication prompts. When an endpoint's existing
  default context is reused as an ordinary page, its network stack belongs to
  the endpoint browser and cannot be replaced; the explicit `proxy` config is
  ignored in that mode, while a DSH proxy route for the target is rejected with
  a hint to set `isolated: true`.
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
