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

describe("runBatch e2e with the Playwright reporter", () => {
  const e2eLib = (root: string, collectors: any[] = [{ type: "browser" }, { type: "node-inspector", endpoints: ["127.0.0.1:9229"] }]) => ({
    ...reportLib(root),
    loadCodeCoverageConfig: () => ({ components: [{ name: "api", language: "typescript", sourceRoots: ["src"], collectors }] }),
  });

  /** What the reporter leaves behind: `raw/<batch>/ready.json` in the coverage dir it was given. */
  const reporter = (active: boolean | null, seen: NodeJS.ProcessEnv[]) => async (_cmd: string[], env: NodeJS.ProcessEnv) => {
    seen.push(env);
    if (active !== null) {
      const dir = path.join(env.TESTCHIMP_COVERAGE_DIR!, "raw", env.TESTCHIMP_BATCH_INVOCATION_ID!);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "ready.json"), JSON.stringify({ active }));
    }
    return 0;
  };

  async function run(opts: { active: boolean | null; release?: string; env?: NodeJS.ProcessEnv; shared?: boolean }) {
    const root = tmpRepo();
    const posts: { path: string; body: any }[] = [];
    const seen: NodeJS.ProcessEnv[] = [];
    const result = await runBatch(
      { layer: "e2e", release: opts.release, command: ["playwright", "test"], shared: opts.shared },
      {
        lib: e2eLib(root),
        post: async (p, body) => void posts.push({ path: p, body }),
        log: () => {},
        cwd: root,
        env: opts.env ?? {},
        runCommand: reporter(opts.active, seen),
      },
    );
    const opens = posts.filter((p) => p.path === "/api/coverage/batch_open").map((p) => p.body);
    const closes = posts.filter((p) => p.path === "/api/coverage/batch_close").map((p) => p.body);
    return { root, result, env: seen[0], opens, closes };
  }

  it("shares one batch id with the reporter and leaves its statuses alone", async () => {
    const { root, result, env, opens, closes } = await run({ active: true });
    assert.match(result.batchId, /^[0-9a-f-]{36}$/);
    assert.equal(env.TESTCHIMP_BATCH_INVOCATION_ID, result.batchId);
    assert.equal(opens.length, 1);
    assert.equal(opens[0].batchInvocationId, result.batchId);
    assert.deepEqual(closes.map((c) => c.collectors), [[]]);
    assert.equal(fs.existsSync(path.join(root, ".testchimp-batch-invocation-id")), false);
    // Raw files are the reporter's scratch: kept only long enough to see that it ran.
    assert.equal(env.TESTCHIMP_COVERAGE_KEEP_RAW, "1");
    assert.equal(env.TESTCHIMP_COVERAGE_DIR!.startsWith(root), false);
    assert.equal(fs.existsSync(env.TESTCHIMP_COVERAGE_DIR!), false);
  });

  it("closes the collectors itself when no reporter took the batch", async () => {
    for (const active of [null, false]) {
      const { closes, opens } = await run({ active, release: "1.0" });
      assert.equal(opens.length, 1);
      assert.deepEqual(
        closes[0].collectors.map((c: any) => [c.collectorType, c.status]),
        [["browser", "CODE_COLLECTOR_NOT_COLLECTED"], ["node-inspector", "CODE_COLLECTOR_NOT_COLLECTED"]],
      );
    }
  });

  it("puts the release label back after the reporter's batch_open", async () => {
    const { opens, result } = await run({ active: true, release: "1.2.3", shared: true, env: { TESTCHIMP_BRANCH: "main" } });
    assert.equal(opens.length, 2);
    assert.equal(opens[1].batchInvocationId, result.batchId);
    assert.equal(opens[1].release, "1.2.3");
    assert.equal(opens[1].branch, "main");
    assert.equal(opens[1].shared, true);
    assert.deepEqual(opens[1].collectors.map((c: any) => c.resetCapable), [false, false]);
  });

  it("keeps a batch id and coverage dir the caller set, and raw files when asked", async () => {
    const dir = tmpRepo();
    const { result, env } = await run({
      active: true,
      env: { TESTCHIMP_BATCH_INVOCATION_ID: "mine-1", TESTCHIMP_COVERAGE_DIR: dir, TESTCHIMP_COVERAGE_KEEP_RAW: "1" },
    });
    assert.equal(result.batchId, "mine-1");
    assert.equal(env.TESTCHIMP_COVERAGE_DIR, dir);
    assert.equal(fs.existsSync(path.join(dir, "raw", "mine-1", "ready.json")), true);
  });
});
