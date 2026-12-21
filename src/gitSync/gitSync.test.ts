import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadGitSyncConfig, parseGitSyncYaml } from "./config.js";
import {
  collectBaseline,
  filterAllowlisted,
  filterRemovedAllowlisted,
  parseNameStatus,
  pickDiffBase,
  readTextFile,
  resolveDefaultBranch,
  runGitSync,
  syncBaseUrl,
  type FetchLike,
  type GitRunner,
} from "./core.js";
import { contextFromEnv } from "./providers.js";

describe("syncBaseUrl", () => {
  it("defaults to the prod ingest edge", () => {
    assert.equal(syncBaseUrl(), "https://ingress.testchimp.io");
    assert.equal(syncBaseUrl("  ", ""), "https://ingress.testchimp.io");
  });

  it("maps a TestChimp featureservice backend to its ingress host", () => {
    assert.equal(syncBaseUrl(undefined, "https://featureservice.testchimp.io"), "https://ingress.testchimp.io");
    assert.equal(
      syncBaseUrl(undefined, "https://featureservice-staging.testchimp.io/"),
      "https://ingress-staging.testchimp.io"
    );
  });

  it("keeps an explicit ingress URL and a self-hosted backend as they are", () => {
    assert.equal(syncBaseUrl("https://edge.example.com", "https://featureservice.testchimp.io"), "https://edge.example.com");
    assert.equal(syncBaseUrl(undefined, "https://testchimp.corp.example:8443"), "https://testchimp.corp.example:8443");
  });
});

const ZERO = "0000000000000000000000000000000000000000";

function repoDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tc-git-sync-"));
  mkdirSync(path.join(dir, ".testchimp"));
  writeFileSync(path.join(dir, ".testchimp/git-sync.yml"), "tests_folder: tests\nplans_folder: plans\n");
  mkdirSync(path.join(dir, "tests"));
  mkdirSync(path.join(dir, "plans"));
  writeFileSync(path.join(dir, "tests/a.spec.ts"), "test('a')");
  writeFileSync(path.join(dir, "plans/p.plan.md"), "# plan");
  return dir;
}

interface Call {
  route: string;
  body: any;
  key: string;
}

function fakeFetch(handlers: Record<string, (body: any) => { status: number; json: unknown }>, calls: Call[]): FetchLike {
  return async (url, init) => {
    const route = new URL(url).pathname;
    const body = JSON.parse(init.body ?? "{}");
    calls.push({ route, body, key: init.headers["TestChimp-Api-Key"] });
    const out = (handlers[route] ?? (() => ({ status: 200, json: {} })))(body);
    return { status: out.status, text: async () => JSON.stringify(out.json) };
  };
}

const warnings: string[] = [];
const quiet = { info() {}, warning: (m: string) => void warnings.push(m) };
const noGit: GitRunner = () => {
  throw new Error("no");
};

describe("git-sync config", () => {
  it("parses scalars, block lists, inline lists, quotes and comments", () => {
    const doc = parseGitSyncYaml(
      [
        "# mapped folders",
        "testsFolder: tests # trailing",
        'plans_folder: "plans dir"',
        "openapiRootPaths:",
        "  - services/api/openapi.yaml",
        "  - 'other/spec.json'",
        "defaultBranch: main",
        "inline: [a, 'b', c]",
      ].join("\n"),
    );
    assert.equal(doc.testsFolder, "tests");
    assert.equal(doc.plans_folder, "plans dir");
    assert.deepEqual(doc.openapiRootPaths, ["services/api/openapi.yaml", "other/spec.json"]);
    assert.equal(doc.defaultBranch, "main");
    assert.deepEqual(doc.inline, ["a", "b", "c"]);
  });

  it("treats an empty list key as an empty list", () => {
    assert.deepEqual(parseGitSyncYaml("openapiRootPaths:\n# - nothing\ntestsFolder: t").openapiRootPaths, []);
  });
});

describe("git-sync providers", () => {
  it("reads GitLab CI variables", () => {
    const ctx = contextFromEnv({
      GITLAB_CI: "true",
      CI_PROJECT_PATH: "grp/app",
      CI_COMMIT_BRANCH: "feature",
      CI_DEFAULT_BRANCH: "develop",
      CI_COMMIT_BEFORE_SHA: "aaa",
      CI_COMMIT_SHA: "bbb",
      CI_SERVER_URL: "https://gitlab.example.com",
    });
    assert.equal(ctx.provider, "GITLAB");
    assert.equal(ctx.repository, "grp/app");
    assert.equal(ctx.defaultBranch, "develop");
    assert.equal(ctx.hostUrl, "https://gitlab.example.com");
    assert.equal(ctx.manual, false);
  });

  it("flags manual runs: GitLab web/api/trigger pipelines and GitHub workflow_dispatch", () => {
    const gl = (source: string) => contextFromEnv({ GITLAB_CI: "true", CI_PROJECT_PATH: "g/a", CI_PIPELINE_SOURCE: source });
    for (const source of ["web", "api", "trigger"]) assert.equal(gl(source).manual, true, source);
    for (const source of ["push", "merge_request_event", "schedule"]) assert.equal(gl(source).manual, false, source);
    const gh = (name: string) => contextFromEnv({ GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "a/b", GITHUB_EVENT_NAME: name });
    assert.equal(gh("workflow_dispatch").manual, true);
    assert.equal(gh("push").manual, false);
  });

  it("reads the GitHub default branch and before-sha from the event payload", () => {
    const ctx = contextFromEnv(
      { GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "o/r", GITHUB_REF_NAME: "f", GITHUB_SHA: "s", GITHUB_EVENT_PATH: "/e" },
      () => ({ before: "bef", repository: { default_branch: "trunk" } }),
    );
    assert.equal(ctx.provider, "GITHUB");
    assert.equal(ctx.defaultBranch, "trunk");
    assert.equal(ctx.beforeSha, "bef");
  });

  it("Bitbucket exposes no before-sha or default branch; TESTCHIMP_GIT_* overrides win", () => {
    const ctx = contextFromEnv({
      BITBUCKET_PIPELINE_UUID: "{u}",
      BITBUCKET_REPO_FULL_NAME: "ws/app",
      BITBUCKET_BRANCH: "f",
      BITBUCKET_COMMIT: "c",
      TESTCHIMP_GIT_DEFAULT_BRANCH: "main",
    });
    assert.equal(ctx.provider, "BITBUCKET");
    assert.equal(ctx.beforeSha, "");
    assert.equal(ctx.defaultBranch, "main");
  });
});

describe("git-sync run", () => {
  it("a missing key skips with a warning instead of failing", async () => {
    warnings.length = 0;
    const res = await runGitSync({ apiKey: "", env: {}, logger: quiet });
    assert.deepEqual(res, { status: "skipped", reason: "NO_API_KEY" });
    assert.match(warnings[0], /TESTCHIMP_API_KEY/);
  });

  it("a full git connection halts the run before register or sync", async () => {
    const calls: Call[] = [];
    const res = await runGitSync({
      apiKey: "k",
      cwd: repoDir(),
      env: { GITLAB_CI: "true", CI_PROJECT_PATH: "g/a", CI_COMMIT_BRANCH: "main", CI_COMMIT_SHA: "s1" },
      logger: quiet,
      git: () => "",
      fetchImpl: fakeFetch(
        { "/api/ci/git/eligibility": () => ({ status: 200, json: { eligible: false, reason: "FULL_GIT_CONNECTED" } }) },
        calls,
      ),
    });
    assert.equal(res.status, "skipped");
    assert.equal(res.reason, "FULL_GIT_CONNECTED");
    assert.deepEqual(calls.map((c) => c.route), ["/api/ci/git/eligibility"]);
  });

  it("gitlab run: registers with provider and host, then syncs only mapped files from the diff", async () => {
    const calls: Call[] = [];
    const git: GitRunner = (args) => {
      if (args[0] === "cat-file") return "";
      if (args[0] === "diff") return "M\ttests/a.spec.ts\nM\tREADME.md\nD\tplans/old.plan.md\n";
      throw new Error("unexpected git " + args.join(" "));
    };
    const res = await runGitSync({
      apiKey: "secret",
      cwd: repoDir(),
      env: {
        GITLAB_CI: "true",
        CI_PROJECT_PATH: "grp/app",
        CI_COMMIT_BRANCH: "feature",
        CI_DEFAULT_BRANCH: "develop",
        CI_COMMIT_BEFORE_SHA: "aaa",
        CI_COMMIT_SHA: "bbb",
        CI_SERVER_URL: "https://gitlab.example.com",
      },
      logger: quiet,
      git,
      fetchImpl: fakeFetch(
        {
          "/api/ci/git/eligibility": () => ({ status: 200, json: { eligible: true } }),
          "/api/ci/git/register": () => ({ status: 200, json: { registered: true } }),
          "/api/ci/git/sync": () => ({ status: 200, json: { accepted: true, appliedCount: 1, removedCount: 1 } }),
        },
        calls,
      ),
    });
    assert.equal(res.status, "synced");
    assert.deepEqual(calls.map((c) => c.route), ["/api/ci/git/eligibility", "/api/ci/git/register", "/api/ci/git/sync"]);
    assert.ok(calls.every((c) => c.key === "secret"));
    assert.equal(calls[1].body.provider, "GITLAB");
    assert.equal(calls[1].body.defaultBranch, "develop");
    assert.equal(calls[1].body.hostUrl, undefined);
    const sync = calls[2].body;
    assert.equal(sync.hostUrl, "https://gitlab.example.com");
    assert.equal(sync.branch, "feature");
    assert.equal(sync.baseline, false);
    assert.deepEqual(sync.files.map((f: { path: string }) => f.path), ["tests/a.spec.ts"]);
    assert.deepEqual(sync.removedPaths, ["plans/old.plan.md"]);
  });

  it("without a usable diff base the mapped folders are uploaded in full", async () => {
    const calls: Call[] = [];
    await runGitSync({
      apiKey: "k",
      cwd: repoDir(),
      env: {
        BITBUCKET_PIPELINE_UUID: "{u}",
        BITBUCKET_REPO_FULL_NAME: "ws/app",
        BITBUCKET_BRANCH: "feature",
        BITBUCKET_COMMIT: "c1",
      },
      logger: quiet,
      git: (args) => {
        if (args[0] === "symbolic-ref") return "origin/main\n";
        throw new Error("no");
      },
      fetchImpl: fakeFetch({ "/api/ci/git/sync": () => ({ status: 200, json: { accepted: true } }) }, calls),
    });
    const sync = calls.find((c) => c.route === "/api/ci/git/sync")!.body;
    assert.equal(sync.baseline, true);
    assert.equal(sync.defaultBranch, "main");
    assert.deepEqual(sync.files.map((f: { path: string }) => f.path).sort(), ["plans/p.plan.md", "tests/a.spec.ts"]);
  });

  it("a sync failure fails the run", async () => {
    await assert.rejects(
      runGitSync({
        apiKey: "k",
        cwd: repoDir(),
        env: { TESTCHIMP_GIT_REPOSITORY: "o/r", TESTCHIMP_GIT_BRANCH: "main", TESTCHIMP_GIT_AFTER_SHA: "x" },
        logger: quiet,
        git: noGit,
        fetchImpl: fakeFetch({ "/api/ci/git/sync": () => ({ status: 500, json: { accepted: false } }) }, []),
      }),
      /sync failed HTTP 500/,
    );
  });

  it("a rejected key fails the run", async () => {
    await assert.rejects(
      runGitSync({
        apiKey: "bad",
        cwd: repoDir(),
        env: { TESTCHIMP_GIT_REPOSITORY: "o/r", TESTCHIMP_GIT_BRANCH: "main" },
        logger: quiet,
        git: () => "",
        fetchImpl: fakeFetch({ "/api/ci/git/eligibility": () => ({ status: 401, json: {} }) }, []),
      }),
      /eligibility auth failed HTTP 401/,
    );
  });
});

describe("git-sync helpers", () => {
  it("pickDiffBase: before-sha first, server sha only on the default branch and only as an ancestor", () => {
    const have = new Set(["aaa", "last"]);
    const git: GitRunner = (args) => {
      if (args[0] === "cat-file") {
        if (have.has(args[2].replace("^{commit}", ""))) return "";
        throw new Error("missing");
      }
      if (args[0] === "merge-base") return "";
      throw new Error("unexpected");
    };
    assert.equal(pickDiffBase({ afterSha: "bbb", beforeSha: "aaa" }, { lastSyncCommitSha: "last" }, false, git), "aaa");
    assert.equal(pickDiffBase({ afterSha: "bbb", beforeSha: ZERO }, { lastSyncCommitSha: "last" }, true, git), "last");
    assert.equal(pickDiffBase({ afterSha: "bbb", beforeSha: "" }, { lastSyncCommitSha: "last" }, false, git), "");
    assert.equal(pickDiffBase({ afterSha: "bbb", beforeSha: "gone" }, { lastSyncCommitSha: "nope" }, true, git), "");
    assert.equal(pickDiffBase({ afterSha: "", beforeSha: "aaa" }, {}, true, git), "");
  });

  it("resolveDefaultBranch: provider, then config, then origin/HEAD, then server, then main", () => {
    const none = { defaultBranch: "" };
    assert.equal(resolveDefaultBranch({ defaultBranch: "p" }, { defaultBranch: "c" }, { defaultBranch: "s" }, noGit), "p");
    assert.equal(resolveDefaultBranch(none, { defaultBranch: "c" }, { defaultBranch: "s" }, noGit), "c");
    assert.equal(resolveDefaultBranch(none, none, { defaultBranch: "s" }, () => "origin/trunk\n"), "trunk");
    assert.equal(resolveDefaultBranch(none, none, { defaultBranch: "s" }, noGit), "s");
    assert.equal(resolveDefaultBranch(none, none, {}, noGit), "main");
  });

  it("filterAllowlisted keeps only changed files under the tests and plans folders", () => {
    const cfg = { testsFolder: "tests", plansFolder: "plans", openapiRootPaths: ["api/openapi.yaml"], defaultBranch: "" };
    assert.deepEqual(
      filterAllowlisted(["tests/a.ts", "plans/x.md", "api/openapi.yaml", "src/app.ts", "testsx/a.ts"], cfg),
      ["tests/a.ts", "plans/x.md"],
    );
  });

  it("filterAllowlisted skips .testchimp folders inside the mapped folders", () => {
    const cfg = { testsFolder: "tests", plansFolder: "plans", openapiRootPaths: [], defaultBranch: "" };
    assert.deepEqual(
      filterAllowlisted(
        ["tests/.testchimp/coverage/raw/b1/s.json", "tests/sub/.testchimp/x", "plans/.testchimp/y", "tests/.testchimpx/z", "tests/a.ts"],
        cfg,
      ),
      ["tests/.testchimpx/z", "tests/a.ts"],
    );
    assert.deepEqual(filterRemovedAllowlisted(["tests/.testchimp/coverage/raw/b1/s.json", "src/x.ts"], cfg), [
      "tests/.testchimp/coverage/raw/b1/s.json",
    ]);
  });

  it("collectBaseline never walks .testchimp folders inside the mapped folders", () => {
    const cwd = repoDir();
    mkdirSync(path.join(cwd, "tests/.testchimp/coverage/raw/b1"), { recursive: true });
    writeFileSync(path.join(cwd, "tests/.testchimp/coverage/raw/b1/s.json"), "{}");
    const baseline = collectBaseline({ testsFolder: "tests", plansFolder: "plans", openapiRootPaths: [], defaultBranch: "" }, cwd);
    assert.deepEqual(baseline.sort(), ["plans/p.plan.md", "tests/a.spec.ts"]);
  });

  it("a diff that adds raw coverage under the tests folder syncs only the real test changes", async () => {
    const cwd = repoDir();
    const calls: Call[] = [];
    const git: GitRunner = (args) => {
      if (args[0] === "cat-file") return "";
      if (args[0] === "diff")
        return [
          "M\ttests/a.spec.ts",
          "A\ttests/.testchimp/coverage/raw/b1/s.json",
          "R100\ttests/moved.spec.ts\ttests/.testchimp/moved.spec.ts",
        ].join("\n");
      throw new Error(`unexpected git ${args.join(" ")}`);
    };
    const res = await runGitSync({
      cwd,
      apiKey: "secret",
      env: {
        GITLAB_CI: "true",
        CI_PROJECT_PATH: "grp/app",
        CI_COMMIT_BRANCH: "feature",
        CI_DEFAULT_BRANCH: "develop",
        CI_COMMIT_BEFORE_SHA: "aaa",
        CI_COMMIT_SHA: "bbb",
      },
      logger: quiet,
      git,
      fetchImpl: fakeFetch(
        {
          "/api/ci/git/eligibility": () => ({ status: 200, json: { eligible: true } }),
          "/api/ci/git/register": () => ({ status: 200, json: { registered: true } }),
          "/api/ci/git/sync": () => ({ status: 200, json: { accepted: true, appliedCount: 1 } }),
        },
        calls,
      ),
    });
    assert.equal(res.status, "synced");
    const sync = calls.find((c) => c.route === "/api/ci/git/sync")!.body;
    assert.deepEqual(sync.files.map((f: { path: string }) => f.path), ["tests/a.spec.ts"]);
    assert.deepEqual(sync.removedPaths, ["tests/moved.spec.ts"]);
  });

  it("parseNameStatus handles renames, deletes and modifications", () => {
    const out = parseNameStatus("R100\told/a.ts\tnew/a.ts\nD\tgone.ts\nM\tkept.ts\n");
    assert.deepEqual(out.addedOrModified, ["new/a.ts", "kept.ts"]);
    assert.deepEqual(out.removed, ["gone.ts"]);
    assert.deepEqual(out.renamedFrom, { "new/a.ts": "old/a.ts" });
  });

  it("git-sync.yml paths outside the repository are refused", () => {
    for (const bad of ["../secrets", "/etc", "tests/../../x", "C:/Windows"]) {
      const cwd = repoDir();
      writeFileSync(path.join(cwd, ".testchimp/git-sync.yml"), `testsFolder: "${bad}"\n`);
      assert.throws(() => loadGitSyncConfig(".testchimp/git-sync.yml", cwd), /inside the repository/, bad);
    }
  });

  it("git-sync.yml paths are normalised", () => {
    const cwd = repoDir();
    writeFileSync(path.join(cwd, ".testchimp/git-sync.yml"), "testsFolder: ./e2e/\nplansFolder: plans/\n");
    const cfg = loadGitSyncConfig(".testchimp/git-sync.yml", cwd);
    assert.equal(cfg.testsFolder, "e2e");
    assert.equal(cfg.plansFolder, "plans");
  });

  it("symlinks under mapped folders are never read or uploaded", () => {
    const cwd = repoDir();
    const outside = mkdtempSync(path.join(os.tmpdir(), "tc-outside-"));
    writeFileSync(path.join(outside, "secret.txt"), "TOKEN");
    symlinkSync(path.join(outside, "secret.txt"), path.join(cwd, "tests/leak.spec.ts"));
    symlinkSync(outside, path.join(cwd, "tests/linked-dir"));
    assert.equal(readTextFile("tests/leak.spec.ts", cwd), null);
    assert.equal(readTextFile("tests/linked-dir/secret.txt", cwd), null);
    const baseline = collectBaseline({ testsFolder: "tests", plansFolder: "plans", openapiRootPaths: [], defaultBranch: "" }, cwd);
    assert.deepEqual(baseline.sort(), ["plans/p.plan.md", "tests/a.spec.ts"]);
    assert.equal(readTextFile("tests/a.spec.ts", cwd)?.content, "test('a')");
  });
});
