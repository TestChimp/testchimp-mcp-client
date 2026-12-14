import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { realProbes, runDoctor, type DoctorProbes } from "./doctor.js";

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

  describe("go-cover", () => {
    const comp = (k: any) => [{ name: "gosvc", sourceRoots: ["svc"], collectors: [k] }];
    const live = { type: "go-cover", mode: "live", endpoint: "127.0.0.1:7777" };
    const deferred = { type: "go-cover", mode: "deferred", coverDir: ".testchimp/go" };

    it("live: ready helper is ok and notes that init and startup code is zeroed", async () => {
      const f = await runDoctor(comp(live), "/repo", probes({ goModExists: () => true, helperStatus: async () => ({ ready: true, detail: "covermode=atomic; meta hash abc" }) }));
      assert.ok(f.some((x) => x.severity === "ok" && x.message.includes("covermode=atomic; meta hash abc")), JSON.stringify(f));
      assert.ok(f.some((x) => x.severity === "warn" && /init\(\)/.test(x.message) && /startup/.test(x.message)), JSON.stringify(f));
      assert.ok(!f.some((x) => x.severity === "error"));
    });
    it("live: not ready is an error carrying the helper detail verbatim", async () => {
      const detail = "binary not built with -cover";
      const f = await runDoctor(comp(live), "/repo", probes({ goModExists: () => true, helperStatus: async () => ({ ready: false, detail }) }));
      const e = f.filter((x) => x.severity === "error");
      assert.equal(e.length, 1);
      assert.ok(e[0].message.includes(detail), e[0].message);
    });
    it("live: unreachable helper is an error", async () => {
      const f = await runDoctor(comp(live), "/repo", probes({ goModExists: () => true, helperStatus: async () => { throw new Error("cover helper at 127.0.0.1:7777 unreachable: ECONNREFUSED"); } }));
      assert.ok(f.some((x) => x.severity === "error" && /unreachable/.test(x.message) && /TESTCHIMP_COVER_ADDR/.test(x.message)), JSON.stringify(f));
    });
    it("live: warns when the covermode is not atomic", async () => {
      const f = await runDoctor(comp(live), "/repo", probes({ goModExists: () => true, helperStatus: async () => ({ ready: true, detail: "covermode=set; meta hash abc" }) }));
      assert.ok(f.some((x) => x.severity === "warn" && /atomic/.test(x.message)), JSON.stringify(f));
    });
    it("live: a missing helperStatus in the library is an error telling the user to upgrade", async () => {
      const f = await runDoctor(comp(live), "/repo", probes({ goModExists: () => true }));
      assert.ok(f.some((x) => x.severity === "error" && /code-coverage/.test(x.message)), JSON.stringify(f));
    });
    it("deferred: go found is ok and warns about graceful shutdown", async () => {
      const f = await runDoctor(comp(deferred), "/repo", probes({ goModExists: () => true, hasCommand: async (c) => c === "go" }));
      assert.ok(f.some((x) => x.severity === "ok" && /go toolchain/i.test(x.message)), JSON.stringify(f));
      const w = f.find((x) => x.severity === "warn" && /SIGTERM/.test(x.message));
      assert.ok(w, JSON.stringify(f));
      assert.match(w!.message, /gracefulShutdown: \{ signal: 'SIGTERM', timeout: 3000 \}/);
      assert.ok(!f.some((x) => x.severity === "error"));
    });
    it("deferred: missing go is an error", async () => {
      const f = await runDoctor(comp(deferred), "/repo", probes({ goModExists: () => true, hasCommand: async () => false }));
      assert.ok(f.some((x) => x.severity === "error" && /go/.test(x.message)), JSON.stringify(f));
    });
    it("deferred: a container that is not running is an error", async () => {
      const f = await runDoctor(comp({ ...deferred, container: "compose:api", containerCoverDir: "/cov" }), "/repo", probes({ goModExists: () => true, containerRunning: async () => ({ running: false, error: "nope" }) }));
      assert.ok(f.some((x) => x.severity === "error" && /compose:api/.test(x.message)), JSON.stringify(f));
    });
    it("errors when no go.mod is found for the component", async () => {
      let seen: any;
      const f = await runDoctor(comp(live), "/repo", probes({ goModExists: (root, roots) => { seen = [root, roots]; return false; }, helperStatus: async () => ({ ready: true, detail: "covermode=atomic" }) }));
      assert.deepEqual(seen, ["/repo", ["svc"]]);
      assert.ok(f.some((x) => x.severity === "error" && /go\.mod/.test(x.message)), JSON.stringify(f));
    });
    it("errors on missing fields instead of throwing", async () => {
      const f = await runDoctor([{ name: "g", sourceRoots: ["s"], collectors: [{ type: "go-cover", mode: "live" }, { type: "go-cover", mode: "deferred" }] }], "/repo", probes({ goModExists: () => true }));
      assert.equal(f.filter((x) => x.severity === "error").length, 2);
    });
  });

  describe("library loader", () => {
    it("finds the library installed only under the project directory", async () => {
      const name = "@testchimp/doctor-loader-stub";
      const project = fs.mkdtempSync(path.join(os.tmpdir(), "tc-doctor-lib-"));
      const dir = path.join(project, "node_modules", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", main: "index.js" }));
      fs.writeFileSync(path.join(dir, "index.js"), 'exports.helperStatus = async (e) => ({ ready: true, detail: "stub " + e });\n');
      const found = await realProbes(project, name).helperStatus!("127.0.0.1:1");
      assert.deepEqual(found, { ready: true, detail: "stub 127.0.0.1:1" });
    });
    it("keeps the skip behaviour when the library is nowhere", async () => {
      const project = fs.mkdtempSync(path.join(os.tmpdir(), "tc-doctor-nolib-"));
      const p = realProbes(project, "@testchimp/doctor-missing-stub");
      await assert.rejects(() => p.helperStatus!("127.0.0.1:1"), /not installed/);
      const r = await p.nodeInspectorPathsMatch!("127.0.0.1:1", { repoRoot: project, sourceRoots: [] });
      assert.equal(r.status, "skip");
    });
  });
});
