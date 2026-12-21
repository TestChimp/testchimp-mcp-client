import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Logger, GitRunner, FetchLike, GitSyncResult } from "./core.js";
import { DEFAULT_SYNC_BACKEND } from "./core.js";
import { contextFromEnv, normalizeProvider, type Env, type EventReader, type GitRunContext } from "./providers.js";
import { postJsonRetry, type Sleep } from "./http.js";

/**
 * `testchimp git-history`: the always-on heartbeat job. Sends commit metadata only (sha, parents, generation,
 * first line of the message, commit time) so TestChimp can list branches and commits and compute release ranges
 * without a provider API. No file content leaves the repo here.
 */

export const MAX_COMMITS_PER_MESSAGE = 1000;
export const SEED_MAX_COMMITS = 10_000;
export const SEED_BRANCH_WINDOW_DAYS = 90;
const SHA = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

export interface HistoryOptions {
  apiKey: string;
  ingressUrl?: string;
  backendUrl?: string;
  overrides?: Partial<Record<keyof GitRunContext, string>>;
  forceSeed?: boolean;
  env?: Env;
  cwd?: string;
  logger?: Logger;
  fetchImpl?: FetchLike;
  git?: GitRunner;
  readEvent?: EventReader;
  sleep?: Sleep;
  now?: () => number;
  /** Skip the network fetch (the repo already has everything), used by tests. */
  skipFetch?: boolean;
}

export interface WireCommit {
  sha: string;
  parentShas: string[];
  generation?: number;
  subject: string;
  committedAtMillis: number;
}

const t = (s: string | undefined | null): string => (s ?? "").trim();
const isSha = (s: string): boolean => SHA.test(s);
const realSha = (s: string): boolean => isSha(s) && !/^0+$/.test(s);

/**
 * Generation of every commit reachable from the given tips: 1 for a root, else 1 + the highest parent generation.
 * `rev-list --parents` over commits only: in a treeless clone it fetches no trees or blobs.
 */
export function computeGenerations(git: GitRunner, tips: string[]): { gen: Map<string, number>; parents: Map<string, string[]> } {
  const out = git(["rev-list", "--topo-order", "--reverse", "--parents", ...tips, "--remotes"]);
  const gen = new Map<string, number>();
  const parents = new Map<string, string[]>();
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [sha, ...ps] = line.trim().split(" ");
    let g = 1;
    for (const p of ps) g = Math.max(g, (gen.get(p) ?? 0) + 1);
    gen.set(sha, g);
    parents.set(sha, ps);
  }
  return { gen, parents };
}

const FIELD = "\x1f";
const RECORD = "\x1e";

/** Commit metadata for a revision range: one `git log`, subject = first line of the message only. */
export function logCommits(git: GitRunner, revArgs: string[], limit: number): WireCommit[] {
  const out = git(["log", `-n${limit}`, `--format=%H${FIELD}%P${FIELD}%ct${FIELD}%s${RECORD}`, ...revArgs]);
  const commits: WireCommit[] = [];
  for (const rec of out.split(RECORD)) {
    const r = rec.replace(/^\n+/, "");
    if (!r) continue;
    const [sha, parents, ct, subject] = r.split(FIELD);
    if (!isSha(sha)) continue;
    commits.push({
      sha,
      parentShas: parents ? parents.split(" ").filter(Boolean) : [],
      subject: (subject ?? "").split("\n")[0].slice(0, 256),
      committedAtMillis: (Number(ct) || 0) * 1000,
    });
  }
  return commits;
}

function refExists(git: GitRunner, ref: string): boolean {
  try {
    git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

/** Commits introduced by this push: reachable from `after` but from none of the exclusion boundaries. */
export function selectPushCommits(
  git: GitRunner,
  args: { after: string; before: string; branchHead: string; defaultRef: string; isDefaultBranch: boolean },
): WireCommit[] {
  const boundaries: string[] = [];
  for (const b of [args.branchHead, args.before]) {
    if (realSha(b) && b !== args.after && refExists(git, b)) boundaries.push(b);
  }
  // Only exclude the default branch for other branches: on the default branch itself `origin/<default>` IS this
  // push, and excluding it would send nothing.
  if (!args.isDefaultBranch && refExists(git, args.defaultRef)) boundaries.push(args.defaultRef);
  const rev = boundaries.length ? [args.after, "--not", ...boundaries] : [args.after];
  return logCommits(git, rev, MAX_COMMITS_PER_MESSAGE);
}

/** History for a project that has none yet: recent default-branch commits plus every active branch. */
export function selectSeedCommits(
  git: GitRunner,
  args: { defaultRef: string; nowMs: number; extraTips?: string[] },
): WireCommit[] {
  const seen = new Map<string, WireCommit>();
  const add = (cs: WireCommit[]): void => {
    for (const c of cs) {
      if (seen.size >= SEED_MAX_COMMITS) return;
      if (!seen.has(c.sha)) seen.set(c.sha, c);
    }
  };
  const hasDefault = refExists(git, args.defaultRef);
  if (hasDefault) add(logCommits(git, [args.defaultRef], MAX_COMMITS_PER_MESSAGE));

  const cutoff = args.nowMs / 1000 - SEED_BRANCH_WINDOW_DAYS * 86400;
  const refsOut = git(["for-each-ref", `--format=%(refname)${FIELD}%(committerdate:unix)`, "refs/remotes/origin"]);
  const forkPoints: WireCommit[] = [];
  for (const line of refsOut.split("\n")) {
    if (!line) continue;
    const [ref, ts] = line.split(FIELD);
    if (ref.endsWith("/HEAD") || ref === args.defaultRef) continue;
    if (Number(ts) < cutoff) continue;
    add(logCommits(git, hasDefault ? [ref, "--not", args.defaultRef] : [ref], MAX_COMMITS_PER_MESSAGE));
    if (hasDefault) {
      try {
        const mb = t(git(["merge-base", ref, args.defaultRef]));
        if (isSha(mb)) forkPoints.push(...logCommits(git, [mb], 1));
      } catch {
        // unrelated histories: no fork point
      }
    }
  }
  if (forkPoints.length) {
    add(forkPoints);
    // Default-branch commits back to the oldest fork point, so every branch's parent chain closes.
    const oldest = forkPoints.reduce((a, b) => (a.committedAtMillis <= b.committedAtMillis ? a : b));
    add(logCommits(git, [args.defaultRef, "--not", oldest.sha], SEED_MAX_COMMITS));
  }
  return [...seen.values()];
}

export function withGenerations(commits: WireCommit[], gen: Map<string, number>): WireCommit[] {
  return commits.map((c) => (gen.has(c.sha) ? { ...c, generation: gen.get(c.sha) } : c));
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** One value per CI run attempt; message ids derive from it so a retried message is deduplicated server-side. */
export function runKey(env: Env, provider: string): string {
  const e = (k: string): string => t(env[k]);
  if (provider === "GITHUB" && e("GITHUB_RUN_ID")) return `gh-${e("GITHUB_RUN_ID")}-${e("GITHUB_RUN_ATTEMPT") || "1"}`;
  if (provider === "GITLAB" && e("CI_JOB_ID")) return `gl-${e("CI_PIPELINE_ID")}-${e("CI_JOB_ID")}`;
  if (provider === "BITBUCKET" && e("BITBUCKET_PIPELINE_UUID")) {
    return `bb-${e("BITBUCKET_PIPELINE_UUID")}-${e("BITBUCKET_STEP_UUID")}`;
  }
  return `run-${randomUUID()}`;
}

/**
 * Credentials for the fetch go through git's environment config, never into the remote URL or argv, so they do
 * not end up in .git/config, process listings or logs.
 */
export function fetchAuthEnv(env: Env, provider: string): Record<string, string> {
  const explicit = t(env.TESTCHIMP_GIT_TOKEN);
  let user = "x-access-token";
  let token = explicit;
  if (!token && provider === "GITHUB") token = t(env.GITHUB_TOKEN);
  if (provider === "GITLAB") {
    user = "gitlab-ci-token";
    token = explicit || t(env.CI_JOB_TOKEN);
  }
  if (provider === "BITBUCKET") user = "x-token-auth";
  if (!token) return {};
  const basic = Buffer.from(`${user}:${token}`).toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    GIT_TERMINAL_PROMPT: "0",
  };
}

function defaultGit(cwd: string, authEnv: Record<string, string>): GitRunner {
  return (args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, ...authEnv },
    });
}

export async function runGitHistory(opts: HistoryOptions): Promise<GitSyncResult> {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const log: Logger = opts.logger ?? { info: (m) => console.error(m), warning: (m) => console.error(`warning: ${m}`) };
  const fetchImpl = opts.fetchImpl ?? (fetch as unknown as FetchLike);
  const sleep = opts.sleep;
  const nowMs = (opts.now ?? Date.now)();

  const apiKey = t(opts.apiKey);
  if (!apiKey) {
    log.warning("TESTCHIMP_API_KEY is not set. Add your TestChimp CI key as a CI secret to start syncing. Skipping.");
    return { status: "skipped", reason: "NO_API_KEY" };
  }
  const baseUrl = t(opts.ingressUrl) || t(opts.backendUrl) || DEFAULT_SYNC_BACKEND;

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
  if (!realSha(ctx.afterSha)) {
    log.warning("No commit sha for this run. Skipping.");
    return { status: "skipped", reason: "NO_COMMIT" };
  }
  const git = opts.git ?? defaultGit(cwd, fetchAuthEnv(env, ctx.provider));

  const retry = { sleep, onRetry: (n: number, why: string) => log.warning(`retrying (attempt ${n} failed: ${why})`) };
  const eligibility = await postJsonRetry(
    fetchImpl, baseUrl, "/api/ci/git/eligibility", apiKey,
    { repositoryFullName: ctx.repository, branch: ctx.branch, ...(ctx.hostUrl ? { hostUrl: ctx.hostUrl } : {}) },
    retry,
  );
  if (eligibility.status === 401 || eligibility.status === 403) {
    throw new Error(`eligibility auth failed HTTP ${eligibility.status}`);
  }
  if (eligibility.json.eligible === false) {
    log.info(`Skipping history: ${eligibility.json.reason || "not eligible"} (full git connection active)`);
    return { status: "skipped", reason: eligibility.json.reason || "NOT_ELIGIBLE" };
  }
  const server = eligibility.json;
  const defaultBranch = t(ctx.defaultBranch) || t(server.defaultBranch) || "main";
  const isDefaultBranch = ctx.branch === defaultBranch;

  if (!opts.skipFetch) {
    // Commit objects only (no trees, no blobs): about 0.45 KB per commit. Submodules are never touched.
    const depth = t(safe(() => git(["rev-parse", "--is-shallow-repository"]))) === "true" ? ["--unshallow"] : [];
    git(["fetch", "--no-tags", "--prune", "--no-recurse-submodules", "--filter=tree:0", ...depth,
      "origin", "+refs/heads/*:refs/remotes/origin/*"]);
  }

  const { gen } = computeGenerations(git, [ctx.afterSha]);
  const defaultRef = `refs/remotes/origin/${defaultBranch}`;
  const seeded = server.ancestrySeeded === true && !opts.forceSeed && !ctx.manual;
  const key = runKey(env, ctx.provider);
  const base = {
    provider: ctx.provider,
    repositoryFullName: ctx.repository,
    defaultBranch,
    branch: ctx.branch,
    ...(ctx.hostUrl ? { hostUrl: ctx.hostUrl } : {}),
  };
  const send = async (label: string, body: Record<string, unknown>): Promise<void> => {
    const res = await postJsonRetry(fetchImpl, baseUrl, "/api/ci/git/ref", apiKey,
      { ...base, ...body, clientRunId: `${key}:${label}` }, retry);
    if (res.status === 409) throw new SkipFull();
    if (res.status >= 400 || res.json.accepted === false) {
      throw new Error(`ref ${label} failed HTTP ${res.status}: ${JSON.stringify(res.json)}`);
    }
  };

  try {
    let sentSeed = 0;
    if (!seeded) {
      const seed = withGenerations(selectSeedCommits(git, { defaultRef, nowMs }), gen);
      const parts = chunk(seed, MAX_COMMITS_PER_MESSAGE);
      for (let i = 0; i < parts.length; i++) {
        await send(`seed-${i}`, { commits: parts[i] });
        sentSeed += parts[i].length;
      }
      log.info(`Seeded history: ${sentSeed} commits in ${parts.length} message(s)`);
    }
    const push = withGenerations(
      selectPushCommits(git, {
        after: ctx.afterSha,
        before: ctx.beforeSha,
        branchHead: t(server.branchHeadSha),
        defaultRef,
        isDefaultBranch,
      }),
      gen,
    );
    await send("push", {
      beforeSha: realSha(ctx.beforeSha) ? ctx.beforeSha : "",
      afterSha: ctx.afterSha,
      commits: push,
      seedComplete: !seeded,
    });
    log.info(`History sent: ${push.length} commit(s) for ${ctx.branch}`);
  } catch (e) {
    if (e instanceof SkipFull) {
      log.info("History refused: full git connection active");
      return { status: "skipped", reason: "FULL_GIT_CONNECTED" };
    }
    throw e;
  }
  return { status: "synced" };
}

class SkipFull extends Error {}

function safe(fn: () => string): string {
  try {
    return fn();
  } catch {
    return "";
  }
}
