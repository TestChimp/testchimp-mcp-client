/** `testchimp login` / `logout` and the access token every logged-in request uses (refreshed as needed). */

import { createHash, randomBytes } from "node:crypto";
import { discover, ingressUrlForBackend, listenForCallback, readJson, registerClient, withTimeout } from "../agentwatch/connect.js";
import type { RegistryEnv } from "../workspace/projectsRegistry.js";
import { openInBrowser } from "./openBrowser.js";
import { loadKeyring, readLogins, withAuthLock, writeLogins, type Keyring, type LoginRecord } from "./tokenStore.js";

export const LOGIN_SCOPE = "testchimp";
const REFRESH_MARGIN_MS = 60_000;
const LOGIN_TIMEOUT_MS = 5 * 60_000;

export type SessionDeps = {
  env?: RegistryEnv;
  /** Undefined: load the OS credential store. Null: file only. */
  keyring?: Keyring | null;
  now?: () => number;
};

export class LoginRequiredError extends Error {
  constructor(backendUrl: string) {
    super(`Not logged in to ${new URL(backendUrl).origin}. Run: testchimp login --backend ${new URL(backendUrl).origin}`);
    this.name = "LoginRequiredError";
  }
}

async function resolveKeyring(deps: SessionDeps): Promise<Keyring | null> {
  return deps.keyring !== undefined ? deps.keyring : loadKeyring();
}

function tokenFields(body: Record<string, unknown>, now: number) {
  const accessToken = typeof body.access_token === "string" ? body.access_token : "";
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : "";
  if (!accessToken || !refreshToken) throw new Error("OAuth token response was incomplete");
  const ttl = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 900;
  return { accessToken, refreshToken, expiresAtMs: now + ttl * 1000 };
}

function storeRefreshToken(origin: string, record: LoginRecord, token: string, keyring: Keyring | null): LoginRecord {
  if (keyring) {
    try {
      keyring.set(origin, token);
      const { refreshToken: _drop, ...rest } = record;
      return { ...rest, refreshTokenStore: "keychain" };
    } catch {
      /* credential store refused: keep it in the private file */
    }
  }
  return { ...record, refreshToken: token, refreshTokenStore: "file" };
}

export type LoginOptions = SessionDeps & {
  backendUrl: string;
  ingressUrl?: string;
  /** Loopback port for the redirect (use with `ssh -L`); 0 picks a free one. */
  port?: number;
  /** Only print the URL. */
  noBrowser?: boolean;
  openUrl?: (url: string) => void | Promise<void>;
  log?: (line: string) => void;
  timeoutMs?: number;
};

export async function login(opts: LoginOptions): Promise<{ origin: string; store: "keychain" | "file" }> {
  const env = opts.env ?? {};
  const log = opts.log ?? (() => undefined);
  const now = opts.now ?? Date.now;
  const backendUrl = opts.backendUrl.replace(/\/+$/, "");
  const origin = new URL(backendUrl).origin;
  const meta = await discover(backendUrl);

  const state = randomBytes(16).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const { server, redirectUri, callback } = await listenForCallback(opts.port ?? 0, state, meta.issuer);
  try {
    // Deployments with a pre-registered CLI client advertise it; older ones need dynamic registration.
    const clientId = meta.cliClientId ?? (await registerClient(meta, redirectUri));
    const authorize = new URL(meta.authorizationEndpoint);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      scope: LOGIN_SCOPE,
    }).toString();
    log(`Open this URL to log in to TestChimp:`);
    log(authorize.toString());
    if (!opts.noBrowser) await (opts.openUrl ?? openInBrowser)(authorize.toString());

    const { code } = await withTimeout(callback, opts.timeoutMs ?? LOGIN_TIMEOUT_MS);
    const res = await fetch(meta.tokenEndpoint, {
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
    const tokens = tokenFields(await readJson(res, "OAuth token exchange"), now());
    const ingress = opts.ingressUrl ?? ingressUrlForBackend(backendUrl);
    const keyring = await resolveKeyring(opts);
    const record = storeRefreshToken(
      origin,
      {
        clientId,
        tokenEndpoint: meta.tokenEndpoint,
        ...(meta.revocationEndpoint ? { revocationEndpoint: meta.revocationEndpoint } : {}),
        accessToken: tokens.accessToken,
        expiresAtMs: tokens.expiresAtMs,
        refreshTokenStore: "file",
        hosts: [...new Set([origin, ...(ingress ? [new URL(ingress).origin] : [])])],
      },
      tokens.refreshToken,
      keyring,
    );
    await withAuthLock(env, async () => writeLogins({ ...readLogins(env), [origin]: record }, env));
    return { origin, store: record.refreshTokenStore };
  } finally {
    server.close();
  }
}

export function loginFor(backendUrl: string, env: RegistryEnv = {}): LoginRecord | null {
  return readLogins(env)[new URL(backendUrl).origin] ?? null;
}

/** Whether this login's token may be sent to `targetUrl`: only origins the user approved at login. */
export function isAllowedTarget(record: LoginRecord, targetUrl: string): boolean {
  try {
    return record.hosts.includes(new URL(targetUrl).origin);
  } catch {
    return false;
  }
}

/** A token valid for at least a minute. Throws {@link LoginRequiredError} when the user must log in again. */
export async function getAccessToken(backendUrl: string, deps: SessionDeps = {}): Promise<string> {
  const env = deps.env ?? {};
  const now = deps.now ?? Date.now;
  const origin = new URL(backendUrl).origin;
  const fresh = (r: LoginRecord) => r.expiresAtMs - now() > REFRESH_MARGIN_MS;
  const current = readLogins(env)[origin];
  if (!current) throw new LoginRequiredError(backendUrl);
  if (fresh(current)) return current.accessToken;

  return withAuthLock(env, async () => {
    const logins = readLogins(env);
    const record = logins[origin];
    if (!record) throw new LoginRequiredError(backendUrl);
    if (fresh(record)) return record.accessToken; // another process refreshed while we waited
    const keyring = record.refreshTokenStore === "keychain" ? await resolveKeyring(deps) : null;
    const refreshToken = record.refreshTokenStore === "keychain" ? keyring?.get(origin) : record.refreshToken;
    if (!refreshToken) throw new LoginRequiredError(backendUrl);
    const res = await fetch(record.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: record.clientId,
      }).toString(),
    });
    if (res.status === 400 || res.status === 401) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (body.error === "invalid_grant") {
        delete logins[origin];
        writeLogins(logins, env);
        throw new LoginRequiredError(backendUrl);
      }
      throw new Error(`Refreshing your TestChimp login failed (${res.status}${body.error ? ` ${body.error}` : ""})`);
    }
    const tokens = tokenFields(await readJson(res, "Refreshing your TestChimp login"), now());
    logins[origin] = storeRefreshToken(
      origin,
      { ...record, accessToken: tokens.accessToken, expiresAtMs: tokens.expiresAtMs },
      tokens.refreshToken,
      keyring,
    );
    writeLogins(logins, env);
    return tokens.accessToken;
  });
}

/** Revokes the refresh token (best effort) and forgets the login. False when there was none. */
export async function logout(backendUrl: string, deps: SessionDeps = {}): Promise<boolean> {
  const env = deps.env ?? {};
  const origin = new URL(backendUrl).origin;
  const record = readLogins(env)[origin];
  if (!record) return false;
  const keyring = record.refreshTokenStore === "keychain" ? await resolveKeyring(deps) : null;
  const token = record.refreshTokenStore === "keychain" ? keyring?.get(origin) : record.refreshToken;
  if (token && record.revocationEndpoint) {
    await fetch(record.revocationEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token, client_id: record.clientId }).toString(),
    }).catch(() => undefined);
  }
  try {
    keyring?.delete(origin);
  } catch {
    /* already gone */
  }
  await withAuthLock(env, async () => {
    const logins = readLogins(env);
    delete logins[origin];
    writeLogins(logins, env);
  });
  return true;
}
