import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { addOpenapiTrees, assertFitsOneSyncRequest, MAX_SYNC_REQUEST_BYTES, collectBaseline, listTriggerPaths, MAX_SYNC_FILES, runGitSync, selectOpenapiFiles, type FetchLike, type GitRunner } from "./core.js";
import { expandOpenapiRoots, extractLocalRefs, globMatcher, isGlob, resolveRefClosure, type RefClosure } from "./openapi.js";

function write(dir: string, rel: string, content: string): void {
  const abs = path.join(dir, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

/** Monorepo: two specs, shared schemas outside either spec's folder, an unrelated yaml. */
function monorepo(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tc-oas-"));
  write(dir, ".testchimp/git-sync.yml", "testsFolder: tests\nopenapiRootPaths:\n  - services/*/openapi.yaml\n");
  write(dir, "tests/a.spec.ts", "test('a')");
  write(
    dir,
    "services/billing/openapi.yaml",
    'openapi: 3.0.0\npaths:\n  /pay: { $ref: "./paths/pay.yaml" }\ncomponents:\n  schemas:\n    Money: { $ref: "../../shared/money.yaml#/Money" }\n',
  );
  write(dir, "services/billing/paths/pay.yaml", "post: { responses: { '200': { description: ok } } }\n");
  write(dir, "services/users/openapi.yaml", "openapi: 3.0.0\ncomponents:\n  schemas:\n    Money: { $ref: '/shared/money.yaml#/Money' }\n");
  write(dir, "shared/money.yaml", "Money: { $ref: 'base.yaml#/Base' }\n");
  write(dir, "shared/base.yaml", "Base: { type: object }\n");
  write(dir, "config/ci.yaml", "name: not a spec\n");
  return dir;
}

function logger() {
  const warnings: string[] = [];
  return { info() {}, warning: (m: string) => void warnings.push(m), warnings };
}
const noGit: GitRunner = () => {
  throw new Error("no git");
};

describe("git-sync openapi roots", () => {
  it("globMatcher: * stays in a folder, ** crosses folders, {a,b}, ?, classes and dotfolders work", () => {
    const m = (g: string, p: string) => globMatcher(g)(p);
    assert.ok(m("services/*/openapi.yaml", "services/billing/openapi.yaml"));
    assert.ok(!m("services/*/openapi.yaml", "services/a/b/openapi.yaml"));
    assert.ok(m("**/openapi.{yaml,json}", "openapi.json"));
    assert.ok(m("**/openapi.{yaml,json}", "a/b/openapi.yaml"));
    assert.ok(!m("**/openapi.{yaml,json}", "a/openapi.yml"));
    assert.ok(m("api/v?.yaml", "api/v2.yaml"));
    assert.ok(m("api/[^x]*.yaml", "api/a.yaml"));
    assert.ok(!m("api/[^x]*.yaml", "api/xa.yaml"));
    assert.ok(!m("a.yaml", "aXyaml"), "dots are literal");
    assert.ok(m("**/openapi.yaml", ".github/openapi.yaml"), "dotfolders match");
    assert.ok(isGlob("a/*.yaml") && isGlob("a/{b,c}.yaml") && !isGlob("a/b.yaml"));
  });

  it("a glob expands to the OpenAPI roots only, not other YAML next to them", () => {
    const cwd = monorepo();
    write(cwd, "services/users/fragment.yaml", "just: a fragment\n");
    assert.deepEqual(expandOpenapiRoots(["services/*/*.yaml"], { cwd, git: noGit, log: logger() }), [
      "services/billing/openapi.yaml",
      "services/users/openapi.yaml",
    ]);
  });

  it("a folder entry expands to every spec root under it; a missing entry warns", () => {
    const cwd = monorepo();
    const log = logger();
    assert.deepEqual(expandOpenapiRoots(["services", "nope.yaml"], { cwd, git: noGit, log }), [
      "services/billing/openapi.yaml",
      "services/users/openapi.yaml",
    ]);
    assert.match(log.warnings.join("\n"), /nope\.yaml.*not found/);
  });

  it("globs use git ls-files when available, so untracked build output never matches", () => {
    const cwd = monorepo();
    write(cwd, "build/services/x/openapi.yaml", "openapi: 3.0.0\n");
    const git: GitRunner = (args) => {
      assert.deepEqual(args, ["ls-files", "-z"]);
      return ["services/billing/openapi.yaml", "services/users/openapi.yaml"].join("\0") + "\0";
    };
    assert.deepEqual(expandOpenapiRoots(["**/openapi.yaml"], { cwd, git, log: logger() }), [
      "services/billing/openapi.yaml",
      "services/users/openapi.yaml",
    ]);
  });

  it("the closure follows relative, absolute and nested refs anywhere in the repo", () => {
    const cwd = monorepo();
    const billing = resolveRefClosure("services/billing/openapi.yaml", cwd);
    assert.equal(billing.complete, true);
    assert.deepEqual(billing.files, [
      "services/billing/openapi.yaml",
      "services/billing/paths/pay.yaml",
      "shared/money.yaml",
      "shared/base.yaml",
    ]);
    assert.deepEqual(resolveRefClosure("services/users/openapi.yaml", cwd).files, [
      "services/users/openapi.yaml",
      "shared/money.yaml",
      "shared/base.yaml",
    ]);
  });

  it("the closure is incomplete for missing, escaping, symlinked or non-spec refs; remote refs only warn", () => {
    const cwd = monorepo();
    rmSync(path.join(cwd, "shared/base.yaml"));
    let c = resolveRefClosure("services/users/openapi.yaml", cwd);
    assert.equal(c.complete, false);
    assert.match(c.problems.join("\n"), /shared\/base\.yaml.*referenced from shared\/money\.yaml/);

    write(cwd, "services/users/openapi.yaml", "openapi: 3.0.0\na: { $ref: '../../../outside.yaml' }\n");
    c = resolveRefClosure("services/users/openapi.yaml", cwd);
    assert.equal(c.complete, false);
    assert.match(c.problems.join("\n"), /outside the repository/);

    const outside = mkdtempSync(path.join(os.tmpdir(), "tc-outside-"));
    writeFileSync(path.join(outside, "secret.yaml"), "TOKEN: 1\n");
    symlinkSync(path.join(outside, "secret.yaml"), path.join(cwd, "shared/link.yaml"));
    write(cwd, "services/users/openapi.yaml", "openapi: 3.0.0\na: { $ref: '/shared/link.yaml' }\n");
    c = resolveRefClosure("services/users/openapi.yaml", cwd);
    assert.equal(c.complete, false);
    assert.ok(!c.files.includes("shared/link.yaml"), "a symlink is never read");

    write(cwd, "services/users/openapi.yaml", "openapi: 3.0.0\na: { $ref: 'notes.md' }\n");
    assert.equal(resolveRefClosure("services/users/openapi.yaml", cwd).complete, false);

    write(cwd, "services/users/openapi.yaml", "openapi: 3.0.0\na: { $ref: 'https://example.com/x.yaml#/A' }\nb: { $ref: '#/local' }\n");
    c = resolveRefClosure("services/users/openapi.yaml", cwd);
    assert.equal(c.complete, true);
    assert.match(c.problems.join("\n"), /remote \$ref/);
  });

  it("a ref cycle terminates", () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "tc-oas-cycle-"));
    write(cwd, "a.yaml", "openapi: 3.0.0\nx: { $ref: 'b.yaml#/y' }\n");
    write(cwd, "b.yaml", "y: { $ref: 'a.yaml#/x' }\n");
    assert.deepEqual(resolveRefClosure("a.yaml", cwd).files, ["a.yaml", "b.yaml"]);
  });

  it("selectOpenapiFiles sends a whole tree when any file in it changed, and skips incomplete trees", () => {
    const closure = (root: string, files: string[], complete = true): RefClosure => ({ root, files, complete, problems: [] });
    const closures = new Map<string, RefClosure>([
      ["a/openapi.yaml", closure("a/openapi.yaml", ["a/openapi.yaml", "shared/s.yaml"])],
      ["b/openapi.yaml", closure("b/openapi.yaml", ["b/openapi.yaml"])],
      ["c/openapi.yaml", closure("c/openapi.yaml", ["c/openapi.yaml"], false)],
    ]);
    assert.deepEqual(selectOpenapiFiles(closures, ["shared/s.yaml"]), ["a/openapi.yaml", "shared/s.yaml"]);
    assert.deepEqual(selectOpenapiFiles(closures, ["README.md"]), []);
    assert.deepEqual(selectOpenapiFiles(closures, ["c/openapi.yaml"]), []);
  });

  const ciEnv = { GITLAB_CI: "true", CI_PROJECT_PATH: "g/a", CI_COMMIT_BRANCH: "main", CI_COMMIT_SHA: "s2", CI_COMMIT_BEFORE_SHA: "s1" };
  const fetchWith = (calls: { route: string; body: any }[]): FetchLike => async (url, init) => {
    const route = new URL(url).pathname;
    calls.push({ route, body: JSON.parse(init.body ?? "{}") });
    const json =
      route === "/api/ci/git/eligibility" ? { eligible: true } : route === "/api/ci/git/register" ? { registered: true } : { accepted: true };
    return { status: 200, text: async () => JSON.stringify(json) };
  };

  it("run: baseline uploads each root with refs from outside its folder; register reports the concrete roots", async () => {
    const cwd = monorepo();
    const calls: { route: string; body: any }[] = [];
    const res = await runGitSync({
      apiKey: "k",
      cwd,
      env: ciEnv,
      logger: logger(),
      git: noGit,
      forceBaseline: true,
      fetchImpl: fetchWith(calls),
    });
    assert.equal(res.status, "synced");
    assert.deepEqual(calls.find((c) => c.route === "/api/ci/git/register")!.body.openapiRootPaths, [
      "services/billing/openapi.yaml",
      "services/users/openapi.yaml",
    ]);
    const sync = calls.find((c) => c.route === "/api/ci/git/sync")!.body;
    assert.deepEqual(sync.files.map((f: { path: string }) => f.path).sort(), [
      "services/billing/openapi.yaml",
      "services/billing/paths/pay.yaml",
      "services/users/openapi.yaml",
      "shared/base.yaml",
      "shared/money.yaml",
      "tests/a.spec.ts",
    ]);
  });

  it("run: a change to a shared file re-sends every tree that uses it, and nothing else", async () => {
    const cwd = monorepo();
    write(cwd, "services/other/openapi.yaml", "openapi: 3.0.0\n");
    const calls: { route: string; body: any }[] = [];
    const git: GitRunner = (args) => {
      if (args[0] === "cat-file") return "";
      if (args[0] === "diff") return "M\tshared/base.yaml\nM\tREADME.md\n";
      throw new Error("unexpected git " + args.join(" "));
    };
    const res = await runGitSync({ apiKey: "k", cwd, env: ciEnv, logger: logger(), git, fetchImpl: fetchWith(calls) });
    assert.equal(res.status, "synced");
    const sync = calls.find((c) => c.route === "/api/ci/git/sync")!.body;
    assert.equal(sync.baseline, false);
    assert.deepEqual(sync.files.map((f: { path: string }) => f.path).sort(), [
      "services/billing/openapi.yaml",
      "services/billing/paths/pay.yaml",
      "services/users/openapi.yaml",
      "shared/base.yaml",
      "shared/money.yaml",
    ]);
  });

  it("run: a root with a dangling ref is skipped with a warning and the rest still syncs", async () => {
    const cwd = monorepo();
    rmSync(path.join(cwd, "shared/base.yaml"));
    write(cwd, "services/ok/openapi.yaml", "openapi: 3.0.0\n");
    const calls: { route: string; body: any }[] = [];
    const log = logger();
    await runGitSync({ apiKey: "k", cwd, env: ciEnv, logger: log, git: noGit, forceBaseline: true, fetchImpl: fetchWith(calls) });
    const sync = calls.find((c) => c.route === "/api/ci/git/sync")!.body;
    assert.deepEqual(sync.files.map((f: { path: string }) => f.path).sort(), ["services/ok/openapi.yaml", "tests/a.spec.ts"]);
    assert.match(log.warnings.join("\n"), /shared\/base\.yaml/);
    assert.match(log.warnings.join("\n"), /services\/billing\/openapi\.yaml: skipped/);
  });

  it("collectBaseline lists only the mapped folders when there are no OpenAPI roots", () => {
    const cwd = monorepo();
    assert.deepEqual(collectBaseline({ testsFolder: "tests", plansFolder: "", openapiRootPaths: [], defaultBranch: "" }, cwd), [
      "tests/a.spec.ts",
    ]);
  });

  it("listTriggerPaths covers the mapped folders, every referenced folder and the config", () => {
    const cwd = monorepo();
    assert.deepEqual(listTriggerPaths(".testchimp/git-sync.yml", cwd, noGit, logger()), [
      "services/billing/**",
      "services/users/**",
      "shared/**",
      "tests/**",
      ".testchimp/git-sync.yml",
    ]);
  });
});

describe("ref vectors (shared with the server and the GitHub Action)", () => {
  const vectors = JSON.parse(
    readFileSync(path.join(process.cwd(), "src/gitSync/ref-vectors.json"), "utf8"),
  ) as { refs: { name: string; path: string; content: string; expected: string[] }[] };
  for (const v of vectors.refs) {
    it(v.name, () => {
      assert.deepEqual([...extractLocalRefs(v.content, v.path).paths].sort(), [...v.expected].sort());
    });
  }

  it("a cyclic or heavily aliased document cannot hang the walk", () => {
    const start = Date.now();
    const lines = ["a: &a ['x','x','x','x','x','x','x','x','x']"];
    for (let i = 1; i <= 40; i++) {
      const prev = i === 1 ? "a" : `b${i - 1}`;
      lines.push(`b${i}: &b${i} [${Array(9).fill("*" + prev).join(",")}]`);
    }
    lines.push("r: { $ref: 'ok.yaml' }");
    extractLocalRefs(lines.join("\n"), "api/o.yaml");
    assert.deepEqual(extractLocalRefs("a: &a [*a, { $ref: 'c.yaml' }]\n", "o.yaml").paths, ["c.yaml"]);
    assert.ok(Date.now() - start < 2000);
  });
});

describe("git-sync openapi negation", () => {
  it("a negated pattern is ignored with a warning instead of matching everything else", () => {
    const cwd = monorepo();
    const log = logger();
    assert.deepEqual(expandOpenapiRoots(["!services/billing/openapi.yaml"], { cwd, git: noGit, log }), []);
    assert.match(log.warnings.join("\n"), /negated patterns are not supported/);
  });
});

describe("git-sync request limits", () => {
  it("an OpenAPI tree that would push the request over the server's file limit is skipped whole, never partly", () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "tc-oas-limit-"));
    write(cwd, "a.yaml", "openapi: 3.0.0\n");
    write(cwd, "b.yaml", "openapi: 3.0.0\n");
    write(cwd, "b2.yaml", "x: 1\n");
    const files = Array.from({ length: MAX_SYNC_FILES - 2 }, (_, i) => ({ path: `tests/t${i}.ts`, content: "x" }));
    const log = logger();
    addOpenapiTrees(
      files,
      [
        { root: "a.yaml", files: ["a.yaml"], complete: true, problems: [] },
        { root: "b.yaml", files: ["b.yaml", "b2.yaml"], complete: true, problems: [] },
      ],
      cwd,
      log,
    );
    assert.equal(files.length, MAX_SYNC_FILES - 1);
    assert.ok(files.some((f) => f.path === "a.yaml") && !files.some((f) => f.path === "b.yaml" || f.path === "b2.yaml"));
    assert.match(log.warnings.join("\n"), /b\.yaml: skipped, it does not fit/);
  });

  it("an OpenAPI tree within the content limit but over the request size once escaped is skipped", () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "tc-oas-bytes-"));
    write(cwd, "a.yaml", "openapi: 3.0.0\n");
    const files = [{ path: "tests/big.ts", content: "\n".repeat(15 * 1024 * 1024) }];
    const log = logger();
    addOpenapiTrees(files, [{ root: "a.yaml", files: ["a.yaml"], complete: true, problems: [] }], cwd, log);
    assert.deepEqual(files.map((f) => f.path), ["tests/big.ts"]);
    assert.match(log.warnings.join("\n"), /a\.yaml: skipped, it does not fit/);
  });

  it("tests and plans that cannot fit one request fail before sending, naming the largest files", () => {
    const small = { path: "tests/a.spec.ts", content: "test('a')" };
    assert.doesNotThrow(() => assertFitsOneSyncRequest([small]));
    const raw = { path: "tests/.cache/raw.json", content: "\"".repeat(MAX_SYNC_REQUEST_BYTES / 2 + 1) };
    assert.throws(() => assertFitsOneSyncRequest([small, raw]), /does not fit in one request.*Largest: tests\/\.cache\/raw\.json/);
  });
});

describe("git-sync server-reported OpenAPI gaps", () => {
  const ciEnv = { GITLAB_CI: "true", CI_PROJECT_PATH: "g/a", CI_COMMIT_BRANCH: "main", CI_COMMIT_SHA: "s2", CI_COMMIT_BEFORE_SHA: "s1" };
  type Gap = { rootPath: string; missingPaths: string[] };

  /** Fake server: each sync call is answered with the next scripted `openapiGaps` list (none once the script runs out). */
  const gapFetch = (calls: { route: string; body: any }[], script: Gap[][]): FetchLike => {
    let syncs = 0;
    return async (url, init) => {
      const route = new URL(url).pathname;
      calls.push({ route, body: JSON.parse(init.body ?? "{}") });
      const json =
        route === "/api/ci/git/eligibility"
          ? { eligible: true }
          : route === "/api/ci/git/register"
            ? { registered: true }
            : { accepted: true, openapiGaps: script[syncs++] ?? [] };
      return { status: 200, text: async () => JSON.stringify(json) };
    };
  };

  const gapRepo = (): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tc-oas-gap-"));
    write(dir, ".testchimp/git-sync.yml", "testsFolder: tests\nopenapiRootPaths:\n  - api/openapi.yaml\n");
    write(dir, "tests/a.spec.ts", "test('a')");
    write(dir, "api/openapi.yaml", "openapi: 3.0.0\npaths: {}\n");
    write(dir, "hidden/extra.yaml", "Extra: { $ref: './deeper.yaml#/D' }\n");
    write(dir, "hidden/deeper.yaml", "D: { type: string }\n");
    return dir;
  };
  const sentSyncs = (calls: { route: string; body: any }[]) => calls.filter((c) => c.route === "/api/ci/git/sync").map((c) => c.body);
  const paths = (body: any): string[] => body.files.map((f: { path: string }) => f.path).sort();

  it("uploads the files the server asks for, then the next level, in follow-up syncs", async () => {
    const cwd = gapRepo();
    const calls: { route: string; body: any }[] = [];
    const log = logger();
    const fetchImpl = gapFetch(calls, [
      [{ rootPath: "api/openapi.yaml", missingPaths: ["hidden/extra.yaml"] }],
      [{ rootPath: "api/openapi.yaml", missingPaths: ["hidden/deeper.yaml"] }],
      [],
    ]);
    const res = await runGitSync({ apiKey: "k", cwd, env: ciEnv, logger: log, git: noGit, forceBaseline: true, fetchImpl });
    assert.equal(res.status, "synced");
    const syncs = sentSyncs(calls);
    assert.equal(syncs.length, 3);
    assert.equal(syncs[0].openapiFollowup, undefined);
    assert.equal(syncs[1].openapiFollowup, true);
    assert.equal(syncs[1].baseline, false);
    assert.deepEqual(syncs[1].openapiRootPaths, ["api/openapi.yaml"]);
    assert.deepEqual(paths(syncs[1]), ["api/openapi.yaml", "hidden/extra.yaml"]);
    assert.deepEqual(paths(syncs[2]), ["api/openapi.yaml", "hidden/deeper.yaml", "hidden/extra.yaml"]);
    assert.equal(syncs[1].removedPaths, undefined, "a follow-up never carries tests, plans or removals");
    assert.deepEqual(log.warnings, []);
  });

  it("a request the client will not read warns, sends no follow-up and does not fail the run", async () => {
    const cwd = gapRepo();
    write(cwd, "secrets.txt", "nope");
    const calls: { route: string; body: any }[] = [];
    const log = logger();
    const asked = ["../outside.yaml", "/etc/passwd.yaml", "secrets.txt", "hidden/missing.yaml", "a//b.yaml"];
    const fetchImpl = gapFetch(calls, [[{ rootPath: "api/openapi.yaml", missingPaths: asked }]]);
    const res = await runGitSync({ apiKey: "k", cwd, env: ciEnv, logger: log, git: noGit, forceBaseline: true, fetchImpl });
    assert.equal(res.status, "synced");
    assert.equal(sentSyncs(calls).length, 1);
    assert.match(log.warnings.join("\n"), /api\/openapi\.yaml: not synced.*cannot be read from this checkout/);
  });

  it("stops after the round limit and says what is still missing", async () => {
    const cwd = gapRepo();
    write(cwd, "hidden/extra2.yaml", "X: {}\n");
    write(cwd, "hidden/deeper2.yaml", "Y: {}\n");
    const calls: { route: string; body: any }[] = [];
    const log = logger();
    const gap = (p: string): Gap[] => [{ rootPath: "api/openapi.yaml", missingPaths: [p] }];
    const fetchImpl = gapFetch(calls, [gap("hidden/extra.yaml"), gap("hidden/deeper.yaml"), gap("hidden/extra2.yaml"), gap("hidden/deeper2.yaml")]);
    const res = await runGitSync({ apiKey: "k", cwd, env: ciEnv, logger: log, git: noGit, forceBaseline: true, fetchImpl });
    assert.equal(res.status, "synced");
    assert.equal(sentSyncs(calls).length, 4, "initial sync plus 3 follow-ups");
    assert.match(log.warnings.join("\n"), /still missing hidden\/deeper2\.yaml/);
  });
});

describe("git-sync manual runs", () => {
  it("a workflow_dispatch / web pipeline run is a full resync even when the push diff would be empty", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "tc-manual-"));
    write(cwd, ".testchimp/git-sync.yml", "testsFolder: tests\nopenapiRootPaths:\n  - api/openapi.yaml\n");
    write(cwd, "tests/a.spec.ts", "test('a')");
    write(cwd, "api/openapi.yaml", "openapi: 3.0.0\npaths: {}\n");
    const calls: { route: string; body: any }[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      const route = new URL(url).pathname;
      calls.push({ route, body: JSON.parse(init.body ?? "{}") });
      const json = route === "/api/ci/git/eligibility" ? { eligible: true } : route === "/api/ci/git/register" ? { registered: true } : { accepted: true };
      return { status: 200, text: async () => JSON.stringify(json) };
    };
    const git: GitRunner = (args) => {
      if (args[0] === "cat-file") return "";
      if (args[0] === "diff") return "";
      throw new Error("unexpected git " + args.join(" "));
    };
    const env = { GITLAB_CI: "true", CI_PROJECT_PATH: "g/a", CI_COMMIT_BRANCH: "main", CI_COMMIT_SHA: "s2", CI_COMMIT_BEFORE_SHA: "s1", CI_PIPELINE_SOURCE: "web" };
    const res = await runGitSync({ apiKey: "k", cwd, env, logger: logger(), git, fetchImpl });
    assert.equal(res.status, "synced");
    const sync = calls.find((c) => c.route === "/api/ci/git/sync")!.body;
    assert.equal(sync.baseline, true);
    assert.deepEqual(sync.files.map((f: { path: string }) => f.path).sort(), ["api/openapi.yaml", "tests/a.spec.ts"]);
  });
});
