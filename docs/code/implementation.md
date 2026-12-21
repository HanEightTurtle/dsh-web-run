# Code-level implementation and invariants

## Source map

| File | Role |
| --- | --- |
| `index.js` | Plugin exports, `Config`, tool schema, registration and DSH integration |
| `lib/web-run.js` | Dispatch, document store, formatted results and cursors, live snapshots and action coordination |
| `lib/document.js` | Markdown conversion, line/heading model, DOM controls, target resolution and focus |
| `lib/http-tier.js`, `lib/fetch-utils.js` | HTTP transport, redirects, response limits and error classification |
| `lib/browser.js` | Browser connection, `openLive`, routing, leases and cleanup |
| `lib/classify.js`, `lib/policy.js` | Shell/challenge evidence, destinations, media, redaction, HTML preprocessing |
| `lib/proxy-bridge.js`, `lib/proxy-test.js` | Loopback proxy routing and Host-side proxy checks |
| `lib/settings-rpc.js`, `client.js` | Connection RPC and settings UI |
| `scripts/check-manifest.mjs` | Version, distribution, locale and icon checks |

## Invariants

- Registration and unregistration must be symmetric, including scopes already alive at plugin load. Check native and PTC visibility, including execution-host wrappers. See [plugin and DSH boundary](../architecture.md#plugin-and-dsh-boundary).
- `open` validates the initial destination for its tier. HTTP sends validate each new redirect target once; standalone HTTP use still validates the first hop. See [destination policy](../architecture.md#destination-policy).
- `open` and `find` share literal search; snippets come from the stored Markdown even for unescaped matches. A preview position is a presentation choice, not a precondition for keeping the document. See [actions and results](../modules/actions-and-results.md).
- HTML tables use the existing Turndown pass, not a conversion of each cell's HTML. Keep direct children only: Domino's `rows` and `cells` include descendants of nested tables. Avoid `outerHTML` fallbacks, which can expose hidden content and make every row share one line. Preserve literal pipes, line breaks, links, spans and fenced code.
- Functions sent to `page.evaluate` or `locator.evaluate` must run without a module closure. A mock returning values by callback name alone cannot verify this. Test the serialized callback as well as the calling workflow.
- A live snapshot must describe one document generation. Validate navigation and page markers before publication, keep refs on other outline pages and never transfer a ref to a replacement node. A queued cancellation does not close an untouched page. Automatic reclamation skips in-progress operations. See [lifecycle](../architecture.md#document-and-browser-lifecycle).
- Settings RPC uses the owner-checked Connection channel. Only explicit saves call `configEditor`; merge changed fields into the current row without literalizing untouched raw `!!js` expressions.

## Tests

- `npm run check`: syntax and manifest checks.
- `npm test`: `test/run.mjs` stages sources in a disposable copy and links DSH peers there. `test/policy.test.js` covers parsing, classification, destination checks and DOM helpers. `test/web-run.test.mjs` covers document operations, result windows, DSH integration and live action flows. `test/browser.test.mjs` exercises connection, routing, cancellation, concurrency and resource ownership through the live path. `test/settings.test.mjs` covers RPC, validation and settings persistence.
- `BROWSER_TEST_ENDPOINT=http://127.0.0.1:9222 npm test` or `BROWSER_TEST_ENDPOINT=ws://127.0.0.1:3000/chromium/playwright npm test` adds the real-browser tests in `test/manual-smoke.mjs`. Without an endpoint they are skipped.
- `npm run benchmark`: requires an installed DSH with `dsh-tool-web` and `dsh-token-meter` (set `DSH_INSTALL_DIR` if needed). No external requests or model calls. `test/benchmark.mjs` feeds identical short, sectioned and link-heavy HTML to the official `formatFetchOutput` and the plugin. It verifies requested evidence and a single HTTP fetch, then estimates the call and result messages for each task. `open` with a known `pattern` is reported separately from discovery via `open` then `find`. Full reads use `long` windows after the preview. The tool definition estimate uses the projected schema and is reported separately; these figures exclude system prompts, context replay and provider billing effects.

### Browser benchmark

`test/browser-sample.mjs` uses the same records as `records/lookup` (12 rows with 24 action links). The default driver executes the plugin's serialized callbacks against a local Domino document. `BROWSER_TEST_ENDPOINT=http://127.0.0.1:9222 npm run benchmark` runs the browser flows against an actual endpoint instead, serving the fixture temporarily on a reachable local interface. No model calls are made.

Each flow starts with a new document. The lookup must include the price and column names. Interaction uses the Edit ref associated with `item-4` and checks the resulting heading, not just click success. The per-step totals exclude cleanup. Example offline estimates for DSH `0.3.0-rc.3`:

| Browser flow | Open | Outline | Click | Total |
| --- | ---: | ---: | ---: | ---: |
| Lookup by pattern | 115 | — | — | 115 |
| Open for interaction → click | 217 | — | 117 | 334 |
| Lookup → outline → click | 115 | 162 | 117 | 394 |

Only the read-only lookup has a direct static equivalent: `web_fetch` costs about 220 tokens and HTTP `web_run` about 101. Compare interactive sequences with the same actions, not with a fetch that cannot click.

### Table benchmark

The two 100-row references differ only in the first row: `rich` wraps a link in a list and adds a second list item. `lookup` passes the key in row 97, not the expected value. Checks require the column names, the key, the default and its guide on the correct row. `full` verifies every row. A single list previously forced the entire table into one HTML line.

Example estimates with DSH `0.3.0-rc.3` (call + result tokens, not billing figures or test thresholds):

| Task | `web_fetch` | `web_run` | `web_run` calls |
| --- | ---: | ---: | ---: |
| `lookup/plain` | 1363 | 103 | 1 |
| `lookup/rich` | 3569 | 103 | 1 |
| `full/plain` | 1363 | 1296 | 2 |
| `full/rich` | 3569 | 1301 | 2 |

These savings depend on markup and task. For example, reading the entire 300-section article still costs about 4% more than one `web_fetch`.
