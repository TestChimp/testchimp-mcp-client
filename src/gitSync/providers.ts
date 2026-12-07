import { readFileSync } from "node:fs";

/**
 * CI provider adapters for `testchimp git-sync`: map a CI system's environment variables to a
 * provider-neutral run context. Any field may be "" when the provider does not expose it; the core
 * fills gaps from git-sync.yml, git and the server.
 *
 * Mirrors actions/restricted-git-sync/src/providers.js in the TestChimp monorepo (same test vectors).
 */

export type GitProviderName = "GITHUB" | "GITLAB" | "BITBUCKET";

export interface GitRunContext {
  provider: GitProviderName;
  repository: string;
  defaultBranch: string;
  branch: string;
  beforeSha: string;
  afterSha: string;
  hostUrl: string;
  /** A run somebody started on purpose (GitHub workflow_dispatch, GitLab web/api/trigger pipeline): always a full resync. */
  manual: boolean;
}

export type Env = Record<string, string | undefined>;
export type EventReader = (file: string) => { before?: string; repository?: { default_branch?: string } } | null;

const t = (s: string | undefined): string => (s ?? "").trim();

function readJsonFile(file: string): ReturnType<EventReader> {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function normalizeProvider(raw: string | undefined): GitProviderName | "" {
  const v = t(raw).toUpperCase();
  return v === "GITHUB" || v === "GITLAB" || v === "BITBUCKET" ? v : "";
}

export function detectProvider(env: Env): GitProviderName | "" {
  const forced = normalizeProvider(env.TESTCHIMP_GIT_PROVIDER);
  if (forced) return forced;
  if (t(env.GITHUB_ACTIONS) === "true") return "GITHUB";
  if (t(env.GITLAB_CI) === "true") return "GITLAB";
  if (t(env.BITBUCKET_PIPELINE_UUID) || t(env.BITBUCKET_BUILD_NUMBER)) return "BITBUCKET";
  return "";
}

export function githubContext(env: Env, readEvent: EventReader = readJsonFile): GitRunContext {
  const eventPath = t(env.GITHUB_EVENT_PATH);
  const event = (eventPath && readEvent(eventPath)) || {};
  return {
    provider: "GITHUB",
    repository: t(env.GITHUB_REPOSITORY),
    // GitHub does not export the default branch as an env var; it only exists in the event payload.
    defaultBranch: t(event.repository?.default_branch),
    branch: t(env.GITHUB_REF_NAME) || t(env.GITHUB_HEAD_REF),
    beforeSha: t(event.before),
    afterSha: t(env.GITHUB_SHA),
    hostUrl: t(env.GITHUB_SERVER_URL),
    manual: t(env.GITHUB_EVENT_NAME) === "workflow_dispatch",
  };
}

export function gitlabContext(env: Env): GitRunContext {
  return {
    provider: "GITLAB",
    repository: t(env.CI_PROJECT_PATH),
    defaultBranch: t(env.CI_DEFAULT_BRANCH),
    branch: t(env.CI_COMMIT_BRANCH) || t(env.CI_COMMIT_REF_NAME),
    beforeSha: t(env.CI_COMMIT_BEFORE_SHA),
    afterSha: t(env.CI_COMMIT_SHA),
    hostUrl: t(env.CI_SERVER_URL),
    manual: ["web", "api", "trigger"].includes(t(env.CI_PIPELINE_SOURCE)),
  };
}

export function bitbucketContext(env: Env): GitRunContext {
  // Bitbucket Pipelines exposes neither the previous commit nor the default branch.
  return {
    provider: "BITBUCKET",
    repository: t(env.BITBUCKET_REPO_FULL_NAME),
    defaultBranch: "",
    branch: t(env.BITBUCKET_BRANCH),
    beforeSha: "",
    afterSha: t(env.BITBUCKET_COMMIT),
    hostUrl: "",
    // No pipeline-type variable: the manual (custom) pipeline passes --force-baseline instead.
    manual: false,
  };
}

export function genericContext(env: Env): GitRunContext {
  return {
    provider: normalizeProvider(env.TESTCHIMP_GIT_PROVIDER) || "GITHUB",
    repository: t(env.TESTCHIMP_GIT_REPOSITORY),
    defaultBranch: t(env.TESTCHIMP_GIT_DEFAULT_BRANCH),
    branch: t(env.TESTCHIMP_GIT_BRANCH),
    beforeSha: t(env.TESTCHIMP_GIT_BEFORE_SHA),
    afterSha: t(env.TESTCHIMP_GIT_AFTER_SHA),
    hostUrl: t(env.TESTCHIMP_GIT_HOST_URL),
    manual: false,
  };
}

export function contextFromEnv(env: Env, readEvent?: EventReader): GitRunContext {
  const provider = detectProvider(env);
  let ctx: GitRunContext;
  if (provider === "GITHUB" && t(env.GITHUB_ACTIONS) === "true") ctx = githubContext(env, readEvent);
  else if (provider === "GITLAB" && t(env.GITLAB_CI) === "true") ctx = gitlabContext(env);
  else if (provider === "BITBUCKET" && (t(env.BITBUCKET_PIPELINE_UUID) || t(env.BITBUCKET_BUILD_NUMBER))) {
    ctx = bitbucketContext(env);
  } else ctx = genericContext(env);
  // Explicit TESTCHIMP_GIT_* values always win, so any CI can override what was detected.
  const overrides: Partial<Record<keyof GitRunContext, string>> = {
    repository: t(env.TESTCHIMP_GIT_REPOSITORY),
    defaultBranch: t(env.TESTCHIMP_GIT_DEFAULT_BRANCH),
    branch: t(env.TESTCHIMP_GIT_BRANCH),
    beforeSha: t(env.TESTCHIMP_GIT_BEFORE_SHA),
    afterSha: t(env.TESTCHIMP_GIT_AFTER_SHA),
    hostUrl: t(env.TESTCHIMP_GIT_HOST_URL),
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v) (ctx as unknown as Record<string, string>)[k] = v;
  }
  return ctx;
}
