/**
 * `testchimp coverage doctor`: checks .testchimp/coverage.json against what is actually reachable, so a
 * misconfigured collector is found before a test run rather than as "not collected" afterwards.
 * Probes are injected so the checks are testable without servers.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadScanner } from "./scanner.js";
import { coveragePySigterm, type SigtermCheck } from "./pythonSigterm.js";
import { llvmEnvPairError, requireRustLib, stageRustBinary, stageRustProfiles, rustProfilesToLcov, type RustTools } from "./rust.js";

export interface DoctorComponent {
  name: string;
  sourceRoots: string[];
  pathMap?: Record<string, string>;
  collectors?: any[];
  testReports?: any[];
  edgeRuntime?: boolean;
}

export type JacocoMatchResult =
  | { status: "ok" }
  | { status: "stale"; message: string }
  | { status: "error"; message: string }
  | { status: "skip"; message: string };

export type NodeInspectorPathResult =
  | { status: "ok"; message: string }
  | { status: "error"; message: string }
  | { status: "warn"; message: string }
  | { status: "skip"; message: string };

export interface DoctorProbes {
  /** Resolves true when `GET http://<endpoint>/json/version` answers. */
  inspectorReachable(endpoint: string): Promise<boolean>;
  tcpReachable(endpoint: string): Promise<boolean>;
  dirExists(p: string): boolean;
  hasCommand(cmd: string, args?: string[]): Promise<boolean>;
  /**
   * Optional: non-destructively sample loaded scripts from a live Node inspector and check that at least one
   * server script resolves (via sourceMaps + pathMap + normalizeSourcePath) under `sourceRoots`.
   */
  nodeInspectorPathsMatch?(
    endpoint: string,
    opts: {
      repoRoot: string;
      sourceRoots: string[];
      pathMap?: Record<string, string>;
      sourceMaps?: { from?: string; dir?: string };
    },
  ): Promise<NodeInspectorPathResult>;
  /**
   * Optional: dump JaCoCo (no reset) and report against `classesDir` or extracted container classes.
   * Catches Docker/image vs host `build/classes` skew that mere "dir exists" misses.
   */
  jacocoClassesMatch?(
    endpoint: string,
    classesDirs: string | string[],
    sourceRoots: string[],
    container?: { selector: string; classesPath: string; includeJars?: string[]; repoRoot: string },
  ): Promise<JacocoMatchResult>;
  /** Optional: check whether a Docker container selector (`name` or `compose:<svc>`) is running. */
  containerRunning?(selector: string, repoRoot: string): Promise<{ running: boolean; id?: string; error?: string }>;
  /** Optional: check whether a command exists inside a running container (`docker exec <id> <cmd> ...`). */
  containerHasCommand?(selector: string, repoRoot: string, cmd: string, args?: string[]): Promise<boolean>;
  /** Optional (go-cover live): the cover helper's status (`GET /testchimp/cover/status`); rejects when unreachable. Absent when the library predates go-cover. */
  helperStatus?(endpoint: string): Promise<{ ready: boolean; detail: string }>;
  /** Optional (go-cover): true when a `go.mod` is at, under or above one of the component's source roots. */
  goModExists?(repoRoot: string, sourceRoots: string[]): boolean;
  /** Whether the coverage.py config writes data when the server is stopped with SIGTERM. */
  coveragePySigterm?(repoRoot: string, sourceRoots: string[]): SigtermCheck;
  /** Optional (go-cover deferred): names of the files in the host cover dir (empty when it is missing). */
  goCoverFiles?(repoRoot: string, coverDir: string): string[];
  /** The process environment the Rust checks read (`LLVM_PROFDATA`, `LLVM_COV`). Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Optional (rust-llvm-cov): the llvm tools as the collector will resolve them from the project directory; rejects with the rustup message. Absent when the library predates rust-llvm-cov. */
  llvmTools?(repoRoot: string): Promise<{ profdata: string; cov: string }>;
  /** Optional (rust-llvm-cov): true when a file exists on the host. */
  fileExists?(p: string): boolean;
  /** Optional (rust-llvm-cov): true when `containerPath` exists in the running container. */
  containerPathExists?(selector: string, repoRoot: string, containerPath: string): Promise<boolean>;
  /** Optional: true when a source root contains at least one source file the scanner can inventory. */
  sourceRootHasFiles?(repoRoot: string, sourceRoot: string): boolean;
  /**
   * Optional (rust-llvm-cov): the smoke check. Converts the current profile (deferred: the `*.profraw` files of the
   * profile dir; live: a read-only helper snapshot) with `--check-binary-ids`. `none` means there is no profile yet,
   * `skip` that it could not be checked, `error` carries the per-cause message.
   */
  rustProfileCheck?(k: any, repoRoot: string, tools: { profdata: string; cov: string }): Promise<{ status: "ok" | "none" | "skip" | "error"; message: string }>;
}

export type Severity = "ok" | "warn" | "error";
export interface DoctorFinding { component: string; collector: string; severity: Severity; message: string }

function mergePathMaps(a?: Record<string, string>, b?: Record<string, string>): Record<string, string> | undefined {
  if (!a && !b) return undefined;
  return { ...(a ?? {}), ...(b ?? {}) };
}

export async function runDoctor(components: DoctorComponent[], repoRoot: string, probes: DoctorProbes): Promise<DoctorFinding[]> {
  const out: DoctorFinding[] = [];
  const add = (component: string, collector: string, severity: Severity, message: string) => out.push({ component, collector, severity, message });
  for (const c of components) {
    const collectors = c.collectors ?? [];
    const reports = c.testReports ?? [];
    if (reports.length && probes.sourceRootHasFiles) {
      for (const root of c.sourceRoots ?? []) {
        if (!probes.sourceRootHasFiles(repoRoot, root)) {
          add(c.name, "test-report", "warn", `source root ${root} produced no source files, so a unit report cannot join functions there`);
        }
      }
    }
    if (!collectors.length) {
      if (reports.length) {
        add(c.name, "test-report", "ok", "unit and integration coverage comes from testReports; no E2E collector is required for that layer");
      } else {
        add(c.name, "-", c.edgeRuntime ? "ok" : "warn", c.edgeRuntime ? "edge runtime: functions are reported NOT_INSTRUMENTED" : "no collector configured: changed functions here will show NOT_INSTRUMENTED");
      }
    }
    for (const k of collectors) {
      if (k.type !== "browser" && k.buildSha?.from === "meta") {
        add(c.name, String(k.type), "error", 'buildSha {"from":"meta"} only works for browser collectors; use "head", "env" or "url" for a server');
      }
      const pathMap = mergePathMaps(c.pathMap, k.pathMap);
      switch (k.type) {
        case "browser":
          add(c.name, "browser", "ok", "collected by the Playwright reporter (Chromium only); needs source maps or unbundled sources");
          break;
        case "node-inspector":
          if (!Array.isArray(k.endpoints) || !k.endpoints.length) {
            add(c.name, "node-inspector", "error", 'node-inspector needs "endpoints" (e.g. ["127.0.0.1:9229"])');
            break;
          }
          for (const e of k.endpoints as string[]) {
            const ok = await probes.inspectorReachable(e);
            const dns = !/^(\d{1,3}(\.\d{1,3}){3}|localhost|\[.*\]):/i.test(e);
            add(
              c.name,
              "node-inspector",
              ok ? "ok" : "error",
              ok
                ? `inspector reachable at ${e}`
                : `no inspector at ${e}: start the server with node --inspect=${e} (in Docker: --inspect=0.0.0.0:9229 inside the container and publish -p 127.0.0.1:9229:9229)${dns ? "; Node rejects inspector requests addressed by a DNS name, use an IP address" : ""}`,
            );
            if (ok && probes.nodeInspectorPathsMatch) {
              const res = await probes.nodeInspectorPathsMatch(e, {
                repoRoot,
                sourceRoots: c.sourceRoots ?? [],
                pathMap,
                sourceMaps: k.sourceMaps,
              });
              if (res.status === "ok") add(c.name, "node-inspector", "ok", res.message);
              else if (res.status === "warn") add(c.name, "node-inspector", "warn", res.message);
              else if (res.status === "error") add(c.name, "node-inspector", "error", res.message);
            }
          }
          break;
        case "jacoco-tcp": {
          const hasContainer = !!(k.container && k.containerClassesPath);
          const classesDirsCfg: string[] = Array.isArray(k.classesDirs) ? k.classesDirs.filter((d: unknown) => typeof d === "string" && d) : [];
          if (!k.endpoint || (!k.classesDir && !classesDirsCfg.length && !hasContainer)) {
            add(c.name, "jacoco-tcp", "error", 'jacoco-tcp needs "endpoint" and either "classesDir", "classesDirs" or ("container" + "containerClassesPath")');
            break;
          }
          const ok = await probes.tcpReachable(k.endpoint);
          add(
            c.name,
            "jacoco-tcp",
            ok ? "ok" : "error",
            ok
              ? `JaCoCo agent reachable at ${k.endpoint}`
              : `no JaCoCo agent at ${k.endpoint}: run the JVM with -javaagent:jacocoagent.jar=output=tcpserver,address=127.0.0.1,port=... (in Docker: address=0.0.0.0 inside container and publish 127.0.0.1:hostPort:containerPort)`,
          );
          let hasClasses = false;
          let classesResolved = "";
          let classDirsToCheck: string[] = [];
          if (hasContainer) {
            if (probes.containerRunning) {
              const cr = await probes.containerRunning(k.container, repoRoot);
              add(
                c.name,
                "jacoco-tcp",
                cr.running ? "ok" : "error",
                cr.running ? `container ${k.container} is running` : `container ${k.container} is not running (${cr.error ?? "start the stack first"})`,
              );
              hasClasses = cr.running;
            } else {
              hasClasses = true;
            }
          } else if (classesDirsCfg.length) {
            // A missing entry is fine while another exists (a Kotlin-only module has no build/classes/java/main).
            // Same wording as the Playwright reporter's log line and error.
            const wanted: string[] = [...new Set([...(k.classesDir ? [k.classesDir as string] : []), ...classesDirsCfg])];
            const present = wanted.filter((d) => probes.dirExists(path.resolve(repoRoot, d)));
            const missing = wanted.filter((d) => !present.includes(d));
            hasClasses = present.length > 0;
            classDirsToCheck = present.map((d) => path.resolve(repoRoot, d));
            if (!hasClasses) {
              add(c.name, "jacoco-tcp", "error", `none of the configured class dirs exists (${wanted.join(", ")}); build before the run`);
            } else if (missing.length) {
              add(c.name, "jacoco-tcp", "warn", `skipped class dirs that do not exist: ${missing.join(", ")}`);
            } else {
              add(c.name, "jacoco-tcp", "ok", `class dirs exist (${wanted.join(", ")})`);
            }
          } else if (k.classesDir) {
            classesResolved = path.resolve(repoRoot, k.classesDir);
            hasClasses = probes.dirExists(classesResolved);
            add(c.name, "jacoco-tcp", hasClasses ? "ok" : "error", hasClasses ? `classesDir ${k.classesDir} exists` : `classesDir ${k.classesDir} not found: build the project first`);
          }
          if (ok && hasClasses && probes.jacocoClassesMatch) {
            const roots = (c.sourceRoots ?? []).map((r) => path.resolve(repoRoot, r));
            const match = await probes.jacocoClassesMatch(
              k.endpoint,
              classDirsToCheck.length ? classDirsToCheck : classesResolved ? [classesResolved] : [],
              roots,
              hasContainer
                ? {
                    selector: k.container,
                    classesPath: k.containerClassesPath,
                    includeJars: k.containerIncludeJars,
                    repoRoot,
                  }
                : undefined,
            );
            if (match.status === "stale") {
              add(
                c.name,
                "jacoco-tcp",
                "error",
                `${match.message}. classesDir or classesDirs must be the bytecode the agent instrumented (for Docker SUTs: configure "container" + "containerClassesPath": "/app/app.jar", or mount the image build output; host build/classes alone is often stale).`,
              );
            } else if (match.status === "error") {
              add(c.name, "jacoco-tcp", "error", match.message);
            } else if (match.status === "ok") {
              add(
                c.name,
                "jacoco-tcp",
                "ok",
                hasContainer
                  ? `container bytecode (${k.container}:${k.containerClassesPath}) matches the running agent at ${k.endpoint}`
                  : `${classesDirsCfg.length ? "class dirs match" : "classesDir matches"} the running agent at ${k.endpoint}`,
              );
            } else if (match.status === "skip") {
              add(c.name, "jacoco-tcp", "warn", match.message);
            }
          }
          break;
        }
        case "dotnet-coverage": {
          const mode: "live" | "deferred" = k.mode === "deferred" ? "deferred" : "live";
          if (mode === "deferred") {
            if (!k.reportPath) {
              add(c.name, "dotnet-coverage", "error", 'dotnet-coverage mode "deferred" needs "reportPath"');
              break;
            }
            const parentDir = path.dirname(path.resolve(repoRoot, k.reportPath));
            const exists = probes.dirExists(parentDir);
            add(
              c.name,
              "dotnet-coverage",
              exists ? "ok" : "warn",
              exists
                ? `deferred Cobertura output dir ${path.relative(repoRoot, parentDir) || "."} exists; run \`testchimp coverage collect --batch <id>\` after the server stops`
                : `deferred Cobertura parent dir for ${k.reportPath} does not exist yet (bind-mount it into the .NET container before starting)`,
            );
            break;
          }
          if (!k.sessionId) {
            add(c.name, "dotnet-coverage", "error", 'dotnet-coverage mode "live" needs "sessionId"');
            break;
          }
          if (k.container) {
            if (probes.containerRunning) {
              const cr = await probes.containerRunning(k.container, repoRoot);
              if (!cr.running) {
                add(c.name, "dotnet-coverage", "error", `container ${k.container} is not running (${cr.error ?? "start the stack first"})`);
                break;
              }
            }
            const hasInContainer = probes.containerHasCommand
              ? await probes.containerHasCommand(k.container, repoRoot, "dotnet-coverage", ["--version"])
              : true;
            add(
              c.name,
              "dotnet-coverage",
              hasInContainer ? "ok" : "error",
              hasInContainer
                ? `dotnet-coverage found in container ${k.container}`
                : `dotnet-coverage not installed inside container ${k.container}: install with dotnet tool install --tool-path /tools dotnet-coverage and add to PATH`,
            );
          } else {
            const has = await probes.hasCommand("dotnet-coverage");
            add(c.name, "dotnet-coverage", has ? "warn" : "error", has ? "dotnet-coverage found (experimental, not verified against a live server)" : "dotnet-coverage tool not installed: dotnet tool install -g dotnet-coverage");
          }
          break;
        }
        case "coverage-py": {
          if (!k.dataDir) {
            add(c.name, "coverage-py", "error", 'coverage-py needs "dataDir"');
            break;
          }
          if (k.container && k.containerDataDir) {
            if (probes.containerRunning) {
              const cr = await probes.containerRunning(k.container, repoRoot);
              if (!cr.running) {
                add(c.name, "coverage-py", "error", `container ${k.container} is not running (${cr.error ?? "start the stack first"})`);
                break;
              }
            }
            const hasInContainer = probes.containerHasCommand
              ? await probes.containerHasCommand(k.container, repoRoot, "python3", ["-m", "coverage", "--version"])
              : true;
            add(
              c.name,
              "coverage-py",
              hasInContainer ? "ok" : "error",
              hasInContainer
                ? `coverage.py found inside container ${k.container}; run \`testchimp coverage collect --batch <id>\` after the server stops`
                : `coverage.py not installed inside container ${k.container}: pip install coverage`,
            );
            if (!pathMap || !Object.keys(pathMap).length) {
              add(c.name, "coverage-py", "warn", `containerized coverage-py has no "pathMap": add e.g. {"/app": "${(c.sourceRoots ?? [""])[0]}"} so container paths map to repo files`);
            }
          } else {
            const has = await probes.hasCommand("python3", ["-m", "coverage"]);
            add(c.name, "coverage-py", has ? "ok" : "error", has ? "coverage.py found; run `testchimp coverage collect` after the server stops" : "coverage.py not installed for python3: pip install coverage");
          }
          const sigterm = probes.coveragePySigterm?.(repoRoot, c.sourceRoots ?? []);
          if (sigterm && !sigterm.ok) {
            add(c.name, "coverage-py", "warn", `coverage.py needs "sigterm = true" under [run] (${sigterm.detail}): without it a server stopped with SIGTERM writes no data, or only part of it, and that part is uploaded as complete. Ignore this if your server's rc file sets it elsewhere (--rcfile)`);
          }
          break;
        }
        case "go-cover": {
          const mode: "live" | "deferred" = k.mode === "deferred" ? "deferred" : "live";
          if (probes.goModExists && !probes.goModExists(repoRoot, c.sourceRoots ?? [])) {
            add(c.name, "go-cover", "error", `no go.mod found under the source roots [${(c.sourceRoots ?? []).join(", ")}]: the Go module path is how profile paths map to repo files, so add the component's real source roots`);
          }
          if (mode === "deferred") {
            if (!k.coverDir) {
              add(c.name, "go-cover", "error", 'go-cover mode "deferred" needs "coverDir"');
              break;
            }
            if (k.container && k.containerCoverDir && probes.containerRunning) {
              const cr = await probes.containerRunning(k.container, repoRoot);
              add(
                c.name,
                "go-cover",
                cr.running ? "ok" : "error",
                cr.running ? `container ${k.container} is running` : `container ${k.container} is not running (${cr.error ?? "start the stack first"})`,
              );
            }
            const hasGo = await probes.hasCommand("go", ["version"]);
            add(
              c.name,
              "go-cover",
              hasGo ? "ok" : "error",
              hasGo ? "go toolchain found (needed for go tool covdata)" : "go toolchain not found: go tool covdata converts the coverage data, so install Go (1.20 or newer) on the machine that runs `testchimp coverage collect`",
            );
            if (!k.container && probes.goCoverFiles) {
              const files = probes.goCoverFiles(repoRoot, k.coverDir);
              if (files.some((f) => /^covmeta\./.test(f)) && !files.some((f) => /^covcounters\./.test(f))) {
                add(
                  c.name,
                  "go-cover",
                  "warn",
                  `${k.coverDir} has covmeta files but no covcounters files: the Go server was killed (SIGKILL) before it exited cleanly, so nothing would be collected. Handle SIGTERM and return from main, then run the tests again`,
                );
              }
            }
            add(
              c.name,
              "go-cover",
              "warn",
              "the Go server writes its coverage only on a clean exit: handle SIGTERM and return from main, and set GOCOVERDIR to the cover dir. With Playwright's webServer add gracefulShutdown: { signal: 'SIGTERM', timeout: 3000 }; then run `testchimp coverage collect --batch <id>`",
            );
            break;
          }
          if (!k.endpoint) {
            add(c.name, "go-cover", "error", 'go-cover mode "live" needs "endpoint"');
            break;
          }
          if (!probes.helperStatus) {
            add(c.name, "go-cover", "error", "@testchimp/code-coverage is too old (or missing) for go-cover: install or upgrade to >= 0.2.0");
            break;
          }
          try {
            const st = await probes.helperStatus(k.endpoint);
            if (st.ready) {
              add(c.name, "go-cover", "ok", `cover helper ready at ${k.endpoint}: ${st.detail}`);
            } else {
              add(c.name, "go-cover", "error", `cover helper at ${k.endpoint} is not ready: ${st.detail}`);
            }
            const mode = /covermode=(?!atomic\b)([A-Za-z0-9_()]+)/i.exec(st.detail ?? "");
            if (mode) {
              add(c.name, "go-cover", "warn", `the binary reports covermode ${mode[1]}: live mode needs -covermode=atomic, because the helper cannot reset counters in any other mode. Rebuild with go build -cover -covermode=atomic -coverpkg=<module>/...`);
            }
            add(c.name, "go-cover", "warn", "live mode resets the counters at the start of a batch, which also zeroes init() and server startup code: those never count as covered for the batch");
          } catch (e) {
            add(
              c.name,
              "go-cover",
              "error",
              `no cover helper at ${k.endpoint} (${(e as Error).message}): import github.com/TestChimp/testchimp-go-cover in the server, build with -cover -covermode=atomic, and start it with TESTCHIMP_COVER_ADDR=${k.endpoint} (in Docker bind 0.0.0.0, set TESTCHIMP_COVER_ALLOW_NONLOOPBACK=1 and publish 127.0.0.1:<port>)`,
            );
          }
          break;
        }
        case "rust-llvm-cov": {
          const mode: "live" | "deferred" = k.mode === "deferred" ? "deferred" : "live";
          const hasContainer = !!(k.container && k.containerBinaryPath);
          if (mode === "deferred" && !k.profileDir) {
            add(c.name, "rust-llvm-cov", "error", 'rust-llvm-cov mode "deferred" needs "profileDir"');
            break;
          }
          if (mode === "live" && !k.endpoint) {
            add(c.name, "rust-llvm-cov", "error", 'rust-llvm-cov mode "live" needs "endpoint"');
            break;
          }
          if (!k.binary && !hasContainer) {
            add(c.name, "rust-llvm-cov", "error", 'rust-llvm-cov needs "binary", or "container" together with "containerBinaryPath"');
            break;
          }
          // The llvm tools: both overrides or neither, then whatever the toolchain that rustc resolves from the project provides.
          let tools: { profdata: string; cov: string } | null = null;
          const pairError = llvmEnvPairError(probes.env ?? process.env);
          if (pairError) {
            add(c.name, "rust-llvm-cov", "error", pairError);
          } else if (!probes.llvmTools) {
            add(c.name, "rust-llvm-cov", "error", "@testchimp/code-coverage is too old (or missing) for rust-llvm-cov: install or upgrade to >= 0.3.0");
          } else {
            try {
              tools = await probes.llvmTools(repoRoot);
              add(c.name, "rust-llvm-cov", "ok", `llvm tools found (${tools.cov}); they must come from the toolchain that built the binary`);
            } catch (e) {
              add(c.name, "rust-llvm-cov", "error", (e as Error).message);
            }
          }
          // The binary: on the host, or in the running container.
          let binaryOk = false;
          if (hasContainer) {
            const cr = probes.containerRunning ? await probes.containerRunning(k.container, repoRoot) : { running: true as boolean, error: undefined as string | undefined };
            if (!cr.running) {
              add(c.name, "rust-llvm-cov", "error", `container ${k.container} is not running (${cr.error ?? "start the stack first"})`);
            } else {
              add(c.name, "rust-llvm-cov", "ok", `container ${k.container} is running`);
              const there = probes.containerPathExists ? await probes.containerPathExists(k.container, repoRoot, k.containerBinaryPath) : true;
              binaryOk = there;
              add(
                c.name,
                "rust-llvm-cov",
                there ? "ok" : "error",
                there
                  ? `binary ${k.containerBinaryPath} found in container ${k.container}`
                  : `binary ${k.containerBinaryPath} not found in container ${k.container}: point "containerBinaryPath" at the instrumented binary the container runs`,
              );
            }
          } else {
            const abs = path.resolve(repoRoot, k.binary);
            binaryOk = probes.fileExists ? probes.fileExists(abs) : true;
            add(
              c.name,
              "rust-llvm-cov",
              binaryOk ? "ok" : "error",
              binaryOk ? `binary ${k.binary} exists` : `binary ${k.binary} not found: build it with RUSTFLAGS="-C instrument-coverage" before the run`,
            );
          }
          if (mode === "deferred") {
            add(
              c.name,
              "rust-llvm-cov",
              "warn",
              "the Rust server writes its profile only when it exits cleanly (graceful shutdown; SIGKILL or an unhandled SIGTERM writes nothing), and LLVM_PROFILE_FILE must point into the profile dir (for example LLVM_PROFILE_FILE=<profileDir>/%p-%m.profraw). With Playwright's webServer add gracefulShutdown: { signal: 'SIGTERM', timeout: 3000 }; then run `testchimp coverage collect --batch <id>`",
            );
          } else if (!probes.helperStatus) {
            add(c.name, "rust-llvm-cov", "error", "@testchimp/code-coverage is too old (or missing) for rust-llvm-cov: install or upgrade to >= 0.3.0");
          } else {
            try {
              const st = await probes.helperStatus(k.endpoint);
              add(c.name, "rust-llvm-cov", st.ready ? "ok" : "error", st.ready ? `cover helper ready at ${k.endpoint}: ${st.detail}` : `cover helper at ${k.endpoint} is not ready: ${st.detail}`);
              add(c.name, "rust-llvm-cov", "warn", "live mode resets the counters at the start of a batch, which also zeroes startup code (main, runtime setup, initialisers): those never count as covered for the batch. Use deferred mode if startup code must count");
            } catch (e) {
              add(
                c.name,
                "rust-llvm-cov",
                "error",
                `no cover helper at ${k.endpoint} (${(e as Error).message}): add the testchimp-cover crate to the server, build with RUSTFLAGS="-C instrument-coverage", and start it with TESTCHIMP_COVER_ADDR=${k.endpoint} (in Docker bind 0.0.0.0, set TESTCHIMP_COVER_ALLOW_NONLOOPBACK=1 and publish 127.0.0.1:<port>)`,
              );
            }
          }
          // Smoke check: a profile that does not belong to the binary reads as zero coverage unless llvm checks the binary ids.
          if (tools && binaryOk && probes.rustProfileCheck) {
            const res = await probes.rustProfileCheck(k, repoRoot, tools);
            if (res.status === "ok") add(c.name, "rust-llvm-cov", "ok", res.message);
            else if (res.status === "error") add(c.name, "rust-llvm-cov", "error", res.message);
            else if (res.status === "skip") add(c.name, "rust-llvm-cov", "warn", res.message);
            else add(c.name, "rust-llvm-cov", "ok", res.message);
          }
          break;
        }
        default:
          add(c.name, String(k.type), "error", `unknown collector type ${k.type}`);
      }
    }
    checkTestReports(c.name, reports, c.sourceRoots ?? [], repoRoot, probes, add);
  }
  return out;
}

const TEST_REPORT_FORMATS = new Set(["jacoco-exec", "istanbul", "lcov", "coverage-py-json", "cobertura", "go-coverprofile"]);
const TEST_REPORT_LAYERS = new Set(["unit", "integration"]);

function checkTestReports(
  component: string,
  reports: any[],
  sourceRoots: string[],
  repoRoot: string,
  probes: DoctorProbes,
  add: (component: string, collector: string, severity: Severity, message: string) => void,
) {
  for (const [i, report] of reports.entries()) {
    const label = `testReports[${i}]`;
    const layers = Array.isArray(report?.layers) ? report.layers.map(String) : [];
    if (!layers.length || layers.some((layer: string) => !TEST_REPORT_LAYERS.has(layer))) {
      add(component, "test-report", "error", `${label} needs "layers" with "unit" and/or "integration"`);
    }
    const format = String(report?.format || "");
    if (!TEST_REPORT_FORMATS.has(format)) {
      add(component, "test-report", "error", `${label} "format" must be jacoco-exec, istanbul, lcov, coverage-py-json, cobertura or go-coverprofile`);
      continue;
    }
    if (typeof report.path !== "string" || !report.path.trim()) {
      add(component, "test-report", "error", `${label} needs "path"`);
    }
    if (report.baseDir != null) {
      if (typeof report.baseDir !== "string" || !report.baseDir.trim()) {
        add(component, "test-report", "error", `${label} "baseDir" must be a non-empty path`);
      } else {
        const base = path.resolve(repoRoot, report.baseDir);
        const exists = probes.dirExists(base);
        add(
          component,
          "test-report",
          exists ? "ok" : "error",
          exists ? `${label} baseDir ${report.baseDir} exists` : `${label} baseDir ${report.baseDir} does not exist`,
        );
      }
    }
    if (format === "jacoco-exec") {
      const dirs: string[] = Array.isArray(report.classesDirs) ? report.classesDirs.map(String) : [];
      if (!dirs.length) {
        add(component, "test-report", "error", `${label} jacoco-exec needs "classesDirs"`);
        continue;
      }
      const missing = dirs.filter((d) => !probes.dirExists(path.resolve(repoRoot, d)));
      if (missing.length === dirs.length) {
        add(component, "test-report", "error", `${label} none of the classesDirs exist: ${missing.join(", ")}. Build before the unit run.`);
      } else if (missing.length) {
        add(component, "test-report", "warn", `${label} skipped class dirs that do not exist: ${missing.join(", ")}`);
      } else {
        add(component, "test-report", "ok", `${label} classesDirs exist; report freshness is checked after the test run`);
      }
    } else if (typeof report.path === "string" && report.path.trim()) {
      if (format === "go-coverprofile" && !goModNear(repoRoot, sourceRoots)) {
        add(component, "test-report", "warn", `${label} go-coverprofile needs a go.mod so import paths can join the repo`);
      }
      if (format === "coverage-py-json" && /(^|\/)\.testchimp\/py(\/|$)/.test(String(report.path).replace(/\\/g, "/"))) {
        add(component, "test-report", "warn", `${label} Python unit reports should use a directory separate from the E2E coverage-py dir`);
      }
      add(component, "test-report", "ok", `${label} ${format} at ${report.path}; report freshness is checked after the test run`);
    }
  }
}

const SOURCE_FILE = /\.(java|kt|ts|tsx|js|jsx|mjs|cjs|py|cs|go|rs)$/;
const SKIP_DIR = new Set(["node_modules", ".git", "dist", "build", "coverage", "target", "vendor"]);

/** True when `sourceRoot` holds a source file. Walk is capped so doctor stays cheap on a large tree. */
export function sourceRootHasFiles(repoRoot: string, sourceRoot: string): boolean {
  const start = path.resolve(repoRoot, sourceRoot || ".");
  if (!fs.existsSync(start)) return false;
  const stack = [start];
  let seen = 0;
  while (stack.length && seen < 4000) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      seen++;
      if (entry.isDirectory()) {
        if (!SKIP_DIR.has(entry.name)) stack.push(path.join(dir, entry.name));
      } else if (SOURCE_FILE.test(entry.name)) {
        return true;
      }
    }
  }
  return false;
}

function underAnyRoot(repoRelPath: string, sourceRoots: string[]): boolean {
  if (!sourceRoots.length) return true;
  for (const r of sourceRoots) {
    const clean = r.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!clean) return true;
    if (repoRelPath === clean || repoRelPath.startsWith(clean + "/")) return true;
  }
  return false;
}

const GO_MOD_SKIP = new Set(["node_modules", "vendor", ".git", "testdata"]);

/** True when a go.mod sits in a source root, under it (depth-limited, skipping vendor and node_modules), or in a parent up to the repo root. */
function goModNear(repoRoot: string, sourceRoots: string[]): boolean {
  const root = path.resolve(repoRoot);
  const roots = sourceRoots.length ? sourceRoots : [""];
  const below = (dir: string, depth: number): boolean => {
    if (fs.existsSync(path.join(dir, "go.mod"))) return true;
    if (depth <= 0) return false;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    return entries.some((e) => e.isDirectory() && !GO_MOD_SKIP.has(e.name) && !e.name.startsWith(".") && below(path.join(dir, e.name), depth - 1));
  };
  for (const r of roots) {
    const start = path.resolve(root, r);
    if (below(start, 4)) return true;
    for (let d = path.dirname(start); d.startsWith(root) && d !== path.dirname(d); d = path.dirname(d)) {
      if (fs.existsSync(path.join(d, "go.mod"))) return true;
      if (d === root) break;
    }
  }
  return false;
}

/** `cwd` is the project (repo root): under npx the CLI sits in npx's cache, so the library is also looked up from there. */
export function realProbes(cwd: string = process.cwd(), packageName: string = "@testchimp/code-coverage"): DoctorProbes {
  const loadLib = async (): Promise<any | null> => {
    try {
      return await loadScanner(cwd, packageName);
    } catch {
      return null;
    }
  };

  return {
    async inspectorReachable(endpoint) {
      try {
        const r = await fetch(`http://${endpoint}/json/version`, { signal: AbortSignal.timeout(2000) });
        return r.ok;
      } catch {
        return false;
      }
    },
    async tcpReachable(endpoint) {
      const net = await import("node:net");
      const [host, port] = endpoint.includes(":") ? [endpoint.slice(0, endpoint.lastIndexOf(":")), endpoint.slice(endpoint.lastIndexOf(":") + 1)] : ["127.0.0.1", endpoint];
      return await new Promise<boolean>((resolve) => {
        const s = net.connect({ host, port: Number(port) });
        const done = (v: boolean) => { s.destroy(); resolve(v); };
        s.setTimeout(2000, () => done(false));
        s.once("connect", () => done(true));
        s.once("error", () => done(false));
      });
    },
    dirExists: (p) => fs.existsSync(p) && fs.statSync(p).isDirectory(),
    sourceRootHasFiles: (repoRoot, sourceRoot) => sourceRootHasFiles(repoRoot, sourceRoot),
    async helperStatus(endpoint) {
      const lib = await loadLib();
      if (!lib || typeof lib.helperStatus !== "function") throw new Error("@testchimp/code-coverage with go-cover or rust-llvm-cov support is not installed");
      const st = await lib.helperStatus(endpoint);
      return { ready: !!st.ready, detail: String(st.detail ?? "") };
    },
    goModExists: (repoRoot, sourceRoots) => goModNear(repoRoot, sourceRoots),
    coveragePySigterm: (repoRoot, sourceRoots) => coveragePySigterm(repoRoot, sourceRoots),
    goCoverFiles(repoRoot, coverDir) {
      try {
        return fs.readdirSync(path.resolve(repoRoot, coverDir));
      } catch {
        return [];
      }
    },
    env: process.env,
    fileExists: (p) => fs.existsSync(p) && fs.statSync(p).isFile(),
    async llvmTools(repoRoot) {
      const lib = await loadLib();
      if (!lib || typeof lib.findLlvmTools !== "function") throw new Error("@testchimp/code-coverage with rust-llvm-cov support is not installed: install or upgrade to >= 0.3.0");
      // From the project directory, so a rust-toolchain.toml is honoured.
      return await lib.findLlvmTools({ env: process.env, cwd: repoRoot });
    },
    async containerPathExists(selector, repoRoot, containerPath) {
      const lib = await loadLib();
      if (!lib || typeof lib.dockerCopyOut !== "function") return true;
      // `docker cp` works in images without a shell (distroless), unlike `docker exec test -e`.
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-rust-doctor-path-"));
      try {
        await lib.dockerCopyOut(selector, containerPath, path.join(tmp, "probe"), { cwd: repoRoot });
        return true;
      } catch {
        return false;
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    async rustProfileCheck(k, repoRoot, tools: RustTools) {
      const lib = await loadLib();
      try {
        requireRustLib(lib, !!(k.container && (k.containerBinaryPath || k.containerProfileDir)), ["rustProfrawToLcov"]);
      } catch (e) {
        return { status: "skip", message: (e as Error).message };
      }
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-rust-doctor-"));
      try {
        let profraws: string[];
        if (k.mode === "deferred") {
          profraws = (await stageRustProfiles(lib, repoRoot, k, tmp, () => {})).profraws;
          if (!profraws.length) return { status: "none", message: `no .profraw files in ${k.profileDir} yet: nothing to check until a run has written one (the server must exit cleanly)` };
        } else {
          // Read-only: the snapshot never resets the counters, so a running batch is not disturbed.
          if (typeof lib.helperSnapshot !== "function" || !lib.RUST_SNAPSHOT_NAMES) return { status: "skip", message: "upgrade @testchimp/code-coverage to check a live profile against the binary" };
          const dir = path.resolve(tmp, "snapshot");
          try {
            await lib.helperSnapshot(k.endpoint, dir, lib.RUST_SNAPSHOT_NAMES);
          } catch (e) {
            return { status: "skip", message: `could not take a snapshot from ${k.endpoint} to check against the binary (${(e as Error).message})` };
          }
          profraws = fs.readdirSync(dir).filter((f) => lib.RUST_SNAPSHOT_NAMES.test(f)).sort().map((f) => path.join(dir, f));
          if (!profraws.length) return { status: "none", message: `the helper at ${k.endpoint} returned no profile yet: nothing to check` };
        }
        const binary = await stageRustBinary(lib, repoRoot, k, tmp);
        await rustProfilesToLcov(lib, profraws, binary, tools, tmp);
        return { status: "ok", message: `the profile matches the binary (llvm --check-binary-ids passed)` };
      } catch (e) {
        return { status: "error", message: `the profile does not convert: ${((e as Error) ?? new Error(String(e))).message}` };
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
    async hasCommand(cmd, args = ["--version"]) {
      const { execFile } = await import("node:child_process");
      return await new Promise<boolean>((resolve) => execFile(cmd, args.length ? args.concat(args[0] === "-m" ? ["--version"] : []) : ["--version"], { timeout: 5000 }, (e) => resolve(!e)));
    },
    async containerRunning(selector, repoRoot) {
      const lib = await loadLib();
      if (lib && typeof lib.isContainerRunning === "function") {
        return await lib.isContainerRunning(selector, { cwd: repoRoot });
      }
      const { execFile } = await import("node:child_process");
      return await new Promise((resolve) => {
        execFile("docker", ["inspect", "-f", "{{.State.Running}}", selector], { cwd: repoRoot, timeout: 10_000 }, (err, stdout) => {
          if (err) resolve({ running: false, error: err.message });
          else resolve({ running: stdout.trim() === "true", id: selector });
        });
      });
    },
    async containerHasCommand(selector, repoRoot, cmd, args = ["--version"]) {
      const lib = await loadLib();
      let id = selector;
      if (lib && typeof lib.resolveContainer === "function") {
        try {
          id = await lib.resolveContainer(selector, { cwd: repoRoot });
        } catch {
          return false;
        }
      }
      const { execFile } = await import("node:child_process");
      return await new Promise<boolean>((resolve) => {
        execFile("docker", ["exec", id, cmd, ...args], { cwd: repoRoot, timeout: 8000 }, (err) => resolve(!err));
      });
    },
    async nodeInspectorPathsMatch(endpoint, opts) {
      const lib = await loadLib();
      if (!lib || typeof lib.probeNodeInspectorScripts !== "function" || typeof lib.normalizeSourcePath !== "function") {
        return { status: "skip", message: "install/upgrade @testchimp/code-coverage to verify Node inspector path & source-map resolution" };
      }
      try {
        const scripts: Array<{ url: string; source?: string }> = await lib.probeNodeInspectorScripts(endpoint);
        if (!scripts.length) {
          return { status: "warn", message: `inspector at ${endpoint} reported no loaded user scripts yet` };
        }
        const normalize = (raw: string): string | null => lib.normalizeSourcePath(raw, { repoRoot: opts.repoRoot, pathMap: opts.pathMap });
        const resolveLocalPath = (absMapPath: string): string | undefined => {
          const mappedRel = typeof lib.applyPathMap === "function" ? lib.applyPathMap(absMapPath, opts.pathMap) : normalize(absMapPath);
          if (mappedRel) {
            const cand = path.resolve(opts.repoRoot, mappedRel);
            if (fs.existsSync(cand)) return cand;
          }
          if (opts.sourceMaps?.from === "disk" && opts.sourceMaps.dir) {
            const base = path.resolve(opts.repoRoot, opts.sourceMaps.dir);
            const parts = absMapPath.replace(/\\/g, "/").split("/").filter(Boolean);
            for (let i = 0; i < parts.length; i++) {
              const cand = path.resolve(base, parts.slice(i).join("/"));
              if (cand.startsWith(base + path.sep) && fs.existsSync(cand)) return cand;
            }
          }
          return undefined;
        };
        const io = {
          readFile: (p: string) => {
            if (opts.sourceMaps?.from === "inline") return undefined;
            try { return fs.readFileSync(p, "utf8"); } catch { return undefined; }
          },
          resolveLocalPath,
        };
        let matched = 0;
        let sawUnmappedMapRef = false;
        const sampleUrls: string[] = [];
        for (const s of scripts) {
          if (sampleUrls.length < 3) sampleUrls.push(s.url);
          if (s.source && typeof lib.loadSourceMap === "function") {
            const ref = typeof lib.extractSourceMapRef === "function" ? lib.extractSourceMapRef(s.source) : null;
            const loaded = await lib.loadSourceMap(s.url, s.source, io);
            if (ref && !loaded) sawUnmappedMapRef = true;
            if (loaded?.json) {
              const sources: string[] = Array.isArray(loaded.json.sources) ? loaded.json.sources : [];
              const mapDir = path.posix.dirname(loaded.mapUrl.replace(/\\/g, "/").replace(/^file:\/\//, ""));
              for (const rawSrc of sources) {
                if (typeof rawSrc !== "string") continue;
                const resolved = rawSrc.startsWith("/") || /^[a-z]+:\/\//i.test(rawSrc) ? rawSrc : path.posix.resolve(mapDir, rawSrc);
                const norm = normalize(resolved);
                if (norm && underAnyRoot(norm, opts.sourceRoots)) {
                  matched++;
                  break;
                }
              }
              if (matched > 0) break;
            }
          }
          const direct = normalize(s.url);
          if (direct && underAnyRoot(direct, opts.sourceRoots) && fs.existsSync(path.resolve(opts.repoRoot, direct))) {
            matched++;
            break;
          }
        }
        if (matched > 0) {
          return { status: "ok", message: `inspector scripts at ${endpoint} resolve to sourceRoots` };
        }
        const hintMap = sawUnmappedMapRef
          ? 'external .js.map files could not be read on the host (use "inlineSourceMap": true in tsconfig, or set sourceMaps: {"from":"disk","dir":"..."})'
          : opts.pathMap
            ? `check "pathMap" and "sourceRoots"`
            : `add "pathMap" (e.g. {"/app": "${opts.sourceRoots[0] ?? "services/app"}"}) if the Node server runs inside Docker`;
        return {
          status: "error",
          message: `no loaded scripts at ${endpoint} (e.g. ${sampleUrls.join(", ")}) resolved under sourceRoots [${opts.sourceRoots.join(", ")}]: ${hintMap}`,
        };
      } catch (e) {
        return { status: "warn", message: `could not sample scripts at ${endpoint}: ${(e as Error).message}` };
      }
    },
    async jacocoClassesMatch(endpoint, classesDirs, sourceRoots, container) {
      const lib = await loadLib();
      if (!lib) {
        return {
          status: "skip",
          message: "install @testchimp/code-coverage to verify classes match the running JaCoCo agent",
        };
      }
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-jacoco-doctor-"));
      try {
        const jar =
          typeof lib.ensureJacocoCli === "function"
            ? await lib.ensureJacocoCli()
            : null;
        if (!jar || typeof lib.jacocoDump !== "function" || typeof lib.jacocoReportXml !== "function") {
          return { status: "skip", message: "@testchimp/code-coverage lacks jacocoDump/report helpers" };
        }
        let dirs = Array.isArray(classesDirs) ? classesDirs : [classesDirs];
        if (container) {
          if (typeof lib.extractContainerClasses !== "function") {
            return { status: "skip", message: "upgrade @testchimp/code-coverage to verify container classes" };
          }
          dirs = await lib.extractContainerClasses(container.selector, container.classesPath, path.join(tmp, "extracted"), {
            includeJars: container.includeJars,
            cwd: container.repoRoot,
          });
        }
        const execFile = path.join(tmp, "jacoco.exec");
        const xmlOut = path.join(tmp, "jacoco.xml");
        // Do not reset counters: doctor must not wipe an in-flight suite batch.
        await lib.jacocoDump(jar, endpoint, execFile, { reset: false });
        await lib.jacocoReportXml(jar, execFile, dirs, sourceRoots.length ? sourceRoots : dirs, xmlOut);
        return { status: "ok" };
      } catch (e) {
        const msg = (e as Error).message || String(e);
        if ((e as Error)?.constructor?.name === "StaleClassesError" || /stale classesDir|do not match/i.test(msg)) {
          return { status: "stale", message: msg };
        }
        return { status: "error", message: msg };
      } finally {
        try {
          fs.rmSync(tmp, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    },
  };
}
