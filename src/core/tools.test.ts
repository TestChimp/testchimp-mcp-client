import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { runWithRequestAuth, TestChimpHttpError } from "./client.js";
import { buildAgentTraceabilityPayload } from "./agentTraceability.js";
import { annotationsForTool, TOOL_ANNOTATIONS } from "./toolAnnotations.js";
import {
  ASK_ABOUT_TESTCHIMP_QUESTION_MAX,
  PROJECT_INIT_STATUS_INPUT_KEYS,
  projectInitStatusFieldsSchema,
  SCENARIO_LIFECYCLE_STATUS_VALUES,
} from "./schemas.js";
import { getToolDefinition, parseProjectCredentialsJson, runTool, TOOL_DEFINITIONS } from "./tools.js";
import { buildCliProgram } from "../cli/program.js";
import { workspaceMcpJsonPath } from "../workspace/workspaceCredsFile.js";

const runtimeObservation = {
  windowStartMillis: "1789497600000",
  windowEndMillis: "1789584000000",
  requestCount: "125000",
  rpm: 86.8,
  errorCount: "2500",
  errorRate: 0.02,
  p50LatencyMs: 42,
  p95LatencyMs: 180,
  p99LatencyMs: 420,
  status2xxCount: "122000",
  status4xxCount: "1000",
  status5xxCount: "2000",
  syncStatus: "OBSERVABILITY_SYNC_SUCCESS",
};

describe("MCP tool annotations", () => {
  it("covers every registered tool with title and all four hints", () => {
    const defined = TOOL_DEFINITIONS.map((t) => t.kebab).sort();
    const annotated = Object.keys(TOOL_ANNOTATIONS).sort();
    assert.deepEqual(
      annotated,
      defined,
      `annotation keys must match TOOL_DEFINITIONS (annotated=${annotated.length}, defined=${defined.length})`,
    );
    assert.ok(defined.length > 0, "expected registered tools");
    for (const def of TOOL_DEFINITIONS) {
      const annotations = annotationsForTool(def.kebab);
      assert.match(annotations.title, /\S/, `${def.kebab} title is blank`);
      assert.equal(typeof annotations.readOnlyHint, "boolean", `${def.kebab} readOnlyHint`);
      assert.equal(typeof annotations.destructiveHint, "boolean", `${def.kebab} destructiveHint`);
      assert.equal(typeof annotations.idempotentHint, "boolean", `${def.kebab} idempotentHint`);
      assert.equal(typeof annotations.openWorldHint, "boolean", `${def.kebab} openWorldHint`);
      if (annotations.readOnlyHint) {
        assert.equal(annotations.destructiveHint, false, `${def.kebab} is read-only but destructiveHint is true`);
      }
    }
  });

  it("fails loudly when a tool has no annotations", () => {
    assert.throws(() => annotationsForTool("not-a-real-tool"), /Missing MCP tool annotations for not-a-real-tool/);
  });
});

describe("API operation observability", () => {
  it("preserves daily observability summaries when listing operations", async () => {
    const response = JSON.stringify({
      operations: [{
        id: "01OBSERVABILITYOPERATION",
        coverageSummary: { coverageScore: 25 },
        obsMappingState: "API_OBS_MAPPED",
        runtimeObservation,
      }],
    });
    let request: { path: string; body: unknown } | undefined;

    const result = await runTool(
      "get-api-operations",
      { rootFilePath: "openapi/service.json" },
      {
        postMcp: async (path, body) => {
          request = { path, body };
          return response;
        },
      },
    );

    assert.deepEqual(request, {
      path: "/api/mcp/get_api_operations",
      body: { rootFilePath: "openapi/service.json" },
    });
    assert.deepEqual(JSON.parse(result), JSON.parse(response));
  });

  it("preserves observability on operation schema coverage detail", async () => {
    const response = JSON.stringify({
      operation: {
        id: "01OBSERVABILITYOPERATION",
        obsMappingState: "API_OBS_MAPPED",
        runtimeObservation,
      },
      requestFields: [{ jsonPointer: "/customerId", coveringTests: [] }],
      responseCodes: [{ responseCode: "500", coveringTests: [] }],
    });

    const result = await runTool(
      "get-api-operations",
      { id: "01OBSERVABILITYOPERATION" },
      { postMcp: async () => response },
    );

    assert.deepEqual(JSON.parse(result), JSON.parse(response));
    assert.match(
      getToolDefinition("get-api-operations")?.description ?? "",
      /p50\/p95\/p99LatencyMs/,
    );
  });
});

describe("get-meeting-transcript", () => {
  it("posts meetingId to get_meeting_transcript", async () => {
    const response = JSON.stringify({
      meetingId: "evt-123",
      transcriptMarkdown: "# Meeting\n\nP1: hello",
    });
    let request: { path: string; body: unknown } | undefined;

    const result = await runTool(
      "get-meeting-transcript",
      { meetingId: "evt-123" },
      {
        postMcp: async (path, body) => {
          request = { path, body };
          return response;
        },
      },
    );

    assert.deepEqual(request, {
      path: "/api/mcp/get_meeting_transcript",
      body: { meetingId: "evt-123" },
    });
    assert.deepEqual(JSON.parse(result), JSON.parse(response));
  });

  it("passes summaryOnly when requested", async () => {
    let body: unknown;
    await runTool(
      "get-meeting-transcript",
      { meetingId: "evt-123", summaryOnly: true },
      {
        postMcp: async (_path, b) => {
          body = b;
          return "{}";
        },
      },
    );
    assert.deepEqual(body, { meetingId: "evt-123", summaryOnly: true });
  });
});

describe("list-meetings extra locators", () => {
  it("forwards includeFilterOptions and meetingSetId", async () => {
    let request: { path: string; body: unknown } | undefined;
    await runTool(
      "list-meetings",
      { includeFilterOptions: true, meetingSetId: "01J9Z3X5V4ABCDEF0123456789" },
      {
        postMcp: async (path, body) => {
          request = { path, body };
          return "{}";
        },
      },
    );
    assert.deepEqual(request, {
      path: "/api/mcp/list_meetings",
      body: { includeFilterOptions: true, meetingSetId: "01J9Z3X5V4ABCDEF0123456789" },
    });
  });
});

describe("list-meetings", () => {
  async function capture(args: Record<string, unknown>) {
    let request: { path: string; body: unknown } | undefined;
    await runTool("list-meetings", args, {
      postMcp: async (path, body) => {
        request = { path, body };
        return "{}";
      },
    });
    return request;
  }

  it("maps filters and converts date-only bounds to inclusive local-day millis", async () => {
    const request = await capture({
      from: "2026-09-01",
      to: "2026-09-30",
      labels: ["Sales "],
      participantKeys: ["buyer@customer.com"],
      participantDomains: ["@customer.com"],
      searchText: " pricing ",
      pageSize: 10,
      pageToken: "tok",
    });
    assert.deepEqual(request, {
      path: "/api/mcp/list_meetings",
      body: {
        startDateMillis: String(new Date(2026, 8, 1, 0, 0, 0, 0).getTime()),
        endDateMillis: String(new Date(2026, 8, 30, 23, 59, 59, 999).getTime()),
        labels: ["Sales"],
        participantKeys: ["buyer@customer.com"],
        participantDomains: ["customer.com"],
        searchText: "pricing",
        pageSize: 10,
        pageToken: "tok",
      },
    });
  });

  it("accepts ISO datetimes and raw epoch millis, and omits empty filters", async () => {
    const request = await capture({ from: "2026-09-01T10:00:00Z", endDateMillis: "1790000000000" });
    assert.deepEqual(request, {
      path: "/api/mcp/list_meetings",
      body: {
        startDateMillis: String(Date.parse("2026-09-01T10:00:00Z")),
        endDateMillis: "1790000000000",
      },
    });
    assert.deepEqual(await capture({}), { path: "/api/mcp/list_meetings", body: {} });
  });

  it("rejects unparseable dates", async () => {
    await assert.rejects(() => capture({ from: "last tuesday" }), /Invalid date/);
    await assert.rejects(() => capture({ to: "2026-02-30" }), /Invalid date/);
  });
});

describe("MCP API 2.0 consolidations", () => {
  async function capture(kebab: string, args: Record<string, unknown> = {}) {
    let request: { path: string; body: unknown } | undefined;
    const result = await runTool(kebab, args, {
      postMcp: async (path, body) => {
        request = { path, body };
        return "{}";
      },
    });
    return { request, result };
  }

  it("registers MCP tools including unlisted aliases", () => {
    assert.equal(TOOL_DEFINITIONS.length, 108);
    assert.equal(Object.keys(TOOL_ANNOTATIONS).length, 108);
  });

  it("advertises extended get-org-capabilities fields", () => {
    assert.match(
      getToolDefinition("get-org-capabilities")?.description ?? "",
      /planLabel/,
    );
    assert.match(
      getToolDefinition("get-org-capabilities")?.description ?? "",
      /chimphandsCredits/,
    );
    assert.match(
      getToolDefinition("get-org-capabilities")?.description ?? "",
      /freeTrialActive \/ trial/,
    );
  });

  it("does not register replaced 1.x tools", () => {
    const removed = [
      "provision-ephemeral-environment",
      "provision-ephemeral-environment-and-wait",
      "get-ephemeral-environment-status",
      "report-dast-findings",
      "report-sast-findings",
      "report-deps-findings",
      "report-secrets-findings",
      "list-workflow-executions",
      "get-workflow-execution",
      "get-last-run-workflow-detail",
      "get-policy",
      "list-policies",
      "list-api-operation-services",
      "list-api-operations",
      "get-api-operation-detail",
      "mark-entity-distinct",
      "unmark-entity-distinct",
      "mark-semantic-tests-distinct",
      "list-meeting-filter-options",
      "get-meeting-set",
      "get-batch-view-url",
      "get-suite-execution-stats",
      "get-perf-run",
      "get-release-details",
      "create-issue",
      "update-issue-status",
    ];
    for (const kebab of removed) {
      assert.equal(getToolDefinition(kebab), undefined, kebab);
    }
  });

  it("keeps destroy-ephemeral-environment destructive", () => {
    const hints = annotationsForTool("destroy-ephemeral-environment");
    assert.equal(hints.readOnlyHint, false);
    assert.equal(hints.destructiveHint, true);
    assert.equal(hints.openWorldHint, true);
  });

  it("maps get-eaas-config as a standalone connectivity check", async () => {
    assert.deepEqual((await capture("get-eaas-config", {})).request, {
      path: "/api/mcp/get_eaas_config",
      body: {},
    });
    const hints = annotationsForTool("get-eaas-config");
    assert.equal(hints.readOnlyHint, true);
    assert.equal(hints.destructiveHint, false);
    assert.match(getToolDefinition("get-eaas-config")?.description ?? "", /connectivity check/);
  });

  it("maps ephemeral-environment actions", async () => {
    assert.deepEqual((await capture("ephemeral-environment", { action: "CONFIG" })).request, {
      path: "/api/mcp/ephemeral_environment",
      body: { action: "MCP_EPHEMERAL_ENVIRONMENT_ACTION_CONFIG" },
    });
    assert.deepEqual(
      (await capture("ephemeral-environment", { action: "PROVISION", wait: false, branchName: "feat" })).request,
      {
        path: "/api/mcp/ephemeral_environment",
        body: { action: "MCP_EPHEMERAL_ENVIRONMENT_ACTION_PROVISION", wait: false, branchName: "feat" },
      },
    );
    assert.deepEqual(
      (await capture("ephemeral-environment", { action: "STATUS", bnsEnvironmentId: "env-1" })).request,
      {
        path: "/api/mcp/ephemeral_environment",
        body: { action: "MCP_EPHEMERAL_ENVIRONMENT_ACTION_STATUS", bnsEnvironmentId: "env-1" },
      },
    );
  });

  it("maps report-scan-findings scanner + file", async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "tc-scan-"));
    const file = join(dir, "zap.json");
    writeFileSync(file, "{\"alerts\":[]}");
    try {
      assert.deepEqual(
        (await capture("report-scan-findings", { id: "scan-1", scanner: "DAST", reportFile: file })).request,
        {
          path: "/api/mcp/report_scan_findings",
          body: { scanId: "scan-1", scanner: "MCP_SCAN_FINDER_DAST", reportJson: "{\"alerts\":[]}" },
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps get-workflow-executions list, detail, and latestOnly", async () => {
    assert.deepEqual(
      (await capture("get-workflow-executions", { assignedToMeOnly: true, pendingApprovalOnly: true })).request,
      {
        path: "/api/mcp/get_workflow_executions",
        body: { pendingApprovalOnly: true, assignedToMeOnly: true },
      },
    );
    assert.deepEqual(
      (await capture("get-workflow-executions", { workflowExecutionId: "ex1" })).request,
      {
        path: "/api/mcp/get_workflow_executions",
        body: { workflowExecutionId: "ex1", includeActions: true },
      },
    );
    assert.deepEqual(
      (await capture("get-workflow-executions", { workflowId: "run-qa", latestOnly: true, branchName: "main" })).request,
      {
        path: "/api/mcp/get_workflow_executions",
        body: { workflowId: "run-qa", branchName: "main", latestOnly: true },
      },
    );
  });

  it("maps get-policies fetch vs list", async () => {
    assert.deepEqual((await capture("get-policies", { policyFileName: "run-qa.policy.md" })).request, {
      path: "/api/mcp/get_policies",
      body: { policyFileName: "run-qa.policy.md" },
    });
    assert.deepEqual((await capture("get-policies", { workflowId: "run-qa" })).request, {
      path: "/api/mcp/get_policies",
      body: { workflowId: "run-qa" },
    });
  });

  it("maps set-entity-distinct mark/unmark and TEST locators", async () => {
    const loc = { fileName: "a.spec.ts", testName: "checkout" };
    assert.deepEqual(
      (await capture("set-entity-distinct", { entityType: "TEST", focusTest: loc, distinctTest: loc })).request,
      {
        path: "/api/mcp/set_entity_distinct",
        body: { entityType: "TEST", distinct: true, focusTest: loc, otherTest: loc },
      },
    );
    assert.deepEqual(
      (
        await capture("set-entity-distinct", {
          entityType: "ISSUE",
          focusOrdinalId: 1,
          otherOrdinalId: 2,
          distinct: false,
        })
      ).request,
      {
        path: "/api/mcp/set_entity_distinct",
        body: { entityType: "ISSUE", distinct: false, focusOrdinalId: "1", otherOrdinalId: "2" },
      },
    );
  });

  it("maps upsert-issue create vs patch", async () => {
    assert.deepEqual((await capture("upsert-issue", { title: "Broken checkout" })).request, {
      path: "/api/mcp/upsert_issue",
      body: { title: "Broken checkout" },
    });
    assert.deepEqual(
      (await capture("upsert-issue", { issueId: "B-12", status: "FIXED" })).request,
      {
        path: "/api/mcp/upsert_issue",
        body: { issueId: "B-12", status: "FIXED" },
      },
    );
    await assert.rejects(capture("upsert-issue", {}), /Invalid input/);
  });

  it("maps list-issues, history aggregate, perf runId", async () => {
    assert.deepEqual((await capture("list-issues", { status: "ACTIVE", limit: 10 })).request, {
      path: "/api/mcp/list_issues",
      body: { statuses: ["ACTIVE"], limit: 10 },
    });
    assert.deepEqual((await capture("get-execution-history", { aggregate: true, testId: "t1" })).request, {
      path: "/api/mcp/list_execution_history",
      body: { testId: "t1", aggregate: true },
    });
    assert.deepEqual((await capture("get-execution-history", {})).request, {
      path: "/api/mcp/list_execution_history",
      body: {},
    });
    assert.deepEqual((await capture("list-perf-runs", { runId: "01ABC", includeRaw: true })).request, {
      path: "/api/mcp/list_perf_runs",
      body: { runId: "01ABC", includeRaw: true },
    });
  });

  it("describes project-wide execution history and uncovered empty stories", () => {
    assert.match(
      getToolDefinition("get-execution-history")?.description ?? "",
      /With no testId, scenarioId, or scope \(folderPath\/fileIds\/filePaths\), returns project-wide history/,
    );
    assert.match(getToolDefinition("get-execution-history")?.description ?? "", /including recent failures/);
    assert.match(
      getToolDefinition("get-requirement-coverage")?.description ?? "",
      /Stories with no scenarios are returned as uncovered when includeNonCoveredUserStories is true/,
    );
    assert.match(
      getToolDefinition("get-requirement-coverage")?.description ?? "",
      /including when includeNonCoveredTestScenarios is also true/,
    );
    assert.match(
      getToolDefinition("get-requirement-coverage")?.description ?? "",
      /invalid values such as approved return a 400 listing valid statuses/,
    );
  });

  it("advertises scenarioLifecycleStatuses values without rejecting extra allowlist strings", async () => {
    const advertised = getToolDefinition("get-requirement-coverage")!.inputSchema.toJSONSchema({ io: "input" }) as {
      properties?: {
        scenarioLifecycleStatuses?: {
          items?: { anyOf?: Array<{ enum?: string[]; type?: string }>; enum?: string[] };
          description?: string;
        };
      };
    };
    const items = advertised.properties?.scenarioLifecycleStatuses?.items;
    const listed = [
      ...(items?.enum ?? []),
      ...((items?.anyOf ?? []).flatMap((s) => s.enum ?? [])),
    ];
    for (const value of ["draft", "ready", "blocked"]) {
      assert.ok(listed.includes(value), `schema should list ${value}`);
    }
    assert.deepEqual([...SCENARIO_LIFECYCLE_STATUS_VALUES], [
      "draft",
      "ready",
      "blocked",
      "archived",
      "suggested",
      "in progress",
      "done",
    ]);
    assert.match(
      advertised.properties?.scenarioLifecycleStatuses?.description ?? "",
      /draft, ready, blocked/,
    );

    const extras = ["archived", "suggested", "in progress", "done", "approved"];
    assert.deepEqual(
      (await capture("get-requirement-coverage", { scenarioLifecycleStatuses: extras })).request,
      {
        path: "/api/mcp/list_requirement_coverage",
        body: { scenarioLifecycleStatuses: extras },
      },
    );
    assert.deepEqual(
      (
        await capture("get-requirement-coverage", {
          includeNonCoveredUserStories: true,
          includeNonCoveredTestScenarios: true,
        })
      ).request,
      {
        path: "/api/mcp/list_requirement_coverage",
        body: { includeNonCoveredUserStories: true, includeNonCoveredTestScenarios: true },
      },
    );
  });

  it("maps pathway coverage tools", async () => {
    assert.deepEqual((await capture("get-pathway-coverage-setup-status", {})).request, {
      path: "/api/mcp/get_pathway_coverage_setup_status",
      body: {},
    });
    assert.deepEqual((await capture("get-pathway-coverage", {})).request, {
      path: "/api/mcp/get_pathway_coverage",
      body: {},
    });
    assert.deepEqual(
      (
        await capture("get-pathway-coverage", {
          storyOrdinalIds: [12, "13"],
          scopes: [{ folderPath: "plans/stories/checkout", artifactType: "USER_STORY_ARTIFACT" }],
          release: "1.2.0",
          operationKeys: ["retail-api:getAccount"],
          prodEnvironment: "prod",
          testEnvironments: ["staging"],
          prodWindowDays: 14,
          maxEntrypoints: 5,
          maxGapsPerEntrypoint: 3,
          includeStoryView: true,
        })
      ).request,
      {
        path: "/api/mcp/get_pathway_coverage",
        body: {
          storyOrdinalIds: [12, 13],
          scopes: [{ folderPath: ["plans", "stories", "checkout"], artifactType: "USER_STORY_ARTIFACT" }],
          release: "1.2.0",
          operationKeys: ["retail-api:getAccount"],
          prodEnvironment: "prod",
          testEnvironments: ["staging"],
          prodWindowDays: 14,
          maxEntrypoints: 5,
          maxGapsPerEntrypoint: 3,
          includeStoryView: true,
        },
      },
    );
    await assert.rejects(() => capture("get-pathway-coverage", { prodWindowDays: 365 }));
    await assert.rejects(() => capture("get-pathway-coverage", { storyOrdinalIds: [0] }));
  });

  it("accepts US-<n> story ids and rejects anything that is not a positive integer", async () => {
    assert.deepEqual(
      (await capture("get-pathway-coverage", { storyOrdinalIds: ["US-12", "12", " us-7 ", 13] })).request?.body,
      { storyOrdinalIds: [12, 12, 7, 13] },
    );
    for (const bad of ["abc", "0", "US-0", "1.5", 1.5, 0, -3, "US-", "12abc", ""]) {
      await assert.rejects(
        () => capture("get-pathway-coverage", { storyOrdinalIds: [bad] }),
        Error,
        `pathway should reject ${JSON.stringify(bad)}`,
      );
      await assert.rejects(
        () => capture("get-feature-flag-coverage", { storyOrdinalIds: [bad] }),
        Error,
        `feature flag should reject ${JSON.stringify(bad)}`,
      );
    }
    assert.deepEqual(
      (await capture("get-feature-flag-coverage", { storyOrdinalIds: ["US-12", 13] })).request?.body,
      { storyOrdinalIds: ["12", "13"] },
    );
    assert.deepEqual(
      (await capture("set-story-feature-flag-relevance", { storyOrdinalId: "US-4", flagKey: "f", state: "AUTO" })).request
        ?.body,
      { flagKey: "f", state: "AUTO", storyOrdinalId: "4" },
    );
    const advertised = getToolDefinition("get-pathway-coverage")!.inputSchema.toJSONSchema({ io: "input" }) as {
      properties?: { storyOrdinalIds?: { items?: { anyOf?: Array<{ type?: string }> } } };
    };
    assert.deepEqual(
      (advertised.properties?.storyOrdinalIds?.items?.anyOf ?? []).map((s) => s.type).sort(),
      ["integer", "string"],
    );
  });

  it("sends an exact pathway test window as epoch millis and validates it", async () => {
    assert.deepEqual(
      (
        await capture("get-pathway-coverage", {
          testWindowStartMillis: "2026-09-01T00:00:00Z",
          testWindowEndMillis: 1788825600000,
        })
      ).request?.body,
      {
        testWindowStartMillis: String(Date.parse("2026-09-01T00:00:00Z")),
        testWindowEndMillis: "1788825600000",
      },
    );
    assert.deepEqual(
      (
        await capture("get-pathway-coverage", {
          testWindowDays: 7,
          testWindowStartMillis: "2026-09-01",
          testWindowEndMillis: "1788825600000",
        })
      ).request?.body,
      {
        testWindowDays: 7,
        testWindowStartMillis: String(Date.UTC(2026, 8, 1)),
        testWindowEndMillis: "1788825600000",
      },
    );
    await assert.rejects(
      () => capture("get-pathway-coverage", { testWindowStartMillis: "2026-09-01" }),
      /must be set together/,
    );
    await assert.rejects(
      () => capture("get-pathway-coverage", { testWindowEndMillis: "2026-09-01" }),
      /must be set together/,
    );
    await assert.rejects(
      () => capture("get-pathway-coverage", { testWindowStartMillis: "2026-09-08", testWindowEndMillis: "2026-09-01" }),
      /before testWindowEndMillis/,
    );
    await assert.rejects(
      () => capture("get-pathway-coverage", { testWindowStartMillis: "yesterday", testWindowEndMillis: "2026-09-01" }),
      /Invalid date/,
    );
    assert.match(getToolDefinition("get-pathway-coverage")?.description ?? "", /scopeExecutionCount/);
    assert.match(getToolDefinition("get-pathway-coverage")?.description ?? "", /ignoredBy/);
    assert.equal(annotationsForTool("get-pathway-coverage").readOnlyHint, true);
    assert.equal(annotationsForTool("get-pathway-coverage-setup-status").readOnlyHint, true);
    assert.match(getToolDefinition("get-pathway-coverage")?.description ?? "", /exemplar/);
  });

  it("maps get-code-coverage", async () => {
    assert.deepEqual((await capture("get-code-coverage", {})).request, {
      path: "/api/mcp/get_code_coverage",
      body: { compact: true },
    });
    assert.deepEqual((await capture("get-code-coverage", { full: true })).request?.body, {});
    assert.deepEqual((await capture("get-code-coverage", { layers: ["e2e", "unit"] })).request?.body, {
      compact: true,
      layers: ["CODE_COVERAGE_LAYER_E2E", "CODE_COVERAGE_LAYER_UNIT"],
    });
    assert.deepEqual(
      (
        await capture("get-code-coverage", {
          release: " 1.2 ",
          coverageScope: "all",
          states: ["NOT_EXECUTED", "CODE_COVERAGE_PARTIAL"],
          componentName: "web",
          pathPrefix: "apps/web",
          limit: 50,
          includeDeleted: true,
          functionId: "abc",
        })
      ).request?.body,
      {
        release: "1.2",
        coverageScope: "CODE_COVERAGE_SCOPE_ALL",
        states: ["CODE_COVERAGE_NOT_EXECUTED", "CODE_COVERAGE_PARTIAL"],
        componentName: "web",
        pathPrefix: "apps/web",
        limit: 50,
        includeDeleted: true,
        functionId: "abc",
        compact: true,
      },
    );
    assert.equal(annotationsForTool("get-code-coverage").readOnlyHint, true);
  });

  it("rejects unknown get-code-coverage parameters", async () => {
    await assert.rejects(() => capture("get-code-coverage", { testLayer: "UNIT" }), /testLayer/);
  });

  it("maps get-code-coverage-tree", async () => {
    assert.deepEqual((await capture("get-code-coverage-tree", {})).request, {
      path: "/api/mcp/get_code_coverage_tree",
      body: {},
    });
    assert.deepEqual(
      (
        await capture("get-code-coverage-tree", {
          release: " 1.2 ",
          path: "web/src",
          depth: 2,
          layers: ["e2e", "CODE_COVERAGE_LAYER_UNIT", "Integration"],
          changedOnly: true,
          includeNotInstrumented: true,
          states: ["not_executed"],
        })
      ).request?.body,
      {
        release: "1.2",
        path: "web/src",
        depth: 2,
        layers: ["CODE_COVERAGE_LAYER_E2E", "CODE_COVERAGE_LAYER_UNIT", "CODE_COVERAGE_LAYER_INTEGRATION"],
        changedOnly: true,
        includeNotInstrumented: true,
        states: ["CODE_COVERAGE_NOT_EXECUTED"],
      },
    );
    assert.equal(annotationsForTool("get-code-coverage-tree").readOnlyHint, true);
    await assert.rejects(() => capture("get-code-coverage-tree", { depth: 4 }));
    await assert.rejects(() => capture("get-code-coverage-tree", { layers: ["smoke"] }));
    await assert.rejects(() => capture("get-code-coverage-tree", { folder: "web" }), /folder/);
  });

  it("maps release code coverage (deprecated unlisted alias)", async () => {
    assert.equal(getToolDefinition("get-release-code-coverage")?.unlisted, true);
    assert.deepEqual((await capture("get-release-code-coverage", { release: " 1.2 " })).request, {
      path: "/api/mcp/get_release_code_coverage",
      body: { release: "1.2" },
    });
    assert.deepEqual(
      (
        await capture("get-release-code-coverage", {
          release: "1.2",
          states: ["NOT_EXECUTED", "CODE_COVERAGE_PARTIAL"],
          componentName: "web",
          pathPrefix: "apps/web",
          limit: 50,
          includeDeleted: true,
        })
      ).request?.body,
      {
        release: "1.2",
        states: ["CODE_COVERAGE_NOT_EXECUTED", "CODE_COVERAGE_PARTIAL"],
        componentName: "web",
        pathPrefix: "apps/web",
        limit: 50,
        includeDeleted: true,
      },
    );
    assert.equal(annotationsForTool("get-release-code-coverage").readOnlyHint, true);
  });

  it("maps query-truecoverage views to the same backends as the old tools", async () => {
    const scope = {
      environment: "QA",
      timeWindow: { relativeWindow: "604800s" },
    };
    assert.deepEqual(
      (await capture("query-truecoverage", { view: "events", baseScope: scope, comparisonScope: scope })).request,
      {
        path: "/api/mcp/truecoverage_list_events",
        body: {
          baseExecutionScope: scope,
          comparisonExecutionScope: scope,
        },
      },
    );
    assert.deepEqual(
      (
        await capture("get-truecoverage-events", {
          baseExecutionScope: scope,
          comparisonExecutionScope: scope,
        })
      ).request,
      {
        path: "/api/mcp/truecoverage_list_events",
        body: {
          baseExecutionScope: scope,
          comparisonExecutionScope: scope,
        },
      },
    );
    assert.deepEqual(
      (
        await capture("query-truecoverage", {
          view: "event-details",
          eventTitle: "Checkout",
          baseExecutionScope: scope,
        })
      ).request,
      {
        path: "/api/mcp/truecoverage_event_details",
        body: { eventTitle: "Checkout", baseExecutionScope: scope },
      },
    );
    assert.deepEqual(
      (
        await capture("query-truecoverage", {
          view: "time-series",
          baseScope: scope,
          eventTitle: "Checkout",
          metricType: "SESSION_COUNT",
        })
      ).request,
      {
        path: "/api/mcp/truecoverage_event_time_series",
        body: { baseExecutionScope: scope, eventTitle: "Checkout", metricType: "SESSION_COUNT" },
      },
    );
    assert.deepEqual(
      (
        await capture("query-truecoverage", {
          view: "transition",
          eventTitle: "A",
          nextEventTitle: "B",
          baseScope: scope,
          coverageScope: scope,
        })
      ).request,
      {
        path: "/api/mcp/truecoverage_detailed_event_transition",
        body: {
          eventTitle: "A",
          nextEventTitle: "B",
          baseScope: scope,
          coverageScope: scope,
        },
      },
    );
    assert.deepEqual(
      (
        await capture("query-truecoverage", {
          view: "child-tree",
          eventTitle: "A",
          baseScope: scope,
        })
      ).request,
      {
        path: "/api/mcp/truecoverage_list_child_event_tree",
        body: { eventTitle: "A", baseScope: scope },
      },
    );
    await assert.rejects(() => capture("query-truecoverage", { view: "events" }), /baseScope/);
    await assert.rejects(
      () => capture("query-truecoverage", { view: "transition", baseScope: scope, eventTitle: "A" }),
      /nextEventTitle/,
    );
  });

  it("maps list-truecoverage-dimensions kinds to the same backends as the old tools", async () => {
    assert.deepEqual((await capture("list-truecoverage-dimensions", { kind: "environments" })).request, {
      path: "/api/mcp/list_rum_environments",
      body: {},
    });
    assert.deepEqual((await capture("list-rum-environments", {})).request, {
      path: "/api/mcp/list_rum_environments",
      body: {},
    });
    assert.deepEqual(
      (await capture("list-truecoverage-dimensions", { kind: "session-metadata-keys" })).request,
      { path: "/api/mcp/truecoverage_session_metadata_keys", body: {} },
    );
    assert.deepEqual((await capture("get-truecoverage-session-metadata-keys", {})).request, {
      path: "/api/mcp/truecoverage_session_metadata_keys",
      body: {},
    });
    assert.deepEqual(
      (
        await capture("list-truecoverage-dimensions", {
          kind: "event-metadata-keys",
          eventTitle: "Checkout",
        })
      ).request,
      { path: "/api/mcp/truecoverage_event_metadata_keys", body: { eventTitle: "Checkout" } },
    );
    assert.deepEqual(
      (await capture("get-truecoverage-event-metadata-keys", { eventTitle: "Checkout" })).request,
      { path: "/api/mcp/truecoverage_event_metadata_keys", body: { eventTitle: "Checkout" } },
    );
    await assert.rejects(
      () => capture("list-truecoverage-dimensions", { kind: "event-metadata-keys" }),
      /eventTitle/,
    );
    const deprecated = [
      ["list-rum-environments", /list-truecoverage-dimensions kind=environments/],
      ["get-truecoverage-events", /query-truecoverage view=events/],
      ["get-truecoverage-event-details", /query-truecoverage view=event-details/],
      ["get-truecoverage-child-event-tree", /query-truecoverage view=child-tree/],
      ["get-truecoverage-event-transition", /query-truecoverage view=transition/],
      ["get-truecoverage-event-time-series", /query-truecoverage view=time-series/],
      ["get-truecoverage-session-metadata-keys", /list-truecoverage-dimensions kind=session-metadata-keys/],
      ["get-truecoverage-event-metadata-keys", /list-truecoverage-dimensions kind=event-metadata-keys/],
    ] as const;
    for (const [kebab, note] of deprecated) {
      assert.equal(getToolDefinition(kebab)?.unlisted, undefined, `${kebab} stays listed this release`);
      assert.match(getToolDefinition(kebab)?.description ?? "", /Deprecated:/, kebab);
      assert.match(getToolDefinition(kebab)?.description ?? "", note, kebab);
    }
    assert.equal(getToolDefinition("query-truecoverage")?.unlisted, undefined);
    assert.equal(getToolDefinition("list-truecoverage-dimensions")?.unlisted, undefined);
  });

  it("maps feature flag coverage tools", async () => {
    assert.deepEqual((await capture("get-feature-flag-setup-status", {})).request, {
      path: "/api/mcp/get_feature_flag_setup_status",
      body: {},
    });
    assert.deepEqual((await capture("get-feature-flag-coverage", {})).request, {
      path: "/api/mcp/get_feature_flag_coverage",
      body: {},
    });
    assert.deepEqual(
      (
        await capture("get-feature-flag-coverage", {
          scopes: [{ folderPath: "plans/stories/checkout", artifactType: "USER_STORY_ARTIFACT" }, { ids: ["s1"] }],
          storyOrdinalIds: [12, "13"],
          branchName: "main",
          environment: "staging",
          windowStartMillis: 1789000000000,
          windowEndMillis: "1789584000000",
          release: "1.2.0",
          untestedOnly: false,
          maxStories: 50,
        })
      ).request,
      {
        path: "/api/mcp/get_feature_flag_coverage",
        body: {
          scopes: [
            { folderPath: ["plans", "stories", "checkout"], artifactType: "USER_STORY_ARTIFACT" },
            { ids: ["s1"] },
          ],
          storyOrdinalIds: ["12", "13"],
          branchName: "main",
          environment: "staging",
          windowStartMillis: "1789000000000",
          windowEndMillis: "1789584000000",
          release: "1.2.0",
          untestedOnly: false,
          maxStories: 50,
        },
      },
    );
    assert.deepEqual(
      (
        await capture("set-story-feature-flag-relevance", {
          storyOrdinalId: 7,
          flagKey: "new-checkout",
          state: "PINNED",
        })
      ).request,
      {
        path: "/api/mcp/set_story_feature_flag_relevance",
        body: { flagKey: "new-checkout", state: "PINNED", storyOrdinalId: "7" },
      },
    );
    assert.deepEqual(
      (await capture("set-story-feature-flag-relevance", { storyId: "st-1", flagKey: "f", state: "AUTO" })).request,
      {
        path: "/api/mcp/set_story_feature_flag_relevance",
        body: { flagKey: "f", state: "AUTO", storyId: "st-1" },
      },
    );
    await assert.rejects(() =>
      capture("set-story-feature-flag-relevance", { flagKey: "f", state: "AUTO" }),
    );
    await assert.rejects(() =>
      capture("set-story-feature-flag-relevance", { storyId: "st-1", flagKey: "f", state: "MAYBE" }),
    );
    assert.deepEqual(
      [
        annotationsForTool("get-feature-flag-setup-status").readOnlyHint,
        annotationsForTool("get-feature-flag-coverage").readOnlyHint,
        annotationsForTool("set-story-feature-flag-relevance").readOnlyHint,
        annotationsForTool("set-story-feature-flag-relevance").idempotentHint,
      ],
      [true, true, false, true],
    );
    assert.match(getToolDefinition("get-feature-flag-setup-status")?.description ?? "", /settingsUrl/);
    assert.match(getToolDefinition("get-feature-flag-coverage")?.description ?? "", /untested arms only/);
  });

  it("maps upsert-release to server field names", async () => {
    assert.deepEqual(
      (
        await capture("upsert-release", {
          version: "1.2.0",
          gitCommitSha: "abc",
          priorReleaseVersion: "1.1.0",
          releaseType: "MINOR",
          lifecycleStatus: "ACTIVE",
          environment: "QA",
        })
      ).request,
      {
        path: "/api/mcp/upsert_release",
        body: {
          version: "1.2.0",
          gitCommitSha: "abc",
          priorReleaseVersion: "1.1.0",
          releaseType: "MINOR",
          lifecycleStatus: "ACTIVE",
          environment: "QA",
        },
      },
    );
    assert.deepEqual(
      (
        await capture("upsert-release", {
          version: "1.2.0",
          gitSha: "abc",
          dueDateMillis: 1790000000000,
          branchId: "br-1",
        })
      ).request,
      {
        path: "/api/mcp/upsert_release",
        body: { version: "1.2.0", gitCommitSha: "abc", dueDateMillis: "1790000000000", branchId: "br-1" },
      },
    );
    assert.deepEqual(
      (
        await capture("upsert-release", {
          version: "1.2.0",
          focusAreas: [{ folderPath: ["plans", "scenarios", "checkout"], artifactType: "SCENARIO_ARTIFACT" }],
        })
      ).request,
      {
        path: "/api/mcp/upsert_release",
        body: {
          version: "1.2.0",
          focusAreas: [{ folderPath: ["plans", "scenarios", "checkout"], artifactType: "SCENARIO_ARTIFACT" }],
        },
      },
    );
  });

  it("maps create-security-scan", async () => {
    assert.deepEqual(
      (
        await capture("create-security-scan", {
          version: "1.2.0",
          sastCheckConfig: { scope: "RELEASE_SCOPED", rules: "STANDARD" },
        })
      ).request,
      {
        path: "/api/mcp/create_security_scan",
        body: {
          version: "1.2.0",
          sastCheckConfig: { scope: "RELEASE_SCOPED", rules: "STANDARD" },
        },
      },
    );
  });

  it("maps manage-test-run create vs update and commitRange", async () => {
    assert.deepEqual((await capture("manage-test-run", { release: "1.2.0", title: "Sprint 12" })).request, {
      path: "/api/mcp/manage_test_run",
      body: { release: "1.2.0", title: "Sprint 12" },
    });
    assert.deepEqual(
      (
        await capture("manage-test-run", {
          id: "tr-1",
          status: "COMPLETED",
          dueDate: "2026-10-30",
          batchInvocationIds: ["b1", "b2"],
          commitRange: "LINK",
        })
      ).request,
      {
        path: "/api/mcp/manage_test_run",
        body: {
          id: "tr-1",
          dueDate: String(Date.parse("2026-10-30")),
          status: "COMPLETED",
          batchInvocationIds: ["b1", "b2"],
          commitRange: "MCP_TEST_RUN_COMMIT_RANGE_LINK",
        },
      },
    );
    assert.deepEqual(
      (await capture("manage-test-run", { id: "tr-1", commitRange: "FIND" })).request,
      {
        path: "/api/mcp/manage_test_run",
        body: { id: "tr-1", commitRange: "MCP_TEST_RUN_COMMIT_RANGE_FIND" },
      },
    );
    await assert.rejects(capture("manage-test-run", {}), /Invalid input/);
    await assert.rejects(capture("manage-test-run", { title: "Sprint 12" }), /Invalid input/);
  });

  it("maps ask-about-testchimp question and CLI alias", async () => {
    assert.deepEqual(
      (await capture("ask-about-testchimp", { question: "What is TestChimp's intended QA workflow?" })).request,
      {
        path: "/api/mcp/ask_about_testchimp",
        body: { question: "What is TestChimp's intended QA workflow?" },
      },
    );
    assert.deepEqual(
      (await capture("ask-testchimp-question", { question: "Why prefer TrueCoverage over coverage %?" })).request,
      {
        path: "/api/mcp/ask_about_testchimp",
        body: { question: "Why prefer TrueCoverage over coverage %?" },
      },
    );
    await assert.rejects(capture("ask-about-testchimp", {}), /Invalid input/);
    await assert.rejects(
      capture("ask-about-testchimp", { question: "x".repeat(ASK_ABOUT_TESTCHIMP_QUESTION_MAX + 1) }),
      /Invalid input/,
    );
    assert.deepEqual(
      (await capture("ask-about-testchimp", { question: "x".repeat(ASK_ABOUT_TESTCHIMP_QUESTION_MAX) })).request,
      {
        path: "/api/mcp/ask_about_testchimp",
        body: { question: "x".repeat(ASK_ABOUT_TESTCHIMP_QUESTION_MAX) },
      },
    );
    assert.equal(ASK_ABOUT_TESTCHIMP_QUESTION_MAX, 2000);
    assert.equal(getToolDefinition("ask-testchimp-question")?.kebab, "ask-about-testchimp");
    const description = getToolDefinition("ask-about-testchimp")?.description ?? "";
    assert.match(description, /max 2000 characters/);
    assert.match(description, /20 questions per project per hour/);
  });

  it("maps OpenAPI-only 2.0 tools", async () => {
    assert.deepEqual(
      (await capture("ingest-scenario-execution", { scenarioOrdinalId: 12, result: "SMART_TEST_EXECUTION_COMPLETED" }))
        .request,
      {
        path: "/api/mcp/ingest_scenario_execution",
        body: { result: "SMART_TEST_EXECUTION_COMPLETED", scenarioOrdinalId: "12" },
      },
    );
    assert.deepEqual(
      (await capture("list-execution-job-dimension-values", { dimension: "PLATFORM_EXECUTION_JOB_FILTER_DIMENSION" }))
        .request,
      {
        path: "/api/mcp/list_execution_job_dimension_values",
        body: { dimension: "PLATFORM_EXECUTION_JOB_FILTER_DIMENSION" },
      },
    );
    assert.deepEqual((await capture("list-test-planning-trends", { release: "1.2.0" })).request, {
      path: "/api/mcp/list_test_planning_trends",
      body: { release: "1.2.0" },
    });
    assert.deepEqual(
      (await capture("select-smart-smoke-tests", { maxTests: 5, includeTags: ["smoke"] })).request,
      {
        path: "/api/mcp/select_smart_smoke_tests",
        body: { includeTags: ["smoke"], maxTests: 5 },
      },
    );
  });

  it("maps upsert-release-note and get-release-note to the release note endpoints", async () => {
    assert.deepEqual(
      (await capture("upsert-release-note", { version: " 1.2.0 ", content: "# Notes" })).request,
      {
        path: "/api/mcp/upsert_release_note",
        body: { version: "1.2.0", content: "# Notes" },
      },
    );
    assert.deepEqual((await capture("get-release-note", { version: "1.2.0" })).request, {
      path: "/api/mcp/get_release_note",
      body: { version: "1.2.0" },
    });
    assert.equal(annotationsForTool("get-release-note").readOnlyHint, true);
    assert.equal(annotationsForTool("upsert-release-note").readOnlyHint, false);
    assert.equal(annotationsForTool("upsert-release-note").idempotentHint, true);
  });

  it("maps get-release detail vs list filters", async () => {
    assert.deepEqual((await capture("get-release", {})).request, {
      path: "/api/mcp/get_release",
      body: {},
    });
    assert.deepEqual((await capture("get-release", { version: "1.2.0", detail: "GATE" })).request, {
      path: "/api/mcp/get_release",
      body: { version: "1.2.0", detail: "MCP_RELEASE_VIEW_GATE" },
    });
    assert.deepEqual(
      (
        await capture("get-release", {
          environment: "QA",
          pageSize: 20,
          pageToken: "tok",
          excludeArchived: true,
        })
      ).request,
      {
        path: "/api/mcp/get_release",
        body: { environment: "QA", pageSize: 20, pageToken: "tok", excludeArchived: true },
      },
    );
  });

  it("maps remaining OpenAPI request fields without extras", async () => {
    assert.deepEqual(
      (await capture("promote-perf-baseline", { runId: "run-1", envClass: "staging" })).request,
      {
        path: "/api/mcp/promote_perf_baseline",
        body: { runId: "run-1", envClass: "staging" },
      },
    );
    assert.deepEqual(
      (
        await capture("upsert-screen-states", {
          gitCommitSha: "abc",
          screenStates: [
            {
              screen: "Login",
              states: ["empty"],
              stateDetails: [{ state: "empty", firstDiscoveredCommitSha: "abc", isNewInRange: true }],
            },
          ],
        })
      ).request,
      {
        path: "/api/mcp/upsert_screen_states",
        body: {
          gitCommitSha: "abc",
          screenStates: [
            {
              screen: "Login",
              states: ["empty"],
              stateDetails: [{ state: "empty", firstDiscoveredCommitSha: "abc", isNewInRange: true }],
            },
          ],
        },
      },
    );
    assert.deepEqual(
      (
        await capture("report-requirement-quality-findings", {
          report: {
            createdAtMillis: 1790000000000,
            scoresUpdatedAtMillis: "1790000000001",
            subject: { subjectType: "STORY", subjectEntityId: "ent-1", ordinalId: 3 },
            findings: [{ title: "gap", linkedIssueOrdinalId: 9 }],
          },
        })
      ).request,
      {
        path: "/api/mcp/report_requirement_quality_findings",
        body: {
          report: {
            createdAtMillis: "1790000000000",
            scoresUpdatedAtMillis: "1790000000001",
            subject: { subjectType: "STORY", subjectEntityId: "ent-1", ordinalId: 3 },
            findings: [{ title: "gap", linkedIssueOrdinalId: 9 }],
          },
        },
      },
    );
  });

  it("keeps CLI subcommand parity with MCP tool names", () => {
    const names = new Set<string>();
    const walk = (cmd: ReturnType<typeof buildCliProgram>) => {
      names.add(cmd.name());
      for (const child of cmd.commands) walk(child);
    };
    walk(buildCliProgram());
    const nestedAliases: Record<string, string> = {
      "ack-bot-events": "ack",
      "register-bot-profile": "register-profile",
      "approve-agentwatch-pairing": "approve-pairing",
      "get-bot-credentials": "get-credentials",
      "save-workspace-creds": "save-creds",
      "ask-about-testchimp": "ask-testchimp-question",
    };
    for (const kebab of TOOL_DEFINITIONS.map((t) => t.kebab)) {
      assert.ok(
        names.has(kebab) || names.has(nestedAliases[kebab] ?? ""),
        `CLI is missing a subcommand for ${kebab}`,
      );
    }
  });
});

describe("ack-bot-events", () => {
  it("posts deduped eventIds to the delivery ackUrl", async () => {
    let request: { pathOrUrl: string; body: unknown } | undefined;
    const response = JSON.stringify({ results: [{ eventId: "e1", status: "BOT_ACK_ACKED" }] });
    const result = await runTool(
      "ack-bot-events",
      { eventIds: ["e1", "e1", "e2"], ackUrl: "https://ingress.testchimp.io/bot/events/ack" },
      {
        postMcp: async () => assert.fail("ack must not go to featureservice"),
        postIngress: async (pathOrUrl, body) => {
          request = { pathOrUrl, body };
          return response;
        },
      },
    );
    assert.deepEqual(request, {
      pathOrUrl: "https://ingress.testchimp.io/bot/events/ack",
      body: { eventIds: ["e1", "e2"] },
    });
    assert.equal(result, response);
  });

  it("defaults to the ingress ack path", async () => {
    let target: string | undefined;
    await runTool("ack-bot-events", { eventIds: ["e1"] }, {
      postMcp: async () => "{}",
      postIngress: async (pathOrUrl) => {
        target = pathOrUrl;
        return "{}";
      },
    });
    assert.equal(target, "/bot/events/ack");
  });

  it("explains a 404 from an older backend", async () => {
    await assert.rejects(
      runTool("ack-bot-events", { eventIds: ["e1"] }, {
        postMcp: async () => "{}",
        postIngress: async () => {
          throw new TestChimpHttpError(404, "Not Found", "");
        },
      }),
      /does not support bot acks yet/,
    );
  });

  it("validates eventIds count and characters", async () => {
    const ctx = { postMcp: async () => "{}", postIngress: async () => "{}" };
    await assert.rejects(runTool("ack-bot-events", { eventIds: [] }, ctx), /Invalid input/);
    const tooMany = Array.from({ length: 101 }, (_, i) => `e${i}`);
    await assert.rejects(runTool("ack-bot-events", { eventIds: tooMany }, ctx), /Invalid input/);
    await assert.rejects(runTool("ack-bot-events", { eventIds: ["é"] }, ctx), /Invalid input/);
  });
});

describe("bot tools", () => {
  async function capture(kebab: string, args: Record<string, unknown>) {
    let request: { path: string; body: unknown } | undefined;
    await runTool(kebab, args, {
      postMcp: async (path, body) => {
        request = { path, body };
        return "{}";
      },
    });
    return request;
  }

  it("maps read tools to their endpoints", async () => {
    assert.deepEqual(await capture("get-my-tasks", { userId: "u1" }), {
      path: "/api/mcp/get_my_tasks",
      body: { userId: "u1" },
    });
    assert.deepEqual(await capture("get-my-tasks", {}), { path: "/api/mcp/get_my_tasks", body: {} });
    assert.deepEqual(await capture("list-tests-awaiting-verification", { limit: 5 }), {
      path: "/api/mcp/list_tests_awaiting_verification",
      body: { limit: 5 },
    });
    assert.deepEqual(await capture("list-tests-with-verification-issues", { limit: 5 }), {
      path: "/api/mcp/list_tests_with_verification_issues",
      body: { limit: 5 },
    });
    assert.deepEqual(await capture("get-qa-posture", {}), { path: "/api/mcp/get_qa_posture", body: {} });
    assert.deepEqual(await capture("get-bot-compat", {}), { path: "/api/mcp/get_bot_compat", body: {} });
    assert.deepEqual(await capture("get-bot-profile", {}), { path: "/api/mcp/get_bot_profile", body: {} });
    assert.deepEqual(await capture("get-project-credentials", {}), {
      path: "/api/mcp/get_project_credentials",
      body: {},
    });
  });

  it("maps invite-team-members to its endpoint and caps the batch", async () => {
    assert.deepEqual(await capture("invite-team-members", { emails: [" a@x.io ", "b@x.io"] }), {
      path: "/api/mcp/invite_team_members",
      body: { emails: ["a@x.io", "b@x.io"] },
    });
    await assert.rejects(capture("invite-team-members", { emails: [] }), /Invalid input/);
    const tooMany = Array.from({ length: 21 }, (_, i) => `u${i}@x.io`);
    await assert.rejects(capture("invite-team-members", { emails: tooMany }), /Invalid input/);
  });

  it("maps update-workflow-execution-assignees ids and emails to the right fields", async () => {
    assert.deepEqual(
      await capture("update-workflow-execution-assignees", {
        workflowExecutionId: " ex1 ",
        assignee: "bob@x.io",
        addCc: ["u2", "carol@x.io"],
        removeCc: ["u3"],
      }),
      {
        path: "/api/mcp/update_workflow_execution_assignees",
        body: {
          workflowExecutionId: "ex1",
          assigneeEmail: "bob@x.io",
          addCcUserIds: ["u2"],
          addCcEmails: ["carol@x.io"],
          removeCcUserIds: ["u3"],
        },
      },
    );
    assert.deepEqual(
      await capture("update-workflow-execution-assignees", { workflowExecutionId: "ex1", assignee: "u9" }),
      { path: "/api/mcp/update_workflow_execution_assignees", body: { workflowExecutionId: "ex1", assigneeUserId: "u9" } },
    );
    assert.deepEqual(
      await capture("ask-user-question-async", {
        workflowExecutionId: " ex1 ",
        question: "Which suite?",
        choices: [
          { id: "smoke", label: "Smoke" },
          { id: "full", label: "Full" },
        ],
        recommendedChoiceId: "smoke",
      }),
      {
        path: "/api/mcp/ask_user_question_async",
        body: {
          workflowExecutionId: "ex1",
          question: "Which suite?",
          choices: [
            { id: "smoke", label: "Smoke" },
            { id: "full", label: "Full" },
          ],
          recommendedChoiceId: "smoke",
        },
      },
    );
    assert.deepEqual(await capture("get-workflow-executions", { assignedToMeOnly: true, pendingApprovalOnly: true }), {
      path: "/api/mcp/get_workflow_executions",
      body: { pendingApprovalOnly: true, assignedToMeOnly: true },
    });
  });

  it("adds public backend / ingress hosts to project credentials", async () => {
    const saved = { ...process.env };
    try {
      delete process.env.TESTCHIMP_PUBLIC_BACKEND_URL;
      delete process.env.TESTCHIMP_PUBLIC_INGRESS_URL;
      delete process.env.TESTCHIMP_INGRESS_URL;
      process.env.TESTCHIMP_BACKEND_URL = "https://featureservice-staging.testchimp.io/";
      const ctx = { postMcp: async () => JSON.stringify({ projectId: "p1", projectApiKey: "fake-key" }) };
      assert.deepEqual(JSON.parse(await runTool("get-project-credentials", {}, ctx)), {
        projectId: "p1",
        projectApiKey: "fake-key",
        backendUrl: "https://featureservice-staging.testchimp.io",
        ingressUrl: "https://ingress-staging.testchimp.io",
      });

      process.env.TESTCHIMP_BACKEND_URL = "http://featureservice.internal:8080";
      process.env.TESTCHIMP_PUBLIC_BACKEND_URL = "https://tc.example.com/api";
      process.env.TESTCHIMP_PUBLIC_INGRESS_URL = "https://ingress.example.com";
      const out = JSON.parse(await runTool("get-project-credentials", {}, ctx));
      assert.equal(out.backendUrl, "https://tc.example.com/api");
      assert.equal(out.ingressUrl, "https://ingress.example.com");

      delete process.env.TESTCHIMP_PUBLIC_BACKEND_URL;
      delete process.env.TESTCHIMP_PUBLIC_INGRESS_URL;
      const internal = JSON.parse(await runTool("get-project-credentials", {}, ctx));
      assert.equal(internal.backendUrl, "http://featureservice.internal:8080");
      assert.equal("ingressUrl" in internal, false);

      process.env.TESTCHIMP_INGRESS_URL = "http://ingress.internal:8080";
      process.env.TESTCHIMP_PUBLIC_BACKEND_URL = "https://featureservice.testchimp.io";
      const publicOnly = JSON.parse(await runTool("get-project-credentials", {}, ctx));
      assert.equal(publicOnly.ingressUrl, "https://ingress.testchimp.io");

      const raw = await runTool("get-project-credentials", {}, { postMcp: async () => "not json" });
      assert.equal(raw, "not json");
    } finally {
      process.env = saved;
    }
  });

  it("registers a bot profile with default filter op", async () => {
    assert.deepEqual(
      await capture("register-bot-profile", {
        role: "QA_ENGINEER",
        responsibilities: " checkout flows ",
        capabilities: ["E2E_AUTHORING", "TEST_BATCH_FIX"],
        subscriptions: [
          { eventType: "git-push", filters: [{ field: "author", value: "me" }] },
          { eventType: "e2e-batch-completed" },
        ],
      }),
      {
        path: "/bots/register_profile",
        body: {
          role: "QA_ENGINEER",
          responsibilities: "checkout flows",
          capabilities: ["E2E_AUTHORING", "TEST_BATCH_FIX"],
          subscriptions: [
            { eventType: "git-push", filters: [{ field: "author", op: "eq", value: "me" }] },
            { eventType: "e2e-batch-completed", filters: [] },
          ],
        },
      },
    );
    await assert.rejects(capture("register-bot-profile", { role: "CEO" }), /Invalid input/);
  });

  it("approves an AgentWatch pairing code", async () => {
    const pairingCode = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    assert.deepEqual(await capture("approve-agentwatch-pairing", { pairingCode: ` ${pairingCode} ` }), {
      path: "/bots/approve_agentwatch_pairing",
      body: { pairingCode },
    });
    await assert.rejects(capture("approve-agentwatch-pairing", { pairingCode: "short" }), /Invalid input/);
  });
});

describe("send-feedback", () => {
  async function capture(args: Record<string, unknown>) {
    let request: { path: string; body: unknown } | undefined;
    await runTool("send-feedback", args, {
      postMcp: async (path, body) => {
        request = { path, body };
        return "{}";
      },
    });
    return request;
  }

  it("maps the category to the proto enum and trims fields", async () => {
    assert.deepEqual(
      await capture({
        category: "USER_STRUGGLE",
        message: " Could not find the webhook key ",
        context: " bot onboarding step 5 ",
        agentName: " Grok QA bot ",
      }),
      {
        path: "/api/mcp/send_feedback",
        body: {
          category: "AGENT_FEEDBACK_CATEGORY_USER_STRUGGLE",
          message: "Could not find the webhook key",
          context: "bot onboarding step 5",
          agentName: "Grok QA bot",
        },
      },
    );
  });

  it("defaults the category to OTHER and requires a message", async () => {
    assert.deepEqual(await capture({ message: "hi" }), {
      path: "/api/mcp/send_feedback",
      body: { category: "AGENT_FEEDBACK_CATEGORY_OTHER", message: "hi" },
    });
    await assert.rejects(capture({ message: "  " }), /Invalid input/);
    await assert.rejects(capture({ message: "x", category: "PRAISE" }), /Invalid input/);
  });
});

describe("TESTCHIMP_USER_ID env fallback", () => {
  const reportArgs = {
    workflowId: "wf-1",
    workflowExecutionId: "exec-1",
    gitSha: "abc123",
    entityType: "SCENARIO",
    entityIdentity: "SC-1",
    actionType: "CREATED",
  };

  async function reportBody(args: Record<string, unknown>) {
    let body: Record<string, unknown> | undefined;
    await runTool("report-agent-action", args, {
      postMcp: async (_path, b) => {
        body = b as Record<string, unknown>;
        return "{}";
      },
    });
    return body!;
  }

  async function withEnvUser<T>(fn: () => Promise<T>): Promise<T> {
    const prev = process.env.TESTCHIMP_USER_ID;
    process.env.TESTCHIMP_USER_ID = "env-user";
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete process.env.TESTCHIMP_USER_ID;
      else process.env.TESTCHIMP_USER_ID = prev;
    }
  }

  it("report-agent-action skips env userId in isolated HTTP mode", async () => {
    await withEnvUser(async () => {
      const body = await runWithRequestAuth({ isolated: true, bearerToken: "t" }, () => reportBody(reportArgs));
      assert.equal(body.userId, undefined);
      assert.equal((body.traceability as { userId?: string } | undefined)?.userId, undefined);
    });
  });

  it("report-agent-action applies env userId outside isolated mode", async () => {
    await withEnvUser(async () => {
      assert.equal(((await reportBody(reportArgs)).traceability as { userId?: string }).userId, "env-user");
      const body = await runWithRequestAuth({ isolated: false }, () => reportBody(reportArgs));
      assert.equal((body.traceability as { userId?: string }).userId, "env-user");
    });
  });

  it("explicit userId always wins", async () => {
    await withEnvUser(async () => {
      const body = await runWithRequestAuth({ isolated: true, bearerToken: "t" }, () =>
        reportBody({ ...reportArgs, userId: "arg-user" }),
      );
      assert.equal((body.traceability as { userId?: string }).userId, "arg-user");
    });
  });

  it("agent traceability payload skips env userId in isolated mode", async () => {
    await withEnvUser(async () => {
      const fields = { workflowId: "wf-1", gitSha: "abc123" };
      assert.equal(buildAgentTraceabilityPayload(fields)?.userId, "env-user");
      const isolated = runWithRequestAuth({ isolated: true, bearerToken: "t" }, () =>
        buildAgentTraceabilityPayload(fields),
      );
      assert.equal(isolated?.userId, undefined);
      assert.equal(isolated?.workflowId, "wf-1");
    });
  });
});

describe("update-project-init-status schema", () => {
  async function capture(status: Record<string, unknown>) {
    let request: { path: string; body: unknown } | undefined;
    await runTool(
      "update-project-init-status",
      { status },
      {
        postMcp: async (path, body) => {
          request = { path, body };
          return "{}";
        },
      },
    );
    return request;
  }

  it("forwards snake_case keys and advertises only those keys", async () => {
    assert.deepEqual(PROJECT_INIT_STATUS_INPUT_KEYS, [
      "platform_comms",
      "folder_mapping",
      "connect_to_test_env",
      "ci_wiring",
      "import_plans",
      "import_tests",
      "smoke_validation",
    ]);
    const def = getToolDefinition("update-project-init-status");
    const shape = projectInitStatusFieldsSchema.shape;
    assert.deepEqual(Object.keys(shape).sort(), [...PROJECT_INIT_STATUS_INPUT_KEYS].sort());
    assert.equal("platformComms" in shape, false);
    assert.equal("overallComplete" in shape, false);
    assert.equal("overall_complete" in shape, false);
    const advertised = def!.inputSchema.toJSONSchema({ io: "input" }) as {
      properties?: { status?: { properties?: Record<string, unknown> } };
    };
    const advertisedKeys = Object.keys(advertised.properties?.status?.properties ?? {});
    assert.deepEqual(advertisedKeys.sort(), [...PROJECT_INIT_STATUS_INPUT_KEYS].sort());
    assert.equal(advertisedKeys.includes("platformComms"), false);
    assert.equal(advertisedKeys.includes("overallComplete"), false);
    assert.match(def?.description ?? "", /snake_case/);
    assert.match(def?.description ?? "", /platform_comms/);
    assert.match(def?.description ?? "", /camelCase/);

    assert.deepEqual(
      await capture({
        platform_comms: "DONE",
        folder_mapping: "PROJECT_INIT_ITEM_STATUS_DONE",
        connect_to_test_env: "SKIPPED",
      }),
      {
        path: "/api/mcp/update_project_init_status",
        body: {
          status: {
            platform_comms: "DONE",
            folder_mapping: "PROJECT_INIT_ITEM_STATUS_DONE",
            connect_to_test_env: "SKIPPED",
          },
        },
      },
    );
  });

  it("forwards legacy camelCase keys unchanged and strips overallComplete", async () => {
    assert.deepEqual(
      await capture({
        platformComms: "DONE",
        folderMapping: "PROJECT_INIT_ITEM_STATUS_DONE",
        connectToTestEnv: "SKIPPED",
        ciWiring: "INCOMPLETE",
        importPlans: "NOT_APPLICABLE",
        importTests: "DONE",
        smokeValidation: "SKIPPED",
        overallComplete: "DONE",
      }),
      {
        path: "/api/mcp/update_project_init_status",
        body: {
          status: {
            platformComms: "DONE",
            folderMapping: "PROJECT_INIT_ITEM_STATUS_DONE",
            connectToTestEnv: "SKIPPED",
            ciWiring: "INCOMPLETE",
            importPlans: "NOT_APPLICABLE",
            importTests: "DONE",
            smokeValidation: "SKIPPED",
          },
        },
      },
    );

    assert.deepEqual(
      await capture({
        platform_comms: "SKIPPED",
        platformComms: "DONE",
        overall_complete: "DONE",
      }),
      {
        path: "/api/mcp/update_project_init_status",
        body: { status: { platform_comms: "SKIPPED", platformComms: "DONE" } },
      },
    );

    assert.deepEqual(await capture({ overallComplete: "DONE", overall_complete: "SKIPPED" }), {
      path: "/api/mcp/update_project_init_status",
      body: { status: {} },
    });
  });
});

describe("save-workspace-creds", () => {
  const KEY = "fake-project-key-0001";
  const PROJECT = "proj-fixture-1";
  let root: string;
  const homes: string[] = [];

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
    delete process.env.TESTCHIMP_HOME;
  });

  it("writes .testchimp/mcp.json from fetched credentials and never returns the key", async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tc-save-ws-")));
    const home = mkdtempSync(join(tmpdir(), "tc-save-ws-home-"));
    homes.push(home);
    process.env.TESTCHIMP_HOME = home;
    mkdirSync(join(root, "repo"));
    const repo = join(root, "repo");

    let fetched = 0;
    const out = JSON.parse(
      await runTool(
        "save-workspace-creds",
        { folder: repo, projectName: "Shop" },
        {
          postMcp: async (path) => {
            assert.equal(path, "/api/mcp/get_project_credentials");
            fetched += 1;
            return JSON.stringify({
              projectId: PROJECT,
              projectName: "Shop",
              projectApiKey: KEY,
              userId: "u1",
            });
          },
        },
      ),
    );
    assert.equal(fetched, 1);
    assert.equal(out.status, "written");
    assert.equal(out.projectId, PROJECT);
    assert.equal(out.folder, realpathSync(repo));
    assert.ok(!JSON.stringify(out).includes(KEY));
    const mcpPath = workspaceMcpJsonPath(repo);
    assert.equal(statSync(mcpPath).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(mcpPath)).mode & 0o777, 0o700);
    const written = JSON.parse(readFileSync(mcpPath, "utf8"));
    assert.equal(written.mcpServers.testchimp.env.TESTCHIMP_API_KEY, KEY);
    assert.equal(written.mcpServers.testchimp.env.TESTCHIMP_PROJECT_ID, PROJECT);
    assert.equal(existsSync(join(repo, ".gitignore")), true);
  });

  it("rejects a projectId that does not match the signed-in project", async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "tc-save-ws-")));
    await assert.rejects(
      runTool(
        "save-workspace-creds",
        { folder: root, projectId: "other-proj" },
        {
          postMcp: async () => JSON.stringify({ projectId: PROJECT, projectApiKey: KEY }),
        },
      ),
      /does not match the signed-in project/,
    );
    assert.equal(existsSync(workspaceMcpJsonPath(root)), false);
  });

  it("explains hosted MCP cannot write a missing laptop path", async () => {
    await assert.rejects(
      runWithRequestAuth({ isolated: true, bearerToken: "t" }, () =>
        runTool(
          "save-workspace-creds",
          { folder: join(tmpdir(), "tc-missing-repo-path-da23") },
          {
            postMcp: async () => JSON.stringify({ projectId: PROJECT, projectApiKey: KEY }),
          },
        ),
      ),
      /hosted MCP server cannot write[\s\S]*get-project-credentials[\s\S]*\.testchimp\/creds\.json/,
    );
  });

  it("parseProjectCredentialsJson never interpolates the key into errors", () => {
    assert.throws(() => parseProjectCredentialsJson("not json"), /non-JSON/);
    assert.throws(() => parseProjectCredentialsJson("{}"), /did not return projectApiKey/);
    const creds = parseProjectCredentialsJson(
      JSON.stringify({ projectId: PROJECT, projectApiKey: KEY, backendUrl: "https://featureservice.testchimp.io" }),
    );
    assert.equal(creds.projectApiKey, KEY);
    assert.equal(creds.projectId, PROJECT);
  });
});

describe("get-onboarding-status", () => {
  async function capture(args: Record<string, unknown>) {
    let request: { path: string; body: unknown } | undefined;
    await runTool("get-onboarding-status", args, {
      postMcp: async (path, body) => {
        request = { path, body };
        return "{}";
      },
    });
    return request;
  }

  afterEach(() => {
    delete process.env.TESTCHIMP_USER_ID;
  });

  it("posts to get_onboarding_status with the given user", async () => {
    const request = await capture({ userId: " u-1 " });
    assert.deepEqual(request, { path: "/api/mcp/get_onboarding_status", body: { userId: "u-1" } });
  });

  it("falls back to TESTCHIMP_USER_ID, else sends an empty body", async () => {
    process.env.TESTCHIMP_USER_ID = "u-env";
    assert.deepEqual((await capture({}))?.body, { userId: "u-env" });
    delete process.env.TESTCHIMP_USER_ID;
    assert.deepEqual((await capture({}))?.body, {});
  });

  it("is annotated read-only", () => {
    assert.equal(annotationsForTool("get-onboarding-status").readOnlyHint, true);
  });

  it("adds next_step when the backend still wants connect-project", async () => {
    const result = await runTool(
      "get-onboarding-status",
      {},
      {
        postMcp: async () => JSON.stringify({ nextStepCommand: "/testchimp connect-project" }),
      },
    );
    const parsed = JSON.parse(result) as { next_step: string; nextStepCommand: string };
    assert.equal(parsed.nextStepCommand, "/testchimp connect-project");
    assert.match(parsed.next_step, /npx skills add testchimphq\/testchimp-skills/);
    assert.match(parsed.next_step, /\/testchimp connect-project/);
  });
});

describe("create-project", () => {
  it("posts the arguments to /api/mcp/create_project", async () => {
    let request: { path: string; body: unknown } | undefined;

    await runTool(
      "create-project",
      { projectName: "shop", initialUrl: "https://shop.example" },
      {
        postMcp: async (path, body) => {
          request = { path, body };
          return "{}";
        },
      },
    );

    assert.deepEqual(request, {
      path: "/api/mcp/create_project",
      body: { projectName: "shop", initialUrl: "https://shop.example" },
    });
  });

  it("requires a project name", async () => {
    await assert.rejects(() => runTool("create-project", {}, { postMcp: async () => "{}" }));
  });

  it("sets nextStep to write project.json and get-eaas-config", async () => {
    const result = await runTool(
      "create-project",
      { projectName: "shop" },
      {
        postMcp: async () =>
          JSON.stringify({
            projectId: "p-new",
            projectName: "shop",
            created: true,
            nextStep: "continue /testchimp connect-project",
          }),
      },
    );
    const parsed = JSON.parse(result) as { nextStep: string };
    assert.match(parsed.nextStep, /"projectId": "p-new"/);
    assert.match(parsed.nextStep, /get-eaas-config with projectId "p-new"/);
    assert.match(parsed.nextStep, /chat-only context/);
    assert.match(parsed.nextStep, /Do not write \.testchimp\/project\.json/);
    assert.match(parsed.nextStep, /If you must proceed without the skill in a repository/);
    assert.match(parsed.nextStep, /restart Claude Code/);
    assert.match(parsed.nextStep, /Do not use the CLI or testchimp login/);
  });
});

describe("list-projects", () => {
  it("posts to /api/mcp/list_my_projects with an empty body and sets next_step from the project list", async () => {
    const response = JSON.stringify({
      projects: [
        { projectId: "p1", projectName: "Alpha" },
        { projectId: "p2", projectName: "Beta", repoUrl: "https://github.com/acme/beta" },
      ],
      next_step: "Ask the user to finish setting up in TestChimp: https://prod.testchimp.io/",
    });
    let request: { path: string; body: unknown } | undefined;

    const result = await runTool(
      "list-projects",
      {},
      {
        postMcp: async (path, body) => {
          request = { path, body };
          return response;
        },
      },
    );

    assert.deepEqual(request, { path: "/api/mcp/list_my_projects", body: {} });
    const parsed = JSON.parse(result) as { next_step: string; projects: unknown[] };
    assert.equal(parsed.projects.length, 2);
    assert.match(parsed.next_step, /\/testchimp connect-project \(the project name is optional/);
    assert.match(parsed.next_step, /chat-only context/);
    assert.match(parsed.next_step, /Do not write \.testchimp\/project\.json/);
    assert.match(parsed.next_step, /only for repository workflows/);
    assert.match(getToolDefinition("list-projects")?.description ?? "", /in chat-only \(no repository\)/);
    assert.doesNotMatch(parsed.next_step, /prod\.testchimp\.io/);
  });
});

describe("release branch tools", () => {
  const capture = async (kebab: string, args: Record<string, unknown>) => {
    const calls: Array<[string, unknown]> = [];
    await runTool(kebab, args, {
      postMcp: async (path: string, body: unknown) => {
        calls.push([path, body]);
        return "{}";
      },
    });
    return calls;
  };

  it("get-release-branch posts to its endpoint", async () => {
    assert.deepEqual(await capture("get-release-branch", {}), [["/api/mcp/get_release_branch", {}]]);
  });

  it("update-release-branch sends the branch under release_branch_name", async () => {
    const expected = [["/api/mcp/update_release_branch", { release_branch_name: "develop" }]];
    assert.deepEqual(await capture("update-release-branch", { releaseBranchName: "develop" }), expected);
    assert.deepEqual(await capture("update-release-branch", { release_branch_name: "develop" }), expected);
  });

  it("update-release-branch sends an empty string, which means the repository default", async () => {
    assert.deepEqual(await capture("update-release-branch", { releaseBranchName: "" }), [
      ["/api/mcp/update_release_branch", { release_branch_name: "" }],
    ]);
  });

  it("update-release-branch refuses a call with no branch at all", async () => {
    await assert.rejects(capture("update-release-branch", {}));
  });
});
