# Project-level description

## Purpose

`dsh-web-run` replaces the model-facing `web_fetch` tool with `web_run` where available, keeping the official `web_search`. Its goal is to answer a question about a page with fewer calls and fewer model-visible tokens, without making the rest of the page unreachable. It supports reusable HTTP documents and live patchright Chromium pages. It does not implement search, screenshots or image generation.

## Current state and host baseline

- Package `0.2.4`. Keep `package.json` and `package-lock.json` root versions in sync.
- DSH `0.3.0-rc.3` through `0.3.x` (`>=0.3.0-rc.3 <0.4.0-0`), with required peers `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-web` and `@deepseek-ai/dsh-http-proxy` in that range and `@deepseek-ai/schemastery` `>=3.19.0 <4.0.0`. The plugin needs Node.js `>=24.9.0`; DSH `0.3.0-rc.3` needs `^24.22.3 || >=26.13.1`.
- Runtime dependencies: `impit`, `patchright` (includes the Playwright client), `turndown`, `@joplin/turndown-plugin-gfm`, `@mixmark-io/domino`.
- Prefer npm installs: DSH Git update checks cannot update this repository's SHA-256 commits in place. Release mechanics are in the [README](../README.md).

## Scope and constraints

### Product scope

- The plugin owns request dispatch, extraction, navigation, targeting, resumable results and cleanup. DSH owns search, tool permissions, profile storage and global proxy configuration. See [architecture](architecture.md) for the integration boundary.
- Documents are in-memory, per-agent derived state. Restart or plugin reload invalidates IDs. Browser cookies and local storage are shared by default; use `isolated: true` for anonymous contexts. See [document and browser lifecycle](architecture.md#document-and-browser-lifecycle).
- A response budget limits what goes into one message, not where the next read can start. Source and storage limits are separate: a document cut by those limits must say so. See [actions and results](modules/actions-and-results.md).

### Data and safety

- Treat external content as untrusted data. Redact sensitive query, fragment and embedded-credential values (including bracketed or camelCase parameter names) in displayed URLs and Markdown targets. Never commit credentials, profiles, cookies or test artifacts.
- Enforce the [destination policy](architecture.md#destination-policy) at the actual request boundary. DNS checks cannot pin final addresses. Proxied resolution and strict isolation depend on the trusted upstream and deployment egress controls.
- Site interactions can have side effects. Deployments needing read-only access should restrict or require approval for the tool. Do not repeat an uncertain action to recover a snapshot.

### Repository and documentation conventions

Document current behavior at the [owning level](README.md). Update affected tests and docs together. Local environment, restart and maintenance instructions belong in ignored `AGENTS.md` and `.local/`. Temporary evidence belongs in ignored `temp/<session ID or title>/`. Commit, push, tag and publish only after acceptance and an explicit request.

## Flows and the two questions

### Main flow

1. Start from a URL, using `web_search` only if discovery is needed. Use `open` with a literal `pattern` when the target is known.
2. Fetch HTTP once, classify the bytes already received and store a readable document. Return short text directly, matching lines, or a preview with the next position.
3. Stop when the answer is present. Otherwise reuse `doc_id`: `find` for wording, `outline` for structure, `read_range` for context. Continue from the returned position rather than reopening the URL.
4. Close live pages when done. Idle and capacity cleanup reclaim unused state.

### Special cases

| Trigger | Change to the main flow | Rejoin and verify |
| --- | --- | --- |
| Interaction is intended | Open directly in `browser` mode instead of doing an HTTP probe | At step 3 use the live controls, act once, check the delta and refresh only if needed; test ref identity and target resolution |
| A page changes during an action | Keep the original element and verify the selected label and value after settling | At step 3 verify reorder, rollback and replacement; inspect an unconfirmed result instead of replaying the action |
| All callers cancel during browser startup | In step 2 delay a retry until the previous browser has finished closing | Test pending startup and late close together; resume step 2 or stop at the retry's deadline |
| Calls overlap on a document | Queue reads and close behind earlier work before acquiring browser capacity | At step 3 read the published snapshot or stop if closed; test cancellation on either side of slot handoff |
| A control has keyboard access but no pointer target | Preserve its ref, show a `press` hint and refuse `click` if still blocked | At step 3 choose the intended action explicitly; verify that a rejected click dispatches neither a click nor a key |
| Challenge, likely shell or recoverable transport failure | Try a live page in step 2; don't reject usable text or controls just because the text didn't change | Return to step 3 on success; test static short pages, slow rendering, unresolved loading screens and challenges separately |
| Markup interrupts a phrase | Only after a literal miss, look for the same wording across inline formatting | At step 3 use the original positions; verify code, links and pagination separately |
| A hit needs its section, another column or a record's action | Add bounded local evidence only when it can be associated with that hit | Stop or act at step 3; use range/outline for incomplete or ambiguous evidence |
| Hit beyond the first read window of a long line | Return its position with the snippet, not intervening text | At step 3 read from that position; verify the original text even after escapes, and keep match pagination independent |
| Output window ends | Continue with the next line, first-line offset or outline item | Stay at step 3; verify that paging misses no matches, links or controls and does not refetch HTTP |
| Source or storage limit cuts a document | Distinguish unavailable source from omitted output | Report the relevant limit at step 3; do not claim missing text is absent from the original |

For an unknown scenario, keep reproducible evidence rather than a permanent rule. Once confirmed, fix the owning layer and add a regression or describe the new special case and its rejoin point.

### The two questions

1. What does the ordinary user pay if the exception does not happen?
2. Would handling it only after evidence appears still be timely?

| Decision | Ordinary cost | Can it wait? |
| --- | --- | --- |
| Keep a reusable document | Parsing and bounded memory | No: refetching may change the page or lose live state |
| Recheck apparent static content | Test the converted body, not a second request | Only a loading/empty body with shell evidence can justify an extra browser attempt |
| Project visible wording | No projection on an exact hit; extra local scan on a miss | Yes: try exact text first; keep code literal |
| Include local evidence | Small extra output for sparse hits; fit regular rows to the existing width | Wait for an actual hit, not an extra call for its surrounding page |
| Locate a hit deep inside a line | No extra output for hits reachable in the first short read | Give the cursor when formatting that hit; waiting for a failed read wastes a whole window |
| Return an outline or more results | Tokens and potentially another call | Yes: defer until requested; include the next position and live targets when useful |
| Launch Chromium and wait for rendering | Startup, page resources and latency | Yes for static reads; no for explicit interaction |
| Distinguish keyboard and pointer access | Local style and geometry checks in existing page calls, no extra output for ordinary controls | Show the exception with the ref; recheck before dispatch because the page can change |
| Validate a new destination or a mutation target | Request checks or one retained element handle; select verification uses the existing snapshot | No: a wrong request or click cannot be undone by checking later |
| Wait for an abandoned launch | No wait without a cancelled startup | Only until the next launch: starting sooner can contend for the same profile |
| Reserve the document before browser work | A local queue; only overlapping calls on that document wait for it | No: a stale read or early close is already visible by the time the action starts |

Measure task completion, calls, request count and estimated call/result tokens against the same `web_fetch` content. Report schema cost separately. Full reads can cost more than one direct fetch. See [benchmark and tests](code/implementation.md#tests).

## Repository layout

See the [source map](code/implementation.md#source-map) for runtime, settings and tests. Bundle integration is in `cordis.patch.yml`, `locale/` and the icons; `scripts/check-manifest.mjs` checks release metadata.
