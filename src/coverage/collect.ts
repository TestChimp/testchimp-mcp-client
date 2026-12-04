/**
 * `testchimp coverage collect --batch <id>`: finishes the deferred collectors (coverage.py). The Python server has
 * to exit before its data can be read, so the reporter leaves those collectors PENDING; this reads the data,
 * builds function evidence at the build commit, uploads it and closes the collectors for the batch.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const FUNCTION_EVIDENCE_PATH = "/api/ingest_code_function_evidence";
export const BATCH_CLOSE_PATH = "/api/coverage/batch_close";
const MAX_ROWS = 2000;
const MAX_LINES = 100_000;

export interface CollectDeps {
  lib: any;
  post(path: string, body: unknown): Promise<unknown>;
  log(line: string): void;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface CollectResult {
  component: string;
  status: "CODE_COLLECTOR_OK" | "CODE_COLLECTOR_NOT_COLLECTED" | "CODE_COLLECTOR_UNRESOLVED" | "CODE_COLLECTOR_DIRTY";
  functions: number;
}

export function chunkRows<T extends { executableRelLines: number[]; coveredRelLines: number[] }>(rows: T[]): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let lines = 0;
  for (const r of rows) {
    const n = r.executableRelLines.length + r.coveredRelLines.length;
    if (cur.length && (cur.length >= MAX_ROWS || lines + n > MAX_LINES)) {
      out.push(cur);
      cur = [];
      lines = 0;
    }
    cur.push(r);
    lines += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

export async function runCollect(
  opts: { batchId: string; configPath?: string; python?: string },
  deps: CollectDeps,
): Promise<CollectResult[]> {
  const { lib, log } = deps;
  const env = deps.env ?? process.env;
  const repo = await lib.GitRepo.open();
  const config = lib.loadCodeCoverageConfig(repo.root, opts.configPath);
  if (!config) throw new Error("No .testchimp/coverage.json found.");
  const results: CollectResult[] = [];
  const scope = lib.makeScope(
    config.components.map((c: any) => ({ name: c.name, sourceRoots: c.sourceRoots, exclude: c.exclude ?? [] })),
    { useDefaultExcludes: config.useDefaultExcludes },
  );
  for (const comp of config.components as any[]) {
    for (const k of (comp.collectors ?? []).filter((x: any) => x.type === "coverage-py")) {
      const done = (status: CollectResult["status"], functions = 0, buildSha = "") => {
        results.push({ component: comp.name, status, functions });
        return deps.post(BATCH_CLOSE_PATH, {
          batchInvocationId: opts.batchId,
          collectors: [{ componentName: comp.name, collectorType: "coverage-py", status, buildSha }],
          closedAtMillis: (deps.now ?? Date.now)(),
        });
      };
      try {
        const spec = k.buildSha ?? { from: "head" };
        const wanted: string | null =
          spec.from === "env" ? (env[spec.var ?? ""] || "").trim() || null : spec.from === "head" ? await repo.resolveCommit("HEAD") : null;
        const sha: string | null = wanted ? await repo.resolveCommit(wanted) : null;
        if (!sha) {
          log(`${comp.name}: cannot resolve the build commit (${spec.from}); nothing uploaded.`);
          await done("CODE_COLLECTOR_UNRESOLVED");
          continue;
        }
        if (spec.from === "head" && (await repo.isDirty(comp.sourceRoots.map((r: string) => r || ".").concat([":(exclude).testchimp", ":(exclude).testchimp-batch-invocation-id"])))) {
          log(`${comp.name}: uncommitted changes under its source roots; not counted.`);
          await done("CODE_COLLECTOR_DIRTY", 0, sha);
          continue;
        }
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-covpy-"));
        const json = await lib.coveragePyReport(path.resolve(repo.root, k.dataDir), path.join(tmp, "coverage.json"), { python: opts.python });
        const tree: Map<string, string> = await repo.lsTree(sha);
        const files = new Set(tree.keys());
        const resolve = (raw: string): string | null => {
          const abs = lib.normalizeSourcePath(raw, { repoRoot: repo.root });
          if (abs && files.has(abs)) return abs;
          const rel = raw.replace(/\\/g, "/").replace(/^\/+/, "");
          for (const r of comp.sourceRoots as string[]) {
            const c = [r.replace(/\/+$/, ""), rel].filter(Boolean).join("/");
            if (files.has(c)) return c;
          }
          return files.has(rel) ? rel : null;
        };
        const cov = lib.parseCoveragePyJson(json, resolve);
        const paths = [...cov.keys()].filter((p: string) => scope(p)?.component.name === comp.name);
        const inventory = await lib.inventoryAtCommit(repo, sha, { paths, scope, cache: new lib.FileInventoryCache() });
        const { units } = lib.buildEvidence(inventory.values(), cov, "SERVER");
        const rows = lib.mergeEvidence(units.filter((u: any) => u.componentName === comp.name));
        if (!rows.length) {
          log(`${comp.name}: coverage.py data mapped no repo functions (check sourceRoots and --source).`);
          await done("CODE_COLLECTOR_NOT_COLLECTED", 0, sha);
          continue;
        }
        const chunks = chunkRows(rows as any[]);
        for (const [i, chunk] of chunks.entries()) {
          await deps.post(FUNCTION_EVIDENCE_PATH, {
            batchInvocationId: opts.batchId,
            chunkIndex: i,
            chunkCount: chunks.length,
            scannerVersion: lib.SCANNER_VERSION,
            evidence: chunk.map((u: any) => ({
              functionId: u.functionId,
              bodyHash: u.bodyHash,
              side: "CODE_SIDE_SERVER",
              componentName: u.componentName,
              buildSha: sha,
              executableRelLines: u.executableRelLines,
              coveredRelLines: u.coveredRelLines,
            })),
          });
        }
        await done("CODE_COLLECTOR_OK", rows.length, sha);
        log(`${comp.name}: uploaded ${rows.length} function(s).`);
      } catch (e) {
        log(`${comp.name}: could not collect (${(e as Error).message}).`);
        await done("CODE_COLLECTOR_NOT_COLLECTED");
      }
    }
  }
  if (!results.length) log("No coverage-py collectors in .testchimp/coverage.json; nothing to collect.");
  return results;
}
