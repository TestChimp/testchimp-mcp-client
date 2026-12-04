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
});
