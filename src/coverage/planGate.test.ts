import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TestChimpHttpError } from "../core/client.js";
import { withGrowthPlanMessage } from "./planGate.js";

describe("withGrowthPlanMessage", () => {
  it("explains a 403 as a Growth plan feature", async () => {
    const post = withGrowthPlanMessage(async () => {
      throw new TestChimpHttpError(403, "Forbidden", "REQUIRE_TEAM_SUBSCRIPTION");
    });
    await assert.rejects(() => post("/api/x", {}), /Growth plan/);
  });

  it("passes other errors and results through", async () => {
    const boom = new TestChimpHttpError(500, "Server Error", "x");
    await assert.rejects(() => withGrowthPlanMessage(async () => { throw boom; })("/p", {}), (e) => e === boom);
    assert.equal(await withGrowthPlanMessage(async () => "ok")("/p", {}), "ok");
  });
});
