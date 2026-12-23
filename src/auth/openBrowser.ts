import { spawn } from "node:child_process";

/**
 * Command that opens a URL without any shell. `cmd /c start` treats `&` as a command separator, which cuts OAuth
 * URLs short and would let a hostile authorization server run commands. Only http(s) URLs are opened.
 */
export function browserCommand(url: string, platform: NodeJS.Platform = process.platform): [string, string[]] | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (platform === "darwin") return ["open", [parsed.href]];
  if (platform === "win32") return ["rundll32", ["url.dll,FileProtocolHandler", parsed.href]];
  return ["xdg-open", [parsed.href]];
}

/** Best-effort system browser launch; callers always print the URL too. */
export function openInBrowser(url: string): void {
  const command = browserCommand(url);
  if (!command) return;
  try {
    const child = spawn(command[0], command[1], { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    /* printed URL is the fallback */
  }
}
