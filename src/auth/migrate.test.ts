import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { runLogin } from "./commands.js";
import { startFakeAuthServer } from "@testchimp/auth/testing";
import { runMigrate } from "./migrate.js";

const KEY = "key-that-must-not-leak";

describe("migrate from creds.json to project.json", () => {
  let fake: Awaited<ReturnType<typeof startFakeAuthServer>>;
  let home: string;
  let repo: string;
  let lines: string[];
  const log = (l: string) => void lines.push(l);
  const read = (...p: string[]) => readFileSync(join(repo, ...p), "utf8");
  const has = (...p: string[]) => existsSync(join(repo, ...p));

  before(async () => {
    fake = await startFakeAuthServer();
  });
  after(async () => {
    await fake.close();
  });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tc-home-"));
    repo = mkdtempSync(join(tmpdir(), "tc-repo-"));
    lines = [];
    mkdirSync(join(repo, ".testchimp"));
    writeFileSync(
      join(repo, ".testchimp", "creds.json"),
      JSON.stringify({ schemaVersion: 1, projectId: "p-1", projectApiKey: KEY, userId: "u-1", backendUrl: fake.url }),
    );
    writeFileSync(join(repo, ".gitignore"), "node_modules\n.testchimp/\n");
  });

  const ctx = (extra: Partial<Parameters<typeof runMigrate>[0]> = {}) => ({
    cwd: repo,
    env: {} as NodeJS.ProcessEnv,
    deps: { env: { home }, keyring: null },
    log,
    verify: async () => {},
    ...extra,
  });
  const logIn = () => runLogin({ ...ctx(), backend: fake.url, openUrl: fake.approve });

  it("writes a secret-free project.json, un-ignores it and leaves creds.json alone", async () => {
    await logIn();
    const creds = read(".testchimp", "creds.json");

    await runMigrate(ctx());

    assert.deepEqual(JSON.parse(read(".testchimp", "project.json")), {
      schemaVersion: 1,
      projectId: "p-1",
      backendUrl: fake.url,
    });
    assert.equal(read(".testchimp", "creds.json"), creds);
    assert.doesNotMatch(read(".gitignore"), /^\.testchimp\/?$/m);
    assert.match(read(".gitignore"), /^\.testchimp\/creds\.json$/m);
    assert.doesNotMatch(lines.join("\n"), new RegExp(KEY));

    await runMigrate(ctx()); // running it again changes nothing
    assert.equal(read(".testchimp", "creds.json"), creds);
  });

  it("changes nothing when not logged in", async () => {
    await assert.rejects(runMigrate(ctx()), new RegExp(`testchimp login --backend ${fake.url}`));
    assert.equal(has(".testchimp", "project.json"), false);
  });

  it("removes project.json again when the login cannot reach the project", async () => {
    await logIn();
    const verify = async () => {
      throw new Error("You do not have access to this project");
    };
    await assert.rejects(runMigrate(ctx({ verify })), /do not have access/);
    assert.equal(has(".testchimp", "project.json"), false);
    assert.match(read(".gitignore"), /^\.testchimp\/$/m);
  });

  it("warns about runner packages too old to use a login", async () => {
    await logIn();
    mkdirSync(join(repo, "node_modules", "@testchimp", "playwright"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "@testchimp", "playwright", "package.json"), '{"version":"1.0.9"}');

    await runMigrate(ctx());

    assert.match(lines.join("\n"), /@testchimp\/playwright 1\.0\.9.*1\.1\.0/);
  });

  it("removes the local key only when finalizing with --yes", async () => {
    await logIn();
    await runMigrate(ctx());
    writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { testchimp: { env: { TESTCHIMP_API_KEY: KEY } } } }));

    assert.equal(await runMigrate(ctx({ finalize: true })), false);
    assert.match(read(".testchimp", "creds.json"), new RegExp(KEY));

    assert.equal(await runMigrate(ctx({ finalize: true, yes: true })), true);
    const creds = JSON.parse(read(".testchimp", "creds.json"));
    assert.equal(creds.projectApiKey, undefined);
    assert.equal(creds.projectId, "p-1");
    assert.match(lines.join("\n"), /\.mcp\.json/);
    assert.doesNotMatch(lines.join("\n"), new RegExp(KEY));
  });
});
