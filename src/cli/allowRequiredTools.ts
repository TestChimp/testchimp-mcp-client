/**
 * `testchimp allow-required-tools`: pre-approve, in the user's coding agent, only the TestChimp tools the
 * onboarding and QA workflows need. No wildcards, shell commands or file edits are ever allowed.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";

/** Tools that invite people, create projects or environments, fetch keys or send messages stay out on purpose. */
export const REQUIRED_TOOLS: readonly string[] = [
  "list-projects", "get-eaas-config", "report-agent-action", "get-onboarding-status",
  "get-project-init-status", "update-project-init-status", "get-git-folder-mapping", "update-git-folder-mapping",
  "get-release-branch", "update-release-branch",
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
  /** Defaults to this process's platform. */
  platform?: NodeJS.Platform;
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

/** Windows editors may save a byte order mark, which the JSON and TOML parsers reject. */
function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, "");
}

function eolOf(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function parseJsonObject(file: string, text: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(stripBom(text));
  } catch {
    throw new Error(`${file} is not valid JSON, so it was left unchanged.`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${file} is not a JSON object, so it was left unchanged.`);
  }
  return value as Record<string, unknown>;
}

function findUp(from: string, found: (dir: string) => boolean): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    if (found(dir)) return dir;
    if (dirname(dir) === dir) return undefined;
  }
}

/** The root of the main checkout for a linked worktree, else of this checkout. */
function mainCheckoutRoot(top: string): string {
  try {
    const commonDir = resolve(top, execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: top,
      stdio: ["ignore", "pipe", "ignore"],
    }).toString().trim());
    // Submodules and bare repositories keep their git data elsewhere, so their own checkout is the root.
    return basename(commonDir) === ".git" ? dirname(commonDir) : top;
  } catch {
    return top;
  }
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function ownedByUser(dir: string): boolean {
  const uid = process.getuid?.();
  if (uid === undefined) return true;
  return [dir, join(dir, ".git"), join(dir, ".claude")].every((path) => !existsSync(path) || statSync(path).uid === uid);
}

/**
 * The folder whose .claude/settings.local.json Claude Code reads for a session started here
 * (https://code.claude.com/docs/en/settings). Normally the repository root, and the main checkout's for a
 * worktree. On Windows, outside git, or when the root is the home folder or someone else's, it is the
 * folder the session was started in.
 */
function claudeSettingsDir(io: AllowIo): string {
  const cwd = real(io.cwd);
  const home = real(io.home);
  const windows = (io.platform ?? process.platform) === "win32";
  const top = findUp(cwd, (dir) => existsSync(join(dir, ".git")));
  if (top && !windows) {
    const root = mainCheckoutRoot(top);
    if (real(root) !== home && ownedByUser(root)) return root;
  }
  const started = io.env.CLAUDE_PROJECT_DIR?.trim();
  if (started && existsSync(started)) return real(started);
  // The start folder is not visible from here: prefer the nearest one already set up for Claude Code.
  const configured = findUp(cwd, (dir) => dir !== home && existsSync(join(dir, ".claude")));
  return configured ?? (top && top !== home ? top : cwd);
}

function claudeBlanket(server: string, dir: string, io: AllowIo): string[] {
  const userDir = io.env.CLAUDE_CONFIG_DIR?.trim() || join(io.home, ".claude");
  const wide = [`mcp__${server}`, `mcp__${server}__*`, "mcp__*"];
  const files = [
    join(userDir, "settings.json"),
    ...[dir, real(io.cwd)].flatMap((d) => [join(d, ".claude", "settings.json"), join(d, ".claude", "settings.local.json")]),
  ];
  return [...new Set(files)].filter((file) => {
    try {
      const settings = JSON.parse(stripBom(readFileSync(file, "utf8"))) as { permissions?: { allow?: unknown } };
      const allow = settings.permissions?.allow;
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
    appendFileSync(exclude, "\n**/.claude/settings.local.json\n");
    print(`Added .claude/settings.local.json to ${exclude} so your approvals are not committed.`);
  } catch {
    print("Do not commit .claude/settings.local.json: these approvals are personal.");
  }
}

/** Keeps the line endings of the file being replaced. */
function toJson(value: unknown, previous: string | null): string {
  return `${JSON.stringify(value, null, 2)}\n`.replaceAll("\n", eolOf(previous ?? ""));
}

function planClaudeCode(server: string, io: AllowIo): Plan {
  const dir = claudeSettingsDir(io);
  const file = join(dir, ".claude", "settings.local.json");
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
    content: toJson({ ...settings, permissions: { ...permissions, allow: [...allow, ...entries] } }, text),
    blanket: claudeBlanket(server, dir, io),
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
  return { file, entries, content: toJson({ ...config, mcpAllowlist: [...allow, ...entries] }, text), blanket };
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
    config = parseToml(stripBom(text)) as TomlTable;
  } catch {
    throw new Error(`${file} is not valid TOML, so it was left unchanged.`);
  }
  const declared = asTable(asTable(config.mcp_servers)?.[server]);
  // A tools table for an undeclared server would stop Codex loading the file.
  if (!declared) return manual(`${file} does not declare [mcp_servers.${server}], so nothing was written.`);
  const tools = asTable(declared.tools) ?? {};
  const missing = REQUIRED_TOOLS.filter((t) => !Object.hasOwn(tools, t));
  const eol = eolOf(text);
  const separator = text.endsWith("\n") ? eol : eol + eol;
  const content = `${text}${separator}${missing.map(table).join("\n").replaceAll("\n", eol)}`;
  try {
    parseToml(stripBom(content));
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
  if (options.host === "claude-code" && (io.platform ?? process.platform) === "win32") {
    io.print("On Windows, Claude Code reads this from the folder it was started in. If that is another folder, run this there.");
  }
  mkdirSync(dirname(plan.file), { recursive: true });
  writeFileSync(plan.file, plan.content);
  if (options.host === "claude-code") keepOutOfGit(plan.file, io.print);
  io.print(`Updated ${plan.file}. Start a new session if you are still asked to approve these tools.`);
  return "written";
}
