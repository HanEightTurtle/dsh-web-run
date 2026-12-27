# Architecture-level description

## Plugin and DSH boundary

`dsh-web-run` adds one model-facing tool, `web_run`, and disables the official `web_fetch` tool from `@deepseek-ai/dsh-tool-web`. The official `web_search` tool stays enabled and is the discovery step of the intended workflow:

```text
web_search (if needed) → open [pattern] → stop, read more, or interact
```

The bundle disables fetch on the host `tool-web` row and replaces the DSH 0.3 Chat allow list with `web_search` and `web_run`. Other presets can inherit their own `web_fetch`. Restrict it only where the agent can use `web_run`, checking effective bindings for PTC roots as well. Reconcile changes when presets switch and remove the restriction on unload. `web_search` itself is not replaced.

DSH 0.3.0-rc.3 `dsh-tool-web` derives its prompt sections from its own registry. While replacing fetch, shadow the two web sections on the same scope so they describe resolved tool visibility. See the [compatibility caveats](modules/limitations.md) for the mirrored preset and guidance. `web_run` is host-independent and describes its own contract in its schema.

The model-facing modes, actions, parameters and result bounds are documented in [modules/actions-and-results.md](modules/actions-and-results.md).

## Components and modules

| Component | Source | Responsibility |
| --- | --- | --- |
| Tool lifecycle | `index.js`, `lib/web-run.js` | `Config` schema, tool registration, document store, actions, tool hiding |
| HTTP tier | `lib/http-tier.js`, `lib/document.js`, `lib/fetch-utils.js` | Impersonated HTTP fetch, HTML preprocessing, Markdown document model and bounds |
| Document search | `lib/search.js` | Shared HTTP/live search over stored lines; bounded hit context from the same snapshot |
| Browser tier | `lib/browser.js` | Local/persistent/endpoint/isolated contexts, routing, snapshots, action helpers, lifecycle |
| Classification/policy | `lib/classify.js`, `lib/policy.js` | Challenge/shell detection, destination validation, media/charset policy |
| Proxy routing | `lib/proxy-bridge.js`, `lib/proxy-test.js` | Loopback policy bridge; settings proxy/browser probes |
| Settings | `lib/settings-rpc.js`, `client.js` | `/web-run-rpc` over the Connection RPC channel, settings page draft/save and probe controls |
| Manifest/docs checks | `scripts/check-manifest.mjs` | Version/files/exports/peer/locale/icons/awesome entry checks |

## Request flow and tool surface

`web_run` exposes modes `http`, `browser` and `auto`; the model-facing modes,
allowed actions, parameters, result formats, redaction/labeling rules and
`response_length` bounds are owned by
[modules/actions-and-results.md](modules/actions-and-results.md). At the
architecture level:

- `open` checks the destination, serves `http` through the HTTP tier, `browser`
  through the browser tier, and `auto` through HTTP first with classification-
  driven escalation to a live browser page.
- Static HTTP documents never need a browser and reject interactive actions;
  live browser documents keep a page (and an isolated context when configured)
  across calls and serialize actions on the same document.
- Result data is derived from the stored document or live snapshot; document
  state is bounded per agent/session by the lifecycle rules below.

## Document and browser lifecycle

- Documents are stored per agent/session, not in the session log. They survive
  across tool calls until closed, evicted, expired, the agent is disposed, or
  the plugin unloads.
- `maxDocuments` bounds open documents per agent. Evict the least recently used
  idle document first. Automatic cleanup skips locked documents; if all are
  busy, fail the new open rather than interrupt a running operation.
- `documentTtlMs` discards idle documents/pages; an internal timer actively
  closes expired pages across agents, and a new live open sweeps expired documents
  before checking live capacity. A request deadline stops that sweep's wait for
  cleanup, not the independent timer or a close already started. `0` disables expiry.
- `maxLiveSessions` bounds live browser pages globally. When the cap is reached,
  opening another live page fails with an actionable message; use `close` or
  reuse an open document.
- Concurrent opens share one browser launch. Cancelling one waiter leaves the
  others connected. Only the last waiter can abandon a pending launch; that
  cancellation returns immediately and does not count toward the connection-failure
  cooldown. A retry waits for the abandoned launch and its actual close before
  starting another browser. The retry's own cancellation or deadline still applies.
- The shared browser connection stays open while any live page exists. When no
  render or live page remains, `browserIdleTimeoutMs` (`0` disables) closes the
  connection, a plugin-created shared endpoint context,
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
- Each document queues actions, `outline`, stored reads and `close` in lookup
  order. The queue protects the document from eviction before waiting for a
  global browser slot, without blocking operations on other documents.
- `maxBrowserConcurrency` bounds browser work (FIFO), from navigation through
  hydration and publication of the initial snapshot, and during actions and
  live outlines. Stored reads need no slot. Cancellation while waiting or at
  slot handoff leaves the page untouched; after work starts, cancellation
  closes the page and bounds the wait for outstanding driver calls.
  Defaults and validation ranges for these fields are listed in
  [modules/configuration.md](modules/configuration.md#configuration).
- A snapshot advertises available targets; it does not authorize a later
  action. After resolving a ref (including node identity), selector or label,
  the live action checks and dispatches on the same element handle, so a driver
  retry cannot act on a replacement node. A failed preflight leaves the
  page open. A possible pointer target still goes through the driver's normal
  actionability checks. See [interaction and navigation](modules/actions-and-results.md#interaction-and-navigation).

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

`auto` classifies the HTTP bytes without a second probe. Escalation itself
navigates the browser:

| Evidence | Result |
| --- | --- |
| Transport failure that is not DNS, refused/unreachable, or certificate failure | Live browser page |
| DNS failure, refused/unreachable connection, certificate error, unsupported/missing media type, unsupported charset, or declared response size above the HTTP cap | Short diagnostic; raw transport details stay in `cause`, not the tool result or debug log |
| Caller cancellation or request deadline | `WEB_ABORTED` or `WEB_FETCH_TIMEOUT` |
| Challenge response (`cf-mitigated: challenge`, error status with a challenge marker, or a 200/202 soft challenge page with a strong marker or localized phrase and little visible text) | Live browser page |
| 2xx HTML below `minTextChars` with framework markup, a dynamic/module script, a non-analytics script and empty app mount, or at least two app scripts and only empty/loading text | Live browser page |
| Otherwise static 2xx HTML whose complete converted body is empty or only a loading message below `minTextChars`, with an application script and explicit shell evidence | Live browser page; hidden filler may have inflated the first estimate |
| Any other response, including ordinary 404/500 pages, text and JSON | Static HTTP document |

Embedded CAPTCHA/turnstile widget scripts and generic "captcha" wording on a normal 2xx page are not challenge evidence; generic words only count on an error status.

The converted-body check reuses the prepared HTTP document before storage,
without a second conversion, request or document slot. Explicit `http` only
reports a hint. A search miss alone never triggers a browser request.

When the browser tier fails after a challenge-page HTTP result, the call throws
a `WebError` describing the anti-bot challenge rather than returning the
challenge page as content; the error/debug evidence names the matched static
marker (weak phrases are matched against visible text only, not inline scripts).
For an HTTP-classified shell, the browser first waits (bounded by
`renderSettleMs`, extended while tracked request activity is pending up to
`browserTimeoutMs`/deadline) until the live page's visible text differs from the
HTTP shell or loses its shell evidence. The final check also considers the
converted body so hidden text cannot disguise an unchanged loading screen. Only
an unchanged empty/loading body with no visible controls fails as unresolved.
Readable text or controls survive even if rendering does not change the text.

The browser tier drives a real Chromium in-process through `patchright` only
(same API as Playwright, patched against automation detection). It snapshots
and refreshes live pages with retries when a client-side redirect or reload
replaces the document mid-read, so post-load regional redirects and SPA
navigation settle to the new page instead of failing with an execution-context
error. Live snapshots wait conditionally for rendering: shell-like pages with
short visible text wait up to `renderSettleMs` (never beyond `browserTimeoutMs`
or the request deadline), actions that trigger document/fetch/xhr/script
activity or a main-frame navigation wait for that activity to go quiet, and
`open`/`reload` of hydration-capable pages (framework markers, module or
dynamic scripts) poll a cheap DOM node-identity signature until two
consecutive polls are stable before the first snapshot. A snapshot that still
looks like an empty/loading shell carries a refresh hint, even when render
settling is disabled; short pages with rendered content or only classic scripts
are not flagged as shells. Rendered HTML is preprocessed
like HTTP HTML and both tiers apply the
same pre-conversion `maxHtmlChars` cap before `maxBodyChars` bounds the stored
document. The browser tier gets its browser in one of two ways:

1. **An existing endpoint.** Used when `browserSource` is `endpoint`, or `auto`
   (except legacy `autoTarget: local`). `browserEndpoint` or `$DSH_BROWSER_ENDPOINT` is
   used; an `auto` source falls back to a local launch when neither is set. No
   local port or protocol is probed. CDP endpoints use `connectOverCDP`;
   Playwright browser-server endpoints use `chromium.connect`. `connectMode:
   auto` picks `endpoint` for WebSocket URLs without `/devtools/`, otherwise
   CDP. By default this opens an ordinary page in the endpoint browser's
   existing default context (`browser.contexts()[0]`); if the endpoint exposes
   no context, the plugin creates and reuses one shared context for that
   connection. Each live document opens its own page/tab and closes only
   that page, leaving pre-existing endpoint pages and the default context open.
   The existing context keeps the endpoint browser's own proxy, User-Agent, TLS,
   download and service-worker settings. In this ordinary mode the explicit
   plugin `proxy` setting is ignored (HTTP static fetches still use it), while explicit
   `userAgent` or `ignoreHttpsErrors` overrides and a DSH proxy route the
   existing context cannot apply are rejected with a hint to set
   `isolated: true`. With `isolated: true`, every live document gets a
   fresh isolated context that is closed when done, and the explicit proxy
   applies to those browser contexts.
2. **A local launch.** Used when `browserSource` is `local`, or `auto` with
   `autoTarget: local`, or `auto` with no endpoint configured. It launches the
   local Chromium with `patchright`. `chromeExecutablePath` selects the binary; empty auto-detects
   an installed system Chrome/Chromium executable by file existence only,
   including per-user Windows paths under `%LOCALAPPDATA%`. `chromeChannel`
   can select a channel instead. The plugin never downloads a browser
   automatically. Field defaults and launch-option merge behavior are listed in
   [modules/configuration.md](modules/configuration.md#configuration); the
   AutomationControlled default is always kept. By default a local launch uses
   `chromium.launchPersistentContext` with one shared ordinary persistent
   profile, so cookies, local storage and logins survive between calls. Each
   live document opens its own page/tab in that profile and closes only
   that page; the profile is closed after the idle timeout when no live page
   remains. `userDataDir` selects the profile directory; when empty the plugin
   uses the per-user plugin data directory (default path in
   [modules/configuration.md](modules/configuration.md#configuration)). Pointing it at a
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
boundary matters. `blockResourceTypes` is enforced on managed page requests; every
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
