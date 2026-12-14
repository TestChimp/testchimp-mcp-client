/**
 * `testchimp coverage collect --batch <id>`: finishes the deferred collectors (`coverage.py`, deferred
 * `dotnet-coverage`, deferred `go-cover` and deferred `rust-llvm-cov`). Those servers write their coverage data on clean exit (for example `docker compose stop` /
 * SIGTERM), so the reporter leaves them PENDING; this reads the data, remaps container paths via `pathMap`, builds
 * function evidence at the build commit, uploads it and closes the collectors for the batch.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { llvmEnvPairError, requireRustLib, stageRustBinary, stageRustProfiles, rustProfilesToLcov } from "./rust.js";

export const FUNCTION_EVIDENCE_PATH = "/api/ingest_code_function_evidence";
export const BATCH_CLOSE_PATH = "/api/coverage/batch_close";
const MAX_ROWS = 2000;
const MAX_LINES = 100_000;

export interface CollectDeps {
  lib: any;
  post(path: string, body: unknown): Promise<unknown>;
  log(line: string): void;
  env?: NodeJS.ProcessEnv;
  /** The project directory (default: the process cwd). The Rust llvm tools are looked up from here so a rust-toolchain.toml is honoured. */
  cwd?: string;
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

export function makePathResolver(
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
        // A root that is itself the `src` directory (sourceRoots: ["api/src"]) while the report path is `/app/src/main.rs`:
        // the suffix starts with the root's own last segment, so look beside it, not under it.
        const trimmed = r.replace(/\/+$/, "");
        const last = trimmed.slice(trimmed.lastIndexOf("/") + 1);
        if (last && parts[i] === last && i < parts.length - 1) {
          const beside = [trimmed.slice(0, Math.max(0, trimmed.length - last.length)).replace(/\/+$/, ""), suffix].filter(Boolean).join("/");
          if (files.has(beside)) return beside;
        }
      }
    }
    return null;
  };
}

function isDeferredCollector(k: any): boolean {
  if (k?.type === "coverage-py") return true;
  if (k?.type === "dotnet-coverage" && k?.mode === "deferred") return true;
  // Live go-cover is read by the Playwright reporter through the helper; only deferred needs this command.
  if (k?.type === "go-cover" && k?.mode === "deferred") return true;
  // Live rust-llvm-cov is read by the Playwright reporter through the helper; only deferred needs this command.
  if (k?.type === "rust-llvm-cov" && k?.mode === "deferred") return true;
  return false;
}

const GO_NAMES_FALLBACK = /^cov(meta|counters)\.[A-Za-z0-9._-]+$/;

/**
 * Copies the Go coverage data files (covmeta.* and covcounters.*) of a deferred go-cover collector into `dest`,
 * from the container when one is configured and from `coverDir` otherwise. Returns how many covcounters files were copied (covmeta alone is not data)
 * and where they were looked for (for the log line); a directory that is missing or unreadable counts as empty.
 */
async function stageGoCoverData(lib: any, repoRoot: string, k: any, dest: string, log: (l: string) => void): Promise<{ count: number; where: string }> {
  const names: RegExp = lib.GO_SNAPSHOT_NAMES ?? GO_NAMES_FALLBACK;
  let source: string;
  let where: string;
  if (k.container && k.containerCoverDir) {
    if (typeof lib.dockerCopyOut !== "function") {
      throw new Error("@testchimp/code-coverage is too old for go-cover; upgrade to >= 0.2.0");
    }
    source = path.join(dest, "..", "container");
    fs.mkdirSync(source, { recursive: true });
    where = `${k.containerCoverDir} (container ${k.container})`;
    try {
      // "<dir>/." copies the directory's contents into `source` whether or not `source` exists.
      await lib.dockerCopyOut(k.container, `${String(k.containerCoverDir).replace(/\/+$/, "")}/.`, source, { cwd: repoRoot });
    } catch (e) {
      log(`could not copy ${k.containerCoverDir} out of container ${k.container} (${(e as Error).message}).`);
    }
  } else {
    source = path.resolve(repoRoot, k.coverDir);
    where = k.coverDir;
  }
  let count = 0;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(source);
  } catch {
    /* missing directory */
  }
  fs.mkdirSync(dest, { recursive: true });
  for (const f of entries) {
    const from = path.join(source, f);
    if (!names.test(f) || !fs.statSync(from).isFile()) continue;
    fs.copyFileSync(from, path.join(dest, f));
    // Only counters count as data: covmeta alone (a server killed before a clean exit) converts to every block at 0.
    if (f.startsWith("covcounters.")) count++;
  }
  return { count, where };
}

/** Text of every go.mod in the tree at the build commit; falls back to the working tree when the repo cannot read blobs. */
async function readGoModTexts(repo: any, tree: Map<string, string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const wanted = [...tree].filter(([p]) => p === "go.mod" || p.endsWith("/go.mod"));
  if (!wanted.length) return out;
  if (typeof repo.readBlobs === "function") {
    const blobs: Map<string, string> = await repo.readBlobs(wanted.map(([, sha]) => sha));
    for (const [p, sha] of wanted) {
      const text = blobs.get(sha);
      if (text != null) out.set(p, text);
    }
    return out;
  }
  for (const [p] of wanted) {
    try {
      out.set(p, fs.readFileSync(path.resolve(repo.root, p), "utf8"));
    } catch {
      /* unreadable go.mod: skipped */
    }
  }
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
        if (collectorType === "go-cover") {
          for (const fn of ["goCovdataTextfmt", "readGoModules", "makeGoImportPathResolver", "parseGoCoverProfile"]) {
            if (typeof lib[fn] !== "function") throw new Error("@testchimp/code-coverage is too old for go-cover; upgrade to >= 0.2.0");
          }
          const staged = await stageGoCoverData(lib, repo.root, k, path.join(tmp, "go-in"), (l) => log(`${comp.name}: ${l}`));
          if (staged.count === 0) {
            // A Go server killed without a clean exit writes no counters: that is "not collected", never "nothing ran".
            log(`${comp.name}: no Go coverage data in ${staged.where}. The server must exit cleanly (handle SIGTERM and return from main) before collecting.`);
            await done("CODE_COLLECTOR_NOT_COLLECTED", 0, sha);
            continue;
          }
          // go.mod as of the build commit, so module paths match the tree the evidence is attributed to.
          const goMods = await readGoModTexts(repo, tree);
          const mods = lib.readGoModules(files, (p: string) => goMods.get(p) ?? null);
          const text: string = await lib.goCovdataTextfmt(path.join(tmp, "go-in"), path.join(tmp, "profile.txt"));
          cov = lib.parseGoCoverProfile(text, lib.makeGoImportPathResolver(mods, files));
        } else if (collectorType === "rust-llvm-cov") {
          const hasContainer = !!(k.container && k.containerBinaryPath);
          requireRustLib(lib, hasContainer || !!(k.container && k.containerProfileDir));
          const staged = await stageRustProfiles(lib, repo.root, k, tmp, (l) => log(`${comp.name}: ${l}`));
          if (staged.profraws.length === 0) {
            // Rust writes nothing at startup, so an empty directory is an unclean exit, a server that never ran or an
            // uninstrumented build: "not collected", never "nothing ran".
            log(`${comp.name}: no .profraw files in ${staged.where}. The server must exit cleanly (graceful shutdown, not SIGKILL) and LLVM_PROFILE_FILE must point into that folder.`);
            await done("CODE_COLLECTOR_NOT_COLLECTED", 0, sha);
            continue;
          }
          const pairError = llvmEnvPairError(env);
          if (pairError) throw new Error(pairError);
          // The llvm tools must come from the toolchain that built the binary: look them up from the project directory.
          const tools = await lib.findLlvmTools({ env, cwd: deps.cwd ?? process.cwd() });
          const binary = await stageRustBinary(lib, repo.root, k, tmp);
          const lcov = await rustProfilesToLcov(lib, staged.profraws, binary, tools, tmp);
          cov = lib.parseLcov(lcov, resolve);
        } else if (collectorType === "coverage-py") {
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
  if (!results.length) log("No deferred collectors (coverage-py, deferred dotnet-coverage, deferred go-cover or deferred rust-llvm-cov) in .testchimp/coverage.json; nothing to collect.");
  return results;
}
