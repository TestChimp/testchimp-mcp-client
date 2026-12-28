/**
 * Whether coverage.py is configured with `sigterm = true`. Without it a server stopped with SIGTERM writes nothing,
 * or only the data flushed before the end, and that partial data looks complete.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseToml } from "smol-toml";

export interface SigtermCheck {
  ok: boolean;
  /** Which files were looked at, for the message. */
  detail: string;
}

function read(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** `key = value` pairs of one ini section, or null when the section is absent. */
function iniSection(text: string, section: string): Map<string, string> | null {
  let inside = false;
  let found: Map<string, string> | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]/.exec(line);
    if (header) {
      inside = header[1].trim() === section;
      if (inside) found ??= new Map();
      continue;
    }
    if (!inside || /^[#;]/.test(line)) continue;
    const pair = /^([A-Za-z_]+)\s*[=:]\s*(.*)$/.exec(line);
    if (pair) found!.set(pair[1].toLowerCase(), pair[2].replace(/\s+[#;].*$/, "").trim());
  }
  return found;
}

const truthy = (v: unknown) => v === true || /^(1|true|yes|on)$/i.test(String(v ?? ""));

/** The config coverage.py would use when started in `dir`: whether it sets sigterm, or null when there is none. */
function configIn(dir: string): { file: string; sigterm: boolean } | null {
  for (const name of [".coveragerc", "setup.cfg", "tox.ini"]) {
    const file = path.join(dir, name);
    const text = read(file);
    if (text === null) continue;
    const own = name === ".coveragerc";
    const run = iniSection(text, "coverage:run") ?? (own ? iniSection(text, "run") : null);
    if (own || run || /^\[coverage:/m.test(text)) return { file, sigterm: truthy(run?.get("sigterm")) };
  }
  const file = path.join(dir, "pyproject.toml");
  const text = read(file);
  if (text === null) return null;
  try {
    const coverage = (parseToml(text) as any)?.tool?.coverage;
    return coverage ? { file, sigterm: truthy(coverage.run?.sigterm) } : null;
  } catch {
    return null;
  }
}

export function coveragePySigterm(repoRoot: string, sourceRoots: string[], env: NodeJS.ProcessEnv = process.env): SigtermCheck {
  const root = path.resolve(repoRoot);
  const named = (env.COVERAGE_RCFILE || env.COVERAGE_PROCESS_START || "").trim();
  if (named) {
    const file = path.resolve(root, named);
    const text = read(file) ?? "";
    const run = file.endsWith(".toml") ? null : (iniSection(text, "run") ?? iniSection(text, "coverage:run"));
    const ok = file.endsWith(".toml") ? /^\s*sigterm\s*=\s*true/m.test(text) : truthy(run?.get("sigterm"));
    return { ok, detail: named };
  }
  // The server may start in the repo root, a source root or any folder between them.
  const dirs = new Set([root]);
  for (const r of sourceRoots) {
    for (let d = path.resolve(root, r || "."); d.startsWith(root + path.sep); d = path.dirname(d)) dirs.add(d);
  }
  const configs = [...dirs].map(configIn).filter((c) => c !== null);
  if (!configs.length) return { ok: false, detail: "no coverage.py config found" };
  const without = configs.filter((c) => !c.sigterm);
  const names = (without.length ? without : configs).map((c) => path.relative(root, c.file)).join(", ");
  return { ok: !without.length, detail: names };
}
