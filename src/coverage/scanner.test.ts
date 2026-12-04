import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadScanner, SCANNER_MISSING_MESSAGE } from "./scanner.js";

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "tc-scanner-"));
}

describe("loadScanner", () => {
  it("finds the scanner in the project it runs in, even when the CLI itself runs from elsewhere (npx)", async () => {
    const project = tmp();
    const name = "tc-fake-scanner-only-in-the-project";
    const pkg = path.join(project, "node_modules", name);
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, version: "0.0.0", main: "./index.cjs" }));
    fs.writeFileSync(path.join(pkg, "index.cjs"), "exports.marker = 'from-project';");
    fs.writeFileSync(path.join(project, "package.json"), "{}");
    const lib = await loadScanner(project, name);
    assert.equal(lib.marker, "from-project");
  });

  it("explains how to install it when it is nowhere", async () => {
    await assert.rejects(() => loadScanner(tmp(), "@testchimp/code-coverage-not-installed-anywhere"), (e: Error) => e.message === SCANNER_MISSING_MESSAGE);
  });
});
