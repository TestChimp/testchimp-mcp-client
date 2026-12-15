/**
 * `testchimp coverage run-batch --layer unit|integration|e2e [--release <label>] -- <cmd...>`
 *
 * Opens a **coverage** batch only (never a test_invocation_batches / execution job), runs the command,
 * then finishes deferred collectors via `coverage collect` and closes the batch.
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { BATCH_CLOSE_PATH, runCollect, type CollectDeps } from "./collect.js";

export const BATCH_OPEN_PATH = "/api/coverage/batch_open";

export type CoverageLayer = "e2e" | "unit" | "integration";

const LAYER_PROTO: Record<CoverageLayer, string> = {
  e2e: "CODE_COVERAGE_LAYER_E2E",
  unit: "CODE_COVERAGE_LAYER_UNIT",
  integration: "CODE_COVERAGE_LAYER_INTEGRATION",
};

export interface RunBatchOpts {
  layer: CoverageLayer;
  release?: string;
  configPath?: string;
  command: string[];
  /** Override batch id (tests). */
  batchId?: string;
  environment?: string;
  branch?: string;
  shared?: boolean;
}

export interface RunBatchDeps {
  lib: any;
  post(path: string, body: unknown): Promise<unknown>;
  log(line: string): void;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  now?: () => number;
  /** Injected for tests; default spawns the command with inherit stdio. */
  runCommand?(cmd: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<number>;
}

export interface RunBatchResult {
  batchId: string;
  layer: CoverageLayer;
  release?: string;
  exitCode: number;
  deferredCollected: number;
}

function isServerCollector(type: string): boolean {
  return type !== "browser";
}

function resetCapable(type: string, k: any): boolean {
  if (typeof k.resetCapable === "boolean") return k.resetCapable;
  return type === "jacoco-tcp" || type === "node-inspector" || (type === "go-cover" && k.mode !== "deferred")
    || (type === "rust-llvm-cov" && k.mode !== "deferred") || (type === "dotnet-coverage" && k.mode !== "deferred");
}

function endpointOf(k: any): string {
  if (typeof k.endpoint === "string") return k.endpoint;
  if (Array.isArray(k.endpoints) && k.endpoints[0]) return String(k.endpoints[0]);
  return "";
}

/** Matches collect.ts deferred set so we do not overwrite statuses those collectors already closed with. */
function isDeferredCollectorSpec(componentName: string, collectorType: string, config: any): boolean {
  for (const comp of config.components ?? []) {
    if (String(comp.name) !== componentName) continue;
    for (const k of comp.collectors ?? []) {
      if (String(k.type || "") !== collectorType) continue;
      if (collectorType === "coverage-py") return true;
      if (collectorType === "dotnet-coverage" && k.mode === "deferred") return true;
      if (collectorType === "go-cover" && k.mode === "deferred") return true;
      if (collectorType === "rust-llvm-cov" && k.mode === "deferred") return true;
    }
  }
  return false;
}

/** Collectors declared in coverage.json, shaped for batch_open. */
export function collectorSpecs(config: any): { componentName: string; collectorType: string; endpoint: string; resetCapable: boolean }[] {
  const out: { componentName: string; collectorType: string; endpoint: string; resetCapable: boolean }[] = [];
  for (const comp of config.components ?? []) {
    for (const k of comp.collectors ?? []) {
      const type = String(k.type || "");
      if (!type) continue;
      out.push({
        componentName: String(comp.name),
        collectorType: type,
        endpoint: endpointOf(k),
        resetCapable: isServerCollector(type) && resetCapable(type, k),
      });
    }
  }
  return out;
}

async function defaultRunCommand(cmd: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd[0], cmd.slice(1), { cwd, env, stdio: "inherit", shell: false });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) resolve(1);
      else resolve(code ?? 1);
    });
  });
}

export async function runBatch(opts: RunBatchOpts, deps: RunBatchDeps): Promise<RunBatchResult> {
  if (!opts.command.length) throw new Error("a command is required after --");
  const { lib, log } = deps;
  const env = { ...(deps.env ?? process.env) };
  const cwd = deps.cwd ?? process.cwd();
  const now = deps.now ?? Date.now;
  const repo = await lib.GitRepo.open(cwd);
  const config = lib.loadCodeCoverageConfig(repo.root, opts.configPath);
  if (!config) throw new Error("No .testchimp/coverage.json found. Run /testchimp setup code coverage.");

  const collectors = collectorSpecs(config);
  if (!collectors.length) {
    throw new Error("No collectors in .testchimp/coverage.json; add collectors before run-batch.");
  }

  const batchId = opts.batchId || `cov-${opts.layer}-${randomUUID()}`;
  const shared = opts.shared ?? /^(1|true)$/i.test((env.TESTCHIMP_COVERAGE_SHARED || "").trim());
  const openBody: Record<string, unknown> = {
    batchInvocationId: batchId,
    environment: opts.environment || env.TESTCHIMP_ENVIRONMENT || "",
    branch: opts.branch || "",
    collectors,
    shared,
    dirtySource: false,
    pluginVersion: "",
    scannerVersion: lib.SCANNER_VERSION || "",
    openedAtMillis: now(),
    layer: LAYER_PROTO[opts.layer],
  };
  if (opts.release) openBody.release = opts.release;

  log(`Opening coverage batch ${batchId} (layer=${opts.layer}${opts.release ? ` release=${opts.release}` : ""})…`);
  await deps.post(BATCH_OPEN_PATH, openBody);

  const marker = path.join(repo.root, ".testchimp-batch-invocation-id");
  try {
    fs.writeFileSync(marker, batchId, "utf8");
  } catch {
    /* best effort */
  }

  const childEnv = {
    ...env,
    TESTCHIMP_CODE_COVERAGE: "1",
    TESTCHIMP_COVERAGE_BATCH_ID: batchId,
  };
  log(`Running: ${opts.command.join(" ")}`);
  const run = deps.runCommand ?? defaultRunCommand;
  const exitCode = await run(opts.command, childEnv, cwd);

  const collectDeps: CollectDeps = {
    lib,
    post: deps.post,
    log,
    env: childEnv,
    cwd,
    now,
  };
  let deferredCollected = 0;
  try {
    const results = await runCollect({ batchId, configPath: opts.configPath }, collectDeps);
    deferredCollected = results.filter((r) => r.status === "CODE_COLLECTOR_OK").length;
  } catch (e) {
    log(`Deferred collect failed (${(e as Error).message}); closing batch anyway.`);
  }

  // Close only non-deferred collectors. runCollect already closed deferred ones — re-closing them
  // as NOT_COLLECTED would overwrite OK and make their evidence untrusted on refresh.
  const remaining = collectors
    .filter((c) => !isDeferredCollectorSpec(c.componentName, c.collectorType, config))
    .map((c) => ({
      componentName: c.componentName,
      collectorType: c.collectorType,
      status: "CODE_COLLECTOR_NOT_COLLECTED",
      buildSha: "",
    }));
  if (remaining.length || deferredCollected === 0) {
    try {
      await deps.post(BATCH_CLOSE_PATH, {
        batchInvocationId: batchId,
        collectors: remaining,
        closedAtMillis: now(),
      });
    } catch (e) {
      log(`Could not close coverage batch (${(e as Error).message}).`);
    }
  }

  log(
    `Coverage batch ${batchId} finished (exit=${exitCode}, deferred ok=${deferredCollected}).` +
      (deferredCollected === 0
        ? " If collectors are live-only (jacoco-tcp / node-inspector), prefer an instrumented long-lived SUT or deferred report modes."
        : ""),
  );
  return { batchId, layer: opts.layer, release: opts.release, exitCode, deferredCollected };
}
