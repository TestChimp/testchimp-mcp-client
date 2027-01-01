# Changelog

## Unreleased

### Added

- Hosted MCP: `GET /.well-known/openai-apps-challenge` serves the OpenAI plugin directory domain-verification token from `OPENAI_APPS_CHALLENGE_TOKEN` (`text/plain`, exact body). Unset or blank keeps 404.

### Changed

- `get-execution-history`: the description now says that omitting `testId`, `scenarioId`, and scope returns project-wide history (including recent failures), matching backend PR TestChimp/Aware#653.
- `get-requirement-coverage`: the description now says stories with no scenarios are uncovered when `includeNonCoveredUserStories` is true (including when `includeNonCoveredTestScenarios` is also true), and that `scenarioLifecycleStatuses` filters to draft, ready, or blocked (invalid values such as `approved` return a 400 listing valid statuses). The parameter schema lists those values plus archived, suggested, in progress, and done; unknown strings still parse so the server can return 400.
- Hosted `instructions`, `list-projects` `next_step`, `create-project` `nextStep`, and the no-project 400: in chat-only contexts (ChatGPT, Codex in an empty folder, no repository) pass `projectId` from `list-projects` and proceed; do not write `.testchimp/project.json`. That file remains required for repository workflows (skill, `/testchimp connect-project`, or bind without the skill).
- Listed-tool JSON size ceilings: stdio 153000 → 154000, hosted 198000 → 201000, for the longer read-tool descriptions and advertised `scenarioLifecycleStatuses` values (no new listed tool).

## 2.11.0

### Added

- `query-truecoverage` and `list-truecoverage-dimensions`: broader TrueCoverage read tools (MCP + CLI).
- `AGENTS.md` contributor rules for the listed-tool budget (unlist after a skill transition; removal needs an owner decision), and `npm run check-tool-budget` / `scripts/check-tool-budget.mjs`.
- `unlisted` tool support: registered and callable via `tools/call` / CLI, omitted from `tools/list`.

### Changed

- Hosted binding argument descriptions (`projectId`, `projectApiKey`, `botId`) are shortened; full binding rules move into hosted server instructions. Per-tool text still says prefer `projectId` and never print the key.
- Listed MCP tool count moves from 106 stdio / 105 hosted to 107 / 106 (two new TrueCoverage tools; `get-release-code-coverage` unlisted).
- Hosted server `instructions`, `list-projects` `next_step`, `get-onboarding-status`, and the no-project 400: if the repo has no `.testchimp/project.json`, install the TestChimp skill (`npx skills add testchimphq/testchimp-skills -g -y`) then run `/testchimp connect-project`. An account with no project of its own is offered `create-project` first (confirm the name; never create one unasked). Chat apps with no repo continue setup in a coding agent in the repo. The 400 is rewritten in this client; the backend interceptor message is unchanged.
- If the TestChimp skill was just installed and is not loaded, hosted `instructions`, `list-projects` `next_step`, and `create-project` `nextStep` tell Claude to restart Claude Code (or reload skills) and paste the same request again. If it must proceed without the skill, write `.testchimp/project.json` (`schemaVersion` 1 and `projectId`), tell the user to commit it, and verify with `get-eaas-config` (no CLI, no `testchimp login`).

### Deprecated

- These TrueCoverage names stay **listed** with a deprecation note pointing at the new tool and `view` / `kind` (hiding deferred to a later release, owner decision): `list-rum-environments`, `get-truecoverage-events`, `get-truecoverage-event-details`, `get-truecoverage-child-event-tree`, `get-truecoverage-event-transition`, `get-truecoverage-event-time-series`, `get-truecoverage-session-metadata-keys`, `get-truecoverage-event-metadata-keys`.
- `get-release-code-coverage` is unlisted (still callable); prefer `get-code-coverage`. See `MIGRATION.md`.

## 2.10.3

### Fixed

- `coverage run-batch --layer e2e` no longer creates an empty extra batch and labels that one. `--release` labels coverage only, never test results: it labels the batch the CLI opens, not the ones the Playwright reporter records. Set `TESTCHIMP_RELEASE` to put those runs' results and their coverage in a release. The CLI opens a batch of its own only for deferred collectors (coverage.py, deferred Go, Rust and .NET), and it no longer reports a status for live collectors. It no longer writes `.testchimp-batch-invocation-id` into the repository.
- When `TESTCHIMP_BACKEND_URL` is on this machine and `TESTCHIMP_INGRESS_URL` is not set, ingress calls go to the same address, not to the TestChimp service.
- `coverage doctor` warns when coverage.py is not configured with `sigterm = true`. Without it, a stopped Python server can lose some or all of its data.

## 2.10.2

### Changed

- `get-requirement-coverage`: the description now says that omitting `scope` covers the whole project, and that `rankedScenarios` leaves out archived and suggested scenarios unless `scenarioLifecycleStatuses` lists them.

## 2.10.1

### Fixed

- `coverage run-batch`: when HEAD moves during the test run, for example when another commit lands on the branch, each component still uploads its report. Files that changed between the two commits under its source roots are left out, and the reason says how many. Before, the whole component was dropped with "HEAD changed during the test run".

## 2.10.0

### Added

- `get-release-branch` and `update-release-branch`: read or set the branch releases are made from, for projects with git connected. An empty name restores the repository default; updating needs an org admin. Needs a backend with `POST /api/mcp/get_release_branch` and `/update_release_branch`.

## 2.9.2

### Fixed

- `testchimp migrate` also migrates repos set up with `.testchimp/mcp.json`.
- `coverage run-batch`: when only some of a component's reports are fresh, the reason says which layer setting to change.

## 2.8.1

### Added

- `testchimp allow-required-tools --host <claude-code|codex|cursor> --server-name <name>`: pre-approve only the TestChimp tools the onboarding and QA workflows need. Works on macOS, Linux and Windows, including git worktrees.

### Changed

- `get-onboarding-status` returns `verifyTestsUrl`; `get-release` (with a version) and `upsert-release` return `releaseUrl` for that release (needs a backend that sends them).
- `mark-tests-for-review` applies whenever an agent changes an existing SmartTest, in any workflow.
- Hosted server `instructions` and the `list-projects` / `create-project` descriptions: follow `next_step` from `list-projects`, preferring setup in the web app, with `create-project` as the fallback.
- Agents are told to tell the user when the testchimp skill is missing, and to offer the install command.

## 2.8.0

### Added

- `create-project` (`POST /api/mcp/create_project`, OAuth connections only, organisation admins): create a project for a repo that has none. Returns `{projectId, projectName, workspaceUrl, created, nextStep}`, never an API key. Also a CLI command. Needs a backend with the endpoint.
- Hosted server `instructions`: offer to create a project when the user has none or only the sample project.

### Changed

- `list-projects` results mark the sample project with `isDemo` and include `setupUrl`.

## 2.7.2

### Fixed

- `git-sync` never sends files inside a `.testchimp/` folder within the mapped tests or plans folder, such as the raw coverage the Playwright reporter writes to `tests/.testchimp/coverage/raw/` when it was committed by mistake. One large committed coverage batch could push a sync past the request size limit and drop the whole commit. Deletions of such files are still sent, so anything an older client synced is cleared.
- `git-sync` keeps each request under 28 MB once serialized (the ingest edge refuses bodies over 32 MiB). A change set of tests and plans that cannot fit fails before anything is sent and names the largest files; an OpenAPI tree that would push a request over is skipped with a warning, as for the file limit.

### Notes

- No MCP tool change. `server.json` version is 2.7.2. Do not run `mcp-publisher` from this change.

## 2.7.1

### Changed

- `git-sync` and `git-history` send to the ingest edge by default (`https://ingress.testchimp.io`), which queues syncs durably. A `TESTCHIMP_BACKEND_URL` on a TestChimp host maps to that environment's ingress host (`featureservice-staging` to `ingress-staging`); `TESTCHIMP_INGRESS_URL` still wins, and a self-hosted backend is used as is.

### Notes

- No MCP tool change. `server.json` version is 2.7.1. Do not run `mcp-publisher` from this change.

## 2.7.0

### Added

- `git-history`: for restricted CI sync, an always-on CI job that sends commit metadata (sha, parent shas, generation, first line of the message, commit time) and no file contents or author names. TestChimp uses it for release commit ranges and the branch and commit pickers. Detects GitHub, GitLab and Bitbucket; `--seed` resends the seed history and `--no-fetch` skips the partial-clone fetch. Needs a backend with stored CI history (platform 2.0.21).

### Changed

- `git-sync` sends a per-run `clientRunId` and, when the server queues the sync (202), polls for the result before exiting. Servers that answer synchronously work as before.

### Notes

- No MCP tool change. `server.json` version is 2.7.0. Do not run `mcp-publisher` from this change.

## 2.6.2

### Changed

- `coverage run-batch` reads the environment from `TESTCHIMP_ENV`, then `TESTCHIMP_ENVIRONMENT`, like the Playwright reporter. The environment is optional for code coverage.

## 2.6.1

### Changed

- `get-code-coverage-tree` describes the `ignored` bucket and a node's `ignoreState` (`IGNORED_DIRECT` or `IGNORED_INHERITED`): ignored code sits under paths the team chose to ignore and is not a coverage gap.

### Notes

- Description only; no tool, parameter or response change. `server.json` version is 2.6.1. Do not run `mcp-publisher` from this change.

## 2.6.0

### Added

- `get-code-coverage-tree`: coverage totals of a release by folder and file. Open a path, ask for up to three levels, and count E2E, unit and integration tests in any combination. Needs a backend with `/api/mcp/get_code_coverage_tree`.

### Changed

- `get-code-coverage` returns one short row per function (`compactFunctions`) unless `--full` is given, and takes `--layers` to say which test layers `--states` refers to.
- `get-code-coverage` rejects parameters it does not have, instead of ignoring them.
- Code coverage reads need a plan or grant that includes code coverage, as in the web app.

### Notes

- Tool count 102 to 103. `server.json` version is 2.6.0. Do not run `mcp-publisher` from this change.

## 2.5.2

### Added

- Unit and integration `coverage run-batch` reads `testReports` after the suite exits. The batch opens only `test-report` collectors, accepts a report only when it is newer than the batch start, uploads function evidence, and prints per-component status. The test command exit code is kept. When tests pass and no component is OK, the command exits 1. The batch id marker is written for E2E runs only.
- `coverage doctor` validates `testReports` layers, format, `classesDirs` and `baseDir`. Report freshness is checked after a run, not before. It warns when a source root has no source files.
- A unit component uploads only when every report for that layer is fresh. Istanbul is preferred over lcov only when the Istanbul file itself is fresh. Java and Kotlin report paths join through the shared package index, and an ambiguous suffix match is left unresolved.
- Unit and integration reports also accept `coverage-py-json`, `cobertura` and `go-coverprofile`. Go profile paths join through `go.mod` at the build commit. A report `path` may be a file, a directory, or a glob with `*` and `**`.

### Changed

- Unit and integration batches no longer read E2E deferred collectors such as `coverage-py`. Live collectors stay on the E2E path. Needs `@testchimp/code-coverage` 0.4.1 and a backend that accepts the `test-report` collector.

### Notes

- Tool count unchanged. `server.json` version is 2.5.2. Do not run `mcp-publisher` from this change.

## 2.5.1

### Added

- `testchimp coverage run-batch --layer unit|integration|e2e [--release <label>] -- <cmd>` — opens a **coverage** batch only (not an execution / SmartTest batch), runs the command, finishes deferred collectors, and closes the batch. Passes `layer` and optional `release` on `POST /api/coverage/batch_open`. Use for unit or integration suites after create-release policy sets `code_coverage_unit_batch` / `code_coverage_unit_command`. Deferred collectors that already closed OK are not overwritten on the final close. Needs a backend that accepts `CodeCoverageBatchOpenRequest.layer` / `.release` (dual E2E / non-E2E derived state).

### Notes

- Tool count unchanged (CLI-only command; no new MCP tools). `server.json` version is 2.5.1. Do not run `mcp-publisher` from this change.

## 2.5.0

### Added

- `testchimp coverage doctor` checks `classesDirs` on a `jacoco-tcp` collector (for example `build/classes/kotlin/main` and `build/classes/java/main` for a Kotlin module). An entry that does not exist is a warning (`skipped class dirs that do not exist: ...`) while another entry exists, because a Kotlin-only module has no Java class directory. It is an error naming every configured dir only when none exists. The JaCoCo match check runs against the dirs that exist. `classesDir` works as before.
- Needs `@testchimp/code-coverage` 0.4.0 or newer for Kotlin: `classesDirs` in `.testchimp/coverage.json`, report paths resolved by the declared package (a file whose folder does not match its `package` line keeps its evidence), and JaCoCo 0.8.14 for both the report CLI and the agent, so executed Kotlin `inline` functions are credited.

### Notes

- `testchimp coverage collect` has no JaCoCo flow: `jacoco-tcp` is read live by the Playwright reporter (`@testchimp/playwright` 0.8.0), so `collect` skips it and needs no change for `classesDirs`.

## 2.4.0

### Added

- `rust-llvm-cov` code coverage collector, deferred and live. `testchimp coverage collect --batch <id>` now also finishes deferred `rust-llvm-cov` collectors: it reads the `*.profraw` files from `profileDir`, or copies them out of the container with `container` and `containerProfileDir`, takes the binary from `binary` or copies it out of the container (`containerBinaryPath`), converts them with `llvm-profdata` and `llvm-cov export --check-binary-ids`, and uploads function evidence. A directory with no `.profraw` files is reported as `CODE_COLLECTOR_NOT_COLLECTED` with a reminder that the server must exit cleanly (graceful shutdown, not SIGKILL) and `LLVM_PROFILE_FILE` must point into that folder, never as zero coverage. A profile that does not belong to the binary is reported with its cause (a rebuilt binary, llvm tools from another rustc, a build without `-C instrument-coverage`, an empty profile, or a toolchain too old for `--check-binary-ids`). Live `rust-llvm-cov` collectors are read by the Playwright reporter, so `collect` skips them.
- The llvm tools are looked up from the project directory, so a `rust-toolchain.toml` is honoured. `LLVM_PROFDATA` and `LLVM_COV` override the lookup, and setting only one of them is an error.
- `testchimp coverage doctor` checks `rust-llvm-cov`: the llvm tools, the binary (on the host, or in the running container), the helper status in live mode (with a warning that the reset zeroes startup code), the graceful shutdown requirement in deferred mode, and a smoke check that converts the current profile against the binary (a mismatch of any cause is an error).
- Report paths from another machine (a container build gives `/app/src/main.rs`) are matched to repo files by their `src/...` suffix, also when `sourceRoots` points at the `src` directory itself. This applies to the deferred collectors that share the resolver.
- Needs `@testchimp/code-coverage` 0.3.0 or newer for Rust.

## 2.3.0

### Added

- `go-cover` code coverage collector, deferred and live. `testchimp coverage collect --batch <id>` now also finishes deferred `go-cover` collectors: it reads the Go coverage data (`covmeta.*` and `covcounters.*`) from `coverDir`, or copies it out of the container with `container` and `containerCoverDir`, converts it with `go tool covdata textfmt` and uploads function evidence. A directory with no coverage data is reported as `CODE_COLLECTOR_NOT_COLLECTED` with a reminder that the server must exit cleanly (handle SIGTERM and return from main), never as zero coverage. Live `go-cover` collectors are read by the Playwright reporter, so `collect` skips them.
- `testchimp coverage doctor` checks `go-cover`. Live mode reads the helper's status endpoint and reports its `ready` and `detail` as they are, warns on a non-atomic covermode, and notes that `init()` and server startup code are zeroed by the reset. Deferred mode checks that `go` is installed and warns about graceful shutdown (Playwright `webServer.gracefulShutdown: { signal: 'SIGTERM', timeout: 3000 }`). Both check that a `go.mod` exists for the component.
- Needs `@testchimp/code-coverage` 0.2.0 or newer for Go.

### Changed

- Registry listing copy: `server.json` description now leads with release evidence for the agent's human (100-character MCP registry limit). `package.json` description and README opening line match the longer approved line.

## 2.2.0

### Added

- `testchimp git-sync` — CI command that syncs the mapped folders in `.testchimp/git-sync.yml` (SmartTests, plans, OpenAPI roots) to TestChimp as a CI-workflow git connection. Provider-agnostic: detects GitHub Actions, GitLab CI and Bitbucket Pipelines from their own variables, with `TESTCHIMP_GIT_*` overrides for any other CI (including self-hosted GitLab and Bitbucket via `TESTCHIMP_GIT_HOST_URL`). Needs only `TESTCHIMP_API_KEY` (a CI integration key); no project id. Exits 0 when the key is missing or a full git connection is active. Same logic as the `testchimp/restricted-git-sync` GitHub Action. Mapped paths must stay inside the repository, symlinks are never uploaded, and the command never falls back to workspace credentials or a bot binding. Needs a backend that accepts `hostUrl` on `/api/ci/git/sync`.
- `get-git-folder-mapping` documents the new response fields `gitConnectionKind`, `defaultBranch`, `openapiRootPaths`, `registeredAtMillis`, `lastSyncAtMillis` and `lastSyncCommitSha`; `update-git-folder-mapping` documents that it answers 409 without a full git connection.

- `git-sync` treats a manually started run (GitLab `web`/`api`/`trigger` pipelines, GitHub `workflow_dispatch`) as a full resync, so a person or coding agent can force a sync. Bitbucket's custom pipeline and other CI pass `--force-baseline`.
- `git-sync` resolves OpenAPI specs properly. `openapiRootPaths` entries may be a root file, a folder or a glob (`*`, `**`, `?`, `{a,b}`; folders and globs keep only files with a top-level `openapi` or `swagger` key). The command follows each root's local `$ref`s across the whole repository and uploads exactly that set, so shared schemas outside the spec's folder work; a change to any file in the set re-sends the whole set. A spec with an unresolvable reference is skipped with a warning. `testchimp git-sync --print-trigger-paths` prints the CI path filters. Adds the `yaml` dependency. The server validates each tree with the full OpenAPI parser; when it finds a reference the command did not send, it reports it and the command uploads the missing files in up to three follow-up syncs (tests and plans are not resent). Needs a backend that keeps OpenAPI files referenced from outside the root's folder and reports `openapiGaps` (same release as the CI endpoints).

Tool count stays 102 (no new MCP tools). Needs a backend with the CI-aware `get_git_folder_mapping` / `update_git_folder_mapping` and `hostUrl` on `/api/ci/git/sync` (see AwareRepo). `server.json` version is 2.2.0. Do not run `mcp-publisher` from this change.

## 2.1.0

### Added

- `upsert-release-note` — `POST /api/mcp/upsert_release_note`. Mutating, idempotent. Writes release notes markdown for an existing release (`version` + `content`). The platform stores it as the knowledge file `knowledge/release-notes/<label>.release.md` and links it on the release, so the Release Notes tab shows it without git. Response `{ supportFileId, filePath, created, release }`. CLI: `testchimp upsert-release-note --release <label> --content-file <path>` (or `--content <markdown>`).
- `get-release-note` — `POST /api/mcp/get_release_note`. Read-only. Returns `found`, `supportFileId`, `filePath` and `content` for a release (`version`). CLI: `testchimp get-release-note --release <label>`.
- `get-pathway-coverage` — `POST /api/mcp/get_pathway_coverage`. Read-only. Production request paths that no test exercises, ranked by traffic share, error rate and latency. Each entrypoint reports `percentTrafficFullyTested`, untested pathways and slices; each gap carries an exemplar (the path, the entrypoint's method and path template, and the most common reduced labels) so an agent can write a test for it. Scope with `storyOrdinalIds` (`12` or `US-12`), `scopes`, `release` or `operationKeys`; `includeStoryView` adds the per-story view. Windows: `prodWindowDays` / `testWindowDays`, or an exact test window with `testWindowStartMillis` (inclusive) and `testWindowEndMillis` (exclusive), set together, which overrides `testWindowDays`. The response includes `scopeExecutionCount`, the test window used, and `ignoredBy` on ignored gaps. Needs the `TRACE_COVERAGE` capability on the organization. CLI: `testchimp get-pathway-coverage --story-ordinal-ids 12,US-13 [--folder-path <path> [--artifact-type]] [--scopes <json>] [--release] [--operation-keys] [--prod-environment] [--test-environments] [--prod-window-days] [--test-window-days] [--test-window-start <date> --test-window-end <date>] [--max-entrypoints] [--max-gaps] [--include-story-view]`. Window dates take YYYY-MM-DD, an ISO datetime or epoch millis.
- `get-pathway-coverage-setup-status` — `POST /api/mcp/get_pathway_coverage_setup_status`. Read-only. Enrolled gateways, whether production and test traces have arrived, whether test traffic is tagged, and the next setup step with a hint for the user. Never returns keys. CLI: `testchimp get-pathway-coverage-setup-status`.

- `get-code-coverage` — `POST /api/mcp/get_code_coverage`. Read-only. Optional `release` (latest non-archived catalog release when omitted), `coverageScope` `CHANGED` (default) or `ALL`, optional `functionId` drill-down (missed lines, batches, tests). Same filters as the release alias (`states`, `componentName`, `pathPrefix`, paging). CLI: `testchimp get-code-coverage [--release <v>] [--scope changed|all] [--function-id] …`.
- `get-release-code-coverage` — deprecated alias of `get-code-coverage` with release required and `coverageScope=CHANGED` (`POST /api/mcp/get_release_code_coverage`). Prefer `get-code-coverage`.
- `testchimp coverage release-scan --release <v> [--scope changed|all]` — finds the functions in scope for a release and uploads them to `POST /api/ingest_release_code_change_set` in chunks of up to 1500 (`coverageScope` on the wire). Default `changed` is the delta since the prior release; `all` inventories every function at head (full universe; coexists with the changed set). Source is read from git objects on your machine; only hashes, signatures, paths and line numbers are sent. Components come from `.testchimp/coverage.json` (whole repo if absent). Commits come from the release (project key), or pass `--head-sha` and `--prior-sha` (restricted CI key with scope `ci_code_coverage_ingest`, which cannot read releases). It refuses to guess a first release: use `--first-release` for that. `--dry-run` scans without uploading, `--no-cache` skips `~/.testchimp/cache/code-inventory`, `--json` prints the result. Needs `@testchimp/code-coverage` installed (loaded only when this command runs).

### Fixed

- Story ids such as `US-12` are accepted by `get-pathway-coverage`, `get-feature-flag-coverage` and `set-story-feature-flag-relevance` (tool and CLI). Anything that is not a positive integer or `US-<n>` is rejected instead of reaching the server as null or being dropped.
- `get-pathway-coverage` and `get-feature-flag-coverage` CLI: non-numeric values for number flags (`--max-stories`, `--window-start-millis`, `--window-end-millis`, `--prod-window-days`, `--test-window-days`, `--max-entrypoints`, `--max-gaps`) now fail with a clear error instead of being ignored.

Tool count is now 102. Needs a backend with the pathway, code coverage and release note endpoints (see AwareRepo). `server.json` version is 2.1.0. Do not run `mcp-publisher` from this change.

## 2.0.8

### Added

- `get-feature-flag-setup-status` — `POST /api/mcp/get_feature_flag_setup_status`. Read-only. Whether a flag provider is connected and synced, whether tests have reported flag evaluations, `sourcesSeen` (FRONTEND / BACKEND / FORCED; BACKEND missing usually means `TESTCHIMP_FLAG_ECHO` is off in the test environment), observed and unmapped flag keys, plus `settingsUrl` (Project settings > Integrations > Feature flags) for the user to connect the provider. Never returns credentials; agents never handle provider credentials. CLI: `testchimp get-feature-flag-setup-status`.
- `get-feature-flag-coverage` — `POST /api/mcp/get_feature_flag_coverage`. Read-only. Per-story feature flag arm coverage (`ARM_TESTED`, `ARM_TESTED_FORCED`, `ARM_UNTESTED`, `ARM_IGNORED`) with linked scenarios and covering tests. Untested arms only by default (`untestedOnly`), 20 stories by default (`maxStories`, max 100). Filters: `scopes` (plan FileScope), `storyOrdinalIds`, `branchName`, `environment`, `release`, `windowStartMillis` / `windowEndMillis`. CLI: `testchimp get-feature-flag-coverage --story-ordinal-ids 12,13 [--folder-path plans/stories/checkout] [--branch-name] [--environment] [--release] [--window-start-millis] [--window-end-millis] [--all-arms] [--max-stories]`.
- `set-story-feature-flag-relevance` — `POST /api/mcp/set_story_feature_flag_relevance`. Mutating, idempotent. `PINNED` makes a flag relevant to a story before any test runs it, `EXCLUDED` hides it, `AUTO` removes the override. CLI: `testchimp set-story-feature-flag-relevance --story-ordinal-id 12 --flag-key new-checkout --state PINNED`.

Tool count is now 96. Needs a backend with the three endpoints. `server.json` version is 2.0.8. Do not run `mcp-publisher` from this change.

## 2.0.7

### Added

- `list-tests-with-verification-issues` — `POST /api/mcp/list_tests_with_verification_issues`. Tests the signed-in user wrote that a human reviewer flagged as not properly covering a scenario, with the reviewer's note saying what is wrong. Optional `userId` and `limit`. Fix the test, then call `mark-tests-for-review` so the flag resets and the test returns to human review. CLI: `testchimp list-tests-with-verification-issues`. Needs a backend with the endpoint.
- `get-qa-posture` now includes `testsWithVerificationIssuesCount` (distinct tests with a flagged scenario).

`server.json` version is 2.0.7. Do not run `mcp-publisher` from this change.

## 2.0.6

### Added

- Hosted MCP: every tool takes an optional `projectId` argument, sent as `TestChimp-Project-Id`. One user-scoped connector can now serve many repos; a repo names its project with the `projectId` from its `.testchimp/creds.json`. `projectApiKey` still wins when both are given, and a malformed `projectId` is rejected before any upstream call.
- `list-projects` (`POST /api/mcp/list_my_projects`, OAuth connections only): the signed-in user's projects as `{projectId, projectName}`. Used by `/testchimp connect-project`. Needs a backend with the endpoint.
- The CLI reads `<repo>/.testchimp/creds.json` (flat: `projectId`, `projectApiKey`, `userId`, `backendUrl`, `ingressUrl`, optional `cliVersion`) before `.testchimp/mcp.json`, and exports `TESTCHIMP_USER_ID` from it. `mcp.json` (Studio's file) is still read and still written by `save-workspace-creds`, unchanged.

### Changed

- Tool descriptions and errors point hosted / plugin agents at `.testchimp/creds.json`.

## 2.0.5

### Added

- API-key calls to featureservice send `TESTCHIMP_USER_ID` as the `user-id` header (the project key is not per user). Used for per-user agent connectivity and for `invite-team-members` with a project key.

- `get-onboarding-status` — `POST /api/mcp/get_onboarding_status`. Project onboarding progress (the TestChimp setup launchpad steps) plus `nextStepCommand`, the `/testchimp` command to suggest next (empty when the next step is in the TestChimp UI). Optional `userId` (defaults to `TESTCHIMP_USER_ID`). Read-only; needs a backend with the launchpad endpoint.

- `WORKFLOW_STARTED` on `report-agent-action` (preferred first call after minting a ULID).

### Changed

- `report-agent-action` docs: plan re-upsert with `PlanApproved` moves the execution to `PLAN_APPROVED` (after `PLANNED`), so launchpad can show waiting-for-agent instead of awaiting-approval.

`server.json` version is 2.0.5. Do not run `mcp-publisher` from this change.

## 2.0.4

### Added

- `get-proof-points` — `POST /api/mcp/get_proof_points`. Project QA proof points for listings and Dealpuffin-style integrations (`releasesLast30Days`, `scenarioCoveragePercent`, `testScenarioCount`, `windowDays`, `asOfMillis`). Empty body; typically used with a restricted project API key that allows only this tool.

`server.json` version is 2.0.4. Do not run `mcp-publisher` from this change.

## 2.0.3

### Added

- `create-security-scan` — `POST /api/mcp/create_security_scan`. Create a queued release security scan (`version` + exactly one of `dastCheckConfig` / `sastCheckConfig` / `depsCheckConfig` / `leaksCheckConfig`). Returns `{ scanId, prompt }` for `/testchimp run security scan`.
- `upsert-release` optional `focusAreas` (plans `FileScope` entries). Omit or empty = full scenario set.

`server.json` version is 2.0.3. Do not run `mcp-publisher` from this change.

## 2.0.2

### Added

- `ask-user-question-async` — `POST /api/mcp/ask_user_question_async`. Ask a person a question with structured choices when a workflow is running on a cloud agent and no live UI is attached. Requires `workflowExecutionId`. Refuses when `CHIMPHANDS_UI_ATTACHED` is true or `TESTCHIMP_EXECUTION_SOURCE=LOCAL_AGENT`.

`server.json` version is 2.0.2. Do not run `mcp-publisher` from this change.

## 2.0.1

### Fixed

- CLI `--version <label>` on release commands was captured as the global version flag and printed the CLI version instead of calling the API. Use `--release <label>` (alias `--release-version`) for a release catalog version. `--version` / `-V` only print the CLI version. A stray `--version <label>` on a release command errors and tells you to use `--release`. MCP tool field names are unchanged (`version` on `get-release` / `upsert-release`).

`server.json` version is 2.0.1. Do not run `mcp-publisher` from this change.

## 2.0.0

Breaking client update for TestChimp MCP API 2.0.0 (Aware PRs #496 and #497). 87 tools.

### Added

- `ephemeral-environment` — CONFIG / PROVISION (`wait` defaults true) / STATUS
- `report-scan-findings` — `scanner=DAST|SAST|DEPS|SECRETS`
- `get-workflow-executions` — list, `workflowExecutionId` detail, or `workflowId` + `latestOnly`
- `get-policies` — fetch one file or list
- `get-api-operations` — services, list, or detail
- `set-entity-distinct` — `distinct` defaults true; TEST locators
- `list-issues`
- `upsert-issue` — omit `issueId` + `title` to create; `issueId` to patch
- `upsert-release` — `version` required; optional `gitCommitSha`, `priorReleaseVersion`, `releaseType`, `lifecycleStatus`, `environment` (create), `dueDateMillis` / `branchId` (update); response `{ release, created }`
- `manage-test-run` — omit `id` to create (`release` required); optional `title`, `environment` (default QA), `dueDate` (int64), `status` (ACTIVE/COMPLETED/ARCHIVED), `batchInvocationIds`, `commitRange` FIND|LINK, `limitWhenNoPrior`
- `ingest-scenario-execution`, `list-execution-job-dimension-values`, `list-test-planning-trends`, `select-smart-smoke-tests`
- `ask-about-testchimp` — `POST /api/mcp/ask_about_testchimp` (`question` required, max 2000 characters; server limit 20 questions per project per hour). CLI/skill alias `ask-testchimp-question`. The 0.1.94 client work was never pushed; this is a new 2.0.0 implementation matching that spec. Request modeled from the live hosted MCP tools/list (Aware OpenAPI not readable from this client; response passed through).

### Removed (replaced by the tools above)

- `provision-ephemeral-environment`, `provision-ephemeral-environment-and-wait`, `get-ephemeral-environment-status`
- `report-dast-findings`, `report-sast-findings`, `report-deps-findings`, `report-secrets-findings`
- `list-workflow-executions`, `get-workflow-execution`, `get-last-run-workflow-detail`
- `get-policy`, `list-policies`
- `list-api-operation-services`, `list-api-operations`, `get-api-operation-detail`
- `list-meeting-filter-options`, `get-meeting-set`
- `mark-entity-distinct`, `unmark-entity-distinct`, `mark-semantic-tests-distinct`
- `get-batch-view-url`, `get-suite-execution-stats`, `get-perf-run`, `get-release-details`
- `create-issue`, `update-issue-status`

`get-eaas-config` is kept as a standalone tool (`POST /api/mcp/get_eaas_config`, empty body) — the skill connectivity check. `destroy-ephemeral-environment` is unchanged and stays destructive.

### Changed

- `get-org-capabilities` advertises `planLabel`, `trial` / `freeTrialActive`, and `chimphandsCredits`
- `get-release` lists when `version` is omitted (`environment`, `pageSize`, `pageToken`, `excludeArchived`); `detail=GATE` replaces `get-release-details`
- `list-meetings` accepts `includeFilterOptions` and `meetingSetId`
- `fetch-execution-report` includes `batchViewUrl`
- `get-execution-history` accepts `aggregate=true`
- `list-perf-runs` accepts `runId` and `includeRaw`
- Request/response field names, proto enums, and int64 strings aligned to Aware OpenAPI 2.0.0 (`docs/static/openapi/mcp.json`): no `agentTraceability` on `upsert-release` / `manage-test-run` / `promote-perf-baseline`; `linkedIssueOrdinalId` and int64 millis on requirement-quality reports; `stateDetails` on `upsert-screen-states`

CLI subcommands match the kebab-case MCP names (existing nested `bot` / `workspace` aliases unchanged).

Old `/api/mcp/*` paths remain hidden server aliases for one client release. This package talks to the new paths.

`server.json` version is 2.0.0. Do not run `mcp-publisher` from this change.
