import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PACKAGE_VERSION, buildCliProgram, parseStoryOrdinalIdsFlag } from "./program.js";
import {
  RELEASE_LABEL_COMMANDS,
  STRAY_RELEASE_VERSION_FLAG_MESSAGE,
  cliReleaseLabel,
  cliReleaseVersionField,
  strayReleaseVersionError,
} from "./releaseFlag.js";

function argv(...args: string[]): string[] {
  return ["node", "testchimp", ...args];
}

function releaseCommand(program: ReturnType<typeof buildCliProgram>, name: string) {
  const cmd = program.commands.find((c) => c.name() === name || c.aliases().includes(name));
  assert.ok(cmd, `missing CLI command ${name}`);
  return cmd;
}

function optionFlags(program: ReturnType<typeof buildCliProgram>, name: string): string[] {
  return releaseCommand(program, name).options.map((o) => o.flags);
}

describe("CLI release version flags", () => {
  it("maps --release / --release-version to the MCP version field", () => {
    assert.deepEqual(cliReleaseVersionField({ release: "1.2.0" }), { version: "1.2.0" });
    assert.deepEqual(cliReleaseVersionField({ releaseVersion: "1.2.0" }), { version: "1.2.0" });
    assert.deepEqual(cliReleaseVersionField({ release: " 1.2.0 ", releaseVersion: "ignored" }), {
      version: "1.2.0",
    });
    assert.deepEqual(cliReleaseVersionField({}), {});
    assert.equal(cliReleaseLabel({ releaseVersion: "sprint-12" }), "sprint-12");
  });

  it("rejects a valued --version on every release command", () => {
    for (const command of RELEASE_LABEL_COMMANDS) {
      assert.equal(
        strayReleaseVersionError(argv(command, "--version", "1.2.0")),
        STRAY_RELEASE_VERSION_FLAG_MESSAGE,
        command,
      );
      assert.equal(
        strayReleaseVersionError(argv(command, "--version=1.2.0")),
        STRAY_RELEASE_VERSION_FLAG_MESSAGE,
        `${command} equals`,
      );
    }
  });

  it("does not treat a bare --version or a non-release command as a stray flag", () => {
    assert.equal(strayReleaseVersionError(argv("--version")), undefined);
    assert.equal(strayReleaseVersionError(argv("-V")), undefined);
    assert.equal(strayReleaseVersionError(argv("get-release", "--version")), undefined);
    assert.equal(strayReleaseVersionError(argv("get-org-capabilities", "--version", "1.2.0")), undefined);
    assert.equal(strayReleaseVersionError(argv("get-release", "--release", "1.2.0")), undefined);
  });

  it("does not register --version as a release-label option", () => {
    const program = buildCliProgram();
    for (const name of [
      "get-release",
      "upsert-release",
      "get-release-note",
      "upsert-release-note",
      "manage-test-run",
      "get-release-details",
    ]) {
      const flags = optionFlags(program, name);
      assert.ok(flags.some((f) => f.includes("--release <")), name);
      assert.ok(flags.some((f) => f.includes("--release-version")), name);
      assert.ok(
        !flags.some((f) => /(^|[\s,])--version(\s|=|$)/.test(f)),
        `${name} must not take --version as a release flag`,
      );
    }
  });

  it("parses --release and --release-version on get-release / upsert-release", async () => {
    for (const [command, flag] of [
      ["get-release", "--release"],
      ["get-release", "--release-version"],
      ["get-release-details", "--release"],
      ["upsert-release", "--release"],
      ["upsert-release-note", "--release"],
      ["get-release-note", "--release-version"],
      ["manage-test-run", "--release-version"],
    ] as const) {
      const program = buildCliProgram();
      program.exitOverride();
      let captured: { release?: unknown; releaseVersion?: unknown } | undefined;
      program.hook("preAction", (_thisCommand, actionCommand) => {
        captured = actionCommand.opts();
        throw new Error("stop-before-api");
      });
      await assert.rejects(
        () => program.parseAsync(argv(command, flag, "1.2.0")),
        /stop-before-api/,
      );
      assert.equal(cliReleaseLabel(captured ?? {}), "1.2.0", `${command} ${flag}`);
      if (
        command === "upsert-release" ||
        command === "get-release" ||
        command === "get-release-details" ||
        command === "upsert-release-note" ||
        command === "get-release-note"
      ) {
        assert.deepEqual(cliReleaseVersionField(captured ?? {}), { version: "1.2.0" }, `${command} MCP version`);
      }
    }
  });

  it("errors on get-release --version 1.2.0 instead of printing the CLI version", async () => {
    const program = buildCliProgram();
    program.exitOverride();
    await assert.rejects(
      () => program.parseAsync(argv("get-release", "--version", "1.2.0")),
      (err: unknown) =>
        err instanceof Error &&
        err.message === STRAY_RELEASE_VERSION_FLAG_MESSAGE &&
        (err as { code?: string }).code !== "commander.version",
    );
    await assert.rejects(
      () => program.parseAsync(argv("upsert-release", "--version=9.9.9")),
      (err: unknown) => err instanceof Error && err.message === STRAY_RELEASE_VERSION_FLAG_MESSAGE,
    );
    await assert.rejects(
      () => program.parseAsync(argv("manage-test-run", "--version", "1.2.0")),
      (err: unknown) => err instanceof Error && err.message === STRAY_RELEASE_VERSION_FLAG_MESSAGE,
    );
    await assert.rejects(
      () => program.parseAsync(argv("get-release-details", "--version", "1.2.0")),
      (err: unknown) => err instanceof Error && err.message === STRAY_RELEASE_VERSION_FLAG_MESSAGE,
    );
  });

  it("keeps --version / -V as the CLI version flag", async () => {
    for (const flag of ["--version", "-V"] as const) {
      const program = buildCliProgram();
      program.exitOverride();
      await assert.rejects(
        () => program.parseAsync(argv(flag)),
        (err: unknown) => {
          const e = err as { code?: string; message?: string };
          return e.code === "commander.version" && e.message === PACKAGE_VERSION;
        },
      );
    }
  });
});

describe("CLI pathway coverage commands", () => {
  it("registers get-pathway-coverage with the scope, window and cap options", () => {
    const program = buildCliProgram();
    const flags = optionFlags(program, "get-pathway-coverage");
    for (const expected of [
      "--story-ordinal-ids",
      "--folder-path",
      "--scopes",
      "--operation-keys",
      "--prod-environment",
      "--test-environments",
      "--artifact-type",
      "--prod-window-days",
      "--test-window-days",
      "--test-window-start",
      "--test-window-end",
      "--max-entrypoints",
      "--max-gaps",
      "--include-story-view",
      "--release",
    ]) {
      assert.ok(flags.some((f) => f.startsWith(expected)), `missing ${expected}`);
    }
    assert.ok(RELEASE_LABEL_COMMANDS.has("get-pathway-coverage"));
    releaseCommand(program, "get-pathway-coverage-setup-status");
  });

  it("rejects --artifact-type without --folder-path and a non-array --scopes", async () => {
    for (const args of [
      ["get-pathway-coverage", "--artifact-type", "USER_STORY_ARTIFACT"],
      ["get-pathway-coverage", "--scopes", "{}"],
    ]) {
      const program = buildCliProgram();
      program.exitOverride();
      await assert.rejects(() => program.parseAsync(argv(...args)), Error);
    }
  });

  it("rejects a test window with only one bound", async () => {
    for (const flag of ["--test-window-start", "--test-window-end"]) {
      const program = buildCliProgram();
      program.exitOverride();
      await assert.rejects(
        () => program.parseAsync(argv("get-pathway-coverage", flag, "2026-09-01")),
        /--test-window-start and --test-window-end must be set together/,
      );
    }
  });
});

describe("CLI story id and number flags", () => {
  it("parses story ids with or without the US- prefix and rejects anything else", () => {
    assert.deepEqual(parseStoryOrdinalIdsFlag("--story-ordinal-ids", "12, US-13,us-14"), [12, 13, 14]);
    for (const bad of ["abc", "0", "1.5", "US-", "12,x"]) {
      assert.throws(
        () => parseStoryOrdinalIdsFlag("--story-ordinal-ids", bad),
        /--story-ordinal-ids: ".*" is not a story ordinal id/,
        bad,
      );
    }
  });

  it("registers the coverage commands", () => {
    const program = buildCliProgram();
    const coverage = releaseCommand(program, "coverage");
    const scan = coverage.commands.find((c) => c.name() === "release-scan");
    assert.ok(scan, "missing coverage release-scan");
    const flags = scan.options.map((o) => o.flags);
    for (const f of [
      "--release <label>",
      "--head-sha <sha>",
      "--prior-sha <sha>",
      "--first-release",
      "--scope <changed|all>",
      "--dry-run",
    ]) {
      assert.ok(flags.includes(f), `release-scan missing ${f}`);
    }
    assert.ok(optionFlags(program, "get-code-coverage").includes("--states <csv>"));
    assert.ok(optionFlags(program, "get-code-coverage").includes("--scope <changed|all>"));
    assert.ok(optionFlags(program, "get-code-coverage").includes("--layers <csv>"));
    assert.ok(optionFlags(program, "get-code-coverage").includes("--full"));
    assert.ok(optionFlags(program, "get-release-code-coverage").includes("--states <csv>"));
    for (const f of [
      "--release <label>",
      "--path <path>",
      "--depth <n>",
      "--layers <csv>",
      "--changed-only",
      "--include-not-instrumented",
      "--states <csv>",
    ]) {
      assert.ok(optionFlags(program, "get-code-coverage-tree").includes(f), `get-code-coverage-tree missing ${f}`);
    }
    const runBatch = coverage.commands.find((c) => c.name() === "run-batch");
    assert.ok(runBatch, "missing coverage run-batch");
    const runFlags = runBatch.options.map((o) => o.flags);
    assert.ok(runFlags.includes("--layer <e2e|unit|integration>"));
    assert.ok(runFlags.includes("--release <label>"));
  });

  it("errors on a bad --story-ordinal-ids instead of dropping it", async () => {
    for (const command of ["get-pathway-coverage", "get-feature-flag-coverage"]) {
      const program = buildCliProgram();
      program.exitOverride();
      await assert.rejects(
        () => program.parseAsync(argv(command, "--story-ordinal-ids", "US-12,abc")),
        /"abc" is not a story ordinal id/,
        command,
      );
    }
  });

  it("errors on non-numeric number flags instead of dropping them", async () => {
    for (const [command, flag] of [
      ["get-pathway-coverage", "--prod-window-days"],
      ["get-pathway-coverage", "--test-window-days"],
      ["get-pathway-coverage", "--max-entrypoints"],
      ["get-pathway-coverage", "--max-gaps"],
      ["get-feature-flag-coverage", "--max-stories"],
      ["get-feature-flag-coverage", "--window-start-millis"],
      ["get-feature-flag-coverage", "--window-end-millis"],
    ] as const) {
      const program = buildCliProgram();
      program.exitOverride();
      for (const sub of program.commands) sub.exitOverride().configureOutput({ writeErr: () => {} });
      await assert.rejects(
        () => program.parseAsync(argv(command, flag, "ten")),
        (err: unknown) => {
          const e = err as { code?: string; message?: string };
          return e.code === "commander.invalidArgument" && /Expected a whole number/.test(e.message ?? "");
        },
        `${command} ${flag}`,
      );
    }
  });
});

describe("CLI feature flag coverage commands", () => {
  it("registers get-feature-flag-coverage options including --story-ordinal-ids and --release", () => {
    const program = buildCliProgram();
    const flags = optionFlags(program, "get-feature-flag-coverage");
    for (const expected of [
      "--story-ordinal-ids <csv>",
      "--branch-name <s>",
      "--environment <s>",
      "--release <label>",
      "--window-start-millis <ms>",
      "--window-end-millis <ms>",
      "--all-arms",
      "--max-stories <n>",
      "--folder-path <path>",
      "--json-input <json>",
    ]) {
      assert.ok(flags.some((f) => f.startsWith(expected.split(" ")[0])), `missing ${expected}`);
    }
    assert.ok(RELEASE_LABEL_COMMANDS.has("get-feature-flag-coverage"));
  });

  it("registers get-feature-flag-setup-status and set-story-feature-flag-relevance", () => {
    const program = buildCliProgram();
    releaseCommand(program, "get-feature-flag-setup-status");
    const flags = optionFlags(program, "set-story-feature-flag-relevance");
    for (const expected of ["--story-ordinal-id", "--story-id", "--flag-key", "--state"]) {
      assert.ok(flags.some((f) => f.startsWith(expected)), `missing ${expected}`);
    }
  });

  it("validates set-story-feature-flag-relevance input before calling the server", async () => {
    for (const args of [
      ["--story-ordinal-id", "5", "--flag-key", "f", "--state", "MAYBE"],
      ["--story-ordinal-id", "5", "--state", "PINNED"],
      ["--flag-key", "f", "--state", "PINNED"],
      ["--story-ordinal-id", "5", "--flag-key", "f"],
    ]) {
      const program = buildCliProgram();
      program.exitOverride();
      await assert.rejects(() => program.parseAsync(argv("set-story-feature-flag-relevance", ...args)), Error);
    }
  });

  it("rejects --artifact-type without --folder-path", async () => {
    const program = buildCliProgram();
    program.exitOverride();
    await assert.rejects(
      () => program.parseAsync(argv("get-feature-flag-coverage", "--artifact-type", "USER_STORY_ARTIFACT")),
      /--artifact-type requires --folder-path/,
    );
  });
});

describe("CLI release branch commands", () => {
  it("offers get-release-branch and update-release-branch --release-branch", () => {
    const program = buildCliProgram();
    assert.ok(releaseCommand(program, "get-release-branch"));
    assert.ok(optionFlags(program, "update-release-branch").includes("--release-branch <name>"));
  });
});
