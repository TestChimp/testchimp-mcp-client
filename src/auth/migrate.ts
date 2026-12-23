/**
 * `testchimp migrate`: moves a repo from the project API key in `.testchimp/creds.json` (or the older
 * `.testchimp/mcp.json`) to a committed `.testchimp/project.json` plus each developer's own login.
 * The key keeps working until it is removed.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DEFAULT_BACKEND } from "../core/client.js";
import { ensureGitignoreHasTestchimp, workspaceCredsJsonPath, workspaceMcpJsonPath } from "../workspace/workspaceCredsFile.js";
import type { AuthCommandContext } from "./commands.js";
import { findProjectFile, projectFilePath, writeProjectFile, loginFor } from "@testchimp/auth";

/** First versions that sign in with a login instead of a project key. */
const RUNNERS: ReadonlyArray<[string, string]> = [
  ["@testchimp/playwright", "1.1.0"],
  ["ai-wright", "0.0.14"],
];
const MCP_CONFIGS = [".mcp.json", ".cursor/mcp.json", ".testchimp/mcp.json", ".kiro/settings/mcp.json", ".agents/mcp_config.json", ".codex/config.toml"];

type Creds = Record<string, unknown>;

function findCreds(startDir: string): { root: string; path: string; creds: Creds } | null {
  let dir = resolve(startDir);
  for (;;) {
    const path = workspaceCredsJsonPath(dir);
    if (existsSync(path)) {
      try {
        return { root: dir, path, creds: JSON.parse(readFileSync(path, "utf8")) as Creds };
      } catch {
        throw new Error(`${path} is not valid JSON; fix it first`);
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

function older(version: string, minimum: string): boolean {
  const a = version.split(/[.-]/).map(Number);
  const b = minimum.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== b[i]) return (a[i] || 0) < b[i];
  return false;
}

function warnOldRunners(root: string, log: (line: string) => void): void {
  for (const [name, minimum] of RUNNERS) {
    let version: string | undefined;
    try {
      version = text((JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")) as Creds).version);
    } catch {
      continue;
    }
    if (version && older(version, minimum)) {
      log(`Upgrade ${name} ${version} to ${minimum} or later: older versions still need the project key.`);
    }
  }
}

/** The older setup: identity in the env of the testchimp server in `.testchimp/mcp.json`. No key is needed. */
function findLegacyMcp(startDir: string): { root: string; path: string; creds: Creds } | null {
  let dir = resolve(startDir);
  for (;;) {
    const path = workspaceMcpJsonPath(dir);
    if (existsSync(path)) {
      let servers: Record<string, { env?: Creds } | undefined>;
      try {
        servers = (JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: typeof servers }).mcpServers ?? {};
      } catch {
        throw new Error(`${path} is not valid JSON; fix it first`);
      }
      const name = Object.keys(servers).find((n) => n.trim().toLowerCase() === "testchimp");
      const env = name ? servers[name]?.env : undefined;
      if (env) {
        const creds = {
          projectId: env.TESTCHIMP_PROJECT_ID,
          backendUrl: env.TESTCHIMP_BACKEND_URL,
          ingressUrl: env.TESTCHIMP_INGRESS_URL,
        };
        return { root: dir, path, creds };
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function finalize(root: string, ctx: AuthCommandContext & { yes?: boolean }): boolean {
  if (!findProjectFile(root)) throw new Error("No .testchimp/project.json yet: run testchimp migrate first");
  const found = findCreds(root);
  if (!found?.creds.projectApiKey) {
    if (found) ctx.log("No project key left in .testchimp/creds.json.");
  } else if (!ctx.yes) {
    ctx.log(`This removes the project API key from ${found.path}. Do it once your whole team has upgraded, then run:`);
    ctx.log("  testchimp migrate --finalize --yes");
    return false;
  } else {
    const { projectApiKey: _key, ...rest } = found.creds;
    writeFileSync(found.path, `${JSON.stringify(rest, null, 2)}\n`);
    ctx.log(`Removed the project API key from ${found.path}. CI keeps using its own TESTCHIMP_API_KEY.`);
  }
  for (const file of MCP_CONFIGS) {
    const path = join(root, file);
    if (existsSync(path) && readFileSync(path, "utf8").includes("TESTCHIMP_API_KEY")) {
      ctx.log(`${file} still sets TESTCHIMP_API_KEY: remove that line so it uses your login.`);
    }
  }
  return true;
}

/** False when nothing was done because `--finalize` still needs `--yes`. */
export async function runMigrate(
  ctx: AuthCommandContext & {
    /** Proves the stored login can reach the project in project.json; throws otherwise. */
    verify: (root: string) => Promise<void>;
    finalize?: boolean;
    yes?: boolean;
  },
): Promise<boolean> {
  const found = findCreds(ctx.cwd) ?? findLegacyMcp(ctx.cwd);
  const existing = findProjectFile(ctx.cwd);
  const root = found?.root ?? (existing ? dirname(dirname(existing.path)) : null);
  if (!root) throw new Error("No .testchimp/creds.json or .testchimp/mcp.json here to migrate. In your agent, run /testchimp connect-project.");
  if (ctx.finalize) return finalize(root, ctx);

  const already = existsSync(projectFilePath(root));
  const projectId = text(found?.creds.projectId) ?? existing?.project.projectId;
  if (!projectId) {
    const missing = found?.path.endsWith("mcp.json") ? "mcp.json has no TESTCHIMP_PROJECT_ID" : "creds.json has no projectId";
    throw new Error(`${missing}. In your agent, run /testchimp connect-project.`);
  }
  const backendUrl = existing?.project.backendUrl ?? text(found?.creds.backendUrl);
  const origin = new URL(ctx.env.TESTCHIMP_BACKEND_URL?.trim() || backendUrl || DEFAULT_BACKEND).origin;
  if (!loginFor(origin, ctx.deps?.env)) {
    const flag = origin === new URL(DEFAULT_BACKEND).origin ? "" : ` --backend ${origin}`;
    throw new Error(`Not logged in to ${origin}. Run testchimp login${flag} first.`);
  }

  if (!already) {
    const ingressUrl = text(found?.creds.ingressUrl);
    const cliVersion = text(found?.creds.cliVersion);
    writeProjectFile(root, {
      projectId,
      ...(backendUrl ? { backendUrl } : {}),
      ...(ingressUrl ? { ingressUrl } : {}),
      ...(cliVersion ? { cliVersion } : {}),
    });
  }
  try {
    await ctx.verify(root);
  } catch (error) {
    if (!already) rmSync(projectFilePath(root), { force: true });
    throw error;
  }
  ensureGitignoreHasTestchimp(root);
  warnOldRunners(root, ctx.log);
  ctx.log(`${already ? "Already on" : "Wrote"} .testchimp/project.json. Commit it with .gitignore.`);
  const source = found?.path.endsWith("mcp.json") ? ".testchimp/mcp.json" : "creds.json";
  ctx.log(`${source} is unchanged. CI keeps using TESTCHIMP_API_KEY: make sure it is set as a secret there.`);
  ctx.log("When your whole team has upgraded, run: testchimp migrate --finalize");
  return true;
}
