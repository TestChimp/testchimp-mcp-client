/**
 * Shared Rust (`rust-llvm-cov`) helpers for `coverage collect` and `coverage doctor`: staging the profile and the
 * binary, converting them to LCOV with the llvm tools, and turning a profile mismatch into a message that says what to
 * fix. The message texts match the Playwright reporter's rust-llvm-cov collector, so the same cause reads the same way
 * from the reporter and the CLI.
 */
import * as fs from "node:fs";
import * as path from "node:path";

const RUST_NAMES_FALLBACK = /^[A-Za-z0-9._-]+\.profraw$/;

export const RUST_TOO_OLD = "@testchimp/code-coverage is too old for rust-llvm-cov; upgrade it to the latest release";

export type RustTools = { profdata: string; cov: string };

/** The library functions every Rust conversion needs; throws the upgrade message when one is missing. */
export function requireRustLib(lib: any, needsDocker: boolean, fns: string[] = ["findLlvmTools", "rustProfrawToLcov", "parseLcov"]): void {
  for (const fn of fns) {
    if (typeof lib?.[fn] !== "function") throw new Error(RUST_TOO_OLD);
  }
  if (needsDocker && typeof lib.dockerCopyOut !== "function") throw new Error(RUST_TOO_OLD);
}

/** `LLVM_PROFDATA` without `LLVM_COV` (or the reverse) is an error: the library only honours the override as a pair. */
export function llvmEnvPairError(env: NodeJS.ProcessEnv): string | null {
  const p = !!env.LLVM_PROFDATA;
  const c = !!env.LLVM_COV;
  if (p === c) return null;
  const [set, unset] = p ? ["LLVM_PROFDATA", "LLVM_COV"] : ["LLVM_COV", "LLVM_PROFDATA"];
  return `${set} is set but ${unset} is not: set both LLVM_PROFDATA and LLVM_COV (the llvm-profdata and llvm-cov of the toolchain that built the binary), or neither`;
}

const tail = (text: string, max = 600): string => {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `...${t.slice(-max)}` : t;
};

/** Turns a Rust profile error into a message that says what to fix. Anything that is not a profile mismatch passes through. */
export function explainRustError(lib: any, err: unknown): unknown {
  const ctor = lib?.RustProfileMismatchError;
  const isMismatch = (ctor && err instanceof ctor) || (err as Error)?.name === "RustProfileMismatchError";
  if (!isMismatch) return err;
  const cause = (err as any).cause as string | undefined;
  const llvm = tail(String((err as any).llvmText ?? (err as Error).message));
  switch (cause) {
    case "binary-mismatch":
      return new Error('the binary does not match the running server (rebuild, or point "binary"/"containerBinaryPath" at the binary that is running)');
    case "version-mismatch":
      return new Error(`the llvm tools come from a different rustc than the one that built the binary. Install the tools of that toolchain with "rustup component add llvm-tools-preview" (same toolchain, for example via rust-toolchain.toml), or point LLVM_PROFDATA and LLVM_COV at its llvm-profdata and llvm-cov. For a container build, the host needs the same rustc version as the container. llvm said: ${llvm}`);
    case "not-instrumented":
      return new Error(`the binary has no coverage data: it was not built with -C instrument-coverage. llvm said: ${llvm}`);
    case "no-profile":
      return new Error(`llvm found no usable profile to merge: the helper snapshot was empty or unreadable, so the server is probably not running a binary built with -C instrument-coverage, or the helper is not linked into it. llvm said: ${llvm}`);
    default:
      if (/check-binary-ids/i.test(llvm)) {
        return new Error(`the llvm-cov of this toolchain does not support --check-binary-ids, which the collector needs, so it needs a newer Rust toolchain to build the binary and provide the llvm tools. llvm said: ${llvm}`);
      }
      return new Error(`llvm could not read the coverage profile. llvm said: ${llvm}`);
  }
}

/**
 * The `*.profraw` files of a rust-llvm-cov collector, as ABSOLUTE paths (llvm reads a name that starts with "-" as an
 * option). They come from `containerProfileDir` (copied out into `scratch`) when a container is configured, and from
 * `profileDir` otherwise. Returns where they were looked for, for the log line; a directory that is missing or
 * unreadable counts as empty.
 */
export async function stageRustProfiles(
  lib: any,
  repoRoot: string,
  k: any,
  scratch: string,
  log: (line: string) => void,
): Promise<{ profraws: string[]; where: string }> {
  const names: RegExp = lib.RUST_SNAPSHOT_NAMES ?? RUST_NAMES_FALLBACK;
  let source: string;
  let where: string;
  if (k.container && k.containerProfileDir) {
    source = path.resolve(scratch, "profile");
    fs.mkdirSync(source, { recursive: true });
    where = `${k.containerProfileDir} (container ${k.container})`;
    try {
      // "<dir>/." copies the directory's contents into `source`, which exists already.
      await lib.dockerCopyOut(k.container, `${String(k.containerProfileDir).replace(/\/+$/, "")}/.`, source, { cwd: repoRoot });
    } catch (e) {
      log(`could not copy ${k.containerProfileDir} out of container ${k.container} (${(e as Error).message}).`);
    }
  } else {
    source = path.resolve(repoRoot, k.profileDir);
    where = k.profileDir;
  }
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(source);
  } catch {
    /* missing directory */
  }
  const profraws = entries
    .filter((f) => names.test(f) && fs.statSync(path.join(source, f)).isFile())
    .sort()
    .map((f) => path.join(source, f));
  return { profraws, where };
}

/** The binary the profile belongs to: copied out of the container, or `binary` on the host (which must exist). */
export async function stageRustBinary(lib: any, repoRoot: string, k: any, scratch: string): Promise<string> {
  if (k.container && k.containerBinaryPath) {
    const dest = path.resolve(scratch, "binary");
    await lib.dockerCopyOut(k.container, k.containerBinaryPath, dest, { cwd: repoRoot });
    return dest;
  }
  if (!k.binary) throw new Error('rust-llvm-cov needs "binary", or "container" together with "containerBinaryPath"');
  const binary = path.resolve(repoRoot, k.binary);
  if (!fs.existsSync(binary)) throw new Error(`binary ${k.binary} does not exist; build it with -C instrument-coverage before the run`);
  return binary;
}

/** Merges the profiles and exports LCOV for the binary. Mismatches come out as `explainRustError` messages. */
export async function rustProfilesToLcov(lib: any, profraws: string[], binary: string, tools: RustTools, scratch: string): Promise<string> {
  const out = path.resolve(scratch, "out");
  fs.mkdirSync(out, { recursive: true });
  try {
    return await lib.rustProfrawToLcov(profraws, binary, out, { tools });
  } catch (err) {
    throw explainRustError(lib, err);
  }
}
