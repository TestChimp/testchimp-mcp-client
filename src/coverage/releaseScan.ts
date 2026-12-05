/**
 * `testchimp coverage release-scan`: compute which functions changed in a release (client side, from git
 * objects) and upload that change set. The server stores hashes, signatures, paths and line numbers only.
 *
 * The scanner lives in `@testchimp/code-coverage`, loaded lazily so the rest of the CLI works without it.
 */

import { randomUUID } from "node:crypto";

/** Structural copy of the scanner's ChangeSet, so this module compiles and tests without the package. */
export interface ScannedChangedFunction {
  functionId: string;
  bodyHashHead: string;
  bodyHashPrior: string | null;
  changeKind: "NEW" | "MODIFIED" | "MOVED" | "SIGNATURE_CHANGED";
  linkedFunctionId: string | null;
  componentName: string;
  packageName: string | null;
  path: string;
  language: string;
  signature: string;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  executableLineCount: number;
  directive: string | null;
  edgeRuntime: boolean;
}

export interface ScannedDeletedFunction {
  functionId: string;
  componentName: string;
  path: string;
  signature: string;
  name: string;
  kind: string;
}

export interface ScannedChangeSet {
  scannerVersion: string;
  headSha: string;
  priorSha: string | null;
  firstRelease: boolean;
  changed: ScannedChangedFunction[];
  deleted: ScannedDeletedFunction[];
}

/** Server cap is 2000 functions per request; stay under so a deleted-heavy chunk never trips it. */
export const MAX_FUNCTIONS_PER_REQUEST = 1500;
/** Server cap is 1024 characters for signatures and paths. */
export const MAX_TEXT_LENGTH = 1000;
export const INGEST_PATH = "/api/ingest_release_code_change_set";

function clip(value: string, max = MAX_TEXT_LENGTH): string {
  return value.length <= max ? value : value.slice(0, max);
}

function changedBody(f: ScannedChangedFunction): Record<string, unknown> {
  const body: Record<string, unknown> = {
    functionId: f.functionId,
    bodyHashHead: f.bodyHashHead,
    changeKind: `CODE_CHANGE_${f.changeKind}`,
    componentName: f.componentName,
    path: clip(f.path),
    language: f.language,
    displaySignature: clip(f.signature),
    name: clip(f.name, 500),
    unitKind: f.kind,
    startLine: f.startLine,
    endLine: f.endLine,
    executableLineCount: f.executableLineCount,
  };
  if (f.bodyHashPrior) body.bodyHashPrior = f.bodyHashPrior;
  if (f.linkedFunctionId) body.linkedFunctionId = f.linkedFunctionId;
  if (f.packageName) body.packageName = clip(f.packageName, 500);
  if (f.directive) body.directive = f.directive;
  if (f.edgeRuntime) body.edgeRuntime = true;
  return body;
}

function deletedBody(f: ScannedDeletedFunction): Record<string, unknown> {
  return {
    functionId: f.functionId,
    componentName: f.componentName,
    path: clip(f.path),
    displaySignature: clip(f.signature),
    name: clip(f.name, 500),
    unitKind: f.kind,
  };
}

export type CoverageScanScope = "changed" | "all";

export interface UploadPlanOptions {
  release: string;
  uploadId?: string;
  maxPerRequest?: number;
  /** CHANGED (default) or ALL full-inventory universe for this release. */
  scope?: CoverageScanScope;
}

/**
 * Splits a change set into ingest requests that share one upload id. An empty change set still yields one
 * request, because the server needs it to record "this release changed nothing".
 */
export function buildUploadRequests(cs: ScannedChangeSet, opts: UploadPlanOptions): Record<string, unknown>[] {
  const max = Math.max(1, opts.maxPerRequest ?? MAX_FUNCTIONS_PER_REQUEST);
  const uploadId = opts.uploadId ?? randomUUID();
  const coverageScope =
    opts.scope === "all" ? "CODE_COVERAGE_SCOPE_ALL" : "CODE_COVERAGE_SCOPE_CHANGED";
  type Item = { c: ScannedChangedFunction } | { d: ScannedDeletedFunction };
  const items: Item[] = [...cs.changed.map((c): Item => ({ c })), ...cs.deleted.map((d): Item => ({ d }))];
  const chunkCount = Math.max(1, Math.ceil(items.length / max));
  const requests: Record<string, unknown>[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const slice = items.slice(i * max, (i + 1) * max);
    const changed: Record<string, unknown>[] = [];
    const deleted: Record<string, unknown>[] = [];
    for (const it of slice) {
      if ("c" in it) changed.push(changedBody(it.c));
      else deleted.push(deletedBody(it.d));
    }
    const req: Record<string, unknown> = {
      releaseVersion: opts.release,
      headSha: cs.headSha,
      scannerVersion: cs.scannerVersion,
      firstRelease: cs.firstRelease,
      uploadId,
      chunkIndex: i,
      chunkCount,
      changed,
      deleted,
      coverageScope,
    };
    if (cs.priorSha) req.priorSha = cs.priorSha;
    requests.push(req);
  }
  return requests;
}

export interface ReleaseShas {
  headSha?: string;
  priorSha?: string;
  /** Set when the release has a prior release, whether or not its commit is known. */
  priorReleaseVersion?: string;
  /** The server resolved the change window (the implicit "default" release is never an anchor). */
  windowKnown?: boolean;
  /** Window says there is no earlier real release: every function counts as changed. */
  firstRelease?: boolean;
  /** When the anchor release was created; the window starts here if the anchor has no commit. */
  priorCreatedMillis?: number;
}

/**
 * Pulls head and prior commit from a `get-release` response (project keys). Restricted CI keys cannot call
 * get-release, so CI passes `--head-sha` / `--prior-sha` instead.
 */
export function shasFromReleaseResponse(json: string): ReleaseShas {
  let data: any;
  try {
    data = JSON.parse(json);
  } catch {
    return {};
  }
  const detail = data?.release ?? data;
  const head = detail?.summary?.gitCommitSha ?? detail?.gitCommitSha;
  const prior = detail?.resolvedPriorGitCommitSha;
  const priorVersion = detail?.resolvedPriorReleaseVersion;
  const out: ReleaseShas = {
    headSha: typeof head === "string" && head.trim() ? head.trim() : undefined,
    priorSha: typeof prior === "string" && prior.trim() ? prior.trim() : undefined,
  };
  if (typeof priorVersion === "string" && priorVersion.trim()) out.priorReleaseVersion = priorVersion.trim();
  if (detail && typeof detail.changeWindowFirstRelease === "boolean") {
    // Newer servers resolve the window themselves; it replaces resolvedPrior*, which can point at "default".
    out.windowKnown = true;
    out.firstRelease = detail.changeWindowFirstRelease;
    const wSha = detail.changeWindowPriorGitCommitSha;
    const wVersion = detail.changeWindowPriorReleaseVersion;
    const wCreated = Number(detail.changeWindowPriorCreatedMillis);
    out.priorSha = typeof wSha === "string" && wSha.trim() ? wSha.trim() : undefined;
    out.priorReleaseVersion = typeof wVersion === "string" && wVersion.trim() ? wVersion.trim() : undefined;
    out.priorCreatedMillis = Number.isFinite(wCreated) && wCreated > 0 ? wCreated : undefined;
  }
  return out;
}

/**
 * Window rules, in order: an explicit --first-release or --prior-sha wins. Otherwise the release says: no earlier
 * real release means every function is changed; an anchor with a commit starts the window there; an anchor without
 * a commit starts it at the newest commit made before the anchor was created (none: everything is changed).
 */
export interface ReleaseScanInput {
  release: string;
  headSha?: string;
  priorSha?: string;
  /** Treat the release as having no prior: every function at head counts as changed. */
  firstRelease?: boolean;
  /**
   * Reporting universe. `changed` (default) is the delta since the prior release.
   * `all` inventories every function at head (forces a full scan; uploads as CODE_COVERAGE_SCOPE_ALL).
   */
  scope?: CoverageScanScope;
  configPath?: string;
  noCache?: boolean;
  dryRun?: boolean;
}

export interface ReleaseScanDeps {
  scan: (input: {
    headSha: string;
    priorSha: string | null;
    configPath?: string;
    noCache?: boolean;
  }) => Promise<ScannedChangeSet>;
  fetchRelease: (release: string) => Promise<string>;
  resolveHead: () => Promise<string | undefined>;
  /** The newest commit reachable from {@code headSha} made at or before {@code millis}; undefined if none. */
  commitBefore: (headSha: string, millis: number) => Promise<string | undefined>;
  post: (path: string, body: unknown) => Promise<string>;
  log: (line: string) => void;
}

export interface ReleaseScanResult {
  release: string;
  headSha: string;
  priorSha: string | null;
  firstRelease: boolean;
  scope: CoverageScanScope;
  changed: number;
  deleted: number;
  requests: number;
  uploaded: boolean;
  uploadId: string;
}

export async function runReleaseScan(input: ReleaseScanInput, deps: ReleaseScanDeps): Promise<ReleaseScanResult> {
  const scope: CoverageScanScope = input.scope === "all" ? "all" : "changed";
  // Full-inventory uploads treat head as the entire universe (same scan shape as a first release).
  const forceFullInventory = scope === "all" || Boolean(input.firstRelease);
  let headSha = input.headSha?.trim() || undefined;
  let priorSha = forceFullInventory ? undefined : input.priorSha?.trim() || undefined;
  if (!headSha || (!priorSha && !forceFullInventory)) {
    let fromRelease: ReleaseShas = {};
    try {
      fromRelease = shasFromReleaseResponse(await deps.fetchRelease(input.release));
    } catch (e) {
      // Guessing "first release" here would flag every function as changed, so refuse instead.
      if (!forceFullInventory) {
        throw new Error(
          `Could not read release ${input.release} (${(e as Error).message}). ` +
            "Restricted CI keys cannot read releases: pass --head-sha and --prior-sha (or --first-release).",
        );
      }
    }
    headSha = headSha || fromRelease.headSha;
    if (!forceFullInventory && fromRelease.windowKnown) {
      priorSha = priorSha || fromRelease.priorSha;
      if (!priorSha && !fromRelease.firstRelease && !fromRelease.priorCreatedMillis) {
        throw new Error(
          `Release ${input.release} follows ${fromRelease.priorReleaseVersion ?? "an earlier release"}, which has no ` +
            "commit and no creation time to date it by. Pass --prior-sha <sha>, or --first-release to count everything.",
        );
      }
      if (!priorSha && !fromRelease.firstRelease && fromRelease.priorCreatedMillis) {
        const base = headSha || (await deps.resolveHead());
        if (base) {
          priorSha = await deps.commitBefore(base, fromRelease.priorCreatedMillis);
          if (priorSha) {
            deps.log(
              `Prior release ${fromRelease.priorReleaseVersion ?? ""} has no commit recorded; using ` +
                `${priorSha.slice(0, 8)}, the last commit before it was created.`,
            );
          } else {
            deps.log("No commit predates the prior release; counting every function as changed.");
          }
        } else {
          throw new Error("Cannot tell which commit the release is: pass --head-sha, or run inside the git repo.");
        }
      }
    } else if (!forceFullInventory) {
      priorSha = priorSha || fromRelease.priorSha;
      if (!priorSha && fromRelease.priorReleaseVersion) {
        throw new Error(
          `Release ${input.release} follows ${fromRelease.priorReleaseVersion}, which has no git commit recorded. ` +
            "Pass --prior-sha <sha>, or set the prior release's git commit.",
        );
      }
    }
  }
  headSha = headSha || (await deps.resolveHead());
  if (!headSha) {
    throw new Error("Cannot tell which commit the release is: pass --head-sha, or run inside the git repo.");
  }
  const firstRelease = !priorSha;
  const cs = await deps.scan({ headSha, priorSha: priorSha ?? null, configPath: input.configPath, noCache: input.noCache });
  const uploadId = randomUUID();
  const requests = buildUploadRequests(cs, { release: input.release, uploadId, scope });
  deps.log(
    `${scope === "all" ? "Full inventory" : firstRelease ? "First release" : `${priorSha!.slice(0, 8)}..${headSha.slice(0, 8)}`}: ` +
      `${cs.changed.length} changed, ${cs.deleted.length} deleted function(s), ${requests.length} request(s) (scope=${scope}).`,
  );
  if (!input.dryRun) {
    for (const [i, body] of requests.entries()) {
      deps.log(`Uploading chunk ${i + 1}/${requests.length}`);
      await deps.post(INGEST_PATH, body);
    }
    if (scope === "changed") {
      deps.log(
        "Releases chain: this delta only applies when it starts at the commit the previous scanned release ended at. " +
          "If the release page reports 'needs baseline' or 'gap', run once with --scope all.",
      );
    }
  }
  return {
    release: input.release,
    headSha,
    priorSha: priorSha ?? null,
    firstRelease,
    scope,
    changed: cs.changed.length,
    deleted: cs.deleted.length,
    requests: requests.length,
    uploaded: !input.dryRun,
    uploadId,
  };
}
