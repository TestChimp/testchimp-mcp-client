/** `testchimp login`, `logout` and `whoami`. None of them prints a token. */

import { DEFAULT_BACKEND } from "../core/client.js";
import { findProjectFile } from "./projectFile.js";
import { login, loginFor, logout, type SessionDeps } from "./session.js";

export type AuthCommandContext = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** --backend */
  backend?: string;
  deps?: SessionDeps;
};

function backendFor(ctx: AuthCommandContext): string {
  const url =
    ctx.backend || ctx.env.TESTCHIMP_BACKEND_URL?.trim() || findProjectFile(ctx.cwd)?.project.backendUrl || DEFAULT_BACKEND;
  return new URL(url).origin;
}

export async function runLogin(
  ctx: AuthCommandContext & {
    ingressUrl?: string;
    port?: number;
    noBrowser?: boolean;
    openUrl?: (url: string) => void | Promise<void>;
  },
): Promise<void> {
  const origin = backendFor(ctx);
  ctx.log(`Logging in to ${origin}`);
  // The ingress host comes only from the user, never from the repository: it will receive the token.
  const ingressUrl = ctx.ingressUrl ?? ctx.env.TESTCHIMP_INGRESS_URL?.trim();
  const { store } = await login({
    ...ctx.deps,
    backendUrl: origin,
    ...(ingressUrl ? { ingressUrl } : {}),
    ...(ctx.port !== undefined ? { port: ctx.port } : {}),
    ...(ctx.noBrowser ? { noBrowser: true } : {}),
    ...(ctx.openUrl ? { openUrl: ctx.openUrl } : {}),
    log: ctx.log,
  });
  ctx.log(`Logged in. The login is kept in ${store === "keychain" ? "your OS credential store" : "a file only you can read"}.`);
}

/** True when logged in to the server this folder uses. */
export function runWhoami(ctx: AuthCommandContext): boolean {
  const origin = backendFor(ctx);
  const project = findProjectFile(ctx.cwd)?.project.projectId;
  const record = loginFor(origin, ctx.deps?.env);
  ctx.log(record ? `Logged in to ${origin}` : `Not logged in to ${origin}. Run: testchimp login`);
  if (project) ctx.log(`Project: ${project} (.testchimp/project.json)`);
  if (ctx.env.TESTCHIMP_API_KEY?.trim()) ctx.log("TESTCHIMP_API_KEY is set and takes priority over the login.");
  return record !== null;
}

export async function runLogout(ctx: AuthCommandContext): Promise<void> {
  const origin = backendFor(ctx);
  ctx.log((await logout(origin, ctx.deps)) ? `Logged out of ${origin}` : `Not logged in to ${origin}`);
}
