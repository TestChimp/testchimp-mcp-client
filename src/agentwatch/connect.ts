/**
 * `testchimp bot connect`: OAuth 2.1 (PKCE, loopback redirect) against the TestChimp authorization
 * server with the opt-in `agentwatch` scope, then one call to `/bots/get_agentwatch_credentials` to
 * fetch the user id, PAT and project API key, stored for headless AgentWatch. Nothing secret is
 * printed; the refresh token is revoked straight away because the stored credentials replace it.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  discover,
  ingressUrlForBackend,
  listenForCallback,
  openInBrowser,
  readJson,
  registerClient,
  withTimeout,
} from "@testchimp/auth";
import { saveProjectCredentials } from "./credentialsFile.js";
import type { RegistryEnv } from "../workspace/projectsRegistry.js";

export { discover, ingressUrlForBackend, openInBrowser };

export const AGENTWATCH_OAUTH_SCOPE = "testchimp agentwatch";
const DEFAULT_TIMEOUT_MS = 5 * 60_000;

export type ConnectOptions = {
  backendUrl: string;
  ingressUrl?: string;
  /** When set, the project picked on the consent page must match. */
  expectedProjectId?: string;
  /** Loopback port for the redirect; 0 picks a free one. */
  port?: number;
  timeoutMs?: number;
  /** Opens the consent URL; default launches the system browser. */
  openUrl?: (url: string) => void | Promise<void>;
  /** Progress lines (stderr in the CLI). */
  log?: (line: string) => void;
  env?: RegistryEnv;
};

export type ConnectResult = {
  projectId: string;
  userId: string;
  email?: string;
  botId?: string;
  credentialsPath: string;
};

function base64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export async function connectAgentWatch(opts: ConnectOptions): Promise<ConnectResult> {
  const log = opts.log ?? (() => undefined);
  const meta = await discover(opts.backendUrl);

  const state = base64url(randomBytes(16));
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());

  const { server, redirectUri, callback } = await listenForCallback(
    opts.port ?? 0,
    state,
    meta.issuer,
    "AgentWatch credentials are being saved. You can close this tab.",
  );
  try {
    const clientId = await registerClient(meta, redirectUri, "TestChimp CLI (AgentWatch)");
    const authorize = new URL(meta.authorizationEndpoint);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      scope: AGENTWATCH_OAUTH_SCOPE,
    }).toString();

    log(`Open this URL to approve AgentWatch access (pick the project, tick "Use this connection as my QA bot"):`);
    log(authorize.toString());
    await (opts.openUrl ?? openInBrowser)(authorize.toString());

    const { code } = await withTimeout(callback, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);

    // RFC 6749 token request / response field names.
    const tokenRes = await fetch(meta.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      }).toString(),
    });
    const tokens = await readJson(tokenRes, "OAuth token exchange");
    const accessToken = stringField(tokens, "access_token");
    const refreshToken = stringField(tokens, "refresh_token");
    if (!accessToken) throw new Error("OAuth token exchange returned no access_token");

    try {
      const granted = (stringField(tokens, "scope") ?? "").split(/\s+/);
      if (!granted.includes("agentwatch")) {
        throw new Error("This deployment did not grant the agentwatch scope; upgrade TestChimp or use TestChimp Studio sign-in");
      }

      const credsRes = await fetch(`${opts.backendUrl}/bots/get_agentwatch_credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
        body: "{}",
      });
      const creds = await readJson(credsRes, "Fetching AgentWatch credentials");
      const projectId = stringField(creds, "projectId");
      const userId = stringField(creds, "userId");
      const userAuthKey = stringField(creds, "userAuthKey");
      const projectApiKey = stringField(creds, "projectApiKey");
      if (!projectId || !userId || !userAuthKey || !projectApiKey) {
        throw new Error("AgentWatch credentials response was incomplete");
      }
      if (opts.expectedProjectId && opts.expectedProjectId !== projectId) {
        throw new Error(
          `Approved project ${projectId} does not match --project-id ${opts.expectedProjectId}; run bot connect again and pick the right project`,
        );
      }
      const email = stringField(creds, "email");
      const botId = stringField(creds, "botId");
      const credentialsPath = saveProjectCredentials(
        projectId,
        {
          userId,
          ...(email ? { email } : {}),
          userAuthKey,
          projectApiKey,
          ...(botId ? { botId } : {}),
          backendUrl: opts.backendUrl,
          ...(opts.ingressUrl ? { ingressUrl: opts.ingressUrl } : {}),
          savedAtMillis: Date.now(),
        },
        opts.env,
      );
      return { projectId, userId, ...(email ? { email } : {}), ...(botId ? { botId } : {}), credentialsPath };
    } finally {
      if (refreshToken && meta.revocationEndpoint) {
        await fetch(meta.revocationEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: refreshToken }).toString(),
        }).catch(() => undefined);
      }
    }
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
}
