import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseToml } from "smol-toml";
import { TOOL_DEFINITIONS } from "../core/tools.js";
import { REQUIRED_TOOLS, allowRequiredTools } from "./allowRequiredTools.js";
import { buildCliProgram } from "./program.js";

const SENSITIVE = [
  "invite-team-members", "ephemeral-environment", "destroy-ephemeral-environment", "get-project-credentials",
  "create-project", "create-security-scan", "send-feedback", "ask-user-question-async",
];

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tc-allow-")));
  const repo = join(root, "repo");
  const home = join(root, "home");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(home, { recursive: true });
  return { repo, home };
}

function put(path: string, content: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

function run(host: string, serverName: string, dirs: { repo: string; home: string }, extra: { yes?: boolean; confirm?: () => Promise<boolean> } = { yes: true }) {
  const out: string[] = [];
  return allowRequiredTools(
    { host, serverName, yes: extra.yes },
    { cwd: dirs.repo, home: dirs.home, env: {}, print: (l) => out.push(l), confirm: extra.confirm },
  ).then((result) => ({ result, text: out.join("\n") }));
}

test("every required tool exists in the tool catalog and none is sensitive", () => {
  const known = new Set(TOOL_DEFINITIONS.map((t) => t.kebab));
  assert.deepEqual(REQUIRED_TOOLS.filter((t) => !known.has(t)), []);
  assert.deepEqual(REQUIRED_TOOLS.filter((t) => SENSITIVE.includes(t) || t.includes("*")), []);
  assert.equal(new Set(REQUIRED_TOOLS).size, REQUIRED_TOOLS.length);
});

test("claude-code merges exact tool rules at the repo root and keeps other keys", async () => {
  const d = sandbox();
  const file = join(d.repo, ".claude", "settings.local.json");
  put(file, JSON.stringify({ model: "x", permissions: { allow: ["Bash(ls)", "mcp__plugin_testchimp_testchimp__list-projects"], deny: ["Read(.env)"] } }));
  mkdirSync(join(d.repo, "src"));
  await run("claude-code", "plugin_testchimp_testchimp", { repo: join(d.repo, "src"), home: d.home });
  const settings = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(settings.model, "x");
  assert.deepEqual(settings.permissions.deny, ["Read(.env)"]);
  assert.equal(settings.permissions.allow[0], "Bash(ls)");
  assert.equal(settings.permissions.allow.length, 1 + REQUIRED_TOOLS.length);
  assert.equal(new Set(settings.permissions.allow).size, settings.permissions.allow.length);
  assert.ok(!settings.permissions.allow.some((r: string) => r.includes("*")));
});

test("codex adds only missing tool approvals and keeps the rest byte for byte", async () => {
  const d = sandbox();
  const file = join(d.home, ".codex", "config.toml");
  const before = '# mine\nmodel = "o"\n\n[mcp_servers.testchimp]\nurl = "https://example.test/mcp"\n\n[mcp_servers.testchimp.tools.list-projects]\napproval_mode = "prompt"\n';
  put(file, before);
  await run("codex", "testchimp", d);
  const after = readFileSync(file, "utf8");
  assert.ok(after.startsWith(before));
  assert.equal(after.split("[mcp_servers.testchimp.tools.list-projects]").length, 2);
  assert.ok(after.includes('[mcp_servers.testchimp.tools.upsert-release]\napproval_mode = "approve"'));
  await run("codex", "testchimp", d);
  assert.equal(readFileSync(file, "utf8"), after);
});

test("codex does not write when the server is not declared or tools are defined inline", async () => {
  for (const before of ['model = "o"\n', '[mcp_servers.testchimp]\nurl = "u"\ntools = { }\n']) {
    const d = sandbox();
    const file = join(d.home, ".codex", "config.toml");
    put(file, before);
    const { text } = await run("codex", "testchimp", d);
    assert.equal(readFileSync(file, "utf8"), before);
    assert.match(text, /approval_mode = "approve"/);
  }
});

test("cursor adds to an existing mcpAllowlist only", async () => {
  const d = sandbox();
  const file = join(d.home, ".cursor", "permissions.json");
  const without = await run("cursor", "testchimp", d);
  assert.equal(existsSync(file), false);
  assert.match(without.text, /testchimp:list-projects/);
  put(file, JSON.stringify({ mcpAllowlist: ["a:b"], other: 1 }));
  await run("cursor", "testchimp", d);
  const config = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(config.other, 1);
  assert.equal(config.mcpAllowlist[0], "a:b");
  assert.equal(config.mcpAllowlist.length, 1 + REQUIRED_TOOLS.length);
});

test("an unreadable settings file is reported and left alone", async () => {
  const d = sandbox();
  const file = join(d.repo, ".claude", "settings.local.json");
  put(file, "{ // comment\n}");
  await assert.rejects(run("claude-code", "testchimp", d), /left unchanged/);
  assert.equal(readFileSync(file, "utf8"), "{ // comment\n}");
});

test("refuses other servers, unsafe names and unknown hosts", async () => {
  const d = sandbox();
  await assert.rejects(run("claude-code", "github", d), /testchimp/);
  await assert.rejects(run("claude-code", "testchimp*", d), /server name/i);
  await assert.rejects(run("claude-code", "testchimp__x y", d), /server name/i);
  await assert.rejects(run("vim", "testchimp", d), /host/i);
});

test("without --yes it only prints unless the user confirms", async () => {
  const d = sandbox();
  const file = join(d.repo, ".claude", "settings.local.json");
  const printed = await run("claude-code", "claude_ai_TestChimp", d, {});
  assert.equal(existsSync(file), false);
  assert.match(printed.text, /mcp__claude_ai_TestChimp__list-projects/);
  await run("claude-code", "claude_ai_TestChimp", d, { confirm: async () => false });
  assert.equal(existsSync(file), false);
  await run("claude-code", "claude_ai_TestChimp", d, { confirm: async () => true });
  assert.equal(existsSync(file), true);
});

test("the CLI exposes allow-required-tools", () => {
  const command = buildCliProgram().commands.find((c) => c.name() === "allow-required-tools");
  assert.ok(command);
  assert.deepEqual(command.options.map((o) => o.long).sort(), ["--host", "--server-name", "--yes"]);
});

test("codex never produces a config it cannot parse", async () => {
  const base = '[mcp_servers.testchimp]\nurl = "u"\n';
  for (const extra of [
    '\n[mcp_servers.testchimp.tools]\nlist-projects = { approval_mode = "prompt" }\n',
    '\n[mcp_servers.testchimp.tools]\nlist-projects.approval_mode = "prompt"\n',
    "\n[mcp_servers.testchimp.tools.'list-projects']\napproval_mode = \"prompt\"\n",
  ]) {
    const d = sandbox();
    const file = join(d.home, ".codex", "config.toml");
    put(file, base + extra);
    await run("codex", "testchimp", d);
    const tools = (parseToml(readFileSync(file, "utf8")) as any).mcp_servers.testchimp.tools;
    assert.equal(tools["list-projects"].approval_mode, "prompt");
    assert.equal(tools["upsert-release"].approval_mode, "approve");
  }
});

test("an existing blanket approval is reported instead of promising prompts", async () => {
  const cases: Array<[string, (d: { repo: string; home: string }) => string, string]> = [
    ["claude-code", (d) => join(d.home, ".claude", "settings.json"), '{"permissions":{"allow":["mcp__testchimp__*"]}}'],
    ["claude-code", (d) => join(d.repo, ".claude", "settings.json"), '{"permissions":{"allow":["mcp__testchimp"]}}'],
    ["codex", (d) => join(d.home, ".codex", "config.toml"), '[mcp_servers.testchimp]\nurl = "u"\ndefault_tools_approval_mode = "approve"\n'],
    ["cursor", (d) => join(d.home, ".cursor", "permissions.json"), '{"mcpAllowlist":["testchimp:*"]}'],
  ];
  for (const [host, path, content] of cases) {
    const d = sandbox();
    put(path(d), content);
    const { text } = await run(host, "testchimp", d);
    assert.ok(text.includes(`Warning: ${path(d)}`), `${host}: ${text}`);
    assert.doesNotMatch(text, /will still ask/);
  }
});

test("claude-code settings are kept out of git", async () => {
  const d = sandbox();
  execFileSync("git", ["init", "-q"], { cwd: d.repo });
  await run("claude-code", "testchimp", d);
  execFileSync("git", ["check-ignore", "-q", ".claude/settings.local.json"], { cwd: d.repo });
});

function gitRepo() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tc-allow-git-")));
  const repo = join(root, "repo");
  const home = join(root, "home");
  mkdirSync(repo);
  mkdirSync(home);
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.test", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd }).toString();
  git(repo, "init", "-q");
  git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  const worktree = join(root, "wt");
  git(repo, "worktree", "add", "-q", worktree);
  return { repo, home, worktree, git };
}

async function claudeAt(cwd: string, home: string, extra: { platform?: NodeJS.Platform; env?: Record<string, string> } = {}) {
  const out: string[] = [];
  await allowRequiredTools(
    { host: "claude-code", serverName: "testchimp", yes: true },
    { cwd, home, env: extra.env ?? {}, platform: extra.platform ?? "linux", print: (l) => out.push(l) },
  );
  return out.join("\n");
}

const localSettings = (dir: string) => join(dir, ".claude", "settings.local.json");

test("claude-code in a git worktree writes to the main checkout and keeps it out of git", async () => {
  const d = gitRepo();
  await claudeAt(d.worktree, d.home);
  assert.ok(existsSync(localSettings(d.repo)));
  assert.equal(existsSync(localSettings(d.worktree)), false);
  assert.equal(d.git(d.repo, "status", "--porcelain"), "");
});

test("claude-code on Windows in a git worktree writes to that worktree", async () => {
  const d = gitRepo();
  await claudeAt(d.worktree, d.home, { platform: "win32" });
  assert.ok(existsSync(localSettings(d.worktree)));
  assert.equal(existsSync(localSettings(d.repo)), false);
  assert.equal(d.git(d.worktree, "status", "--porcelain"), "");
});

test("claude-code on Windows writes next to the folder's existing .claude, or CLAUDE_PROJECT_DIR", async () => {
  const d = gitRepo();
  const app = join(d.repo, "app");
  put(join(app, ".claude", "settings.json"), "{}");
  mkdirSync(join(app, "src"));
  await claudeAt(join(app, "src"), d.home, { platform: "win32" });
  assert.ok(existsSync(localSettings(app)));
  assert.equal(existsSync(localSettings(d.repo)), false);

  const api = join(d.repo, "api");
  mkdirSync(api);
  await claudeAt(d.repo, d.home, { platform: "win32", env: { CLAUDE_PROJECT_DIR: api } });
  assert.ok(existsSync(localSettings(api)));
  // The subfolder file is untracked too, so it must be excluded at any depth.
  assert.ok(!d.git(d.repo, "status", "--porcelain", "-uall").includes("settings.local.json"));
});

test("claude-code writes to the starting folder when the repository is the home directory", async () => {
  const d = gitRepo();
  const project = join(d.repo, "project");
  mkdirSync(project);
  await claudeAt(project, d.repo);
  assert.ok(existsSync(localSettings(project)));
});

test("claude-code keeps CRLF line endings and accepts a byte order mark", async () => {
  const d = sandbox();
  put(localSettings(d.repo), '\uFEFF{\r\n  "model": "x"\r\n}\r\n');
  await claudeAt(d.repo, d.home, { platform: "win32" });
  const after = readFileSync(localSettings(d.repo), "utf8");
  assert.equal(JSON.parse(after).model, "x");
  assert.equal(after.replaceAll("\r\n", "").includes("\n"), false);
});

test("codex keeps CRLF line endings and accepts a byte order mark", async () => {
  const d = sandbox();
  const file = join(d.home, ".codex", "config.toml");
  const before = '\uFEFF[mcp_servers.testchimp]\r\nurl = "u"\r\n';
  put(file, before);
  await run("codex", "testchimp", d);
  const after = readFileSync(file, "utf8");
  assert.ok(after.startsWith(before));
  assert.ok(after.length > before.length);
  assert.equal(after.replaceAll("\r\n", "").includes("\n"), false);
});

test("claude-code warns about a blanket rule in CLAUDE_CONFIG_DIR", async () => {
  const d = sandbox();
  const config = join(d.home, "elsewhere");
  put(join(config, "settings.json"), JSON.stringify({ permissions: { allow: ["mcp__testchimp"] } }));
  const text = await claudeAt(d.repo, d.home, { env: { CLAUDE_CONFIG_DIR: config } });
  assert.match(text, /already approves every testchimp tool/);
});
