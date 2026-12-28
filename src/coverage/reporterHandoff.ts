/**
 * `run-batch --layer e2e` shares its batch with the Playwright reporter: the reporter reads
 * `TESTCHIMP_BATCH_INVOCATION_ID`, opens the same batch and closes the collectors it read. This finds out whether it
 * did, from the files it leaves under `<coverage dir>/raw/<batch>` when asked to keep them.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ReporterHandoff {
  /** True when a reporter recorded coverage for this batch, so the live collectors are its to close. */
  reporterTookBatch(): boolean;
  /** Removes the raw files, which are only kept to answer the question above. */
  cleanup(log: (line: string) => void): void;
}

export function prepareReporterHandoff(
  env: NodeJS.ProcessEnv,
  childEnv: NodeJS.ProcessEnv,
  cwd: string,
  batchId: string,
): ReporterHandoff {
  const userDir = env.TESTCHIMP_COVERAGE_DIR?.trim();
  const coverageDir = userDir ? path.resolve(cwd, userDir) : fs.mkdtempSync(path.join(os.tmpdir(), "tc-run-batch-cov-"));
  const keepRaw = /^(1|true)$/i.test((env.TESTCHIMP_COVERAGE_KEEP_RAW || "").trim());
  childEnv.TESTCHIMP_BATCH_INVOCATION_ID = batchId;
  childEnv.TESTCHIMP_COVERAGE_DIR = coverageDir;
  childEnv.TESTCHIMP_COVERAGE_KEEP_RAW = "1";
  // The folder name the reporter derives from a batch id.
  const batchDir = path.join(coverageDir, "raw", batchId.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "_");
  return {
    reporterTookBatch() {
      if (!fs.existsSync(batchDir)) return false;
      try {
        // `active: false`: the reporter ran but could not record, so the collectors are still ours.
        return JSON.parse(fs.readFileSync(path.join(batchDir, "ready.json"), "utf8")).active !== false;
      } catch {
        // Reporters before 1.0.1 write no ready file; their raw files are the sign.
        return true;
      }
    },
    cleanup(log) {
      if (keepRaw) {
        if (fs.existsSync(batchDir)) log(`Raw coverage files are in ${batchDir}.`);
        return;
      }
      try {
        fs.rmSync(userDir ? batchDir : coverageDir, { recursive: true, force: true });
        if (userDir) fs.rmdirSync(path.dirname(batchDir));
      } catch {
        /* best effort: raw/ still holds other batches, or is already gone */
      }
    },
  };
}

/** The branch name, found the same way as the reporter finds it. */
export function branchName(env: NodeJS.ProcessEnv, cwd: string): string {
  const named = (
    env.TESTCHIMP_BRANCH_NAME ||
    env.TESTCHIMP_BRANCH ||
    env.CI_COMMIT_REF_NAME ||
    env.GITHUB_REF_NAME ||
    env.GIT_BRANCH ||
    env.BRANCH_NAME
  )?.trim();
  if (named) return named;
  if (env.GITHUB_REF?.startsWith("refs/heads/")) return env.GITHUB_REF.slice("refs/heads/".length);
  try {
    const head = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return head === "HEAD" ? "" : head;
  } catch {
    return "";
  }
}
