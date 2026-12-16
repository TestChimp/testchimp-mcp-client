import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { collectorSpecs, runBatch } from "./runBatch.js";
import { testReportCollectorSpecs } from "./collectTestReports.js";

describe("collectorSpecs", () => {
  it("maps coverage.json collectors for batch_open", () => {
    const specs = collectorSpecs({
      components: [
        {
          name: "api",
          collectors: [
            { type: "jacoco-tcp", endpoint: "127.0.0.1:6300" },
            { type: "coverage-py", dataDir: ".testchimp/py" },
            { type: "browser" },
          ],
        },
      ],
    });
    assert.deepEqual(specs, [
      { componentName: "api", collectorType: "jacoco-tcp", endpoint: "127.0.0.1:6300", resetCapable: true },
      { componentName: "api", collectorType: "coverage-py", endpoint: "", resetCapable: false },
      { componentName: "api", collectorType: "browser", endpoint: "", resetCapable: false },
    ]);
  });

  it("opens only test-report collectors for a unit layer", () => {
    const specs = testReportCollectorSpecs(
      {
        components: [
          {
            name: "api",
            collectors: [{ type: "coverage-py", dataDir: "d" }],
            testReports: [
              { layers: ["unit"], format: "istanbul", path: "coverage/coverage-final.json" },
              { layers: ["integration"], format: "lcov", path: "coverage/lcov.info" },
            ],
          },
          { name: "web", testReports: [{ layers: ["unit", "integration"], format: "istanbul", path: "ui/coverage/coverage-final.json" }] },
        ],
      },
      "unit",
    );
    assert.deepEqual(specs, [
      { componentName: "api", collectorType: "test-report", endpoint: "", resetCapable: false },
      { componentName: "web", collectorType: "test-report", endpoint: "", resetCapable: false },
    ]);
  });
});

function tmpRepo(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tc-run-batch-"));
}

function reportLib(root: string, opts: { fresh?: boolean; rows?: boolean } = {}) {
  const fresh = opts.fresh !== false;
  const rows = opts.rows !== false;
  return {
    SCANNER_VERSION: "0.0-test",
    GitRepo: {
      open: async () => ({
        root,
        resolveCommit: async () => "abc123",
        isDirty: async () => false,
        lsTree: async () => new Map([["src/a.ts", "sha"]]),
      }),
    },
    loadCodeCoverageConfig: () => ({
      components: [
        {
          name: "api",
          language: "typescript",
          sourceRoots: ["src"],
          collectors: [{ type: "coverage-py", dataDir: "d" }],
          testReports: [{ layers: ["unit"], format: "istanbul", path: "coverage/coverage-final.json" }],
        },
      ],
    }),
    makeScope: () => () => ({ component: { name: "api" } }),
    freshReportFiles: () => (fresh ? [path.join(root, "coverage/coverage-final.json")] : []),
    readTestReport: async () => ({ coverage: new Map([["src/a.ts", new Map()]]), functionHits: new Map() }),
    mergeCoverage: (_a: unknown, b: unknown) => b,
    inventoryAtCommit: async () => new Map([["src/a.ts", { path: "src/a.ts", units: [{ startLine: 1, endLine: 2 }] }]]),
    FileInventoryCache: class {},
    applyFunctionHits: () => {},
    buildEvidence: () => ({
      units: rows
        ? [{ functionId: "f1", bodyHash: "h", componentName: "api", executableRelLines: [0], coveredRelLines: [0] }]
        : [],
    }),
    mergeEvidence: (units: unknown[]) => units,
  };
}

describe("runBatch", () => {
  it("uploads unit evidence, closes test-report, and does not write the batch marker", async () => {
    const root = tmpRepo();
    const posts: { path: string; body: any }[] = [];
    const result = await runBatch(
      { layer: "unit", release: "1.2.3", command: ["echo", "hi"], batchId: "cov-unit-test" },
      {
        lib: reportLib(root),
        post: async (p, body) => {
          posts.push({ path: p, body });
          return {};
        },
        log: () => {},
        cwd: root,
        runCommand: async () => 0,
      },
    );
    const open = posts.find((p) => p.path === "/api/coverage/batch_open");
    assert.ok(open);
    assert.equal(open!.body.batchInvocationId, "cov-unit-test");
    assert.equal(open!.body.layer, "CODE_COVERAGE_LAYER_UNIT");
    assert.equal(open!.body.release, "1.2.3");
    assert.deepEqual(open!.body.collectors, [
      { componentName: "api", collectorType: "test-report", endpoint: "", resetCapable: false },
    ]);
    const evidence = posts.find((p) => p.path === "/api/ingest_code_function_evidence");
    assert.ok(evidence);
    assert.equal(evidence!.body.evidence[0].functionId, "f1");
    assert.equal(evidence!.body.evidence[0].side, "CODE_SIDE_SERVER");
    const close = posts.filter((p) => p.path === "/api/coverage/batch_close");
    assert.equal(close.length, 1);
    assert.equal(close[0].body.collectors[0].status, "CODE_COLLECTOR_OK");
    assert.equal(result.exitCode, 0);
    assert.equal(result.components?.[0].status, "CODE_COLLECTOR_OK");
    assert.equal(result.components?.[0].functions, 1);
    assert.equal(fs.existsSync(path.join(root, ".testchimp-batch-invocation-id")), false);
  });

  it("keeps the test exit code and still collects when tests fail", async () => {
    const root = tmpRepo();
    const posts: { path: string; body: any }[] = [];
    const result = await runBatch(
      { layer: "unit", command: ["false"], batchId: "cov-unit-fail" },
      {
        lib: reportLib(root),
        post: async (p, body) => {
          posts.push({ path: p, body });
          return {};
        },
        log: () => {},
        cwd: root,
        runCommand: async () => 2,
      },
    );
    assert.equal(result.exitCode, 2);
    assert.ok(posts.some((p) => p.path === "/api/ingest_code_function_evidence"));
  });

  it("exits 1 when tests pass and no component report is fresh", async () => {
    const root = tmpRepo();
    const posts: { path: string; body: any }[] = [];
    const result = await runBatch(
      { layer: "integration", command: ["true"], batchId: "cov-int-stale" },
      {
        lib: {
          ...reportLib(root, { fresh: false }),
          loadCodeCoverageConfig: () => ({
            components: [
              {
                name: "api",
                language: "java",
                sourceRoots: ["src"],
                testReports: [{ layers: ["integration"], format: "jacoco-exec", path: "build/jacoco/test.exec", classesDirs: ["build/classes"] }],
              },
            ],
          }),
        },
        post: async (p, body) => {
          posts.push({ path: p, body });
          return {};
        },
        log: () => {},
        cwd: root,
        runCommand: async () => 0,
      },
    );
    assert.equal(result.exitCode, 1);
    assert.equal(result.components?.[0].status, "CODE_COLLECTOR_NOT_COLLECTED");
    assert.match(result.components?.[0].reason ?? "", /build\/jacoco\/test\.exec/);
    assert.equal(posts.some((p) => p.path === "/api/ingest_code_function_evidence"), false);
  });
});
