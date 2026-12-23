/**
 * Picks the credential for this run, in order: an exported key or token; the stored login for the project in
 * `.testchimp/project.json`; the deprecated key in `.testchimp/creds.json` (or mcp.json).
 */

import { ingressUrlForBackend } from "../agentwatch/connect.js";
import { DEFAULT_BACKEND } from "../core/client.js";
import { applyWorkspaceCredsFallback } from "../workspace/workspaceCredsFile.js";
import { setActiveLogin } from "./activeLogin.js";
import { findProjectFile } from "./projectFile.js";
import { getAccessToken, isAllowedTarget, loginFor, type SessionDeps } from "./session.js";

export { resetActiveLoginForTests } from "./activeLogin.js";

export type Activation = { source: "env" | "login" | "creds" | "none"; path?: string };

export async function activateCredentials(
  env: NodeJS.ProcessEnv,
  cwd: string,
  warn: (message: string) => void = () => {},
  opts: SessionDeps & { credsFallback?: boolean } = {},
): Promise<Activation> {
  if (env.TESTCHIMP_API_KEY?.trim() || env.TESTCHIMP_OAUTH_TOKEN?.trim()) return { source: "env" };
  const found = findProjectFile(cwd);
  if (found) {
    const { project, path } = found;
    const backendUrl = (env.TESTCHIMP_BACKEND_URL?.trim() || project.backendUrl || DEFAULT_BACKEND).replace(/\/+$/, "");
    const record = safeLoginFor(backendUrl, opts);
    if (record) {
      // A refused login throws: never quietly carry on with a different identity.
      env.TESTCHIMP_OAUTH_TOKEN = await getAccessToken(backendUrl, opts);
      env.TESTCHIMP_PROJECT_ID = env.TESTCHIMP_PROJECT_ID?.trim() || project.projectId;
      env.TESTCHIMP_BACKEND_URL = backendUrl;
      if (!env.TESTCHIMP_INGRESS_URL?.trim()) {
        if (project.ingressUrl && !isAllowedTarget(record, project.ingressUrl)) {
          warn(`Ignoring ingressUrl in ${path}: not approved for your login`);
        }
        const ingress =
          (project.ingressUrl && isAllowedTarget(record, project.ingressUrl) ? project.ingressUrl : undefined) ??
          ingressUrlForBackend(backendUrl) ??
          record.hosts.find((host) => host !== new URL(backendUrl).origin);
        if (ingress) env.TESTCHIMP_INGRESS_URL = ingress;
      }
      setActiveLogin(backendUrl, opts);
      return { source: "login", path };
    }
  }
  if (opts.credsFallback === false) return { source: "none" };
  const used = applyWorkspaceCredsFallback(env, cwd, warn);
  if (!used) return { source: "none" };
  warn(
    `Using the project API key from ${used}. This is deprecated: run "testchimp login" and commit .testchimp/project.json instead.`,
  );
  return { source: "creds", path: used };
}

function safeLoginFor(backendUrl: string, opts: SessionDeps) {
  try {
    return loginFor(backendUrl, opts.env);
  } catch {
    return null; // not a URL
  }
}
