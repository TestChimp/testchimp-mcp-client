import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export interface GitSyncConfig {
  testsFolder: string;
  plansFolder: string;
  openapiRootPaths: string[];
  /** Optional; only needed where the CI provider does not expose the default branch (Bitbucket). */
  defaultBranch: string;
}

const t = (s: unknown): string => (typeof s === "string" ? s.trim() : "");

function unquote(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}

function stripComment(line: string): string {
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Parses the small subset of YAML `.testchimp/git-sync.yml` uses: top-level `key: value` scalars and
 * string lists (block `- item` or inline `[a, b]`). Avoids a YAML dependency in a CLI that runs via npx.
 */
export function parseGitSyncYaml(text: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  let listKey = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripComment(rawLine).replace(/\s+$/, "");
    if (!line.trim()) continue;
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && listKey) {
      (out[listKey] as string[]).push(unquote(item[1]));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv || /^\s/.test(line)) continue;
    const [, key, value] = kv;
    const v = value.trim();
    if (!v) {
      out[key] = [];
      listKey = key;
    } else if (v.startsWith("[") && v.endsWith("]")) {
      out[key] = v
        .slice(1, -1)
        .split(",")
        .map(unquote)
        .filter(Boolean);
      listKey = "";
    } else {
      out[key] = unquote(v);
      listKey = "";
    }
  }
  return out;
}

function first(doc: Record<string, string | string[]>, ...keys: string[]): string {
  for (const k of keys) {
    const v = doc[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

/** A mapped path from git-sync.yml, repo-root relative. Absolute paths and ".." are refused so nothing outside the checkout is read. */
export function repoRelative(raw: unknown, field: string): string {
  const v = t(raw).replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (!v) return "";
  if (path.isAbsolute(v) || /^[a-zA-Z]:/.test(v) || v.split("/").includes("..")) {
    throw new Error(`${field} in git-sync.yml must be a path inside the repository: ${raw}`);
  }
  return v;
}

export function loadGitSyncConfig(configPath: string, cwd: string): GitSyncConfig {
  const abs = path.resolve(cwd, configPath);
  if (!existsSync(abs)) throw new Error(`git-sync config not found: ${configPath}`);
  const doc = parseGitSyncYaml(readFileSync(abs, "utf8"));
  const roots = doc.openapiRootPaths ?? doc.openapi_root_paths ?? [];
  const list = (Array.isArray(roots) ? roots : [roots])
    .map((r) => repoRelative(r, "openapiRootPaths"))
    .filter(Boolean);
  return {
    testsFolder: repoRelative(first(doc, "testsFolder", "tests_folder", "folderPath"), "testsFolder") || "tests",
    plansFolder: repoRelative(first(doc, "plansFolder", "plans_folder", "plansFolderPath"), "plansFolder"),
    openapiRootPaths: list,
    defaultBranch: first(doc, "defaultBranch", "default_branch"),
  };
}
