/** The stored login this process is using, if any: keeps its token fresh and confines it to approved hosts. */

import { getAccessToken, isAllowedTarget, loginFor, LoginRequiredError, type SessionDeps } from "@testchimp/auth";

let active: { backendUrl: string; deps: SessionDeps } | null = null;

export function setActiveLogin(backendUrl: string, deps: SessionDeps): void {
  active = { backendUrl, deps };
}

export function hasActiveLogin(): boolean {
  return active !== null;
}

export function resetActiveLoginForTests(): void {
  active = null;
}

/** Call before each request: refreshes an expiring token and refuses hosts the user did not approve. */
export async function refreshActiveLogin(targetUrl: string): Promise<void> {
  if (!active) return;
  const record = loginFor(active.backendUrl, active.deps.env);
  if (!record) throw new LoginRequiredError(active.backendUrl);
  if (!isAllowedTarget(record, targetUrl)) {
    throw new Error(
      `${new URL(targetUrl).origin} is not approved for your TestChimp login. If it is your ingress, run: testchimp login --ingress-url ${new URL(targetUrl).origin}`,
    );
  }
  process.env.TESTCHIMP_OAUTH_TOKEN = await getAccessToken(active.backendUrl, active.deps);
}
