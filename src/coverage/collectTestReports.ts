/**
 * Collects unit and integration test reports after the suite exits.
 * E2E deferred collectors are not read here.
 */
import { BATCH_CLOSE_PATH, FUNCTION_EVIDENCE_PATH, chunkRows, type CollectDeps } from "./collect.js";

export interface TestReportCollectResult {
  component: string;
  status: "CODE_COLLECTOR_OK" | "CODE_COLLECTOR_NOT_COLLECTED" | "CODE_COLLECTOR_UNRESOLVED" | "CODE_COLLECTOR_DIRTY";
  functions: number;
  reason?: string;
}

const SERVER_LANGUAGES = new Set(["java", "kotlin", "python", "csharp", "go", "rust"]);
const SERVER_FRAMEWORKS = new Set(["node", "express", "nest", "spring", "django", "fastapi", "flask", "aspnet", "gin", "chi", "echo", "fiber", "axum", "actix", "ktor"]);
const CLIENT_FRAMEWORKS = new Set(["next", "react", "angular"]);

function layerReports(comp: any, layer: "unit" | "integration"): any[] {
  return (comp.testReports ?? []).filter((r: any) => (r.layers ?? []).includes(layer));
}

/**
 * Prefer a fresh Istanbul report when the component also lists lcov. A stale Istanbul file must not
 * hide a fresh lcov file. Other formats stay in the set.
 */
export function reportsForLayer(
  comp: any,
  layer: "unit" | "integration",
  fresh: (entry: any) => boolean,
): any[] {
  const reports = layerReports(comp, layer);
  const istanbul = reports.filter((r: any) => r.format === "istanbul");
  const lcov = reports.filter((r: any) => r.format === "lcov");
  const rest = reports.filter((r: any) => r.format !== "istanbul" && r.format !== "lcov");
  if (istanbul.some(fresh)) return [...rest, ...istanbul];
  if (lcov.some(fresh)) return [...rest, ...lcov];
  if (istanbul.length) return [...rest, ...istanbul];
  return reports;
}

export function sideOf(comp: any): "CLIENT" | "SERVER" {
  const lang = String(comp.language || "");
  const framework = String(comp.framework || "");
  if (SERVER_LANGUAGES.has(lang) || SERVER_FRAMEWORKS.has(framework)) return "SERVER";
  if (CLIENT_FRAMEWORKS.has(framework)) return "CLIENT";
  const types = (comp.collectors ?? []).map((k: any) => String(k?.type || ""));
  const browser = types.includes("browser");
  const server = types.some((t: string) => t && t !== "browser");
  if (browser && !server) return "CLIENT";
  if (server && !browser) return "SERVER";
  return lang === "typescript" || lang === "javascript" ? "CLIENT" : "SERVER";
}

function staleReason(entries: any[], missing: string[]): string {
  const paths = missing.join(", ");
  const formats = new Set(entries.map((e) => e.format));
  if (formats.has("jacoco-exec")) {
    return `no fresh report at ${paths}. Rerun the tests so the report is rewritten (Gradle: --rerun-tasks or cleanTest test; Maven: mvn clean test). A stale file is ignored.`;
  }
  if (formats.has("go-coverprofile")) {
    return `no fresh report at ${paths}. Rerun with go test -coverprofile and -coverpkg when packages outside the package under test must count. A stale file is ignored.`;
  }
  if (formats.has("coverage-py-json")) {
    return `no fresh report at ${paths}. Write coverage json into a directory separate from the E2E coverage-py dir. A stale file is ignored.`;
  }
  if (formats.has("cobertura")) {
    return `no fresh report at ${paths}. Collect Cobertura into a fresh results directory. A stale file is ignored.`;
  }
  if (formats.has("lcov") && !formats.has("istanbul")) {
    return `no fresh report at ${paths}. Write an lcov report for this run (Rust: cargo llvm-cov --lcov). A stale file is ignored.`;
  }
  return `no fresh report at ${paths}. Enable coverage for this run. A stale file is ignored.`;
}

/** Some reports were rewritten and some were not: often the stale one belongs to another layer's command. */
function partialHint(layer: "unit" | "integration", freshCount: number, missing: string[]): string {
  if (!freshCount) return "";
  const total = freshCount + missing.length;
  return ` ${freshCount} of ${total} reports ${freshCount === 1 ? "was" : "were"} fresh, and the component needs all of them. ` +
    `If the ${layer} command does not write the stale one, remove "${layer}" from the layers of ${missing.join(", ")} in .testchimp/coverage.json.`;
}

/** Unique suffix match. An ambiguous suffix is unresolved, as the plan requires. */
export function makeUniquePathResolver(
  lib: any,
  repoRoot: string,
  roots: string[],
  files: Set<string>,
  pathMap?: Record<string, string>,
  packageIndex?: { lookup(reportPath: string): string | null; decision?(reportPath: string): { file: string | null } | undefined },
  goResolve?: (importPathFile: string) => string | null,
): (raw: string, sources?: string[]) => string | null {
  const rootPrefix = (r: string) => {
    const t = r.replace(/\/+$/, "");
    return !t || t === "." ? "" : t;
  };
  return (raw, sources) => {
    if (goResolve) {
      const hit = goResolve(raw.replace(/\\/g, "/"));
      if (hit) return hit;
    }
    // Coverlet writes `<source>/</source>` and a filename with the leading slash removed.
    const coverletAbs = raw.startsWith("/") || /^[A-Za-z]:[\\/]/.test(raw) ? raw : `/${raw.replace(/\\/g, "/")}`;
    const candidates = [raw, coverletAbs, ...(sources ?? []).map((s) => `${s.replace(/\/+$/, "")}/${raw.replace(/^\/+/, "")}`)];
    for (const c of candidates) {
      const abs = lib.normalizeSourcePath(c, { repoRoot, pathMap });
      if (abs && files.has(abs)) return abs;
    }
    const rel = raw.replace(/\\/g, "/").replace(/^\/+/, "");
    const jvm = !!packageIndex && /\.(kt|java)$/.test(rel);
    if (jvm) {
      const decided = packageIndex!.decision?.(rel);
      if (decided) return decided.file;
      const byPackage = packageIndex!.lookup(rel);
      if (byPackage) return byPackage;
    }
    const rooted = new Set<string>();
    for (const r of roots) {
      const cand = [rootPrefix(r), rel].filter(Boolean).join("/");
      if (files.has(cand)) rooted.add(cand);
    }
    if (rooted.size === 1) return [...rooted][0];
    if (rooted.size > 1) return null;
    if (files.has(rel)) return rel;
    const hits = new Set<string>();
    const parts = rel.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      const suffix = parts.slice(i).join("/");
      for (const r of roots) {
        const cand = [rootPrefix(r), suffix].filter(Boolean).join("/");
        if (files.has(cand)) hits.add(cand);
        const trimmed = rootPrefix(r);
        const last = trimmed.slice(trimmed.lastIndexOf("/") + 1);
        if (last && parts[i] === last && i < parts.length - 1) {
          const beside = [trimmed.slice(0, Math.max(0, trimmed.length - last.length)).replace(/\/+$/, ""), suffix].filter(Boolean).join("/");
          if (files.has(beside)) hits.add(beside);
        }
      }
    }
    if (hits.size === 1) return [...hits][0];
    if (jvm) return packageIndex!.lookup(rel);
    return null;
  };
}

/** Text of every go.mod in the tree at the build commit; falls back to the working tree when blobs cannot be read. */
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
  const fs = await import("node:fs");
  const path = await import("node:path");
  for (const [p] of wanted) {
    try {
      out.set(p, fs.readFileSync(path.resolve(repo.root, p), "utf8"));
    } catch {
      /* unreadable go.mod: skipped */
    }
  }
  return out;
}

async function readAtCommit(repo: any, sha: string, tree: Map<string, string>, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (typeof repo.readBlobs !== "function") return out;
  const wanted = paths.filter((p) => tree.has(p));
  const blobs: Map<string, string> = await repo.readBlobs(wanted.map((p) => tree.get(p)!));
  for (const p of wanted) {
    const text = blobs.get(tree.get(p)!);
    if (typeof text === "string") out.set(p, text);
  }
  return out;
}

/** Paths touched between two commits under `roots` (both sides of a rename), or null when the diff cannot be read. */
async function changedBetween(repo: any, fromSha: string, toSha: string, roots: string[]): Promise<Set<string> | null> {
  if (typeof repo.diff !== "function") return null;
  try {
    const entries: { oldPath: string | null; newPath: string | null }[] = await repo.diff(fromSha, toSha, roots);
    const out = new Set<string>();
    for (const e of entries) {
      if (e.oldPath) out.add(e.oldPath);
      if (e.newPath) out.add(e.newPath);
    }
    return out;
  } catch {
    return null;
  }
}

export async function collectTestReports(
  opts: { batchId: string; layer: "unit" | "integration"; configPath?: string; startedAt: number; headSha: string },
  deps: CollectDeps,
): Promise<TestReportCollectResult[]> {
  const { lib, log } = deps;
  if (typeof lib.readTestReport !== "function" || typeof lib.freshReportFiles !== "function") {
    throw new Error("@testchimp/code-coverage is too old for unit test reports; upgrade to >= 0.4.1");
  }
  const repo = await lib.GitRepo.open(deps.cwd ?? process.cwd());
  const config = lib.loadCodeCoverageConfig(repo.root, opts.configPath);
  if (!config) throw new Error("No .testchimp/coverage.json found.");
  const results: TestReportCollectResult[] = [];
  const scope = lib.makeScope(
    config.components.map((c: any) => ({ name: c.name, sourceRoots: c.sourceRoots, exclude: c.exclude ?? [] })),
    { useDefaultExcludes: config.useDefaultExcludes },
  );
  const shaHead: string | null = await repo.resolveCommit("HEAD");
  const tree: Map<string, string> = shaHead ? await repo.lsTree(shaHead) : new Map();
  const files = new Set(tree.keys());
  const inventoryCache = new lib.FileInventoryCache();

  for (const comp of config.components as any[]) {
    if (!layerReports(comp, opts.layer).length) continue;
    const close = async (status: TestReportCollectResult["status"], functions: number, reason: string, sha = "") => {
      results.push({ component: comp.name, status, functions, reason });
      log(`${comp.name}: ${status}${reason ? ` (${reason})` : ""}`);
      await deps.post(BATCH_CLOSE_PATH, {
        batchInvocationId: opts.batchId,
        collectors: [{ componentName: comp.name, collectorType: "test-report", status, buildSha: sha }],
        closedAtMillis: (deps.now ?? Date.now)(),
      });
    };
    try {
      const sha: string | null = await repo.resolveCommit("HEAD");
      if (!sha || !opts.headSha) {
        await close("CODE_COLLECTOR_UNRESOLVED", 0, "HEAD did not resolve to a commit");
        continue;
      }
      // Files changed while HEAD moved may have been compiled at either commit, so their lines cannot be trusted.
      let moved: Set<string> | null = null;
      if (sha !== opts.headSha) {
        moved = await changedBetween(repo, opts.headSha, sha, comp.sourceRoots as string[]);
        if (!moved) {
          await close("CODE_COLLECTOR_UNRESOLVED", 0, `HEAD changed during the test run and ${opts.headSha.slice(0, 8)} is no longer readable`);
          continue;
        }
      }
      if (await repo.isDirty(comp.sourceRoots.map((r: string) => r || ".").concat([":(exclude).testchimp"]))) {
        await close("CODE_COLLECTOR_DIRTY", 0, "uncommitted changes under its source roots", sha);
        continue;
      }
      const freshOf = (entry: any) => lib.freshReportFiles(repo.root, entry.path, opts.startedAt, entry.format).length > 0;
      const reports = reportsForLayer(comp, opts.layer, freshOf);
      const fresh: { entry: any; files: string[] }[] = [];
      const missing: string[] = [];
      for (const entry of reports) {
        const matched: string[] = lib.freshReportFiles(repo.root, entry.path, opts.startedAt, entry.format);
        if (!matched.length) missing.push(entry.path);
        else fresh.push({ entry, files: matched });
      }
      // A component uploads only when every configured report for this layer is fresh.
      // A glob ignores stale matches and needs at least one fresh match, which freshReportFiles already does.
      if (missing.length) {
        await close("CODE_COLLECTOR_NOT_COLLECTED", 0, staleReason(reports, missing) + partialHint(opts.layer, fresh.length, missing), sha);
        continue;
      }
      const jvm = (comp.language === "java" || comp.language === "kotlin" || reports.some((r: any) => r.format === "jacoco-exec"))
        && typeof lib.createJvmPackageIndex === "function";
      const index = jvm
        ? lib.createJvmPackageIndex(comp.sourceRoots as string[], files, (paths: string[]) => readAtCommit(repo, sha, tree, paths))
        : undefined;
      let goResolve: ((p: string) => string | null) | undefined;
      if (reports.some((r: any) => r.format === "go-coverprofile")) {
        if (typeof lib.readGoModules !== "function" || typeof lib.makeGoImportPathResolver !== "function") {
          throw new Error("@testchimp/code-coverage is too old for Go cover profiles; upgrade to >= 0.2.0");
        }
        const goMods = await readGoModTexts(repo, tree);
        const mods = lib.readGoModules(files, (p: string) => goMods.get(p) ?? null);
        if (!mods.length) {
          await close("CODE_COLLECTOR_NOT_COLLECTED", 0, "no go.mod at the build commit", sha);
          continue;
        }
        goResolve = lib.makeGoImportPathResolver(mods, files);
      }
      const resolve = makeUniquePathResolver(lib, repo.root, comp.sourceRoots as string[], files, comp.pathMap, index, goResolve);
      let coverage = new Map();
      const functionHits = new Map();
      for (const item of fresh) {
        const parsed = await lib.readTestReport(
          repo.root,
          item.entry,
          item.files,
          resolve,
          comp.sourceRoots,
          index ? { prepareResolve: (paths: string[]) => index.prepare(paths) } : undefined,
        );
        coverage = lib.mergeCoverage(coverage, parsed.coverage);
        if (typeof lib.mergeFunctionHits === "function") lib.mergeFunctionHits(functionHits, parsed.functionHits ?? new Map());
        else for (const [p, hits] of parsed.functionHits ?? []) functionHits.set(p, [...(functionHits.get(p) ?? []), ...hits]);
      }
      const inComponent = [...coverage.keys()].filter((p: string) => scope(p)?.component.name === comp.name);
      const paths = moved ? inComponent.filter((p: string) => !moved!.has(p)) : inComponent;
      const skipped = inComponent.length - paths.length;
      const movedNote = moved
        ? `HEAD moved ${opts.headSha.slice(0, 8)}..${sha.slice(0, 8)} during the run; ${skipped} changed file${skipped === 1 ? "" : "s"} skipped`
        : "";
      const inventory = await lib.inventoryAtCommit(repo, sha, { paths, scope, cache: inventoryCache });
      if (functionHits.size && typeof lib.applyFunctionHits === "function") {
        const units = new Map<string, { startLine: number; endLine: number }[]>();
        for (const file of inventory.values()) {
          units.set(file.path, (file.units ?? []).map((u: any) => ({ startLine: u.startLine, endLine: u.endLine })));
        }
        lib.applyFunctionHits(coverage, functionHits, units);
      }
      const side = sideOf(comp);
      const { units } = lib.buildEvidence(inventory.values(), coverage, side);
      const rows = lib.mergeEvidence(units.filter((u: any) => u.componentName === comp.name));
      if (!rows.length) {
        await close("CODE_COLLECTOR_NOT_COLLECTED", 0, movedNote || "report mapped no repo functions", sha);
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
            side: side === "CLIENT" ? "CODE_SIDE_CLIENT" : "CODE_SIDE_SERVER",
            componentName: u.componentName,
            buildSha: sha,
            executableRelLines: u.executableRelLines,
            coveredRelLines: u.coveredRelLines,
          })),
        });
      }
      await close("CODE_COLLECTOR_OK", rows.length, movedNote, sha);
    } catch (e) {
      await close("CODE_COLLECTOR_NOT_COLLECTED", 0, (e as Error).message);
    }
  }
  return results;
}

export function testReportCollectorSpecs(config: any, layer: "unit" | "integration") {
  const out: { componentName: string; collectorType: string; endpoint: string; resetCapable: boolean }[] = [];
  for (const comp of config.components ?? []) {
    if (layerReports(comp, layer).length) {
      out.push({ componentName: String(comp.name), collectorType: "test-report", endpoint: "", resetCapable: false });
    }
  }
  return out;
}
