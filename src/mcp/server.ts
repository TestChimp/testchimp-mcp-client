import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z, type ZodTypeAny } from "zod";
import { currentRequestAuth, isValidProjectId, postIngress, postMcp, runWithRequestAuth } from "../core/client.js";
import { annotationsForTool } from "../core/toolAnnotations.js";
import { TOOL_DEFINITIONS, UNLISTED_TOOL_NAMES, runTool } from "../core/tools.js";
import { PACKAGE_VERSION } from "../core/version.js";

function textResult(json: string) {
  return {
    content: [{ type: "text" as const, text: json }],
  };
}

export interface CreateMcpServerOptions {
  /**
   * Remote MCP: every tool also takes `projectId`, `projectApiKey` and `botId`. Hosts share one connector
   * (one OAuth token, the user's) across all of a user's repos and QA bots, so a repo names its project with
   * `projectId` (from its .testchimp/project.json) and each bot with its own key.
   */
  bindingArgs?: boolean;
}

/**
 * Tools that write the caller's laptop. Hosted mcp.testchimp.io cannot do that, so they are omitted
 * from HTTP registration entirely (not merely unlisted). Annotation tests still require a TOOL_DEFINITIONS
 * entry. Hosted / plugin agents should write `.testchimp/project.json` with a file-write tool.
 */
export const HOSTED_OMITTED_TOOLS: ReadonlySet<string> = new Set(["save-workspace-creds"]);

/**
 * Tools registered and callable via tools/call and the CLI, but omitted from tools/list
 * (stdio and hosted). Prefer the consolidated replacements in MIGRATION.md.
 */
export { UNLISTED_TOOL_NAMES };

export const BINDING_ARGS = {
  projectId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("Prefer projectId from .testchimp/project.json (not a secret). See server instructions."),
  projectApiKey: z
    .string()
    .trim()
    .min(8)
    .max(256)
    .optional()
    .describe("Prefer projectId. Never print the key. See server instructions."),
  botId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe("QA bots: botId from your TestChimp binding. See server instructions."),
};

/** The tool's schema plus the binding arguments, when it is an object schema. */
function withBindingArgs(schema: ZodTypeAny): ZodTypeAny {
  if (!(schema instanceof z.ZodObject)) return schema;
  return schema.safeExtend(BINDING_ARGS);
}

/** Splits the binding arguments off a tool call's arguments. */
export function splitBindingArgs(args: Record<string, unknown>): {
  toolArgs: Record<string, unknown>;
  projectApiKey?: string;
  projectId?: string;
  botId?: string;
} {
  const { projectApiKey, projectId, botId, ...toolArgs } = args;
  const key = typeof projectApiKey === "string" && projectApiKey.trim() ? projectApiKey.trim() : undefined;
  const project = typeof projectId === "string" && projectId.trim() ? projectId.trim() : undefined;
  const bot = typeof botId === "string" && botId.trim() ? botId.trim() : undefined;
  return { toolArgs, projectApiKey: key, projectId: project, botId: bot };
}

/** Sent to hosted clients (chat apps and coding agents) on initialize. */
export const HOSTED_SERVER_INSTRUCTIONS =
  "When starting work with TestChimp, call list-projects and follow its next_step if it has one. An account " +
  "with no project of its own (none, or only the sample project: isDemo, named .DemoProject) should preferably " +
  "finish setup in the TestChimp web app, using the link in next_step. If the user would rather do it here, " +
  "confirm a project name with them and use create-project; never create a project they did not ask for. " +
  "If the testchimp skill is not among your available skills, tell the user TestChimp needs it: in a coding " +
  "agent, offer to run `npx skills add testchimphq/testchimp-skills -g -y` and run it once they agree; in a " +
  "chat app, ask them to run it for their coding agent. In a repo with neither " +
  ".testchimp/project.json nor the older .testchimp/creds.json, then run /testchimp connect-project. " +
  "Project binding on every tool: prefer projectId from the repo's .testchimp/project.json (older repos: " +
  "creds.json); it is not a secret. Pass projectId on every call when working in a repo. Use projectApiKey " +
  "only when you must look up a repo's projectId via get-project-credentials (key present, no projectId), or " +
  "when a QA bot requires the key on every call except get-bot-credentials, get-project-credentials and " +
  "get-bot-compat. Prefer projectId over projectApiKey. Never print the key. QA bots also pass botId from " +
  "their stored TestChimp binding.";

type ListToolsHandler = (
  request: unknown,
  extra: unknown,
) => { tools: Array<{ name: string }> } | Promise<{ tools: Array<{ name: string }> }>;

/**
 * Keep unlisted tools registered (so tools/call and the CLI still work) but drop them from tools/list.
 * The TypeScript MCP SDK's disable() both hides and blocks calls, so we wrap the list handler instead.
 */
function installUnlistedToolsListFilter(server: McpServer, unlisted: ReadonlySet<string>): void {
  const protocol = server.server as unknown as {
    _requestHandlers: Map<string, ListToolsHandler>;
  };
  const original = protocol._requestHandlers.get("tools/list");
  if (!original) {
    throw new Error("tools/list handler missing after tool registration");
  }
  server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    const result = await original(request, extra);
    return {
      ...result,
      tools: result.tools.filter((tool) => !unlisted.has(tool.name)),
    };
  });
}

/** McpServer with every TestChimp tool registered (shared by stdio and HTTP transports). */
export function createMcpServer(options: CreateMcpServerOptions = {}): McpServer {
  const server = new McpServer(
    { name: "testchimp", version: PACKAGE_VERSION },
    {
      capabilities: { tools: {}, logging: {} },
      ...(options.bindingArgs ? { instructions: HOSTED_SERVER_INSTRUCTIONS } : {}),
    }
  );

  for (const def of TOOL_DEFINITIONS) {
    if (options.bindingArgs && HOSTED_OMITTED_TOOLS.has(def.kebab)) continue;
    const annotations = annotationsForTool(def.kebab);
    server.registerTool(
      def.kebab,
      {
        title: annotations.title,
        description: def.description,
        inputSchema: options.bindingArgs ? withBindingArgs(def.inputSchema) : def.inputSchema,
        annotations,
      },
      async (args) => {
        const onProgress =
          def.kebab === "ephemeral-environment"
            ? async (message: string) => {
                try {
                  await server.sendLoggingMessage({ level: "info", data: message });
                } catch {
                  /* ignore */
                }
              }
            : undefined;
        const raw = (args ?? {}) as Record<string, unknown>;
        const auth = currentRequestAuth();
        if (!options.bindingArgs || !auth) {
          return textResult(await runTool(def.kebab, raw, { postMcp, postIngress, onProgress }));
        }
        const { toolArgs, projectApiKey, projectId, botId } = splitBindingArgs(raw);
        if (projectId !== undefined && !isValidProjectId(projectId)) {
          throw new Error("Invalid projectId argument: use the projectId from the repo's .testchimp/project.json");
        }
        const json = await runWithRequestAuth(
          { ...auth, projectApiKey, projectId: projectId ?? auth.projectId, botId: botId ?? auth.botId },
          () => runTool(def.kebab, toolArgs, { postMcp, postIngress, onProgress })
        );
        return textResult(json);
      }
    );
  }
  installUnlistedToolsListFilter(server, UNLISTED_TOOL_NAMES);
  return server;
}

export async function runMcpServer(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
