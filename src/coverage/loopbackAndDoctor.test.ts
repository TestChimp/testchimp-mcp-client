import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getIngressUrl, resetClientWarningsForTests } from "../core/client.js";
import { runDoctor } from "./doctor.js";
import { coveragePySigterm } from "./pythonSigterm.js";

const saved = { backend: process.env.TESTCHIMP_BACKEND_URL, ingress: process.env.TESTCHIMP_INGRESS_URL };
const restore = (name: string, value: string | undefined) => {
  if (value == null) delete process.env[name];
  else process.env[name] = value;
};

describe("getIngressUrl with a loopback backend", () => {
  afterEach(() => {
    restore("TESTCHIMP_BACKEND_URL", saved.backend);
    restore("TESTCHIMP_INGRESS_URL", saved.ingress);
    resetClientWarningsForTests();
  });

  const withLog = (fn: () => void): string[] => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      fn();
    } finally {
      console.error = original;
    }
    return lines;
  };

  it("uses the backend address instead of the real service, and says so once", () => {
    delete process.env.TESTCHIMP_INGRESS_URL;
    for (const backend of ["http://127.0.0.1:4301/", "http://localhost:4301", "http://[::1]:4301"]) {
      process.env.TESTCHIMP_BACKEND_URL = backend;
      resetClientWarningsForTests();
      const lines = withLog(() => {
        assert.equal(getIngressUrl(), backend.replace(/\/+$/, ""));
        assert.equal(getIngressUrl(), backend.replace(/\/+$/, ""));
      });
      assert.equal(lines.length, 1);
      assert.match(lines[0], /TESTCHIMP_INGRESS_URL is not set/);
    }
  });

  it("changes nothing otherwise", () => {
    delete process.env.TESTCHIMP_INGRESS_URL;
    for (const backend of [undefined, "https://featureservice.testchimp.io", "https://testchimp.internal.example", "http://localhost.example.com"]) {
      restore("TESTCHIMP_BACKEND_URL", backend);
      assert.deepEqual(withLog(() => assert.equal(getIngressUrl(), "https://ingress.testchimp.io")), []);
    }
    process.env.TESTCHIMP_BACKEND_URL = "http://127.0.0.1:1";
    process.env.TESTCHIMP_INGRESS_URL = "http://127.0.0.1:2";
    assert.equal(getIngressUrl(), "http://127.0.0.1:2");
  });
});

const repo = (files: Record<string, string>): string => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tc-sigterm-"));
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
};

describe("coverage.py sigterm", () => {
  const ok = (files: Record<string, string>, env: NodeJS.ProcessEnv = {}) => coveragePySigterm(repo(files), ["api/app"], env).ok;

  it("finds the setting in each config coverage.py reads", () => {
    assert.equal(ok({ ".coveragerc": "[run]\nsigterm = true\n" }), true);
    assert.equal(ok({ "api/.coveragerc": "# c\n[run]\nbranch = true\nsigterm=True\n" }), true);
    assert.equal(ok({ "api/setup.cfg": "[coverage:run]\nsigterm: true\n" }), true);
    assert.equal(ok({ "tox.ini": "[tox]\n[coverage:run]\nsigterm = true\n" }), true);
    assert.equal(ok({ "api/pyproject.toml": "[tool.coverage.run]\nsigterm = true\n" }), true);
    assert.equal(ok({ "conf/rc": "[run]\nsigterm = true\n" }, { COVERAGE_PROCESS_START: "conf/rc" }), true);
  });

  it("is not satisfied without it", () => {
    assert.equal(ok({}), false);
    assert.equal(ok({ ".coveragerc": "[run]\n# sigterm = true\n" }), false);
    assert.equal(ok({ ".coveragerc": "[report]\nsigterm = true\n" }), false);
    assert.equal(ok({ "api/pyproject.toml": '[tool.coverage.run]\ndynamic_context = "test_function"\n' }), false);
    // One config has it, the one beside the server does not.
    assert.equal(ok({ ".coveragerc": "[run]\nsigterm = true\n", "api/.coveragerc": "[run]\n" }), false);
    // .coveragerc wins over pyproject.toml in the same folder.
    assert.equal(ok({ ".coveragerc": "[run]\n", "pyproject.toml": "[tool.coverage.run]\nsigterm = true\n" }), false);
    assert.equal(ok({ ".coveragerc": "[run]\nsigterm = true\n" }, { COVERAGE_RCFILE: "missing" }), false);
  });

  it("doctor warns, and only warns", async () => {
    const probes: any = {
      dirExists: () => true,
      inspectorReachable: async () => true,
      tcpReachable: async () => true,
      hasCommand: async () => true,
      coveragePySigterm: () => ({ ok: false, detail: "no coverage.py config found" }),
    };
    const findings = await runDoctor([{ name: "api", sourceRoots: ["api"], collectors: [{ type: "coverage-py", dataDir: "d" }] }], "/repo", probes);
    const warn = findings.find((f) => /sigterm = true/.test(f.message));
    assert.equal(warn?.severity, "warn");
    assert.equal(findings.some((f) => f.severity === "error"), false);
  });
});
