import { Command, InvalidArgumentError, Option } from "commander";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { DEFAULT_BACKEND, DEFAULT_INGRESS, postIngress, postMcp } from "../core/client.js";
import { withGrowthPlanMessage } from "../coverage/planGate.js";
import { deepMerge } from "../core/merge.js";
import { runTool } from "../core/tools.js";
import { TOOL_DEFINITIONS } from "../core/tools.js";
import { resolveGitHeadSha } from "../core/gitSha.js";
import { runReleaseScan } from "../coverage/releaseScan.js";
import { commitBefore, scanChangeSet, loadCoverageConfig, loadScanner } from "../coverage/scanner.js";
import { realProbes, runDoctor } from "../coverage/doctor.js";
import { runCollect } from "../coverage/collect.js";
import { runBatch, type CoverageLayer } from "../coverage/runBatch.js";
import { PACKAGE_VERSION } from "../core/version.js";
import {
  addReleaseLabelOption,
  cliReleaseLabel,
  cliReleaseVersionField,
  installStrayReleaseVersionGuard,
} from "./releaseFlag.js";

export { PACKAGE_VERSION };

/** True when ComparePerfToBaselineResponse (or a flat PerfComparison) reports a regression. */
function isPerfComparisonRegressed(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object") return false;
  const body = parsed as { regressed?: unknown; comparison?: { regressed?: unknown } };
  return body.regressed === true || body.comparison?.regressed === true;
}

/** Ack statuses that mean the id or bot identity is wrong (exit non-zero). */
const BOT_ACK_FAILURE_STATUSES = new Set([
  "BOT_ACK_UNKNOWN_EVENT",
  "BOT_ACK_NOT_A_TARGET",
  "BOT_ACK_MISSING_BOT_ID",
]);

/** Numeric x.y.z comparison; prerelease / build suffixes are ignored. */
export function compareSemver(a: string, b: string): number {
  const parts = (v: string) => v.trim().replace(/^v/, "").split(/[-+]/)[0].split(".").map((p) => parseInt(p, 10) || 0);
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Comma-separated user story ordinals ("12", "US-12"). Throws on anything else rather than dropping it. */
export function parseStoryOrdinalIdsFlag(flag: string, value: unknown): number[] {
  return String(value)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((raw) => {
      const digits = raw.replace(/^US-/i, "");
      if (!/^\d+$/.test(digits) || Number(digits) <= 0) {
        throw new Error(`${flag}: "${raw}" is not a story ordinal id (use n or US-n, comma-separated)`);
      }
      return Number(digits);
    });
}

/** Commander value parser for whole-number flags: rejects non-numeric input instead of silently dropping it. */
function wholeNumberFlag(value: string): number {
  const s = value.trim();
  if (!/^-?\d+$/.test(s)) throw new InvalidArgumentError("Expected a whole number.");
  return Number(s);
}

type CoverageRecordTypeAlias = "smart_test" | "manual" | "perf_test";

/** Reads all of stdin; with `firstChunkTimeoutMs`, gives up (returns "") when nothing arrives in time. */
function readStdinText(firstChunkTimeoutMs?: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer =
      firstChunkTimeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            cleanup();
            process.stdin.destroy();
            resolve("");
          }, firstChunkTimeoutMs);
    const onData = (chunk: Buffer | string) => {
      if (timer) clearTimeout(timer);
      chunks.push(Buffer.from(chunk));
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString("utf8").trim());
    };
    const onError = (e: Error) => {
      cleanup();
      reject(e);
    };
    function cleanup() {
      if (timer) clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
    }
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
  });
}

function parseRecordTypesCsv(raw: string): CoverageRecordTypeAlias[] {
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => s.toLowerCase())
    .map((s) => {
      if (s === "automated") return "smart_test";
      if (s === "smarttest") return "smart_test";
      if (s === "smart_test") return "smart_test";
      if (s === "manual") return "manual";
      if (s === "perf" || s === "perftest" || s === "perf_test") return "perf_test";
      return s as CoverageRecordTypeAlias;
    })
    .filter((v): v is CoverageRecordTypeAlias =>
      v === "smart_test" || v === "manual" || v === "perf_test");
}

function parseJsonInput(raw: string | undefined): Record<string, unknown> {
  if (raw == null || raw.trim() === "") return {};
  const trimmed = raw.trim();
  if (trimmed.startsWith("@")) {
    const path = trimmed.slice(1);
    const buf = readFileSync(path, "utf8");
    return JSON.parse(buf) as Record<string, unknown>;
  }
  return JSON.parse(trimmed) as Record<string, unknown>;
}

function mergeBodies(flagBody: Record<string, unknown>, jsonInputRaw: string | undefined): unknown {
  const extra = parseJsonInput(jsonInputRaw);
  if (Object.keys(extra).length === 0) return flagBody;
  return deepMerge(flagBody, extra);
}

/** Shared agent policy/traceability flags for mutating CRUD commands. */
function addAgentTraceabilityOptions(cmd: Command): Command {
  return cmd
    .option("--workflow-id <id>", "Catalog workflow id for agent Activity")
    .option("--workflow-execution-id <ulid>", "Stable ULID for the whole agent run")
    .option("--policy-file <name>", "Policy filename (e.g. run-qa.policy.md)")
    .option("--policy-version <semver>", "Policy version from frontmatter")
    .option("--git-sha <sha>", "Git SHA (defaults to HEAD)")
    .option("--actor-type <type>", "LOCAL_AGENT | CLOUD_AGENT")
    .option("--user-id <id>", "Optional user id")
    .option("--branch-name <name>", "Git branch name")
    .option("--agent-model <model>", "Optional agent model id (agent/CLI only)")
    .option("--skill-version <semver>", "TestChimp skill version from SKILL.md frontmatter")
    .option("--cli-version <semver>", "CLI version (defaults to this package version)");
}

function collectAgentTraceabilityFlags(opts: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (opts.workflowId) body.workflowId = String(opts.workflowId).trim();
  if (opts.workflowExecutionId) body.workflowExecutionId = String(opts.workflowExecutionId).trim();
  if (opts.policyFile) body.policyFile = String(opts.policyFile).trim();
  if (opts.policyVersion) body.policyVersion = String(opts.policyVersion).trim();
  if (opts.gitSha) body.gitSha = String(opts.gitSha).trim();
  if (opts.actorType) body.actorType = String(opts.actorType).trim();
  if (opts.userId) body.userId = String(opts.userId).trim();
  if (opts.branchName) body.branchName = String(opts.branchName).trim();
  if (opts.agentModel) body.agentModel = String(opts.agentModel).trim();
  if (opts.skillVersion) body.skillVersion = String(opts.skillVersion).trim();
  if (opts.cliVersion) body.cliVersion = String(opts.cliVersion).trim();
  return body;
}

function stderrProgress(msg: string): void {
  console.error(`[testchimp] ${msg}`);
}

export function buildCliProgram(): Command {
  const program = new Command();
  program
    .name("testchimp")
    .description("TestChimp CLI — call project MCP HTTP APIs")
    .version(PACKAGE_VERSION, "-V, --version", "Print the CLI version");
  installStrayReleaseVersionGuard(program);
  program.option(
    "--bot <botId>",
    "QA bots: use this bot's stored project binding (~/.testchimp/bots/<botId>.json from `bot save-binding`)",
  );
  program.hook("preAction", async (_root, actionCommand) => {
    const name = actionCommand.name();
    if (name === "save-binding" || name === "remove-binding" || name === "save-creds") return;
    // Edits the coding agent's own settings; needs no TestChimp credentials.
    if (name === "allow-required-tools") return;
    // CI job: only the CI integration key from TESTCHIMP_API_KEY, never a bot binding or workspace creds.
    if (name === "git-sync" || name === "git-history") return;
    // These manage the stored login itself.
    if (name === "login" || name === "logout" || name === "whoami") return;
    const { applyBotBinding, readBotBinding } = await import("../bots/bindingFile.js");
    const explicit = program.opts().bot as string | undefined;
    if (explicit) {
      applyBotBinding(String(explicit));
      return;
    }
    const envBot = process.env.TESTCHIMP_BOT_ID?.trim();
    if (envBot && !process.env.TESTCHIMP_API_KEY?.trim() && !process.env.TESTCHIMP_OAUTH_TOKEN?.trim()) {
      try {
        if (readBotBinding(envBot)) applyBotBinding(envBot);
      } catch {
        /* invalid id: the request goes out without a key and reports the auth error */
      }
    }
    if (envBot) return;
    const { activateCredentials } = await import("../auth/activate.js");
    if (name === "migrate") return; // picks its own credential
    if (name !== "mcp") {
      await activateCredentials(process.env, process.cwd(), stderrProgress);
      return;
    }
    // The stdio MCP server may use the stored login, never a key file found under the cwd. --http takes each request's.
    if (actionCommand.opts().http !== undefined) return;
    try {
      await activateCredentials(process.env, process.cwd(), stderrProgress, { credsFallback: false });
    } catch (error) {
      stderrProgress(error instanceof Error ? error.message : String(error));
    }
  });

  const authContext = (backend?: string) => ({
    cwd: process.cwd(),
    env: process.env,
    log: stderrProgress,
    ...(backend ? { backend } : {}),
  });

  program
    .command("login")
    .description("Log in to TestChimp in your browser (the project comes from .testchimp/project.json)")
    .option("--backend <url>", "TestChimp server (default: project.json, else https://featureservice.testchimp.io)")
    .option("--ingress-url <url>", "Ingress server of a self-managed deployment")
    .option("--port <n>", "Loopback port for the sign-in redirect (for ssh -L)", (v) => parseInt(v, 10))
    .option("--no-browser", "Only print the sign-in URL")
    .action(async (opts) => {
      const { runLogin } = await import("../auth/commands.js");
      await runLogin({
        ...authContext(opts.backend),
        ingressUrl: opts.ingressUrl,
        port: opts.port,
        noBrowser: opts.browser === false,
      });
    });

  program
    .command("logout")
    .description("Log out: revokes this machine's login")
    .option("--backend <url>", "TestChimp server")
    .action(async (opts) => {
      const { runLogout } = await import("../auth/commands.js");
      await runLogout(authContext(opts.backend));
    });

  program
    .command("whoami")
    .description("Show the login and project this folder uses")
    .option("--backend <url>", "TestChimp server")
    .action(async (opts) => {
      const { runWhoami } = await import("../auth/commands.js");
      if (!runWhoami(authContext(opts.backend))) process.exitCode = 1;
    });

  program
    .command("migrate")
    .description("Move this repo from the key in .testchimp/creds.json to project.json and your login")
    .option("--finalize", "Remove the local project key, once your whole team has upgraded")
    .option("--yes", "Confirm --finalize")
    .action(async (opts) => {
      const { runMigrate } = await import("../auth/migrate.js");
      const done = await runMigrate({
        ...authContext(),
        finalize: Boolean(opts.finalize),
        yes: Boolean(opts.yes),
        verify: async (root) => {
          // Prove the login itself works: an exported key or token must not stand in for it.
          delete process.env.TESTCHIMP_API_KEY;
          delete process.env.TESTCHIMP_OAUTH_TOKEN;
          const { activateCredentials } = await import("../auth/activate.js");
          await activateCredentials(process.env, root, stderrProgress, { credsFallback: false });
          const { postMcp } = await import("../core/client.js");
          await postMcp("/api/mcp/get_eaas_config", {});
        },
      });
      if (!done) process.exitCode = 1;
    });

  program
    .command("upload-perf")
    .description("Upload a k6 run saved for your testchimp login (used by k6/scripts)")
    .argument("<dir>", "Folder holding report.json and timeseries.json")
    .action(async (dir: string) => {
      const { uploadPerf } = await import("../perf/uploadPerf.js");
      const { postIngress } = await import("../core/client.js");
      await uploadPerf({ dir, post: postIngress });
      stderrProgress("Perf results uploaded.");
    });

  program
    .command("allow-required-tools")
    .description("Allow your coding agent to run the TestChimp tools QA needs without asking for each one")
    .requiredOption("--host <host>", "claude-code, codex or cursor")
    .requiredOption("--server-name <name>", "TestChimp MCP server name, as shown in the agent's tool names")
    .option("--yes", "Apply without asking")
    .action(async (opts) => {
      const { allowRequiredTools } = await import("./allowRequiredTools.js");
      const { homedir } = await import("node:os");
      const { createInterface } = await import("node:readline/promises");
      const confirm = async () => {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try {
          return /^y(es)?$/i.test((await rl.question("Apply? [y/N] ")).trim());
        } finally {
          rl.close();
        }
      };
      await allowRequiredTools(
        { host: String(opts.host), serverName: String(opts.serverName), yes: Boolean(opts.yes) },
        {
          cwd: process.cwd(),
          home: homedir(),
          env: process.env,
          print: (line) => console.log(line),
          confirm: process.stdin.isTTY ? confirm : undefined,
        },
      );
    });

  program
    .command("mcp")
    .description("Start the TestChimp MCP server (stdio transport; --http for remote Streamable HTTP with OAuth bearer auth)")
    .option("--http", "Serve MCP over Streamable HTTP (stateless) at /mcp instead of stdio")
    .option("--port <n>", "HTTP port (default: PORT env or 8080)", (v) => parseInt(v, 10))
    .option("--host <h>", "HTTP bind host", "0.0.0.0")
    .action(async (opts) => {
      if (opts.http) {
        const port = opts.port ?? (process.env.PORT ? parseInt(process.env.PORT, 10) : 8080);
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${port}`);
        const { runMcpHttpServer } = await import("../mcp/httpServer.js");
        await runMcpHttpServer({ port, host: String(opts.host) });
        return;
      }
      const { runMcpServer } = await import("../mcp/server.js");
      await runMcpServer();
    });

  function jsonInputOption(): Option {
    return new Option("--json-input <json>", "Advanced: JSON object or @path; merged over flags (JSON wins on conflicts)");
  }

  /** Seed a minimal ExecutionScope from common flags (JSON can override / extend). */
  function scopeFromFlags(opts: {
    environment?: string;
    relativeWindow?: string;
    platform?: string;
    release?: string;
    releaseVersion?: string;
    branchName?: string;
  }): Record<string, unknown> | undefined {
    const scope: Record<string, unknown> = {};
    if (opts.environment) scope.environment = String(opts.environment);
    if (opts.relativeWindow) scope.timeWindow = { relativeWindow: String(opts.relativeWindow) };
    if (opts.platform) scope.platform = String(opts.platform);
    const release = cliReleaseLabel(opts);
    if (release) scope.release = release;
    if (opts.branchName) scope.branchName = String(opts.branchName);
    return Object.keys(scope).length > 0 ? scope : undefined;
  }

  function addTruecoverageScopeFlags(cmd: Command): Command {
    return addReleaseLabelOption(
      cmd
        .option("--environment <s>", "RUM environment tag (seeds base scope)")
        .option("--relative-window <duration>", 'Duration string ending in s, e.g. 604800s (seeds base scope timeWindow)')
        .option("--platform <web|ios|android>", "Platform filter on base scope (aliases or WEB_/IOS_/ANDROID_EXECUTION_PLATFORM)"),
      "Optional release filter on base scope",
    ).option("--branch-name <s>", "Optional branchName on base scope");
  }

  addReleaseLabelOption(
    program
      .command("get-requirement-coverage")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-requirement-coverage")!.description)
      .addOption(jsonInputOption()),
  )
    .option("--environment <s>")
    .option("--branch-name <s>")
    .option("--platform <web|ios|android>")
    .option("--record-types <csv>", "coverage sources: smart_test,manual,perf_test (aliases: automated,smarttest,perf)")
    .option("--include-manual", "include manual session coverage in addition to automated SmartTests")
    .option("--include-perf", "include PERF_TEST journey coverage in addition to automated SmartTests")
    .option("--manual-only", "manual-only coverage (no automated)")
    .option(
      "--lifecycle-statuses <csv>",
      "scenario lifecycle allowlist: draft, ready, blocked (also archived, suggested, in progress, done); invalid values such as approved return 400",
    )
    .option("--limit <n>", "top N gaps after filter+rank into rankedScenarios (max 200)", (v) => parseInt(v, 10))
    .option("--consider-scenario-priority", "rank by scenario priority high→medium→low→unset")
    .option("--consider-semantic-coverage", "reserved ranking signal (accepted; no server effect yet)")
    .option("--auto-verification-only", "exclude verification_strategy=manual (server default when unset)")
    .option("--include-manual-verification", "include verification_strategy=manual (overrides --auto-verification-only)")
    .option("--file-paths <csv>", "comma-separated paths under platform tests root")
    .option("--folder-path <path>", "folder under tests root, slash-separated (omit to cover the whole project)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.environment) body.environment = opts.environment;
      if (opts.branchName) body.branchName = opts.branchName;
      if (opts.platform) body.platform = opts.platform;
      let recordTypes: CoverageRecordTypeAlias[] | undefined;
      if (opts.recordTypes) recordTypes = parseRecordTypesCsv(String(opts.recordTypes));
      if (opts.includeManual) recordTypes = Array.from(new Set([...(recordTypes ?? ["smart_test"]), "manual"]));
      if (opts.manualOnly) recordTypes = ["manual"];
      if (opts.includePerf) {
        recordTypes = Array.from(new Set([...(recordTypes ?? ["smart_test"]), "perf_test"]));
      }
      if (recordTypes && recordTypes.length > 0) body.recordTypes = recordTypes;
      if (opts.lifecycleStatuses) {
        body.scenarioLifecycleStatuses = String(opts.lifecycleStatuses)
          .split(",")
          .map((s: string) => s.trim())
          .filter(Boolean);
      }
      if (opts.limit != null && !Number.isNaN(opts.limit)) body.limit = opts.limit;
      if (opts.considerScenarioPriority) body.considerScenarioPriority = true;
      if (opts.considerSemanticCoverage) body.considerSemanticCoverage = true;
      if (opts.includeManualVerification) body.autoVerificationOnly = false;
      else if (opts.autoVerificationOnly) body.autoVerificationOnly = true;
      const scope: { filePaths?: string[]; folderPath?: string } = {};
      if (opts.filePaths) scope.filePaths = String(opts.filePaths).split(",").map((s: string) => s.trim()).filter(Boolean);
      if (opts.folderPath) scope.folderPath = opts.folderPath;
      if (Object.keys(scope).length) body.scope = scope;
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("get-requirement-coverage", merged, { postMcp });
      console.log(out);
    });

  program
    .command("list-test-planning-trends")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-test-planning-trends")!.description)
    .addOption(jsonInputOption())
    .option("--release <s>")
    .option("--release-version <label>", "Alias for --release")
    .option("--environment <s>")
    .option("--branch-name <s>")
    .option("--branch-id <id>")
    .option("--platform <web|ios|android>")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.environment) body.environment = String(opts.environment);
      if (opts.branchName) body.branchName = String(opts.branchName);
      if (opts.branchId) body.branchId = String(opts.branchId);
      if (opts.platform) body.platform = String(opts.platform);
      console.log(await runTool("list-test-planning-trends", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("get-execution-history")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-execution-history")!.description)
    .addOption(jsonInputOption())
    .option("--release <s>")
    .option("--release-version <label>", "Alias for --release")
    .option("--environment <s>")
    .option("--branch-name <s>")
    .option("--scenario-id <id>")
    .option("--test-id <id>")
    .option("--platform <web|ios|android>")
    .option("--file-paths <csv>")
    .option("--folder-path <path>")
    .option("--aggregate", "Return suite timing stats instead of per-test history")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.environment) body.environment = opts.environment;
      if (opts.branchName) body.branchName = opts.branchName;
      if (opts.scenarioId) body.scenarioId = opts.scenarioId;
      if (opts.testId) body.testId = opts.testId;
      if (opts.platform) body.platform = opts.platform;
      if (opts.aggregate) body.aggregate = true;
      const scope: { filePaths?: string[]; folderPath?: string } = {};
      if (opts.filePaths) scope.filePaths = String(opts.filePaths).split(",").map((s: string) => s.trim()).filter(Boolean);
      if (opts.folderPath) scope.folderPath = opts.folderPath;
      if (Object.keys(scope).length) body.scope = scope;
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("get-execution-history", merged, { postMcp });
      console.log(out);
    });

  program
    .command("list-execution-job-dimension-values")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-execution-job-dimension-values")!.description)
    .addOption(jsonInputOption())
    .option("--scenario-id <id>")
    .option("--environment <s>")
    .option("--release <s>")
    .option("--release-version <label>", "Alias for --release")
    .option("--branch-name <s>")
    .option("--branch-id <id>")
    .option("--dimension <dimension>", "PLATFORM_EXECUTION_JOB_FILTER_DIMENSION | …")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.scenarioId) body.scenarioId = String(opts.scenarioId);
      if (opts.environment) body.environment = String(opts.environment);
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.branchName) body.branchName = String(opts.branchName);
      if (opts.branchId) body.branchId = String(opts.branchId);
      if (opts.dimension) body.dimension = String(opts.dimension);
      console.log(await runTool("list-execution-job-dimension-values", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("ingest-scenario-execution")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "ingest-scenario-execution")!.description)
    .addOption(jsonInputOption())
    .option("--scenario-ordinal-id <id>")
    .option("--external-id <id>")
    .requiredOption("--result <status>", "SMART_TEST_EXECUTION_* status")
    .option("--release <s>")
    .option("--release-version <label>", "Alias for --release")
    .option("--test-run-label <s>")
    .option("--environment <s>")
    .option("--platform <web|ios|android>")
    .option("--notes <text>")
    .action(async (opts) => {
      const body: Record<string, unknown> = { result: String(opts.result).trim() };
      if (opts.scenarioOrdinalId) body.scenarioOrdinalId = String(opts.scenarioOrdinalId);
      if (opts.externalId) body.externalId = String(opts.externalId);
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.testRunLabel) body.testRunLabel = String(opts.testRunLabel);
      if (opts.environment) body.environment = String(opts.environment);
      if (opts.platform) body.platform = String(opts.platform);
      if (opts.notes) body.notes = String(opts.notes);
      console.log(await runTool("ingest-scenario-execution", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("fetch-execution-report")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "fetch-execution-report")!.description)
    .addOption(jsonInputOption())
    .option("--batch-invocation-id <id>")
    .option("--job-id <id>")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.batchInvocationId) body.batchInvocationId = String(opts.batchInvocationId);
      if (opts.jobId) body.jobId = String(opts.jobId);
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("fetch-execution-report", merged, { postMcp });
      console.log(out);
    });

  program
    .command("upload-attachment")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "upload-attachment")!.description)
    .addOption(jsonInputOption())
    .option("--file <path>", "Path to file to upload (e.g. screenshot PNG)")
    .option("--filename <name>", "Original filename for extension inference")
    .option("--content-type <type>", "MIME type (default application/octet-stream)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.file) body.file = String(opts.file);
      if (opts.filename) body.filename = String(opts.filename);
      if (opts.contentType) body.contentType = String(opts.contentType);
      const merged = mergeBodies(body, opts.jsonInput) as {
        file?: string;
        filename?: string;
        contentType?: string;
      };
      if (!merged.file || String(merged.file).trim() === "") {
        throw new Error("file is required (--file)");
      }
      const out = await runTool(
        "upload-attachment",
        {
          file: String(merged.file).trim(),
          ...(merged.filename ? { filename: String(merged.filename) } : {}),
          ...(merged.contentType ? { contentType: String(merged.contentType) } : {}),
        },
        { postMcp },
      );
      console.log(out);
    });

  addAgentTraceabilityOptions(
    program
      .command("create-user-story")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "create-user-story")!.description)
      .addOption(jsonInputOption())
      .requiredOption("--platform-file-path <path>")
      .requiredOption("--title <title>"),
  ).action(async (opts) => {
    const body = {
      platformFilePath: opts.platformFilePath,
      title: opts.title,
      ...collectAgentTraceabilityFlags(opts),
    };
    const merged = mergeBodies(body, opts.jsonInput);
    const out = await runTool("create-user-story", merged, { postMcp });
    console.log(out);
  });

  addAgentTraceabilityOptions(
    program
      .command("create-test-scenario")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "create-test-scenario")!.description)
      .addOption(jsonInputOption())
      .requiredOption("--platform-file-path <path>")
      .requiredOption("--title <title>")
      .requiredOption("--user-story-ordinal-id <n>"),
  ).action(async (opts) => {
    const body = {
      platformFilePath: opts.platformFilePath,
      title: opts.title,
      userStoryOrdinalId: Number(opts.userStoryOrdinalId),
      ...collectAgentTraceabilityFlags(opts),
    };
    const merged = mergeBodies(body, opts.jsonInput);
    const out = await runTool("create-test-scenario", merged, { postMcp });
    console.log(out);
  });

  addAgentTraceabilityOptions(
    program
      .command("update-user-story")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "update-user-story")!.description)
      .addOption(jsonInputOption())
      .option("--content <markdown>", "full markdown including frontmatter")
      .option("--content-file <path>", "read markdown from file"),
  ).action(async (opts) => {
    let content = opts.content as string | undefined;
    if (opts.contentFile) content = await readFile(String(opts.contentFile), "utf8");
    if (!content) throw new Error("Provide --content or --content-file (or full body via --json-input)");
    const body = { content, ...collectAgentTraceabilityFlags(opts) };
    const merged = mergeBodies(body, opts.jsonInput);
    const out = await runTool("update-user-story", merged, { postMcp });
    console.log(out);
  });

  program
    .command("get-user-stories")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-user-stories")!.description)
    .addOption(jsonInputOption())
    .option("--user-story-ordinal-ids <csv>", "comma-separated US-<n> numeric ids")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.userStoryOrdinalIds) {
        body.userStoryOrdinalIds = String(opts.userStoryOrdinalIds)
          .split(",")
          .map((s: string) => Number(s.trim()))
          .filter((n: number) => Number.isFinite(n) && n > 0);
      }
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("get-user-stories", merged, { postMcp });
      console.log(out);
    });

  program
    .command("get-test-scenarios")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-test-scenarios")!.description)
    .addOption(jsonInputOption())
    .option("--scenario-ordinal-ids <csv>", "comma-separated TS-<n> numeric ids")
    .option(
      "--external-ids <csv>",
      "comma-separated external TMS ids (e.g. C12345,PROJ-101); server matches exact then numerical part",
    )
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.scenarioOrdinalIds) {
        const ids = String(opts.scenarioOrdinalIds)
          .split(",")
          .map((s: string) => Number(s.trim()))
          .filter((n: number) => Number.isFinite(n) && n > 0);
        if (ids.length > 0) body.scenarioOrdinalIds = ids;
      }
      if (opts.externalIds) {
        const ids = String(opts.externalIds)
          .split(",")
          .map((s: string) => s.trim())
          .filter((s: string) => s.length > 0);
        if (ids.length > 0) body.externalIds = ids;
      }
      const merged = mergeBodies(body, opts.jsonInput) as Record<string, unknown>;
      // Drop empty arrays so refine / merge with json-input does not fail misleadingly.
      if (Array.isArray(merged.scenarioOrdinalIds) && merged.scenarioOrdinalIds.length === 0) {
        delete merged.scenarioOrdinalIds;
      }
      if (Array.isArray(merged.externalIds) && merged.externalIds.length === 0) {
        delete merged.externalIds;
      }
      const out = await runTool("get-test-scenarios", merged, { postMcp });
      console.log(out);
    });

  program
    .command("list-test-scenarios-for-scope")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-test-scenarios-for-scope")!.description)
    .addOption(jsonInputOption())
    .option("--named-test-run-id <id>", "named test run id")
    .option("--release <label>", "release catalog version / label")
    .option("--release-version <label>", "Alias for --release")
    .option(
      "--plans-path <path>",
      "platform plans folder or .md file (e.g. plans/scenarios/checkout or plans/scenarios/checkout/login.md)",
    )
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.namedTestRunId) body.namedTestRunId = String(opts.namedTestRunId).trim();
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.plansPath) body.plansPath = String(opts.plansPath).trim();
      const merged = mergeBodies(body, opts.jsonInput) as Record<string, unknown>;
      for (const key of ["namedTestRunId", "release", "plansPath"] as const) {
        const value = merged[key];
        if (typeof value !== "string") {
          continue;
        }
        const trimmed = value.trim();
        if (!trimmed) {
          delete merged[key];
        } else {
          merged[key] = trimmed;
        }
      }
      const out = await runTool("list-test-scenarios-for-scope", merged, { postMcp });
      console.log(out);
    });

  program
    .command("get-manual-session-details")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-manual-session-details")!.description)
    .addOption(jsonInputOption())
    .option("--manual-session-id <id>", "manual test session id (same as job id in the viewer URL)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.manualSessionId) {
        body.manualSessionId = String(opts.manualSessionId).trim();
      }
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("get-manual-session-details", merged, { postMcp });
      console.log(out);
    });

  program
    .command("get-meeting-transcript")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-meeting-transcript")!.description)
    .addOption(jsonInputOption())
    .option(
      "--meeting-id <id>",
      "meeting id (calendar event id, or URL hash for ad-hoc; same as Studio folder under ~/.testchimp/data/meetings/)",
    )
    .option("--summary-only", "return only the post-meeting summary (omit the transcript body)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.meetingId) {
        body.meetingId = String(opts.meetingId).trim();
      }
      if (opts.summaryOnly) {
        body.summaryOnly = true;
      }
      const merged = mergeBodies(body, opts.jsonInput) as { meetingId?: string; summaryOnly?: boolean };
      if (!merged.meetingId || String(merged.meetingId).trim() === "") {
        throw new Error("meetingId is required (--meeting-id)");
      }
      const out = await runTool(
        "get-meeting-transcript",
        {
          meetingId: String(merged.meetingId).trim(),
          ...(merged.summaryOnly ? { summaryOnly: true } : {}),
        },
        { postMcp },
      );
      console.log(out);
    });

  const collectRepeatable = (value: string, previous: string[] = []): string[] => [
    ...previous,
    ...value.split(",").map((s) => s.trim()).filter(Boolean),
  ];

  program
    .command("list-meetings")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-meetings")!.description)
    .addOption(jsonInputOption())
    .option("--from <date>", "inclusive start: YYYY-MM-DD (local start of day), ISO datetime, or epoch millis")
    .option("--to <date>", "inclusive end: YYYY-MM-DD (local end of day), ISO datetime, or epoch millis")
    .option("--label <label>", "label filter (repeatable or comma-separated; OR, case-insensitive)", collectRepeatable)
    .option(
      "--participant <emailOrUserId>",
      "participant filter by email or user id (repeatable or comma-separated; OR)",
      collectRepeatable,
    )
    .option("--domain <domain>", "participant email domain filter (repeatable or comma-separated; OR)", collectRepeatable)
    .option("--search <text>", "full-text search over title + transcript")
    .option("--page-size <n>", "page size (default 50, max 200; max 25 when searching)")
    .option("--page-token <token>", "nextPageToken from the previous page")
    .option("--include-filter-options", "include label / participant / domain catalogs")
    .option("--meeting-set-id <id>", "meeting-set ULID (from `/testchimp using meeting-set context <id>`)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.from) body.from = String(opts.from).trim();
      if (opts.to) body.to = String(opts.to).trim();
      if (opts.label?.length) body.labels = opts.label;
      if (opts.participant?.length) body.participantKeys = opts.participant;
      if (opts.domain?.length) body.participantDomains = opts.domain;
      if (opts.search) body.searchText = String(opts.search);
      if (opts.pageSize) {
        const n = Number(opts.pageSize);
        if (!Number.isInteger(n) || n <= 0) throw new Error("--page-size must be a positive integer");
        body.pageSize = n;
      }
      if (opts.pageToken) body.pageToken = String(opts.pageToken).trim();
      if (opts.includeFilterOptions) body.includeFilterOptions = true;
      if (opts.meetingSetId) body.meetingSetId = String(opts.meetingSetId).trim();
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("list-meetings", merged, { postMcp });
      console.log(out);
    });

  program
    .command("get-issue-details")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-issue-details")!.description)
    .addOption(jsonInputOption())
    .option("--issue-id <id>", "Issue ordinal id (#B-123, B-123, B123, or 123)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.issueId) body.issueId = String(opts.issueId).trim();
      const merged = mergeBodies(body, opts.jsonInput) as { issueId?: string };
      if (!merged.issueId || String(merged.issueId).trim() === "") {
        throw new Error("issueId is required (--issue-id)");
      }
      const out = await runTool(
        "get-issue-details",
        { issueId: String(merged.issueId).trim() },
        { postMcp },
      );
      console.log(out);
    });

  program
    .command("list-issues")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-issues")!.description)
    .addOption(jsonInputOption())
    .option("--search <text>", "Full-text search")
    .option("--issue-id <id>", "Issue ordinal id (alias for --ordinal-ids)")
    .option("--status <status>", "Alias for a single statuses[] value")
    .option("--statuses <csv>", "ACTIVE | IGNORED | FIXED | …")
    .option("--severity <severity>", "Alias for a single severities[] value")
    .option("--severities <csv>", "LOW_SEVERITY | MEDIUM_SEVERITY | …")
    .option("--assignee <userId>", "Assignee user id")
    .option("--assignees <csv>", "Comma-separated assignee user ids")
    .option("--labels <csv>", "Comma-separated labels")
    .option("--release <label>", "Release label")
    .option("--release-version <label>", "Alias for --release")
    .option("--ordinal-ids <csv>", "Issue ordinal ids")
    .option("--limit <n>", "Maximum results", (v) => parseInt(v, 10))
    .option("--offset <n>", "Pagination offset", (v) => parseInt(v, 10))
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.search) body.searchText = String(opts.search);
      if (opts.issueId) body.issueId = String(opts.issueId).trim();
      if (opts.status) body.status = String(opts.status).trim();
      if (opts.statuses) {
        body.statuses = String(opts.statuses).split(",").map((s: string) => s.trim()).filter(Boolean);
      }
      if (opts.severity) body.severity = String(opts.severity).trim();
      if (opts.severities) {
        body.severities = String(opts.severities).split(",").map((s: string) => s.trim()).filter(Boolean);
      }
      if (opts.assignee) body.assignee = String(opts.assignee).trim();
      if (opts.assignees) {
        body.assignees = String(opts.assignees).split(",").map((s: string) => s.trim()).filter(Boolean);
      }
      if (opts.labels) {
        body.labels = String(opts.labels).split(",").map((s: string) => s.trim()).filter(Boolean);
      }
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.ordinalIds) {
        body.ordinalIds = String(opts.ordinalIds).split(",").map((s: string) => s.trim()).filter(Boolean);
      }
      if (opts.limit != null && !Number.isNaN(opts.limit)) body.limit = opts.limit;
      if (opts.offset != null && !Number.isNaN(opts.offset)) body.offset = opts.offset;
      const out = await runTool("list-issues", mergeBodies(body, opts.jsonInput), { postMcp });
      console.log(out);
    });

  addAgentTraceabilityOptions(
    program
      .command("upsert-issue")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "upsert-issue")!.description)
      .addOption(jsonInputOption())
      .option("--issue-id <id>", "Issue ordinal id to patch (#B-123, B-123, B123, or 123)")
      .option("--title <title>", "Issue title (required to create)")
      .option("--description <text>", "Issue description (markdown supported)")
      .option(
        "--issue-type <type>",
        "BUG_ISSUE | SUGGESTION_ISSUE | OBSERVATION_ISSUE | TASK_ISSUE",
      )
      .option(
        "--category <category>",
        "FUNCTIONAL | SECURITY | ACCESSIBILITY | PERFORMANCE | VISUAL | …",
      )
      .option(
        "--severity <severity>",
        "LOW_SEVERITY | MEDIUM_SEVERITY | HIGH_SEVERITY | CRITICAL_SEVERITY",
      )
      .option(
        "--status <status>",
        "ACTIVE | IGNORED | FIXED | DUPLICATE | IN_PROGRESS_BUG | ARCHIVED_BUG | BLOCKED",
      )
      .option(
        "--ignore-reason <reason>",
        "When status=IGNORED: INTENDED_BEHAVIOUR | INACCURATE_ASSESSMENT | NOT_IMPORTANT",
      )
      .option("--reported-release-id <id>", "Release label/id to attach to the issue")
      .option("--due-date-millis <ms>", "Due date as UTC epoch millis")
      .option("--assignee <userId>", "Assignee user id")
      .option("--labels <csv>", "Comma-separated labels")
      .option("--add-labels <csv>", "Labels to add on update")
      .option("--remove-labels <csv>", "Labels to remove on update")
      .option("--source <name>", "External ingest source identifier (stored as label source:<name>)")
      .option("--environment <name>", "Environment tag (defaults to QA when omitted)"),
  ).action(async (opts) => {
    const body: Record<string, unknown> = {
      ...collectAgentTraceabilityFlags(opts),
    };
    if (opts.issueId) body.issueId = String(opts.issueId).trim();
    if (opts.title) body.title = String(opts.title).trim();
    if (opts.description) body.description = String(opts.description);
    if (opts.issueType) body.issueType = String(opts.issueType).trim();
    if (opts.category) body.category = String(opts.category).trim();
    if (opts.severity) body.severity = String(opts.severity).trim();
    if (opts.status) body.status = String(opts.status).trim();
    if (opts.ignoreReason) body.ignoreReason = String(opts.ignoreReason).trim();
    if (opts.reportedReleaseId) body.reportedReleaseId = String(opts.reportedReleaseId).trim();
    if (opts.dueDateMillis != null) body.dueDateMillis = Number(opts.dueDateMillis);
    if (opts.assignee) body.assignee = String(opts.assignee).trim();
    if (opts.labels) {
      body.labels = String(opts.labels)
        .split(",")
        .map((s: string) => s.trim())
        .filter(Boolean);
    }
    if (opts.addLabels) {
      body.addLabels = String(opts.addLabels).split(",").map((s: string) => s.trim()).filter(Boolean);
    }
    if (opts.removeLabels) {
      body.removeLabels = String(opts.removeLabels).split(",").map((s: string) => s.trim()).filter(Boolean);
    }
    if (opts.source) body.source = String(opts.source).trim();
    if (opts.environment) body.environment = String(opts.environment).trim();
    const merged = mergeBodies(body, opts.jsonInput) as { title?: string; issueId?: string };
    if (!merged.issueId && (!merged.title || String(merged.title).trim() === "")) {
      throw new Error("Provide --title to create, or --issue-id to patch (or --json-input)");
    }
    const out = await runTool("upsert-issue", merged, { postMcp });
    console.log(out);
  });

  program
    .command("mark-plan-items-implementation-done")
    .description(
      TOOL_DEFINITIONS.find((t) => t.kebab === "mark-plan-items-implementation-done")!.description
    )
    .addOption(jsonInputOption())
    .option("--scenario-ordinal-ids <csv>", "comma-separated TS-<n> numeric ids")
    .option("--user-story-ordinal-ids <csv>", "comma-separated US-<n> numeric ids")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.scenarioOrdinalIds) {
        body.scenarioOrdinalIds = String(opts.scenarioOrdinalIds)
          .split(",")
          .map((s: string) => Number(s.trim()))
          .filter((n: number) => Number.isFinite(n) && n > 0);
      }
      if (opts.userStoryOrdinalIds) {
        body.userStoryOrdinalIds = String(opts.userStoryOrdinalIds)
          .split(",")
          .map((s: string) => Number(s.trim()))
          .filter((n: number) => Number.isFinite(n) && n > 0);
      }
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("mark-plan-items-implementation-done", merged, { postMcp });
      console.log(out);
    });

  program
    .command("update-plan-items-lifecycle-status")
    .description(
      TOOL_DEFINITIONS.find((t) => t.kebab === "update-plan-items-lifecycle-status")!.description
    )
    .addOption(jsonInputOption())
    .option("--entity-type <type>", "story | scenario")
    .option("--ordinal-id <n>", "numeric US-/TS- ordinal")
    .option(
      "--status <status>",
      "draft | ready | in progress | blocked | done | archived"
    )
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.entityType) body.entityType = String(opts.entityType).trim();
      if (opts.ordinalId != null && String(opts.ordinalId).trim() !== "") {
        body.ordinalId = Number(String(opts.ordinalId).trim());
      }
      if (opts.status) body.status = String(opts.status).trim();
      const merged = mergeBodies(body, opts.jsonInput) as {
        entityType?: string;
        ordinalId?: number;
        status?: string;
      };
      if (!merged.entityType || String(merged.entityType).trim() === "") {
        throw new Error("entity-type is required (story | scenario)");
      }
      if (merged.ordinalId == null || !Number.isFinite(merged.ordinalId) || merged.ordinalId <= 0) {
        throw new Error("ordinal-id is required (positive integer)");
      }
      if (!merged.status || String(merged.status).trim() === "") {
        throw new Error(
          "status is required (draft | ready | in progress | blocked | done | archived)"
        );
      }
      const out = await runTool(
        "update-plan-items-lifecycle-status",
        {
          entityType: String(merged.entityType).trim(),
          ordinalId: merged.ordinalId,
          status: String(merged.status).trim(),
        },
        { postMcp }
      );
      console.log(out);
    });

  program
    .command("get-spec-lifecycle-details")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-spec-lifecycle-details")!.description)
    .addOption(jsonInputOption())
    .option(
      "--scenario-ids <csv>",
      "comma-separated scenario ordinals (bare 107 or TS-107 / #TS-107)",
    )
    .option(
      "--story-ids <csv>",
      "comma-separated story ordinals (bare 12 or US-12 / #US-12)",
    )
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.scenarioIds) {
        const ids = String(opts.scenarioIds)
          .split(",")
          .map((s: string) => s.trim())
          .filter((s: string) => s.length > 0);
        if (ids.length > 0) body.scenarioIds = ids;
      }
      if (opts.storyIds) {
        const ids = String(opts.storyIds)
          .split(",")
          .map((s: string) => s.trim())
          .filter((s: string) => s.length > 0);
        if (ids.length > 0) body.storyIds = ids;
      }
      const merged = mergeBodies(body, opts.jsonInput) as Record<string, unknown>;
      if (Array.isArray(merged.scenarioIds) && merged.scenarioIds.length === 0) {
        delete merged.scenarioIds;
      }
      if (Array.isArray(merged.storyIds) && merged.storyIds.length === 0) {
        delete merged.storyIds;
      }
      const out = await runTool("get-spec-lifecycle-details", merged, { postMcp });
      console.log(out);
    });

  addAgentTraceabilityOptions(
    program
      .command("update-test-scenario")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "update-test-scenario")!.description)
      .addOption(jsonInputOption())
      .option("--content <markdown>")
      .option("--content-file <path>"),
  ).action(async (opts) => {
    let content = opts.content as string | undefined;
    if (opts.contentFile) content = await readFile(String(opts.contentFile), "utf8");
    if (!content) throw new Error("Provide --content or --content-file (or full body via --json-input)");
    const body = { content, ...collectAgentTraceabilityFlags(opts) };
    const merged = mergeBodies(body, opts.jsonInput);
    const out = await runTool("update-test-scenario", merged, { postMcp });
    console.log(out);
  });

  program
    .command("get-project-init-status")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-project-init-status")!.description)
    .addOption(jsonInputOption())
    .action(async (opts) => {
      const merged = mergeBodies({}, opts.jsonInput);
      const out = await runTool("get-project-init-status", merged, { postMcp });
      console.log(out);
    });

  program
    .command("get-onboarding-status")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-onboarding-status")!.description)
    .option("--user-id <id>", "User the agent acts for")
    .addOption(jsonInputOption())
    .action(async (opts) => {
      const merged = mergeBodies(opts.userId ? { userId: opts.userId } : {}, opts.jsonInput);
      const out = await runTool("get-onboarding-status", merged, { postMcp });
      console.log(out);
    });

  program
    .command("update-project-init-status")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "update-project-init-status")!.description)
    .addOption(jsonInputOption())
    .option("--status-json <json>", "ProjectInitStatus JSON object")
    .action(async (opts) => {
      let status: unknown;
      if (opts.statusJson) {
        status = JSON.parse(String(opts.statusJson));
      }
      const body: Record<string, unknown> = {};
      if (status != null) body.status = status;
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("update-project-init-status", merged, { postMcp });
      console.log(out);
    });

  program
    .command("get-git-folder-mapping")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-git-folder-mapping")!.description)
    .addOption(jsonInputOption())
    .action(async (opts) => {
      const merged = mergeBodies({}, opts.jsonInput);
      const out = await runTool("get-git-folder-mapping", merged, { postMcp });
      console.log(out);
    });

  program
    .command("update-git-folder-mapping")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "update-git-folder-mapping")!.description)
    .addOption(jsonInputOption())
    .option("--tests-folder-path <path>")
    .option("--plans-folder-path <path>")
    .option("--repository-full-name <name>")
    .option("--plans-branch <branch>", "Branch plans sync against (empty string = repository default)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.plansBranch !== undefined) body.plansBranch = opts.plansBranch;
      if (opts.testsFolderPath) body.tests_folder_path = opts.testsFolderPath;
      if (opts.plansFolderPath) body.plans_folder_path = opts.plansFolderPath;
      if (opts.repositoryFullName) body.repository_full_name = opts.repositoryFullName;
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("update-git-folder-mapping", merged, { postMcp });
      console.log(out);
    });

  program
    .command("get-release-branch")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-release-branch")!.description)
    .addOption(jsonInputOption())
    .action(async (opts) => {
      const merged = mergeBodies({}, opts.jsonInput);
      const out = await runTool("get-release-branch", merged, { postMcp });
      console.log(out);
    });

  program
    .command("update-release-branch")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "update-release-branch")!.description)
    .addOption(jsonInputOption())
    .option("--release-branch <name>", "Branch releases are made from (empty string = repository default)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.releaseBranch !== undefined) body.releaseBranchName = opts.releaseBranch;
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("update-release-branch", merged, { postMcp });
      console.log(out);
    });

  program
    .command("invite-team-members")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "invite-team-members")!.description)
    .addOption(jsonInputOption())
    .option("--emails <list>", "Comma-separated teammate emails")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.emails) {
        body.emails = String(opts.emails)
          .split(",")
          .map((e) => e.trim())
          .filter(Boolean);
      }
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("invite-team-members", merged, { postMcp });
      console.log(out);
    });

  program
    .command("get-eaas-config")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-eaas-config")!.description)
    .addOption(jsonInputOption())
    .action(async (opts) => {
      const merged = mergeBodies({}, opts.jsonInput);
      const out = await runTool("get-eaas-config", merged, { postMcp });
      console.log(out);
    });

  program
    .command("ephemeral-environment")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "ephemeral-environment")!.description)
    .addOption(jsonInputOption())
    .requiredOption("--action <action>", "CONFIG | PROVISION | STATUS")
    .option("--branch-name <s>")
    .option("--wait", "PROVISION: wait until deployed (default true)")
    .option("--no-wait", "PROVISION: create/deploy trigger only")
    .option("--bns-environment-id <id>", "STATUS: BunnyShell environment id")
    .option("--poll-interval-seconds <n>")
    .option("--max-wait-minutes <n>")
    .action(async (opts) => {
      const body: Record<string, unknown> = { action: String(opts.action).trim().toUpperCase() };
      if (opts.branchName) body.branchName = opts.branchName;
      if (opts.wait === false) body.wait = false;
      else if (opts.wait === true) body.wait = true;
      if (opts.bnsEnvironmentId) body.bnsEnvironmentId = String(opts.bnsEnvironmentId);
      if (opts.pollIntervalSeconds != null) body.pollIntervalSeconds = Number(opts.pollIntervalSeconds);
      if (opts.maxWaitMinutes != null) body.maxWaitMinutes = Number(opts.maxWaitMinutes);
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("ephemeral-environment", merged, {
        postMcp,
        onProgress: stderrProgress,
      });
      console.log(out);
    });

  program
    .command("get-branch-specific-endpoint-config")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-branch-specific-endpoint-config")!.description)
    .addOption(jsonInputOption())
    .option("--branch-name <s>")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.branchName) body.branchName = opts.branchName;
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("get-branch-specific-endpoint-config", merged, { postMcp });
      console.log(out);
    });

  program
    .command("destroy-ephemeral-environment")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "destroy-ephemeral-environment")!.description)
    .addOption(jsonInputOption())
    .requiredOption("--bns-environment-id <id>")
    .action(async (opts) => {
      const body = { bnsEnvironmentId: opts.bnsEnvironmentId };
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("destroy-ephemeral-environment", merged, { postMcp });
      console.log(out);
    });

  program
    .command("list-bunnyshell-environment-events")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-bunnyshell-environment-events")!.description)
    .addOption(jsonInputOption())
    .requiredOption("--bns-environment-id <id>")
    .option("--event-type <s>")
    .option("--event-status <s>")
    .option("--page <n>")
    .action(async (opts) => {
      const body: Record<string, unknown> = { bnsEnvironmentId: opts.bnsEnvironmentId };
      if (opts.eventType) body.eventType = opts.eventType;
      if (opts.eventStatus) body.eventStatus = opts.eventStatus;
      if (opts.page != null) body.page = Number(opts.page);
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("list-bunnyshell-environment-events", merged, { postMcp });
      console.log(out);
    });

  program
    .command("list-bunnyshell-workflow-jobs")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-bunnyshell-workflow-jobs")!.description)
    .addOption(jsonInputOption())
    .requiredOption("--bns-environment-id <id>")
    .option("--page <n>")
    .action(async (opts) => {
      const body: Record<string, unknown> = { bnsEnvironmentId: opts.bnsEnvironmentId };
      if (opts.page != null) body.page = Number(opts.page);
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("list-bunnyshell-workflow-jobs", merged, { postMcp });
      console.log(out);
    });

  program
    .command("get-bunnyshell-workflow-job-logs")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-bunnyshell-workflow-job-logs")!.description)
    .addOption(jsonInputOption())
    .requiredOption("--bns-environment-id <id>")
    .requiredOption("--workflow-job-id <id>")
    .action(async (opts) => {
      const body = { bnsEnvironmentId: opts.bnsEnvironmentId, workflowJobId: opts.workflowJobId };
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("get-bunnyshell-workflow-job-logs", merged, { postMcp });
      console.log(out);
    });

  addTruecoverageScopeFlags(
    program
      .command("query-truecoverage")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "query-truecoverage")!.description)
      .addOption(jsonInputOption())
      .requiredOption(
        "--view <name>",
        "events | event-details | time-series | transition | child-tree",
      )
      .option("--event-title <title>", "Required for event-details, transition, child-tree")
      .option("--next-event-title <title>", "Required for transition")
      .option(
        "--metric-type <name>",
        "Optional for time-series: SESSION_COUNT | RELATIVE_FREQUENCY | …",
      ),
  ).action(async (opts) => {
    const body: Record<string, unknown> = { view: String(opts.view) };
    if (opts.eventTitle) body.eventTitle = String(opts.eventTitle);
    if (opts.nextEventTitle) body.nextEventTitle = String(opts.nextEventTitle);
    if (opts.metricType) body.metricType = String(opts.metricType);
    const base = scopeFromFlags(opts);
    if (base) body.baseScope = base;
    const merged = mergeBodies(body, opts.jsonInput);
    const out = await runTool("query-truecoverage", merged, { postMcp });
    console.log(out);
  });

  program
    .command("list-truecoverage-dimensions")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-truecoverage-dimensions")!.description)
    .addOption(jsonInputOption())
    .requiredOption(
      "--kind <name>",
      "environments | session-metadata-keys | event-metadata-keys",
    )
    .option("--event-title <title>", "Required for event-metadata-keys")
    .action(async (opts) => {
      const body: Record<string, unknown> = { kind: String(opts.kind) };
      if (opts.eventTitle) body.eventTitle = String(opts.eventTitle);
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("list-truecoverage-dimensions", merged, { postMcp });
      console.log(out);
    });

  program
    .command("list-rum-environments")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-rum-environments")!.description)
    .addOption(jsonInputOption())
    .action(async (opts) => {
      const merged = mergeBodies({}, opts.jsonInput);
      const out = await runTool("list-rum-environments", merged, { postMcp });
      console.log(out);
    });

  addTruecoverageScopeFlags(
    program
      .command("get-truecoverage-events")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-truecoverage-events")!.description)
      .addOption(jsonInputOption())
  ).action(async (opts) => {
    const body: Record<string, unknown> = {};
    const base = scopeFromFlags(opts);
    if (base) body.baseExecutionScope = base;
    const merged = mergeBodies(body, opts.jsonInput);
    const out = await runTool("get-truecoverage-events", merged, { postMcp });
    console.log(out);
  });

  addTruecoverageScopeFlags(
    program
      .command("get-truecoverage-event-details")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-truecoverage-event-details")!.description)
      .addOption(jsonInputOption())
      .option("--event-title <title>", "Event title (or set eventTitle in --json-input)")
  ).action(async (opts) => {
    const body: Record<string, unknown> = {};
    if (opts.eventTitle) body.eventTitle = String(opts.eventTitle);
    const base = scopeFromFlags(opts);
    if (base) body.baseExecutionScope = base;
    const merged = mergeBodies(body, opts.jsonInput);
    const out = await runTool("get-truecoverage-event-details", merged, { postMcp });
    console.log(out);
  });

  addTruecoverageScopeFlags(
    program
      .command("get-truecoverage-child-event-tree")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-truecoverage-child-event-tree")!.description)
      .addOption(jsonInputOption())
      .option("--event-title <title>", "Parent event title (or set eventTitle in --json-input)")
  ).action(async (opts) => {
    const body: Record<string, unknown> = {};
    if (opts.eventTitle) body.eventTitle = String(opts.eventTitle);
    const base = scopeFromFlags(opts);
    if (base) body.baseScope = base;
    const merged = mergeBodies(body, opts.jsonInput);
    const out = await runTool("get-truecoverage-child-event-tree", merged, { postMcp });
    console.log(out);
  });

  addTruecoverageScopeFlags(
    program
      .command("get-truecoverage-event-transition")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-truecoverage-event-transition")!.description)
      .addOption(jsonInputOption())
      .option("--event-title <title>", "From event (or eventTitle in --json-input)")
      .option("--next-event-title <title>", "To event (or nextEventTitle in --json-input)")
  ).action(async (opts) => {
    const body: Record<string, unknown> = {};
    if (opts.eventTitle) body.eventTitle = String(opts.eventTitle);
    if (opts.nextEventTitle) body.nextEventTitle = String(opts.nextEventTitle);
    const base = scopeFromFlags(opts);
    if (base) body.baseScope = base;
    const merged = mergeBodies(body, opts.jsonInput);
    const out = await runTool("get-truecoverage-event-transition", merged, { postMcp });
    console.log(out);
  });

  addTruecoverageScopeFlags(
    program
      .command("get-truecoverage-event-time-series")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-truecoverage-event-time-series")!.description)
      .addOption(jsonInputOption())
      .option("--event-title <title>", "Optional event title")
      .option(
        "--metric-type <name>",
        "SESSION_COUNT | RELATIVE_FREQUENCY | PERCENTAGE_TERMINAL_EVENT | SESSION_POSITION | …"
      )
  ).action(async (opts) => {
    const body: Record<string, unknown> = {};
    if (opts.eventTitle) body.eventTitle = String(opts.eventTitle);
    if (opts.metricType) body.metricType = String(opts.metricType);
    const base = scopeFromFlags(opts);
    if (base) body.baseExecutionScope = base;
    const merged = mergeBodies(body, opts.jsonInput);
    const out = await runTool("get-truecoverage-event-time-series", merged, { postMcp });
    console.log(out);
  });

  program
    .command("get-truecoverage-session-metadata-keys")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-truecoverage-session-metadata-keys")!.description)
    .addOption(jsonInputOption())
    .action(async (opts) => {
      const merged = mergeBodies({}, opts.jsonInput);
      const out = await runTool("get-truecoverage-session-metadata-keys", merged, { postMcp });
      console.log(out);
    });

  program
    .command("get-truecoverage-event-metadata-keys")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-truecoverage-event-metadata-keys")!.description)
    .addOption(jsonInputOption())
    .option("--event-title <title>", "Event title (or set eventTitle in --json-input)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.eventTitle) body.eventTitle = String(opts.eventTitle);
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("get-truecoverage-event-metadata-keys", merged, { postMcp });
      console.log(out);
    });

  program
    .command("list-screen-states")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-screen-states")!.description)
    .addOption(jsonInputOption())
    .option("--environment <s>", "optional environment tag (forward compatibility)")
    .action(async (opts) => {
      const body: Record<string, string> = {};
      if (opts.environment) body.environment = String(opts.environment);
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("list-screen-states", merged, { postMcp });
      console.log(out);
    });

  addReleaseLabelOption(
    program
      .command("get-release")
      .alias("get-release-details")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-release")!.description)
      .addOption(jsonInputOption()),
    "Release version / label (omit to list). --release-version is an alias. --version / -V prints the CLI version only.",
  )
    .option("--detail <detail>", "CATALOG (default) or GATE")
    .option("--environment <name>", "List filter: environment tag")
    .option("--page-size <n>", "List page size")
    .option("--page-token <token>", "List page token")
    .option("--exclude-archived", "List: omit archived releases")
    .action(async (opts) => {
      const body: Record<string, unknown> = { ...cliReleaseVersionField(opts) };
      if (opts.detail) body.detail = String(opts.detail).trim().toUpperCase();
      if (opts.environment) body.environment = String(opts.environment).trim();
      if (opts.pageSize != null) body.pageSize = Number(opts.pageSize);
      if (opts.pageToken) body.pageToken = String(opts.pageToken).trim();
      if (opts.excludeArchived) body.excludeArchived = true;
      const merged = mergeBodies(body, opts.jsonInput) as Record<string, unknown>;
      if (typeof merged.detail === "string") merged.detail = merged.detail.trim().toUpperCase();
      const out = await runTool("get-release", merged, { postMcp });
      console.log(out);
    });

  addReleaseLabelOption(
    program
      .command("upsert-release")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "upsert-release")!.description)
      .addOption(jsonInputOption()),
    "Release version / label. --release-version is an alias. --version / -V prints the CLI version only.",
  )
    .option("--git-commit-sha <sha>", "Cut git SHA")
    .option("--git-sha <sha>", "Alias for --git-commit-sha")
    .option("--prior-release-version <version>", "Previous release label")
    .option("--release-type <type>", "Release type")
    .option("--lifecycle-status <status>", "Release lifecycle status")
    .option("--environment <name>", "Environment tag (create only)")
    .option("--due-date-millis <ms>", "Due date as UTC epoch millis (update only)")
    .option("--branch-id <id>", "Branch id (update only)")
    .option(
      "--focus-areas <json>",
      "JSON array of FileScope focus areas (plans paths). Prefer --json-input for nested bodies.",
    )
    .action(async (opts) => {
    const body: Record<string, unknown> = { ...cliReleaseVersionField(opts) };
    if (opts.gitCommitSha) body.gitCommitSha = String(opts.gitCommitSha).trim();
    else if (opts.gitSha) body.gitCommitSha = String(opts.gitSha).trim();
    if (opts.priorReleaseVersion) body.priorReleaseVersion = String(opts.priorReleaseVersion).trim();
    if (opts.releaseType) body.releaseType = String(opts.releaseType).trim();
    if (opts.lifecycleStatus) body.lifecycleStatus = String(opts.lifecycleStatus).trim();
    if (opts.environment) body.environment = String(opts.environment).trim();
    if (opts.dueDateMillis != null) body.dueDateMillis = Number(opts.dueDateMillis);
    if (opts.branchId) body.branchId = String(opts.branchId).trim();
    if (opts.focusAreas) {
      try {
        body.focusAreas = JSON.parse(String(opts.focusAreas));
      } catch {
        throw new Error("--focus-areas must be a JSON array");
      }
    }
    const merged = mergeBodies(body, opts.jsonInput) as { version?: string };
    if (!merged.version || String(merged.version).trim() === "") {
      throw new Error("version is required (--release or --json-input)");
    }
    console.log(await runTool("upsert-release", merged, { postMcp }));
  });

  addReleaseLabelOption(
    program
      .command("upsert-release-note")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "upsert-release-note")!.description)
      .addOption(jsonInputOption()),
    "Release version / label (must already exist). --release-version is an alias.",
  )
    .option("--content <markdown>", "full release notes markdown")
    .option("--content-file <path>", "read release notes markdown from a local file")
    .action(async (opts) => {
      let content = opts.content as string | undefined;
      if (opts.contentFile) content = await readFile(String(opts.contentFile), "utf8");
      const body: Record<string, unknown> = { ...cliReleaseVersionField(opts) };
      if (content !== undefined) body.content = content;
      const merged = mergeBodies(body, opts.jsonInput) as Record<string, unknown>;
      if (!merged.version || String(merged.version).trim() === "") {
        throw new Error("version is required (--release or --json-input)");
      }
      if (merged.content === undefined || merged.content === null || merged.content === "") {
        throw new Error("Provide --content or --content-file (or full body via --json-input)");
      }
      console.log(await runTool("upsert-release-note", merged, { postMcp }));
    });

  addReleaseLabelOption(
    program
      .command("get-release-note")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-release-note")!.description)
      .addOption(jsonInputOption()),
    "Release version / label. --release-version is an alias.",
  ).action(async (opts) => {
    const merged = mergeBodies({ ...cliReleaseVersionField(opts) }, opts.jsonInput) as Record<string, unknown>;
    if (!merged.version || String(merged.version).trim() === "") {
      throw new Error("version is required (--release or --json-input)");
    }
    console.log(await runTool("get-release-note", merged, { postMcp }));
  });

  addReleaseLabelOption(
    program
      .command("create-security-scan")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "create-security-scan")!.description)
      .addOption(jsonInputOption()),
    "Release version / label for the scan. Prefer --json-input for check config bodies.",
  )
    .action(async (opts) => {
      const body: Record<string, unknown> = { ...cliReleaseVersionField(opts) };
      const merged = mergeBodies(body, opts.jsonInput) as {
        version?: string;
        dastCheckConfig?: unknown;
        sastCheckConfig?: unknown;
        depsCheckConfig?: unknown;
        leaksCheckConfig?: unknown;
      };
      if (!merged.version || String(merged.version).trim() === "") {
        throw new Error("version is required (--release or --json-input)");
      }
      console.log(await runTool("create-security-scan", merged, { postMcp }));
    });

  program
    .command("manage-test-run")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "manage-test-run")!.description)
    .addOption(jsonInputOption())
    .option("--id <id>", "Test run id (omit to create)")
    .option("--release <label>", "Release label (required to create)")
    .option("--release-version <label>", "Alias for --release")
    .option("--title <title>", "Test run title")
    .option("--environment <name>", "Environment tag (server defaults QA)")
    .option("--due-date <date>", "Due date (YYYY-MM-DD, ISO datetime, or epoch millis)")
    .option("--status <status>", "ACTIVE | COMPLETED | ARCHIVED")
    .option("--batch-invocation-ids <csv>", "Comma-separated batch invocation ids")
    .option("--commit-range <mode>", "FIND (discover) or LINK (attach unlinked batches)")
    .option("--limit-when-no-prior <n>", "Max batches to consider when no prior release cut exists")
    .action(async (opts) => {
    const body: Record<string, unknown> = {};
    if (opts.id) body.id = String(opts.id).trim();
    const release = cliReleaseLabel(opts);
    if (release) body.release = release;
    if (opts.title) body.title = String(opts.title).trim();
    if (opts.environment) body.environment = String(opts.environment).trim();
    if (opts.dueDate != null) {
      const raw = String(opts.dueDate).trim();
      body.dueDate = /^\d+$/.test(raw) ? Number(raw) : raw;
    }
    if (opts.status) body.status = String(opts.status).trim().toUpperCase();
    if (opts.batchInvocationIds) {
      body.batchInvocationIds = String(opts.batchInvocationIds)
        .split(",")
        .map((s: string) => s.trim())
        .filter(Boolean);
    }
    if (opts.commitRange) body.commitRange = String(opts.commitRange).trim().toUpperCase();
    if (opts.limitWhenNoPrior != null) body.limitWhenNoPrior = Number(opts.limitWhenNoPrior);
    const merged = mergeBodies(body, opts.jsonInput) as { id?: string; release?: string };
    if (!(merged.id ?? "").toString().trim() && !(merged.release ?? "").toString().trim()) {
      throw new Error("release is required to create; pass --id to update");
    }
    console.log(await runTool("manage-test-run", merged, { postMcp }));
  });

  program
    .command("get-security-scan-config")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-security-scan-config")!.description)
    .addOption(jsonInputOption())
    .option("--id <scanId>", "Security scan id")
    .action(async (opts) => {
      const body: Record<string, string> = {};
      if (opts.id) body.id = String(opts.id);
      const merged = mergeBodies(body, opts.jsonInput) as { id?: string };
      if (!merged.id || String(merged.id).trim() === "") {
        throw new Error("id is required (--id or --json-input {\"id\":\"...\"})");
      }
      const out = await runTool("get-security-scan-config", { id: String(merged.id).trim() }, { postMcp });
      console.log(out);
    });

  program
    .command("update-scan-progress")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "update-scan-progress")!.description)
    .addOption(jsonInputOption())
    .option("--id <scanId>", "Security scan id")
    .option("--status <status>", "QUEUED | IN_PROGRESS | COMPLETED | EXCEPTION")
    .action(async (opts) => {
      const body: Record<string, string> = {};
      if (opts.id) body.id = String(opts.id);
      if (opts.status) body.status = String(opts.status);
      const merged = mergeBodies(body, opts.jsonInput) as { id?: string; status?: string };
      if (!merged.id || String(merged.id).trim() === "") {
        throw new Error("id is required");
      }
      if (!merged.status || String(merged.status).trim() === "") {
        throw new Error("status is required (QUEUED | IN_PROGRESS | COMPLETED | EXCEPTION)");
      }
      const out = await runTool(
        "update-scan-progress",
        { id: String(merged.id).trim(), status: String(merged.status).trim() },
        { postMcp },
      );
      console.log(out);
    });

  program
    .command("report-scan-findings")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "report-scan-findings")!.description)
    .addOption(jsonInputOption())
    .option("--id <scanId>", "Security scan id (alias of --scan-id)")
    .option("--scan-id <scanId>", "Security scan id")
    .option("--scanner <scanner>", "DAST | SAST | DEPS | SECRETS")
    .option("--report-file <path>", "Path to the scanner JSON report")
    .option("--mark-completed", "Mark the scan COMPLETED after ingest")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.scanId) body.scanId = String(opts.scanId);
      else if (opts.id) body.scanId = String(opts.id);
      if (opts.scanner) body.scanner = String(opts.scanner).trim().toUpperCase();
      if (opts.reportFile) body.reportFile = String(opts.reportFile);
      if (opts.markCompleted) body.markCompleted = true;
      const merged = mergeBodies(body, opts.jsonInput) as {
        id?: string;
        scanId?: string;
        scanner?: string;
        reportFile?: string;
        reportJson?: string;
        markCompleted?: boolean;
      };
      if (!(merged.scanId ?? merged.id ?? "").toString().trim()) {
        throw new Error("scanId is required");
      }
      if (!merged.scanner || String(merged.scanner).trim() === "") {
        throw new Error("scanner is required (DAST | SAST | DEPS | SECRETS)");
      }
      if (!(merged.reportFile ?? "").toString().trim() && !(merged.reportJson ?? "").toString().trim()) {
        throw new Error("reportFile or reportJson is required");
      }
      console.log(await runTool("report-scan-findings", merged, { postMcp }));
    });

  program
    .command("upsert-screen-states")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "upsert-screen-states")!.description)
    .addOption(jsonInputOption())
    .action(async (opts) => {
      const merged = mergeBodies({}, opts.jsonInput);
      const out = await runTool("upsert-screen-states", merged, { postMcp });
      console.log(out);
    });

  program
    .command("list-semantic-similar-tests")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-semantic-similar-tests")!.description)
    .addOption(jsonInputOption())
    .option("--folder-path <path>", "folder under tests root, slash-separated")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      const scope: { folderPath?: string } = {};
      if (opts.folderPath) scope.folderPath = opts.folderPath;
      if (Object.keys(scope).length) body.scope = scope;
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("list-semantic-similar-tests", merged, { postMcp });
      console.log(out);
    });

  program
    .command("mark-tests-for-review")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "mark-tests-for-review")!.description)
    .addOption(jsonInputOption())
    .action(async (opts) => {
      const merged = mergeBodies({}, opts.jsonInput);
      const out = await runTool("mark-tests-for-review", merged, { postMcp });
      console.log(out);
    });

  program
    .command("select-smart-smoke-tests")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "select-smart-smoke-tests")!.description)
    .addOption(jsonInputOption())
    .option("--include-tags <csv>")
    .option("--max-tests <n>")
    .option("--max-time-budget-mins <n>")
    .option("--suite-percentage <n>")
    .option("--branch-name <s>")
    .option("--environment <s>")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.includeTags) {
        body.includeTags = String(opts.includeTags).split(",").map((s: string) => s.trim()).filter(Boolean);
      }
      if (opts.maxTests != null) body.maxTests = Number(opts.maxTests);
      if (opts.maxTimeBudgetMins != null) body.maxTimeBudgetMins = Number(opts.maxTimeBudgetMins);
      if (opts.suitePercentage != null) body.suitePercentage = Number(opts.suitePercentage);
      if (opts.branchName) body.branchName = String(opts.branchName);
      if (opts.environment) body.environment = String(opts.environment);
      console.log(await runTool("select-smart-smoke-tests", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("list-semantic-nearby")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-semantic-nearby")!.description)
    .addOption(jsonInputOption())
    .action(async (opts) => {
      const merged = mergeBodies({}, opts.jsonInput);
      const out = await runTool("list-semantic-nearby", merged, { postMcp });
      console.log(out);
    });

  program
    .command("set-entity-distinct")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "set-entity-distinct")!.description)
    .addOption(jsonInputOption())
    .option("--entity-type <type>", "STORY | SCENARIO | TEST | ISSUE | EVENT")
    .option("--distinct", "Mark as distinct (default true)")
    .option("--no-distinct", "Remove a distinct mark")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.entityType) body.entityType = String(opts.entityType).trim().toUpperCase();
      if (opts.distinct === false) body.distinct = false;
      else if (opts.distinct === true) body.distinct = true;
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("set-entity-distinct", merged, { postMcp });
      console.log(out);
    });

  program
    .command("get-requirement-quality-report")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-requirement-quality-report")!.description)
    .addOption(jsonInputOption())
    .option("--subject-type <STORY|SCENARIO>", "STORY for US-<n>, SCENARIO for TS-<n>")
    .option("--subject-entity-id <id>", "Platform subject entity id")
    .option("--ordinal-id <n>", "Numeric part of US-<n> or TS-<n>")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.subjectType) body.subjectType = String(opts.subjectType).trim();
      if (opts.subjectEntityId) body.subjectEntityId = String(opts.subjectEntityId).trim();
      if (opts.ordinalId != null) body.ordinalId = Number(opts.ordinalId);
      const merged = mergeBodies(body, opts.jsonInput) as {
        subjectType?: string;
        subjectEntityId?: string;
        ordinalId?: number;
      };
      if (!merged.subjectType || String(merged.subjectType).trim() === "") {
        throw new Error("subjectType is required (STORY | SCENARIO)");
      }
      const out = await runTool(
        "get-requirement-quality-report",
        {
          subjectType: String(merged.subjectType).trim(),
          ...(merged.subjectEntityId ? { subjectEntityId: String(merged.subjectEntityId).trim() } : {}),
          ...(merged.ordinalId != null ? { ordinalId: Number(merged.ordinalId) } : {}),
        },
        { postMcp },
      );
      console.log(out);
    });

  program
    .command("report-requirement-quality-findings")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "report-requirement-quality-findings")!.description)
    .addOption(jsonInputOption())
    .option("--report-file <path>", "Path to RequirementQualityReport JSON (camelCase)")
    .option("--subject-type <STORY|SCENARIO>", "Merge into report.subject when resolving entity id")
    .option("--subject-entity-id <id>", "Platform subject entity id (story DB id or scenario UUID)")
    .option("--ordinal-id <n>", "US-<n> or TS-<n> numeric id; resolves subjectEntityId via get-report")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.reportFile) body.reportFile = String(opts.reportFile);
      if (opts.subjectType) body.subjectType = String(opts.subjectType).trim();
      if (opts.subjectEntityId) body.subjectEntityId = String(opts.subjectEntityId).trim();
      if (opts.ordinalId != null) body.ordinalId = Number(opts.ordinalId);
      const merged = mergeBodies(body, opts.jsonInput);
      const out = await runTool("report-requirement-quality-findings", merged, { postMcp });
      console.log(out);
    });

  // Workflow policy + traceability tools (US-181). Prefer --json-input for nested TestLocator.
  program
    .command("report-agent-action")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "report-agent-action")!.description)
    .addOption(jsonInputOption())
    .requiredOption("--workflow-id <id>", "Catalog workflow id")
    .requiredOption("--workflow-execution-id <ulid>", "Stable ULID for the whole run")
    .requiredOption(
      "--action-type <type>",
      "CREATED|UPDATED|DELETED|ANALYZED|IMPLEMENTED|WORKFLOW_STARTED|ACTION_COMPLETED|ACTION_FAILED",
    )
    .option("--policy-file <name>", "Policy filename")
    .option("--policy-version <semver>", "Policy version from frontmatter")
    .option("--git-sha <sha>", "Current HEAD sha")
    .option("--actor-type <type>", "LOCAL_AGENT|CLOUD_AGENT (or local-agent|cloud-agent)")
    .option("--user-id <id>", "Optional user id for traceability")
    .option("--branch-name <name>", "Git branch")
    .option("--agent-model <model>", "Optional agent model id (agent/CLI only)")
    .option("--skill-version <semver>", "TestChimp skill version from SKILL.md frontmatter")
    .option("--cli-version <semver>", "CLI version (defaults to this package version)")
    .requiredOption(
      "--entity-type <type>",
      "USER_STORY|SCENARIO|SMART_TEST|POLICY|ISSUE|TEST_EXECUTION|TEST_INVOCATION_BATCH|EXPLORATION|EVENT|WORKFLOW",
    )
    .option("--entity-identity <ordinal>", "Project-scoped ordinal id (mutually exclusive with --test-json)")
    .option("--test-json <json>", "TestLocator JSON (folderPath/fileName/testSuite/testName)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {
        workflowId: String(opts.workflowId),
        workflowExecutionId: String(opts.workflowExecutionId),
        actionType: String(opts.actionType),
        entityType: String(opts.entityType),
      };
      if (opts.policyFile) body.policyFile = String(opts.policyFile);
      if (opts.policyVersion) body.policyVersion = String(opts.policyVersion);
      const gitSha = resolveGitHeadSha(opts.gitSha ? String(opts.gitSha) : undefined);
      if (gitSha) body.gitSha = gitSha;
      if (opts.actorType) body.actorType = String(opts.actorType);
      if (opts.userId) body.userId = String(opts.userId);
      if (opts.branchName) body.branchName = String(opts.branchName);
      if (opts.agentModel) body.agentModel = String(opts.agentModel).trim();
      if (opts.skillVersion) body.skillVersion = String(opts.skillVersion).trim();
      if (opts.cliVersion) body.cliVersion = String(opts.cliVersion).trim();
      if (opts.entityIdentity) body.entityIdentity = String(opts.entityIdentity);
      if (opts.testJson) body.test = JSON.parse(String(opts.testJson));
      const merged = mergeBodies(body, opts.jsonInput);
      console.log(await runTool("report-agent-action", merged, { postMcp }));
    });

  program
    .command("get-workflow-executions")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-workflow-executions")!.description)
    .addOption(jsonInputOption())
    .option("--workflow-execution-id <id>", "Fetch one execution by id")
    .option("--workflow-id <id>", "Catalog workflow id")
    .option("--branch-name <name>", "Optional branch filter")
    .option("--user-id <id>", "Optional per-user last run")
    .option("--latest-only", "Last execution for workflow-id")
    .option("--include-actions", "Include the action timeline")
    .option("--limit <n>", "Maximum results", (v) => Number(v))
    .option("--offset <n>", "Pagination offset", (v) => Number(v))
    .option("--pending-approval-only", "Only PENDING_INVOKE_APPROVAL / PLANNED")
    .option("--assigned-to-me-only", "Only executions assigned to the caller")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.workflowExecutionId) body.workflowExecutionId = String(opts.workflowExecutionId);
      if (opts.workflowId) body.workflowId = String(opts.workflowId);
      if (opts.branchName) body.branchName = String(opts.branchName);
      if (opts.userId) body.userId = String(opts.userId);
      if (opts.latestOnly) body.latestOnly = true;
      if (opts.includeActions) body.includeActions = true;
      if (opts.limit != null) body.limit = opts.limit;
      if (opts.offset != null) body.offset = opts.offset;
      if (opts.pendingApprovalOnly) body.pendingApprovalOnly = true;
      if (opts.assignedToMeOnly) body.assignedToMeOnly = true;
      console.log(await runTool("get-workflow-executions", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("update-workflow-execution-assignees")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "update-workflow-execution-assignees")!.description)
    .addOption(jsonInputOption())
    .option("--workflow-execution-id <id>", "Workflow execution id")
    .option("--assignee <userIdOrEmail>", "New assignee (team member user id or email)")
    .option("--add-cc <list>", "Comma-separated user ids or emails to CC")
    .option("--remove-cc <list>", "Comma-separated user ids to remove from CC")
    .action(async (opts) => {
      const csv = (v: unknown) =>
        String(v)
          .split(",")
          .map((e) => e.trim())
          .filter(Boolean);
      const body: Record<string, unknown> = {};
      if (opts.workflowExecutionId) body.workflowExecutionId = String(opts.workflowExecutionId);
      if (opts.assignee) body.assignee = String(opts.assignee);
      if (opts.addCc) body.addCc = csv(opts.addCc);
      if (opts.removeCc) body.removeCc = csv(opts.removeCc);
      const merged = mergeBodies(body, opts.jsonInput);
      console.log(await runTool("update-workflow-execution-assignees", merged, { postMcp }));
    });

  program
    .command("ask-user-question-async")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "ask-user-question-async")!.description)
    .addOption(jsonInputOption())
    .requiredOption("--workflow-execution-id <id>", "Workflow execution id")
    .requiredOption("--question <text>", "Question to ask the user")
    .requiredOption("--choices <json>", "JSON array of {id,label} choices")
    .option("--recommended-choice-id <id>", "Choice id to recommend")
    .option("--chimphands-session-id <id>", "ChimpHands session id when known")
    .action(async (opts) => {
      const choices = JSON.parse(String(opts.choices));
      const body: Record<string, unknown> = {
        workflowExecutionId: String(opts.workflowExecutionId),
        question: String(opts.question),
        choices,
      };
      if (opts.recommendedChoiceId) body.recommendedChoiceId = String(opts.recommendedChoiceId);
      if (opts.chimphandsSessionId) body.chimphandsSessionId = String(opts.chimphandsSessionId);
      console.log(await runTool("ask-user-question-async", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("get-policies")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-policies")!.description)
    .addOption(jsonInputOption())
    .option("--policy-file-name <name>", "e.g. run-qa.policy.md (omit to list)")
    .option("--workflow-id <id>", "Filter the list by catalog workflow id")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.policyFileName) body.policyFileName = String(opts.policyFileName);
      if (opts.workflowId) body.workflowId = String(opts.workflowId);
      console.log(await runTool("get-policies", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("ask-about-testchimp")
    .alias("ask-testchimp-question")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "ask-about-testchimp")!.description)
    .addOption(jsonInputOption())
    .argument("[question]", "Open-ended question about TestChimp")
    .option("--question <text>", "Open-ended question about TestChimp")
    .action(async (questionArg, opts) => {
      const body: Record<string, unknown> = {};
      const fromFlag = typeof opts.question === "string" ? opts.question.trim() : "";
      const fromArg = typeof questionArg === "string" ? questionArg.trim() : "";
      if (fromFlag) body.question = fromFlag;
      else if (fromArg) body.question = fromArg;
      const merged = mergeBodies(body, opts.jsonInput) as { question?: string };
      if (!(merged.question ?? "").toString().trim()) {
        throw new Error("question is required (--question, positional, or --json-input)");
      }
      console.log(await runTool("ask-about-testchimp", merged, { postMcp }));
    });

  for (const kebab of [
    "get-org-capabilities",
    "get-proof-points",
    "list-workflow-catalog",
  ] as const) {
    program
      .command(kebab)
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === kebab)!.description)
      .addOption(jsonInputOption())
      .action(async (opts) => {
        const merged = mergeBodies({}, opts.jsonInput);
        console.log(await runTool(kebab, merged, { postMcp }));
      });
  }

  program
    .command("upsert-policy")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "upsert-policy")!.description)
    .addOption(jsonInputOption())
    .option("--policy-file-name <name>", "e.g. connect-to-test-env.policy.md")
    .option("--content <markdown>", "full markdown including frontmatter")
    .option("--content-file <path>", "read markdown from file")
    .action(async (opts) => {
      let content = opts.content as string | undefined;
      if (opts.contentFile) content = await readFile(String(opts.contentFile), "utf8");
      const body: Record<string, unknown> = {};
      if (opts.policyFileName) body.policyFileName = String(opts.policyFileName);
      if (content) body.content = content;
      const merged = mergeBodies(body, opts.jsonInput) as Record<string, unknown>;
      if (!merged.policyFileName || !merged.content) {
        throw new Error(
          "Provide --policy-file-name and --content or --content-file (or full body via --json-input)",
        );
      }
      console.log(await runTool("upsert-policy", merged, { postMcp }));
    });

  program
    .command("upsert-plans-support-file")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "upsert-plans-support-file")!.description)
    .addOption(jsonInputOption())
    .option(
      "--file-path <path>",
      "path relative to mapped plans root (e.g. knowledge/workflow_plans/run-qa/<ulid>.plan.md)",
    )
    .option("--content <markdown>", "full file content")
    .option("--content-file <path>", "read content from local file")
    .action(async (opts) => {
      let content = opts.content as string | undefined;
      if (opts.contentFile) content = await readFile(String(opts.contentFile), "utf8");
      const body: Record<string, unknown> = {};
      if (opts.filePath) body.filePath = String(opts.filePath);
      if (content !== undefined) body.content = content;
      const merged = mergeBodies(body, opts.jsonInput) as Record<string, unknown>;
      if (!merged.filePath || merged.content === undefined || merged.content === null) {
        throw new Error(
          "Provide --file-path and --content or --content-file (or full body via --json-input)",
        );
      }
      console.log(await runTool("upsert-plans-support-file", merged, { postMcp }));
    });

  program
    .command("get-plans-support-file")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-plans-support-file")!.description)
    .addOption(jsonInputOption())
    .option(
      "--file-path <path>",
      "path relative to mapped plans root (e.g. knowledge/workflow_plans/run-qa/<ulid>.plan.md)",
    )
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.filePath) body.filePath = String(opts.filePath);
      const merged = mergeBodies(body, opts.jsonInput) as Record<string, unknown>;
      if (!merged.filePath) {
        throw new Error("Provide --file-path (or full body via --json-input)");
      }
      console.log(await runTool("get-plans-support-file", merged, { postMcp }));
    });

  program
    .command("get-api-operations")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-api-operations")!.description)
    .addOption(jsonInputOption())
    .option("--id <ulid>", "TestChimp operation id (ULID PK) — preferred for detail")
    .option("--root-file-path <path>", "Repo-relative OpenAPI root path")
    .option("--service-key <key>", "Internal service key")
    .option("--oas-operation-id <id>", "OpenAPI operationId")
    .option("--http-method <method>", "HTTP method (with --path-template)")
    .option("--path-template <path>", "OpenAPI path template (with --http-method)")
    .option("--include-manual", "Include MANUAL test_mode coverage")
    .option("--include-removed", "Include soft-deleted schema fields / response codes")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.id) body.id = String(opts.id);
      if (opts.rootFilePath) body.rootFilePath = String(opts.rootFilePath);
      if (opts.serviceKey) body.serviceKey = String(opts.serviceKey);
      if (opts.oasOperationId) body.oasOperationId = String(opts.oasOperationId);
      if (opts.httpMethod) body.httpMethod = String(opts.httpMethod);
      if (opts.pathTemplate) body.pathTemplate = String(opts.pathTemplate);
      if (opts.includeManual) body.includeManual = true;
      if (opts.includeRemoved) body.includeRemoved = true;
      console.log(await runTool("get-api-operations", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("list-perf-runs")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-perf-runs")!.description)
    .addOption(jsonInputOption())
    .option("--testchimp-id <id>")
    .option("--kind <kind>", "JOURNEY | COMPOSITE")
    .option("--branch-name <name>")
    .option("--profile <name>")
    .option("--dataset <name>")
    .option("--llm-mode <mode>")
    .option("--environment <name>")
    .option("--run-id <id>", "Fetch one run by id")
    .option("--include-raw", "Include the raw performance payload")
    .option("--release <label>")
    .option("--release-version <label>", "Alias for --release")
    .option("--folder-path <path>")
    .option("--batch-invocation-id <id>")
    .option("--group-by-batch")
    .option("--limit <n>", "Maximum results", (v) => Number(v))
    .option("--offset <n>", "Pagination offset", (v) => Number(v))
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.runId) body.runId = String(opts.runId);
      if (opts.includeRaw) body.includeRaw = true;
      if (opts.testchimpId) body.testchimpId = String(opts.testchimpId);
      if (opts.kind) body.kind = String(opts.kind);
      if (opts.branchName) body.branchName = String(opts.branchName);
      if (opts.profile) body.profile = String(opts.profile);
      if (opts.dataset) body.dataset = String(opts.dataset);
      if (opts.llmMode) body.llmMode = String(opts.llmMode);
      if (opts.environment) body.environment = String(opts.environment);
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.folderPath) body.folderPath = String(opts.folderPath);
      if (opts.batchInvocationId) body.batchInvocationId = String(opts.batchInvocationId);
      if (opts.groupByBatch) body.groupByBatch = true;
      if (opts.limit != null) body.limit = opts.limit;
      if (opts.offset != null) body.offset = opts.offset;
      console.log(await runTool("list-perf-runs", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("get-feature-flag-setup-status")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-feature-flag-setup-status")!.description)
    .addOption(jsonInputOption())
    .action(async (opts) => {
      console.log(await runTool("get-feature-flag-setup-status", mergeBodies({}, opts.jsonInput), { postMcp }));
    });

  addReleaseLabelOption(
    program
      .command("get-feature-flag-coverage")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-feature-flag-coverage")!.description)
      .addOption(jsonInputOption()),
  )
    .option("--story-ordinal-ids <csv>", "comma-separated story ids (12 or US-12)")
    .option("--folder-path <path>", "plans folder scope, slash-separated (e.g. plans/stories/checkout)")
    .option("--artifact-type <type>", "with --folder-path: USER_STORY_ARTIFACT | SCENARIO_ARTIFACT")
    .option("--scopes <json>", "JSON array of FileScope entries ({folderPath?, ids?, artifactType?}); prefer --json-input for nested bodies")
    .option("--branch-name <s>", "git branch (unknown branch returns HTTP 400)")
    .option("--environment <s>")
    .option("--window-start-millis <ms>", "window start, UTC epoch millis (default: last 30 days)", wholeNumberFlag)
    .option("--window-end-millis <ms>", "window end, UTC epoch millis", wholeNumberFlag)
    .option("--all-arms", "include tested arms and stories with no untested arms (sets untestedOnly=false)")
    .option("--max-stories <n>", "max stories returned (default 20, max 100)", wholeNumberFlag)
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.storyOrdinalIds) {
        const ids = parseStoryOrdinalIdsFlag("--story-ordinal-ids", opts.storyOrdinalIds);
        if (ids.length > 0) body.storyOrdinalIds = ids;
      }
      const scopes: Record<string, unknown>[] = [];
      if (opts.scopes) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(opts.scopes));
        } catch {
          throw new Error("--scopes must be a JSON array");
        }
        if (!Array.isArray(parsed)) throw new Error("--scopes must be a JSON array");
        scopes.push(...(parsed as Record<string, unknown>[]));
      }
      if (opts.folderPath) {
        const scope: Record<string, unknown> = {
          folderPath: String(opts.folderPath).split("/").map((p: string) => p.trim()).filter(Boolean),
        };
        if (opts.artifactType) scope.artifactType = String(opts.artifactType).trim().toUpperCase();
        scopes.push(scope);
      } else if (opts.artifactType) {
        throw new Error("--artifact-type requires --folder-path");
      }
      if (scopes.length > 0) body.scopes = scopes;
      if (opts.branchName) body.branchName = String(opts.branchName);
      if (opts.environment) body.environment = String(opts.environment);
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.windowStartMillis != null) body.windowStartMillis = String(opts.windowStartMillis);
      if (opts.windowEndMillis != null) body.windowEndMillis = String(opts.windowEndMillis);
      if (opts.allArms) body.untestedOnly = false;
      if (opts.maxStories != null) body.maxStories = opts.maxStories;
      console.log(await runTool("get-feature-flag-coverage", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("get-pathway-coverage-setup-status")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-pathway-coverage-setup-status")!.description)
    .addOption(jsonInputOption())
    .action(async (opts) => {
      console.log(
        await runTool("get-pathway-coverage-setup-status", mergeBodies({}, opts.jsonInput), { postMcp }),
      );
    });

  addReleaseLabelOption(
    program
      .command("get-code-coverage-tree")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-code-coverage-tree")!.description)
      .addOption(jsonInputOption()),
  )
    .option("--path <path>", "folder or file to open, as returned in a node's path (default: the top)")
    .option("--depth <n>", "levels of folders to return, 1 to 3", wholeNumberFlag)
    .option("--layers <csv>", "test layers to count: e2e, unit, integration (default e2e)")
    .option("--changed-only", "count only functions changed since the prior release")
    .option("--include-not-instrumented", "also show functions no collector instruments")
    .option("--states <csv>", "for a file path: only functions in these states")
    .action(async (opts) => {
      const csv = (value: unknown) => String(value).split(",").map((x) => x.trim().toUpperCase()).filter(Boolean);
      const body: Record<string, unknown> = {};
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.path) body.path = String(opts.path).trim();
      if (opts.depth != null) body.depth = opts.depth;
      if (opts.layers) body.layers = csv(opts.layers);
      if (opts.changedOnly) body.changedOnly = true;
      if (opts.includeNotInstrumented) body.includeNotInstrumented = true;
      if (opts.states) body.states = csv(opts.states);
      console.log(await runTool("get-code-coverage-tree", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  addReleaseLabelOption(
    program
      .command("get-code-coverage")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-code-coverage")!.description)
      .addOption(jsonInputOption()),
  )
    .option("--scope <changed|all>", "view filter: CHANGED (default) lists what changed since the prior release; ALL lists every function alive at the release")
    .option("--states <csv>", "only these states, e.g. NOT_EXECUTED,CHANGED_AFTER_LAST_TEST")
    .option("--component <name>", "only this component")
    .option("--path-prefix <path>", "repo-relative path prefix")
    .option("--limit <n>", "page size (default 200, max 1000)", wholeNumberFlag)
    .option("--page-token <token>", "page token from a previous response")
    .option("--include-deleted", "also list functions deleted since the prior release")
    .option("--function-id <id>", "drill-down for one function (missed lines, batches, tests)")
    .option("--layers <csv>", "layers --states refers to: e2e, unit, integration (default e2e)")
    .option("--full", "every field of each function instead of one short row")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.scope) {
        const s = String(opts.scope).trim().toUpperCase();
        if (s !== "CHANGED" && s !== "ALL") throw new Error("--scope must be changed or all");
        body.coverageScope = s;
      }
      if (opts.states) body.states = String(opts.states).split(",").map((x: string) => x.trim().toUpperCase()).filter(Boolean);
      if (opts.component) body.componentName = String(opts.component).trim();
      if (opts.pathPrefix) body.pathPrefix = String(opts.pathPrefix).trim();
      if (opts.limit != null) body.limit = opts.limit;
      if (opts.pageToken) body.pageToken = String(opts.pageToken).trim();
      if (opts.includeDeleted) body.includeDeleted = true;
      if (opts.functionId) body.functionId = String(opts.functionId).trim();
      if (opts.layers) body.layers = String(opts.layers).split(",").map((x: string) => x.trim().toUpperCase()).filter(Boolean);
      if (opts.full) body.full = true;
      console.log(await runTool("get-code-coverage", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  addReleaseLabelOption(
    program
      .command("get-release-code-coverage")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-release-code-coverage")!.description)
      .addOption(jsonInputOption()),
  )
    .option("--states <csv>", "only these states, e.g. NOT_EXECUTED,CHANGED_AFTER_LAST_TEST")
    .option("--component <name>", "only this component")
    .option("--path-prefix <path>", "repo-relative path prefix")
    .option("--limit <n>", "page size (default 200, max 1000)", wholeNumberFlag)
    .option("--page-token <token>", "page token from a previous response")
    .option("--include-deleted", "also list functions deleted since the prior release")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.states) body.states = String(opts.states).split(",").map((x: string) => x.trim().toUpperCase()).filter(Boolean);
      if (opts.component) body.componentName = String(opts.component).trim();
      if (opts.pathPrefix) body.pathPrefix = String(opts.pathPrefix).trim();
      if (opts.limit != null) body.limit = opts.limit;
      if (opts.pageToken) body.pageToken = String(opts.pageToken).trim();
      if (opts.includeDeleted) body.includeDeleted = true;
      console.log(await runTool("get-release-code-coverage", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  const coverage = program
    .command("coverage")
    .description("Code change coverage: which functions changed in a release and whether E2E tests ran them");
  addReleaseLabelOption(
    coverage
      .command("release-scan")
      .description(
        "Find the functions that changed between the prior release's commit and this release's commit (read from git " +
          "objects, nothing leaves your machine but hashes, signatures, paths and line numbers) and upload them. " +
          "Reads .testchimp/coverage.json for components (whole repo if absent). Needs @testchimp/code-coverage. " +
          "With a project key the commits come from the release; with a restricted CI key pass --head-sha and --prior-sha. " +
          "Coverage is measured for every function the tests run, changed or not; --scope only decides what is uploaded. " +
          "The default (changed) uploads just what changed since the prior release. Use --scope all once, on the first " +
          "scan or when get-code-coverage reports NEEDS_BASELINE or GAP, to upload the full function inventory.",
      ),
    "Release version / label to attach the change set to (required)",
  )
    .option("--head-sha <sha>", "release head commit (default: the release's git commit)")
    .option("--prior-sha <sha>", "prior release commit (default: the prior release's git commit)")
    .option("--first-release", "treat every function at head as changed (no prior release)")
    .option("--scope <changed|all>", "upload mode: changed (default) sends what changed since the prior release; all sends the full inventory (creates a baseline). Does not change which functions get coverage")
    .option("--config <path>", "coverage config (default .testchimp/coverage.json)")
    .option("--no-cache", "do not use ~/.testchimp/cache/code-inventory")
    .option("--dry-run", "scan and report; upload nothing")
    .option("--json", "print the result as JSON")
    .action(async (opts) => {
      const release = cliReleaseLabel(opts);
      if (!release) throw new Error("--release <label> is required");
      let scope: "changed" | "all" = "changed";
      if (opts.scope) {
        const s = String(opts.scope).trim().toLowerCase();
        if (s !== "changed" && s !== "all") throw new Error("--scope must be changed or all");
        scope = s;
      }
      const result = await runReleaseScan(
        {
          release,
          headSha: opts.headSha,
          priorSha: opts.priorSha,
          firstRelease: Boolean(opts.firstRelease),
          scope,
          configPath: opts.config,
          noCache: opts.cache === false,
          dryRun: Boolean(opts.dryRun),
        },
        {
          scan: scanChangeSet,
          fetchRelease: (r) => runTool("get-release", { version: r }, { postMcp }),
          resolveHead: async () => resolveGitHeadSha(),
          commitBefore,
          post: withGrowthPlanMessage(postIngress),
          log: (line) => console.error(line),
        },
      );
      console.log(opts.json ? JSON.stringify(result, null, 2) : `${result.uploaded ? "Uploaded" : "Scanned (dry run)"}: ${result.changed} changed, ${result.deleted} deleted for ${result.release} (scope=${result.scope})`);
    });

  coverage
    .command("collect")
    .description("Finish deferred collectors for a batch (coverage.py, deferred dotnet-coverage, deferred go-cover, deferred rust-llvm-cov): run after the server has exited. Reads the data, remaps container paths if configured, uploads function evidence and closes the collector.")
    .requiredOption("--batch <id>", "batch invocation id (the reporter prints it; also in .testchimp-batch-invocation-id)")
    .option("--config <path>", "coverage config (default .testchimp/coverage.json)")
    .option("--python <bin>", "python interpreter that has coverage installed (default python3)")
    .action(async (opts) => {
      const lib = await loadScanner();
      const results = await runCollect(
        { batchId: opts.batch, configPath: opts.config, python: opts.python },
        { lib, post: withGrowthPlanMessage(postIngress), log: (l) => console.error(l) },
      );
      for (const r of results) console.log(`${r.component}: ${r.status}${r.functions ? ` (${r.functions} functions)` : ""}`);
      if (results.some((r) => r.status !== "CODE_COLLECTOR_OK")) process.exitCode = 1;
    });

  coverage
    .command("run-batch")
    .description(
      "Open a coverage batch (not an execution / SmartTest batch), run a command, then collect evidence and close. " +
        "Unit and integration read testReports after the suite. E2E finishes deferred collectors; live ones are recorded by " +
        "the Playwright reporter, in a batch for each run, which --release does not label. " +
        "Example: testchimp coverage run-batch --layer unit --release <label> -- ./gradlew test --rerun-tasks",
    )
    .requiredOption("--layer <e2e|unit|integration>", "coverage layer for this batch")
    .option("--release <label>", "optional release label so the batch attributes without a named-test-run mapping")
    .option("--config <path>", "coverage config (default .testchimp/coverage.json)")
    .option("--environment <name>", "environment tag on the coverage batch")
    .option("--shared", "mark the environment shared (do not reset counters)")
    .allowUnknownOption(true)
    .action(async (opts) => {
      const layerRaw = String(opts.layer || "").trim().toLowerCase();
      if (layerRaw !== "e2e" && layerRaw !== "unit" && layerRaw !== "integration") {
        throw new Error("--layer must be e2e, unit or integration");
      }
      const dash = process.argv.indexOf("--");
      const command = dash >= 0 ? process.argv.slice(dash + 1) : [];
      if (!command.length) throw new Error("a command is required after --");
      const lib = await loadScanner();
      const result = await runBatch(
        {
          layer: layerRaw as CoverageLayer,
          release: opts.release ? String(opts.release).trim() : undefined,
          configPath: opts.config,
          command,
          environment: opts.environment,
          shared: Boolean(opts.shared),
        },
        { lib, post: withGrowthPlanMessage(postIngress), log: (l) => console.error(l) },
      );
      console.log(
        JSON.stringify({
          batchId: result.batchId,
          layer: result.layer,
          release: result.release,
          exitCode: result.exitCode,
          deferredCollected: result.deferredCollected,
          components: result.components ?? [],
        }),
      );
      if (result.exitCode !== 0) process.exitCode = result.exitCode;
    });

  coverage
    .command("doctor")
    .description("Check .testchimp/coverage.json against the running servers, build output and testReports (inspector, JaCoCo agent, classes dir, tools)")
    .option("--config <path>", "coverage config (default .testchimp/coverage.json)")
    .option("--json", "print findings as JSON")
    .action(async (opts) => {
      const { root, config } = await loadCoverageConfig(opts.config);
      if (!config) throw new Error("No .testchimp/coverage.json found. Run /testchimp setup code-coverage.");
      const findings = await runDoctor(config.components, root, realProbes(root));
      if (opts.json) console.log(JSON.stringify(findings, null, 2));
      else for (const f of findings) console.log(`${f.severity === "ok" ? "ok   " : f.severity === "warn" ? "warn " : "ERROR"} ${f.component} [${f.collector}] ${f.message}`);
      if (findings.some((f) => f.severity === "error")) process.exitCode = 1;
    });

  addReleaseLabelOption(
    program
      .command("get-pathway-coverage")
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-pathway-coverage")!.description)
      .addOption(jsonInputOption()),
  )
    .option("--story-ordinal-ids <csv>", "comma-separated story ids (12 or US-12)")
    .option("--folder-path <path>", "plans folder scope, slash-separated (e.g. plans/stories/checkout)")
    .option("--artifact-type <type>", "with --folder-path: USER_STORY_ARTIFACT | SCENARIO_ARTIFACT")
    .option("--scopes <json>", "JSON array of FileScope entries ({folderPath?, ids?, artifactType?}); prefer --json-input for nested bodies")
    .option("--operation-keys <csv>", "comma-separated entrypoint operation keys")
    .option("--prod-environment <s>", "production environment (default prod)")
    .option("--test-environments <csv>", "comma-separated test environments (default: all with data)")
    .option("--prod-window-days <n>", "production window in days (default 30, max 90)", wholeNumberFlag)
    .option("--test-window-days <n>", "test window in days (default 30, max 90)", wholeNumberFlag)
    .option(
      "--test-window-start <date>",
      "exact test window start, inclusive: YYYY-MM-DD (UTC midnight), ISO datetime, or epoch millis; needs --test-window-end, overrides --test-window-days",
    )
    .option("--test-window-end <date>", "exact test window end, exclusive: same formats as --test-window-start")
    .option("--max-entrypoints <n>", "entrypoints returned (default 20, max 500)", wholeNumberFlag)
    .option("--max-gaps <n>", "gaps per entrypoint (default 10, max 200)", wholeNumberFlag)
    .option("--include-story-view", "add the per-story view")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      const csv = (value: unknown) =>
        String(value).split(",").map((s) => s.trim()).filter(Boolean);
      if (opts.storyOrdinalIds) {
        const ids = parseStoryOrdinalIdsFlag("--story-ordinal-ids", opts.storyOrdinalIds);
        if (ids.length > 0) body.storyOrdinalIds = ids;
      }
      const scopes: Record<string, unknown>[] = [];
      if (opts.scopes) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(opts.scopes));
        } catch {
          throw new Error("--scopes must be a JSON array");
        }
        if (!Array.isArray(parsed)) throw new Error("--scopes must be a JSON array");
        scopes.push(...(parsed as Record<string, unknown>[]));
      }
      if (opts.folderPath) {
        const scope: Record<string, unknown> = {
          folderPath: String(opts.folderPath).split("/").map((p: string) => p.trim()).filter(Boolean),
        };
        if (opts.artifactType) scope.artifactType = String(opts.artifactType).trim().toUpperCase();
        scopes.push(scope);
      } else if (opts.artifactType) {
        throw new Error("--artifact-type requires --folder-path");
      }
      if (scopes.length > 0) body.scopes = scopes;
      if (opts.operationKeys) body.operationKeys = csv(opts.operationKeys);
      const release = cliReleaseLabel(opts);
      if (release) body.release = release;
      if (opts.prodEnvironment) body.prodEnvironment = String(opts.prodEnvironment).trim();
      if (opts.testEnvironments) body.testEnvironments = csv(opts.testEnvironments);
      for (const [key, value] of [
        ["prodWindowDays", opts.prodWindowDays],
        ["testWindowDays", opts.testWindowDays],
        ["maxEntrypoints", opts.maxEntrypoints],
        ["maxGapsPerEntrypoint", opts.maxGaps],
      ] as const) {
        if (value != null) body[key] = value;
      }
      if ((opts.testWindowStart == null) !== (opts.testWindowEnd == null)) {
        throw new Error("--test-window-start and --test-window-end must be set together");
      }
      if (opts.testWindowStart != null) {
        body.testWindowStartMillis = String(opts.testWindowStart).trim();
        body.testWindowEndMillis = String(opts.testWindowEnd).trim();
      }
      if (opts.includeStoryView) body.includeStoryView = true;
      console.log(await runTool("get-pathway-coverage", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("set-story-feature-flag-relevance")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "set-story-feature-flag-relevance")!.description)
    .addOption(jsonInputOption())
    .option("--story-ordinal-id <n>", "story id (12 or US-12)")
    .option("--story-id <id>", "story id (alternative to --story-ordinal-id)")
    .option("--flag-key <key>", "feature flag key (required)")
    .option("--state <state>", "AUTO | PINNED | EXCLUDED (AUTO removes the override)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.storyOrdinalId != null) {
        const ids = parseStoryOrdinalIdsFlag("--story-ordinal-id", opts.storyOrdinalId);
        if (ids.length !== 1) throw new Error("--story-ordinal-id takes one story id (n or US-n)");
        body.storyOrdinalId = ids[0];
      }
      if (opts.storyId) body.storyId = String(opts.storyId).trim();
      if (opts.flagKey) body.flagKey = String(opts.flagKey).trim();
      if (opts.state) {
        const state = String(opts.state).trim().toUpperCase();
        if (!["AUTO", "PINNED", "EXCLUDED"].includes(state)) {
          throw new Error("--state must be one of AUTO, PINNED, EXCLUDED");
        }
        body.state = state;
      }
      const merged = mergeBodies(body, opts.jsonInput) as Record<string, unknown>;
      if (!merged.flagKey || String(merged.flagKey).trim() === "") {
        throw new Error("flagKey is required (--flag-key or --json-input)");
      }
      if (!merged.state) {
        throw new Error("state is required (--state AUTO|PINNED|EXCLUDED or --json-input)");
      }
      if (merged.storyOrdinalId == null && !merged.storyId) {
        throw new Error("storyOrdinalId or storyId is required (--story-ordinal-id / --story-id)");
      }
      console.log(await runTool("set-story-feature-flag-relevance", merged, { postMcp }));
    });

  program
    .command("list-perf-baselines")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-perf-baselines")!.description)
    .addOption(jsonInputOption())
    .option("--testchimp-id <id>")
    .option("--limit <n>", "Maximum results", (v) => Number(v))
    .option("--offset <n>", "Pagination offset", (v) => Number(v))
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.testchimpId) body.testchimpId = String(opts.testchimpId);
      if (opts.limit != null) body.limit = opts.limit;
      if (opts.offset != null) body.offset = opts.offset;
      console.log(await runTool("list-perf-baselines", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("promote-perf-baseline")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "promote-perf-baseline")!.description)
    .addOption(jsonInputOption())
    .option("--run-id <id>")
    .option("--env-class <name>")
    .action(async (opts) => {
    const body: Record<string, unknown> = {};
    if (opts.runId) body.runId = String(opts.runId);
    if (opts.envClass) body.envClass = String(opts.envClass);
    console.log(await runTool("promote-perf-baseline", mergeBodies(body, opts.jsonInput), { postMcp }));
  });

  program
    .command("compare-perf-to-baseline")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "compare-perf-to-baseline")!.description)
    .addOption(jsonInputOption())
    .option("--run-id <id>")
    .option("--testchimp-id <id>")
    .option("--profile <name>")
    .option("--dataset <name>")
    .option("--llm-mode <mode>")
    .option("--environment <name>")
    .option("--env-class <name>", "Baseline environment class (required)")
    .option("--max-p95-regression-percent <n>", "Allowed p95 regression percent", (v) => Number(v))
    .option("--max-fail-rate-increase <n>", "Allowed fail-rate increase", (v) => Number(v))
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.runId) body.runId = String(opts.runId);
      if (opts.testchimpId) body.testchimpId = String(opts.testchimpId);
      if (opts.profile) body.profile = String(opts.profile);
      if (opts.dataset) body.dataset = String(opts.dataset);
      if (opts.llmMode) body.llmMode = String(opts.llmMode);
      if (opts.environment) body.environment = String(opts.environment);
      if (opts.envClass) body.envClass = String(opts.envClass);
      if (opts.maxP95RegressionPercent != null) {
        body.maxP95RegressionPercent = opts.maxP95RegressionPercent;
      }
      if (opts.maxFailRateIncrease != null) body.maxFailRateIncrease = opts.maxFailRateIncrease;
      const out = await runTool("compare-perf-to-baseline", mergeBodies(body, opts.jsonInput), { postMcp });
      // Always print response JSON; gate CI on regressed after stdout flush.
      console.log(out);
      try {
        if (isPerfComparisonRegressed(JSON.parse(out))) process.exitCode = 1;
      } catch {
        /* non-JSON responses still printed; leave exit 0 unless runTool threw */
      }
    });

  program
    .command("list-related-perf-tests")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-related-perf-tests")!.description)
    .addOption(jsonInputOption())
    .option("--scenario-titles <csv>", "Comma-separated scenario titles")
    .option("--testchimp-ids <csv>", "Comma-separated TestChimp ids")
    .option("--no-include-composites", "Exclude COMPOSITE tests")
    .option("--limit <n>", "Maximum results (max 100)", (v) => Number(v))
    .action(async (opts) => {
      const body: Record<string, unknown> = {
        includeComposites: opts.includeComposites,
      };
      if (opts.scenarioTitles) {
        body.scenarioTitles = String(opts.scenarioTitles).split(",").map((s) => s.trim()).filter(Boolean);
      }
      if (opts.testchimpIds) {
        body.testchimpIds = String(opts.testchimpIds).split(",").map((s) => s.trim()).filter(Boolean);
      }
      if (opts.limit != null) body.limit = opts.limit;
      console.log(await runTool("list-related-perf-tests", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("list-api-operation-interactions")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-api-operation-interactions")!.description)
    .addOption(jsonInputOption())
    .option("--test-id <id>")
    .option("--operation-id <id>")
    .option("--interaction-type <type>", "REAL | MOCKED", "REAL")
    .option("--limit <n>", "Maximum results (max 100)", (v) => Number(v))
    .action(async (opts) => {
      const body: Record<string, unknown> = {
        interactionType: opts.interactionType,
      };
      if (opts.testId) body.testId = String(opts.testId);
      if (opts.operationId) body.operationId = String(opts.operationId);
      if (opts.limit != null) body.limit = opts.limit;
      console.log(
        await runTool("list-api-operation-interactions", mergeBodies(body, opts.jsonInput), { postMcp }),
      );
    });

  program
    .command("send-feedback")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "send-feedback")!.description)
    .addOption(jsonInputOption())
    .option("--category <category>", "BUG | USER_STRUGGLE | FEATURE_REQUEST | DOCS_GAP | OTHER")
    .option("--message <text>", "What happened")
    .option("--context <text>", "What you were doing: workflow, command, error text, versions")
    .option("--agent-name <name>", "Agent / host, e.g. Cursor, Claude Code")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.category) body.category = String(opts.category).toUpperCase();
      if (opts.message) body.message = String(opts.message);
      if (opts.context) body.context = String(opts.context);
      if (opts.agentName) body.agentName = String(opts.agentName);
      console.log(await runTool("send-feedback", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  for (const kebab of ["get-qa-posture", "get-bot-compat"] as const) {
    program
      .command(kebab)
      .description(TOOL_DEFINITIONS.find((t) => t.kebab === kebab)!.description)
      .addOption(jsonInputOption())
      .action(async (opts) => {
        console.log(await runTool(kebab, mergeBodies({}, opts.jsonInput), { postMcp }));
      });
  }

  program
    .command("list-projects")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-projects")!.description)
    .action(async () => {
      console.log(await runTool("list-projects", {}, { postMcp }));
    });

  program
    .command("create-project")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "create-project")!.description)
    .option("--project-name <name>", "name of the new project (confirm it with the user first)")
    .option("--project-type <type>", "web (default), android, ios, mobile or multi_platform")
    .option("--initial-url <url>", "URL of the app under test")
    .addOption(jsonInputOption())
    .action(async (opts) => {
      const flags = {
        ...(opts.projectName ? { projectName: opts.projectName } : {}),
        ...(opts.projectType ? { projectType: opts.projectType } : {}),
        ...(opts.initialUrl ? { initialUrl: opts.initialUrl } : {}),
      };
      console.log(await runTool("create-project", mergeBodies(flags, opts.jsonInput), { postMcp }));
    });

  program
    .command("get-project-credentials")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-project-credentials")!.description)
    .action(async () => {
      console.log(await runTool("get-project-credentials", {}, { postMcp }));
    });

  program
    .command("get-my-tasks")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-my-tasks")!.description)
    .addOption(jsonInputOption())
    .option("--user-id <id>", "Team member user id (required with an API key; OAuth tokens imply the user)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.userId) body.userId = String(opts.userId);
      console.log(await runTool("get-my-tasks", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  program
    .command("list-tests-awaiting-verification")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-tests-awaiting-verification")!.description)
    .addOption(jsonInputOption())
    .option("--user-id <id>", "Team member user id")
    .option("--limit <n>", "Maximum results", (v) => parseInt(v, 10))
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.userId) body.userId = String(opts.userId);
      if (opts.limit != null && !Number.isNaN(opts.limit)) body.limit = opts.limit;
      console.log(
        await runTool("list-tests-awaiting-verification", mergeBodies(body, opts.jsonInput), { postMcp }),
      );
    });

  program
    .command("list-tests-with-verification-issues")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "list-tests-with-verification-issues")!.description)
    .addOption(jsonInputOption())
    .option("--user-id <id>", "Team member user id")
    .option("--limit <n>", "Maximum results", (v) => parseInt(v, 10))
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.userId) body.userId = String(opts.userId);
      if (opts.limit != null && !Number.isNaN(opts.limit)) body.limit = opts.limit;
      console.log(
        await runTool("list-tests-with-verification-issues", mergeBodies(body, opts.jsonInput), { postMcp }),
      );
    });

  program
    .command("get-bot-profile")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-bot-profile")!.description)
    .addOption(jsonInputOption())
    .option("--bot-id <id>", "Bot id (defaults to TESTCHIMP_BOT_ID / OAuth token)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.botId) body.botId = String(opts.botId);
      console.log(await runTool("get-bot-profile", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  const bot = program.command("bot").description("TestChimp QA-bot helpers (profile, event acks, compatibility)");
  bot
    .command("ack")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "ack-bot-events")!.description)
    .argument("<eventIds...>", "Event ids from the webhook delivery (max 100)")
    .option("--ack-url <url>", "Delivery ackUrl (default: TESTCHIMP_INGRESS_URL + /bot/events/ack)")
    .action(async (eventIds: string[], opts) => {
      const body: Record<string, unknown> = { eventIds };
      if (opts.ackUrl) body.ackUrl = String(opts.ackUrl);
      const out = await runTool("ack-bot-events", body, { postMcp, postIngress });
      let results: Array<{ eventId?: string; status?: string }> = [];
      try {
        const parsed = JSON.parse(out) as { results?: Array<{ eventId?: string; status?: string }> };
        results = Array.isArray(parsed.results) ? parsed.results : [];
      } catch {
        console.log(out);
        process.exitCode = 1;
        return;
      }
      let failed = results.length === 0;
      for (const r of results) {
        const status = String(r.status ?? "UNKNOWN");
        console.log(`${r.eventId ?? "?"}\t${status}`);
        if (BOT_ACK_FAILURE_STATUSES.has(status)) failed = true;
      }
      if (failed) process.exitCode = 1;
    });

  bot
    .command("register-profile")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "register-bot-profile")!.description)
    .addOption(jsonInputOption())
    .option("--bot-id <id>", "Bot id (defaults to TESTCHIMP_BOT_ID / OAuth token)")
    .option("--role <role>", "QA_LEAD | PM | QA_ENGINEER | DEVELOPER")
    .option("--responsibilities <text>", "Free-text responsibilities in the user's words")
    .option(
      "--capability <name>",
      "Capability (repeatable): REQUIREMENTS_UPDATE, E2E_AUTHORING, ISSUE_FIX, MANUAL_TEST_COORDINATION, TEST_BATCH_FIX, QA_POSTURE",
      (v: string, prev: string[] = []) => [...prev, ...v.split(",").map((s) => s.trim()).filter(Boolean)],
    )
    .option("--subscriptions-json <json>", "Subscriptions array JSON or @file: [{eventType, filters:[{field, op, value}]}]")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.botId) body.botId = String(opts.botId);
      if (opts.role) body.role = String(opts.role).trim().toUpperCase();
      if (opts.responsibilities != null) body.responsibilities = String(opts.responsibilities);
      if (opts.capability?.length) body.capabilities = (opts.capability as string[]).map((c) => c.toUpperCase());
      if (opts.subscriptionsJson) {
        const raw = String(opts.subscriptionsJson).trim();
        const text = raw.startsWith("@") ? readFileSync(raw.slice(1), "utf8") : raw;
        const parsed = JSON.parse(text) as unknown;
        body.subscriptions = Array.isArray(parsed)
          ? parsed
          : (parsed as { subscriptions?: unknown }).subscriptions ?? parsed;
      }
      console.log(await runTool("register-bot-profile", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  bot
    .command("get-profile")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-bot-profile")!.description)
    .addOption(jsonInputOption())
    .option("--bot-id <id>", "Bot id (defaults to TESTCHIMP_BOT_ID / OAuth token)")
    .action(async (opts) => {
      const body: Record<string, unknown> = {};
      if (opts.botId) body.botId = String(opts.botId);
      console.log(await runTool("get-bot-profile", mergeBodies(body, opts.jsonInput), { postMcp }));
    });

  bot
    .command("compat")
    .description("Check this CLI (and optionally the testchimp skill) against the deployment's minimum bot versions")
    .option("--skill-version <semver>", "Installed testchimp skill version (SKILL.md frontmatter) to check too")
    .action(async (opts) => {
      const out = await runTool("get-bot-compat", {}, { postMcp });
      const compat = JSON.parse(out) as { minSkillVersion?: string; minCliVersion?: string; eventSchemaVersion?: number };
      const cliUpgradeRequired = !!compat.minCliVersion && compareSemver(PACKAGE_VERSION, compat.minCliVersion) < 0;
      const skillVersion = opts.skillVersion ? String(opts.skillVersion).trim() : undefined;
      const skillUpgradeRequired =
        skillVersion != null && !!compat.minSkillVersion && compareSemver(skillVersion, compat.minSkillVersion) < 0;
      console.log(
        JSON.stringify(
          {
            ...compat,
            cliVersion: PACKAGE_VERSION,
            cliUpgradeRequired,
            ...(skillVersion != null ? { skillVersion, skillUpgradeRequired } : {}),
          },
          null,
          2,
        ),
      );
      if (cliUpgradeRequired) {
        console.error(
          `[testchimp] CLI ${PACKAGE_VERSION} is older than required ${compat.minCliVersion}; run: npm i -g @testchimp/cli@latest`,
        );
      } else {
        console.error(`[testchimp] CLI ${PACKAGE_VERSION} meets minimum ${compat.minCliVersion ?? "(none)"}; no upgrade required.`);
      }
      if (skillUpgradeRequired) {
        console.error(
          `[testchimp] testchimp skill ${skillVersion} is older than required ${compat.minSkillVersion}; reinstall the skill.`,
        );
      }
    });

  bot
    .command("connect")
    .description(
      "Store this user's id, PAT and the project API key for headless AgentWatch (no TestChimp Studio needed): browser sign-in (OAuth), or --pair / --finish-pair approved by your QA bot",
    )
    .option("--project-id <id>", "Fail unless the project approved on the consent page is this one")
    .option("--port <n>", "Loopback port for the OAuth redirect (default: a free port)")
    .option("--no-browser", "Only print the approval URL")
    .option("--timeout-ms <n>", "How long to wait for approval (default 300000; 60000 with --finish-pair)")
    .option(
      "--pair",
      "No browser: print a pairing code for your QA bot to approve (approve-agentwatch-pairing), then run --finish-pair",
    )
    .option("--finish-pair", "Store the credentials once the QA bot has approved the pairing code from --pair")
    .action(async (opts) => {
      const { connectAgentWatch, ingressUrlForBackend } = await import("../agentwatch/connect.js");
      const { getBackendUrl, getIngressUrl } = await import("../core/client.js");
      try {
        const backendUrl = getBackendUrl();
        const ingressUrl = process.env.TESTCHIMP_INGRESS_URL?.trim() ? getIngressUrl() : ingressUrlForBackend(backendUrl);
        const expectedProjectId = opts.projectId ? String(opts.projectId).trim() : undefined;
        if (opts.pair && opts.finishPair) throw new Error("Use either --pair or --finish-pair, not both");
        if (opts.pair) {
          const { startAgentWatchPairing } = await import("../agentwatch/pairing.js");
          const started = startAgentWatchPairing({ backendUrl, ingressUrl, expectedProjectId });
          stderrProgress(
            "Ask your QA bot to approve this pairing code (approve-agentwatch-pairing), then run: testchimp bot connect --finish-pair",
          );
          console.log(JSON.stringify(started, null, 2));
          return;
        }
        let result;
        if (opts.finishPair) {
          const { finishAgentWatchPairing } = await import("../agentwatch/pairing.js");
          result = await finishAgentWatchPairing({
            backendUrl,
            timeoutMs: opts.timeoutMs != null ? Number(opts.timeoutMs) : undefined,
          });
        } else {
          result = await connectAgentWatch({
            backendUrl,
            ingressUrl,
            expectedProjectId,
            port: opts.port != null ? Number(opts.port) : undefined,
            timeoutMs: opts.timeoutMs != null ? Number(opts.timeoutMs) : undefined,
            openUrl: opts.browser === false ? () => undefined : undefined,
            log: stderrProgress,
          });
        }
        stderrProgress(
          `Saved AgentWatch credentials for project ${result.projectId} in ${result.credentialsPath}` +
            (result.botId ? `; set TESTCHIMP_BOT_ID=${result.botId} for this bot` : ""),
        );
        console.log(JSON.stringify(result, null, 2));
      } catch (e: unknown) {
        console.error(`[testchimp bot connect] ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 1;
      }
    });

  bot
    .command("get-credentials")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "get-bot-credentials")!.description)
    .action(async () => {
      console.log(await runTool("get-bot-credentials", {}, { postMcp }));
    });

  bot
    .command("save-binding")
    .description(
      "Store this QA bot's project binding on this computer (~/.testchimp/bots/<botId>.json, readable only by you). " +
        "The project API key is read from stdin, or from TESTCHIMP_API_KEY set on this one command; it is never " +
        "taken as an argument. Then add --bot <botId> to every testchimp command.",
    )
    .requiredOption("--bot-id <id>", "botId from get-bot-credentials")
    .requiredOption("--project-id <id>", "projectId from get-bot-credentials")
    .option("--project-name <name>", "projectName from get-bot-credentials")
    .action(async (opts) => {
      const { saveBotBinding } = await import("../bots/bindingFile.js");
      const { getBackendUrl, getIngressUrl } = await import("../core/client.js");
      try {
        const envKey = process.env.TESTCHIMP_API_KEY?.trim();
        let key: string | undefined;
        if (!process.stdin.isTTY) {
          key = await readStdinText(envKey ? 1500 : undefined);
        }
        key = key || envKey;
        if (!key) {
          throw new Error("Pipe the project API key on stdin, or set TESTCHIMP_API_KEY on this command only");
        }
        const path = saveBotBinding({
          botId: String(opts.botId).trim(),
          projectId: String(opts.projectId).trim(),
          ...(opts.projectName ? { projectName: String(opts.projectName).trim() } : {}),
          projectApiKey: key,
          ...(process.env.TESTCHIMP_BACKEND_URL?.trim() ? { backendUrl: getBackendUrl() } : {}),
          ...(process.env.TESTCHIMP_INGRESS_URL?.trim() ? { ingressUrl: getIngressUrl() } : {}),
          savedAtMillis: Date.now(),
        });
        console.log(JSON.stringify({ botId: String(opts.botId).trim(), projectId: String(opts.projectId).trim(), bindingPath: path }));
      } catch (e: unknown) {
        console.error(`[testchimp bot save-binding] ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 1;
      }
    });

  bot
    .command("exec")
    .description(
      "Run a command (e.g. a Playwright run) with this QA bot's binding in its env (TESTCHIMP_API_KEY, " +
        "TESTCHIMP_BOT_ID, backend/ingress URLs) without printing the key: testchimp --bot <botId> bot exec -- <command>",
    )
    .argument("<command...>", "Command and arguments, after --")
    .action(async (command: string[]) => {
      if (!program.opts().bot) {
        console.error("[testchimp bot exec] --bot <botId> is required");
        process.exitCode = 1;
        return;
      }
      const { spawn } = await import("node:child_process");
      const child = spawn(command[0], command.slice(1), { stdio: "inherit", env: process.env });
      process.exitCode = await new Promise<number>((resolve) => {
        child.on("error", (e) => {
          console.error(`[testchimp bot exec] ${e.message}`);
          resolve(127);
        });
        child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
      });
    });

  bot
    .command("remove-binding")
    .description("Delete this QA bot's stored project binding from this computer")
    .requiredOption("--bot-id <id>", "botId")
    .action(async (opts) => {
      const { removeBotBinding, botBindingPath } = await import("../bots/bindingFile.js");
      const botId = String(opts.botId).trim();
      const removed = removeBotBinding(botId);
      console.log(JSON.stringify({ botId, removed, bindingPath: botBindingPath(botId) }));
    });

  bot
    .command("approve-pairing")
    .description(TOOL_DEFINITIONS.find((t) => t.kebab === "approve-agentwatch-pairing")!.description)
    .argument("<pairingCode>", "Code printed by testchimp bot connect --pair on the user's computer")
    .action(async (pairingCode: string) => {
      console.log(await runTool("approve-agentwatch-pairing", { pairingCode }, { postMcp }));
    });

  bot
    .command("disconnect")
    .description("Remove the stored AgentWatch credentials for a project")
    .requiredOption("--project-id <id>", "TestChimp project id")
    .action(async (opts) => {
      const { removeProjectCredentials, agentwatchCredentialsPath } = await import("../agentwatch/credentialsFile.js");
      const projectId = String(opts.projectId).trim();
      const removed = removeProjectCredentials(projectId);
      console.log(JSON.stringify({ projectId, removed, credentialsPath: agentwatchCredentialsPath() }));
    });

  program
    .command("git-history")
    .description(
      "CI: send commit metadata (sha, parents, first line of the message, time; no file content) so TestChimp can list branches " +
        "and commits and compute release ranges without a provider API. Run it on every push, as its own job. " +
        "Reads TESTCHIMP_API_KEY (a CI integration key). Exits 0 when the key is missing or a full git connection is active.",
    )
    .option("--provider <github|gitlab|bitbucket>", "Override the detected CI provider")
    .option("--repository <owner/name>", "Override the detected repository path")
    .option("--branch <name>", "Override the detected branch")
    .option("--default-branch <name>", "Override the default branch")
    .option("--before-sha <sha>", "Override the previous commit of the push")
    .option("--after-sha <sha>", "Override the commit being reported")
    .option("--host-url <url>", "Self-hosted GitLab / Bitbucket base URL")
    .option("--seed", "Send the seed history again even when TestChimp already has it")
    .option("--no-fetch", "Do not run git fetch (the checkout already has full commit history)")
    .action(async (opts) => {
      const { runGitHistory } = await import("../gitSync/history.js");
      const result = await runGitHistory({
        apiKey: process.env.TESTCHIMP_API_KEY ?? "",
        ingressUrl: process.env.TESTCHIMP_INGRESS_URL?.trim(),
        backendUrl: process.env.TESTCHIMP_BACKEND_URL?.trim(),
        forceSeed: Boolean(opts.seed),
        skipFetch: opts.fetch === false,
        overrides: {
          provider: opts.provider,
          repository: opts.repository,
          branch: opts.branch,
          defaultBranch: opts.defaultBranch,
          beforeSha: opts.beforeSha,
          afterSha: opts.afterSha,
          hostUrl: opts.hostUrl,
        },
      });
      console.log(JSON.stringify(result));
    });

  program
    .command("git-sync")
    .description(
      "CI: sync the mapped folders in .testchimp/git-sync.yml to TestChimp (GitLab, Bitbucket, other CI; GitHub has an Action). " +
        "Reads TESTCHIMP_API_KEY (a CI integration key); needs no project id. Exits 0 when the key is missing or a full git connection is active.",
    )
    .option("--config <path>", "Path to git-sync.yml", ".testchimp/git-sync.yml")
    .option("--force-baseline", "Upload the full mapped folders instead of a diff")
    .option("--provider <github|gitlab|bitbucket>", "Override the detected CI provider")
    .option("--repository <owner/name>", "Override the detected repository path")
    .option("--branch <name>", "Override the detected branch")
    .option("--default-branch <name>", "Override the default branch")
    .option("--before-sha <sha>", "Override the previous commit of the push")
    .option("--after-sha <sha>", "Override the commit being synced")
    .option("--host-url <url>", "Self-hosted GitLab / Bitbucket base URL")
    .option(
      "--print-trigger-paths",
      "Print the path filters a CI trigger needs (one per line) and exit; local only, needs no key",
    )
    .action(async (opts) => {
      if (opts.printTriggerPaths) {
        const { listTriggerPaths } = await import("../gitSync/core.js");
        const { execFileSync } = await import("node:child_process");
        const cwd = process.cwd();
        const git = (args: string[]) =>
          execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
        const log = { info() {}, warning: (m: string) => void console.error(`warning: ${m}`) };
        console.log(listTriggerPaths(String(opts.config), cwd, git, log).join("\n"));
        return;
      }
      const { runGitSync } = await import("../gitSync/core.js");
      const ingress = process.env.TESTCHIMP_INGRESS_URL?.trim();
      const backend = process.env.TESTCHIMP_BACKEND_URL?.trim();
      const result = await runGitSync({
        apiKey: process.env.TESTCHIMP_API_KEY ?? "",
        ingressUrl: ingress,
        backendUrl: backend,
        configPath: String(opts.config),
        forceBaseline: Boolean(opts.forceBaseline),
        overrides: {
          provider: opts.provider,
          repository: opts.repository,
          branch: opts.branch,
          defaultBranch: opts.defaultBranch,
          beforeSha: opts.beforeSha,
          afterSha: opts.afterSha,
          hostUrl: opts.hostUrl,
        },
      });
      console.log(JSON.stringify(result));
    });

  const workspace = program
    .command("workspace")
    .description("Per-user local folder ↔ TestChimp project mapping (~/.testchimp/projects.json, shared with TestChimp Studio)");
  workspace
    .command("map")
    .description("Map a local git repo folder to a TestChimp project (same rules as Studio folder mapping)")
    .requiredOption("--project-id <id>", "TestChimp project id")
    .requiredOption("--folder <path>", "Local repository folder (must be a git repo)")
    .option("--project-name <name>", "Project display name stored with the mapping")
    .option("--reassign", "Move the folder from another project's mapping to this project")
    .option("--skip-repo-check", "Do not compare the git remote with the project's connected repository")
    .action(async (opts) => {
      const { upsertWorkspaceFolder, projectsRegistryPath } = await import("../workspace/projectsRegistry.js");
      const { assertFolderMatchesRepo, inspectLocalGitRepo } = await import("../workspace/gitRepo.js");
      const projectId = String(opts.projectId).trim();
      try {
        if (!projectId) throw new Error("INVALID_PAYLOAD: --project-id");
        const inspection = inspectLocalGitRepo(String(opts.folder));
        let expectedRepo: string | null = null;
        if (opts.skipRepoCheck) {
          stderrProgress("Skipping connected-repository check (--skip-repo-check).");
        } else if (!process.env.TESTCHIMP_API_KEY?.trim() && !process.env.TESTCHIMP_OAUTH_TOKEN?.trim()) {
          stderrProgress("No TESTCHIMP_API_KEY / TESTCHIMP_OAUTH_TOKEN set; skipping connected-repository check.");
        } else {
          try {
            const out = await runTool("get-git-folder-mapping", {}, { postMcp });
            const parsed = JSON.parse(out) as { repositoryFullName?: string };
            expectedRepo = parsed.repositoryFullName?.trim() || null;
            if (!expectedRepo) stderrProgress("Project has no connected repository; skipping remote check.");
          } catch (e: unknown) {
            stderrProgress(`Could not load the project's connected repository (${e instanceof Error ? e.message : String(e)}); skipping remote check.`);
          }
        }
        assertFolderMatchesRepo(inspection, expectedRepo);
        const mapping = upsertWorkspaceFolder({
          projectId,
          projectName: opts.projectName != null ? String(opts.projectName).trim() || undefined : undefined,
          rootPath: inspection.selectedPath,
          reassign: opts.reassign === true,
        });
        stderrProgress(`Mapped ${inspection.selectedPath} → project ${projectId} in ${projectsRegistryPath()}`);
        console.log(JSON.stringify(mapping, null, 2));
      } catch (e: unknown) {
        console.error(`[testchimp workspace map] ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 1;
      }
    });
  workspace
    .command("get")
    .description("Print the folder mapping JSON for a project (exit 1 when unmapped)")
    .requiredOption("--project-id <id>", "TestChimp project id")
    .action(async (opts) => {
      const { findWorkspaceMapping } = await import("../workspace/projectsRegistry.js");
      try {
        const mapping = findWorkspaceMapping(String(opts.projectId).trim());
        if (!mapping) {
          console.error(`[testchimp workspace get] project ${opts.projectId} is not mapped to a local folder; run: testchimp workspace map --project-id ${opts.projectId} --folder <path>`);
          process.exitCode = 1;
          return;
        }
        console.log(JSON.stringify(mapping, null, 2));
      } catch (e: unknown) {
        console.error(`[testchimp workspace get] ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 1;
      }
    });
  workspace
    .command("save-creds")
    .description(
      "Save the project API key for local runners (Playwright reporter, CLI, k6) in <folder>/.testchimp/mcp.json " +
        "(Studio format: mode 0600; gitignore secrets/caches only under .testchimp/, other servers kept) and map the folder in ~/.testchimp/projects.json. " +
        "Accepts the key on stdin or copies TESTCHIMP_API_KEY already in the environment " +
        "(`testchimp workspace save-creds --folder <repo> --project-id <id>`). Also fetches via get-project-credentials " +
        "when TESTCHIMP_OAUTH_TOKEN is set. Local stdio MCP: save-workspace-creds (never prints the key). " +
        "Hosted / plugin agents: call get-project-credentials and write `.testchimp/creds.json` with a file-write tool. " +
        "Never pass the key as a command-line argument.",
    )
    .requiredOption("--folder <path>", "Repository root folder")
    .requiredOption("--project-id <id>", "TestChimp project id")
    .option("--project-name <name>", "Project display name stored with the folder mapping")
    .option("--backend-url <url>", "Featureservice URL for runners (default: TESTCHIMP_BACKEND_URL, else production)")
    .option(
      "--ingress-url <url>",
      "Ingress URL for runners (default: derived from --backend-url; without it TESTCHIMP_INGRESS_URL, else derived from the backend)",
    )
    .option("--reassign", "Replace another project's key in this folder and move the folder mapping to this project")
    .addHelpText(
      "after",
      "\nKey source (never pass the key as a command-line argument):\n" +
        "  CLI            TESTCHIMP_API_KEY in the environment, or pipe the key on stdin\n" +
        "                 (optional: TESTCHIMP_OAUTH_TOKEN fetches via get-project-credentials)\n" +
        "  Local stdio    MCP tool save-workspace-creds --folder <repo> (optional projectId)\n" +
        "  Hosted/plugin  get-project-credentials, then write <repo>/.testchimp/creds.json (0600) yourself\n" +
        "  Legacy         printf '%s' \"$KEY\" | testchimp workspace save-creds --folder <repo> --project-id <id>\n",
    )
    .action(async (opts) => {
      const { persistWorkspaceCreds } = await import("../workspace/workspaceCredsFile.js");
      const { getBackendUrl, getIngressUrl } = await import("../core/client.js");
      const { ingressUrlForBackend } = await import("../agentwatch/connect.js");
      const { parseProjectCredentialsJson } = await import("../core/tools.js");
      const httpUrl = (flag: string, value: unknown): string => {
        const raw = String(value).trim();
        let parsed: URL;
        try {
          parsed = new URL(raw);
        } catch {
          throw new Error(`${flag} must be an absolute http(s) URL`);
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error(`${flag} must use http or https`);
        return raw.replace(/\/+$/, "");
      };
      try {
        const stdinKey = process.stdin.isTTY ? "" : (await readStdinText()).trim();
        const envKey = process.env.TESTCHIMP_API_KEY?.trim() ?? "";
        const projectId = String(opts.projectId).trim();
        let key = stdinKey;
        let fetched:
          | { projectId: string; projectName?: string; backendUrl?: string; ingressUrl?: string }
          | undefined;
        if (!key && envKey) {
          key = envKey;
        }
        if (!key) {
          if (!process.env.TESTCHIMP_OAUTH_TOKEN?.trim()) {
            throw new Error(
              "No project API key on stdin or TESTCHIMP_API_KEY. Set TESTCHIMP_API_KEY, pipe the key on stdin, " +
                "or set TESTCHIMP_OAUTH_TOKEN so this command can fetch it. Local stdio MCP: save-workspace-creds. " +
                "Hosted / plugin agents: call get-project-credentials and write <repo>/.testchimp/creds.json " +
                "with a file-write tool (never put the key in a command).",
            );
          }
          try {
            const raw = await runTool("get-project-credentials", {}, { postMcp });
            const creds = parseProjectCredentialsJson(raw);
            if (creds.projectId !== projectId) {
              throw new Error(
                `get-project-credentials returned project ${creds.projectId} but --project-id is ${projectId}`,
              );
            }
            key = creds.projectApiKey;
            fetched = creds;
          } catch (e: unknown) {
            if (e instanceof Error && e.message.startsWith("get-project-credentials returned project")) throw e;
            const detail = e instanceof Error ? e.message : String(e);
            throw new Error(
              `Fetching the project API key failed (${detail}). ` +
                "Set TESTCHIMP_API_KEY or pipe the key on stdin. Hosted / plugin agents: call " +
                "get-project-credentials and write <repo>/.testchimp/creds.json with a file-write tool.",
            );
          }
        }
        const backendUrl = opts.backendUrl
          ? httpUrl("--backend-url", opts.backendUrl)
          : fetched?.backendUrl || getBackendUrl();
        const ingressUrl = opts.ingressUrl
          ? httpUrl("--ingress-url", opts.ingressUrl)
          : opts.backendUrl
            ? ingressUrlForBackend(backendUrl)
            : fetched?.ingressUrl ||
              (process.env.TESTCHIMP_INGRESS_URL?.trim() ? getIngressUrl() : ingressUrlForBackend(backendUrl));
        const result = persistWorkspaceCreds(
          String(opts.folder),
          { apiKey: key, projectId, backendUrl, ingressUrl },
          {
            reassign: opts.reassign === true,
            projectName:
              opts.projectName != null ? String(opts.projectName).trim() || undefined : fetched?.projectName,
          },
        );
        console.log(JSON.stringify(result, null, 2));
      } catch (e: unknown) {
        console.error(`[testchimp workspace save-creds] ${e instanceof Error ? e.message : String(e)}`);
        process.exitCode = 1;
      }
    });

  const chimphands = program.command("chimphands").description("ChimpHands GitHub Actions agent bridge");
  chimphands
    .command("report-branch")
    .description("Report the conversation working branch (and optional PR URL) to TestChimp")
    .requiredOption("--branch <name>", "Agent feature branch name (testchimp-* only)")
    .option("--pr-url <url>", "Open pull request URL")
    .option("--session-id <id>", "ChimpHands session id (or SESSION_ID env)")
    .action(async (opts) => {
      const { reportWorkingBranch } = await import("../chimphands/run.js");
      try {
        await reportWorkingBranch({
          sessionId: String(opts.sessionId || process.env.SESSION_ID || "").trim(),
          branch: String(opts.branch || "").trim(),
          pullRequestUrl: opts.prUrl != null ? String(opts.prUrl).trim() : undefined,
        });
        console.log(JSON.stringify({ ok: true }));
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[testchimp chimphands report-branch] ${msg}`);
        process.exit(1);
      }
    });

  chimphands
    .command("refresh-git-auth")
    .description(
      "Remint a short-lived GitHub App installation token and apply it for git/gh (never prints the token)",
    )
    .action(async () => {
      const { refreshGitAuth } = await import("../chimphands/refreshGitAuth.js");
      try {
        const result = await refreshGitAuth();
        console.log(JSON.stringify(result));
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[testchimp chimphands refresh-git-auth] ${msg}`);
        process.exit(1);
      }
    });

  chimphands
    .command("run")
    .description("Bootstrap session, configure OpenCode, and run the interactive bridge")
    .option("--session-id <id>", "ChimpHands session id (or SESSION_ID env)")
    .option("--prompt <text>", "Initial prompt (or PROMPT env)")
    .option("--attach <url>", "Attach to OpenCode server (e.g. http://127.0.0.1:4096)")
    .action(async (opts) => {
      const { runChimphands } = await import("../chimphands/run.js");
      try {
        await runChimphands({
          sessionId: String(opts.sessionId || process.env.SESSION_ID || "").trim(),
          prompt: opts.prompt != null ? String(opts.prompt) : undefined,
          attachUrl: opts.attach != null ? String(opts.attach).trim() : undefined,
        });
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[testchimp chimphands] ${msg}`);
        process.exit(1);
      }
    });

  chimphands
    .command("serve")
    .description("Register ChimpHands Runtime, attach to OpenCode server, run session bridge + UI tunnel")
    .option("--session-id <id>", "ChimpHands session id (or SESSION_ID env)")
    .option("--prompt <text>", "Initial prompt (or PROMPT env)")
    .requiredOption("--attach <url>", "OpenCode server URL (e.g. http://127.0.0.1:4096)")
    .action(async (opts) => {
      const { serveChimphands } = await import("../chimphands/run.js");
      try {
        await serveChimphands({
          sessionId: String(opts.sessionId || process.env.SESSION_ID || "").trim(),
          prompt: opts.prompt != null ? String(opts.prompt) : undefined,
          attachUrl: String(opts.attach || "").trim(),
        });
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[testchimp chimphands serve] ${msg}`);
        process.exit(1);
      }
    });

  program.on("--help", () => {
    /* default */
  });

  program.addHelpText(
    "after",
    `\nEnvironment:\n  TESTCHIMP_API_KEY          required unless TESTCHIMP_OAUTH_TOKEN is set (else read from the nearest .testchimp/creds.json or .testchimp/mcp.json)\n  TESTCHIMP_OAUTH_TOKEN      optional OAuth access token (sent as Authorization: Bearer)\n  TESTCHIMP_BOT_ID           optional QA bot id (sent as bot-id header)\n  TESTCHIMP_BACKEND_URL      optional (default ${DEFAULT_BACKEND})\n  TESTCHIMP_INGRESS_URL      optional (default ${DEFAULT_INGRESS})\n  TESTCHIMP_HOME             optional Studio/CLI home for workspace mappings (default ~/.testchimp)\n\nOutput:\n  Response JSON on stdout.\n  ephemeral-environment --action PROVISION progress on stderr.\n\nRelease labels:\n  Use --release <label> (alias --release-version). --version / -V prints the CLI version only.\n\nAdvanced:\n  --json-input merges a JSON object over flags (JSON wins on key conflicts). Use @file.json to read from disk.\n`
  );

  return program;
}
