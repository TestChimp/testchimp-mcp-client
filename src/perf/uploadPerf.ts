/** Sends what a k6 run signed in with `testchimp login` left on disk (see @testchimp/k6). */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export async function uploadPerf(opts: {
  dir?: string;
  completeBatch?: string;
  post: (path: string, body: unknown) => Promise<string>;
}): Promise<void> {
  if (opts.dir) {
    const read = (name: string) => JSON.parse(readFileSync(join(opts.dir!, name), "utf8")) as unknown;
    if (!existsSync(join(opts.dir, "report.json"))) throw new Error(`No report.json in ${opts.dir}`);
    await opts.post("/api/ingest_perf_run_report", read("report.json"));
    if (existsSync(join(opts.dir, "timeseries.json"))) {
      await opts.post("/api/ingest_perf_run_timeseries", read("timeseries.json"));
    }
  }
  if (opts.completeBatch) {
    await opts.post("/api/complete_perf_batch_invocation", { batchInvocationId: opts.completeBatch });
  }
}
