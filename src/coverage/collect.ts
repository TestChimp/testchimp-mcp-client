/**
 * `testchimp coverage collect --batch <id>`: finishes the deferred collectors (`coverage.py` and deferred
 * `dotnet-coverage`). Those servers write their coverage data on clean exit (for example `docker compose stop` /
 * SIGTERM), so the reporter leaves them PENDING; this reads the data, remaps container paths via `pathMap`, builds
 * function evidence at the build commit, uploads it and closes the collectors for the batch.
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

function mergeMaps(lib: any, compMap?: Record<string, string>, collMap?: Record<string, string>): Record<string, string> | undefined {
  if (typeof lib.mergePathMaps === "function") return lib.mergePathMaps(compMap, collMap);
  if (!compMap && !collMap) return undefined;
  return { ...(compMap ?? {}), ...(collMap ?? {}) };
}

function makePathResolver(
  lib: any,
  repoRoot: string,
  roots: string[],
  files: Set<string>,
  pathMap?: Record<string, string>,
): (raw: string, sources?: string[]) => string | null {
  return (raw, sources) => {
    const candidates = [raw, ...(sources ?? []).map((s) => `${s.replace(/\/+$/, "")}/${raw.replace(/^\/+/, "")}`)];
    for (const c of candidates) {
      const abs = lib.normalizeSourcePath(c, { repoRoot, pathMap });
      if (abs && files.has(abs)) return abs;
    }
    const rel = raw.replace(/\\/g, "/").replace(/^\/+/, "");
    for (const r of roots) {
      const cand = [r.replace(/\/+$/, ""), rel].filter(Boolean).join("/");
      if (files.has(cand)) return cand;
    }
    if (files.has(rel)) return rel;
    const parts = rel.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      const suffix = parts.slice(i).join("/");
      for (const r of roots) {
        const cand = [r.replace(/\/+$/, ""), suffix].filter(Boolean).join("/");
        if (files.has(cand)) return cand;
      }
    }
    return null;
  };
}

function isDeferredCollector(k: any): boolean {
  if (k?.type === "coverage-py") return true;
  if (k?.type === "dotnet-coverage" && k?.mode === "deferred") return true;
  return false;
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
    for (const k of (comp.collectors ?? []).filter(isDeferredCollector)) {
      const collectorType: string = k.type;
      const done = (status: CollectResult["status"], functions = 0, buildSha = "") => {
        results.push({ component: comp.name, status, functions });
        return deps.post(BATCH_CLOSE_PATH, {
          batchInvocationId: opts.batchId,
          collectors: [{ componentName: comp.name, collectorType, status, buildSha }],
          closedAtMillis: (deps.now ?? Date.now)(),
        });
      };
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-deferred-"));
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
        if (
          spec.from === "head" &&
          (await repo.isDirty(
            comp.sourceRoots.map((r: string) => r || ".").concat([":(exclude).testchimp", ":(exclude).testchimp-batch-invocation-id"]),
          ))
        ) {
          log(`${comp.name}: uncommitted changes under its source roots; not counted.`);
          await done("CODE_COLLECTOR_DIRTY", 0, sha);
          continue;
        }
        const tree: Map<string, string> = await repo.lsTree(sha);
        const files = new Set(tree.keys());
        const pathMap = mergeMaps(lib, comp.pathMap, k.pathMap);
        const resolve = makePathResolver(lib, repo.root, comp.sourceRoots as string[], files, pathMap);

        let cov: Map<string, any>;
        if (collectorType === "coverage-py") {
          const fmt: "json" | "xml" = k.reportFormat === "xml" ? "xml" : "json";
          const reportText = await lib.coveragePyReport(
            path.resolve(repo.root, k.dataDir),
            path.join(tmp, `coverage.${fmt}`),
            {
              python: opts.python,
              cwd: repo.root,
              repoRoot: repo.root,
              pathMap,
              container: k.container,
              containerDataDir: k.containerDataDir,
              format: fmt,
            },
          );
          cov = fmt === "xml" ? lib.parseCoberturaXml(reportText, resolve) : lib.parseCoveragePyJson(reportText, resolve);
        } else {
          if (!k.reportPath) {
            throw new Error('dotnet-coverage mode "deferred" needs "reportPath"');
          }
          const xmlText = lib.readCobertura(path.resolve(repo.root, k.reportPath));
          cov = lib.parseCoberturaXml(xmlText, resolve);
        }

        const paths = [...cov.keys()].filter((p: string) => scope(p)?.component.name === comp.name);
        const inventory = await lib.inventoryAtCommit(repo, sha, { paths, scope, cache: new lib.FileInventoryCache() });
        const { units } = lib.buildEvidence(inventory.values(), cov, "SERVER");
        const rows = lib.mergeEvidence(units.filter((u: any) => u.componentName === comp.name));
        if (!rows.length) {
          log(
            `${comp.name}: ${collectorType} data mapped no repo functions (check sourceRoots${pathMap ? " and pathMap" : " — if running in Docker, add pathMap"}).`,
          );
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
      } finally {
        try {
          fs.rmSync(tmp, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }
  if (!results.length) log("No deferred collectors (coverage-py or deferred dotnet-coverage) in .testchimp/coverage.json; nothing to collect.");
  return results;
}
