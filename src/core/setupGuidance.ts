/**
 * Connector onboarding copy shared by hosted server instructions, list-projects next_step,
 * create-project nextStep, get-onboarding-status, and the no-project 400 rewrite.
 *
 * Wording is static except the project name and projectId. No em dashes.
 */

export const SKILL_INSTALL_COMMAND = "npx skills add testchimphq/testchimp-skills -g -y";

/** Substring of the Aware AuthorizationInterceptor 400 when an OAuth token names no project. */
export const BACKEND_NO_PROJECT_MARKER =
  "Send TestChimp-Project-Id (MCP projectId) or TestChimp-Api-Key so TestChimp knows which project to use.";

const SAMPLE_PROJECT_NAME = ".DemoProject";

export interface OwnProject {
  projectId: string;
  projectName: string;
}

export function connectProjectCommand(projectName?: string): string {
  const name = projectName?.trim();
  return name ? `/testchimp connect-project "${name}"` : "/testchimp connect-project";
}

/** Skill file schema: 2-space JSON, trailing newline, schemaVersion 1. */
export function projectJsonContents(projectId?: string): string {
  const id = projectId?.trim() || "<id>";
  return `{"schemaVersion": 1, "projectId": "${id}"}`;
}

export function skillJustInstalledGuidance(): string {
  return (
    "If you just installed the TestChimp skill and it is not yet among your available skills, tell the user " +
    "to restart Claude Code (or reload skills) and paste the same request again."
  );
}

/**
 * Chat-only (ChatGPT, Codex in an empty folder): pass projectId; do not write the repo file.
 * Repo workflow guidance is unchanged and lives in bindWithoutSkillGuidance / skillThenConnectGuidance.
 */
export const CHAT_ONLY_PROJECT_ID_GUIDANCE =
  "In a chat-only context (ChatGPT, Codex in an empty folder, or any session with no repository), " +
  "pass projectId from list-projects on every project-scoped tool call and proceed. Do not write " +
  ".testchimp/project.json and do not refuse tools: that file is only for repository workflows.";

/**
 * Bind the repo without the skill: write project.json, commit, get-eaas-config.
 * Never CLI or testchimp login (MCP is already authenticated). Repo workflows only.
 */
export function bindWithoutSkillGuidance(projectId?: string): string {
  const id = projectId?.trim();
  const json = projectJsonContents(id);
  const verify = id
    ? `Then call get-eaas-config with projectId "${id}".`
    : "Then call get-eaas-config with that projectId.";
  return (
    "If you must proceed without the skill in a repository, write .testchimp/project.json at the repo root as 2-space JSON " +
    `with a trailing newline ${json}. Tell the user to commit it. ${verify} ` +
    "Do not use the CLI or testchimp login; MCP is already authenticated."
  );
}

/**
 * Skill install, connect-project, restart if the skill is not loaded, else bind without it.
 * Chat-only sessions pass projectId and skip the repo file; repository workflows still bind.
 */
export function skillThenConnectGuidance(projectName?: string, projectId?: string): string {
  const connect = connectProjectCommand(projectName);
  const thenConnect = projectName?.trim()
    ? `If the skill is available, run ${connect}.`
    : `If the skill is available, run ${connect} (the project name is optional; without it the skill lists projects and shows a picker).`;
  return (
    "If the TestChimp skill is not among your available skills, in a coding agent offer to run `" +
    SKILL_INSTALL_COMMAND +
    "` and run it once they agree. " +
    CHAT_ONLY_PROJECT_ID_GUIDANCE +
    " " +
    thenConnect +
    " " +
    skillJustInstalledGuidance() +
    " " +
    bindWithoutSkillGuidance(projectId)
  );
}

export function noOwnProjectGuidance(): string {
  return (
    "This account has no project of its own yet. Confirm a project name with the user and call create-project " +
    "first; never create a project they did not ask for. Once the project exists: " +
    skillThenConnectGuidance()
  );
}

/** list-projects next_step: name and id filled in only when there is exactly one own (non-sample) project. */
export function listProjectsNextStep(ownProjects: OwnProject[]): string {
  if (ownProjects.length === 0) return noOwnProjectGuidance();
  const only = ownProjects.length === 1 ? ownProjects[0] : undefined;
  const chatId = only?.projectId
    ? ` When this list has one own project, use projectId "${only.projectId}".`
    : " When this list has several own projects, pick the matching projectId (confirm the name if needed).";
  return (
    CHAT_ONLY_PROJECT_ID_GUIDANCE +
    chatId +
    " Before project-scoped work in a repository, if this repo has no .testchimp/project.json (older repos still use " +
    ".testchimp/creds.json): " +
    skillThenConnectGuidance(only?.projectName, only?.projectId)
  );
}

/** create-project nextStep after a project exists (id/name filled when the response has them). */
export function createProjectNextStep(projectId?: string, projectName?: string): string {
  return (
    `${CHAT_ONLY_PROJECT_ID_GUIDANCE} ` +
    `If the TestChimp skill is available, run ${connectProjectCommand(projectName)}. ` +
    `${skillJustInstalledGuidance()} ${bindWithoutSkillGuidance(projectId)}`
  );
}

/**
 * 400 when a project-scoped tool is called with no project. Static: we do not know whether they
 * already have a project, so both paths are in the same message.
 */
export function noProjectBoundGuidance(): string {
  return (
    "This tool needs a TestChimp projectId. " +
    CHAT_ONLY_PROJECT_ID_GUIDANCE +
    " In a repository, bind via .testchimp/project.json. " +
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

export function ownProjectsFromListPayload(payload: unknown): OwnProject[] | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const projects = (payload as { projects?: unknown }).projects;
  if (!Array.isArray(projects)) return undefined;
  const own: OwnProject[] = [];
  for (const item of projects) {
    if (!item || typeof item !== "object") continue;
    const project = item as { isDemo?: unknown; projectName?: unknown; projectId?: unknown };
    if (!isOwnProject(project)) continue;
    own.push({
      projectName: String(project.projectName).trim(),
      projectId: typeof project.projectId === "string" ? project.projectId.trim() : "",
    });
  }
  return own;
}

/** Overwrite list-projects next_step from the project list. Leaves the payload unchanged if it is not JSON. */
export function applyListProjectsNextStep(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  const own = ownProjectsFromListPayload(parsed);
  if (own === undefined || !parsed || typeof parsed !== "object") return raw;
  const next = listProjectsNextStep(own);
  const out = { ...(parsed as Record<string, unknown>), next_step: next };
  if ("nextStep" in out) out.nextStep = next;
  return JSON.stringify(out);
}

function stringField(payload: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/** Overwrite create-project nextStep with bind-without-skill guidance when a project id is known. */
export function applyCreateProjectNextStep(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
  const payload = parsed as Record<string, unknown>;
  const projectId = stringField(payload, "projectId", "project_id");
  const projectName = stringField(payload, "projectName", "project_name");
  const next = createProjectNextStep(projectId, projectName);
  return JSON.stringify({ ...payload, nextStep: next, next_step: next });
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
  const projectName = stringField(payload, "projectName", "project_name");
  const projectId = stringField(payload, "projectId", "project_id");
  const next = skillThenConnectGuidance(projectName, projectId);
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
  "creds.json); it is not a secret. Pass projectId on every call when working in a repo. In chat-only with no " +
  "repository, pass projectId from list-projects; do not write the repo file. Use projectApiKey " +
  "only when you must look up a repo's projectId via get-project-credentials (key present, no projectId), or " +
  "when a QA bot requires the key on every call except get-bot-credentials, get-project-credentials and " +
  "get-bot-compat. Prefer projectId over projectApiKey. Never print the key. QA bots also pass botId from " +
  "their stored TestChimp binding.";

/** Sent to hosted clients (chat apps and coding agents) on initialize. */
export const HOSTED_SERVER_INSTRUCTIONS =
  "When starting work with TestChimp, call list-projects and follow its next_step if it has one. " +
  CHAT_ONLY_PROJECT_ID_GUIDANCE +
  " Before project-scoped work in a repository, if this repo has no .testchimp/project.json (older repos still use .testchimp/creds.json): " +
  "install the TestChimp skill if missing (`" +
  SKILL_INSTALL_COMMAND +
  "` in a coding agent once they agree), " +
  "then run /testchimp connect-project (name optional; without it the skill lists projects and shows a picker). " +
  skillJustInstalledGuidance() +
  " " +
  bindWithoutSkillGuidance() +
  " An account with no project of its own (none, or only the sample project: isDemo, named .DemoProject): " +
  "confirm a project name with the user and use create-project first; never create a project they did not ask for. " +
  "Then bind the repo as above. " +
  BINDING_RULES;
