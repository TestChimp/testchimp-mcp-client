import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pollSyncResult, type Sleep } from "./http.js";
import { loadGitSyncConfig, type GitSyncConfig } from "./config.js";
import { expandOpenapiRoots, OAS_FILE, readSpecFile, resolveRefClosure, type RefClosure } from "./openapi.js";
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

export const DEFAULT_SYNC_BACKEND = "https://ingress.testchimp.io";

/** Local TestChimp state (raw coverage, credentials); never synced from inside a mapped folder. */
const LOCAL_STATE_DIR = ".testchimp";

/**
 * CI git endpoints go to the ingest edge, which queues syncs durably. A TestChimp featureservice backend
 * (featureservice[-env].testchimp.io) maps to its ingress host; any other backend (self-hosted) is used as is.
 */
export function syncBaseUrl(ingressUrl?: string, backendUrl?: string): string {
  const ingress = ingressUrl?.trim();
  if (ingress) return ingress;
  const backend = backendUrl?.trim();
  if (!backend) return DEFAULT_SYNC_BACKEND;
  let host: string;
  try {
    host = new URL(backend).hostname;
  } catch {
    return backend;
  }
  const m = /^featureservice(-[a-z0-9-]+)?\.testchimp\.io$/i.exec(host);
  return m ? `https://ingress${m[1] ?? ""}.testchimp.io` : backend;
}

export interface Logger {
  info(message: string): void;
  warning(message: string): void;
}

export type GitRunner = (args: string[]) => string;
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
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
  /** Test seam for the result poll. */
  sleep?: Sleep;
  pollIntervalMs?: number;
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
      if (ent.name === ".git" || ent.name === "node_modules" || ent.name === LOCAL_STATE_DIR) continue;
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

/** Like underFolder, but never inside a `.testchimp/` folder (reporter raw coverage, local state). */
function syncableUnder(p: string, folder: string): boolean {
  if (!underFolder(p, folder)) return false;
  const f = folder.replace(/^\/+/, "").replace(/\/+$/, "");
  return !p.slice(f.length).split("/").includes(LOCAL_STATE_DIR);
}

/**
 * Everything the mapped folders hold, plus each complete OpenAPI tree. `closures` maps an OpenAPI root to its
 * reference closure (see openapi.ts); roots whose tree is incomplete are left out.
 */
export function collectBaseline(
  cfg: GitSyncConfig,
  cwd: string,
  closures: Map<string, RefClosure> = new Map(),
): string[] {
  const paths = new Set<string>();
  if (cfg.testsFolder) listFilesUnder(cfg.testsFolder, cwd).forEach((p) => paths.add(p));
  if (cfg.plansFolder) listFilesUnder(cfg.plansFolder, cwd).forEach((p) => paths.add(p));
  for (const closure of closures.values()) {
    if (closure.complete) closure.files.forEach((p) => paths.add(p));
  }
  return [...paths];
}

/**
 * Changed paths under the tests and plans folders, skipping `.testchimp/` folders inside them. OpenAPI files are
 * selected per root by selectOpenapiFiles.
 */
export function filterAllowlisted(paths: string[], cfg: GitSyncConfig): string[] {
  return paths.filter((p) => syncableUnder(p, cfg.testsFolder) || syncableUnder(p, cfg.plansFolder));
}

/** Removed paths under the tests and plans folders, `.testchimp/` included so files synced by older clients are cleared. */
export function filterRemovedAllowlisted(paths: string[], cfg: GitSyncConfig): string[] {
  return paths.filter((p) => underFolder(p, cfg.testsFolder) || underFolder(p, cfg.plansFolder));
}

/**
 * Files of every complete OpenAPI tree that has at least one changed file (added, modified or deleted). The whole
 * tree is sent, because the server only accepts a root together with everything it references.
 */
export function selectOpenapiTrees(closures: Map<string, RefClosure>, changedPaths: string[]): RefClosure[] {
  const changed = new Set(changedPaths);
  return [...closures.values()].filter((c) => c.complete && c.files.some((f) => changed.has(f)));
}

export function selectOpenapiFiles(closures: Map<string, RefClosure>, changedPaths: string[]): string[] {
  return [...new Set(selectOpenapiTrees(closures, changedPaths).flatMap((c) => c.files))];
}

/** Server limits per sync request (CiGitSyncService.MAX_FILES / MAX_TOTAL_CHARS). */
export const MAX_SYNC_FILES = 2000;
const MAX_SYNC_CHARS = 32 * 1024 * 1024;
/** Serialized files per request; the ingest edge (Cloud Run, HTTP/1) refuses bodies over 32 MiB. */
export const MAX_SYNC_REQUEST_BYTES = 28 * 1024 * 1024;

function entrySize(entry: FileEntry): number {
  return entry.content != null ? entry.content.length : Buffer.from(entry.contentBase64 ?? "", "base64").length;
}

function entryWireBytes(entry: FileEntry): number {
  return Buffer.byteLength(JSON.stringify(entry), "utf8");
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Tests and plans go in one request, so a change set that cannot fit fails before anything is sent, naming the
 * largest files (usually generated output committed under a mapped folder).
 */
export function assertFitsOneSyncRequest(files: FileEntry[]): void {
  const sized = files.map((f) => ({ path: f.path, bytes: entryWireBytes(f), chars: entrySize(f) }));
  const bytes = sized.reduce((n, f) => n + f.bytes, 0);
  const chars = sized.reduce((n, f) => n + f.chars, 0);
  if (bytes <= MAX_SYNC_REQUEST_BYTES && chars <= MAX_SYNC_CHARS && files.length <= MAX_SYNC_FILES) return;
  const largest = [...sized].sort((a, b) => b.bytes - a.bytes).slice(0, 5).map((f) => `${f.path} (${mb(f.bytes)})`);
  throw new Error(
    `This sync does not fit in one request: ${files.length} files, ${mb(bytes)} ` +
      `(limit ${MAX_SYNC_FILES} files, ${mb(MAX_SYNC_REQUEST_BYTES)}). Largest: ${largest.join(", ")}. ` +
      "Move generated files out of the mapped folders or gitignore them, then run the job again.",
  );
}

/**
 * Adds whole OpenAPI trees to `files` while the request stays within the server's limits. A tree is all or nothing
 * (the server refuses a partial one); one that does not fit, or cannot be read, is skipped with a warning so it
 * never makes the tests and plans in the same request fail.
 */
export function addOpenapiTrees(files: FileEntry[], trees: RefClosure[], cwd: string, log: Logger): void {
  const have = new Set(files.map((f) => f.path));
  let chars = files.reduce((n, e) => n + entrySize(e), 0);
  let bytes = files.reduce((n, e) => n + entryWireBytes(e), 0);
  for (const tree of trees) {
    const add: FileEntry[] = [];
    let addChars = 0;
    let addBytes = 0;
    let readable = true;
    for (const p of tree.files) {
      if (have.has(p)) continue;
      const entry = readTextFile(p, cwd);
      if (!entry) {
        readable = false;
        break;
      }
      add.push(entry);
      addChars += entrySize(entry);
      addBytes += entryWireBytes(entry);
    }
    if (!readable) {
      log.warning(`OpenAPI ${tree.root}: skipped, a referenced file could not be read.`);
    } else if (
      files.length + add.length > MAX_SYNC_FILES ||
      chars + addChars > MAX_SYNC_CHARS ||
      bytes + addBytes > MAX_SYNC_REQUEST_BYTES
    ) {
      log.warning(
        `OpenAPI ${tree.root}: skipped, it does not fit in one sync request (limit ${MAX_SYNC_FILES} files, ${mb(MAX_SYNC_REQUEST_BYTES)}).`,
      );
    } else {
      for (const entry of add) {
        files.push(entry);
        have.add(entry.path);
      }
      chars += addChars;
      bytes += addBytes;
    }
  }
}

/** How many follow-up rounds the server may ask for more files (each round can reveal refs of the files just added). */
export const MAX_OPENAPI_ROUNDS = 3;

interface OpenapiGap {
  rootPath?: string;
  missingPaths?: string[];
}

type SyncPost = (body: Record<string, unknown>) => Promise<{ status: number; json: Record<string, any> }>;

/**
 * A repo-relative path the server asked for, or null when it is not one we will read: absolute, `..` or empty
 * segments, backslashes, or not a YAML/JSON file. The server only learns paths from specs we sent, but the client
 * never reads anything it would not have read itself.
 */
export function safeRequestedPath(p: string): string | null {
  const rel = t(p);
  if (!rel || rel.includes("\\") || rel.startsWith("/")) return null;
  if (rel.split("/").some((s) => !s || s === "." || s === "..")) return null;
  return OAS_FILE.test(rel) ? rel : null;
}

/**
 * The server is the authority on whether an OpenAPI tree is complete. When it reports `openapiGaps` (refs our parse
 * did not find), upload the missing files together with the root's known tree and ask again, a few times at most.
 * Tests and plans were already accepted, so nothing here fails the run: roots that cannot be completed are
 * reported and left as the server last stored them.
 */
export async function resolveOpenapiGaps(args: {
  gaps: OpenapiGap[];
  closures: Map<string, RefClosure>;
  post: SyncPost;
  body: Record<string, unknown>;
  cwd: string;
  log: Logger;
}): Promise<void> {
  const { closures, post, body, cwd, log } = args;
  let gaps = args.gaps;
  const extra = new Map<string, Set<string>>(); // root -> extra repo paths uploaded because the server asked
  for (let round = 1; gaps.length; round++) {
    const trees: RefClosure[] = [];
    for (const gap of gaps) {
      const root = gap.rootPath ?? "";
      const closure = closures.get(root);
      const asked = gap.missingPaths ?? [];
      const wanted = asked.map((m) => ({ asked: m, rel: safeRequestedPath(m) }));
      const have = extra.get(root) ?? new Set<string>();
      const usable = wanted.filter((w) => w.rel && !have.has(w.rel) && readSpecFile(w.rel, cwd) != null);
      if (!closure || !usable.length) {
        const unreadable = wanted.filter((w) => !usable.includes(w)).map((w) => w.asked);
        log.warning(
          `OpenAPI ${root}: not synced, the server needs ${asked.join(", ")}` +
            (unreadable.length ? ` (cannot be read from this checkout: ${unreadable.join(", ")})` : "") +
            ". Fix the references, then start this job manually to resync in full.",
        );
        continue;
      }
      usable.forEach((w) => have.add(w.rel as string));
      extra.set(root, have);
      trees.push({ root, files: [...closure.files, ...have], complete: true, problems: [] });
    }
    if (!trees.length) return;
    const files: FileEntry[] = [];
    addOpenapiTrees(files, trees, cwd, log);
    const roots = trees.map((tree) => tree.root).filter((r) => files.some((f) => f.path === r));
    if (!roots.length) return;
    log.info(`OpenAPI follow-up round ${round}: roots=${roots.length} files=${files.length}`);
    const res = await post({ ...body, baseline: false, openapiFollowup: true, openapiRootPaths: roots, files });
    if (res.status >= 400 || res.json.accepted === false) {
      log.warning(`OpenAPI follow-up failed HTTP ${res.status}: ${JSON.stringify(res.json)}`);
      return;
    }
    gaps = (res.json.openapiGaps as OpenapiGap[] | undefined) ?? [];
    if (round >= MAX_OPENAPI_ROUNDS && gaps.length) {
      for (const gap of gaps) {
        log.warning(
          `OpenAPI ${gap.rootPath}: not synced, still missing ${(gap.missingPaths ?? []).join(", ")}. ` +
            "Once the files exist, start this job manually (web pipeline / custom pipeline) to resync in full.",
        );
      }
      return;
    }
  }
}

/** Concrete OpenAPI roots (globs and folders expanded) with their reference closures. Problems are logged. */
export function resolveOpenapi(
  cfg: GitSyncConfig,
  cwd: string,
  git: GitRunner,
  log: Logger,
): { roots: string[]; closures: Map<string, RefClosure> } {
  const closures = new Map<string, RefClosure>();
  if (!cfg.openapiRootPaths.length) return { roots: [], closures };
  const roots = expandOpenapiRoots(cfg.openapiRootPaths, { cwd, git, log });
  for (const root of roots) {
    const closure = resolveRefClosure(root, cwd);
    for (const problem of closure.problems) log.warning(`OpenAPI ${root}: ${problem}`);
    if (!closure.complete) log.warning(`OpenAPI ${root}: skipped this run because its references are incomplete.`);
    closures.set(root, closure);
  }
  return { roots, closures };
}

/**
 * Path filters a CI trigger needs so a push that can change the sync runs the job: the tests and plans folders,
 * the folders of every file an OpenAPI root references (refs can live anywhere), and the config file itself.
 * Pure local work; used by `git-sync --print-trigger-paths` when an agent writes the workflow.
 */
export function listTriggerPaths(
  configPath: string,
  cwd: string,
  git: GitRunner,
  log: Logger,
): string[] {
  const cfg = loadGitSyncConfig(configPath, cwd);
  const folders = new Set<string>();
  if (cfg.testsFolder) folders.add(cfg.testsFolder);
  if (cfg.plansFolder) folders.add(cfg.plansFolder);
  for (const closure of resolveOpenapi(cfg, cwd, git, log).closures.values()) {
    for (const file of closure.files) {
      const dir = path.posix.dirname(file);
      folders.add(dir === "." ? "" : dir);
    }
  }
  const sorted = [...folders].sort();
  // A folder under another listed folder is already covered by that folder's `/**`.
  const top = sorted.filter((f) => f === "" || !sorted.some((o) => o !== f && o !== "" && f.startsWith(o + "/")));
  const out = top.map((f) => (f === "" ? "*.{yaml,yml,json}" : `${f}/**`));
  out.push(configPath.replace(/\\/g, "/"));
  return out;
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
  const baseUrl = syncBaseUrl(opts.ingressUrl, opts.backendUrl);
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

  const { roots: openapiRoots, closures: openapiClosures } = resolveOpenapi(cfg, cwd, git, log);

  const defaultBranch = resolveDefaultBranch(ctx, cfg, serverInfo, git);
  const isDefaultBranch = ctx.branch === defaultBranch;

  const registerBody: Record<string, unknown> = {
    provider: ctx.provider,
    repositoryFullName: ctx.repository,
    defaultBranch,
    folderPath: cfg.testsFolder,
    plansFolderPath: cfg.plansFolder,
    openapiRootPaths: openapiRoots,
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

  if (ctx.manual && !opts.forceBaseline) log.info("Manual run: syncing the mapped folders in full.");
  let baseline = !!opts.forceBaseline || ctx.manual;
  let pathList: string[] = [];
  let trees: RefClosure[] = [];
  let removed: string[] = [];
  const renamedFrom: Record<string, string> = {};
  const base = baseline ? "" : pickDiffBase(ctx, serverInfo, isDefaultBranch, git);
  const diff = base ? gitDiffNameStatus(git, base, ctx.afterSha, log) : null;
  if (!diff) {
    baseline = true;
    pathList = collectBaseline(cfg, cwd);
    trees = [...openapiClosures.values()].filter((c) => c.complete);
  } else {
    pathList = filterAllowlisted(diff.addedOrModified, cfg);
    trees = selectOpenapiTrees(openapiClosures, [...diff.addedOrModified, ...diff.removed]);
    removed = filterRemovedAllowlisted(diff.removed, cfg);
    for (const [neu, old] of Object.entries(diff.renamedFrom)) {
      if (pathList.includes(neu)) renamedFrom[neu] = old;
      else if (filterAllowlisted([old], cfg).length) removed.push(old);
    }
  }

  const files: FileEntry[] = [];
  for (const p of pathList) {
    const entry = readTextFile(p, cwd);
    if (entry) files.push(entry);
  }
  assertFitsOneSyncRequest(files);
  addOpenapiTrees(files, trees, cwd, log);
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
    openapiRootPaths: openapiRoots,
    files,
    removedPaths: removed,
    renamedFrom,
  };
  if (ctx.hostUrl) syncBody.hostUrl = ctx.hostUrl;
  // One id per run: a re-run of the same commit is a new sync (it must not be deduplicated against the last one).
  const runId = randomUUID();
  let step = 0;
  const postSync = async (b: Record<string, unknown>) => {
    const res = await postJson(fetchImpl, baseUrl, "/api/ci/git/sync", apiKey, {
      ...b,
      clientRunId: step++ === 0 ? runId : `${runId}:oas-${step - 1}`,
    });
    const eventId = res.status === 202 && res.json.pending ? (res.json.eventId as string | undefined) : undefined;
    if (!eventId) return res;
    const done = await pollSyncResult(fetchImpl, baseUrl, apiKey, eventId, {
      sleep: opts.sleep,
      intervalMs: opts.pollIntervalMs,
    });
    if (!done) {
      log.warning(`Sync ${eventId} is queued but did not finish within 2 minutes; the server will still apply it.`);
      return { status: 200, json: { accepted: true } };
    }
    return done;
  };
  const sync = await postSync(syncBody);
  if (sync.status === 409 || sync.json.reason === "FULL_GIT_CONNECTED") {
    log.info("Sync refused: full git connection active");
    return { status: "skipped", reason: "FULL_GIT_CONNECTED" };
  }
  if (sync.status >= 400 || sync.json.accepted === false) {
    throw new Error(`sync failed HTTP ${sync.status}: ${JSON.stringify(sync.json)}`);
  }
  log.info(`Sync accepted applied=${sync.json.appliedCount ?? "?"} removed=${sync.json.removedCount ?? "?"}`);
  const gaps = (sync.json.openapiGaps as OpenapiGap[] | undefined) ?? [];
  if (gaps.length) {
    const { files: _files, removedPaths: _removed, renamedFrom: _renamed, ...followBody } = syncBody;
    await resolveOpenapiGaps({
      gaps,
      closures: openapiClosures,
      post: (b) => postSync(b),
      body: followBody,
      cwd,
      log,
    });
  }
  return { status: "synced" };
}
