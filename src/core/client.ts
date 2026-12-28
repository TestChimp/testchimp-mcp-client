/** HTTP client for TestChimp MCP proxy APIs. */

import { hasActiveLogin, refreshActiveLogin } from "../auth/activeLogin.js";
import { AsyncLocalStorage } from "node:async_hooks";

export const DEFAULT_BACKEND = "https://featureservice.testchimp.io";
export const DEFAULT_INGRESS = "https://ingress.testchimp.io";

function isTestChimpSaasFeatureservice(hostname: string): boolean {
  return hostname === "featureservice.testchimp.io"
    || /^featureservice-[a-z0-9-]+\.testchimp\.io$/i.test(hostname);
}

function isTestChimpSaasIngress(hostname: string): boolean {
  return hostname === "ingress.testchimp.io"
    || /^ingress-[a-z0-9-]+\.testchimp\.io$/i.test(hostname);
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1";
}

export function getBackendUrl(): string {
  const raw = process.env.TESTCHIMP_BACKEND_URL?.trim();
  if (!raw) return DEFAULT_BACKEND;

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `TESTCHIMP_BACKEND_URL must be an absolute http(s) URL; received ${JSON.stringify(raw)}`
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `TESTCHIMP_BACKEND_URL must use http or https; received ${parsed.protocol}`
    );
  }
  if (parsed.protocol === "http:" && isTestChimpSaasFeatureservice(parsed.hostname)) {
    throw new Error(
      `TESTCHIMP_BACKEND_URL must use https for TestChimp SaaS; change it to https://${parsed.host}`
    );
  }
  return raw.replace(/\/+$/, "");
}

let warnedLoopbackIngress = false;

/** The backend address when it is on this machine: then ingress must not default to the real service. */
function loopbackBackendUrl(): string | undefined {
  if (!process.env.TESTCHIMP_BACKEND_URL?.trim()) return undefined;
  const backend = getBackendUrl();
  const host = new URL(backend).hostname;
  return host === "localhost" || host === "[::1]" || /^127(\.\d+){3}$/.test(host) ? backend : undefined;
}

export function getIngressUrl(): string {
  const raw = process.env.TESTCHIMP_INGRESS_URL?.trim();
  if (!raw) {
    const loopback = loopbackBackendUrl();
    if (!loopback) return DEFAULT_INGRESS;
    if (!warnedLoopbackIngress) {
      warnedLoopbackIngress = true;
      console.error(`TESTCHIMP_INGRESS_URL is not set and TESTCHIMP_BACKEND_URL is on this machine: sending ingress calls to ${loopback}.`);
    }
    return loopback;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `TESTCHIMP_INGRESS_URL must be an absolute http(s) URL; received ${JSON.stringify(raw)}`
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`TESTCHIMP_INGRESS_URL must use http or https; received ${parsed.protocol}`);
  }
  if (parsed.protocol === "http:" && isTestChimpSaasIngress(parsed.hostname)) {
    throw new Error(
      `TESTCHIMP_INGRESS_URL must use https for TestChimp SaaS; change it to https://${parsed.host}`
    );
  }
  return raw.replace(/\/+$/, "");
}

/**
 * Validate an explicit absolute ingress URL (e.g. webhook `ackUrl`). Credentials are attached, so only
 * https (or http on loopback) to the configured ingress host or a TestChimp SaaS host is allowed.
 */
export function resolveIngressTargetUrl(absoluteUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(absoluteUrl.trim());
  } catch {
    throw new Error(`Invalid ingress URL ${JSON.stringify(absoluteUrl)}; expected an absolute https URL`);
  }
  const loopback = isLoopbackHost(parsed.hostname);
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error(
      `Ingress URL must use https (http is only allowed for localhost / 127.0.0.1); received ${parsed.protocol}//${parsed.host}`
    );
  }
  const configuredHost = new URL(getIngressUrl()).hostname;
  const trustedHost = loopback
    || parsed.hostname === configuredHost
    || parsed.hostname === "testchimp.io"
    || parsed.hostname.endsWith(".testchimp.io");
  if (!trustedHost) {
    throw new Error(
      `Refusing to send credentials to untrusted ingress host ${parsed.hostname}; set TESTCHIMP_INGRESS_URL to your TestChimp ingress URL`
    );
  }
  return parsed.toString();
}

export function requireApiKey(): string {
  const k = process.env.TESTCHIMP_API_KEY?.trim();
  if (!k) {
    throw new Error(
      "TESTCHIMP_API_KEY is required, or run `testchimp login` in a repository that has .testchimp/project.json. Keys are for CI and cloud agents: set TESTCHIMP_API_KEY in that environment. Local stdio MCP may also set it in the project MCP config env."
    );
  }
  return k;
}

/**
 * Per-request caller credentials (remote MCP over HTTP). When `isolated` is true the process env
 * credentials (TESTCHIMP_API_KEY / TESTCHIMP_OAUTH_TOKEN / TESTCHIMP_BOT_ID) are never used.
 */
export interface RequestAuth {
  bearerToken?: string;
  botId?: string;
  /** QA bot's own project API key (tool argument): names the project; the bearer names the user. */
  projectApiKey?: string;
  /** Project named by the remote MCP URL (`?projectId=`); TestChimp checks the bearer's user is a member. */
  projectId?: string;
  isolated: boolean;
}

const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** Same charset/length TestChimp accepts on the TestChimp-Project-Id header. */
export function isValidProjectId(value: string): boolean {
  return PROJECT_ID_PATTERN.test(value);
}

const requestAuthStorage = new AsyncLocalStorage<RequestAuth>();

export function runWithRequestAuth<T>(auth: RequestAuth, fn: () => T): T {
  return requestAuthStorage.run(auth, fn);
}

export function currentRequestAuth(): RequestAuth | undefined {
  return requestAuthStorage.getStore();
}

const BOT_ID_PATTERN = /^[\x21-\x7e]{1,64}$/;

/** 1..64 printable ASCII characters, no spaces or control characters. */
export function isValidBotId(value: string): boolean {
  return BOT_ID_PATTERN.test(value);
}

let warnedInvalidBotId = false;

/** Test hook: allow the once-per-process TESTCHIMP_BOT_ID warning to fire again. */
export function resetClientWarningsForTests(): void {
  warnedLoopbackIngress = false;
  warnedInvalidBotId = false;
}

function envBotId(): string | undefined {
  const raw = process.env.TESTCHIMP_BOT_ID;
  if (raw == null || raw === "") return undefined;
  if (isValidBotId(raw)) return raw;
  if (!warnedInvalidBotId) {
    warnedInvalidBotId = true;
    console.error(
      "[testchimp] Ignoring TESTCHIMP_BOT_ID: must be 1-64 printable ASCII characters without spaces; bot-id header not sent."
    );
  }
  return undefined;
}

const USER_ID_PATTERN = /^[A-Za-z0-9._@:-]{1,128}$/;

function envUserId(): string | undefined {
  const raw = process.env.TESTCHIMP_USER_ID?.trim();
  return raw && USER_ID_PATTERN.test(raw) ? raw : undefined;
}

/** Headers for featureservice / ingress calls. API-key-only callers get exactly the legacy header set. */
export function buildRequestHeaders(opts: { includeUserId?: boolean } = {}): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const requestAuth = requestAuthStorage.getStore();
  if (requestAuth?.isolated) {
    if (!requestAuth.bearerToken) {
      throw new Error("Authorization: Bearer token is required for remote TestChimp MCP requests.");
    }
    headers.Authorization = `Bearer ${requestAuth.bearerToken}`;
    if (requestAuth.projectApiKey) headers["TestChimp-Api-Key"] = requestAuth.projectApiKey;
    else if (requestAuth.projectId) headers["TestChimp-Project-Id"] = requestAuth.projectId;
    if (requestAuth.botId && isValidBotId(requestAuth.botId)) headers["bot-id"] = requestAuth.botId;
    return headers;
  }

  const bearer = requestAuth?.bearerToken || process.env.TESTCHIMP_OAUTH_TOKEN?.trim();
  const apiKey = process.env.TESTCHIMP_API_KEY?.trim();
  if (!bearer) {
    headers["TestChimp-Api-Key"] = requireApiKey();
    // A project key is not per user: TESTCHIMP_USER_ID (from mcp.json) tells TestChimp who is calling.
    // Featureservice only: ingress endpoints do not need it and would look the user up on every call.
    const userId = opts.includeUserId ? envUserId() : undefined;
    if (userId) headers["user-id"] = userId;
  } else {
    if (apiKey) headers["TestChimp-Api-Key"] = apiKey;
    headers.Authorization = `Bearer ${bearer}`;
    // A stored login names only the user; the project comes from .testchimp/project.json.
    const projectId = process.env.TESTCHIMP_PROJECT_ID?.trim();
    if (!apiKey && hasActiveLogin() && projectId && isValidProjectId(projectId)) headers["TestChimp-Project-Id"] = projectId;
  }
  const botId = requestAuth?.botId && isValidBotId(requestAuth.botId) ? requestAuth.botId : envBotId();
  if (botId) headers["bot-id"] = botId;
  return headers;
}

/** Non-2xx TestChimp API response (message format matches the historical client errors). */
export class TestChimpHttpError extends Error {
  constructor(
    readonly status: number,
    statusText: string,
    readonly body: string,
  ) {
    super(`TestChimp API ${status} ${statusText}: ${body}`);
    this.name = "TestChimpHttpError";
  }
}

async function postJson(
  url: string,
  body: unknown,
  redirectHint: string,
  opts: { includeUserId?: boolean } = {}
): Promise<string> {
  if (!requestAuthStorage.getStore()) await refreshActiveLogin(url);
  const res = await fetch(url, {
    method: "POST",
    redirect: "manual",
    headers: buildRequestHeaders(opts),
    body: JSON.stringify(body ?? {}),
  });
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location");
    const destination = location ? ` to ${location}` : "";
    throw new Error(
      `TestChimp API redirected ${res.status}${destination}. Refusing to follow because an HTTP redirect may rewrite POST to GET; ${redirectHint}`
    );
  }
  const text = await res.text();
  if (!res.ok) {
    throw new TestChimpHttpError(res.status, res.statusText, text);
  }
  return text;
}

export async function postMcp(path: string, body: unknown): Promise<string> {
  return postJson(
    `${getBackendUrl()}${path}`,
    body,
    "set TESTCHIMP_BACKEND_URL to the final HTTPS featureservice URL.",
    { includeUserId: true },
  );
}

/** POST to TestChimp ingress: a path under TESTCHIMP_INGRESS_URL, or an explicit absolute URL (e.g. ackUrl). */
export async function postIngress(pathOrUrl: string, body: unknown): Promise<string> {
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(pathOrUrl.trim())
    ? resolveIngressTargetUrl(pathOrUrl)
    : `${getIngressUrl()}${pathOrUrl}`;
  return postJson(url, body, "set TESTCHIMP_INGRESS_URL to the final HTTPS ingress URL.");
}

export type PostMcpFn = (path: string, body: unknown) => Promise<string>;
export type PostIngressFn = (pathOrUrl: string, body: unknown) => Promise<string>;
