# Limitations and operational boundaries

This page records operational limitations and residual risks of `web_run`. Normal behavior and lifecycle are owned by [architecture.md](../architecture.md); configuration fields are in [configuration.md](configuration.md); action contracts and bounds are in [actions-and-results.md](actions-and-results.md). Constraints already stated there are linked rather than repeated here.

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
- An endpoint started by someone else is only as stealthy as that browser.
  `patchright` only patches a browser it launches; use a stealth Chromium image
  or a stealth browser behind the endpoint when that matters.
- A browserless/Chromium image does not solve Cloudflare interactive challenges
  by itself. Escalation and challenge-evidence rules are in
  [architecture.md](../architecture.md#how-a-fetch-is-served); a page that
  remains behind a challenge is reported as an error instead of being returned
  as content.
- **External endpoint and remote-browser routing have best-effort boundaries.**
  Normal endpoint context reuse, page-scoped routing limits and remote endpoint
  proxy rules are documented in
  [architecture.md](../architecture.md#how-a-fetch-is-served) and
  [architecture.md](../architecture.md#browser-proxy-routing). In addition,
  downloads follow the endpoint browser's own behavior; page-level download
  cancellation is best-effort when the driver does not report downloads (for
  example a CDP default context connected with `noDefaults`, which the plugin
  uses to preserve that context's settings). Use `isolated: true` or trusted
  network egress controls when strict isolation is required.
- **Local browser sandbox is off by default.** `chromiumSandbox: false` keeps
  container compatibility; untrusted pages should run with sandboxing enabled
  where supported, or in an isolated remote browser. Pointing `userDataDir` at a
  desktop browser's live profile is discouraged because a running browser holds
  the profile lock and recent Chrome policies limit automating the main profile.
  Sandboxing weakens isolation when disabled and needs host support; see the
  field default in [configuration.md](configuration.md#configuration).
- **Rendered DOM is serialized before size caps apply.** Both tiers strip
  non-content HTML and cut source HTML at `maxHtmlChars` before conversion as
  described in [architecture.md](../architecture.md#how-a-fetch-is-served), but
  rendered DOM is serialized by `page.content()` first, so a very large DOM can
  consume memory before truncation. Truncated documents identify which limit cut
  the content; later content is unavailable until the limit is raised or the
  page is reopened.
- **Control hints are not a guarantee of click success.** The preflight
  recognizes clear blockers such as an empty clip, disabled pointer events
  without an eligible descendant, and some positions unreachable by scrolling.
  Scrollable offscreen targets and uncertain cases (overlays, animations,
  complex clips and nested scrolling) remain subject to normal driver checks
  and timeouts. A `press` hint does not guarantee the site binds a given key.
- **Bounded waiting can still end in an unresolved or stale state.** Wait
  bounds, hydration stability and shell evidence are owned by
  [architecture.md](../architecture.md#how-a-fetch-is-served). A page that needs
  longer than `browserTimeoutMs`/the request deadline, or whose network activity
  finishes without rendering content, can still be reported as an unresolved
  shell; hydration that finishes after the wait can replace nodes and invalidate
  refs, in which case stale refs fail explicitly and the model refreshes with
  `outline`. When a snapshot is still unrendered, the result says so and
  recommends `outline`; content that arrives after the wait needs that refresh.

The DNS-rebinding/egress boundary and in-memory document-state boundary are
owned by [project.md](../project.md#scope-and-constraints) and
[architecture.md](../architecture.md#destination-policy); this page adds no
separate policy.
