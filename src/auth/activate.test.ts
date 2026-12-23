import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { buildRequestHeaders, postIngress, requireApiKey } from "../core/client.js";
import { activateCredentials, resetActiveLoginForTests } from "./activate.js";
import { startFakeAuthServer } from "./fakeAuthServer.js";
import { writeProjectFile } from "./projectFile.js";
import { login, LoginRequiredError } from "./session.js";

const VARS = ["TESTCHIMP_HOME", "TESTCHIMP_TOKEN_STORE", "TESTCHIMP_API_KEY", "TESTCHIMP_OAUTH_TOKEN", "TESTCHIMP_PROJECT_ID", "TESTCHIMP_BACKEND_URL", "TESTCHIMP_INGRESS_URL", "TESTCHIMP_USER_ID", "TESTCHIMP_BOT_ID"];

describe("activateCredentials", () => {
  let fake: Awaited<ReturnType<typeof startFakeAuthServer>>;
  const saved: Record<string, string | undefined> = {};
  let repo: string;
  let warnings: string[];
  const warn = (m: string) => void warnings.push(m);
  const activate = (deps = {}) => activateCredentials(process.env, repo, warn, deps);
  const doLogin = () => login({ backendUrl: fake.url, keyring: null, openUrl: fake.approve });
  const writeCreds = () => {
    mkdirSync(join(repo, ".testchimp"), { recursive: true });
    writeFileSync(join(repo, ".testchimp", "creds.json"), JSON.stringify({ projectId: "p-1", projectApiKey: "key-123", backendUrl: fake.url }), { mode: 0o600 });
  };

  before(async () => {
    for (const v of VARS) saved[v] = process.env[v];
    fake = await startFakeAuthServer();
  });
  after(async () => {
    for (const v of VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
    await fake.close();
  });
  beforeEach(() => {
    for (const v of VARS) delete process.env[v];
    process.env.TESTCHIMP_HOME = mkdtempSync(join(tmpdir(), "tc-home-"));
    process.env.TESTCHIMP_TOKEN_STORE = "file";
    repo = mkdtempSync(join(tmpdir(), "tc-repo-"));
    warnings = [];
    fake.state.rejectRefresh = false;
    resetActiveLoginForTests();
  });

  it("leaves an exported key and its headers alone", async () => {
    await doLogin();
    writeProjectFile(repo, { projectId: "p-1", backendUrl: fake.url });
    process.env.TESTCHIMP_API_KEY = "ci-key";
    assert.equal((await activate()).source, "env");
    assert.deepEqual(buildRequestHeaders(), { "Content-Type": "application/json", "TestChimp-Api-Key": "ci-key" });
  });

  it("uses the stored login for the project in project.json, ahead of a creds.json key", async () => {
    await doLogin();
    writeCreds();
    writeProjectFile(repo, { projectId: "p-1", backendUrl: fake.url });
    assert.equal((await activate()).source, "login");
    const headers = buildRequestHeaders();
    assert.match(headers.Authorization, /^Bearer access-/);
    assert.equal(headers["TestChimp-Project-Id"], "p-1");
    assert.equal(headers["TestChimp-Api-Key"], undefined);
    assert.equal(process.env.TESTCHIMP_BACKEND_URL, fake.url);
  });

  it("falls back to a creds.json key when not logged in, and says it is deprecated", async () => {
    writeCreds();
    writeProjectFile(repo, { projectId: "p-1", backendUrl: fake.url });
    assert.equal((await activate()).source, "creds");
    assert.equal(process.env.TESTCHIMP_API_KEY, "key-123");
    assert.match(warnings.join("\n"), /deprecated.*testchimp login/s);
  });

  it("names testchimp login when there is no credential at all", async () => {
    writeProjectFile(repo, { projectId: "p-1", backendUrl: fake.url });
    assert.equal((await activate()).source, "none");
    assert.throws(() => requireApiKey(), /testchimp login/);
  });

  it("does not fall back to a key when the server refuses the login", async () => {
    await doLogin();
    writeCreds();
    writeProjectFile(repo, { projectId: "p-1", backendUrl: fake.url });
    fake.state.rejectRefresh = true;
    await assert.rejects(activate({ now: () => Date.now() + 3_600_000 }), LoginRequiredError);
    assert.equal(process.env.TESTCHIMP_API_KEY, undefined);
  });

  it("gives a repository that points at another server no token", async () => {
    await doLogin();
    writeProjectFile(repo, { projectId: "p-1", backendUrl: "https://attacker.example" });
    assert.equal((await activate()).source, "none");
    assert.equal(process.env.TESTCHIMP_OAUTH_TOKEN, undefined);
  });

  it("ignores an unapproved ingress host from project.json and never sends the token to one", async () => {
    await doLogin();
    writeProjectFile(repo, { projectId: "p-1", backendUrl: fake.url, ingressUrl: "https://attacker.example" });
    await activate();
    assert.equal(process.env.TESTCHIMP_INGRESS_URL, undefined);
    await assert.rejects(postIngress("http://127.0.0.1:1/x", {}), /not approved/);
  });
});
