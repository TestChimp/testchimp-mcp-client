/**
 * `testchimp coverage doctor`: checks .testchimp/coverage.json against what is actually reachable, so a
 * misconfigured collector is found before a test run rather than as "not collected" afterwards.
 * Probes are injected so the checks are testable without servers.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface DoctorComponent {
  name: string;
  sourceRoots: string[];
  collectors?: any[];
  edgeRuntime?: boolean;
}

export type JacocoMatchResult =
  | { status: "ok" }
  | { status: "stale"; message: string }
  | { status: "error"; message: string }
  | { status: "skip"; message: string };

export interface DoctorProbes {
  /** Resolves true when `GET http://<endpoint>/json/version` answers. */
  inspectorReachable(endpoint: string): Promise<boolean>;
  tcpReachable(endpoint: string): Promise<boolean>;
  dirExists(p: string): boolean;
  hasCommand(cmd: string, args?: string[]): Promise<boolean>;
  /**
   * Optional: dump JaCoCo (no reset) and report against classesDir. Catches Docker/image vs host
   * `build/classes` skew that mere "dir exists" misses. Skip when the scanner/CLI jar is unavailable.
   */
  jacocoClassesMatch?(
    endpoint: string,
    classesDir: string,
    sourceRoots: string[],
  ): Promise<JacocoMatchResult>;
}

export type Severity = "ok" | "warn" | "error";
export interface DoctorFinding { component: string; collector: string; severity: Severity; message: string }

export async function runDoctor(components: DoctorComponent[], repoRoot: string, probes: DoctorProbes): Promise<DoctorFinding[]> {
  const out: DoctorFinding[] = [];
  const add = (component: string, collector: string, severity: Severity, message: string) => out.push({ component, collector, severity, message });
  for (const c of components) {
    const collectors = c.collectors ?? [];
    if (!collectors.length) {
      add(c.name, "-", c.edgeRuntime ? "ok" : "warn", c.edgeRuntime ? "edge runtime: functions are reported NOT_INSTRUMENTED" : "no collector configured: changed functions here will show NOT_INSTRUMENTED");
      continue;
    }
    for (const k of collectors) {
      if (k.type !== "browser" && k.buildSha?.from === "meta") {
        add(c.name, String(k.type), "error", 'buildSha {"from":"meta"} only works for browser collectors; use "head", "env" or "url" for a server');
      }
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
          add(c.name, "node-inspector", ok ? "ok" : "error", ok ? `inspector reachable at ${e}` : `no inspector at ${e}: start the server with node --inspect=${e} (bind to 127.0.0.1)${dns ? "; Node rejects inspector requests addressed by a DNS name, use an IP address" : ""}`);
          }
          break;
        case "jacoco-tcp": {
          if (!k.endpoint || !k.classesDir) {
            add(c.name, "jacoco-tcp", "error", 'jacoco-tcp needs "endpoint" and "classesDir"');
            break;
          }
          const ok = await probes.tcpReachable(k.endpoint);
          add(c.name, "jacoco-tcp", ok ? "ok" : "error", ok ? `JaCoCo agent reachable at ${k.endpoint}` : `no JaCoCo agent at ${k.endpoint}: run the JVM with -javaagent:jacocoagent.jar=output=tcpserver,address=127.0.0.1,port=...`);
          const classes = path.resolve(repoRoot, k.classesDir);
          const has = probes.dirExists(classes);
          add(c.name, "jacoco-tcp", has ? "ok" : "error", has ? `classesDir ${k.classesDir} exists` : `classesDir ${k.classesDir} not found: build the project first`);
          if (ok && has && probes.jacocoClassesMatch) {
            const roots = (c.sourceRoots ?? []).map((r) => path.resolve(repoRoot, r));
            const match = await probes.jacocoClassesMatch(k.endpoint, classes, roots);
            if (match.status === "stale") {
              add(
                c.name,
                "jacoco-tcp",
                "error",
                `${match.message}. classesDir must be the bytecode the agent instrumented (for Docker SUTs: extract classes from the running image / mount the image build output; host build/classes alone is often stale).`,
              );
            } else if (match.status === "error") {
              add(c.name, "jacoco-tcp", "error", match.message);
            } else if (match.status === "ok") {
              add(c.name, "jacoco-tcp", "ok", `classesDir matches the running agent at ${k.endpoint}`);
            } else if (match.status === "skip") {
              add(c.name, "jacoco-tcp", "warn", match.message);
            }
          }
          break;
        }
        case "dotnet-coverage": {
          const has = await probes.hasCommand("dotnet-coverage");
          add(c.name, "dotnet-coverage", has ? "warn" : "error", has ? "dotnet-coverage found (experimental, not verified against a live server)" : "dotnet-coverage tool not installed: dotnet tool install -g dotnet-coverage");
          break;
        }
        case "coverage-py": {
          const has = await probes.hasCommand("python3", ["-m", "coverage"]);
          add(c.name, "coverage-py", has ? "ok" : "error", has ? "coverage.py found; run `testchimp coverage collect` after the server stops" : "coverage.py not installed for python3: pip install coverage");
          break;
        }
        default:
          add(c.name, String(k.type), "error", `unknown collector type ${k.type}`);
      }
    }
  }
  return out;
}

export function realProbes(): DoctorProbes {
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
    async hasCommand(cmd, args = ["--version"]) {
      const { execFile } = await import("node:child_process");
      return await new Promise<boolean>((resolve) => execFile(cmd, args.length ? args.concat(args[0] === "-m" ? ["--version"] : []) : ["--version"], { timeout: 5000 }, (e) => resolve(!e)));
    },
    async jacocoClassesMatch(endpoint, classesDir, sourceRoots) {
      let lib: any;
      try {
        // Same package the reporter uses; optional so doctor still works without it installed.
        // Held in a variable so the compiler does not require the optional package to be installed.
        const optionalPackage = "@testchimp/code-coverage";
        lib = await import(optionalPackage);
      } catch {
        return {
          status: "skip",
          message: "install @testchimp/code-coverage to verify classesDir matches the running JaCoCo agent",
        };
      }
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-jacoco-doctor-"));
      try {
        const jar =
          typeof lib.ensureJacocoCli === "function"
            ? await lib.ensureJacocoCli()
            : typeof lib.ensureTool === "function"
              ? await lib.ensureJacocoCli()
              : null;
        if (!jar || typeof lib.jacocoDump !== "function" || typeof lib.jacocoReportXml !== "function") {
          return { status: "skip", message: "@testchimp/code-coverage lacks jacocoDump/report helpers" };
        }
        const execFile = path.join(tmp, "jacoco.exec");
        const xmlOut = path.join(tmp, "jacoco.xml");
        // Do not reset counters: doctor must not wipe an in-flight suite batch.
        await lib.jacocoDump(jar, endpoint, execFile, { reset: false });
        await lib.jacocoReportXml(jar, execFile, [classesDir], sourceRoots.length ? sourceRoots : [classesDir], xmlOut);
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
