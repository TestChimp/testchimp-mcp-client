import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { UNLISTED_TOOL_NAMES } from "../core/tools.js";
import { createMcpServer, HOSTED_OMITTED_TOOLS, BINDING_ARGS } from "./server.js";
import {
  MAX_LISTED_TOOLS_HOSTED,
  MAX_LISTED_TOOLS_STDIO,
  checkToolBudgetCounts,
  toolBudgetSnapshot,
} from "./toolBudget.js";

describe("tool budget and unlisted tools", () => {
  it("keeps listed counts at or under the recorded ceilings", () => {
    const snapshot = toolBudgetSnapshot();
    assert.equal(snapshot.listedStdio, MAX_LISTED_TOOLS_STDIO);
    assert.equal(snapshot.listedHosted, MAX_LISTED_TOOLS_HOSTED);
    assert.deepEqual(checkToolBudgetCounts(snapshot), []);
    assert.equal(snapshot.unlisted, UNLISTED_TOOL_NAMES.size);
  });

  it("omits unlisted tools from tools/list but keeps them callable", async () => {
    const server = createMcpServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "budget-test", version: "0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    const listed = await client.listTools();
    assert.equal(listed.tools.length, MAX_LISTED_TOOLS_STDIO);
    for (const name of UNLISTED_TOOL_NAMES) {
      assert.ok(!listed.tools.some((t) => t.name === name), `${name} should be unlisted`);
    }
    assert.ok(listed.tools.some((t) => t.name === "query-truecoverage"));
    assert.ok(listed.tools.some((t) => t.name === "list-truecoverage-dimensions"));
    assert.ok(listed.tools.some((t) => t.name === "get-eaas-config"));
    assert.ok(listed.tools.some((t) => t.name === "list-rum-environments"), "TrueCoverage old names stay listed");
    assert.ok(listed.tools.some((t) => t.name === "get-truecoverage-events"));
    assert.ok(!listed.tools.some((t) => t.name === "get-release-code-coverage"));

    const call = await client.callTool({
      name: "get-release-code-coverage",
      arguments: { release: "1.0" },
    });
    // No backend in unit tests: call is dispatched (not "not found"). Error text may be HTTP-related.
    const text = Array.isArray(call.content)
      ? call.content.map((c) => ("text" in c ? String(c.text) : "")).join("")
      : "";
    assert.ok(!/Tool get-release-code-coverage not found/i.test(text), text);
    assert.ok(!/Unknown tool/i.test(text), text);

    await client.close();
  });

  it("shortens hosted binding descriptions and keeps prefer-projectId / never-print-key", () => {
    assert.match(BINDING_ARGS.projectId.description ?? "", /Prefer projectId/);
    assert.match(BINDING_ARGS.projectId.description ?? "", /list-projects in chat-only/);
    assert.match(BINDING_ARGS.projectApiKey.description ?? "", /Prefer projectId/);
    assert.match(BINDING_ARGS.projectApiKey.description ?? "", /Never print/);
    assert.ok((BINDING_ARGS.projectId.description ?? "").length < 120);
    assert.ok((BINDING_ARGS.projectApiKey.description ?? "").length < 120);
    assert.ok((BINDING_ARGS.botId.description ?? "").length < 120);
  });

  it("omits laptop-write tools from hosted registration and unlisted from hosted list", async () => {
    const server = createMcpServer({ bindingArgs: true });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "hosted-budget-test", version: "0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const listed = await client.listTools();
    assert.equal(listed.tools.length, MAX_LISTED_TOOLS_HOSTED);
    for (const name of HOSTED_OMITTED_TOOLS) {
      assert.ok(!listed.tools.some((t) => t.name === name));
    }
    for (const name of UNLISTED_TOOL_NAMES) {
      assert.ok(!listed.tools.some((t) => t.name === name));
    }
    await client.close();
  });
});
