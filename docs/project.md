# Project-level description

## Purpose

`dsh-web-run` is a DeepSeek Harness (DSH) bundle that replaces the official `web_fetch` tool with a single `web_run` tool (keeping the official `web_search` tool). `web_run` supports token-efficient document operations over HTTP and full interaction on a live patchright-driven Chromium page:

- `open`: load a URL in `mode: "http"` (static document), `mode: "browser"` (live interactive page) or `mode: "auto"` (fast HTTP first, escalate to a live browser page on bot challenge or client-rendered shell), with optional `lineno` preview anchor.
- `response_length`: `short` (default), `medium` or `long` scales per-call output budgets without exceeding configured ceilings.
- `outline` / `find` / `read_range`: headings/links/controls, bounded search and bounded line reads of the stored document.
- `click`, `type`, `press`, `scroll`, `back`, `forward`, `reload`: operate on a live browser page by ref/selector/label; same-URL results report only heading/control changes.
- `close`: close a document and any live browser page behind it.

Static HTTP documents only support `open`, `outline`, `find`, `read_range` and `close`; calling an interactive action on one fails with an error telling the model to reopen with `mode: "browser"`. Search is deliberately not part of `web_run`: use the official `web_search` to discover URLs. The bundle patch disables the host `web_fetch` tool (`fetch: false`, `search: true`) and the plugin also hides an inherited `web_fetch` tool per agent; unloading restores it.

## Current state and host baseline

- Package version: `0.1.3` (`package.json`; `package-lock.json` root version must match). Runtime code and client do not export a version.
- DSH baseline: `0.2.2-rc.5` through `0.3.x` (`engines.dsh` `>=0.2.2-rc.5 <0.4.0-0`) with peers `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-web`, `@deepseek-ai/dsh-http-proxy` (`>=0.2.2-rc.5 <0.4.0-0`) and `@deepseek-ai/schemastery` (`>=3.19.0 <4.0.0`), all non-optional; Node.js `>=24.9.0` for the plugin, while DSH `0.3.0-rc.3` itself requires `^24.22.3 || >=26.13.1`.
- **Transitional compatibility:** `0.1.3` is the last planned line supporting DSH `0.2.x`. The next release after it drops DSH `0.2.2-rc.5`, sets `engines.dsh` and the three DSH peers to `>=0.3.0-rc.3 <0.4.0-0`, and removes the legacy `systemPrompt.section`/`toolSet` path, the legacy `ToolsService.get` visibility guard before `restrict`, and the harmless `preset-chat` not-found warning expected on DSH `0.2.x`.
- DSH tool-registry compatibility (transitional): on `0.3.0-rc.3` (`ToolsService.getAll` present) `web_run` declares `host: 'independent'` and `guidance` (the tool owns its prompt section) and per-agent `web_fetch` denial is installed unconditionally because unknown deny names are accepted; on `0.2.2-rc.5` the plugin registers the legacy `systemPrompt.section` with the step `toolSet` view and checks visibility before `restrict`. The bundle patch overrides the DSH 0.3 `preset-chat` row so Chat allows `web_search` and `web_run` and disables `web_fetch`; on `0.2.2-rc.5` (no built-in Chat preset) that patch item is skipped with a harmless `entry "preset-chat" not found` warning.
- Runtime dependencies: `impit`, `patchright`, `turndown`, `@joplin/turndown-plugin-gfm`, `@mixmark-io/domino` (patchright includes the Playwright client; do not add `playwright-core`).
- Published on npm with tag-triggered CI (`publish.yml`, trusted publishing / OIDC, provenance); no npm token in the repository or Actions secrets. Git installs use SHA-256 64-character commits which current DSH Git update checks cannot update in place; prefer npm package for ordinary use.
- The very first publish of a new package name needs one manual granular npm token because npm cannot pre-bind a trusted publisher before the package exists; afterwards tag-driven CI publishes.

## Scope and constraints

### Behavior

- Browser pages open as an **ordinary page** by default: a local launch uses one persistent profile (`launchPersistentContext`, directory configured by `userDataDir` or per-user plugin data directory), and an endpoint connection reuses the endpoint browser's existing default context when it has one (or creates one shared context for that connection). Each render/live document gets its own tab/page and closes only that page; cookies/logins persist and are shared across documents, agents and sessions while the profile/shared context lives. `isolated: true` restores a fresh anonymous context per document.
- While `isolated` is off, the explicit browser proxy setting is ignored for ordinary pages (settings disables the field and shows why); the proxy still applies to static HTTP fetches and to browser contexts when `isolated` is true. `userAgent`/`ignoreHttpsErrors` overrides and a DSH proxy route the existing context cannot apply are rejected with a hint to set `isolated: true` in ordinary endpoint mode.
- `mode: "auto"` uses `classify.js` on the HTTP bytes (no extra request): transport failures that are not DNS/refused/certificate, challenge responses and JS shells escalate to a live browser page; DNS/refused/certificate/unsupported media/charset/cap errors return the original error with a short diagnostic while raw details stay in `cause` and debug logs; cancellation/deadline return `WEB_ABORTED`/`WEB_FETCH_TIMEOUT`.
- Browser fallback that still lands on a challenge or unresolved shell is reported as an error; equal-length content changes count as rendered content; navigation timeout retains the rendered page only with a final main-frame HTTP response, non-`about:blank` URL and a non-empty shell.
- Both tiers enforce the same destination policy and five-redirect hop cap; loopback/private/link-local/shared (CGNAT) destinations are blocked by default unless `allowPrivateAddresses`; other non-public ranges including IPv4 fake-IP `198.18.0.0/15` are allowed.
- Documents and live pages are bounded per agent/session by count and idle TTL (expired pages actively reclaimed); live pages globally bounded; concurrency bounded FIFO; the shared browser is closed when no render or live page remains.
- `web_run` has no search action and no screenshot/image action; results are text and bounded document state. Document state is derived in memory, not in the session log; after restart/plugin reload old `doc_id`s are gone.
- The plugin has no own state file; settings live in the active profile's `web-run` row and are saved through `configEditor` restarting the plugin.

### Data and safety

- Never commit credentials, `.env`, profile files, real browser data/cookies or test artifacts; workspace `node_modules`, `.test-home/` and `coverage/` are local only.
- URL fields, displayed URLs and Markdown link/image targets redact sensitive query-parameter values; page content is marked as untrusted external content.
- Local browsers route every HTTP request and CONNECT tunnel through a loopback bridge that validates destinations and applies DSH proxy policy per URL; proxy credentials are added only by the bridge when connecting to an upstream proxy and never exposed to the browser context. Explicit SOCKS proxies are rejected; authenticated proxies are refused.
- Plugin-owned contexts block service workers, cancel downloads and close popups; external endpoint default contexts use page-scoped routing with documented best-effort limits; use `isolated: true` or trusted egress controls when strict isolation is required.
- Destination checks resolve names before connecting and on each hop but do not pin the resolved address against DNS rebinding; strict SSRF isolation needs network egress controls. For a proxied route, final name resolution is delegated to the trusted upstream proxy.
- Interactive browser actions can mutate site state and have the same tool permissions as other tools; deployments needing read-only browsing should restrict the tool or require approval.

### Repository and documentation conventions

- `docs/` records only current landed behavior and knowledge; entry and level rules are in [docs/README.md](README.md). Lower levels link to upper constraints instead of repeating them.
- Temporary scripts, probes and drafts go in the ignored `temp/<session ID or title>/`; builds, tests and runtime do not depend on `temp/`.
- Local profile details and cross-project maintenance belong in `AGENTS.md` and `.local/`, both ignored by Git.
- Changing code, defaults, action contracts or release metadata updates the owning documentation level and regression tests.

## Flows and issue bucket

Project flows are split into the main flow (trunk), special cases (branches) and an issue bucket. The main flow covers the vast majority of changes; a special case states its trigger, the added/removed/replaced steps relative to the main flow, where it rejoins the main flow and how it is verified; anything neither covers goes to the issue bucket for periodic agent review.

### Main flow

1. **Change and verify.** Confirm the owning documentation level and affected DSH web/tools seam; update tests and docs together. Run `npm run check` (syntax checks + manifest/locale/icon checker) and `npm test` (`node test/run.mjs`; copies sources to a temp copy, links DSH peers, runs offline `node --test`). Set `BROWSER_TEST_ENDPOINT` to include the opt-in real-browser smoke test.
2. **Version and publish.** Sync `package.json` version, `package-lock.json` root version, README current version/release notes, locale metadata and the awesome entry. Commit/push `main`; publish to npm (new package first publish needs one manual granular token; afterwards tag `vX.Y.Z` triggers CI trusted publishing with provenance and tag/package agreement assertion).
3. **Problem handling.** Existing flows handle known failures by their module rules. Anything neither the main flow nor a special case explains: preserve config, logs and reproduction evidence without retrying uncertain requests/actions, record a de-identified entry in the issue bucket, and fix the owning level plus regression tests before closing the entry.

### Special cases

| Trigger | Steps relative to the main flow | Rejoin and verification |
| --- | --- | --- |
| Browser endpoint or existing default context | Ordinary mode reuses the endpoint's existing default context or creates one shared context; explicit proxy ignored for browser pages, overrides that the existing context cannot apply are rejected with hint to use `isolated: true`; page-scoped routing has documented best-effort limits | Use `isolated: true` or trusted egress when needed, return to main flow; verify with `test/browser.test.mjs`, `test/settings.test.mjs` |
| Client-side redirect/reload replaces document mid-read or navigation timeout | Snapshot retried/rejected when URL/document-generation/navigation sequence changes; timeout returns rendered page only under the retention conditions, otherwise browser failure not fabricated HTTP 200 | Return to main fetch path; verify with `test/browser.test.mjs` |
| HTTP document receives interactive action or `auto` sees a challenge/JS shell | Static documents reject interactive actions with reopen-with-`mode:"browser"` error; `auto` escalates to live browser only on documented evidence; non-escalating transport errors keep original error and short diagnostic | Follow the error/hint, return to main flow; verify with `test/web-run.test.mjs`, `test/browser.test.mjs` |
| Destination blocked or redirect over cap | Reject with `WEB_BLOCKED_URL` in both tiers and every observed hop; sixth redirect rejected before send; `allowPrivateAddresses` opts into local/intranet destinations | Return to main fetch path; verify with `test/policy.test.js`, `test/browser.test.mjs` |
| External endpoint context has service workers/popups or WebSocket route conflict | Service workers not blocked in external default context, popup first request cannot be intercepted, redirect dispatched before passive stop, WebSocket routing unavailable if another client owns binding; these are reported/limited rather than silently fixed | Use `isolated: true`/trusted egress when strict isolation matters; verify with `test/browser.test.mjs` |
| Settings save conflict/invalid fields or probe isolation | Save validates candidate before `configEditor`; conflicting source/target or override fields rejected; probes use isolated context/temporary profile so they do not contend for `userDataDir` and leave default context pages untouched | Fix settings and save, return to main flow; verify with `test/settings.test.mjs` |
| DSH `0.2.2-rc.5` vs `0.3.0-rc.3` tool-registry semantics | Transitional in `0.1.3`: detect the modern `ToolsService` by `getAll`; use `host: 'independent'` and `ToolDefinition.guidance` with unconditional per-agent `web_fetch` deny, while the legacy path keeps `systemPrompt.section` and the visible-tool check before `restrict`; the bundle patch overrides DSH 0.3's `preset-chat` allow list and fetch setting for Chat. The release after `0.1.3` removes the legacy branch and narrows the ranges to DSH `0.3.x` | Rejoin the normal tool path; verify with `test/web-run.test.mjs` and run `npm test` against both DSH installations until the legacy branch is removed |

### Issue bucket and review

The issue bucket records unknown scenarios outside the main flow and known special cases, plus items awaiting a decision because evidence is missing. The machine issue bucket is `.local/issues.md`, ignored by Git.

1. Merge duplicates; record first/last date, known occurrence count, impact, de-identified evidence, status, next review date and conclusion. Mark unknown counts as unknown and never double-count one event.
2. Before a write-capable maintenance task starts, check the review date per `AGENTS.md`; review all open items on the first maintenance after 7 days since the last review, and earlier when the same issue recurs or affects usability. Read-only tasks only report findings and do not edit records or widen authorization.
3. Answer both questions below for each open item and record the trade-off. Fix reproducible common defects in the main flow; add a special case with a clear trigger and regression tests; keep observing with the next evidence to collect when evidence is insufficient; record the closure basis when resolved or no longer applicable.
4. Update the review date and conclusion after a full review; never mark unreviewed items handled. There is no background scheduled job.

### The two questions

Maintain every main-flow step, special case and issue-bucket item by asking the same two questions:

1. If the exception did not happen this time, what did the ordinary user pay extra for it?
2. Would this work still be timely if done only after signs appear?

If the extra cost and timing trade-off cannot be stated, do not add the step or branch; keep observing or record it in the issue bucket.

## Repository layout

| Path | Content |
| --- | --- |
| `index.js` | Tool registration, `Config` schema, defaults and exports |
| `lib/` | Tool dispatch/document store, HTTP tier, browser tier, classification/policy, proxy bridge/test, settings RPC |
| `client.js` | Settings page client |
| `test/` | Offline tests and opt-in real-browser smoke |
| `scripts/check-manifest.mjs` | Release checks |
| `cordis.patch.yml`, `locale/`, `assets/icon-180.png`, `icon.svg`, `contrib/` | Bundle patch, metadata, icons and awesome entry |
| `docs/` | Current state and knowledge docs, entry in [docs/README.md](README.md) |
| `temp/`, `AGENTS.md`, `.local/` | Ignored temporary work, local maintenance and issue bucket |
