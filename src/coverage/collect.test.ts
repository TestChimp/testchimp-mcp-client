import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { chunkRows, makePathResolver, runCollect, FUNCTION_EVIDENCE_PATH, BATCH_CLOSE_PATH } from "./collect.js";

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
  it("jacoco-tcp with classesDirs is live only: collect neither reads it nor reports it, and still collects the deferred ones", async () => {
    const posts: [string, any][] = [];
    const lib = fakeLib({
      loadCodeCoverageConfig: () => ({
        components: [
          { name: "kt", sourceRoots: ["src/main/kotlin"], collectors: [{ type: "jacoco-tcp", endpoint: "127.0.0.1:6300", classesDirs: ["build/classes/kotlin/main", "build/classes/java/main"] }] },
          { name: "py", sourceRoots: ["svc"], collectors: [{ type: "coverage-py", dataDir: ".testchimp/py" }] },
        ],
      }),
    });
    const r = await runCollect({ batchId: "b" }, { lib, post: async (p, b) => void posts.push([p, b]), log: () => {}, now: () => 5 });
    assert.deepEqual(r, [{ component: "py", status: "CODE_COLLECTOR_OK", functions: 1 }]);
    assert.ok(posts.every(([, b]) => !JSON.stringify(b).includes('"kt"')), "no evidence or close entry for the live jacoco component");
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

    it("is NOT_COLLECTED, with the same message, when only covmeta files exist (a SIGKILLed server wrote no counters)", async () => {
      const root = mkRepo({ ".testchimp/go/covmeta.abc": "m", ".testchimp/go/notes.txt": "x" });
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

  describe("rust-llvm-cov deferred", () => {
    const mkRepo = (files: Record<string, string>) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "tc-rust-collect-"));
      for (const [f, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
        fs.writeFileSync(path.join(root, f), text);
      }
      return root;
    };
    class FakeMismatch extends Error {
      constructor(public cause: string, public llvmText: string) {
        super(`Rust coverage profile unusable: ${cause}. llvm said: ${llvmText}`);
        this.name = "RustProfileMismatchError";
      }
    }
    const rustLib = (root: string, collector: any, over: any = {}) => {
      const calls: any = { tools: [] as any[], convert: [] as any[], copy: [] as any[], lcovResolve: [] as any[] };
      const lib = fakeLib({
        GitRepo: {
          open: async () => ({
            root,
            resolveCommit: async () => "c".repeat(40),
            isDirty: async () => false,
            lsTree: async () => new Map([["svc/src/main.rs", "b1"]]),
          }),
        },
        loadCodeCoverageConfig: () => ({ components: [{ name: "rsvc", sourceRoots: ["svc/src"], collectors: [collector] }] }),
        makeScope: () => () => ({ component: { name: "rsvc" } }),
        RUST_SNAPSHOT_NAMES: /^[A-Za-z0-9._-]+\.profraw$/,
        RustProfileMismatchError: FakeMismatch,
        findLlvmTools: async (o: any) => {
          calls.tools.push(o);
          return { profdata: "/t/llvm-profdata", cov: "/t/llvm-cov" };
        },
        rustProfrawToLcov: async (profraws: string[], binary: string, workDir: string, o: any) => {
          calls.convert.push({ profraws, binary, workDir, o, binaryExisted: fs.existsSync(binary), workDirExisted: fs.existsSync(workDir) });
          return "SF:/build/svc/src/main.rs\nDA:3,1\nend_of_record\n";
        },
        parseLcov: (text: string, resolve: (p: string) => string | null) => {
          const m = new Map();
          const r = resolve("/build/svc/src/main.rs");
          calls.lcovResolve.push(r);
          if (r && /main\.rs/.test(text)) m.set(r, {});
          return m;
        },
        buildEvidence: () => ({ units: [{ componentName: "rsvc", functionId: "f-rs", bodyHash: "h", executableRelLines: [3, 4], coveredRelLines: [3] }] }),
        dockerCopyOut: async (container: string, from: string, to: string) => {
          calls.copy.push({ container, from, to });
          if (from.endsWith("/.")) fs.writeFileSync(path.join(to, "svc-1-2.profraw"), "p");
          else fs.writeFileSync(to, "bin");
        },
        ...over,
      });
      return { lib, calls };
    };
    const deferred = { type: "rust-llvm-cov", mode: "deferred", profileDir: ".testchimp/rust", binary: "target/debug/svc" };
    const run = async (lib: any, extra: any = {}) => {
      const posts: [string, any][] = [];
      const logs: string[] = [];
      const r = await runCollect({ batchId: "b" }, { lib, post: async (p, b) => void posts.push([p, b]), log: (l) => logs.push(l), now: () => 7, cwd: "/project", ...extra });
      return { r, posts, logs };
    };

    it("collect: rust deferred uploads", async () => {
      const root = mkRepo({ ".testchimp/rust/svc-1-2.profraw": "p", ".testchimp/rust/notes.txt": "x", "target/debug/svc": "bin" });
      const { lib, calls } = rustLib(root, deferred);
      const { r, posts } = await run(lib, { env: { PATH: "/bin" } });
      assert.deepEqual(r, [{ component: "rsvc", status: "CODE_COLLECTOR_OK", functions: 1 }]);
      // The llvm tools are resolved by the CLI from the project directory and handed to the conversion.
      assert.equal(calls.tools.length, 1);
      assert.equal(calls.tools[0].cwd, "/project");
      assert.deepEqual(calls.tools[0].env, { PATH: "/bin" });
      assert.equal(calls.convert.length, 1);
      const c = calls.convert[0];
      assert.deepEqual(c.profraws, [path.join(root, ".testchimp/rust/svc-1-2.profraw")]);
      assert.equal(c.binary, path.join(root, "target/debug/svc"));
      assert.deepEqual(c.o.tools, { profdata: "/t/llvm-profdata", cov: "/t/llvm-cov" });
      assert.ok(path.isAbsolute(c.workDir) && c.workDirExisted, c.workDir);
      assert.equal(fs.existsSync(c.workDir), false, "the temp dir is removed afterwards");
      assert.equal(calls.lcovResolve[0], "svc/src/main.rs");
      const ev = posts.filter((x) => x[0] === FUNCTION_EVIDENCE_PATH);
      assert.equal(ev.length, 1);
      assert.equal(ev[0][1].evidence[0].side, "CODE_SIDE_SERVER");
      const close = posts.find((x) => x[0] === BATCH_CLOSE_PATH)!;
      assert.deepEqual(close[1].collectors[0], { componentName: "rsvc", collectorType: "rust-llvm-cov", status: "CODE_COLLECTOR_OK", buildSha: "c".repeat(40) });
    });

    it("copies the profile dir and the binary out of the container", async () => {
      const root = mkRepo({});
      const { lib, calls } = rustLib(root, { ...deferred, binary: undefined, container: "compose:api", containerBinaryPath: "/app/svc", containerProfileDir: "/prof/" });
      const { r } = await run(lib);
      assert.equal(r[0].status, "CODE_COLLECTOR_OK");
      assert.deepEqual(calls.copy.map((x: any) => [x.container, x.from]), [["compose:api", "/prof/."], ["compose:api", "/app/svc"]]);
      const c = calls.convert[0];
      assert.ok(path.isAbsolute(c.binary) && c.binaryExisted);
      assert.equal(c.profraws.length, 1);
      assert.ok(path.isAbsolute(c.profraws[0]) && c.profraws[0].endsWith("svc-1-2.profraw"));
      assert.equal(fs.existsSync(path.dirname(c.binary)), false, "the copied binary is removed with the temp dir");
    });

    it("collect: rust deferred no profraw is NOT_COLLECTED", async () => {
      for (const files of [{ ".testchimp/rust/notes.txt": "x", "target/debug/svc": "bin" }, { "target/debug/svc": "bin" }] as Record<string, string>[]) {
        const root = mkRepo(files);
        const { lib, calls } = rustLib(root, deferred);
        const { r, posts, logs } = await run(lib);
        assert.deepEqual(r, [{ component: "rsvc", status: "CODE_COLLECTOR_NOT_COLLECTED", functions: 0 }]);
        assert.ok(
          logs.includes("rsvc: no .profraw files in .testchimp/rust. The server must exit cleanly (graceful shutdown, not SIGKILL) and LLVM_PROFILE_FILE must point into that folder."),
          JSON.stringify(logs),
        );
        assert.equal(calls.convert.length, 0);
        assert.equal(posts.filter((x) => x[0] === FUNCTION_EVIDENCE_PATH).length, 0);
        assert.equal(posts.find((x) => x[0] === BATCH_CLOSE_PATH)![1].collectors[0].status, "CODE_COLLECTOR_NOT_COLLECTED");
      }
    });

    it("is NOT_COLLECTED with the same message when the container has no profile dir", async () => {
      const root = mkRepo({});
      const { lib } = rustLib(root, { ...deferred, container: "api", containerBinaryPath: "/app/svc", containerProfileDir: "/prof" }, { dockerCopyOut: async () => { throw new Error("Error: No such container:path"); } });
      const { r, logs } = await run(lib);
      assert.equal(r[0].status, "CODE_COLLECTOR_NOT_COLLECTED");
      assert.ok(logs.includes("rsvc: no .profraw files in /prof (container api). The server must exit cleanly (graceful shutdown, not SIGKILL) and LLVM_PROFILE_FILE must point into that folder."), JSON.stringify(logs));
    });

    it("passes an absolute path to llvm for a profile file whose name starts with a dash", async () => {
      const root = mkRepo({ ".testchimp/rust/-weird-1.profraw": "p", ".testchimp/rust/a-1.profraw": "p", "target/debug/svc": "bin" });
      const { lib, calls } = rustLib(root, deferred);
      const { r } = await run(lib);
      assert.equal(r[0].status, "CODE_COLLECTOR_OK");
      assert.ok(calls.convert[0].profraws.length === 2 && calls.convert[0].profraws.every((p: string) => path.isAbsolute(p)), JSON.stringify(calls.convert[0].profraws));
      assert.ok(calls.convert[0].profraws.some((p: string) => path.basename(p) === "-weird-1.profraw"));
    });

    it("reports a binary that does not exist as NOT_COLLECTED, without converting", async () => {
      const root = mkRepo({ ".testchimp/rust/a-1.profraw": "p" });
      const { lib, calls } = rustLib(root, deferred);
      const { r, logs } = await run(lib);
      assert.equal(r[0].status, "CODE_COLLECTOR_NOT_COLLECTED");
      assert.ok(logs.some((l) => /binary target\/debug\/svc does not exist; build it with -C instrument-coverage/.test(l)), JSON.stringify(logs));
      assert.equal(calls.convert.length, 0);
    });

    it("explains each profile mismatch cause with its own message, never as zero coverage", async () => {
      const expected: Record<string, RegExp> = {
        "binary-mismatch": /the binary does not match the running server \(rebuild, or point "binary"\/"containerBinaryPath" at the binary that is running\)/,
        "version-mismatch": /different rustc than the one that built the binary.*llvm said: raw profile version mismatch/,
        "not-instrumented": /not built with -C instrument-coverage.*llvm said: no coverage data found/,
        "no-profile": /found no usable profile to merge.*llvm said: no profile can be merged/,
        other: /llvm could not read the coverage profile\. llvm said: boom/,
      };
      const text: Record<string, string> = {
        "binary-mismatch": "Missing binary ID",
        "version-mismatch": "raw profile version mismatch",
        "not-instrumented": "no coverage data found",
        "no-profile": "no profile can be merged",
        other: "boom",
      };
      const seen = new Set<string>();
      for (const cause of Object.keys(expected)) {
        const root = mkRepo({ ".testchimp/rust/a-1.profraw": "p", "target/debug/svc": "bin" });
        const { lib } = rustLib(root, deferred, { rustProfrawToLcov: async () => { throw new FakeMismatch(cause, text[cause]); } });
        const { r, posts, logs } = await run(lib);
        assert.equal(r[0].status, "CODE_COLLECTOR_NOT_COLLECTED", cause);
        assert.equal(posts.filter((x) => x[0] === FUNCTION_EVIDENCE_PATH).length, 0);
        const line = logs.find((l) => l.startsWith("rsvc: could not collect"));
        assert.ok(line && expected[cause].test(line), `${cause}: ${line}`);
        seen.add(line!);
      }
      assert.equal(seen.size, 5, "five distinct messages");
    });

    it("errors clearly when only one of LLVM_PROFDATA and LLVM_COV is set", async () => {
      for (const env of [{ LLVM_PROFDATA: "/x/llvm-profdata" }, { LLVM_COV: "/x/llvm-cov" }]) {
        const root = mkRepo({ ".testchimp/rust/a-1.profraw": "p", "target/debug/svc": "bin" });
        const { lib, calls } = rustLib(root, deferred);
        const { r, logs } = await run(lib, { env });
        assert.equal(r[0].status, "CODE_COLLECTOR_NOT_COLLECTED");
        assert.ok(logs.some((l) => /set both LLVM_PROFDATA and LLVM_COV/.test(l)), JSON.stringify(logs));
        assert.equal(calls.convert.length, 0);
      }
    });

    it("says to upgrade the library when it has no rust support", async () => {
      const root = mkRepo({ ".testchimp/rust/a-1.profraw": "p", "target/debug/svc": "bin" });
      const { lib } = rustLib(root, deferred, { findLlvmTools: undefined });
      const { r, logs } = await run(lib);
      assert.equal(r[0].status, "CODE_COLLECTOR_NOT_COLLECTED");
      assert.ok(logs.some((l) => /too old for rust-llvm-cov; upgrade to >= 0\.3\.0/.test(l)), JSON.stringify(logs));
    });

    it("does not collect live rust-llvm-cov (the reporter does)", async () => {
      const root = mkRepo({});
      const { lib } = rustLib(root, { type: "rust-llvm-cov", mode: "live", endpoint: "127.0.0.1:7777", binary: "target/debug/svc" });
      const { r } = await run(lib);
      assert.deepEqual(r, []);
    });
  });

  describe("report path resolver (rust build paths)", () => {
    const files = new Set(["api/src/main.rs", "api/src/db/mod.rs", "svc/src/lib.rs", "other/src/main.rs"]);
    const lib = { normalizeSourcePath: () => null };
    it("matches a build-machine path by its src suffix under a root that is the parent of src", () => {
      const resolve = makePathResolver(lib, "/repo", ["api"], files);
      assert.equal(resolve("/app/src/main.rs"), "api/src/main.rs");
      assert.equal(resolve("/home/ci/build/api/src/db/mod.rs"), "api/src/db/mod.rs");
    });
    it("matches when the source root is itself the src directory", () => {
      const resolve = makePathResolver(lib, "/repo", ["api/src"], files);
      assert.equal(resolve("/app/src/main.rs"), "api/src/main.rs");
      assert.equal(resolve("/app/src/db/mod.rs"), "api/src/db/mod.rs");
    });
    it("does not match by a bare file name or a path with no suffix under the roots", () => {
      const resolve = makePathResolver(lib, "/repo", ["api/src"], files);
      assert.equal(resolve("/elsewhere/lib.rs"), null);
      assert.equal(resolve("/app/src/missing.rs"), null);
    });
  });
});
