# dsh-web-run

A DeepSeek Harness bundle that replaces the official `web_fetch` tool with a
single `web_run` tool (keeping the official `web_search` tool). `web_run`
supports token-efficient document operations over HTTP and full interaction on
a live patchright-driven Chromium page:

- `open`: load a URL. `mode: "http"` stores a static document; `mode: "browser"`
  opens a live interactive page; `mode: "auto"` uses fast impersonated HTTP and
  opens a live browser page when the HTTP result looks like a bot challenge or a
  client-rendered JavaScript shell. Supply `pattern` to get matching lines in
  the first call, or `lineno` to jump to a preview. Short documents can fit
  in one reply. Sparse hits can include a nearby heading; a unique live table
  key can return the row's action refs. Use `outline` for full lists.
- `response_length`: `short` (default), `medium` or `long` scales the output
  budgets for one call without exceeding configured ceilings.
- `outline`: list headings plus links (HTTP) or interactive controls with
  numeric refs (browser). Follow `outline start=…` for the next window.
  `[press, not click]` marks a focusable control without a usable pointer
  target. Use `press` with the intended key; `click` never sends keys instead.
- `find` / `read_range`: search stored Markdown and unescaped wording, with a
  labeled same-line visible-text fallback, or read a bounded line range without
  returning the whole page. Reuse `doc_id` and the suggested `start` and
  `char_offset` to continue without another HTTP request.
- `click`, `type`, `select`, `press`, `scroll`, `back`, `forward`, `reload`:
  operate on a live browser page by control ref, CSS selector, or visible label.
  Control refs stay stable for a document and removed refs are never reused.
  Results report bounded content/heading/control changes and focus moves when
  the URL stays the same. Disabled targets/options and non-editable `type`
  targets fail fast instead of waiting for the action timeout; untargeted
  `type` requires an editable focused element. `maxControls` limits a single
  page of controls, not which elements you can reach.
- `close`: close a document and its live page; in isolated mode this closes that
  document's isolated context, while an ordinary shared page closes only its
  own page.

Static HTTP documents support `open`, `outline`, `find`, `read_range`, and `close`.
Calling `click` (or another interactive action) on a static document fails with
an error telling the model to reopen the URL with `mode: "browser"` instead of
pretending to click.

Displayed URLs and Markdown link/image targets redact sensitive query, fragment
and embedded-credential values (including bracketed or camelCase parameter names
such as `token[]`, `auth[token]` and `accessToken`). Before HTML is converted
and bounded, comments and non-content blocks (`script`, `style`, `noscript`,
`template`, `svg`, `iframe`) are stripped so large page heads do not hide the visible
content; live page snapshots retry when a client-side redirect replaces the
document mid-read. Both HTTP and browser tiers strip non-content HTML and cap
source HTML at `maxHtmlChars` before conversion, then cap the stored Markdown at
`maxBodyChars`; truncated results name the limit that applied. A shell-like
browser page waits up to `renderSettleMs` for asynchronous rendering before the
first snapshot after open or reload, and hydration/framework pages wait a
bounded time for DOM nodes to stabilize so early control refs survive hydration;
an `auto`-mode shell waits for live visible text to change from the HTTP shell
(extending past `renderSettleMs` while request activity is pending, up to
`browserTimeoutMs`). Unchanged text alone is not a failure if the page has
readable content or usable controls. Actions that trigger navigation wait for
activity to go quiet, while
still-unrendered snapshots say to call `outline` to refresh.

Browser pages open as an **ordinary page** by default: a local launch uses one
persistent profile (`launchPersistentContext`, directory configured by
`userDataDir` or a per-user plugin data directory), and an endpoint connection
reuses the endpoint browser's existing default context when it has one (or
creates one shared context for that connection). Each live document gets
its own tab/page and closes only that page, while cookies, local storage and
logins persist and are shared across documents, agents and sessions for as long
as the profile/shared context lives (a plugin-created endpoint context is not
persisted across browser reconnects). Set `isolated: true` to restore a fresh
anonymous context per document (for a local launch this uses `chromium.launch`
and ignores `userDataDir`). While `isolated` is off, the explicit browser proxy
setting is ignored for ordinary pages, so those pages keep the persistent profile or
endpoint browser's own proxy settings; the configured proxy still applies to
HTTP static fetches and to browser contexts when `isolated: true`.

Search is deliberately not part of `web_run`: use the official `web_search` to
discover URLs, then `web_run` to open them. The bundle's `cordis.patch.yml`
disables the host `web_fetch` tool (`@deepseek-ai/dsh-tool-web` `fetch: false`,
`search: true`). Where `web_run` is available the plugin hides inherited
`web_fetch` and adjusts stale prompt guidance. The restrictions are scoped
to the agent and removed on unload.

Loopback, private, link-local and shared (carrier-grade NAT) destinations are
blocked by default in both tiers, including redirects and browser subresources;
enable `allowPrivateAddresses` to opt in. Other non-public ranges are not
blocked, so IPv4 fake-IP DNS answers in `198.18.0.0/15` (Clash/Mihomo, sing-box
and Surge style local proxies), documentation and benchmarking ranges are
allowed as returned; with a fake-IP resolver the local proxy/TUN egress rules
decide the actual destination. Destination checks resolve names before
connecting and on each hop, but they do not pin the resolved address against
DNS rebinding; for strict SSRF isolation combine the policy with network egress
controls (see [docs/modules/limitations.md](docs/modules/limitations.md#limitations-and-operational-boundaries)). Local browsers route every HTTP request and CONNECT tunnel through a loopback
bridge that validates the destination and applies the DSH proxy policy per URL;
proxy credentials are added only by the bridge when connecting to an upstream
HTTP(S) proxy and are never exposed to the browser context. Explicit SOCKS
proxies are rejected. Service workers are blocked and popups are closed in
isolated contexts and persistent local launches; browser WebSocket destinations
are validated too. A remote browser endpoint cannot use the loopback bridge and
is best-effort for redirect/subresource routing; an endpoint's existing default
context keeps its own proxy, User-Agent, TLS, download and service-worker
settings. In ordinary endpoint mode the explicit `proxy` override is ignored, while
`userAgent` or `ignoreHttpsErrors` overrides (and a DSH proxy route the existing
context cannot apply) are rejected with a hint to set `isolated: true`. Shared
ordinary endpoint pages inherit browser state and may
contain existing service workers, and page-scoped routing cannot intercept a
popup's very first request in an external default context or stop a redirect hop
before it is dispatched; use `isolated: true` or a trusted network egress policy
when strict isolation is required. Documents and live browser
pages are bounded per agent/session by count and idle TTL (expired pages are
actively reclaimed), and the shared browser is closed when no render or live
page remains.

Open **Plugins → Web run** to edit the settings. Timeouts, limits, User-Agent,
headless mode, launch options, document/action bounds and destination policy live
under **Advanced options**. See [docs/README.md](docs/README.md) for the documentation index; modes and actions are in
[docs/modules/actions-and-results.md](docs/modules/actions-and-results.md).

## Documentation

Current state, architecture, module and code constraints are in [docs/README.md](docs/README.md); flow splitting, unknown-scenario handling and the two questions are in [docs/project.md](docs/project.md#flows-and-the-two-questions). Local profile details and cross-project maintenance stay in the ignored `AGENTS.md` and `.local/`; session scripts and drafts go in the ignored `temp/<session ID or title>/`.

## Requirements

- DeepSeek Harness `0.3.0-rc.3` through `0.3.x` (manifest `engines.dsh`
  `>=0.3.0-rc.3 <0.4.0-0`) with the `@deepseek-ai/dsh-web`,
  `@deepseek-ai/dsh-http-proxy`, `@deepseek-ai/dsh-tools` peers
  (`>=0.3.0-rc.3 <0.4.0-0`) and `@deepseek-ai/schemastery`
  (`>=3.19.0 <4.0.0`). The plugin requires Node.js `>=24.9.0`; DSH `0.3.0-rc.3`
  itself requires Node.js `^24.22.3 || >=26.13.1`.
- On DSH `0.3.0-rc.3`, the bundle patch also overrides the built-in `chat`
  preset's plugin list so Chat allows `web_search` and `web_run` and disables
  `web_fetch` there. A profile-level `preset-chat` override replaces that whole
  plugin list, so if you customized Chat yourself, add `web_run` to its
  `tool-registry-native` allow list (and remove `web_fetch`).
- **A browser** for live pages and forced browser mode: an existing local
  Chrome/Chromium executable (configured by path or auto-detected in common
  system install locations), or a running CDP / Playwright browser-server
  endpoint. The plugin never downloads a browser. Static HTTP documents never
  need one. Local launches disable the Chromium sandbox by default for container
  compatibility (`chromiumSandbox: false`); enable it when the host supports
  Chromium sandboxing. Interactive browser actions have the same tool
  permissions as other tools and can submit forms or change site state; use DSH
  tool restrictions or approval policies when a deployment needs read-only
  browsing.
- Runtime dependencies: `impit`, `patchright`, `turndown`,
  `@joplin/turndown-plugin-gfm` and `@mixmark-io/domino`.

## Install

Install the bundle from **Plugins → Add plugin** in DSH (or with
`plugin_manager`'s `install_bundle`) from npm:

```text
dsh-web-run
```

Use the Plugins page or `install_bundle` for a managed install; in DSH
`0.3.0-rc.3`, `dsh plugin add` also installs the package and adds a newly
installed bundle to the profile's selected bundle list. Available versions:

```sh
npm view dsh-web-run version
```

The repository can also be installed from Git pinned to a full commit, but
prefer the npm package for normal use. Current DSH Git update checks accept
only 40-character commit hashes, while this repository uses SHA-256
64-character commits, so a Git install cannot be updated in place through
DSH's Update action. A local directory `link:` install is also supported for
development.

The package's `cordis.patch.yml` disables the official `web_fetch` tool, keeps
`web_search`, and inserts the `web-run` row, so a normal install needs no manual
YAML. Removing the bundle restores the official `web_fetch` tool; the official
web fetch provider stays mounted but is unused while `web_fetch` is disabled.

Release publishing runs in CI: pushing a `vX.Y.Z` tag triggers the `publish`
workflow, which fails if the tag and `package.json`'s `version` disagree and
otherwise publishes through npm's trusted publisher. No npm token is stored in
the repository or in Actions secrets. The very first publish of a new package
name must be done once with a manual granular npm token (`npm publish --access
public`) because npm cannot pre-bind a trusted publisher before the package
exists; bind the trusted publisher to this repository and `publish.yml`
afterwards for tag-driven releases.

## Configuration

The basic form configures browser source (`auto`, `local`, or `endpoint`),
whether to use an isolated anonymous context, the local executable path and persistent profile
directory, endpoint and connection protocol, and HTTP(S) proxy. Local launches
default to an ordinary persistent profile so cookies and logins survive between
calls; endpoints default to the endpoint browser's ordinary context. Enable
`isolated` to open a fresh anonymous context per document. The proxy remains
editable and testable for HTTP in both modes. `auto` uses a configured endpoint,
then `$DSH_BROWSER_ENDPOINT`, otherwise local launch. Switching sources keeps
the other source's draft values.
User-Agent, headless mode, Chromium sandbox, navigation
condition, timeouts, limits, launch arguments, document/action bounds,
destination policy and the advanced JSON fields live under **Advanced
options**. Saving writes the row config through the profile's config editor and
restarts the plugin. The complete field table and defaults are in
[docs/modules/configuration.md](docs/modules/configuration.md#configuration).

## Development

```sh
npm ci
npm run check   # syntax and manifest checks
npm test        # offline policy, HTTP, tool and fake-browser tests
npm run benchmark  # offline web_fetch comparison using an installed DSH
```

The [benchmark](docs/code/implementation.md#tests) compares estimated call
and result costs for the same HTML and evidence. Locating part of a long page
can save substantial context; reading every window can cost more than a single
`web_fetch`. Schema cost is shown separately. Estimates are not billed tokens.

`npm test` runs the unit suites in a throwaway copy of the package, so the
plugin directory keeps no `node_modules` links that could shadow the profile's
resolution. `npm version` and `npm publish` run `npm run check && npm test`
through `preversion` and `prepublishOnly`. The tests use the peers from the
local DSH installation when present, otherwise the peers installed by `npm ci`;
set `DSH_INSTALL_DIR` to point at a specific DSH installation. Set
`BROWSER_TEST_ENDPOINT` to also run the smoke test against a real browser or
Playwright browser server. With no endpoint set, that smoke test is reported as
skipped.

## License

MIT. Current version: `0.2.3`.
