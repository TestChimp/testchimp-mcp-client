import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { startFakeAuthServer } from "./fakeAuthServer.js";
import { browserCommand } from "./openBrowser.js";
import { findProjectFile, writeProjectFile } from "./projectFile.js";
import { getAccessToken, isAllowedTarget, login, loginFor, LoginRequiredError, logout } from "./session.js";
import { authFilePath, type Keyring } from "./tokenStore.js";

function memoryKeyring(): Keyring & { entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    get: (a) => entries.get(a) ?? null,
    set: (a, s) => void entries.set(a, s),
    delete: (a) => void entries.delete(a),
  };
}

describe("login session", () => {
  let fake: Awaited<ReturnType<typeof startFakeAuthServer>>;
  let home: string;
  let env: { home: string };
  const later = () => Date.now() + 3_600_000;

  before(async () => {
    fake = await startFakeAuthServer();
  });
  after(async () => {
    await fake.close();
  });
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "tc-auth-"));
    env = { home };
    Object.assign(fake.state, { refreshes: 0, revoked: [], registered: 0, rejectRefresh: false, cliClientId: undefined });
  });

  const doLogin = (keyring: Keyring | null) => login({ backendUrl: fake.url, env, keyring, openUrl: fake.approve });

  it("keeps the refresh token in the OS keychain when one is available", async () => {
    const keyring = memoryKeyring();
    const done = await doLogin(keyring);
    assert.equal(done.store, "keychain");
    assert.match(keyring.entries.get(fake.url) ?? "", /^refresh-/);
    assert.doesNotMatch(readFileSync(authFilePath(env), "utf8"), /refresh-\d/);
  });

  it("falls back to the private file when the keychain refuses", async () => {
    const broken: Keyring = { get: () => null, set: () => { throw new Error("no secret service"); }, delete: () => {} };
    const done = await doLogin(broken);
    assert.equal(done.store, "file");
    assert.match(loginFor(fake.url, env)?.refreshToken ?? "", /^refresh-/);
  });

  it("uses the pre-registered CLI client when the server names one", async () => {
    fake.state.cliClientId = "testchimp-cli";
    await doLogin(null);
    assert.equal(fake.state.registered, 0);
    assert.equal(loginFor(fake.url, env)?.clientId, "testchimp-cli");
  });

  it("refreshes once when many callers find the token expired", async () => {
    await doLogin(null);
    const start = Date.now();
    // Expired for the first token only: the refreshed one is good for 30 minutes from real now.
    const now = () => start + 1_750_000;
    const tokens = await Promise.all(Array.from({ length: 10 }, () => getAccessToken(fake.url, { env, keyring: null, now })));
    assert.equal(fake.state.refreshes, 1);
    assert.equal(new Set(tokens).size, 1);
  });

  it("does not spend the refresh token when the login folder is not writable", async (t) => {
    if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs POSIX permissions");
    await doLogin(null);
    chmodSync(home, 0o500);
    try {
      await assert.rejects(getAccessToken(fake.url, { env, keyring: null, now: later }), /Cannot write/);
    } finally {
      chmodSync(home, 0o700);
    }
    assert.equal(fake.state.refreshes, 0);
  });

  it("asks for a new login when the server rejects the refresh token", async () => {
    await doLogin(null);
    fake.state.rejectRefresh = true;
    await assert.rejects(getAccessToken(fake.url, { env, keyring: null, now: later }), LoginRequiredError);
    assert.equal(loginFor(fake.url, env), null);
  });

  it("allows the token only to origins approved at login", async () => {
    await doLogin(null);
    const record = loginFor(fake.url, env)!;
    assert.equal(isAllowedTarget(record, `${fake.url}/mcp`), true);
    assert.equal(isAllowedTarget(record, "https://attacker.example/x"), false);
    await assert.rejects(getAccessToken("https://attacker.example", { env, keyring: null }), LoginRequiredError);
  });

  it("revokes and forgets the login on logout", async () => {
    const keyring = memoryKeyring();
    await doLogin(keyring);
    const token = keyring.entries.get(fake.url)!;
    assert.equal(await logout(fake.url, { env, keyring }), true);
    assert.deepEqual(fake.state.revoked, [token]);
    assert.equal(keyring.entries.size, 0);
    assert.equal(loginFor(fake.url, env), null);
  });
});

describe("browserCommand", () => {
  const url = "https://app.testchimp.io/authorize?a=1&b=calc.exe";
  it("passes the whole URL as one argument without a shell on Windows", () => {
    const [cmd, args] = browserCommand(url, "win32")!;
    assert.notEqual(cmd, "cmd");
    assert.equal(args.at(-1), url);
  });
  it("opens only http and https", () => {
    assert.equal(browserCommand("file:///etc/passwd", "linux"), null);
    assert.equal(browserCommand("not a url", "darwin"), null);
  });
});

describe("project.json", () => {
  it("is found from a nested folder", () => {
    const root = mkdtempSync(join(tmpdir(), "tc-proj-"));
    writeProjectFile(root, { projectId: "p-1" });
    assert.equal(findProjectFile(join(root, "a", "b"))?.project.projectId, "p-1");
    assert.equal(findProjectFile(mkdtempSync(join(tmpdir(), "tc-none-"))), null);
  });
});
