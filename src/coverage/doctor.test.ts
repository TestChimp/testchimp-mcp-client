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

  it("checks containerized node-inspector path resolution, container jacoco-tcp, dotnet-coverage and coverage-py", async () => {
    const fErr = await runDoctor(
      [
        {
          name: "scriptservice",
          sourceRoots: ["services/scriptservice"],
          collectors: [{ type: "node-inspector", endpoints: ["127.0.0.1:9229"] }],
        },
      ],
      "/repo",
      probes({
        nodeInspectorPathsMatch: async () => ({
          status: "error",
          message: 'no loaded scripts at 127.0.0.1:9229 (e.g. file:///app/dist/server.js) resolved under sourceRoots [services/scriptservice]: add "pathMap"',
        }),
      }),
    );
    assert.ok(fErr.some((x) => x.severity === "error" && /pathMap/.test(x.message)));

    const fOk = await runDoctor(
      [
        {
          name: "featureservice",
          sourceRoots: ["services/featureservice/src/main/java"],
          collectors: [
            {
              type: "jacoco-tcp",
              endpoint: "127.0.0.1:6301",
              container: "compose:featureservice",
              containerClassesPath: "/app/app.jar",
            },
          ],
        },
        {
          name: "billing-live",
          sourceRoots: ["services/billing"],
          collectors: [{ type: "dotnet-coverage", mode: "live", sessionId: "s", container: "compose:billing" }],
        },
        {
          name: "billing-def",
          sourceRoots: ["services/billing2"],
          collectors: [{ type: "dotnet-coverage", mode: "deferred", reportPath: ".testchimp/dotnet/cobertura.xml" }],
        },
        {
          name: "ml",
          sourceRoots: ["services/ml"],
          pathMap: { "/app": "services/ml" },
          collectors: [{ type: "coverage-py", dataDir: ".testchimp/py", container: "compose:ml", containerDataDir: "/cov" }],
        },
      ],
      "/repo",
      probes({
        containerRunning: async () => ({ running: true, id: "cid1" }),
        containerHasCommand: async () => true,
        jacocoClassesMatch: async (_ep, _dirs, _roots, cont) => {
          assert.equal(cont?.selector, "compose:featureservice");
          return { status: "ok" };
        },
      }),
    );
    assert.ok(fOk.every((x) => x.severity === "ok"), JSON.stringify(fOk));
  });
});
