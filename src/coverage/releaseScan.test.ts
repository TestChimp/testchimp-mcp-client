import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  INGEST_PATH,
  buildUploadRequests,
  runReleaseScan,
  shasFromReleaseResponse,
  type ReleaseScanDeps,
  type ScannedChangeSet,
  type ScannedChangedFunction,
} from "./releaseScan.js";

const H = "a".repeat(32);

function fn(i: number, over: Partial<ScannedChangedFunction> = {}): ScannedChangedFunction {
  return {
    functionId: String(i).padStart(32, "0"),
    bodyHashHead: H,
    bodyHashPrior: null,
    changeKind: "NEW",
    linkedFunctionId: null,
    componentName: "web",
    packageName: null,
    path: `src/f${i}.ts`,
    language: "typescript",
    signature: `f${i}()`,
    name: `f${i}`,
    kind: "function",
    startLine: 1,
    endLine: 3,
    executableLineCount: 2,
    directive: null,
    edgeRuntime: false,
    ...over,
  };
}

function cs(n: number, deleted = 0, over: Partial<ScannedChangeSet> = {}): ScannedChangeSet {
  return {
    scannerVersion: "1",
    headSha: "h".repeat(40),
    priorSha: "p".repeat(40),
    firstRelease: false,
    changed: Array.from({ length: n }, (_, i) => fn(i)),
    deleted: Array.from({ length: deleted }, (_, i) => ({
      functionId: String(i + 9000).padStart(32, "0"),
      componentName: "web",
      path: "src/old.ts",
      signature: `old${i}()`,
      name: `old${i}`,
      kind: "function",
    })),
    ...over,
  };
}

describe("buildUploadRequests", () => {
  it("splits into chunks sharing one upload id", () => {
    const reqs = buildUploadRequests(cs(5, 2), { release: "1.0", maxPerRequest: 3, uploadId: "u1" });
    assert.equal(reqs.length, 3);
    assert.deepEqual(reqs.map((r) => r.chunkIndex), [0, 1, 2]);
    assert.ok(reqs.every((r) => r.chunkCount === 3 && r.uploadId === "u1" && r.releaseVersion === "1.0"));
    const total = reqs.reduce((n, r) => n + (r.changed as unknown[]).length + (r.deleted as unknown[]).length, 0);
    assert.equal(total, 7);
  });

  it("sends one request for an empty change set", () => {
    const reqs = buildUploadRequests(cs(0), { release: "1.0" });
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0].chunkCount, 1);
  });

  it("maps fields to the proto JSON shape and clips long text", () => {
    const long = "x".repeat(2000);
    const [req] = buildUploadRequests(
      cs(0, 0, { changed: [fn(1, { signature: long, name: long, changeKind: "SIGNATURE_CHANGED", linkedFunctionId: "L", bodyHashPrior: H })] }),
      { release: "1.0" },
    );
    const c = (req.changed as Record<string, unknown>[])[0];
    assert.equal(c.changeKind, "CODE_CHANGE_SIGNATURE_CHANGED");
    assert.equal((c.displaySignature as string).length, 1000);
    assert.equal((c.name as string).length, 500, "the server rejects names over 512 characters");
    assert.equal(c.linkedFunctionId, "L");
    assert.equal(c.bodyHashPrior, H);
    assert.equal("directive" in c, false);
    assert.equal(req.priorSha, "p".repeat(40));
  });

  it("omits priorSha on a first release", () => {
    const [req] = buildUploadRequests(cs(1, 0, { priorSha: null, firstRelease: true }), { release: "1.0" });
    assert.equal("priorSha" in req, false);
    assert.equal(req.firstRelease, true);
    assert.equal(req.coverageScope, "CODE_COVERAGE_SCOPE_CHANGED");
  });

  it("marks ALL scope on upload", () => {
    const [req] = buildUploadRequests(cs(1), { release: "1.0", scope: "all" });
    assert.equal(req.coverageScope, "CODE_COVERAGE_SCOPE_ALL");
  });
});

describe("shasFromReleaseResponse", () => {
  it("reads head and resolved prior", () => {
    const r = shasFromReleaseResponse(
      JSON.stringify({ release: { summary: { gitCommitSha: "abc" }, resolvedPriorGitCommitSha: "def" } }),
    );
    assert.deepEqual(r, { headSha: "abc", priorSha: "def" });
    assert.equal(
      shasFromReleaseResponse(JSON.stringify({ release: { resolvedPriorReleaseVersion: "1.0" } })).priorReleaseVersion,
      "1.0",
    );
  });
  it("tolerates junk", () => {
    assert.deepEqual(shasFromReleaseResponse("nope"), {});
  });
});

function deps(over: Partial<ReleaseScanDeps> = {}) {
  const posts: { path: string; body: any }[] = [];
  const scans: any[] = [];
  const d: ReleaseScanDeps = {
    scan: async (i) => {
      scans.push(i);
      return cs(2, 0, { headSha: i.headSha, priorSha: i.priorSha, firstRelease: !i.priorSha });
    },
    fetchRelease: async () => JSON.stringify({ release: { summary: { gitCommitSha: "HEAD1" }, resolvedPriorGitCommitSha: "PRIOR1" } }),
    resolveHead: async () => "LOCALHEAD",
    commitBefore: async () => undefined,
    post: async (path, body) => {
      posts.push({ path, body });
      return "{}";
    },
    log: () => {},
    ...over,
  };
  return { d, posts, scans };
}

describe("runReleaseScan", () => {
  it("uses the release's commits and uploads", async () => {
    const { d, posts, scans } = deps();
    const r = await runReleaseScan({ release: "1.1" }, d);
    assert.deepEqual([scans[0].headSha, scans[0].priorSha], ["HEAD1", "PRIOR1"]);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, INGEST_PATH);
    assert.equal(r.uploaded, true);
    assert.equal(r.firstRelease, false);
  });

  it("explicit shas skip the release lookup (CI keys)", async () => {
    let fetched = false;
    const { d, scans } = deps({ fetchRelease: async () => ((fetched = true), "{}") });
    await runReleaseScan({ release: "1.1", headSha: "H", priorSha: "P" }, d);
    assert.equal(fetched, false);
    assert.deepEqual([scans[0].headSha, scans[0].priorSha], ["H", "P"]);
  });

  it("refuses to guess when the release is unreadable and no shas were given", async () => {
    const { d, scans } = deps({ fetchRelease: async () => { throw new Error("403"); } });
    await assert.rejects(runReleaseScan({ release: "1.1" }, d), /--head-sha and --prior-sha/);
    assert.equal(scans.length, 0);
  });

  it("a readable release with no prior is a first release at its commit", async () => {
    const { d, scans } = deps({
      fetchRelease: async () => JSON.stringify({ release: { summary: { gitCommitSha: "H0" } } }),
    });
    const r = await runReleaseScan({ release: "1.0" }, d);
    assert.deepEqual([scans[0].headSha, scans[0].priorSha], ["H0", null]);
    assert.equal(r.firstRelease, true);
  });

  it("refuses when a prior release exists but has no commit", async () => {
    const { d } = deps({
      fetchRelease: async () =>
        JSON.stringify({ release: { summary: { gitCommitSha: "H0" }, resolvedPriorReleaseVersion: "1.0" } }),
    });
    await assert.rejects(runReleaseScan({ release: "1.1" }, d), /no git commit recorded/);
  });

  const window = (w: Record<string, unknown>) =>
    JSON.stringify({ release: { summary: { gitCommitSha: "H1" }, ...w } });

  it("the first real release counts every function as changed", async () => {
    const { d, scans } = deps({ fetchRelease: async () => window({ changeWindowFirstRelease: true }) });
    const r = await runReleaseScan({ release: "1.0" }, d);
    assert.deepEqual([scans[0].headSha, scans[0].priorSha], ["H1", null]);
    assert.equal(r.firstRelease, true);
  });

  it("an anchor without a commit starts the window at the last commit before its creation", async () => {
    let asked: [string, number] | undefined;
    const { d, scans } = deps({
      fetchRelease: async () =>
        window({ changeWindowFirstRelease: false, changeWindowPriorReleaseVersion: "1.0", changeWindowPriorCreatedMillis: "1700000000000" }),
      commitBefore: async (h, ms) => ((asked = [h, ms]), "DATED"),
    });
    const r = await runReleaseScan({ release: "1.1" }, d);
    assert.deepEqual(asked, ["H1", 1700000000000]);
    assert.deepEqual([scans[0].headSha, scans[0].priorSha], ["H1", "DATED"]);
    assert.equal(r.firstRelease, false);
  });

  it("an anchor created before any commit means everything changed", async () => {
    const { d, scans } = deps({
      fetchRelease: async () =>
        window({ changeWindowFirstRelease: false, changeWindowPriorReleaseVersion: "1.0", changeWindowPriorCreatedMillis: "5" }),
    });
    const r = await runReleaseScan({ release: "1.1" }, d);
    assert.equal(scans[0].priorSha, null);
    assert.equal(r.firstRelease, true);
  });

  it("an anchor with a commit uses it and never asks git for a date", async () => {
    const { d, scans } = deps({
      fetchRelease: async () =>
        window({ changeWindowFirstRelease: false, changeWindowPriorGitCommitSha: "P9", changeWindowPriorCreatedMillis: "5" }),
      commitBefore: async () => { throw new Error("should not be called"); },
    });
    await runReleaseScan({ release: "1.1" }, d);
    assert.equal(scans[0].priorSha, "P9");
  });

  it("refuses when the anchor has neither a commit nor a creation time", async () => {
    const { d } = deps({
      fetchRelease: async () => window({ changeWindowFirstRelease: false, changeWindowPriorReleaseVersion: "1.0" }),
    });
    await assert.rejects(runReleaseScan({ release: "1.1" }, d), /--first-release/);
  });

  it("an explicit --prior-sha still wins over the window", async () => {
    const { d, scans } = deps({ fetchRelease: async () => window({ changeWindowFirstRelease: true }) });
    await runReleaseScan({ release: "1.1", headSha: "H", priorSha: "P" }, d);
    assert.equal(scans[0].priorSha, "P");
  });

  it("falls back to the local HEAD with --first-release when the release is unreadable", async () => {
    const { d, scans } = deps({ fetchRelease: async () => { throw new Error("403"); } });
    await runReleaseScan({ release: "1.0", firstRelease: true }, d);
    assert.deepEqual([scans[0].headSha, scans[0].priorSha], ["LOCALHEAD", null]);
  });

  it("--first-release ignores a known prior", async () => {
    const { d, scans } = deps();
    await runReleaseScan({ release: "1.1", firstRelease: true }, d);
    assert.equal(scans[0].priorSha, null);
  });

  it("dry run uploads nothing", async () => {
    const { d, posts } = deps();
    const r = await runReleaseScan({ release: "1.1", dryRun: true }, d);
    assert.equal(posts.length, 0);
    assert.equal(r.uploaded, false);
  });

  it("--scope all inventories every function and uploads ALL universe", async () => {
    const { d, posts, scans } = deps();
    const r = await runReleaseScan({ release: "1.1", scope: "all" }, d);
    assert.equal(scans[0].priorSha, null);
    assert.equal(r.scope, "all");
    assert.equal(r.firstRelease, true);
    assert.equal(posts[0].body.coverageScope, "CODE_COVERAGE_SCOPE_ALL");
  });

  it("default scope is changed", async () => {
    const { d, posts } = deps();
    const r = await runReleaseScan({ release: "1.1" }, d);
    assert.equal(r.scope, "changed");
    assert.equal(posts[0].body.coverageScope, "CODE_COVERAGE_SCOPE_CHANGED");
  });
});
