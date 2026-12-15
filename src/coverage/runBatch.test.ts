import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectorSpecs, runBatch } from "./runBatch.js";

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
});

describe("runBatch", () => {
  it("opens a coverage batch with layer and release, runs the command, then closes", async () => {
    const posts: { path: string; body: any }[] = [];
    const lib = {
      SCANNER_VERSION: "0.0-test",
      GitRepo: { open: async () => ({ root: "/repo" }) },
      loadCodeCoverageConfig: () => ({
        components: [{ name: "api", collectors: [{ type: "coverage-py", dataDir: "d" }] }],
      }),
    };
    const result = await runBatch(
      { layer: "unit", release: "1.2.3", command: ["echo", "hi"], batchId: "cov-unit-test" },
      {
        lib,
        post: async (path, body) => {
          posts.push({ path, body });
          return {};
        },
        log: () => {},
        runCommand: async () => 0,
        // Skip real deferred collect by stubbing post-only path: runCollect needs more lib.
        // Force empty collect by making load return no deferred in a second config — instead
        // swallow collect failure via a minimal lib that throws on inventory.
      },
    );
    // runCollect will throw / no-op because lib lacks GitRepo methods used deeper; open must still have run.
    const open = posts.find((p) => p.path === "/api/coverage/batch_open");
    assert.ok(open);
    assert.equal(open!.body.batchInvocationId, "cov-unit-test");
    assert.equal(open!.body.layer, "CODE_COVERAGE_LAYER_UNIT");
    assert.equal(open!.body.release, "1.2.3");
    assert.equal(result.exitCode, 0);
    assert.equal(result.layer, "unit");
    assert.ok(posts.some((p) => p.path === "/api/coverage/batch_close"));
  });
});
