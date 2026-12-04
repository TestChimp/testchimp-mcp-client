/**
 * `testchimp coverage doctor`: checks .testchimp/coverage.json against what is actually reachable, so a
 * misconfigured collector is found before a test run rather than as "not collected" afterwards.
 * Probes are injected so the checks are testable without servers.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface DoctorComponent {
  name: string;
  sourceRoots: string[];
  collectors?: any[];
  edgeRuntime?: boolean;
}

export interface DoctorProbes {
  /** Resolves true when `GET http://<endpoint>/json/version` answers. */
  inspectorReachable(endpoint: string): Promise<boolean>;
  tcpReachable(endpoint: string): Promise<boolean>;
  dirExists(p: string): boolean;
  hasCommand(cmd: string): Promise<boolean>;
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
      switch (k.type) {
        case "browser":
          add(c.name, "browser", "ok", "collected by the Playwright reporter (Chromium only); needs source maps or unbundled sources");
          break;
        case "node-inspector":
          for (const e of k.endpoints as string[]) {
            const ok = await probes.inspectorReachable(e);
            add(c.name, "node-inspector", ok ? "ok" : "error", ok ? `inspector reachable at ${e}` : `no inspector at ${e}: start the server with node --inspect=${e} (bind to 127.0.0.1)`);
          }
          break;
        case "jacoco-tcp": {
          const ok = await probes.tcpReachable(k.endpoint);
          add(c.name, "jacoco-tcp", ok ? "ok" : "error", ok ? `JaCoCo agent reachable at ${k.endpoint}` : `no JaCoCo agent at ${k.endpoint}: run the JVM with -javaagent:jacocoagent.jar=output=tcpserver,address=127.0.0.1,port=...`);
          const classes = path.resolve(repoRoot, k.classesDir);
          const has = probes.dirExists(classes);
          add(c.name, "jacoco-tcp", has ? "ok" : "error", has ? `classesDir ${k.classesDir} exists` : `classesDir ${k.classesDir} not found: build the project first`);
          break;
        }
        case "dotnet-coverage": {
          const has = await probes.hasCommand("dotnet-coverage");
          add(c.name, "dotnet-coverage", has ? "warn" : "error", has ? "dotnet-coverage found (experimental, not verified against a live server)" : "dotnet-coverage tool not installed: dotnet tool install -g dotnet-coverage");
          break;
        }
        case "coverage-py": {
          const has = await probes.hasCommand("coverage");
          add(c.name, "coverage-py", has ? "ok" : "error", has ? "coverage.py found; run `testchimp coverage collect` after the server stops" : "coverage.py not installed: pip install coverage");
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
    async hasCommand(cmd) {
      const { execFile } = await import("node:child_process");
      return await new Promise<boolean>((resolve) => execFile(cmd, ["--version"], { timeout: 5000 }, (e) => resolve(!e)));
    },
  };
}
