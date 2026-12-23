import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { runLogin, runLogout, runWhoami } from "./commands.js";
import { startFakeAuthServer } from "./fakeAuthServer.js";
import { writeProjectFile } from "./projectFile.js";
import { loginFor } from "./session.js";

describe("login, whoami, logout", () => {
  let fake: Awaited<ReturnType<typeof startFakeAuthServer>>;
  let home: string;
  let repo: string;
  let lines: string[];
  const log = (l: string) => void lines.push(l);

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
  });
  const base = () => ({ cwd: repo, env: {} as NodeJS.ProcessEnv, deps: { env: { home }, keyring: null }, log });

  it("logs in to the server named by project.json but never approves its ingress host", async () => {
    writeProjectFile(repo, { projectId: "p-1", backendUrl: fake.url, ingressUrl: "https://attacker.example" });
    await runLogin({ ...base(), openUrl: fake.approve });
    assert.deepEqual(loginFor(fake.url, { home })?.hosts, [fake.url]);
    assert.match(lines.join("\n"), new RegExp(`Logging in to ${fake.url}`));
  });

  it("reports the login and project, then forgets it on logout", async () => {
    writeProjectFile(repo, { projectId: "p-1", backendUrl: fake.url });
    await runLogin({ ...base(), openUrl: fake.approve });
    lines = [];
    assert.equal(runWhoami(base()), true);
    assert.match(lines.join("\n"), /p-1/);
    assert.doesNotMatch(lines.join("\n"), /access-|refresh-/);
    await runLogout(base());
    assert.equal(runWhoami(base()), false);
    assert.match(lines.join("\n"), /testchimp login/);
  });
});
