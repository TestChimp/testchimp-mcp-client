/**
 * Listed-tool budget for coding agents. Ceilings are the post-consolidation values from
 * the 2.11.0 tool-surface reduction. Bump them only with an explicit reason in the PR
 * (see AGENTS.md): name the existing tool that could not absorb the new work.
 */
import { HOSTED_OMITTED_TOOLS } from "./server.js";
import { TOOL_DEFINITIONS, listedToolDefinitions } from "../core/tools.js";

/** Max tools returned by stdio tools/list (registered minus unlisted). */
export const MAX_LISTED_TOOLS_STDIO = 107;

/** Max tools returned by hosted tools/list (stdio listed minus HOSTED_OMITTED_TOOLS). */
export const MAX_LISTED_TOOLS_HOSTED = 106;

/**
 * Max JSON character length of the hosted tools/list payload (array of tool descriptors).
 * Recorded at 2.11.0 with TrueCoverage old names still listed (197575). Raised for companion
 * description/schema updates to get-execution-history, get-requirement-coverage, and chat-only
 * projectId hints (measured 199752).
 */
export const MAX_HOSTED_TOOL_LIST_CHARS = 201000;

/** Max JSON character length of the stdio tools/list payload (measured 153077 after read-tool description updates). */
export const MAX_STDIO_TOOL_LIST_CHARS = 154000;

export interface ToolBudgetSnapshot {
  registered: number;
  listedStdio: number;
  listedHosted: number;
  unlisted: number;
  hostedOmitted: number;
}

export function toolBudgetSnapshot(): ToolBudgetSnapshot {
  const listed = listedToolDefinitions();
  const hostedOmitted = [...HOSTED_OMITTED_TOOLS].filter((name) =>
    TOOL_DEFINITIONS.some((t) => t.kebab === name),
  ).length;
  return {
    registered: TOOL_DEFINITIONS.length,
    listedStdio: listed.length,
    listedHosted: listed.filter((t) => !HOSTED_OMITTED_TOOLS.has(t.kebab)).length,
    unlisted: TOOL_DEFINITIONS.filter((t) => t.unlisted).length,
    hostedOmitted,
  };
}

export interface ToolBudgetViolation {
  code: string;
  message: string;
}

/** Returns violations when listed counts exceed the recorded ceilings. */
export function checkToolBudgetCounts(snapshot: ToolBudgetSnapshot = toolBudgetSnapshot()): ToolBudgetViolation[] {
  const violations: ToolBudgetViolation[] = [];
  if (snapshot.listedStdio > MAX_LISTED_TOOLS_STDIO) {
    violations.push({
      code: "listed-stdio",
      message:
        `Listed stdio tools ${snapshot.listedStdio} exceed ceiling ${MAX_LISTED_TOOLS_STDIO}. ` +
        "Fold into an existing tool or raise the ceiling with a written reason.",
    });
  }
  if (snapshot.listedHosted > MAX_LISTED_TOOLS_HOSTED) {
    violations.push({
      code: "listed-hosted",
      message:
        `Listed hosted tools ${snapshot.listedHosted} exceed ceiling ${MAX_LISTED_TOOLS_HOSTED}. ` +
        "Fold into an existing tool or raise the ceiling with a written reason.",
    });
  }
  return violations;
}

export function checkToolListSize(
  mode: "stdio" | "hosted",
  jsonChars: number,
): ToolBudgetViolation | undefined {
  const ceiling = mode === "hosted" ? MAX_HOSTED_TOOL_LIST_CHARS : MAX_STDIO_TOOL_LIST_CHARS;
  if (jsonChars <= ceiling) return undefined;
  return {
    code: `${mode}-list-chars`,
    message:
      `${mode} tools/list is ${jsonChars} characters (ceiling ${ceiling}). ` +
      "Shorten descriptions or consolidate tools before raising the ceiling.",
  };
}
