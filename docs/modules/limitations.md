# Limitations and operational boundaries

This page carries the operational limits of `web_run`. Architecture and lifecycle live in [architecture.md](../architecture.md); configuration fields live in [configuration.md](configuration.md); action bounds live in [actions-and-results.md](actions-and-results.md).

- `web_run` has no `search` action by design; use the official `web_search`.
- **The Chat preset override mirrors the shipped DSH 0.3.0-rc.3 list.** The
  bundle patch replaces the complete `preset-chat` plugin list to allow
  `web_search` and `web_run` and disable `web_fetch`; DSH preset overrides do
  not merge future built-in list changes, so a later DSH release that changes
  the Chat preset needs this copy updated, and a user profile patch keyed by
  `preset-chat` wins over it.
- **Prompt guidance shadows mirror DSH 0.3.0-rc.3 `dsh-tool-web` wording and
  scoping.** That package decides `tool:web_fetch` and `tool:web_search`
  visibility from its own Agent tool registry rather than the resolved tool
  scope, so the plugin shadows both sections on each agent scope with the
  official strings (empty while hidden, search-only for `web_search` once fetch
  is hidden). Shadow visibility reads resolved tools and, for PTC roots, the
  selected root's `bindings()` through the ToolsService root lookup. A later
  DSH release that changes the section names, strings or root API needs this
  copy updated; unloading the plugin restores the official sections and tool.
- No screenshot/image action is implemented; results are text and bounded
  document state.
- An endpoint started by someone else is only as stealthy as that browser.
  `patchright` only patches a browser it launches; use a stealth Chromium image
  or a stealth browser behind the endpoint when that matters.
- A browserless/Chromium image does not solve Cloudflare interactive challenges
  by itself. A page that remains behind a challenge is reported as an error
  instead of being returned as if it were content. Weak challenge phrases are
  matched only against visible text (inline scripts/data mentioning "captcha"
  do not trigger it); errors/debug logs include the matched static marker.
- Control refs are stable per document generation and removed refs are never
  reused, so a stale ref fails instead of targeting another control. After a
  navigation or DOM-changing action, use the refs shown in the latest result or
  call `outline` to confirm current controls. A full reload or cross-document
  navigation starts a new document generation, so ref numbers restart and
  pre-reload numeric refs must not be reused.
- **Normal endpoint pages reuse the endpoint browser's default context.** They
  share its cookies/storage and inherit its proxy, User-Agent, TLS, download and
  service-worker settings. The explicit browser `proxy` setting is ignored in
  that mode (the settings field is disabled with an explanation; HTTP static
  fetches still use the configured proxy), while `userAgent`/`ignoreHttpsErrors`
  overrides and a DSH proxy route for the target are rejected instead of being
  silently ignored; set `isolated: true` for a fresh isolated context where the
  proxy applies. Existing service workers in that browser are not blocked by
  page-scoped routing, and page-level destination checks do not see
  service-worker-originated requests. Page-scoped routing also cannot intercept a
  popup's very first request in an external default context (owned contexts use
  context-level routing), cannot stop a redirect hop before it is dispatched,
  and cannot install WebSocket routing when another client already owns that
  context's WebSocket binding. Downloads also follow the endpoint browser's own
  behavior; page-level download cancellation is best-effort when the driver does
  not report downloads (for example a CDP default context connected with
  `noDefaults`, which the plugin uses to preserve that context's settings). Use
  `isolated: true` or trusted network egress controls when strict isolation is
  required. Shared ordinary pages also share cookies/local storage across
  documents, agents and sessions by design.
- **Remote browser routing is best-effort.** A browser on another machine or
  container cannot reach the loopback bridge. In isolated mode the context gets
  at most one unauthenticated HTTP(S) proxy and a Chromium bypass list; redirects
  and subresources cannot be validated at the local connection layer. An
  endpoint's existing default context keeps its own network stack. Use a trusted
  network egress policy with remote endpoints; authenticated proxies are refused
  for remote endpoints.
- **Local browser sandbox is off by default.** `chromiumSandbox: false` keeps
  container compatibility; untrusted pages should run with sandboxing enabled
  where supported, or in an isolated remote browser. Pointing `userDataDir` at a
  desktop browser's live profile is discouraged because a running browser holds
  the profile lock and recent Chrome policies limit automating the main profile.
- **Interactive browser actions can mutate site state.** `web_run` uses the
  same tool permissions as other tools; deployments that need read-only
  browsing should restrict the tool or require approval. Plugin-owned contexts
  block service workers, cancel downloads and close popups, which may break some
  sites; an endpoint's external existing default context keeps its browser's own
  service-worker and download behavior.
- **HTML is serialized and preprocessed before caps apply.** Both tiers strip
  non-content HTML and cut source HTML at `maxHtmlChars` before conversion;
  `maxBodyChars` then caps the stored document (and text bodies). Rendered DOM
  is serialized by `page.content()` first, so a very large DOM can still consume
  memory before truncation. Truncated documents identify which limit cut the
  content; later content is unavailable until the limit is raised or the page
  is reopened. Downloads are disabled in plugin-owned contexts and best-effort
  cancelled on managed pages of an external endpoint default context.
- **Asynchronous rendering and route changes are bounded.** A shell-like live
  page gets a conditional wait of up to `renderSettleMs` (never beyond
  `browserTimeoutMs`) before snapshots. A browser action that triggers
  document/fetch/xhr/script activity or a main-frame navigation also waits for
  that activity to go quiet, without adding a fixed delay to actions that do
  nothing. Pages with short but already rendered content (for example a small
  interactive SPA page below `minTextChars`, or a short static page with classic
  scripts) are not treated as unrendered shells. The pending hint requires
  explicit shell evidence (app mount marker, empty mount point, dynamic/module
  script or framework markup), not only two classic scripts. If a snapshot still
  looks like an unrendered JavaScript shell, the
  result says so and recommends `outline` to refresh; content that arrives
  after the wait still needs that refresh. Hydration/framework pages (framework
  markers, module or dynamic scripts) get a bounded DOM-identity stability wait
  before the first `open`/`reload` snapshot; hydration that finishes after the
  wait can still replace nodes and invalidate refs, in which case stale refs
  fail explicitly and `outline` refreshes them. An `auto`-mode HTTP shell waits
  for live visible text to differ from the HTTP shell before it is reported as
  unresolved; pending tracked network activity extends the wait beyond
  `renderSettleMs` up to `browserTimeoutMs`, while a page that needs longer
  than that (or whose network activity finishes without rendering content) can
  still be reported as unresolved.
- **The destination check is done before transport and on each browser/HTTP
  hop; it does not pin the DNS answer used by the transport against a later
  DNS rebind.** For strict SSRF isolation combine this policy with network
  egress controls. For a proxied route, final name resolution is delegated to
  the trusted upstream proxy; a local DNS failure is fail-closed only for
  direct routes. Non-local reserved ranges are allowed; with a fake-IP resolver
  the egress rules of the local proxy/TUN decide the actual destination.
- Document state is derived in memory, not in the session log; after a DSH
  restart or plugin reload, old `doc_id`s are gone and the model must reopen the
  URL. IDs carry a per-runtime prefix, so a stale `doc_id` fails as unknown
  instead of aliasing a document created after the reload.
