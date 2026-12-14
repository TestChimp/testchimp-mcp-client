import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

  describe("go-cover deferred", () => {
    const mkRepo = (files: Record<string, string>) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "tc-go-collect-"));
      for (const [f, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        fs.writeFileSync(path.join(root, f), text);
      }
      return root;
    };
    const goLib = (root: string, collector: any, over: any = {}) => {
      const calls: any = { textfmt: [] as any[], copy: [] as any[] };
      const lib = fakeLib({
        GitRepo: {
          open: async () => ({
            root,
            resolveCommit: async () => "c".repeat(40),
            isDirty: async () => false,
            lsTree: async () => new Map([["svc/main.go", "b1"], ["svc/go.mod", "b2"]]),
          }),
        },
        loadCodeCoverageConfig: () => ({ components: [{ name: "gosvc", sourceRoots: ["svc"], collectors: [collector] }] }),
        makeScope: () => () => ({ component: { name: "gosvc" } }),
        GO_SNAPSHOT_NAMES: /^cov(meta|counters)\.[A-Za-z0-9._-]+$/,
        goCovdataTextfmt: async (dir: string, out: string) => {
          calls.textfmt.push({ dir, files: fs.readdirSync(dir).sort(), out });
          return "mode: atomic\nexample.com/svc/main.go:3.1,4.2 1 1\n";
        },
        readGoModules: () => [{ dir: "svc", module: "example.com/svc" }],
        makeGoImportPathResolver: () => (p: string) => (p === "example.com/svc/main.go" ? "svc/main.go" : null),
        parseGoCoverProfile: (text: string, resolve: (p: string) => string | null) => {
          const m = new Map();
          if (resolve("example.com/svc/main.go") && /main\.go/.test(text)) m.set("svc/main.go", {});
          return m;
        },
        buildEvidence: () => ({ units: [{ componentName: "gosvc", functionId: "f-go", bodyHash: "h", executableRelLines: [3, 4], coveredRelLines: [3] }] }),
        dockerCopyOut: async (container: string, from: string, to: string) => {
          calls.copy.push({ container, from, to });
          fs.writeFileSync(path.join(to, "covmeta.abc"), "m");
          fs.writeFileSync(path.join(to, "covcounters.abc.1.2"), "c");
        },
        ...over,
      });
      return { lib, calls };
    };

    it("uploads SERVER evidence from the cover dir, ignoring files that are not coverage data", async () => {
      const root = mkRepo({
        ".testchimp/go/covmeta.abc": "m",
        ".testchimp/go/covcounters.abc.1.2": "c",
        ".testchimp/go/notes.txt": "x",
      });
      const { lib, calls } = goLib(root, { type: "go-cover", mode: "deferred", coverDir: ".testchimp/go" });
      const posts: [string, any][] = [];
      const logs: string[] = [];
      const r = await runCollect({ batchId: "b" }, { lib, post: async (p, b) => void posts.push([p, b]), log: (l) => logs.push(l), now: () => 7 });
      assert.deepEqual(r, [{ component: "gosvc", status: "CODE_COLLECTOR_OK", functions: 1 }]);
      assert.deepEqual(calls.textfmt[0].files, ["covcounters.abc.1.2", "covmeta.abc"]);
      const ev = posts.filter((x) => x[0] === FUNCTION_EVIDENCE_PATH);
      assert.equal(ev.length, 1);
      assert.equal(ev[0][1].evidence[0].side, "CODE_SIDE_SERVER");
      const close = posts.find((x) => x[0] === BATCH_CLOSE_PATH)!;
      assert.deepEqual(close[1].collectors[0], { componentName: "gosvc", collectorType: "go-cover", status: "CODE_COLLECTOR_OK", buildSha: "c".repeat(40) });
    });

    it("copies the cover dir out of a container before converting it", async () => {
      const root = mkRepo({});
      const { lib, calls } = goLib(root, { type: "go-cover", mode: "deferred", coverDir: ".testchimp/go", container: "compose:api", containerCoverDir: "/cov" });
      const posts: [string, any][] = [];
      const r = await runCollect({ batchId: "b" }, { lib, post: async (p, b) => void posts.push([p, b]), log: () => {} });
      assert.equal(r[0].status, "CODE_COLLECTOR_OK");
      assert.equal(calls.copy.length, 1);
      assert.equal(calls.copy[0].container, "compose:api");
      assert.equal(calls.copy[0].from, "/cov/.");
      assert.deepEqual(calls.textfmt[0].files, ["covcounters.abc.1.2", "covmeta.abc"]);
      assert.equal(posts.filter((x) => x[0] === FUNCTION_EVIDENCE_PATH).length, 1);
    });

    it("is NOT_COLLECTED, with the graceful shutdown message, when the dir is empty or missing", async () => {
      for (const files of [{ ".testchimp/go/notes.txt": "x" }, {}] as Record<string, string>[]) {
        const root = mkRepo(files);
        const { lib, calls } = goLib(root, { type: "go-cover", mode: "deferred", coverDir: ".testchimp/go" });
        const posts: [string, any][] = [];
        const logs: string[] = [];
        const r = await runCollect({ batchId: "b" }, { lib, post: async (p, b) => void posts.push([p, b]), log: (l) => logs.push(l) });
        assert.deepEqual(r, [{ component: "gosvc", status: "CODE_COLLECTOR_NOT_COLLECTED", functions: 0 }]);
        assert.ok(
          logs.includes("gosvc: no Go coverage data in .testchimp/go. The server must exit cleanly (handle SIGTERM and return from main) before collecting."),
          JSON.stringify(logs),
        );
        assert.equal(calls.textfmt.length, 0);
        assert.equal(posts.filter((x) => x[0] === FUNCTION_EVIDENCE_PATH).length, 0);
        assert.equal(posts.find((x) => x[0] === BATCH_CLOSE_PATH)![1].collectors[0].status, "CODE_COLLECTOR_NOT_COLLECTED");
      }
    });

    it("is NOT_COLLECTED, with the same message, when the container has no cover dir", async () => {
      const root = mkRepo({});
      const { lib } = goLib(
        root,
        { type: "go-cover", mode: "deferred", coverDir: ".testchimp/go", container: "api", containerCoverDir: "/cov" },
        { dockerCopyOut: async () => { throw new Error("Error: No such container:path"); } },
      );
      const logs: string[] = [];
      const r = await runCollect({ batchId: "b" }, { lib, post: async () => undefined, log: (l) => logs.push(l) });
      assert.equal(r[0].status, "CODE_COLLECTOR_NOT_COLLECTED");
      assert.ok(logs.some((l) => l === "gosvc: no Go coverage data in /cov (container api). The server must exit cleanly (handle SIGTERM and return from main) before collecting."), JSON.stringify(logs));
    });

    it("does not collect live go-cover (the reporter does)", async () => {
      const root = mkRepo({});
      const { lib } = goLib(root, { type: "go-cover", mode: "live", endpoint: "127.0.0.1:7777" });
      const r = await runCollect({ batchId: "b" }, { lib, post: async () => undefined, log: () => {} });
      assert.deepEqual(r, []);
    });
  });
});
