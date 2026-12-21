import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import type { FetchLike, GitRunner } from "./core.js";
import {
  chunk,
  computeGenerations,
  fetchAuthEnv,
  runGitHistory,
  runKey,
  selectPushCommits,
  selectSeedCommits,
} from "./history.js";
import { isRetryableStatus, postJsonRetry } from "./http.js";

const ZERO = "0".repeat(40);

function makeRepo(): { dir: string; git: GitRunner; sha: Record<string, string> } {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tc-git-history-"));
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  };
  const git: GitRunner = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q"]);
  git(["symbolic-ref", "HEAD", "refs/heads/main"]);
  const sha: Record<string, string> = {};
  let n = 0;
  const commit = (name: string, subject: string): void => {
    n++;
    const d = `2026-01-${String(10 + n).padStart(2, "0")}T00:00:00Z`;
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", subject], {
      cwd: dir, env: { ...env, GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d },
    });
    sha[name] = git(["rev-parse", "HEAD"]).trim();
  };
  commit("A", "root commit\n\nbody line that must not be sent");
  commit("B", "second");
  commit("C", "third");
  git(["update-ref", "refs/remotes/origin/main", sha.C]);
  git(["checkout", "-q", "-b", "feature", sha.B]);
  commit("F1", "feature one");
  commit("F2", "feature two");
  git(["update-ref", "refs/remotes/origin/feature", sha.F2]);
  git(["checkout", "-q", "main"]);
  const d = "2026-01-20T00:00:00Z";
  execFileSync("git", ["merge", "-q", "--no-ff", "-m", "merge feature", "feature"], {
    cwd: dir, env: { ...env, GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d },
  });
  sha.M = git(["rev-parse", "HEAD"]).trim();
  git(["update-ref", "refs/remotes/origin/main", sha.M]);
  return { dir, git, sha };
}

describe("history: generations", () => {
  it("roots are 1, children 1 + max parent, merges take the longest side", () => {
    const { git, sha } = makeRepo();
    const { gen } = computeGenerations(git, [sha.M]);
    assert.equal(gen.get(sha.A), 1);
    assert.equal(gen.get(sha.B), 2);
    assert.equal(gen.get(sha.C), 3);
    assert.equal(gen.get(sha.F1), 3);
    assert.equal(gen.get(sha.F2), 4);
    assert.equal(gen.get(sha.M), 5); // 1 + max(C=3, F2=4)
  });
});

describe("history: commit selection", () => {
  it("sends only the first line of the message and the direct parents", () => {
    const { git, sha } = makeRepo();
    const out = selectPushCommits(git, {
      after: sha.M, before: "", branchHead: "", defaultRef: "refs/remotes/origin/main", isDefaultBranch: true,
    });
    const root = out.find((c) => c.sha === sha.A)!;
    assert.equal(root.subject, "root commit");
    assert.deepEqual(root.parentShas, []);
    const merge = out.find((c) => c.sha === sha.M)!;
    assert.deepEqual([...merge.parentShas].sort(), [sha.C, sha.F2].sort());
  });

  it("a push on the default branch excludes the previous head but not origin/<default>", () => {
    const { git, sha } = makeRepo();
    const out = selectPushCommits(git, {
      after: sha.M, before: sha.C, branchHead: "", defaultRef: "refs/remotes/origin/main", isDefaultBranch: true,
    });
    assert.deepEqual(out.map((c) => c.sha).sort(), [sha.F1, sha.F2, sha.M].sort());
  });

  it("a feature branch push excludes commits already on the default branch", () => {
    const { git, sha } = makeRepo();
    git(["update-ref", "refs/remotes/origin/main", sha.C]);
    const out = selectPushCommits(git, {
      after: sha.F2, before: ZERO, branchHead: "", defaultRef: "refs/remotes/origin/main", isDefaultBranch: false,
    });
    assert.deepEqual(out.map((c) => c.sha).sort(), [sha.F1, sha.F2].sort());
  });

  it("the stored branch head bounds the push when before_sha is useless (force push, new branch)", () => {
    const { git, sha } = makeRepo();
    const out = selectPushCommits(git, {
      after: sha.M, before: ZERO, branchHead: sha.C, defaultRef: "refs/remotes/origin/main", isDefaultBranch: true,
    });
    assert.ok(!out.some((c) => [sha.A, sha.B, sha.C].includes(c.sha)));
  });

  it("an unknown before_sha is ignored instead of failing the run", () => {
    const { git, sha } = makeRepo();
    const out = selectPushCommits(git, {
      after: sha.C, before: "f".repeat(40), branchHead: "", defaultRef: "refs/remotes/origin/main", isDefaultBranch: true,
    });
    assert.equal(out.length, 3);
  });

  it("the seed covers the default branch, the active branch and the fork point", () => {
    const { git, sha } = makeRepo();
    const nowMs = Date.parse("2026-02-01T00:00:00Z");
    const out = selectSeedCommits(git, { defaultRef: "refs/remotes/origin/main", nowMs });
    const shas = new Set(out.map((c) => c.sha));
    for (const k of ["A", "B", "C", "F1", "F2", "M"]) assert.ok(shas.has(sha[k]), `missing ${k}`);
    assert.equal(shas.size, out.length, "no duplicates");
  });

  it("branches inactive for more than 90 days are not seeded", () => {
    const { git, sha } = makeRepo();
    git(["update-ref", "refs/remotes/origin/main", sha.C]);
    const nowMs = Date.parse("2027-06-01T00:00:00Z");
    const out = selectSeedCommits(git, { defaultRef: "refs/remotes/origin/main", nowMs });
    assert.ok(!out.some((c) => c.sha === sha.F2));
  });

  it("chunk splits into groups of at most the given size", () => {
    assert.deepEqual(chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  });
});

describe("history: retries", () => {
  it("retries 5xx, 429 and network errors with the same body, then succeeds", async () => {
    const bodies: string[] = [];
    let n = 0;
    const fetchImpl: FetchLike = async (_u, init) => {
      bodies.push(init.body ?? "");
      n++;
      if (n === 1) throw new Error("ECONNRESET");
      if (n === 2) return { status: 503, text: async () => "" };
      if (n === 3) return { status: 429, text: async () => "" };
      return { status: 200, text: async () => '{"accepted":true}' };
    };
    const sleeps: number[] = [];
    const res = await postJsonRetry(fetchImpl, "https://x", "/r", "k", { a: 1 }, { sleep: async (ms) => void sleeps.push(ms) });
    assert.equal(res.status, 200);
    assert.equal(new Set(bodies).size, 1);
    assert.deepEqual(sleeps, [8000, 16000, 32000]);
  });

  it("does not retry a 4xx", async () => {
    let n = 0;
    const fetchImpl: FetchLike = async () => (n++, { status: 400, text: async () => "{}" });
    const res = await postJsonRetry(fetchImpl, "https://x", "/r", "k", {}, { sleep: async () => {} });
    assert.equal(res.status, 400);
    assert.equal(n, 1);
    assert.equal(isRetryableStatus(404), false);
    assert.equal(isRetryableStatus(500), true);
  });

  it("gives up after the attempt limit and says which route failed", async () => {
    const fetchImpl: FetchLike = async () => { throw new Error("down"); };
    await assert.rejects(
      postJsonRetry(fetchImpl, "https://x", "/api/ci/git/ref", "k", {}, { attempts: 3, sleep: async () => {} }),
      /\/api\/ci\/git\/ref failed after 3 attempts/,
    );
  });
});

describe("history: run key and auth", () => {
  it("is stable across a re-run of the same CI attempt and differs across attempts", () => {
    const a = runKey({ GITHUB_RUN_ID: "10", GITHUB_RUN_ATTEMPT: "1" }, "GITHUB");
    assert.equal(a, runKey({ GITHUB_RUN_ID: "10", GITHUB_RUN_ATTEMPT: "1" }, "GITHUB"));
    assert.notEqual(a, runKey({ GITHUB_RUN_ID: "10", GITHUB_RUN_ATTEMPT: "2" }, "GITHUB"));
    assert.match(runKey({ CI_PIPELINE_ID: "5", CI_JOB_ID: "9" }, "GITLAB"), /^gl-5-9$/);
  });

  it("the token goes in a git config header, never into the argument list or URL", () => {
    const e = fetchAuthEnv({ GITHUB_TOKEN: "secret-token" }, "GITHUB");
    assert.equal(e.GIT_CONFIG_KEY_0, "http.extraHeader");
    assert.match(e.GIT_CONFIG_VALUE_0, /^Authorization: Basic /);
    assert.ok(!JSON.stringify(Object.keys(e)).includes("secret-token"));
    assert.deepEqual(fetchAuthEnv({}, "GITHUB"), {});
  });
});

describe("runGitHistory", () => {
  const ghEnv = (sha: string, before: string): Record<string, string> => ({
    GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "o/r", GITHUB_REF_NAME: "main",
    GITHUB_SHA: sha, GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "1", TESTCHIMP_GIT_BEFORE_SHA: before,
  });
  const quiet = { info() {}, warning() {} };

  function fake(eligibility: Record<string, unknown>) {
    const calls: { route: string; body: any }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const route = url.replace(/^https:\/\/x/, "");
      const body = JSON.parse(init.body ?? "{}");
      calls.push({ route, body });
      if (route === "/api/ci/git/eligibility") return { status: 200, text: async () => JSON.stringify(eligibility) };
      return { status: 200, text: async () => '{"accepted":true}' };
    };
    return { calls, fetchImpl };
  }

  it("seeds when the server has no ancestry, then sends the push", async () => {
    const { git, sha } = makeRepo();
    const { calls, fetchImpl } = fake({ eligible: true, defaultBranch: "main" });
    const r = await runGitHistory({
      apiKey: "k", ingressUrl: "https://x", env: ghEnv(sha.M, sha.C), git, fetchImpl, logger: quiet,
      skipFetch: true, now: () => Date.parse("2026-02-01T00:00:00Z"), sleep: async () => {},
      readEvent: () => ({ repository: { default_branch: "main" } }),
    });
    assert.equal(r.status, "synced");
    const refs = calls.filter((c) => c.route === "/api/ci/git/ref");
    assert.equal(refs[0].body.clientRunId, "gh-7-1:seed-0");
    assert.equal(refs[refs.length - 1].body.clientRunId, "gh-7-1:push");
    assert.equal(refs[refs.length - 1].body.seedComplete, true);
    assert.equal(refs[refs.length - 1].body.afterSha, sha.M);
    const sent = refs[0].body.commits as { sha: string; generation: number }[];
    assert.equal(sent.find((c) => c.sha === sha.M)!.generation, 5);
    assert.ok(!JSON.stringify(refs).includes("body line that must not be sent"));
  });

  it("an already seeded project gets only the push", async () => {
    const { git, sha } = makeRepo();
    const { calls, fetchImpl } = fake({ eligible: true, defaultBranch: "main", ancestrySeeded: true, branchHeadSha: sha.C });
    await runGitHistory({
      apiKey: "k", ingressUrl: "https://x", env: ghEnv(sha.M, sha.C), git, fetchImpl, logger: quiet, skipFetch: true,
      sleep: async () => {},
    });
    const refs = calls.filter((c) => c.route === "/api/ci/git/ref");
    assert.equal(refs.length, 1);
    assert.equal(refs[0].body.seedComplete, false);
    assert.deepEqual((refs[0].body.commits as { sha: string }[]).map((c) => c.sha).sort(), [sha.F1, sha.F2, sha.M].sort());
  });

  it("skips quietly without a key, with a full connection, or without a branch", async () => {
    const { git, sha } = makeRepo();
    assert.equal((await runGitHistory({ apiKey: "", env: ghEnv(sha.M, ""), git, logger: quiet })).reason, "NO_API_KEY");
    const { fetchImpl } = fake({ eligible: false, reason: "FULL_GIT_CONNECTED" });
    const r = await runGitHistory({ apiKey: "k", ingressUrl: "https://x", env: ghEnv(sha.M, ""), git, fetchImpl, logger: quiet, skipFetch: true, sleep: async () => {} });
    assert.equal(r.reason, "FULL_GIT_CONNECTED");
    const noBranch = { ...ghEnv(sha.M, ""), GITHUB_REF_NAME: "" };
    assert.equal((await runGitHistory({ apiKey: "k", env: noBranch, git, logger: quiet })).reason, "NO_BRANCH");
  });

  it("a 409 from the ref endpoint means a full connection appeared: skip, do not fail", async () => {
    const { git, sha } = makeRepo();
    const fetchImpl: FetchLike = async (url) =>
      url.endsWith("/eligibility")
        ? { status: 200, text: async () => '{"eligible":true}' }
        : { status: 409, text: async () => '{"reason":"FULL_GIT_CONNECTED"}' };
    const r = await runGitHistory({ apiKey: "k", ingressUrl: "https://x", env: ghEnv(sha.M, sha.C), git, fetchImpl, logger: quiet, skipFetch: true, sleep: async () => {} });
    assert.equal(r.reason, "FULL_GIT_CONNECTED");
  });
});
