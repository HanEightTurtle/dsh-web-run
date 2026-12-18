# Code-level implementation and invariants

## Source map

| File | Role |
| --- | --- |
| `index.js` | Plugin exports, config schema (`Config`), defaults, `apply`, DSH 0.3 host declaration, per-agent `web_fetch` restriction and prompt-section shadows |
| `lib/web-run.js` | `web_run` tool registration/dispatch, document store, per-document bounds, action coordination |
| `lib/document.js` | Stored document model, Markdown conversion, headers/links/preview/read ranges, change snapshots |
| `lib/http-tier.js` | HTTP tier request, redirects, proxy policy, preprocessing and caps |
| `lib/browser.js` | Browser tier launch/connect, ordinary/shared contexts, routing, snapshots, live actions and refs |
| `lib/classify.js` | Challenge/JS-shell escalation evidence and visible-text helpers |
| `lib/policy.js` | URL/destination/IP validation, media source detection, redaction helpers |
| `lib/fetch-utils.js` | Shared fetch/redirect/proxy-policy utilities |
| `lib/proxy-bridge.js`, `lib/proxy-test.js` | Loopback policy bridge and Host-side probe/test browser logic |
| `lib/settings-rpc.js`, `client.js` | Settings RPC (`/web-run-rpc`) and page |
| `scripts/check-manifest.mjs` | Release checks |
| `test/` | Offline tests and opt-in real-browser smoke |

## Invariants

- `web_run` never implements search; `web_search` stays official and enabled. The official `web_fetch` tool is disabled at bundle level and hidden per agent; unloading the plugin restores it. `web_run` declares `host: 'independent'` and keeps its model-facing rules in its description and parameter descriptions (no `ToolDefinition.guidance`). As soon as an agent is known (including agents already live at plugin load/reload), its scope gets an unconditional `restrict({ deny: ['web_fetch'] })` plus `systemPrompt.section` shadows for `tool:web_fetch` and `tool:web_search`; the deny survives later tools and preset switches, so no `tools/change` listener is registered. Shadow visibility checks the resolved tool first and falls back to the selected PTC root's effective bindings when `ctx.tools.get()` exposes only `run_code`; when an execution-host wrapper exposes only `get`/`getAll`, it also reads the base root selection. Unloading or agent disposal releases every restriction and section.
- Static HTTP documents only support `open`/`outline`/`find`/`read_range`/`close`; interactive actions on them fail with an error telling the model to reopen with `mode: "browser"`, never pretending to click.
- `mode: "auto"` escalates on the same classification evidence as the HTTP tier; transport failures that are not DNS/refused/certificate may escalate, while DNS/refused/certificate/unsupported media/charset/cap errors return the original error with short diagnostic; raw details stay in `cause` and debug logs.
- `response_length` scales budgets per call without exceeding configured ceilings; `open`, outline, find, read_range, snapshot and action deltas all stay bounded; a cut `read_range` line/range gives continuation info or an actionable error.
- Both tiers strip non-content HTML and cap source HTML at `maxHtmlChars` before conversion; `maxBodyChars` then caps the stored Markdown/text document. Truncated documents record which limit applied and say so in result output; `read_range` distinguishes an explicit end beyond the document from a truncated range.
- Browser `open` and live action snapshots run a conditional, cancellable wait (`renderSettleMs`, capped by `browserTimeoutMs`) only when a page looks like an unrendered shell; short pages with rendered content are not flagged. Browser sessions track document/fetch/xhr/script requests and main-frame navigations so an action waits for triggered activity to go quiet before snapshotting (no fixed delay for inactive actions), and a snapshot that remains shell-like carries a refresh hint suggesting `outline`.
- Sensitive query-parameter values (e.g. `password`, `token`, `secret`, compound names) are redacted in displayed URLs and Markdown link/image targets, including targets in native `text/markdown` documents before the document model is built; page content is marked as untrusted external data.
- Both tiers enforce destination policy: loopback, private, link-local and shared/CGNAT ranges blocked unless `allowPrivateAddresses`; redirect hops checked up to five; fake-IP `198.18.0.0/15` allowed; browser subresources/redirects/WebSockets validated where routing is available; service workers blocked in plugin-owned contexts; popups closed.
- The request deadline signal reaches every destination check (initial, HTTP-tier revalidation and redirect hops); cancellation while a live action or `outline` waits for a render slot or document lock leaves the existing browser page open, while cancellation after page work starts closes the session conservatively.
- Ordinary browser pages: local launch uses one persistent profile (`userDataDir` or per-user data directory) with `chromium.launchPersistentContext`; endpoint reuses existing default context or creates one shared context for that connection; each document gets its own page/tab and closes only that page. `isolated: true` gives a fresh anonymous context per document (local launch uses `chromium.launch`, ignores `userDataDir`); explicit proxy applies to static HTTP and isolated contexts, and is ignored for ordinary browser pages (settings disables field with explanation).
- Plugin-owned contexts use context-level HTTP routing, block service workers, cancel downloads, close popups; external endpoint default context uses page-scoped routes (best-effort, cannot intercept popup first requests or stop a redirect before dispatch; WebSocket route may conflict with another client).
- Local launch defaults: headless, `chromiumSandbox: false`, empty User-Agent, `--disable-blink-features=AutomationControlled` always kept through arg merging; `acceptDownloads: false`; local browsers route HTTP/CONNECT/Upgrade through the loopback bridge; proxy credentials are added only by the bridge and never exposed to the browser context; explicit SOCKS proxies rejected.
- Navigation timeout returns rendered page only when a final main-frame HTTP response arrived, URL is not `about:blank`, and the document is more than a loading/empty shell; response status is preserved. Snapshot retried/rejected when URL/document-generation/navigation sequence changes mid-read.
- Live page refs are per-document identity scoped to a generation token; refs are reassigned after every action; same-URL actions return bounded heading/control delta (or "unchanged" keeping refs valid); same-URL reload returns full snapshot; duplicate headings paired by occurrence.
- Documents are bounded per agent/session by count (`maxDocuments`) and TTL (`documentTtlMs`, active timer sweep), live pages globally by `maxLiveSessions`; concurrency bounded by `maxBrowserConcurrency` (FIFO); idle browser/profile/bridge closed after `browserIdleTimeoutMs`; agent disposal closes its documents/pages; plugin unload closes owned resources but leaves external default context and its pages. Document IDs carry a runtime-unique prefix so reloads never reuse old `doc_id`s.
- Classifier/settings RPC require owner admission (`connection.rpc.handle` authenticates the channel and the handler checks the owner Peer); only explicit save writes profile through `configEditor` and restarts plugin; settings source/target share one draft.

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
stripping with raw-text/RCDATA/template semantics, native Markdown target
redaction, capacity-error diagnostics,
long-line and exact character-budget continuation, document store bounds,
HTTP-vs-browser mode rules, request deadline coverage of HTTP/redirect DNS
checks, shared HTTP/browser `maxHtmlChars` conversion cap and truncation
notices, document-end `read_range` messaging, conditional asynchronous render
settling with refresh hints, post-action activity settling for delayed route
changes, short rendered pages not flagged as shells, queued-cancellation page preservation, runtime-prefixed `doc_id`
freshness, settings load/save with merged concurrent responses, dynamic
`web_fetch` hiding (including the DSH 0.3 host declaration, schema-described
rules, per-agent early deny and prompt-section shadows including the
execution-host wrapper, and existing-agent installation on load/reload, plus
the Connection-RPC-only settings route),
ordinary persistent local profiles and `userDataDir`, normal endpoint default
context reuse, isolated-context opt-in, endpoint override rejection, ordinary
browser proxy ignore vs isolated proxy application, per-request proxy
compatibility checks, WebSocket route-conflict handling, cancellation and
dispose lease cleanup, listener cleanup, `noDefaults` CDP connections, probe
isolation and temporary profiles, settings field preservation, and tool
registration. Real Chromium coverage remains an opt-in smoke test
(`BROWSER_TEST_ENDPOINT`).

Set `BROWSER_TEST_ENDPOINT` to include the real-browser smoke test, for
example
`BROWSER_TEST_ENDPOINT=http://127.0.0.1:9222 npm test` or
`BROWSER_TEST_ENDPOINT=ws://127.0.0.1:3000/chromium/playwright npm test`. The
smoke test checks SPA escalation, live controls, clicking a real page, and
proxying a browser script through a local fixture proxy. With no endpoint set,
the suite reports this test as skipped.
