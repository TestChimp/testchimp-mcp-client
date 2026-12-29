#!/usr/bin/env node
/**
 * Local budget check for the MCP tool surface.
 * Run after `npm run build`: `node scripts/check-tool-budget.mjs`
 *
 * Ceilings live in dist/mcp/toolBudget.js (source: src/mcp/toolBudget.ts).
 * A new listed tool must say in the PR why an existing tool could not absorb it,
 * and must bump the ceilings in the same change.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../dist/mcp/server.js";
import {
  MAX_HOSTED_TOOL_LIST_CHARS,
  MAX_LISTED_TOOLS_HOSTED,
  MAX_LISTED_TOOLS_STDIO,
  MAX_STDIO_TOOL_LIST_CHARS,
  checkToolBudgetCounts,
  checkToolListSize,
  toolBudgetSnapshot,
} from "../dist/mcp/toolBudget.js";
import { UNLISTED_TOOL_NAMES } from "../dist/core/tools.js";

async function listToolsJson(bindingArgs) {
  const server = createMcpServer({ bindingArgs });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "tool-budget", version: "0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const listed = await client.listTools();
  const names = listed.tools.map((t) => t.name);
  for (const name of UNLISTED_TOOL_NAMES) {
    if (names.includes(name)) {
      throw new Error(`unlisted tool ${name} appeared in tools/list (bindingArgs=${bindingArgs})`);
    }
  }
  // Confirm an unlisted tool is still callable by name.
  const probe = [...UNLISTED_TOOL_NAMES][0];
  if (probe) {
    const call = await client.callTool({ name: probe, arguments: {} });
    if (call.isError && String(call.content?.[0]?.text ?? "").includes("not found")) {
      throw new Error(`unlisted tool ${probe} is not callable via tools/call`);
    }
  }
  await client.close();
  return { count: listed.tools.length, chars: JSON.stringify(listed.tools).length, names };
}

const snapshot = toolBudgetSnapshot();
const countViolations = checkToolBudgetCounts(snapshot);
const stdio = await listToolsJson(false);
const hosted = await listToolsJson(true);
const sizeViolations = [
  checkToolListSize("stdio", stdio.chars),
  checkToolListSize("hosted", hosted.chars),
].filter(Boolean);

const report = {
  snapshot,
  ceilings: {
    listedStdio: MAX_LISTED_TOOLS_STDIO,
    listedHosted: MAX_LISTED_TOOLS_HOSTED,
    stdioListChars: MAX_STDIO_TOOL_LIST_CHARS,
    hostedListChars: MAX_HOSTED_TOOL_LIST_CHARS,
  },
  measured: {
    stdio: { count: stdio.count, chars: stdio.chars },
    hosted: { count: hosted.count, chars: hosted.chars },
  },
  unlisted: [...UNLISTED_TOOL_NAMES].sort(),
};

console.log(JSON.stringify(report, null, 2));

const violations = [...countViolations, ...sizeViolations];
if (stdio.count !== snapshot.listedStdio) {
  violations.push({
    code: "stdio-count-mismatch",
    message: `tools/list stdio count ${stdio.count} != snapshot.listedStdio ${snapshot.listedStdio}`,
  });
}
if (hosted.count !== snapshot.listedHosted) {
  violations.push({
    code: "hosted-count-mismatch",
    message: `tools/list hosted count ${hosted.count} != snapshot.listedHosted ${snapshot.listedHosted}`,
  });
}

if (violations.length) {
  console.error("Tool budget check failed:");
  for (const v of violations) console.error(`- [${v.code}] ${v.message}`);
  process.exit(1);
}

console.error("Tool budget check passed.");
