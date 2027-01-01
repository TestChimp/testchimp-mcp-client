import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { TestChimpHttpError } from "./client.js";
import {
  applyCreateProjectNextStep,
  applyListProjectsNextStep,
  applyOnboardingNextStep,
  BACKEND_NO_PROJECT_MARKER,
  bindWithoutSkillGuidance,
  CHAT_ONLY_PROJECT_ID_GUIDANCE,
  createProjectNextStep,
  HOSTED_SERVER_INSTRUCTIONS,
  listProjectsNextStep,
  looksLikeBackendNoProjectError,
  noOwnProjectGuidance,
  noProjectBoundGuidance,
  projectJsonContents,
  SKILL_INSTALL_COMMAND,
  skillJustInstalledGuidance,
  skillThenConnectGuidance,
} from "./setupGuidance.js";
import { runTool } from "./tools.js";

const allCopy = () => [
  HOSTED_SERVER_INSTRUCTIONS,
  CHAT_ONLY_PROJECT_ID_GUIDANCE,
  skillThenConnectGuidance(),
  skillThenConnectGuidance("Shop", "p1"),
  noOwnProjectGuidance(),
  noProjectBoundGuidance(),
  bindWithoutSkillGuidance(),
  bindWithoutSkillGuidance("p1"),
  skillJustInstalledGuidance(),
  createProjectNextStep("p1", "Shop"),
  listProjectsNextStep([]),
  listProjectsNextStep([{ projectId: "p1", projectName: "Shop" }]),
  listProjectsNextStep([
    { projectId: "p1", projectName: "Shop" },
    { projectId: "p2", projectName: "Other" },
  ]),
];

describe("setup guidance copy", () => {
  it("has no em dashes in user-facing strings", () => {
    for (const text of allCopy()) {
      assert.equal(text.includes("\u2014"), false, text);
      assert.equal(text.includes("\u2013"), false, text);
    }
  });

  it("hosted instructions cover skill, restart, and bind without the skill", () => {
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /call list-projects and follow its next_step/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, new RegExp(SKILL_INSTALL_COMMAND.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /\/testchimp connect-project/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /chat-only context/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /empty folder/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /Do not write \.testchimp\/project\.json/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /only for repository workflows/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /coding agent once they agree/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /If you must proceed without the skill in a repository/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /create-project first/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /never create a project they did not ask for/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /restart Claude Code \(or reload skills\)/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /paste the same request again/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /schemaVersion": 1/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /get-eaas-config/);
    assert.match(HOSTED_SERVER_INSTRUCTIONS, /Do not use the CLI or testchimp login/);
    assert.doesNotMatch(HOSTED_SERVER_INSTRUCTIONS, /preferably[\s\S]*web app/);
    assert.doesNotMatch(HOSTED_SERVER_INSTRUCTIONS, /finish setup in the TestChimp web app/);
    assert.doesNotMatch(HOSTED_SERVER_INSTRUCTIONS, /continue in a coding agent in the repo/);
    assert.doesNotMatch(HOSTED_SERVER_INSTRUCTIONS, /ask the user to continue setup in a coding/);
  });

  it("fills the project name and id only when there is exactly one own project", () => {
    const none = listProjectsNextStep([]);
    assert.match(none, /no project of its own/);
    assert.match(none, /create-project first/);
    assert.doesNotMatch(none, /connect-project "/);
    assert.match(none, /"projectId": "<id>"/);

    const one = listProjectsNextStep([{ projectId: "p1", projectName: "Shop" }]);
    assert.match(one, /\/testchimp connect-project "Shop"/);
    assert.match(one, /"projectId": "p1"/);
    assert.match(one, /use projectId "p1"/);
    assert.match(one, /chat-only context/);
    assert.match(one, /Do not write \.testchimp\/project\.json/);
    assert.match(one, /only for repository workflows/);
    assert.match(one, /get-eaas-config with projectId "p1"/);
    assert.match(one, /If you must proceed without the skill in a repository/);
    assert.doesNotMatch(one, /no project of its own/);
    assert.doesNotMatch(one, /ask the user to continue setup in a coding/);

    const many = listProjectsNextStep([
      { projectId: "p1", projectName: "Shop" },
      { projectId: "p2", projectName: "Other" },
    ]);
    assert.match(many, /\/testchimp connect-project \(the project name is optional/);
    assert.doesNotMatch(many, /connect-project "/);
    assert.match(many, /"projectId": "<id>"/);
    assert.match(many, /several own projects, pick the matching projectId/);
    assert.match(many, /chat-only context/);
  });

  it("chat-only guidance tells the agent to pass projectId and skip the repo file", () => {
    assert.match(CHAT_ONLY_PROJECT_ID_GUIDANCE, /ChatGPT/);
    assert.match(CHAT_ONLY_PROJECT_ID_GUIDANCE, /empty folder/);
    assert.match(CHAT_ONLY_PROJECT_ID_GUIDANCE, /pass projectId from list-projects/);
    assert.match(CHAT_ONLY_PROJECT_ID_GUIDANCE, /do not refuse tools/);
    assert.match(CHAT_ONLY_PROJECT_ID_GUIDANCE, /only for repository workflows/);
    assert.match(noProjectBoundGuidance(), /This tool needs a TestChimp projectId/);
    assert.match(noProjectBoundGuidance(), /In a repository, bind via \.testchimp\/project\.json/);
    assert.match(skillThenConnectGuidance(), /chat-only context/);
    assert.match(skillThenConnectGuidance(), /If you must proceed without the skill in a repository/);
  });

  it("project.json matches the skill schema", () => {
    assert.equal(projectJsonContents("abc"), '{"schemaVersion": 1, "projectId": "abc"}');
    assert.equal(projectJsonContents(), '{"schemaVersion": 1, "projectId": "<id>"}');
  });

  it("bind-without-skill path never sends Claude to the CLI", () => {
    const text = bindWithoutSkillGuidance("p1");
    assert.match(text, /Do not use the CLI or testchimp login/);
    assert.doesNotMatch(text, /@testchimp\/cli/);
    assert.doesNotMatch(text, /run testchimp login/);
    assert.match(text, /get-eaas-config with projectId "p1"/);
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
    assert.match(parsed.next_step, /"projectId": "p1"/);
    assert.match(parsed.next_step, /use projectId "p1"/);
    assert.match(parsed.next_step, /chat-only context/);
    assert.match(parsed.next_step, /Do not write \.testchimp\/project\.json/);
    assert.match(parsed.next_step, /restart Claude Code/);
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

describe("applyCreateProjectNextStep", () => {
  it("overwrites backend nextStep with bind guidance and the new project id", () => {
    const raw = JSON.stringify({
      projectId: "p-new",
      projectName: "Shop",
      workspaceUrl: "https://prod.testchimp.io/",
      created: true,
      nextStep: "continue /testchimp connect-project",
    });
    const parsed = JSON.parse(applyCreateProjectNextStep(raw)) as {
      nextStep: string;
      next_step: string;
      projectId: string;
      created: boolean;
    };
    assert.equal(parsed.projectId, "p-new");
    assert.equal(parsed.created, true);
    assert.match(parsed.nextStep, /\/testchimp connect-project "Shop"/);
    assert.match(parsed.nextStep, /"projectId": "p-new"/);
    assert.match(parsed.nextStep, /chat-only context/);
    assert.match(parsed.nextStep, /Do not write \.testchimp\/project\.json/);
    assert.match(parsed.nextStep, /get-eaas-config with projectId "p-new"/);
    assert.match(parsed.nextStep, /restart Claude Code \(or reload skills\)/);
    assert.match(parsed.nextStep, /Do not use the CLI or testchimp login/);
    assert.doesNotMatch(parsed.nextStep, /@testchimp\/cli/);
    assert.equal(parsed.next_step, parsed.nextStep);
  });

  it("leaves non-JSON unchanged", () => {
    assert.equal(applyCreateProjectNextStep("not-json"), "not-json");
  });
});

describe("applyOnboardingNextStep", () => {
  it("adds next_step when nextStepCommand is connect-project", () => {
    const parsed = JSON.parse(
      applyOnboardingNextStep(
        JSON.stringify({
          nextStepCommand: "/testchimp connect-project",
          projectName: "Shop",
          projectId: "p1",
          visible: true,
        }),
      ),
    ) as { next_step: string; nextStepCommand: string };
    assert.equal(parsed.nextStepCommand, "/testchimp connect-project");
    assert.match(parsed.next_step, /\/testchimp connect-project "Shop"/);
    assert.match(parsed.next_step, /"projectId": "p1"/);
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
        assert.match(err.message, /restart Claude Code/);
        assert.match(err.message, /chat-only context/);
        assert.match(err.message, /This tool needs a TestChimp projectId/);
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
