# Project documentation

`docs/` records the current landed state of the plugin and knowledge that moves with the repository. It does not hold machine profile paths, credentials or temporary investigations. Each constraint is written once at the level that owns it; lower levels link rather than repeat.

| Level | Document | Records | Does not repeat |
| --- | --- | --- | --- |
| Project | [project.md](project.md) | Purpose, current version and host baseline, scope/non-goals, data and repository conventions, flows and issue-bucket review | Module fields, function-level flow |
| Architecture | [architecture.md](architecture.md) | Plugin/DSH boundary, request flow, document/browser lifecycle, destination policy, browser proxy routing | Single configuration field, source-line walkthrough |
| Module | [modules/actions-and-results.md](modules/actions-and-results.md) · [modules/configuration.md](modules/configuration.md) · [modules/limitations.md](modules/limitations.md) | `web_run` modes/actions/results and bounds; requirements and full config table; operational limitations | Constraints already stated above |
| Code | [code/implementation.md](code/implementation.md) | Source map, invariants, test touchpoints | Restatement of upper-level rules |

Machine profile details, local deployment and cross-project maintenance stay in the ignored `AGENTS.md` and `.local/`. Session scripts and drafts go in the ignored `temp/<session ID or title>/`. The user-facing reference remains [README.md](../README.md).

## Topic index

| Topic | Entry |
| --- | --- |
| Purpose, version baseline, scope, documentation rules | [project.md](project.md) |
| Main flow, special cases, issue bucket and the two questions | [Flows and issue bucket](project.md#flows-and-issue-bucket) |
| Plugin boundary, request pipeline, document/browser lifecycle, destination policy, proxy routing | [architecture.md](architecture.md) |
| Modes, actions, parameters, result formats and `response_length` bounds | [modules/actions-and-results.md](modules/actions-and-results.md) |
| Requirements and configuration fields | [modules/configuration.md](modules/configuration.md) |
| Limitations and operational boundaries | [modules/limitations.md](modules/limitations.md) |
| Source map, invariants and tests | [code/implementation.md](code/implementation.md) |
| Install, basic configuration and development | [README.md](../README.md) |

## Documentation checks

- Changing the host peer baseline, package version or publish metadata updates [project.md](project.md#current-state-and-host-baseline), [README.md](../README.md), `package.json`, `package-lock.json`, locale metadata and the awesome entry.
- Changing actions/result formats/bounds updates [modules/actions-and-results.md](modules/actions-and-results.md) and `test/web-run.test.mjs`.
- Changing destination policy, escalation, browser/proxy routing, lifecycle or refs updates [architecture.md](architecture.md) and `test/browser.test.mjs`, `test/policy.test.js`.
- Changing config fields or defaults updates [modules/configuration.md](modules/configuration.md), `index.js` `Config`, `client.js` and tests.
- Changing limitations/known caveats updates [modules/limitations.md](modules/limitations.md) and [README.md](../README.md) where user-facing.
- Verification is offline: `npm run check`, `npm test`; real browser smoke is opt-in via `BROWSER_TEST_ENDPOINT`.
