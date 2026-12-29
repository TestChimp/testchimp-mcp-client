/**
 * Proves every option of each old TrueCoverage tool reaches the same backend path+body
 * through the new tools (MCP runTool) and through CLI flags / --json-input.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { buildCliProgram } from "../cli/program.js";
import { runTool } from "./tools.js";

const richBase = {
  environment: "QA",
  timeWindow: { relativeWindow: "604800s" as const },
  release: "1.2.0",
  branchName: "main",
  platform: "web" as const,
  metadataFilters: [
    {
      key: "plan",
      value: { stringValue: "pro" },
      operator: "EQUALS" as const,
    },
  ],
};

const richComparison = {
  environment: "QA",
  timeWindow: {
    fixedWindow: {
      startTime: "2026-01-01T00:00:00Z",
      endTime: "2026-01-08T00:00:00Z",
    },
  },
  release: "1.1.0",
  branchName: "release",
  platform: "ios" as const,
  automationEmitsOnly: true,
  metadataFilters: [
    {
      key: "cohort",
      value: { intValue: 3 },
      operator: "GREATER_THAN" as const,
    },
  ],
};

/** Wire shape after Zod platform alias normalisation. */
const wireBase = {
  ...richBase,
  platform: "WEB_EXECUTION_PLATFORM",
};

const wireComparison = {
  ...richComparison,
  platform: "IOS_EXECUTION_PLATFORM",
};

async function captureMcp(kebab: string, args: Record<string, unknown>) {
  let request: { path: string; body: unknown } | undefined;
  await runTool(kebab, args, {
    postMcp: async (path, body) => {
      request = { path, body };
      return "{}";
    },
  });
  assert.ok(request, `no request for ${kebab}`);
  return request;
}

describe("TrueCoverage old-to-new MCP parity (every option)", () => {
  it("list-rum-environments ≡ list-truecoverage-dimensions kind=environments", async () => {
    const oldReq = await captureMcp("list-rum-environments", {});
    const neu = await captureMcp("list-truecoverage-dimensions", { kind: "environments" });
    assert.deepEqual(neu, oldReq);
    assert.deepEqual(oldReq, { path: "/api/mcp/list_rum_environments", body: {} });
  });

  it("session metadata keys ≡ dimensions kind=session-metadata-keys", async () => {
    const oldReq = await captureMcp("get-truecoverage-session-metadata-keys", {});
    const neu = await captureMcp("list-truecoverage-dimensions", { kind: "session-metadata-keys" });
    assert.deepEqual(neu, oldReq);
    assert.deepEqual(oldReq, { path: "/api/mcp/truecoverage_session_metadata_keys", body: {} });
  });

  it("event metadata keys ≡ dimensions kind=event-metadata-keys (eventTitle)", async () => {
    const oldReq = await captureMcp("get-truecoverage-event-metadata-keys", { eventTitle: "Checkout" });
    const neu = await captureMcp("list-truecoverage-dimensions", {
      kind: "event-metadata-keys",
      eventTitle: "Checkout",
    });
    assert.deepEqual(neu, oldReq);
    assert.deepEqual(oldReq, {
      path: "/api/mcp/truecoverage_event_metadata_keys",
      body: { eventTitle: "Checkout" },
    });
  });

  it("events: full base + comparison scopes (all ExecutionScope fields)", async () => {
    const oldArgs = {
      baseExecutionScope: richBase,
      comparisonExecutionScope: richComparison,
    };
    const oldReq = await captureMcp("get-truecoverage-events", oldArgs);
    const neuPreferred = await captureMcp("query-truecoverage", {
      view: "events",
      baseScope: richBase,
      comparisonScope: richComparison,
    });
    const neuLegacy = await captureMcp("query-truecoverage", {
      view: "events",
      baseExecutionScope: richBase,
      comparisonExecutionScope: richComparison,
    });
    const expected = {
      path: "/api/mcp/truecoverage_list_events",
      body: {
        baseExecutionScope: wireBase,
        comparisonExecutionScope: wireComparison,
      },
    };
    assert.deepEqual(oldReq, expected);
    assert.deepEqual(neuPreferred, expected);
    assert.deepEqual(neuLegacy, expected);
  });

  it("event-details: eventTitle + full scopes", async () => {
    const oldReq = await captureMcp("get-truecoverage-event-details", {
      eventTitle: "Checkout",
      baseExecutionScope: richBase,
      comparisonExecutionScope: richComparison,
    });
    const neu = await captureMcp("query-truecoverage", {
      view: "event-details",
      eventTitle: "Checkout",
      baseScope: richBase,
      comparisonScope: richComparison,
    });
    const expected = {
      path: "/api/mcp/truecoverage_event_details",
      body: {
        eventTitle: "Checkout",
        baseExecutionScope: wireBase,
        comparisonExecutionScope: wireComparison,
      },
    };
    assert.deepEqual(oldReq, expected);
    assert.deepEqual(neu, expected);
  });

  it("time-series: base scope, eventTitle, metricType", async () => {
    const oldReq = await captureMcp("get-truecoverage-event-time-series", {
      baseExecutionScope: richBase,
      eventTitle: "Checkout",
      metricType: "SESSION_COUNT",
    });
    const neu = await captureMcp("query-truecoverage", {
      view: "time-series",
      baseScope: richBase,
      eventTitle: "Checkout",
      metricType: "SESSION_COUNT",
    });
    const expected = {
      path: "/api/mcp/truecoverage_event_time_series",
      body: {
        baseExecutionScope: wireBase,
        eventTitle: "Checkout",
        metricType: "SESSION_COUNT",
      },
    };
    assert.deepEqual(oldReq, expected);
    assert.deepEqual(neu, expected);
  });

  it("time-series: base-only (optional fields omitted)", async () => {
    const oldReq = await captureMcp("get-truecoverage-event-time-series", {
      baseExecutionScope: { environment: "prod", timeWindow: { relativeWindow: "86400s" } },
    });
    const neu = await captureMcp("query-truecoverage", {
      view: "time-series",
      baseScope: { environment: "prod", timeWindow: { relativeWindow: "86400s" } },
    });
    assert.deepEqual(neu, oldReq);
    assert.deepEqual(oldReq, {
      path: "/api/mcp/truecoverage_event_time_series",
      body: {
        baseExecutionScope: { environment: "prod", timeWindow: { relativeWindow: "86400s" } },
      },
    });
  });

  it("transition: eventTitle, nextEventTitle, baseScope, coverageScope (all fields)", async () => {
    const oldReq = await captureMcp("get-truecoverage-event-transition", {
      eventTitle: "A",
      nextEventTitle: "B",
      baseScope: richBase,
      coverageScope: richComparison,
    });
    const neu = await captureMcp("query-truecoverage", {
      view: "transition",
      eventTitle: "A",
      nextEventTitle: "B",
      baseScope: richBase,
      coverageScope: richComparison,
    });
    const neuViaComparison = await captureMcp("query-truecoverage", {
      view: "transition",
      eventTitle: "A",
      nextEventTitle: "B",
      baseScope: richBase,
      comparisonScope: richComparison,
    });
    const expected = {
      path: "/api/mcp/truecoverage_detailed_event_transition",
      body: {
        eventTitle: "A",
        nextEventTitle: "B",
        baseScope: wireBase,
        coverageScope: wireComparison,
      },
    };
    assert.deepEqual(oldReq, expected);
    assert.deepEqual(neu, expected);
    assert.deepEqual(neuViaComparison, expected);
  });

  it("child-tree: eventTitle, baseScope, coverageScope", async () => {
    const oldReq = await captureMcp("get-truecoverage-child-event-tree", {
      eventTitle: "A",
      baseScope: richBase,
      coverageScope: richComparison,
    });
    const neu = await captureMcp("query-truecoverage", {
      view: "child-tree",
      eventTitle: "A",
      baseScope: richBase,
      coverageScope: richComparison,
    });
    const expected = {
      path: "/api/mcp/truecoverage_list_child_event_tree",
      body: {
        eventTitle: "A",
        baseScope: wireBase,
        coverageScope: wireComparison,
      },
    };
    assert.deepEqual(oldReq, expected);
    assert.deepEqual(neu, expected);
  });
});

describe("TrueCoverage old-to-new CLI flag parity", () => {
  const originalFetch = globalThis.fetch;
  const originalEnv = { ...process.env };
  let lastRequest: { path: string; body: unknown } | undefined;
  let logs: string[];

  beforeEach(() => {
    process.env.TESTCHIMP_API_KEY = "test-key-for-cli-parity";
    process.env.TESTCHIMP_BACKEND_URL = "https://featureservice.example.com";
    delete process.env.TESTCHIMP_OAUTH_TOKEN;
    lastRequest = undefined;
    logs = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const path = new URL(url).pathname;
      lastRequest = { path, body: JSON.parse(String(init?.body ?? "{}")) };
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.env = { ...originalEnv };
  });

  async function runCli(...args: string[]) {
    const program = buildCliProgram();
    program.exitOverride();
    const origLog = console.log;
    console.log = (...parts: unknown[]) => {
      logs.push(parts.map(String).join(" "));
    };
    try {
      await program.parseAsync(["node", "testchimp", ...args]);
    } finally {
      console.log = origLog;
    }
    assert.ok(lastRequest, `CLI produced no backend request: ${args.join(" ")}`);
    return lastRequest;
  }

  it("CLI scope flags seed the same base scope for old and new query tools", async () => {
    const flagArgs = [
      "--environment",
      "QA",
      "--relative-window",
      "604800s",
      "--platform",
      "web",
      "--release",
      "1.2.0",
      "--branch-name",
      "main",
    ];
    const oldReq = await runCli("get-truecoverage-events", ...flagArgs);
    const neu = await runCli("query-truecoverage", "--view", "events", ...flagArgs);
    const expectedBody = {
      baseExecutionScope: {
        environment: "QA",
        timeWindow: { relativeWindow: "604800s" },
        release: "1.2.0",
        branchName: "main",
        platform: "WEB_EXECUTION_PLATFORM",
      },
    };
    assert.deepEqual(oldReq, { path: "/api/mcp/truecoverage_list_events", body: expectedBody });
    assert.deepEqual(neu, { path: "/api/mcp/truecoverage_list_events", body: expectedBody });
  });

  it("CLI --release-version alias seeds release on the base scope", async () => {
    const oldReq = await runCli(
      "get-truecoverage-events",
      "--environment",
      "QA",
      "--relative-window",
      "86400s",
      "--release-version",
      "sprint-9",
    );
    const neu = await runCli(
      "query-truecoverage",
      "--view",
      "events",
      "--environment",
      "QA",
      "--relative-window",
      "86400s",
      "--release-version",
      "sprint-9",
    );
    assert.deepEqual(neu, oldReq);
    assert.equal(
      (oldReq.body as { baseExecutionScope: { release: string } }).baseExecutionScope.release,
      "sprint-9",
    );
  });

  it("CLI event-details: --event-title plus scope flags", async () => {
    const flags = [
      "--event-title",
      "Checkout",
      "--environment",
      "QA",
      "--relative-window",
      "604800s",
      "--platform",
      "android",
      "--release",
      "2.0",
      "--branch-name",
      "develop",
    ];
    const oldReq = await runCli("get-truecoverage-event-details", ...flags);
    const neu = await runCli("query-truecoverage", "--view", "event-details", ...flags);
    assert.deepEqual(neu, oldReq);
    assert.deepEqual(oldReq.path, "/api/mcp/truecoverage_event_details");
    assert.deepEqual(
      (oldReq.body as { eventTitle: string; baseExecutionScope: Record<string, unknown> }).eventTitle,
      "Checkout",
    );
    assert.deepEqual(
      (oldReq.body as { baseExecutionScope: { platform: string } }).baseExecutionScope.platform,
      "ANDROID_EXECUTION_PLATFORM",
    );
  });

  it("CLI time-series: --event-title --metric-type plus scope flags", async () => {
    const flags = [
      "--event-title",
      "Checkout",
      "--metric-type",
      "RELATIVE_FREQUENCY",
      "--environment",
      "QA",
      "--relative-window",
      "604800s",
    ];
    const oldReq = await runCli("get-truecoverage-event-time-series", ...flags);
    const neu = await runCli("query-truecoverage", "--view", "time-series", ...flags);
    assert.deepEqual(neu, oldReq);
    assert.deepEqual(oldReq, {
      path: "/api/mcp/truecoverage_event_time_series",
      body: {
        baseExecutionScope: {
          environment: "QA",
          timeWindow: { relativeWindow: "604800s" },
        },
        eventTitle: "Checkout",
        metricType: "RELATIVE_FREQUENCY",
      },
    });
  });

  it("CLI transition: --event-title --next-event-title plus scope flags", async () => {
    const flags = [
      "--event-title",
      "A",
      "--next-event-title",
      "B",
      "--environment",
      "QA",
      "--relative-window",
      "604800s",
      "--platform",
      "ios",
      "--branch-name",
      "main",
    ];
    const oldReq = await runCli("get-truecoverage-event-transition", ...flags);
    const neu = await runCli("query-truecoverage", "--view", "transition", ...flags);
    assert.deepEqual(neu, oldReq);
    assert.equal(oldReq.path, "/api/mcp/truecoverage_detailed_event_transition");
    const body = oldReq.body as {
      eventTitle: string;
      nextEventTitle: string;
      baseScope: { platform: string; branchName: string };
    };
    assert.equal(body.eventTitle, "A");
    assert.equal(body.nextEventTitle, "B");
    assert.equal(body.baseScope.platform, "IOS_EXECUTION_PLATFORM");
    assert.equal(body.baseScope.branchName, "main");
  });

  it("CLI child-tree: --event-title plus scope flags", async () => {
    const flags = [
      "--event-title",
      "A",
      "--environment",
      "QA",
      "--relative-window",
      "604800s",
      "--release",
      "1.0",
    ];
    const oldReq = await runCli("get-truecoverage-child-event-tree", ...flags);
    const neu = await runCli("query-truecoverage", "--view", "child-tree", ...flags);
    assert.deepEqual(neu, oldReq);
    assert.equal(oldReq.path, "/api/mcp/truecoverage_list_child_event_tree");
  });

  it("CLI dimensions: environments / session / event-metadata-keys", async () => {
    assert.deepEqual(await runCli("list-rum-environments"), {
      path: "/api/mcp/list_rum_environments",
      body: {},
    });
    assert.deepEqual(await runCli("list-truecoverage-dimensions", "--kind", "environments"), {
      path: "/api/mcp/list_rum_environments",
      body: {},
    });
    assert.deepEqual(await runCli("get-truecoverage-session-metadata-keys"), {
      path: "/api/mcp/truecoverage_session_metadata_keys",
      body: {},
    });
    assert.deepEqual(await runCli("list-truecoverage-dimensions", "--kind", "session-metadata-keys"), {
      path: "/api/mcp/truecoverage_session_metadata_keys",
      body: {},
    });
    assert.deepEqual(await runCli("get-truecoverage-event-metadata-keys", "--event-title", "Checkout"), {
      path: "/api/mcp/truecoverage_event_metadata_keys",
      body: { eventTitle: "Checkout" },
    });
    assert.deepEqual(
      await runCli(
        "list-truecoverage-dimensions",
        "--kind",
        "event-metadata-keys",
        "--event-title",
        "Checkout",
      ),
      {
        path: "/api/mcp/truecoverage_event_metadata_keys",
        body: { eventTitle: "Checkout" },
      },
    );
  });

  it("CLI --json-input carries full scopes (comparison, metadataFilters, fixedWindow, automationEmitsOnly)", async () => {
    const json = JSON.stringify({
      baseExecutionScope: richBase,
      comparisonExecutionScope: richComparison,
    });
    const oldReq = await runCli("get-truecoverage-events", "--json-input", json);
    const neuJson = JSON.stringify({
      view: "events",
      baseScope: richBase,
      comparisonScope: richComparison,
    });
    const neu = await runCli("query-truecoverage", "--view", "events", "--json-input", neuJson);
    const expected = {
      path: "/api/mcp/truecoverage_list_events",
      body: {
        baseExecutionScope: wireBase,
        comparisonExecutionScope: wireComparison,
      },
    };
    assert.deepEqual(oldReq, expected);
    assert.deepEqual(neu, expected);
  });

  it("CLI --json-input for transition coverageScope matches old tool", async () => {
    const oldJson = JSON.stringify({
      eventTitle: "A",
      nextEventTitle: "B",
      baseScope: richBase,
      coverageScope: richComparison,
    });
    const oldReq = await runCli("get-truecoverage-event-transition", "--json-input", oldJson);
    const neuJson = JSON.stringify({
      view: "transition",
      eventTitle: "A",
      nextEventTitle: "B",
      baseScope: richBase,
      coverageScope: richComparison,
    });
    const neu = await runCli("query-truecoverage", "--view", "transition", "--json-input", neuJson);
    assert.deepEqual(neu, oldReq);
    assert.deepEqual(oldReq, {
      path: "/api/mcp/truecoverage_detailed_event_transition",
      body: {
        eventTitle: "A",
        nextEventTitle: "B",
        baseScope: wireBase,
        coverageScope: wireComparison,
      },
    });
  });
});
