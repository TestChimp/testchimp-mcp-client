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
  it("warns when a testReports source root has no source files", async () => {
    const f = await runDoctor(
      [{ name: "ui", sourceRoots: ["ui/src"], testReports: [{ layers: ["unit"], format: "istanbul", path: "ui/coverage/coverage-final.json" }] }],
      "/repo",
      probes({ sourceRootHasFiles: () => false }),
    );
    assert.ok(f.some((x) => x.severity === "warn" && /no source files/.test(x.message)));
  });
  it("validates testReports without requiring an E2E collector", async () => {
    const ok = await runDoctor(
      [{ name: "ui", sourceRoots: ["ui/src"], testReports: [{ layers: ["unit"], format: "istanbul", path: "ui/coverage/coverage-final.json" }] }],
      "/repo",
      probes(),
    );
    assert.ok(ok.every((x) => x.severity === "ok"));
    const bad = await runDoctor(
      [{
        name: "api",
        sourceRoots: ["src"],
        testReports: [
          { layers: ["unit"], format: "jacoco-exec", path: "build/jacoco/test.exec" },
          { layers: ["e2e"], format: "xml", path: "", baseDir: "missing" },
        ],
      }],
      "/repo",
      probes({ dirExists: () => false }),
    );
    assert.ok(bad.some((x) => /classesDirs/.test(x.message) && x.severity === "error"));
    assert.ok(bad.some((x) => /layers/.test(x.message) && x.severity === "error"));
    assert.ok(bad.some((x) => /format/.test(x.message) && x.severity === "error"));
  });
  it("accepts coverage-py-json, cobertura and go-coverprofile", async () => {
    const f = await runDoctor(
      [{
        name: "api",
        sourceRoots: ["src"],
        testReports: [
          { layers: ["unit"], format: "coverage-py-json", path: ".testchimp/unit/api/coverage.json" },
          { layers: ["unit"], format: "cobertura", path: "TestResults/**/coverage.cobertura.xml" },
          { layers: ["unit"], format: "go-coverprofile", path: "coverage.out" },
        ],
      }],
      "/repo",
      probes(),
    );
    assert.equal(f.filter((x) => x.severity === "error").length, 0);
    assert.ok(f.some((x) => /go-coverprofile needs a go.mod/.test(x.message)));
  });
  it("errors when every jacoco-exec classes dir is missing and warns when only some are", async () => {
    const allMissing = await runDoctor(
      [{ name: "api", sourceRoots: ["src"], collectors: [{ type: "browser" }], testReports: [{ layers: ["unit"], format: "jacoco-exec", path: "test.exec", classesDirs: ["a", "b"] }] }],
      "/repo",
      probes({ dirExists: () => false }),
    );
    assert.ok(allMissing.some((x) => x.collector === "test-report" && x.severity === "error"));
    const some = await runDoctor(
      [{ name: "api", sourceRoots: ["src"], collectors: [{ type: "browser" }], testReports: [{ layers: ["unit"], format: "jacoco-exec", path: "test.exec", classesDirs: ["a", "b"], baseDir: "src" }] }],
      "/repo",
      probes({ dirExists: (p) => p.endsWith("/a") || p.endsWith("/src") }),
    );
    assert.ok(some.some((x) => x.severity === "warn" && /skipped class dirs/.test(x.message)));
    assert.ok(some.some((x) => x.severity === "ok" && /baseDir/.test(x.message)));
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

  describe("jacoco-tcp classesDirs", () => {
    const kt = (k: any) => [{ name: "kt", sourceRoots: ["src/main/kotlin"], collectors: [{ type: "jacoco-tcp", endpoint: "127.0.0.1:6300", ...k }] }];
    const dirs = ["build/classes/kotlin/main", "build/classes/java/main"];
    const exists = (...present: string[]) => (p: string) => present.some((d) => p === path.resolve("/repo", d));

    it("jacoco-tcp classesDirs missing dir is a warning when another exists, an error naming every dir when none does", async () => {
      const seen: string[][] = [];
      const match = async (_ep: string, d: string | string[]) => {
        seen.push(Array.isArray(d) ? d : [d]);
        return { status: "ok" as const };
      };
      const some = await runDoctor(kt({ classesDirs: dirs }), "/repo", probes({ dirExists: exists(dirs[0]), jacocoClassesMatch: match }));
      assert.ok(!some.some((x) => x.severity === "error"), JSON.stringify(some));
      const warn = some.filter((x) => x.severity === "warn");
      assert.equal(warn.length, 1, JSON.stringify(some));
      assert.match(warn[0].message, /skipped class dirs that do not exist: build\/classes\/java\/main/);
      assert.deepEqual(seen, [[path.resolve("/repo", dirs[0])]], "only the dirs that exist reach the JaCoCo report check");

      const all = await runDoctor(kt({ classesDirs: dirs }), "/repo", probes({ dirExists: exists(...dirs), jacocoClassesMatch: match }));
      assert.ok(all.every((x) => x.severity === "ok"), JSON.stringify(all));
      assert.deepEqual(seen[1], dirs.map((d) => path.resolve("/repo", d)));

      seen.length = 0;
      const none = await runDoctor(kt({ classesDirs: dirs }), "/repo", probes({ dirExists: exists(), jacocoClassesMatch: match }));
      const err = none.filter((x) => x.severity === "error");
      assert.equal(err.length, 1, JSON.stringify(none));
      assert.match(err[0].message, /none of the configured class dirs exists \(build\/classes\/kotlin\/main, build\/classes\/java\/main\)/);
      assert.equal(seen.length, 0, "no report check without any class dir");
    });

    it("classesDirs alone satisfies the config check, and classesDir still behaves as before", async () => {
      const f = await runDoctor(kt({ classesDirs: ["a"] }), "/repo", probes({ dirExists: () => true }));
      assert.ok(!f.some((x) => /needs "endpoint"/.test(x.message)), JSON.stringify(f));
      const neither = await runDoctor(kt({}), "/repo", probes());
      assert.ok(neither.some((x) => x.severity === "error" && /classesDirs/.test(x.message)), JSON.stringify(neither));
      const single = await runDoctor(kt({ classesDir: "build/classes" }), "/repo", probes({ dirExists: () => false }));
      assert.ok(single.some((x) => x.severity === "error" && /classesDir build\/classes not found: build the project first/.test(x.message)), JSON.stringify(single));
    });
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
    it("deferred: warns when the cover dir holds covmeta files but no covcounters", async () => {
      const seen: any[] = [];
      const f = await runDoctor(comp(deferred), "/repo", probes({ goModExists: () => true, hasCommand: async (c) => c === "go", goCoverFiles: (root, dir) => { seen.push([root, dir]); return ["covmeta.abc"]; } }));
      assert.deepEqual(seen, [["/repo", ".testchimp/go"]]);
      assert.ok(f.some((x) => x.severity === "warn" && /covmeta/.test(x.message) && /covcounters/.test(x.message) && /SIGKILL/.test(x.message)), JSON.stringify(f));
      const ok = await runDoctor(comp(deferred), "/repo", probes({ goModExists: () => true, hasCommand: async (c) => c === "go", goCoverFiles: () => ["covmeta.abc", "covcounters.abc.1.2"] }));
      assert.ok(!ok.some((x) => /covcounters/.test(x.message)), JSON.stringify(ok));
      const empty = await runDoctor(comp(deferred), "/repo", probes({ goModExists: () => true, hasCommand: async (c) => c === "go", goCoverFiles: () => [] }));
      assert.ok(!empty.some((x) => /covcounters/.test(x.message)), JSON.stringify(empty));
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

  describe("rust-llvm-cov", () => {
    const comp = (k: any) => [{ name: "rsvc", sourceRoots: ["svc/src"], collectors: [k] }];
    const live = { type: "rust-llvm-cov", mode: "live", endpoint: "127.0.0.1:7777", binary: "target/debug/svc" };
    const deferred = { type: "rust-llvm-cov", mode: "deferred", profileDir: ".testchimp/rust", binary: "target/debug/svc" };
    const tools = { profdata: "/t/llvm-profdata", cov: "/t/llvm-cov" };
    const rp = (over: Partial<DoctorProbes> = {}) =>
      probes({ env: {}, llvmTools: async () => tools, fileExists: () => true, rustProfileCheck: async () => ({ status: "none", message: "no profile yet" }), ...over });
    const errors = (f: any[]) => f.filter((x) => x.severity === "error");

    it("doctor: llvm tools missing is an error", async () => {
      const msg = "llvm tools not found: rustup component add llvm-tools-preview (they must come from the toolchain that built the binary)";
      const f = await runDoctor(comp(deferred), "/repo", rp({ llvmTools: async () => { throw new Error(msg); } }));
      const e = errors(f);
      assert.equal(e.length, 1, JSON.stringify(f));
      assert.ok(e[0].message.includes("rustup component add llvm-tools-preview"), e[0].message);
    });
    it("reports the llvm tools found as ok", async () => {
      const f = await runDoctor(comp(deferred), "/repo", rp());
      assert.ok(f.some((x) => x.severity === "ok" && x.message.includes("/t/llvm-cov")), JSON.stringify(f));
    });
    it("errors when only one of LLVM_PROFDATA and LLVM_COV is set, without looking the tools up", async () => {
      for (const [env, set, unset] of [[{ LLVM_PROFDATA: "/x/p" }, "LLVM_PROFDATA", "LLVM_COV"], [{ LLVM_COV: "/x/c" }, "LLVM_COV", "LLVM_PROFDATA"]] as const) {
        let looked = false;
        const f = await runDoctor(comp(deferred), "/repo", rp({ env, llvmTools: async () => { looked = true; return tools; } }));
        const e = errors(f);
        assert.equal(e.length, 1, JSON.stringify(f));
        assert.ok(e[0].message.includes(`${set} is set but ${unset} is not`) && /set both/.test(e[0].message), e[0].message);
        assert.equal(looked, false);
      }
    });
    it("a library without rust support is an error telling the user to upgrade", async () => {
      const f = await runDoctor(comp(deferred), "/repo", probes({ env: {}, fileExists: () => true }));
      assert.ok(f.some((x) => x.severity === "error" && /code-coverage/.test(x.message) && /upgrade/i.test(x.message)), JSON.stringify(f));
    });
    it("doctor: rust mismatch is an error", async () => {
      const message = "the binary does not match the running server (rebuild, or point \"binary\"/\"containerBinaryPath\" at the binary that is running)";
      const f = await runDoctor(comp(deferred), "/repo", rp({ rustProfileCheck: async () => ({ status: "error", message }) }));
      const e = errors(f);
      assert.equal(e.length, 1, JSON.stringify(f));
      assert.ok(e[0].message.includes(message), e[0].message);
    });
    it("a profile that converts is ok", async () => {
      const f = await runDoctor(comp(deferred), "/repo", rp({ rustProfileCheck: async () => ({ status: "ok", message: "profile matches the binary" }) }));
      assert.ok(f.some((x) => x.severity === "ok" && /profile matches the binary/.test(x.message)), JSON.stringify(f));
      assert.equal(errors(f).length, 0);
    });
    it("skips the profile check, with no error, when there is no profile yet", async () => {
      const f = await runDoctor(comp(deferred), "/repo", rp());
      assert.equal(errors(f).length, 0, JSON.stringify(f));
    });
    it("does not run the profile check when the llvm tools are missing or the binary is", async () => {
      let ran = 0;
      const check = async () => { ran++; return { status: "ok" as const, message: "" }; };
      await runDoctor(comp(deferred), "/repo", rp({ llvmTools: async () => { throw new Error("nope"); }, rustProfileCheck: check }));
      await runDoctor(comp(deferred), "/repo", rp({ fileExists: () => false, rustProfileCheck: check }));
      assert.equal(ran, 0);
    });
    it("deferred: warns about graceful shutdown and LLVM_PROFILE_FILE", async () => {
      const f = await runDoctor(comp(deferred), "/repo", rp());
      const w = f.find((x) => x.severity === "warn" && /graceful/i.test(x.message));
      assert.ok(w, JSON.stringify(f));
      assert.match(w!.message, /SIGKILL/);
      assert.match(w!.message, /LLVM_PROFILE_FILE/);
      assert.match(w!.message, /gracefulShutdown: \{ signal: 'SIGTERM', timeout: 3000 \}/);
    });
    it("a missing host binary is an error that says how to build it", async () => {
      let seen = "";
      const f = await runDoctor(comp(deferred), "/repo", rp({ fileExists: (p) => { seen = p; return false; } }));
      assert.equal(seen, path.resolve("/repo", "target/debug/svc"));
      assert.ok(f.some((x) => x.severity === "error" && /target\/debug\/svc/.test(x.message) && /instrument-coverage/.test(x.message)), JSON.stringify(f));
    });
    it("a container that is not running is an error", async () => {
      const k = { ...deferred, binary: undefined, container: "compose:api", containerBinaryPath: "/app/svc" };
      const f = await runDoctor(comp(k), "/repo", rp({ containerRunning: async () => ({ running: false, error: "nope" }) }));
      assert.ok(f.some((x) => x.severity === "error" && /compose:api/.test(x.message)), JSON.stringify(f));
    });
    it("a binary path that is not in the running container is an error", async () => {
      const k = { ...deferred, binary: undefined, container: "compose:api", containerBinaryPath: "/app/svc" };
      let asked: any;
      const f = await runDoctor(comp(k), "/repo", rp({ containerRunning: async () => ({ running: true }), containerPathExists: async (c, r, p) => { asked = [c, r, p]; return false; } }));
      assert.deepEqual(asked, ["compose:api", "/repo", "/app/svc"]);
      assert.ok(f.some((x) => x.severity === "error" && /\/app\/svc/.test(x.message) && /compose:api/.test(x.message)), JSON.stringify(f));
    });
    it("live: ready helper is ok and warns that the reset zeroes startup code", async () => {
      const f = await runDoctor(comp(live), "/repo", rp({ helperStatus: async () => ({ ready: true, detail: "instrumented" }) }));
      assert.ok(f.some((x) => x.severity === "ok" && x.message.includes("instrumented")), JSON.stringify(f));
      assert.ok(f.some((x) => x.severity === "warn" && /main/.test(x.message) && /startup/.test(x.message)), JSON.stringify(f));
      assert.equal(errors(f).length, 0);
    });
    it("live: not ready is an error carrying the helper detail verbatim", async () => {
      const detail = "binary not built with -C instrument-coverage";
      const f = await runDoctor(comp(live), "/repo", rp({ helperStatus: async () => ({ ready: false, detail }) }));
      const e = errors(f);
      assert.equal(e.length, 1);
      assert.ok(e[0].message.includes(detail), e[0].message);
    });
    it("live: unreachable helper is an error", async () => {
      const f = await runDoctor(comp(live), "/repo", rp({ helperStatus: async () => { throw new Error("cover helper at 127.0.0.1:7777 unreachable: ECONNREFUSED"); } }));
      assert.ok(f.some((x) => x.severity === "error" && /unreachable/.test(x.message) && /TESTCHIMP_COVER_ADDR/.test(x.message)), JSON.stringify(f));
    });
    it("live: a missing helperStatus in the library is an error telling the user to upgrade", async () => {
      const f = await runDoctor(comp(live), "/repo", rp());
      assert.ok(f.some((x) => x.severity === "error" && /code-coverage/.test(x.message)), JSON.stringify(f));
    });
    it("errors on missing fields instead of throwing", async () => {
      const f = await runDoctor(
        [{ name: "r", sourceRoots: ["s"], collectors: [{ type: "rust-llvm-cov", mode: "live", binary: "b" }, { type: "rust-llvm-cov", mode: "deferred", binary: "b" }, { type: "rust-llvm-cov", mode: "deferred", profileDir: "p" }] }],
        "/repo",
        rp(),
      );
      assert.equal(errors(f).length, 3, JSON.stringify(f));
    });

    describe("profile smoke check with the real probe", () => {
      const mkProject = (libSource: string, extra: Record<string, string> = {}) => {
        const name = "@testchimp/doctor-rust-stub";
        const project = fs.mkdtempSync(path.join(os.tmpdir(), "tc-doctor-rust-"));
        const dir = path.join(project, "node_modules", name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", main: "index.js" }));
        fs.writeFileSync(path.join(dir, "index.js"), libSource);
        for (const [f, text] of Object.entries(extra)) {
          fs.mkdirSync(path.dirname(path.join(project, f)), { recursive: true });
          fs.writeFileSync(path.join(project, f), text);
        }
        return { project, name };
      };
      const stub = (convert: string) => `
        const fs = require("fs");
        class RustProfileMismatchError extends Error { constructor(t, c) { super(t); this.name = "RustProfileMismatchError"; this.cause = c; this.llvmText = t; } }
        exports.RustProfileMismatchError = RustProfileMismatchError;
        exports.RUST_SNAPSHOT_NAMES = /^[A-Za-z0-9._-]+\\.profraw$/;
        exports.findLlvmTools = async () => ({ profdata: "p", cov: "c" });
        exports.rustProfrawToLcov = async (profraws, binary, work, o) => { ${convert} };
      `;
      const k = { type: "rust-llvm-cov", mode: "deferred", profileDir: ".testchimp/rust", binary: "target/debug/svc" };

      it("is none when the profile dir has no .profraw", async () => {
        const { project, name } = mkProject(stub("return '';"), { "target/debug/svc": "bin" });
        const r = await realProbes(project, name).rustProfileCheck!(k, project, tools);
        assert.equal(r.status, "none");
      });
      it("is ok when the profile converts, passing absolute names (a leading dash is safe) and the resolved tools", async () => {
        const { project, name } = mkProject(
          stub("if (!profraws.every((p) => require('path').isAbsolute(p))) throw new Error('relative: ' + profraws); if (!fs.existsSync(work)) throw new Error('no work dir'); if (o.tools.cov !== '/t/llvm-cov') throw new Error('tools'); return 'SF:/x\\nend_of_record\\n';"),
          { "target/debug/svc": "bin", ".testchimp/rust/-weird-1.profraw": "p" },
        );
        const r = await realProbes(project, name).rustProfileCheck!(k, project, tools);
        assert.equal(r.status, "ok", r.message);
      });
      it("is an error with the per-cause message on a binary mismatch", async () => {
        const { project, name } = mkProject(stub("throw new RustProfileMismatchError('Missing binary ID', 'binary-mismatch');"), { "target/debug/svc": "bin", ".testchimp/rust/a-1.profraw": "p" });
        const r = await realProbes(project, name).rustProfileCheck!(k, project, tools);
        assert.equal(r.status, "error");
        assert.match(r.message, /the binary does not match the running server \(rebuild, or point "binary"\/"containerBinaryPath" at the binary that is running\)/);
      });
      it("is an error that names the toolchain when llvm-cov has no --check-binary-ids", async () => {
        const { project, name } = mkProject(stub("throw new RustProfileMismatchError(\"Unknown command line argument '--check-binary-ids'\", 'other');"), { "target/debug/svc": "bin", ".testchimp/rust/a-1.profraw": "p" });
        const r = await realProbes(project, name).rustProfileCheck!(k, project, tools);
        assert.equal(r.status, "error");
        assert.match(r.message, /--check-binary-ids/);
        assert.match(r.message, /newer Rust toolchain/);
        assert.match(r.message, /Unknown command line argument/);
      });
      it("llvmTools resolves with the project directory and the probe env", async () => {
        const { project, name } = mkProject(`exports.findLlvmTools = async (o) => ({ profdata: o.cwd, cov: String(o.env.MARK) });`);
        const t = await realProbes(project, name).llvmTools!(project);
        assert.equal(t.profdata, project);
      });
    });
  });
});
