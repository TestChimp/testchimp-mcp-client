/**
 * `testchimp allow-required-tools`: pre-approve, in the user's coding agent, only the TestChimp tools the
 * onboarding and QA workflows need. No wildcards, shell commands or file edits are ever allowed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Tools that invite people, create projects or environments, fetch keys or send messages stay out on purpose. */
export const REQUIRED_TOOLS: readonly string[] = [
  "list-projects", "get-eaas-config", "report-agent-action", "get-onboarding-status",
  "get-project-init-status", "update-project-init-status", "get-git-folder-mapping", "update-git-folder-mapping",
  "get-user-stories", "get-test-scenarios", "list-test-scenarios-for-scope", "create-user-story",
  "create-test-scenario", "update-user-story", "update-test-scenario", "get-requirement-coverage",
  "get-plans-support-file", "upsert-plans-support-file", "get-policies", "upsert-policy",
  "get-workflow-executions", "list-workflow-catalog", "get-api-operations", "get-execution-history",
  "get-manual-session-details", "get-org-capabilities", "list-screen-states", "upsert-screen-states",
  "get-release", "upsert-release", "upsert-release-note", "manage-test-run", "get-qa-posture",
  "get-code-coverage", "get-code-coverage-tree", "get-feature-flag-coverage", "get-feature-flag-setup-status",
  "list-related-perf-tests", "mark-plan-items-implementation-done", "update-plan-items-lifecycle-status",
  "mark-tests-for-review", "upsert-issue",
];

export interface AllowOptions {
  host: string;
  serverName: string;
  yes?: boolean;
}

export interface AllowIo {
  cwd: string;
  home: string;
  env: Record<string, string | undefined>;
  print: (line: string) => void;
  /** Asks the person; absent when there is no terminal to ask on. */
  confirm?: () => Promise<boolean>;
}

export type AllowResult = "written" | "unchanged" | "printed" | "manual";

interface Plan {
  file: string;
  entries: string[];
  content: string;
}

interface Manual {
  manual: string[];
}

function readText(file: string): string | null {
  return existsSync(file) ? readFileSync(file, "utf8") : null;
}

function parseJsonObject(file: string, text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON, so it was left unchanged.`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${file} is not a JSON object, so it was left unchanged.`);
  }
  return value as Record<string, unknown>;
}

function repoRoot(cwd: string): string {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return resolve(cwd);
  }
}

function toJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function planClaudeCode(server: string, io: AllowIo): Plan {
  const file = join(repoRoot(io.cwd), ".claude", "settings.local.json");
  const text = readText(file);
  const settings = text?.trim() ? parseJsonObject(file, text) : {};
  const permissions = (settings.permissions ?? {}) as { allow?: unknown };
  const allow = permissions.allow ?? [];
  if (typeof permissions !== "object" || Array.isArray(permissions) || !Array.isArray(allow)) {
    throw new Error(`${file} has an unexpected "permissions" shape, so it was left unchanged.`);
  }
  const entries = REQUIRED_TOOLS.map((t) => `mcp__${server}__${t}`).filter((rule) => !allow.includes(rule));
  return { file, entries, content: toJson({ ...settings, permissions: { ...permissions, allow: [...allow, ...entries] } }) };
}

function planCursor(server: string, io: AllowIo): Plan | Manual {
  const file = join(io.home, ".cursor", "permissions.json");
  const all = REQUIRED_TOOLS.map((t) => `${server}:${t}`);
  const text = readText(file);
  const config = text?.trim() ? parseJsonObject(file, text) : {};
  const allow = config.mcpAllowlist;
  // Creating the list would replace the allowlist kept in Cursor's own settings.
  if (!Array.isArray(allow)) {
    return {
      manual: [
        `${file} has no mcpAllowlist, and creating one would replace the list in Cursor Settings.`,
        "Add these to the MCP allowlist in Cursor Settings instead:",
        ...all,
      ],
    };
  }
  const entries = all.filter((e) => !allow.includes(e));
  return { file, entries, content: toJson({ ...config, mcpAllowlist: [...allow, ...entries] }) };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function planCodex(server: string, io: AllowIo): Plan | Manual {
  const file = join(io.env.CODEX_HOME?.trim() || join(io.home, ".codex"), "config.toml");
  const text = readText(file) ?? "";
  const key = `(?:${escapeRegExp(server)}|"${escapeRegExp(server)}")`;
  const table = (tool: string) => `[mcp_servers.${server}.tools.${tool}]\napproval_mode = "approve"\n`;
  const lines = text.split(/\r?\n/);
  const header = lines.findIndex((l) => new RegExp(`^\\s*\\[\\s*mcp_servers\\.${key}\\s*\\]\\s*(#.*)?$`).test(l));
  let inline = false;
  for (let i = header + 1; header >= 0 && i < lines.length && !/^\s*\[/.test(lines[i]); i++) {
    if (/^\s*tools\s*[.=]/.test(lines[i])) inline = true;
  }
  // A table for an undeclared server, or beside an inline `tools` value, would stop Codex loading the file.
  if (header < 0 || inline) {
    return {
      manual: [
        header < 0
          ? `${file} does not declare [mcp_servers.${server}], so nothing was written.`
          : `${file} defines tools for ${server} inline, so nothing was written.`,
        "Add the approvals where that server is configured:",
        ...REQUIRED_TOOLS.map(table),
      ],
    };
  }
  const missing = REQUIRED_TOOLS.filter(
    (t) => !new RegExp(`^\\s*\\[\\s*mcp_servers\\.${key}\\.tools\\.(?:${t}|"${t}")\\s*\\]`, "m").test(text),
  );
  const separator = text.endsWith("\n") ? "\n" : "\n\n";
  return {
    file,
    entries: missing.map((t) => `${server}.${t}`),
    content: `${text}${separator}${missing.map(table).join("\n")}`,
  };
}

const HOSTS: Record<string, (server: string, io: AllowIo) => Plan | Manual> = {
  "claude-code": planClaudeCode,
  codex: planCodex,
  cursor: planCursor,
};

export async function allowRequiredTools(options: AllowOptions, io: AllowIo): Promise<AllowResult> {
  const server = options.serverName;
  if (!/^[A-Za-z0-9_-]+$/.test(server)) {
    throw new Error(`Invalid server name "${server}": use only letters, digits, "-" and "_".`);
  }
  if (!server.toLowerCase().includes("testchimp")) {
    throw new Error(`"${server}" is not a testchimp server. This command only allows TestChimp tools.`);
  }
  if (!Object.hasOwn(HOSTS, options.host)) {
    throw new Error(`Unknown host "${options.host}". Use one of: ${Object.keys(HOSTS).join(", ")}.`);
  }
  const plan = HOSTS[options.host](server, io);
  if ("manual" in plan) {
    plan.manual.forEach(io.print);
    return "manual";
  }
  if (plan.entries.length === 0) {
    io.print(`Nothing to add: ${plan.file} already allows the required TestChimp tools.`);
    return "unchanged";
  }
  io.print(`Will allow ${plan.entries.length} TestChimp tools in ${plan.file}:`);
  plan.entries.forEach((e) => io.print(`  ${e}`));
  io.print("Inviting teammates, creating projects or environments and fetching keys will still ask.");
  if (!options.yes && !(await io.confirm?.())) {
    io.print("Nothing was changed. Run again with --yes to apply.");
    return "printed";
  }
  mkdirSync(dirname(plan.file), { recursive: true });
  writeFileSync(plan.file, plan.content);
  io.print(`Updated ${plan.file}. Start a new session if you are still asked to approve these tools.`);
  return "written";
}
