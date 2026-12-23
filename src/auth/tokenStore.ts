/**
 * Per-user login records, one per backend origin, in `<testchimp home>/auth.json`. The refresh token lives in the
 * OS credential store (Keychain, Windows Credential Manager, Secret Service) when one is usable, else in the file.
 * On Windows the file mode is ignored and only the profile folder's ACL protects it.
 */

import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getTestchimpHome, type RegistryEnv } from "../workspace/projectsRegistry.js";

export type LoginRecord = {
  clientId: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  accessToken: string;
  expiresAtMs: number;
  /** Absent when the refresh token is in the OS credential store. */
  refreshToken?: string;
  refreshTokenStore: "keychain" | "file";
  /** Origins that may receive this login's token. */
  hosts: string[];
};

export type Keyring = {
  get(account: string): string | null;
  set(account: string, secret: string): void;
  delete(account: string): void;
};

const KEYRING_SERVICE = "testchimp-cli";
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 45_000;

/** Null when the native module or an OS credential store is unavailable, or TESTCHIMP_TOKEN_STORE=file. */
export async function loadKeyring(env: NodeJS.ProcessEnv = process.env): Promise<Keyring | null> {
  if (env.TESTCHIMP_TOKEN_STORE?.trim().toLowerCase() === "file") return null;
  try {
    // Optional dependency: named through a variable so the build does not require it.
    const moduleName: string = "@napi-rs/keyring";
    const { Entry } = (await import(moduleName)) as {
      Entry: new (service: string, account: string) => {
        getPassword(): string | null;
        setPassword(value: string): void;
        deletePassword(): boolean;
      };
    };
    new Entry(KEYRING_SERVICE, "probe").getPassword();
    return {
      get: (account) => new Entry(KEYRING_SERVICE, account).getPassword(),
      set: (account, secret) => new Entry(KEYRING_SERVICE, account).setPassword(secret),
      delete: (account) => {
        new Entry(KEYRING_SERVICE, account).deletePassword();
      },
    };
  } catch {
    return null;
  }
}

export function authFilePath(env: RegistryEnv = {}): string {
  return join(getTestchimpHome(env), "auth.json");
}

export function readLogins(env: RegistryEnv = {}): Record<string, LoginRecord> {
  try {
    const raw = JSON.parse(readFileSync(authFilePath(env), "utf8")) as { logins?: Record<string, LoginRecord> };
    return raw.logins ?? {};
  } catch {
    return {};
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Windows refuses to replace a file another process has open for a moment.
      if (attempt >= 20 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
  }
}

export function writeLogins(logins: Record<string, LoginRecord>, env: RegistryEnv = {}): void {
  mkdirSync(getTestchimpHome(env), { recursive: true, mode: 0o700 });
  const path = authFilePath(env);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ version: 1, logins }, null, 2)}\n`, { mode: 0o600 });
  renameWithRetry(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* not supported on this filesystem */
  }
}

/**
 * Runs `fn` holding the cross-process auth lock. Throws when the home folder is not writable, so a sandboxed
 * process never spends a refresh token whose replacement it could not save.
 */
export async function withAuthLock<T>(env: RegistryEnv, fn: () => Promise<T>): Promise<T> {
  const home = getTestchimpHome(env);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = join(home, "auth.lock");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const busy = code === "EEXIST" || (process.platform === "win32" && code === "EPERM");
      if (!busy) throw new Error(`Cannot write ${home} (${code}); TestChimp cannot refresh your login from here`);
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) unlinkSync(lock);
      } catch {
        /* released meanwhile */
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${lock}`);
      await sleep(50);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      unlinkSync(lock);
    } catch {
      /* already removed as stale */
    }
  }
}
