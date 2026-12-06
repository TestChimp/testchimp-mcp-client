import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chunkRows, runCollect, FUNCTION_EVIDENCE_PATH, BATCH_CLOSE_PATH } from "./collect.js";

const row = (n: number) => ({ executableRelLines: Array(n).fill(1), coveredRelLines: [] as number[] });

function fakeLib(over: any = {}) {
  const repo = {
    root: "/repo",
    resolveCommit: async (r: string) => (r === "HEAD" ? "a".repeat(40) : /^[0-9a-f]{40}$/.test(r) ? r : null),
    isDirty: async () => false,
    lsTree: async () => new Map([["svc/app.py", "b1"]]),
  };
  return {
    GitRepo: { open: async () => repo },
    loadCodeCoverageConfig: () => ({ components: [{ name: "py", sourceRoots: ["svc"], collectors: [{ type: "coverage-py", dataDir: ".testchimp/py" }] }] }),
    makeScope: () => () => ({ component: { name: "py" } }),
    coveragePyReport: async () => "{}",
    normalizeSourcePath: () => null,
    parseCoveragePyJson: () => new Map([["svc/app.py", {}]]),
    inventoryAtCommit: async () => new Map(),
    FileInventoryCache: class {},
    buildEvidence: () => ({ units: [{ componentName: "py", functionId: "f", bodyHash: "h", executableRelLines: [1], coveredRelLines: [1] }] }),
    mergeEvidence: (u: any[]) => u,
    SCANNER_VERSION: "1",
    ...over,
  };
}

describe("coverage collect", () => {
  it("chunks by row count and line count", () => {
    assert.equal(chunkRows(Array.from({ length: 4001 }, () => row(1))).length, 3);
    assert.equal(chunkRows([row(60000), row(60000)]).length, 2);
  });
  it("uploads SERVER evidence then closes the collector OK", async () => {
    const posts: [string, any][] = [];
    const r = await runCollect({ batchId: "b" }, { lib: fakeLib(), post: async (p, b) => void posts.push([p, b]), log: () => {}, now: () => 5 });
    assert.deepEqual(r, [{ component: "py", status: "CODE_COLLECTOR_OK", functions: 1 }]);
    assert.equal(posts[0][0], FUNCTION_EVIDENCE_PATH);
    assert.equal(posts[0][1].evidence[0].side, "CODE_SIDE_SERVER");
    assert.equal(posts[1][0], BATCH_CLOSE_PATH);
    assert.equal(posts[1][1].collectors[0].status, "CODE_COLLECTOR_OK");
  });
  it("reports NOT_COLLECTED when coverage.py has no data, UNRESOLVED when the commit is unknown, DIRTY on a dirty tree", async () => {
    const run = async (lib: any) => {
      const posts: any[] = [];
      const r = await runCollect({ batchId: "b" }, { lib, post: async (p, b) => void posts.push(b), log: () => {} });
      return r[0].status;
    };
    assert.equal(await run(fakeLib({ coveragePyReport: async () => { throw new Error("no coverage data"); } })), "CODE_COLLECTOR_NOT_COLLECTED");
    const lib = fakeLib();
    lib.GitRepo.open = async () => ({ root: "/repo", resolveCommit: async () => null, isDirty: async () => false, lsTree: async () => new Map() });
    assert.equal(await run(lib), "CODE_COLLECTOR_UNRESOLVED");
    const dirty = fakeLib();
    dirty.GitRepo.open = async () => ({ root: "/repo", resolveCommit: async (r: string) => r, isDirty: async () => true, lsTree: async () => new Map() });
    assert.equal(await run(dirty), "CODE_COLLECTOR_DIRTY");
  });

  it("collects containerized coverage-py with pathMap and deferred dotnet-coverage Cobertura", async () => {
    let pyOptsReceived: any;
    const lib = fakeLib({
      GitRepo: {
        open: async () => ({
          root: "/repo",
          resolveCommit: async () => "b".repeat(40),
          isDirty: async () => false,
          lsTree: async () => new Map([["services/ml/views.py", "b1"], ["services/billing/Billing.cs", "b2"]]),
        }),
      },
      loadCodeCoverageConfig: () => ({
        components: [
          {
            name: "ml",
            sourceRoots: ["services/ml"],
            pathMap: { "/app": "services/ml" },
            collectors: [{ type: "coverage-py", dataDir: ".testchimp/py", container: "compose:ml", containerDataDir: "/cov" }],
          },
          {
            name: "billing",
            sourceRoots: ["services/billing"],
            collectors: [
              {
                type: "dotnet-coverage",
                mode: "deferred",
                reportPath: ".testchimp/dotnet/cobertura.xml",
                pathMap: { "/src": "services/billing" },
              },
            ],
          },
        ],
      }),
      makeScope: () => (p: string) => ({ component: { name: p.startsWith("services/ml") ? "ml" : "billing" } }),
      normalizeSourcePath: (raw: string, opts?: { pathMap?: Record<string, string> }) => {
        if (opts?.pathMap?.["/app"] && raw.startsWith("/app/")) return `services/ml/${raw.slice(5)}`;
        if (opts?.pathMap?.["/src"] && raw.startsWith("/src/")) return `services/billing/${raw.slice(5)}`;
        return null;
      },
      coveragePyReport: async (_dir: string, _out: string, opts: any) => {
        pyOptsReceived = opts;
        return JSON.stringify({ files: { "/app/views.py": { executed_lines: [1], missing_lines: [] } } });
      },
      parseCoveragePyJson: (txt: string, resolve: (r: string) => string | null) => {
        const j = JSON.parse(txt);
        const m = new Map();
        for (const k of Object.keys(j.files)) {
          const p = resolve(k);
          if (p) m.set(p, {});
        }
        return m;
      },
      readCobertura: () => "<coverage/>",
      parseCoberturaXml: (_xml: string, resolve: (r: string) => string | null) => {
        const p = resolve("/src/Billing.cs");
        return p ? new Map([[p, {}]]) : new Map();
      },
      buildEvidence: (_inv: any, cov: Map<string, any>) => {
        const first = [...cov.keys()][0];
        const comp = first?.startsWith("services/ml") ? "ml" : "billing";
        return { units: [{ componentName: comp, functionId: `f-${comp}`, bodyHash: "h", executableRelLines: [1], coveredRelLines: [1] }] };
      },
    });
    const posts: [string, any][] = [];
    const res = await runCollect({ batchId: "b-cont" }, { lib, post: async (p, b) => void posts.push([p, b]), log: () => {}, now: () => 10 });
    assert.deepEqual(res, [
      { component: "ml", status: "CODE_COLLECTOR_OK", functions: 1 },
      { component: "billing", status: "CODE_COLLECTOR_OK", functions: 1 },
    ]);
    assert.deepEqual(pyOptsReceived.pathMap, { "/app": "services/ml" });
    assert.equal(pyOptsReceived.container, "compose:ml");
    const closeCollectors = posts.filter((x) => x[0] === BATCH_CLOSE_PATH).map((x) => x[1].collectors[0].collectorType);
    assert.deepEqual(closeCollectors, ["coverage-py", "dotnet-coverage"]);
  });
});
