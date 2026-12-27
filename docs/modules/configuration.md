# Requirements and configuration

Open **Plugins → Web run** to configure the browser backend and limits. DSH's
`configEditor` saves to the profile patch, or to the shared home patch if it
overrides the `web-run` configuration. A home edit affects every profile using
that override. The current row is complete: a save changes only the edited
fields, preserves untouched raw `!!js` expressions and does not restore omitted
fields from lower layers. The form accepts literal values only. On save, the
host validates the merged row with its expressions freshly evaluated. After
the plugin restarts, the form shows the running configuration, including
changes from other pages, and clears prior test results.

The basic form shows browser source (`auto`, `local`, or `endpoint`), the **Use isolated
anonymous context** toggle, the matching local executable path plus profile
directory (when not isolated) or connection protocol/endpoint fields, and the
HTTP(S) proxy. Source and target fields share one draft, so switching between
`auto`, `local` and `endpoint` keeps already filled local and endpoint values
without clearing the other side. The explicit proxy is always editable because
HTTP uses it independently of browser isolation. Ordinary browser pages retain
their existing policy; isolated pages use the override. The proxy row has
a **Test** button that probes reachability from the DSH Host process, and the
visible local/endpoint row has a **Test browser** button that connects/launches
the configured browser and renders a trivial probe document. When the test must
create a context it uses an isolated probe context (and a temporary profile for
local ordinary launches) so it does not contend with a running instance for
`userDataDir`. In ordinary mode an existing endpoint context is checked for
incompatible overrides (`userAgent` and `ignoreHttpsErrors`) before a probe
page is opened there. The test does not exercise a site's proxy route. Plugin
unload cancels pending browser tests. All limits and advanced fields are folded
under **Advanced options**.

## Requirements

- DSH baseline, peer ranges, Node requirement and bundle/preset integration:
  see [project.md](../project.md#current-state-and-host-baseline) and
  [architecture.md](../architecture.md#plugin-and-dsh-boundary).
- **A browser** for live pages or forced browser mode: either a running CDP
  endpoint or Playwright browser server, or an existing local Chrome/Chromium
  executable (configured by path or auto-detected in common system install
  locations and per-user Windows paths). Static HTTP documents never need one.
  A Playwright browser server and the bundled client should use a compatible
  Playwright version (this bundle pins the patchright/Playwright 1.62 line,
  matching DSH's bundled Playwright gateway).

## Configuration

Set fields under the `web-run` row in the profile patch. Every field has a
default.

| Field | Default | Meaning |
| --- | --- | --- |
| `browserSource` | `auto` | `auto` uses `browserEndpoint`, then `$DSH_BROWSER_ENDPOINT`, then local launch when neither is set. `local` ignores endpoints. Setting `endpoint` or editing its endpoint requires a valid configured URL or environment fallback; unrelated saves do not require a browser. |
| `autoTarget` | `endpoint` | Legacy compatibility only: `auto` with `autoTarget: local` is shown as `local`. Selecting `auto` again restores endpoint discovery. |
| `isolated` | `false` | Open a fresh isolated anonymous context per live document instead of the default ordinary page. See [architecture.md](../architecture.md#how-a-fetch-is-served). |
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
| `proxy` | `""` | Explicit HTTP(S) proxy URL (`http://` or `https://`) for HTTP static fetches and isolated browser contexts; ignored for ordinary browser pages when `isolated` is false. Empty follows the DSH proxy policy. SOCKS proxies are rejected. |
| `requestTimeoutMs` | `30000` | Overall safety deadline for one `web_run` call; also the tool-call timeout budget. |
| `allowPrivateAddresses` | `false` | Permit loopback, private, link-local and shared/CGNAT destinations. |
| `maxBrowserConcurrency` | `2` | Maximum concurrent browser renders; extra work waits FIFO. |
| `browserIdleTimeoutMs` | `60000` | Idle milliseconds before closing the shared browser when no render or live page remains; `0` disables. |
| `blockResourceTypes` | `["image","font","media"]` | Playwright resource types aborted in the browser tier. |
| `maxLiveSessions` | `4` | Maximum live browser pages globally. |
| `maxDocuments` | `8` | Maximum open documents per agent/session; LRU evicted. |
| `documentTtlMs` | `1800000` | Idle expiry for documents and live pages; `0` disables. |
| `actionSettleMs` | `250` | Wait after a browser interaction before snapshotting. |
| `renderSettleMs` | `2000` | Conditional rendering/activity settle wait before snapshots; `0` disables these waits. Wait scope and extension rules are owned by [architecture.md](../architecture.md#how-a-fetch-is-served), and each wait never exceeds `browserTimeoutMs` or the request deadline. |
| `maxOutlineItems` | `40` | Ceiling for outline headings per result; scaled by `response_length` (short 10, medium 24). |
| `maxControls` | `30` | Browser controls extracted per window (display up to 15 short, 20 medium). Follow the next `outline` position for later controls. |
| `maxLinks` | `30` | Ceiling for HTTP links shown in outline; scaled by `response_length` (short 8, medium 18). |
| `maxFindMatches` | `20` | Ceiling for matching lines returned by `find`; scaled by `response_length` (short 10, medium 15). |
| `findContextChars` | `100` | Ceiling for characters per `find` snippet; scaled by `response_length` (short 75, medium 90). |
| `maxRangeLines` | `500` | Ceiling for lines returned by `read_range` (short 30, medium 60). Long reads can use the character budget even on documents with many short lines. |
| `maxRangeChars` | `8000` | Ceiling for characters returned by `read_range`; scaled by `response_length` (short 2000, medium 4500). |
| `openPreviewLines` | `12` | Maximum preview lines (short 6, medium 10 for partial previews; the whole document may use this ceiling if it fits the character budget). |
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

Preset override and prompt-shadow mechanics are owned by
[architecture.md](../architecture.md#plugin-and-dsh-boundary); the fact that the
Chat list is a copied mirror and a profile `preset-chat` patch replaces the
whole list are recorded in [limitations.md](limitations.md).
