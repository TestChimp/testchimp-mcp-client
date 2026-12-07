import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs";
import path from "node:path";
import { loadGitSyncConfig, type GitSyncConfig } from "./config.js";
import { contextFromEnv, normalizeProvider, type Env, type EventReader, type GitRunContext } from "./providers.js";

/**
 * Provider-agnostic mapped-folder sync behind `testchimp git-sync`:
 *   1. eligibility (heartbeat; no-ops when a full git connection exists)
 *   2. register    (stamps the first CI heartbeat from any branch)
 *   3. diff        (against the push's before-SHA, else the server's last synced commit on the default branch)
 *   4. sync        (only files under the mapped folders in .testchimp/git-sync.yml)
 *
 * Mirrors actions/restricted-git-sync/src/core.js in the TestChimp monorepo (same test vectors).
 */

export const DEFAULT_SYNC_BACKEND = "https://featureservice.testchimp.io";

export interface Logger {
  info(message: string): void;
  warning(message: string): void;
}

export type GitRunner = (args: string[]) => string;
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ status: number; text(): Promise<string> }>;

export interface GitSyncOptions {
  apiKey: string;
  backendUrl?: string;
  ingressUrl?: string;
  configPath?: string;
  forceBaseline?: boolean;
  overrides?: Partial<Record<keyof GitRunContext, string>>;
  env?: Env;
  cwd?: string;
  logger?: Logger;
  fetchImpl?: FetchLike;
  git?: GitRunner;
  readEvent?: EventReader;
}

export interface GitSyncResult {
  status: "synced" | "skipped";
  reason?: string;
}

interface ServerInfo {
  eligible?: boolean;
  reason?: string;
  defaultBranch?: string;
  lastSyncCommitSha?: string;
}

interface FileEntry {
  path: string;
  content?: string;
  contentBase64?: string;
}

const t = (s: string | undefined | null): string => (s ?? "").trim();

export function isRealSha(sha: string): boolean {
  return !!sha && !/^0+$/.test(sha);
}

async function postJson(
  fetchImpl: FetchLike,
  baseUrl: string,
  route: string,
  apiKey: string,
  body: unknown,
): Promise<{ status: number; json: Record<string, any> }> {
  const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "TestChimp-Api-Key": apiKey },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  let json: Record<string, any> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

/** lstat without throwing; symlinks are reported as such, never followed. */
function lstatOrNull(abs: string): Stats | null {
  try {
    return lstatSync(abs);
  } catch {
    return null;
  }
}

/** True when abs resolves (through any symlinked parent) to a location inside the checkout. */
function insideCheckout(abs: string, cwd: string): boolean {
  try {
    const real = realpathSync(abs);
    const root = realpathSync(cwd);
    return real === root || real.startsWith(root + path.sep);
  } catch {
    return false;
  }
}

function listFilesUnder(rootRel: string, cwd: string): string[] {
  const root = path.resolve(cwd, rootRel);
  const st = lstatOrNull(root);
  // Symlinked entries are skipped (Dirent reports them as neither file nor directory).
  if (!st || !st.isDirectory() || !insideCheckout(root, cwd)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile() && !ent.name.endsWith(".gitkeep")) {
        out.push(path.relative(cwd, abs).split(path.sep).join("/"));
      }
    }
  };
  walk(root);
  return out;
}

function defaultGitRunner(cwd: string): GitRunner {
  return (args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
}

export interface NameStatusDiff {
  addedOrModified: string[];
  removed: string[];
  renamedFrom: Record<string, string>;
}

export function parseNameStatus(out: string): NameStatusDiff {
  const addedOrModified: string[] = [];
  const removed: string[] = [];
  const renamedFrom: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    const code = parts[0];
    if (code.startsWith("R") && parts.length >= 3) {
      renamedFrom[parts[2]] = parts[1];
      addedOrModified.push(parts[2]);
    } else if (code.startsWith("D") && parts[1]) {
      removed.push(parts[1]);
    } else if (parts[1]) {
      addedOrModified.push(parts[1]);
    }
  }
  return { addedOrModified, removed, renamedFrom };
}

export function readTextFile(relPath: string, cwd: string): FileEntry | null {
  const abs = path.resolve(cwd, relPath);
  // Never follow symlinks: a committed link could point at runner files (env, credentials) outside the checkout.
  const st = lstatOrNull(abs);
  if (!st || !st.isFile() || !insideCheckout(abs, cwd)) return null;
  const buf = readFileSync(abs);
  if (buf.includes(0)) return { path: relPath, contentBase64: buf.toString("base64") };
  return { path: relPath, content: buf.toString("utf8") };
}

function underFolder(p: string, folder: string): boolean {
  const f = (folder || "").replace(/^\/+/, "").replace(/\/+$/, "");
  return !!f && (p === f || p.startsWith(f + "/"));
}

export function collectBaseline(cfg: GitSyncConfig, cwd: string): string[] {
  const paths = new Set<string>();
  if (cfg.testsFolder) listFilesUnder(cfg.testsFolder, cwd).forEach((p) => paths.add(p));
  if (cfg.plansFolder) listFilesUnder(cfg.plansFolder, cwd).forEach((p) => paths.add(p));
  for (const root of cfg.openapiRootPaths) {
    const st = lstatOrNull(path.resolve(cwd, root));
    if (st && st.isFile()) {
      paths.add(root);
      // Include sibling YAML/JSON under the same directory for $ref trees.
      const parent = path.dirname(root);
      if (parent && parent !== ".") {
        listFilesUnder(parent, cwd)
          .filter((p) => /\.(ya?ml|json)$/i.test(p))
          .forEach((p) => paths.add(p));
      }
    } else if (st && st.isDirectory()) {
      listFilesUnder(root, cwd).forEach((p) => paths.add(p));
    }
  }
  return [...paths];
}

export function filterAllowlisted(paths: string[], cfg: GitSyncConfig): string[] {
  return paths.filter((p) => {
    if (underFolder(p, cfg.testsFolder) || underFolder(p, cfg.plansFolder)) return true;
    for (const root of cfg.openapiRootPaths) {
      const rootDir = root.replace(/\/[^/]+$/, "");
      if (p === root || p.startsWith(root.replace(/\/+$/, "") + "/")) return true;
      if (rootDir && (p === rootDir || p.startsWith(rootDir + "/")) && /\.(ya?ml|json)$/i.test(p)) return true;
    }
    return false;
  });
}

/** Default branch: CI provider, then git-sync.yml, then origin/HEAD, then what the server knows, then main. */
export function resolveDefaultBranch(
  ctx: Pick<GitRunContext, "defaultBranch">,
  cfg: Pick<GitSyncConfig, "defaultBranch">,
  serverInfo: ServerInfo,
  git: GitRunner,
): string {
  if (ctx.defaultBranch) return ctx.defaultBranch;
  if (cfg.defaultBranch) return cfg.defaultBranch;
  try {
    const ref = t(git(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]));
    if (ref.startsWith("origin/") && ref.length > 7) return ref.slice(7);
  } catch {
    // origin/HEAD is not set on shallow or detached checkouts
  }
  return t(serverInfo.defaultBranch) || "main";
}

function commitExists(git: GitRunner, sha: string): boolean {
  try {
    git(["cat-file", "-e", `${sha}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Diff base: the push's before-SHA when it is a real commit we have. Otherwise, on the default branch only,
 * the server's last synced commit when it is an ancestor of this one (Bitbucket has no before-SHA; also covers
 * skipped runs). Everything else uploads the mapped folders in full, which is always correct.
 */
export function pickDiffBase(
  ctx: Pick<GitRunContext, "afterSha" | "beforeSha">,
  serverInfo: ServerInfo,
  isDefaultBranch: boolean,
  git: GitRunner,
): string {
  if (!ctx.afterSha) return "";
  if (isRealSha(ctx.beforeSha) && commitExists(git, ctx.beforeSha)) return ctx.beforeSha;
  const last = t(serverInfo.lastSyncCommitSha);
  if (isDefaultBranch && isRealSha(last) && commitExists(git, last)) {
    try {
      git(["merge-base", "--is-ancestor", last, ctx.afterSha]);
      return last;
    } catch {
      return "";
    }
  }
  return "";
}

function gitDiffNameStatus(git: GitRunner, before: string, after: string, log: Logger): NameStatusDiff | null {
  try {
    return parseNameStatus(git(["diff", "--name-status", "--find-renames", before, after]));
  } catch (e) {
    log.warning(`git diff failed (${e instanceof Error ? e.message : String(e)}); falling back to baseline`);
    return null;
  }
}

export async function runGitSync(opts: GitSyncOptions): Promise<GitSyncResult> {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const log: Logger = opts.logger ?? { info: (m) => console.error(m), warning: (m) => console.error(`warning: ${m}`) };
  const fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchLike);
  const git = opts.git ?? defaultGitRunner(cwd);

  const apiKey = t(opts.apiKey);
  if (!apiKey) {
    // Do not fail CI when the pipeline is merged before the secret exists; the UI shows "waiting for first run".
    log.warning("TESTCHIMP_API_KEY is not set. Add your TestChimp CI key as a CI secret to start syncing. Skipping.");
    return { status: "skipped", reason: "NO_API_KEY" };
  }
  const baseUrl = t(opts.ingressUrl) || t(opts.backendUrl) || DEFAULT_SYNC_BACKEND;
  const configPath = t(opts.configPath) || ".testchimp/git-sync.yml";

  const ctx = contextFromEnv(env, opts.readEvent);
  for (const [k, v] of Object.entries(opts.overrides ?? {})) {
    if (!t(v)) continue;
    if (k === "provider") ctx.provider = normalizeProvider(v) || ctx.provider;
    else (ctx as unknown as Record<string, string>)[k] = t(v);
  }
  if (!ctx.repository) throw new Error("repository is required (could not detect it from the CI environment)");
  if (!ctx.branch) {
    log.warning("No branch in this CI run (tag or detached pipeline). Skipping.");
    return { status: "skipped", reason: "NO_BRANCH" };
  }

  const cfg = loadGitSyncConfig(configPath, cwd);
  log.info(
    `Config tests=${cfg.testsFolder || "(none)"} plans=${cfg.plansFolder || "(none)"} openapi=${cfg.openapiRootPaths.length}`,
  );

  const eligibility = await postJson(fetchImpl, baseUrl, "/api/ci/git/eligibility", apiKey, {
    repositoryFullName: ctx.repository,
  });
  if (eligibility.status === 401 || eligibility.status === 403) {
    throw new Error(`eligibility auth failed HTTP ${eligibility.status}`);
  }
  if (eligibility.json.eligible === false) {
    log.info(`Skipping sync: ${eligibility.json.reason || "not eligible"} (full git connection active)`);
    return { status: "skipped", reason: eligibility.json.reason || "NOT_ELIGIBLE" };
  }
  const serverInfo: ServerInfo = eligibility.json;

  const defaultBranch = resolveDefaultBranch(ctx, cfg, serverInfo, git);
  const isDefaultBranch = ctx.branch === defaultBranch;

  const registerBody: Record<string, unknown> = {
    provider: ctx.provider,
    repositoryFullName: ctx.repository,
    defaultBranch,
    folderPath: cfg.testsFolder,
    plansFolderPath: cfg.plansFolder,
    openapiRootPaths: cfg.openapiRootPaths,
  };
  const reg = await postJson(fetchImpl, baseUrl, "/api/ci/git/register", apiKey, registerBody);
  if (reg.status === 409) {
    log.info(`Register skipped: ${reg.json.reason || "FULL_GIT_CONNECTED"}`);
    return { status: "skipped", reason: "FULL_GIT_CONNECTED" };
  }
  if (reg.status >= 400 && reg.json.registered === false && reg.json.reason === "FULL_GIT_CONNECTED") {
    log.info("Register refused: full git connection active");
    return { status: "skipped", reason: "FULL_GIT_CONNECTED" };
  }
  if (reg.status >= 400 && !reg.json.registered) {
    log.warning(`Register HTTP ${reg.status}: ${JSON.stringify(reg.json)}`);
  }

  let baseline = !!opts.forceBaseline;
  let pathList: string[] = [];
  let removed: string[] = [];
  const renamedFrom: Record<string, string> = {};
  const base = baseline ? "" : pickDiffBase(ctx, serverInfo, isDefaultBranch, git);
  const diff = base ? gitDiffNameStatus(git, base, ctx.afterSha, log) : null;
  if (!diff) {
    baseline = true;
    pathList = collectBaseline(cfg, cwd);
  } else {
    pathList = filterAllowlisted(diff.addedOrModified, cfg);
    removed = filterAllowlisted(diff.removed, cfg);
    for (const [neu, old] of Object.entries(diff.renamedFrom)) {
      if (pathList.includes(neu)) renamedFrom[neu] = old;
    }
  }

  const files: FileEntry[] = [];
  for (const p of pathList) {
    const entry = readTextFile(p, cwd);
    if (entry) files.push(entry);
  }
  log.info(`Syncing baseline=${baseline} files=${files.length} removed=${removed.length} branch=${ctx.branch}`);

  const syncBody: Record<string, unknown> = {
    provider: ctx.provider,
    repositoryFullName: ctx.repository,
    defaultBranch,
    branch: ctx.branch,
    beforeSha: base || "",
    afterSha: ctx.afterSha || "",
    baseline,
    folderPath: cfg.testsFolder,
    plansFolderPath: cfg.plansFolder,
    openapiRootPaths: cfg.openapiRootPaths,
    files,
    removedPaths: removed,
    renamedFrom,
  };
  if (ctx.hostUrl) syncBody.hostUrl = ctx.hostUrl;
  const sync = await postJson(fetchImpl, baseUrl, "/api/ci/git/sync", apiKey, syncBody);
  if (sync.status === 409 || sync.json.reason === "FULL_GIT_CONNECTED") {
    log.info("Sync refused: full git connection active");
    return { status: "skipped", reason: "FULL_GIT_CONNECTED" };
  }
  if (sync.status >= 400 || sync.json.accepted === false) {
    throw new Error(`sync failed HTTP ${sync.status}: ${JSON.stringify(sync.json)}`);
  }
  log.info(`Sync accepted applied=${sync.json.appliedCount ?? "?"} removed=${sync.json.removedCount ?? "?"}`);
  return { status: "synced" };
}
