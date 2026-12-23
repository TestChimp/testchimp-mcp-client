import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { uploadPerf } from "./uploadPerf.js";

describe("uploadPerf", () => {
  const sent: Array<[string, unknown]> = [];
  const post = async (path: string, body: unknown) => {
    sent.push([path, body]);
    return "{}";
  };

  it("sends the report, then its timeseries, then completes the batch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tc-perf-"));
    writeFileSync(join(dir, "report.json"), '{"runId":"r-1"}');
    writeFileSync(join(dir, "timeseries.json"), '{"runId":"r-1","points":[]}');
    sent.length = 0;
    await uploadPerf({ dir, completeBatch: "b-1", post });
    assert.deepEqual(
      sent.map(([path]) => path),
      ["/api/ingest_perf_run_report", "/api/ingest_perf_run_timeseries", "/api/complete_perf_batch_invocation"],
    );
    assert.deepEqual(sent[2][1], { batchInvocationId: "b-1" });
  });

  it("fails when a named folder holds no report", async () => {
    await assert.rejects(uploadPerf({ dir: mkdtempSync(join(tmpdir(), "tc-perf-")), post }), /report\.json/);
  });
});
