# Requirements and configuration

This page lists requirements, settings-page behavior and the complete config field table for the `web-run` profile row; the settings page writes a validated candidate through `configEditor` and restarts the plugin.

Open **Plugins → Web run** to configure the browser backend and limits. The
page reads the running row config and saves a validated candidate through the
profile's configEditor; the plugin restarts after a save. Only fields changed
by the saving page are merged into the current row, the response carries the
resulting effective config including concurrent changes from other pages, and
untouched fields keep their stored raw `!!js` expressions. The basic form shows
browser source (`auto`, `local`, or `endpoint`), an **Auto browser target**
selector (`local` or `endpoint`) when the source is `auto`, the **Use isolated
anonymous context** toggle, the matching local executable path plus profile
directory (when not isolated) or connection protocol/endpoint fields, and the
HTTP(S) proxy. Source and target fields share one draft, so switching between
`auto`, `local` and `endpoint` keeps already filled local and endpoint values
without clearing the other side. When the isolated-context toggle is off, the
proxy row is disabled/greyed with an explanation: ordinary browser pages keep
the persistent profile or endpoint context's own proxy settings and ignore the
configured value (HTTP static fetches still use it), and enabling isolated mode
makes the field editable and effective for browser contexts. The proxy row has
a **Test** button that probes reachability from the DSH Host process, and the
visible local/endpoint row has a **Test browser** button that connects/launches
the configured browser and renders a trivial probe document. When the test must
create a context it uses an isolated probe context (and a temporary profile for
local ordinary launches) so it does not contend with a running instance for
`userDataDir`; on an endpoint that already exposes a default context it just
opens and closes a probe page there without modifying that context. All limits
and advanced fields are folded under **Advanced options**.

## Requirements

- **DeepSeek Harness** `0.3.0-rc.3` through `0.3.x` (`engines.dsh`
  `>=0.3.0-rc.3 <0.4.0-0`) with its `@deepseek-ai/dsh-web`,
  `@deepseek-ai/dsh-http-proxy`, `@deepseek-ai/dsh-tools` peers
  (`>=0.3.0-rc.3 <0.4.0-0`) and `@deepseek-ai/schemastery` (`>=3.19.0 <4.0.0`).
  Node.js `>=24.9.0` is required by the plugin; DSH `0.3.0-rc.3` itself
  requires Node.js `^24.22.3 || >=26.13.1`. On DSH `0.3.0-rc.3`, the bundle
  patch overrides the built-in `chat` preset to allow `web_search` and
  `web_run` and disable `web_fetch` there.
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
| `isolated` | `false` | Open a fresh isolated anonymous context per render/live document instead of the default ordinary page. Local launches then use `chromium.launch`, ignore `userDataDir`, and apply the explicit browser proxy; endpoints create/close an isolated context per document instead of reusing the existing default context. When false, ordinary browser pages ignore the explicit browser `proxy` setting (the settings field is disabled and shows the reason). |
| `browserEndpoint` | `""` | Existing browser endpoint: a CDP URL (`http://host:port`, `ws://host/devtools/browser/…`) or a Playwright browser-server URL (`ws://host:port/…`). Empty uses `$DSH_BROWSER_ENDPOINT` when source resolves to endpoint, otherwise launches locally. Stored even when source is `local` so switching back reuses it. |
| `connectMode` | `auto` | `cdp` connects with `connectOverCDP`; `endpoint` connects with `chromium.connect`; `auto` infers from the endpoint URL. |
| `chromeExecutablePath` | `""` | Local Chrome/Chromium executable path; empty auto-detects an installed browser. The plugin never downloads one. |
| `userDataDir` | `""` | Persistent profile directory for ordinary local launches. Empty uses the per-user plugin data directory (Linux `~/.local/share/dsh-web-run/chromium-profile`, macOS `~/Library/Application Support/dsh-web-run/chromium-profile`, Windows `%LOCALAPPDATA%\dsh-web-run\chromium-profile`). Supports `~` paths; ignored when `isolated` is true. |
| `connectOptions` | `{}` | Extra options for Playwright `connect`/`connectOverCDP`. |
| `connectTimeoutMs` | `5000` | Connection timeout in milliseconds. |
| `launchOptions` | `{}` | Extra options for local launch (`chromium.launch` or `launchPersistentContext`); `launchOptions.args` is merged after derived args. |
| `launchArgs` | `[]` | Additional Chromium launch arguments; the AutomationControlled default is always kept. |
| `headless` | `true` | Whether a local launch is headless. |
| `chromiumSandbox` | `false` | Enable Chromium sandbox for local launches; requires host support and weakens isolation when off. |
| `chromeChannel` | `""` | Local launch channel, e.g. `chrome` or `chromium`. |
| `waitUntil` | `load` | Navigation condition: `load`, `domcontentloaded`, `networkidle` or `commit`. |
| `browserTimeoutMs` | `15000` | Navigation/action timeout in milliseconds. |
| `maxResponseBytes` | `5000000` | HTTP body byte cap. |
| `maxBodyChars` | `100000` | Decoded text body and stored document character cap. HTML is preprocessed and cut at `maxHtmlChars` before conversion, then the resulting Markdown is capped here. |
| `maxHtmlChars` | `400000` | HTML character cap processed before conversion in both HTTP and browser tiers, applied after non-content blocks are stripped. Content beyond the cut is unavailable; raise it to include more source HTML. |
| `minTextChars` | `300` | Visible-text threshold for the JavaScript-shell check. |
| `userAgent` | `""` | User-Agent for both tiers; empty keeps each tier's own identity. |
| `ignoreHttpsErrors` | `false` | Ignore TLS certificate errors in the browser tier. |
| `proxy` | `""` | Explicit HTTP(S) proxy URL (`http://` or `https://`) for HTTP static fetches and isolated browser contexts; ignored for ordinary browser pages when `isolated` is false (the settings field is disabled with an explanation). Empty follows the DSH proxy policy. SOCKS proxies are rejected. |
| `requestTimeoutMs` | `30000` | Overall safety deadline for one `web_run` call; also the tool-call timeout budget. |
| `allowPrivateAddresses` | `false` | Permit loopback, private, link-local and shared/CGNAT destinations. |
| `maxBrowserConcurrency` | `2` | Maximum concurrent browser renders; extra work waits FIFO. |
| `browserIdleTimeoutMs` | `60000` | Idle milliseconds before closing the shared browser when no live page is open; `0` disables. |
| `blockResourceTypes` | `["image","font","media"]` | Playwright resource types aborted in the browser tier. |
| `maxLiveSessions` | `4` | Maximum live browser pages globally. |
| `maxDocuments` | `8` | Maximum open documents per agent/session; LRU evicted. |
| `documentTtlMs` | `1800000` | Idle expiry for documents and live pages; `0` disables. |
| `actionSettleMs` | `250` | Wait after a browser interaction before snapshotting. |
| `renderSettleMs` | `2000` | Conditional wait for a shell-like live page to finish asynchronous rendering, for hydration DOM nodes to stabilize before an `open`/`reload` first snapshot, or for request/navigation activity triggered by a browser action to go quiet, before snapshotting; `0` disables these waits, and each wait never exceeds `browserTimeoutMs` or the request deadline. An `auto`-mode HTTP shell fallback may extend the wait past `renderSettleMs` while tracked request activity is pending, up to `browserTimeoutMs`/deadline. |
| `maxOutlineItems` | `40` | Ceiling for outline headings per result; scaled by `response_length` (short 10, medium 24). |
| `maxControls` | `30` | Ceiling for browser controls extracted and assigned refs per snapshot; displayed controls are scaled by `response_length` (short 15, medium 20). Use `outline` with `response_length: "long"` to show more. When extraction hits this ceiling, the controls list adds a note that more controls may exist without refs (target them with `selector`/`label` or raise this limit). |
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
    # Set isolated: true to apply the explicit proxy, plugin User-Agent/TLS
    # overrides, or get a fresh context per document; false reuses the
    # endpoint's ordinary context and ignores the explicit browser proxy.
    isolated: false
    connectOptions:
      headers: { Authorization: 'Bearer <token>' }
    # Or a CDP endpoint:
    # browserEndpoint: 'http://127.0.0.1:9222'
    # connectMode: cdp
```

Playwright browser servers use `connectMode: endpoint` (`chromium.connect`); CDP
endpoints use `connectMode: cdp` (`connectOverCDP`). `connectMode: auto` infers
the protocol from the endpoint URL.

The bundle patch disables the official host fetch tool while keeping search:

```yaml
- id: tool-web
  name: '@deepseek-ai/dsh-tool-web'
  config:
    search: true
    fetch: false
    searchTimeoutMs: 60000
```

On DSH `0.3.0-rc.3` the global `tool-web` row is already disabled and each agent
preset carries its own `tool-web` row with `fetch: true`; the plugin's per-agent
`web_fetch` deny hides it in those presets (including under PTC roots). The
bundle patch also overrides the `preset-chat` row with the full built-in Chat
plugin list, changing its `tool-registry-native` allow list to
`[web_search, web_run]` and its `tool-web` row to `fetch: false`. A profile
patch keyed by `preset-chat` is applied after bundle patches and replaces that
entire list.
