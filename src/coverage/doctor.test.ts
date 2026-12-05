import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runDoctor, type DoctorProbes } from "./doctor.js";

const probes = (over: Partial<DoctorProbes> = {}): DoctorProbes => ({
  inspectorReachable: async () => true,
  tcpReachable: async () => true,
  dirExists: () => true,
  hasCommand: async () => true,
  // Default: no match probe (keeps existing tests focused on reachability).
  ...over,
});

describe("coverage doctor", () => {
  it("flags unreachable collectors and a missing classes dir as errors", async () => {
    const f = await runDoctor([
      { name: "api", sourceRoots: ["a"], collectors: [{ type: "node-inspector", endpoints: ["127.0.0.1:9229"] }] },
      { name: "jvm", sourceRoots: ["j"], collectors: [{ type: "jacoco-tcp", endpoint: "127.0.0.1:6300", classesDir: "build/classes" }] },
    ], "/repo", probes({ inspectorReachable: async () => false, tcpReachable: async () => false, dirExists: () => false }));
    assert.deepEqual(f.map((x) => x.severity), ["error", "error", "error"]);
    assert.match(f[0].message, /--inspect=127\.0\.0\.1:9229/);
  });
  it("warns on components without collectors unless edge runtime", async () => {
    const f = await runDoctor([{ name: "a", sourceRoots: [] }, { name: "e", sourceRoots: [], edgeRuntime: true }], "/repo", probes());
    assert.deepEqual(f.map((x) => x.severity), ["warn", "ok"]);
  });
  it("reports missing config fields as findings instead of throwing", async () => {
    const f = await runDoctor([{ name: "a", sourceRoots: [], collectors: [{ type: "node-inspector" }, { type: "jacoco-tcp" }] }], "/repo", probes());
    assert.deepEqual(f.map((x) => x.severity), ["error", "error"]);
  });
  it("rejects the meta build sha on a server collector", async () => {
    const f = await runDoctor([{ name: "a", sourceRoots: [], collectors: [{ type: "node-inspector", endpoints: ["127.0.0.1:9229"], buildSha: { from: "meta" } }] }], "/repo", probes());
    assert.equal(f[0].severity, "error");
  });
  it("reports everything ok when reachable", async () => {
    const f = await runDoctor([{ name: "p", sourceRoots: [], collectors: [{ type: "coverage-py", dataDir: "d" }, { type: "browser" }] }], "/repo", probes());
    assert.ok(f.every((x) => x.severity === "ok"));
  });

  it("errors when jacoco classesDir does not match the running agent", async () => {
    const f = await runDoctor(
      [
        {
          name: "jvm",
          sourceRoots: ["j"],
          collectors: [{ type: "jacoco-tcp", endpoint: "127.0.0.1:6300", classesDir: "build/classes" }],
        },
      ],
      "/repo",
      probes({
        jacocoClassesMatch: async () => ({
          status: "stale",
          message: "JaCoCo classes do not match the running application (stale classesDir or image)",
        }),
      }),
    );
    assert.ok(f.some((x) => x.severity === "error" && /stale classesDir|bytecode the agent/i.test(x.message)));
  });
});
