/**
 * `testchimp allow-required-tools`: pre-approve, in the user's coding agent, only the TestChimp tools the
 * onboarding and QA workflows need. No wildcards, shell commands or file edits are ever allowed.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";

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
  /** Files whose existing rules already approve every tool of this server, including the sensitive ones. */
  blanket: string[];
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

function claudeBlanket(server: string, io: AllowIo): string[] {
  const root = repoRoot(io.cwd);
  const wide = [`mcp__${server}`, `mcp__${server}__*`, "mcp__*"];
  return [
    join(io.home, ".claude", "settings.json"),
    join(root, ".claude", "settings.json"),
    join(root, ".claude", "settings.local.json"),
  ].filter((file) => {
    try {
      const allow = (JSON.parse(readFileSync(file, "utf8")) as { permissions?: { allow?: unknown } }).permissions?.allow;
      return Array.isArray(allow) && allow.some((rule) => wide.includes(rule));
    } catch {
      return false;
    }
  });
}

/** Claude Code only git-ignores this file when it creates it itself. */
function keepOutOfGit(file: string, print: (line: string) => void): void {
  const cwd = dirname(dirname(file));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  try {
    git("check-ignore", "-q", file);
    return;
  } catch {
    /* not ignored, or not a git repository */
  }
  try {
    const exclude = resolve(cwd, git("rev-parse", "--git-path", "info/exclude"));
    mkdirSync(dirname(exclude), { recursive: true });
    appendFileSync(exclude, "\n.claude/settings.local.json\n");
    print(`Added .claude/settings.local.json to ${exclude} so your approvals are not committed.`);
  } catch {
    print("Do not commit .claude/settings.local.json: these approvals are personal.");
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
  return {
    file,
    entries,
    content: toJson({ ...settings, permissions: { ...permissions, allow: [...allow, ...entries] } }),
    blanket: claudeBlanket(server, io),
  };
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
  const blanket = allow.some((e) => e === `${server}:*` || e === "*:*") ? [file] : [];
  return { file, entries, content: toJson({ ...config, mcpAllowlist: [...allow, ...entries] }), blanket };
}

type TomlTable = Record<string, unknown>;

function asTable(value: unknown): TomlTable | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as TomlTable) : undefined;
}

function planCodex(server: string, io: AllowIo): Plan | Manual {
  const file = join(io.env.CODEX_HOME?.trim() || join(io.home, ".codex"), "config.toml");
  const text = readText(file) ?? "";
  const table = (tool: string) => `[mcp_servers.${server}.tools.${tool}]\napproval_mode = "approve"\n`;
  const manual = (why: string): Manual => ({
    manual: [why, "Add the approvals where that server is configured:", ...REQUIRED_TOOLS.map(table)],
  });
  let config: TomlTable;
  try {
    config = parseToml(text) as TomlTable;
  } catch {
    throw new Error(`${file} is not valid TOML, so it was left unchanged.`);
  }
  const declared = asTable(asTable(config.mcp_servers)?.[server]);
  // A tools table for an undeclared server would stop Codex loading the file.
  if (!declared) return manual(`${file} does not declare [mcp_servers.${server}], so nothing was written.`);
  const tools = asTable(declared.tools) ?? {};
  const missing = REQUIRED_TOOLS.filter((t) => !Object.hasOwn(tools, t));
  const separator = text.endsWith("\n") ? "\n" : "\n\n";
  const content = `${text}${separator}${missing.map(table).join("\n")}`;
  try {
    parseToml(content);
  } catch {
    return manual(`${file} defines tools for ${server} in a form that cannot be extended, so nothing was written.`);
  }
  return {
    file,
    entries: missing.map((t) => `${server}.${t}`),
    content,
    blanket: declared.default_tools_approval_mode === "approve" ? [file] : [],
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
  plan.blanket.forEach((file) =>
    io.print(`Warning: ${file} already approves every ${server} tool, including invites and keys. Remove that rule to be asked.`),
  );
  if (plan.entries.length === 0) {
    io.print(`Nothing to add: ${plan.file} already allows the required TestChimp tools.`);
    return "unchanged";
  }
  io.print(`Will allow ${plan.entries.length} TestChimp tools in ${plan.file}:`);
  plan.entries.forEach((e) => io.print(`  ${e}`));
  if (plan.blanket.length === 0) {
    io.print("Inviting teammates, creating projects or environments and fetching keys will still ask.");
  }
  if (!options.yes && !(await io.confirm?.())) {
    io.print("Nothing was changed. Run again with --yes to apply.");
    return "printed";
  }
  mkdirSync(dirname(plan.file), { recursive: true });
  writeFileSync(plan.file, plan.content);
  if (options.host === "claude-code") keepOutOfGit(plan.file, io.print);
  io.print(`Updated ${plan.file}. Start a new session if you are still asked to approve these tools.`);
  return "written";
}
