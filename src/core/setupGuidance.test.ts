import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TestChimpHttpError } from "./client.js";
import {
  applyListProjectsNextStep,
  applyOnboardingNextStep,
  BACKEND_NO_PROJECT_MARKER,
  HOSTED_SERVER_INSTRUCTIONS,
  listProjectsNextStep,
  looksLikeBackendNoProjectError,
  noOwnProjectGuidance,
  noProjectBoundGuidance,
  SKILL_INSTALL_COMMAND,
  skillThenConnectGuidance,
} from "./setupGuidance.js";
import { runTool } from "./tools.js";

describe("setup guidance copy", () => {
  it("has no em dashes in user-facing strings", () => {
    const texts = [
      HOSTED_SERVER_INSTRUCTIONS,
      skillThenConnectGuidance(),
      skillThenConnectGuidance("Shop"),
      noOwnProjectGuidance(),
      noProjectBoundGuidance(),
      listProjectsNextStep([]),
      listProjectsNextStep(["Shop"]),
      listProjectsNextStep(["Shop", "Other"]),
    ];
    for (const text of texts) {
      assert.equal(text.includes("\u2014"), false, text);
      assert.equal(text.includes("\u2013"), false, text);
    }
  });

  it("hosted instructions prefer skill install and connect-project over the web app", () => {
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /call list-projects and follow its next_step/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, new RegExp(SKILL_INSTALL_COMMAND.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /\/testchimp connect-project/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /chat app with no repo/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /coding agent in the repo/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /create-project first/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /never create a project they did not ask for/);
    assert.doesNotMatch(HOSTED_SERVER_INSTRUCTIONS, /preferably[\s\S]*web app/);
    assert.doesNotMatch(HOSTED_SERVER_INSTRUCTIONS, /finish setup in the TestChimp web app/);
  });

  it("fills the project name only when there is exactly one own project", () => {
    const none = listProjectsNextStep([]);
    assert.match(none, /no project of its own/);
    assert.match(none, /create-project first/);
    assert.doesNotMatch(none, /connect-project "/);

    const one = listProjectsNextStep(["Shop"]);
    assert.match(one, /\/testchimp connect-project "Shop"/);
    assert.doesNotMatch(one, /no project of its own/);

    const many = listProjectsNextStep(["Shop", "Other"]);
    assert.match(many, /\/testchimp connect-project \(the project name is optional/);
    assert.doesNotMatch(many, /connect-project "/);
  });
});

describe("applyListProjectsNextStep", () => {
  it("overwrites backend next_step from the project list", () => {
    const raw = JSON.stringify({
      projects: [
        { projectId: "p1", projectName: "Shop" },
        { projectId: "demo", projectName: ".DemoProject", isDemo: true },
      ],
      next_step: "Ask the user to finish setting up in TestChimp: https://prod.testchimp.io/create-project",
      setupUrl: "https://prod.testchimp.io/",
    });
    const parsed = JSON.parse(applyListProjectsNextStep(raw)) as {
      next_step: string;
      setupUrl: string;
      projects: unknown[];
    };
    assert.equal(parsed.projects.length, 2);
    assert.equal(parsed.setupUrl, "https://prod.testchimp.io/");
    assert.match(parsed.next_step, /\/testchimp connect-project "Shop"/);
    assert.doesNotMatch(parsed.next_step, /prod\.testchimp\.io\/create-project/);
  });

  it("offers create-project when the list is empty or only the sample", () => {
    for (const projects of [[], [{ projectId: "d", projectName: ".DemoProject", isDemo: true }]]) {
      const parsed = JSON.parse(applyListProjectsNextStep(JSON.stringify({ projects }))) as { next_step: string };
      assert.match(parsed.next_step, /no project of its own/);
      assert.match(parsed.next_step, /create-project first/);
    }
  });

  it("leaves non-JSON unchanged", () => {
    assert.equal(applyListProjectsNextStep("not-json"), "not-json");
  });
});

describe("applyOnboardingNextStep", () => {
  it("adds next_step when nextStepCommand is connect-project", () => {
    const parsed = JSON.parse(
      applyOnboardingNextStep(
        JSON.stringify({ nextStepCommand: "/testchimp connect-project", projectName: "Shop", visible: true }),
      ),
    ) as { next_step: string; nextStepCommand: string };
    assert.equal(parsed.nextStepCommand, "/testchimp connect-project");
    assert.match(parsed.next_step, /\/testchimp connect-project "Shop"/);
    assert.match(parsed.next_step, new RegExp(SKILL_INSTALL_COMMAND.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });

  it("adds next_step when a TODO step is connect-project", () => {
    const parsed = JSON.parse(
      applyOnboardingNextStep(
        JSON.stringify({
          nextStepCommand: "",
          steps: [{ id: "LAUNCHPAD_STEP_CONNECT_AGENT", state: "LAUNCHPAD_TODO", command: "/testchimp connect-project" }],
        }),
      ),
    ) as { next_step: string };
    assert.match(parsed.next_step, /\/testchimp connect-project/);
  });

  it("leaves later onboarding steps unchanged", () => {
    const raw = JSON.stringify({ nextStepCommand: "/testchimp project-init", visible: true });
    assert.equal(applyOnboardingNextStep(raw), raw);
  });
});

describe("no-project 400 rewrite", () => {
  it("recognises the backend interceptor message", () => {
    assert.equal(looksLikeBackendNoProjectError(400, BACKEND_NO_PROJECT_MARKER, "x"), true);
    assert.equal(
      looksLikeBackendNoProjectError(400, JSON.stringify({ message: BACKEND_NO_PROJECT_MARKER }), "TestChimp API 400"),
      true,
    );
    assert.equal(looksLikeBackendNoProjectError(403, BACKEND_NO_PROJECT_MARKER, ""), false);
    assert.equal(looksLikeBackendNoProjectError(400, "other", "other"), false);
  });

  it("runTool rewrites the backend 400 into the skill and connect-project next step", async () => {
    await assert.rejects(
      () =>
        runTool("get-onboarding-status", {}, {
          postMcp: async () => {
            throw new TestChimpHttpError(400, "Bad Request", BACKEND_NO_PROJECT_MARKER);
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /npx skills add testchimphq\/testchimp-skills/);
        assert.match(err.message, /\/testchimp connect-project/);
        assert.match(err.message, /create-project first/);
        assert.doesNotMatch(err.message, /Send TestChimp-Project-Id/);
        return true;
      },
    );
  });

  it("runTool leaves other HTTP errors unchanged", async () => {
    await assert.rejects(
      () =>
        runTool("get-onboarding-status", {}, {
          postMcp: async () => {
            throw new TestChimpHttpError(500, "Server Error", "boom");
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof TestChimpHttpError);
        assert.equal(err.status, 500);
        return true;
      },
    );
  });
});
