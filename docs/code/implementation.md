# Code-level implementation and invariants

## Source map

| File | Role |
| --- | --- |
| `index.js` | Plugin exports, `Config`, tool schema, registration and DSH integration |
| `lib/web-run.js` | Dispatch, document store, formatted results and cursors, live snapshots and action coordination |
| `lib/document.js` | Markdown conversion, line/heading model, DOM controls, target resolution and focus |
| `lib/search.js` | Matching passes, source coordinates, hit pagination, compact rows and related controls |
| `lib/http-tier.js`, `lib/fetch-utils.js` | HTTP transport, redirects, response limits; shared cancellation, bounded cleanup and diagnostic redaction |
| `lib/browser.js` | Browser connection, `openLive`, routing, leases and cleanup |
| `lib/classify.js`, `lib/policy.js` | Shell/challenge evidence, destinations, media, redaction, HTML preprocessing |
| `lib/proxy-bridge.js`, `lib/proxy-test.js` | Loopback proxy routing and Host-side proxy checks |
| `lib/settings-rpc.js`, `client.js` | Connection RPC and settings UI |
| `scripts/check-manifest.mjs` | Version, distribution, locale and icon checks |

## Invariants

- Registration and unregistration must be symmetric, including scopes already alive at plugin load. Check native and PTC visibility, including execution-host wrappers. See [plugin and DSH boundary](../architecture.md#plugin-and-dsh-boundary).
- `open` validates the initial destination for its tier. HTTP sends validate each new redirect target once; standalone HTTP use still validates the first hop. See [destination policy](../architecture.md#destination-policy).
- `open` and `find` share search. Keep fence spans from content analysis; map unescaped and visible hits back to stored Markdown for deduplication and cursor calculation. The exact pass needs no map for plain lines or queries without escapable punctuation. Retain only displayed hits while counting the rest. A preview position is a presentation choice, not a precondition for keeping the document. See [actions and results](../modules/actions-and-results.md).
- A control's short row hint is not an identity. A complete first-cell label can carry a DOM row UID for checking a single-record search; never manufacture refs from row positions or use that UID as a click target.
- Keep `HttpTier`'s byte and text cuts separate through conversion. `applyParsed` derives the overall truncation flag from these causes and the HTML and stored Markdown cuts, never the other way around. Keep raw transport errors in `cause`; log the failure class and sanitize diagnostics before shortening them.
- Cut HTML on a Unicode boundary. Pass the parsed body to Turndown so parsing consumes only one initial newline in `pre`. Size code fences for closing runs indented by up to three spaces. Only whitespace-separated closing hashes are Markdown syntax; `F#` is a complete heading name.
- HTML tables use the existing Turndown pass, not a conversion of each cell's HTML. Keep direct children only: Domino's `rows` and `cells` include descendants of nested tables. Avoid `outerHTML` fallbacks, which can expose hidden content and make every row share one line. Preserve literal pipes, line breaks, links, spans and fenced code.
- Functions sent to `page.evaluate` or `locator.evaluate` must run without a module closure. `extractControlsInPage` handles snapshots, labels, target checks and focus in the same serialized function. `selectOptionInPage` leaves one weak reference in the document's ref store so the snapshot can verify the original node without a second lookup. Classify before paging; include keyboard-only state in grouping and deltas. Never infer a permanent blocker from viewport position alone or a transient hit test. Test serialization, not just callback names.
- A live snapshot must describe one document generation. Validate navigation and page markers before publication, keep refs on other outline pages and never transfer a ref to a replacement node. A queued cancellation does not close an untouched page. Automatic reclamation skips in-progress operations. See [lifecycle](../architecture.md#document-and-browser-lifecycle).
- Settings RPC uses the owner-checked Connection channel. Reject expression nodes in edited fields before merging them into the editor's raw row. Validate `fiber.resolveConfig(next)` inside the edit callback; read `fiber.effectiveConfig` only for the reloaded result. See [settings](../modules/configuration.md).

## Tests

- `npm run check`: syntax and manifest checks.
- `npm test`: `test/run.mjs` stages sources in a disposable copy and links DSH peers there. `test/policy.test.js` covers parsing, classification, destination checks and DOM helpers. `test/web-run.test.mjs` covers document operations, result windows, sparse and placeholder arguments through the registered DSH tool, and live action flows. `test/browser.test.mjs` exercises connection, routing, cancellation, concurrency and resource ownership through the live path. `test/settings.test.mjs` covers RPC, validation and settings persistence.
- `BROWSER_TEST_ENDPOINT=http://127.0.0.1:9222 npm test` or `BROWSER_TEST_ENDPOINT=ws://127.0.0.1:3000/chromium/playwright npm test` adds the real-browser tests in `test/manual-smoke.mjs`, including keyboard-only and below-fold controls, multiline labels, node replacement, option reorder, rollback and redaction. Without an endpoint they are skipped.
- `npm run benchmark`: requires an installed DSH with `dsh-tool-web` and `dsh-token-meter` (set `DSH_INSTALL_DIR` if needed). No external requests or model calls. `test/benchmark.mjs` feeds identical HTML to the official `formatFetchOutput` and the plugin. Each HTTP row verifies the requested evidence in both results. `fetchCall`/`runCall` estimate tool-call messages (arguments and framing); `fetchResult`/`runResult` estimate returned messages. `calls` and `requests` count `web_run` invocations and mock HTTP fetches (asserted to be one); the baseline is one `web_fetch` call. Projected schemas are measured separately. These estimates exclude system prompts, context replay, provider caching and billing effects.

`section` starts with a known `pattern`; `section-preview` discovers the hit via a preview then `find`. Both read the range only if the hit lacks heading context and check the expected heading afterwards. In the 300-section fixture this costs about 103 tokens in one call or 175 in two, respectively. `lookup/inline` verifies a Chinese phrase across emphasis. Full reads use `long` windows after the preview. `long-line` looks up a key after 9,000 characters and follows the returned context cursor to verify a price outside the snippet, without using the price as a search term.

`First-find evidence` checks positive and negative queries on one stored document, including Chinese text, links, mixed escapes, hidden content and code. It counts missing answers and unexpected lines, times repeated `find` calls after conversion (p50/p95, not pass thresholds), and separately checks that only the loading fixture opens the simulated browser. These fixtures test the evidence delivered to the model, not the correctness of a model's final answer.

### Paired model measurements

`npm run benchmark:usage < temp/ab/pairs.json` compares **supplied** DSH `tokenUsage` snapshots. It never reads sessions, contacts a provider or assumes token prices. Keep only counters and verdicts in the ignored file. Example input with synthetic numbers:

```json
[
  {
    "model": "provider/model", "task": "section/300", "cache": "warm",
    "baseline": {"correct": true, "end": {"uncachedInputTokens": 100, "outputTokens": 40, "cacheReadTokens": 500, "cacheWriteTokens": 0}},
    "candidate": {"correct": true, "end": {"uncachedInputTokens": 95, "outputTokens": 30, "cacheReadTokens": 500, "cacheWriteTokens": 0}}
  }
]
```

Run both variants with the same route, settings, task, source and grading rule. Measure cold and deliberately warmed prefixes separately (`cold` / `warm`); verify the cache counters where supported. A fresh session alone does not establish a cold prefix, and reusing a `doc_id` is not a model cache hit. Exclude warm-up turns. DSH's projection is cumulative: for each variant record `end` after the whole task, plus `start` of the same shape immediately before it unless starting from zero. Don't mix unrelated work into that interval. DSH can display missing cache counters as zero; do not infer a hit rate if the provider does not report them.

Supply one pair per repetition. Grade the **final answer** independently against the expected evidence. Totals include failures and retries; `uncachedPerCorrect` and `outputPerCorrect` divide those totals by correct tasks, or report `null` for zero successes. Compare success counts alongside costs, never substitute the offline estimates for these measurements.

### Browser benchmark

`test/browser-sample.mjs` uses the same records as `records/lookup` (12 rows with 24 action links). The default driver executes the plugin's serialized callbacks against a local Domino document. `BROWSER_TEST_ENDPOINT=http://127.0.0.1:9222 npm run benchmark` runs the browser flows against an actual endpoint instead, serving the fixture temporarily on a reachable local interface. No model calls are made.

Each flow starts with a new document. The lookup must include the price and column names. Interaction uses the Edit ref associated with `item-4` and checks the resulting heading, not just click success. The per-step totals exclude cleanup. `requests` counts `/records` requests to the fixture server (zero for the offline DOM). Example offline estimates for DSH `0.3.0-rc.3`:

| Browser flow | Open | Outline | Click | Total |
| --- | ---: | ---: | ---: | ---: |
| Lookup by pattern | 113 | — | — | 113 |
| Open for interaction → click | 217 | — | 117 | 334 |
| Lookup → click (use the returned ref) | 113 | — | 117 | 230 |
| Lookup → outline → click (explicit refresh) | 113 | 162 | 117 | 392 |

Only the read-only lookup has a direct static equivalent: `web_fetch` costs about 220 tokens and HTTP `web_run` about 101. Compare interactive sequences with the same actions, not with a fetch that cannot click.

### Table benchmark

The two 100-row references differ only in the first row: `rich` wraps a link in a list and adds a second list item. `lookup` passes the key in row 97, not the expected value. Checks require the column names, the key, the default and its guide on the correct row. `full` verifies every row. `lookup/wide` checks a price in the last column after a long middle field.

Example estimates with DSH `0.3.0-rc.3` (call + result tokens, not billing figures or test thresholds):

| Task | `web_fetch` | `web_run` | `web_run` calls |
| --- | ---: | ---: | ---: |
| `lookup/plain` | 1363 | 103 | 1 |
| `lookup/rich` | 3569 | 103 | 1 |
| `lookup/wide` | 273 | 108 | 1 |
| `full/plain` | 1363 | 1296 | 2 |
| `full/rich` | 3569 | 1301 | 2 |

These savings depend on markup and task. For example, reading the entire 300-section article still costs about 4% more than one `web_fetch`.
