/**
 * Connector onboarding copy shared by hosted server instructions, list-projects next_step,
 * get-onboarding-status, and the no-project 400 rewrite.
 *
 * Wording is static except the project name (filled in only when the user has exactly one
 * project of their own). No em dashes.
 */

export const SKILL_INSTALL_COMMAND = "npx skills add testchimphq/testchimp-skills -g -y";

/** Substring of the Aware AuthorizationInterceptor 400 when an OAuth token names no project. */
export const BACKEND_NO_PROJECT_MARKER =
  "Send TestChimp-Project-Id (MCP projectId) or TestChimp-Api-Key so TestChimp knows which project to use.";

const SAMPLE_PROJECT_NAME = ".DemoProject";

export function connectProjectCommand(projectName?: string): string {
  const name = projectName?.trim();
  return name ? `/testchimp connect-project "${name}"` : "/testchimp connect-project";
}

/**
 * The two setup steps: install the TestChimp skill, then /testchimp connect-project.
 * Chat apps have no repo: setup continues in a coding agent in the repo.
 */
export function skillThenConnectGuidance(projectName?: string): string {
  const connect = connectProjectCommand(projectName);
  const thenConnect = projectName?.trim()
    ? `Then run ${connect}.`
    : `Then run ${connect} (the project name is optional; without it the skill lists projects and shows a picker).`;
  return (
    "If the TestChimp skill is not among your available skills, in a coding agent offer to run `" +
    SKILL_INSTALL_COMMAND +
    "` and run it once they agree. In a chat app with no repo, ask the user to continue setup in a coding " +
    "agent in the repo: install the skill there, then run /testchimp connect-project. " +
    thenConnect
  );
}

export function noOwnProjectGuidance(): string {
  return (
    "This account has no project of its own yet. Confirm a project name with the user and call create-project " +
    "first; never create a project they did not ask for. Once the project exists: " +
    skillThenConnectGuidance()
  );
}

/** list-projects next_step: name filled in only when there is exactly one own (non-sample) project. */
export function listProjectsNextStep(ownProjectNames: string[]): string {
  if (ownProjectNames.length === 0) return noOwnProjectGuidance();
  const name = ownProjectNames.length === 1 ? ownProjectNames[0] : undefined;
  return (
    "Before project-scoped work, if this repo has no .testchimp/project.json (older repos still use " +
    ".testchimp/creds.json): " +
    skillThenConnectGuidance(name)
  );
}

/**
 * 400 when a project-scoped tool is called with no project. Static: we do not know whether they
 * already have a project, so both paths are in the same message.
 */
export function noProjectBoundGuidance(): string {
  return (
    "This tool needs a TestChimp project bound to this repo (.testchimp/project.json). " +
    skillThenConnectGuidance() +
    " If the account has no project of its own, confirm a name with the user and call create-project first; " +
    "never create a project they did not ask for."
  );
}

export function isOwnProject(project: { isDemo?: unknown; projectName?: unknown }): boolean {
  if (project.isDemo === true) return false;
  const name = typeof project.projectName === "string" ? project.projectName.trim() : "";
  return name !== "" && name !== SAMPLE_PROJECT_NAME;
}

export function ownProjectNamesFromListPayload(payload: unknown): string[] | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const projects = (payload as { projects?: unknown }).projects;
  if (!Array.isArray(projects)) return undefined;
  const names: string[] = [];
  for (const item of projects) {
    if (!item || typeof item !== "object") continue;
    const project = item as { isDemo?: unknown; projectName?: unknown };
    if (!isOwnProject(project)) continue;
    names.push(String(project.projectName).trim());
  }
  return names;
}

/** Overwrite list-projects next_step from the project list. Leaves the payload unchanged if it is not JSON. */
export function applyListProjectsNextStep(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  const names = ownProjectNamesFromListPayload(parsed);
  if (names === undefined || !parsed || typeof parsed !== "object") return raw;
  const next = listProjectsNextStep(names);
  const out = { ...(parsed as Record<string, unknown>), next_step: next };
  if ("nextStep" in out) out.nextStep = next;
  return JSON.stringify(out);
}

function isConnectProjectCommand(value: unknown): boolean {
  return typeof value === "string" && /\/testchimp\s+connect-project/i.test(value);
}

function onboardingNeedsConnectGuidance(payload: Record<string, unknown>): boolean {
  if (isConnectProjectCommand(payload.nextStepCommand) || isConnectProjectCommand(payload.next_step_command)) {
    return true;
  }
  const groups = [payload.steps, payload.followUps, payload.follow_ups];
  for (const group of groups) {
    if (!Array.isArray(group)) continue;
    for (const step of group) {
      if (!step || typeof step !== "object") continue;
      const s = step as { command?: unknown; state?: unknown };
      if (!isConnectProjectCommand(s.command)) continue;
      const state = typeof s.state === "string" ? s.state.toUpperCase() : "";
      if (state.includes("TODO") || state === "") return true;
    }
  }
  return false;
}

/**
 * When get-onboarding-status says the next thing is connect-project (agent not connected),
 * attach the same skill + connect-project next_step.
 */
export function applyOnboardingNextStep(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
  const payload = parsed as Record<string, unknown>;
  if (!onboardingNeedsConnectGuidance(payload)) return raw;
  const projectName =
    typeof payload.projectName === "string"
      ? payload.projectName
      : typeof payload.project_name === "string"
        ? payload.project_name
        : undefined;
  const next = skillThenConnectGuidance(projectName);
  return JSON.stringify({ ...payload, next_step: next });
}

export function looksLikeBackendNoProjectError(status: number, body: string, message: string): boolean {
  if (status !== 400) return false;
  const haystack = `${body}\n${message}`;
  return haystack.includes("Send TestChimp-Project-Id") || haystack.includes(BACKEND_NO_PROJECT_MARKER);
}

/** Binding rules that stay at the end of hosted initialize instructions. */
const BINDING_RULES =
  "Project binding on every tool: prefer projectId from the repo's .testchimp/project.json (older repos: " +
  "creds.json); it is not a secret. Pass projectId on every call when working in a repo. Use projectApiKey " +
  "only when you must look up a repo's projectId via get-project-credentials (key present, no projectId), or " +
  "when a QA bot requires the key on every call except get-bot-credentials, get-project-credentials and " +
  "get-bot-compat. Prefer projectId over projectApiKey. Never print the key. QA bots also pass botId from " +
  "their stored TestChimp binding.";

/** Sent to hosted clients (chat apps and coding agents) on initialize. */
export const HOSTED_SERVER_INSTRUCTIONS =
  "When starting work with TestChimp, call list-projects and follow its next_step if it has one. Before " +
  "project-scoped work, if this repo has no .testchimp/project.json (older repos still use .testchimp/creds.json), " +
  "make sure the TestChimp skill is installed and then run /testchimp connect-project. If the skill is missing: " +
  "in a coding agent, offer to run `" +
  SKILL_INSTALL_COMMAND +
  "` and run it once they agree; in a chat app with no repo, ask the user to continue setup in a coding agent " +
  "in the repo (install the skill there, then run /testchimp connect-project). /testchimp connect-project takes " +
  "an optional project name; without it the skill lists projects and shows a picker. An account with no project " +
  "of its own (none, or only the sample project: isDemo, named .DemoProject): confirm a project name with the " +
  "user and use create-project first; never create a project they did not ask for. Then install the skill if " +
  "needed and run /testchimp connect-project. " +
  BINDING_RULES;
