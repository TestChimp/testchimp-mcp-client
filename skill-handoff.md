# Skill handoff: adopt CLI / MCP tool-surface 2.11.0

For the follow-up PR in `testchimphq/testchimp-skills`. Do not publish or merge from this note alone.

## Minimum CLI version

Set `required_cli_version` (and every doc that repeats it) to **2.11.0**.

## Before / after (this package)

| Metric | Before (2.10.3) | After (2.11.0) |
|---|---:|---:|
| Registered tools | 106 | 108 |
| Listed stdio `tools/list` | 106 | 99 |
| Listed hosted `tools/list` | 105 | 98 |
| Stdio list JSON chars | 142100 | 131335 |
| Hosted list JSON chars | 217718 | 173278 |

## New listed tools (prefer these in the skill)

### `query-truecoverage` / CLI `testchimp query-truecoverage`

Parameters:

- `view` (required): `events` | `event-details` | `time-series` | `transition` | `child-tree`
- `eventTitle` (required for `event-details`, `transition`, `child-tree`)
- `nextEventTitle` (required for `transition`)
- `metricType` (optional for `time-series`)
- `baseScope` (preferred) or legacy `baseExecutionScope`
- `comparisonScope` (preferred) or legacy `comparisonExecutionScope` / `coverageScope`

Example invocations (old tool equivalent):

```bash
# was list-rum-environments first, then get-truecoverage-events
testchimp list-truecoverage-dimensions --kind environments
testchimp query-truecoverage --view events --environment QA --relative-window 604800s

# was get-truecoverage-event-details
testchimp query-truecoverage --view event-details --event-title Checkout --environment QA --relative-window 604800s

# was get-truecoverage-event-time-series
testchimp query-truecoverage --view time-series --event-title Checkout --metric-type SESSION_COUNT --environment QA --relative-window 604800s

# was get-truecoverage-event-transition
testchimp query-truecoverage --view transition --event-title A --next-event-title B --environment QA --relative-window 604800s

# was get-truecoverage-child-event-tree
testchimp query-truecoverage --view child-tree --event-title A --environment QA --relative-window 604800s
```

MCP / `--json-input` examples:

```json
{ "view": "events", "baseScope": { "environment": "QA", "timeWindow": { "relativeWindow": "604800s" } }, "comparisonScope": { "environment": "QA", "timeWindow": { "relativeWindow": "604800s" }, "automationEmitsOnly": true } }
```

```json
{ "view": "transition", "eventTitle": "A", "nextEventTitle": "B", "baseScope": { "environment": "QA", "timeWindow": { "relativeWindow": "604800s" } } }
```

### `list-truecoverage-dimensions` / CLI `testchimp list-truecoverage-dimensions`

Parameters:

- `kind` (required): `environments` | `session-metadata-keys` | `event-metadata-keys`
- `eventTitle` (required when `kind=event-metadata-keys`)

```bash
testchimp list-truecoverage-dimensions --kind environments
testchimp list-truecoverage-dimensions --kind session-metadata-keys
testchimp list-truecoverage-dimensions --kind event-metadata-keys --event-title Checkout
```

## Names now hidden from `tools/list` (still callable)

Keep working for older skills and scripts; stop teaching them as the primary path:

- `list-rum-environments`
- `get-truecoverage-events`
- `get-truecoverage-event-details`
- `get-truecoverage-child-event-tree`
- `get-truecoverage-event-transition`
- `get-truecoverage-event-time-series`
- `get-truecoverage-session-metadata-keys`
- `get-truecoverage-event-metadata-keys`
- `get-release-code-coverage` (prefer `get-code-coverage`)

## Unchanged (do not merge in the skill)

- `get-eaas-config` stays listed and standalone
- `create-user-story` / `update-user-story` / `create-test-scenario` / `update-test-scenario` stay separate

## Skill doc edits to make

1. Bump `required_cli_version` to 2.11.0 everywhere it is stated.
2. Point TrueCoverage playbooks at `query-truecoverage` and `list-truecoverage-dimensions`.
3. Keep a short migration map (or point at this package `MIGRATION.md`) so old names remain understood.
4. Prefer `get-code-coverage` over `get-release-code-coverage`.

## Risk flag for skill authors

Some MCP hosts only expose listed tools to the model. Unlisted names remain reachable via CLI and via `tools/call` when the host allows calling by name. Until the skill is updated, older skills that hardcode old names still work against CLI 2.11.0; discovery-only agents will see the new names only.
