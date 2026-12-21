import type { FetchLike } from "./core.js";

export type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  sleep?: Sleep;
  onRetry?: (attempt: number, reason: string) => void;
}

/** Network errors, 408, 429 and 5xx are worth another try; every other status is the server's final answer. */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

/**
 * POST JSON with exponential backoff (defaults: 5 attempts, waits of 8s, 16s, 32s, 40s: about 96s in total), so a
 * restart of the receiving service does not lose the message. The caller must send the same idempotency key
 * (`clientRunId`) on every attempt.
 */
export async function postJsonRetry(
  fetchImpl: FetchLike,
  baseUrl: string,
  route: string,
  apiKey: string,
  body: unknown,
  opts: RetryOptions = {},
): Promise<{ status: number; json: Record<string, any> }> {
  const attempts = opts.attempts ?? 5;
  const base = opts.baseDelayMs ?? 8000;
  const sleep = opts.sleep ?? realSleep;
  let lastReason = "";
  for (let i = 1; i <= attempts; i++) {
    try {
      const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}${route}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "TestChimp-Api-Key": apiKey },
        body: JSON.stringify(body ?? {}),
      });
      const text = await res.text();
      let json: Record<string, any> = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = { raw: text };
      }
      if (!isRetryableStatus(res.status) || i === attempts) return { status: res.status, json };
      lastReason = `HTTP ${res.status}`;
    } catch (e) {
      lastReason = e instanceof Error ? e.message : String(e);
      if (i === attempts) throw new Error(`${route} failed after ${attempts} attempts: ${lastReason}`);
    }
    opts.onRetry?.(i, lastReason);
    await sleep(Math.min(40_000, base * 2 ** (i - 1)));
  }
  throw new Error(`${route} failed: ${lastReason}`);
}

export interface PollOptions {
  sleep?: Sleep;
  intervalMs?: number;
  timeoutMs?: number;
}

/**
 * The server queues a sync (HTTP 202 with an `eventId`) and applies it from a durable consumer. Poll for the result:
 * 200 is the stored `CiGitSyncIngestResponse`, 202 means "not finished yet". Returns null when it did not finish in
 * time; the server still applies the sync, only the result (and any OpenAPI follow-up) is not seen by this run.
 */
export async function pollSyncResult(
  fetchImpl: FetchLike,
  baseUrl: string,
  apiKey: string,
  eventId: string,
  opts: PollOptions = {},
): Promise<{ status: number; json: Record<string, any> } | null> {
  const sleep = opts.sleep ?? realSleep;
  const interval = opts.intervalMs ?? 2000;
  const deadline = opts.timeoutMs ?? 120_000;
  for (let waited = 0; waited <= deadline; waited += interval) {
    try {
      const res = await fetchImpl(`${baseUrl.replace(/\/+$/, "")}/api/ci/git/sync/${encodeURIComponent(eventId)}`, {
        method: "GET",
        headers: { "TestChimp-Api-Key": apiKey },
      });
      const text = await res.text();
      let json: Record<string, any> = {};
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        json = { raw: text };
      }
      if (res.status === 200) return { status: 200, json };
      if (res.status !== 202 && !isRetryableStatus(res.status)) return { status: res.status, json };
    } catch {
      // transient network error: keep polling until the deadline
    }
    await sleep(interval);
  }
  return null;
}
