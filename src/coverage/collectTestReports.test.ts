import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { collectTestReports, makeUniquePathResolver, reportsForLayer, sideOf } from "./collectTestReports.js";

describe("reportsForLayer", () => {
  const istanbul = { layers: ["unit"], format: "istanbul", path: "coverage/coverage-final.json" };
  const lcov = { layers: ["unit"], format: "lcov", path: "coverage/lcov.info" };
  const jacoco = { layers: ["unit"], format: "jacoco-exec", path: "build/jacoco/test.exec" };

  it("prefers Istanbul only when that file is fresh", () => {
    const comp = { testReports: [istanbul, lcov, jacoco] };
    assert.deepEqual(reportsForLayer(comp, "unit", (e) => e.format === "istanbul"), [jacoco, istanbul]);
    assert.deepEqual(reportsForLayer(comp, "unit", (e) => e.format === "lcov"), [jacoco, lcov]);
  });
});

describe("sideOf", () => {
  it("uploads a browser UI as client and a Node service as server", () => {
    assert.equal(sideOf({ language: "typescript", collectors: [{ type: "browser" }] }), "CLIENT");
    assert.equal(sideOf({ language: "typescript", framework: "express", collectors: [{ type: "node-inspector" }] }), "SERVER");
    assert.equal(sideOf({ language: "java" }), "SERVER");
  });
});

describe("makeUniquePathResolver", () => {
  const lib = { normalizeSourcePath: () => null };
  it("leaves an ambiguous suffix unresolved", () => {
    const files = new Set(["api/src/util.ts", "web/src/util.ts"]);
    const resolve = makeUniquePathResolver(lib, "/repo", ["api", "web"], files);
    assert.equal(resolve("src/util.ts"), null);
    const one = makeUniquePathResolver(lib, "/repo", ["api"], files);
    assert.equal(one("src/util.ts"), "api/src/util.ts");
  });
  it("joins a Coverlet path whose leading slash was stripped, including a dot source root", () => {
    const repoRoot = "/private/tmp/tc-unit-spikes/dotnet";
    const files = new Set(["Lib/Add.cs"]);
    const libAbs = {
      normalizeSourcePath: (raw: string, opts: { repoRoot: string }) => {
        const p = raw.replace(/\\/g, "/");
        if (!p.startsWith(opts.repoRoot + "/")) return null;
        return p.slice(opts.repoRoot.length + 1);
      },
    };
    const resolve = makeUniquePathResolver(libAbs, repoRoot, ["."], files);
    assert.equal(resolve("private/tmp/tc-unit-spikes/dotnet/Lib/Add.cs", ["/"]), "Lib/Add.cs");
  });
  it("joins a Go import path through go.mod before suffix matching", () => {
    const files = new Set(["svc/main.go", "other/main.go"]);
    const resolve = makeUniquePathResolver(lib, "/repo", ["svc", "other"], files, undefined, undefined, (p) => (p === "example.com/svc/main.go" ? "svc/main.go" : null));
    assert.equal(resolve("example.com/svc/main.go"), "svc/main.go");
  });
  it("uses the package index when the folder differs from the package", () => {
    const files = new Set(["svc/src/main/kotlin/other/Mismatch.kt"]);
    const index = {
      lookup: (p: string) => (p === "com/acme/billing/Mismatch.kt" ? "svc/src/main/kotlin/other/Mismatch.kt" : null),
    };
    const resolve = makeUniquePathResolver(lib, "/repo", ["svc/src/main/kotlin"], files, undefined, index);
    assert.equal(resolve("com/acme/billing/Mismatch.kt"), "svc/src/main/kotlin/other/Mismatch.kt");
  });
});

function tmpRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tc-test-reports-"));
}

describe("collectTestReports", () => {
  it("does not upload a component when one of its reports is missing", async () => {
    const root = tmpRepo();
    const posts: { path: string; body: any }[] = [];
    const results = await collectTestReports(
      { batchId: "b1", layer: "unit", startedAt: 1, headSha: "abc123" },
      {
        lib: {
          SCANNER_VERSION: "t",
          GitRepo: {
            open: async () => ({
              root,
              resolveCommit: async () => "abc123",
              isDirty: async () => false,
              lsTree: async () => new Map([["src/A.java", "sha"]]),
            }),
          },
          loadCodeCoverageConfig: () => ({
            components: [{
              name: "api",
              language: "java",
              sourceRoots: ["src"],
              testReports: [
                { layers: ["unit"], format: "jacoco-exec", path: "a.exec", classesDirs: ["classes"] },
                { layers: ["unit"], format: "jacoco-exec", path: "b.exec", classesDirs: ["classes"] },
              ],
            }],
          }),
          makeScope: () => () => ({ component: { name: "api" } }),
          freshReportFiles: (_root: string, p: string) => (p === "a.exec" ? ["/tmp/a.exec"] : []),
          readTestReport: async () => {
            throw new Error("should not read a partial component");
          },
          FileInventoryCache: class {},
        },
        post: async (p, body) => {
          posts.push({ path: p, body });
          return {};
        },
        log: () => {},
        cwd: root,
      },
    );
    assert.equal(results[0].status, "CODE_COLLECTOR_NOT_COLLECTED");
    assert.match(results[0].reason ?? "", /b\.exec/);
    assert.match(results[0].reason ?? "", /1 of 2 reports was fresh/);
    assert.match(results[0].reason ?? "", /remove "unit" from the layers of b\.exec in \.testchimp\/coverage\.json/);
    assert.equal(posts.some((p) => p.path === "/api/ingest_code_function_evidence"), false);
  });

  function movedHeadDeps(root: string, diff: (from: string, to: string) => Promise<any[]>) {
    const posts: { path: string; body: any }[] = [];
    const inventoried: string[][] = [];
    const deps = {
      lib: {
        SCANNER_VERSION: "t",
        GitRepo: {
          open: async () => ({
            root,
            resolveCommit: async () => "end456",
            isDirty: async () => false,
            lsTree: async () => new Map([["src/A.ts", "a"], ["src/B.ts", "b"]]),
            diff,
          }),
        },
        loadCodeCoverageConfig: () => ({
          components: [{
            name: "web",
            language: "typescript",
            sourceRoots: ["src"],
            testReports: [{ layers: ["unit"], format: "lcov", path: "lcov.info" }],
          }],
        }),
        makeScope: () => () => ({ component: { name: "web" } }),
        freshReportFiles: () => ["/tmp/lcov.info"],
        readTestReport: async () => ({ coverage: new Map([["src/A.ts", {}], ["src/B.ts", {}]]) }),
        mergeCoverage: (_a: Map<string, unknown>, b: Map<string, unknown>) => b,
        inventoryAtCommit: async (_repo: unknown, _sha: string, o: { paths: string[] }) => {
          inventoried.push(o.paths);
          return new Map(o.paths.map((p) => [p, { path: p, units: [] }]));
        },
        buildEvidence: (files: Iterable<{ path: string }>) => ({
          units: [...files].map((f) => ({
            functionId: f.path, bodyHash: "h", componentName: "web", executableRelLines: [1], coveredRelLines: [1],
          })),
        }),
        mergeEvidence: (rows: unknown[]) => rows,
        FileInventoryCache: class {},
      },
      post: async (p: string, body: any) => {
        posts.push({ path: p, body });
        return {};
      },
      log: () => {},
      cwd: root,
    };
    return { deps, posts, inventoried };
  }

  it("uploads unchanged files when HEAD moved during the run and skips the changed ones", async () => {
    const { deps, posts, inventoried } = movedHeadDeps(tmpRepo(), async (from, to) => {
      assert.deepEqual([from, to], ["start123", "end456"]);
      return [{ status: "M", oldPath: "src/B.ts", newPath: "src/B.ts" }];
    });
    const results = await collectTestReports({ batchId: "b2", layer: "unit", startedAt: 1, headSha: "start123" }, deps);
    assert.equal(results[0].status, "CODE_COLLECTOR_OK");
    assert.equal(results[0].functions, 1);
    assert.match(results[0].reason ?? "", /1 changed file skipped/);
    assert.deepEqual(inventoried, [["src/A.ts"]]);
    const evidence = posts.find((p) => p.path === "/api/ingest_code_function_evidence");
    assert.deepEqual(evidence?.body.evidence.map((e: any) => [e.functionId, e.buildSha]), [["src/A.ts", "end456"]]);
  });

  it("stays unresolved when HEAD moved and the start commit cannot be diffed", async () => {
    const { deps, posts } = movedHeadDeps(tmpRepo(), async () => {
      throw new Error("bad object start123");
    });
    const results = await collectTestReports({ batchId: "b3", layer: "unit", startedAt: 1, headSha: "start123" }, deps);
    assert.equal(results[0].status, "CODE_COLLECTOR_UNRESOLVED");
    assert.equal(posts.some((p) => p.path === "/api/ingest_code_function_evidence"), false);
  });
});
