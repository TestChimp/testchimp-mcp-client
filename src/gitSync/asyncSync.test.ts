import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runGitSync, type FetchLike, type GitRunner } from "./core.js";
import { pollSyncResult } from "./http.js";

function repoDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tc-async-sync-"));
  mkdirSync(path.join(dir, ".testchimp"));
  writeFileSync(path.join(dir, ".testchimp/git-sync.yml"), "tests_folder: tests\nplans_folder: plans\n");
  mkdirSync(path.join(dir, "tests"));
  mkdirSync(path.join(dir, "plans"));
  writeFileSync(path.join(dir, "tests/a.spec.ts"), "test('a')");
  return dir;
}

interface Call {
  method: string;
  route: string;
  body: any;
}

/** 202 + eventId for sync posts, then `pendingPolls` x 202 on the result GET before the final 200. */
function queuedServer(calls: Call[], opts: { pendingPolls: number; result?: unknown; neverFinishes?: boolean }): FetchLike {
  let polls = 0;
  return async (url, init) => {
    const route = new URL(url).pathname;
    calls.push({ method: init.method ?? "GET", route, body: init.body ? JSON.parse(init.body) : undefined });
    if (route === "/api/ci/git/sync" && init.method === "POST") {
      return { status: 202, text: async () => JSON.stringify({ accepted: true, pending: true, eventId: "ci-git-sync-abc" }) };
    }
    if (route.startsWith("/api/ci/git/sync/")) {
      polls++;
      if (opts.neverFinishes || polls <= opts.pendingPolls) {
        return { status: 202, text: async () => JSON.stringify({ accepted: true, pending: true }) };
      }
      return { status: 200, text: async () => JSON.stringify(opts.result ?? { accepted: true, appliedCount: 1 }) };
    }
    return { status: 200, text: async () => JSON.stringify({ eligible: true, registered: true }) };
  };
}

const gitlabEnv = {
  GITLAB_CI: "true",
  CI_PROJECT_PATH: "grp/app",
  CI_COMMIT_BRANCH: "feature",
  CI_DEFAULT_BRANCH: "develop",
  CI_COMMIT_BEFORE_SHA: "aaa",
  CI_COMMIT_SHA: "bbb",
};
const git: GitRunner = (args) => {
  if (args[0] === "cat-file") return "";
  if (args[0] === "diff") return "M\ttests/a.spec.ts\n";
  throw new Error("unexpected git " + args.join(" "));
};

describe("durable (queued) sync", () => {
  it("polls the result until the consumer has applied the sync", async () => {
    const calls: Call[] = [];
    const warnings: string[] = [];
    const res = await runGitSync({
      apiKey: "k",
      cwd: repoDir(),
      env: gitlabEnv,
      logger: { info() {}, warning: (m) => void warnings.push(m) },
      git,
      fetchImpl: queuedServer(calls, { pendingPolls: 2 }),
      sleep: async () => {},
      pollIntervalMs: 1,
    });
    assert.equal(res.status, "synced");
    const polls = calls.filter((c) => c.method === "GET");
    assert.equal(polls.length, 3);
    assert.ok(polls.every((p) => p.route === "/api/ci/git/sync/ci-git-sync-abc"));
    assert.deepEqual(warnings, []);
  });

  it("sends a run id so a retried post is deduplicated, and a new run gets a new one", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const calls: Call[] = [];
      await runGitSync({
        apiKey: "k", cwd: repoDir(), env: gitlabEnv, logger: { info() {}, warning() {} }, git,
        fetchImpl: queuedServer(calls, { pendingPolls: 0 }), sleep: async () => {}, pollIntervalMs: 1,
      });
      ids.push(calls.find((c) => c.method === "POST" && c.route === "/api/ci/git/sync")!.body.clientRunId);
    }
    assert.ok(ids[0] && ids[1] && ids[0] !== ids[1]);
  });

  it("does not fail the job when the result never arrives, and says so", async () => {
    const calls: Call[] = [];
    const warnings: string[] = [];
    const res = await runGitSync({
      apiKey: "k", cwd: repoDir(), env: gitlabEnv, logger: { info() {}, warning: (m) => void warnings.push(m) }, git,
      fetchImpl: queuedServer(calls, { pendingPolls: 0, neverFinishes: true }), sleep: async () => {}, pollIntervalMs: 60_000,
    });
    assert.equal(res.status, "synced");
    assert.ok(warnings.some((w) => w.includes("did not finish")));
  });

  it("pollSyncResult returns null after the deadline", async () => {
    const fetchImpl: FetchLike = async () => ({ status: 202, text: async () => "{}" });
    assert.equal(await pollSyncResult(fetchImpl, "https://x", "k", "e", { sleep: async () => {}, intervalMs: 10, timeoutMs: 30 }), null);
  });

  it("pollSyncResult surfaces a final non-retryable status", async () => {
    const fetchImpl: FetchLike = async () => ({ status: 403, text: async () => '{"error":"no"}' });
    const res = await pollSyncResult(fetchImpl, "https://x", "k", "e", { sleep: async () => {} });
    assert.equal(res?.status, 403);
  });
});
