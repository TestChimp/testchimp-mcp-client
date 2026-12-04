/**
 * Lazy bridge to `@testchimp/code-coverage`. The scanner bundles tree-sitter WASM grammars, so it is loaded
 * only when a coverage command runs; every other CLI command is unaffected.
 */

import type { ScannedChangeSet } from "./releaseScan.js";

const PACKAGE = "@testchimp/code-coverage";

export const SCANNER_MISSING_MESSAGE =
  `Code coverage needs ${PACKAGE}. Install it in this project (npm i -D ${PACKAGE}) ` +
  `or run with npx -p @testchimp/cli -p ${PACKAGE} testchimp coverage release-scan ...`;

export async function loadScanner(): Promise<any> {
  try {
    // A variable specifier keeps TypeScript from requiring the package at build time.
    const name: string = PACKAGE;
    return await import(name);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") throw new Error(SCANNER_MISSING_MESSAGE);
    throw e;
  }
}

async function mustResolve(mod: any, repo: any, ref: string): Promise<string> {
  const sha: string | null = await repo.resolveCommit(ref);
  if (sha) return sha;
  // CI often checks out shallow; try to fetch the commit before giving up.
  if (/^[0-9a-f]{7,40}$/i.test(ref) && (await repo.ensureCommit(ref))) {
    const again: string | null = await repo.resolveCommit(ref);
    if (again) return again;
  }
  throw new Error(`Cannot resolve ${ref} to a commit in this repo. In CI, check out with fetch-depth: 0.`);
}

/** `git rev-list -1 --before=<time> <head>`: where the repo stood when a release without a commit was created. */
export async function commitBefore(headSha: string, millis: number): Promise<string | undefined> {
  const { execFile } = await import("node:child_process");
  return await new Promise((resolve, reject) => {
    execFile(
      "git",
      ["rev-list", "-1", `--before=${new Date(millis).toISOString()}`, headSha],
      { encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          reject(
            new Error(
              `Cannot find the commit at the prior release's creation time (${err.message.split("\n")[0]}). ` +
                "In CI, check out with fetch-depth: 0.",
            ),
          );
          return;
        }
        const sha = stdout.trim();
        if (sha) return resolve(sha);
        // Nothing before the date: fine in a full clone, but a shallow clone just lacks the history.
        execFile("git", ["rev-parse", "--is-shallow-repository"], { encoding: "utf8" }, (e2, out) => {
          if (!e2 && out.trim() === "true") {
            reject(new Error("This is a shallow clone, so the prior release's commit cannot be found. Check out with fetch-depth: 0."));
          } else {
            resolve(undefined);
          }
        });
      },
    );
  });
}

export async function scanChangeSet(input: {
  headSha: string;
  priorSha: string | null;
  configPath?: string;
  noCache?: boolean;
}): Promise<ScannedChangeSet> {
  const mod = await loadScanner();
  const repo = await mod.GitRepo.open();
  const config = mod.loadCodeCoverageConfig(repo.root, input.configPath);
  const components = config?.components ?? [{ name: "repo", sourceRoots: [""] }];
  const cache = input.noCache ? new mod.MemoryInventoryCache() : new mod.FileInventoryCache();
  const headSha = await mustResolve(mod, repo, input.headSha);
  const priorSha = input.priorSha ? await mustResolve(mod, repo, input.priorSha) : null;
  return (await mod.computeChangeSet({
    repo,
    headSha,
    priorSha,
    components,
    cache,
    useDefaultExcludes: config?.useDefaultExcludes ?? true,
  })) as ScannedChangeSet;
}

/** The repo root and parsed .testchimp/coverage.json (null when absent). */
export async function loadCoverageConfig(configPath?: string): Promise<{ root: string; config: any | null }> {
  const mod = await loadScanner();
  const repo = await mod.GitRepo.open();
  return { root: repo.root as string, config: mod.loadCodeCoverageConfig(repo.root, configPath) ?? null };
}
