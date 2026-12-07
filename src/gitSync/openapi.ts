/**
 * OpenAPI roots for mapped-folder sync.
 *
 * `openapiRootPaths` in .testchimp/git-sync.yml lists spec ROOT files. Each entry may be a file, a folder
 * (every spec under it) or a glob such as `services/* /openapi.yaml`. A root is only usable together with the
 * files it reaches through local `$ref`s, and those can live anywhere in the repository, so the sync follows
 * the refs itself (breadth-first, like the server) and uploads exactly that set. Nothing else is shared.
 *
 * Keep in sync with AwareRepo/actions/restricted-git-sync/src/openapi.js.
 */
import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import { parse as parseYaml } from "yaml";

export const OAS_FILE = /\.(ya?ml|json)$/i;
/** Per root. The server accepts at most 2000 files per sync request. */
export const MAX_FILES_PER_ROOT = 1000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** How many candidate files a glob or folder may open while looking for spec roots. */
const MAX_ROOT_SCAN_FILES = 5000;

type GitRunner = (args: string[]) => string;
interface WarnLogger {
  warning(message: string): void;
}

export interface RefClosure {
  root: string;
  /** Root first, then everything it references. */
  files: string[];
  /** False when a reference cannot be satisfied from the checkout; the server refuses such a tree. */
  complete: boolean;
  problems: string[];
}

/** True for entries that need expanding: `*`, `?`, `[...]` or `{a,b}`. */
export function isGlob(p: string): boolean {
  return picomatch.scan(p).isGlob;
}

/** Matcher over repo-relative POSIX paths. Dotfolders match (`.github/**`). Negated patterns are rejected by the caller. */
export function globMatcher(pattern: string): (path: string) => boolean {
  return picomatch(pattern, { dot: true });
}

function lstatOrNull(abs: string): Stats | null {
  try {
    return lstatSync(abs);
  } catch {
    return null;
  }
}

function insideCheckout(abs: string, cwd: string): boolean {
  try {
    const real = realpathSync(abs);
    const root = realpathSync(cwd);
    return real === root || real.startsWith(root + path.sep);
  } catch {
    return false;
  }
}

/** Reads a spec file. Never follows symlinks; null when missing, not a regular file, outside the checkout or too big. */
export function readSpecFile(rel: string, cwd: string): string | null {
  const abs = path.resolve(cwd, rel);
  const st = lstatOrNull(abs);
  if (!st || !st.isFile() || st.size > MAX_FILE_BYTES || !insideCheckout(abs, cwd)) return null;
  return readFileSync(abs, "utf8");
}

function walkFiles(cwd: string, out: string[]): void {
  const walk = (dir: string) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules") continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(abs);
      else if (ent.isFile()) out.push(path.relative(cwd, abs).split(path.sep).join("/"));
    }
  };
  walk(cwd);
}

/** Committed files (so build output and dependencies never match a glob); falls back to walking the checkout. */
function listRepoFiles(cwd: string, git: GitRunner): string[] {
  try {
    const files = git(["ls-files", "-z"]).split("\0").filter(Boolean);
    if (files.length) return files;
  } catch {
    // not a git checkout
  }
  const files: string[] = [];
  walkFiles(cwd, files);
  return files;
}

/** `uniqueKeys: false` lets a duplicate key win by position, like JSON.parse and the server's SnakeYAML. */
function parseSpec(content: string): unknown | undefined {
  try {
    return parseYaml(content, { uniqueKeys: false, merge: true });
  } catch {
    return undefined;
  }
}

/** A top-level `openapi` or `swagger` key marks a spec root (as opposed to a shared fragment). */
export function looksLikeOpenApiRoot(content: string): boolean {
  const doc = parseSpec(content);
  return !!doc && typeof doc === "object" && !Array.isArray(doc) && ("openapi" in doc || "swagger" in doc);
}

/**
 * Turns the configured entries into concrete root files, sorted and de-duplicated. A literal file is kept as is.
 * Folders and globs yield every YAML/JSON file that is an OpenAPI root, so fragments next to the roots are not
 * mistaken for specs.
 */
export function expandOpenapiRoots(
  entries: string[],
  { cwd, git, log }: { cwd: string; git: GitRunner; log: WarnLogger },
): string[] {
  const roots = new Set<string>();
  let repoFiles: string[] | null = null;
  const files = () => (repoFiles = repoFiles ?? listRepoFiles(cwd, git));
  const addSpecRoots = (candidates: string[], label: string) => {
    let scanned = 0;
    let found = 0;
    for (const rel of candidates) {
      if (!OAS_FILE.test(rel)) continue;
      if (++scanned > MAX_ROOT_SCAN_FILES) {
        log.warning(`openapiRootPaths "${label}" matches too many files; only the first ${MAX_ROOT_SCAN_FILES} were checked.`);
        break;
      }
      const content = readSpecFile(rel, cwd);
      if (content != null && looksLikeOpenApiRoot(content)) {
        roots.add(rel);
        found++;
      }
    }
    if (!found) log.warning(`openapiRootPaths "${label}" matched no OpenAPI spec (a file with a top-level openapi or swagger key).`);
  };

  for (const entry of entries) {
    if (entry.startsWith("!")) {
      log.warning(`openapiRootPaths "${entry}" is ignored: negated patterns are not supported.`);
      continue;
    }
    if (isGlob(entry)) {
      const matches = globMatcher(entry);
      addSpecRoots(files().filter((f) => matches(f)), entry);
      continue;
    }
    const st = lstatOrNull(path.resolve(cwd, entry));
    if (st?.isFile()) {
      roots.add(entry);
    } else if (st?.isDirectory()) {
      const prefix = entry.replace(/\/+$/, "") + "/";
      addSpecRoots(files().filter((f) => f.startsWith(prefix)), entry);
    } else {
      log.warning(`openapiRootPaths "${entry}" was not found in the checkout.`);
    }
  }
  return [...roots].sort();
}

/**
 * `$ref` strings inside one parsed document, in document order. Anchors and aliases can share or even cycle, so each
 * node is visited once.
 */
function collectRefs(node: unknown, out: string[], seen: Set<object> = new Set()): void {
  if (!node || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, out, seen);
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "$ref" && typeof value === "string") out.push(value);
    else collectRefs(value, out, seen);
  }
}

export type RefTarget =
  | { kind: "internal" | "remote" | "outside" }
  | { kind: "path"; path: string };

/**
 * Classifies one `$ref` found in `fromRel` the way the server does (OasSpecSyncService.resolveLocalRef):
 * `#...` is internal, `http(s)://` is remote, a leading `/` starts at the repository root, anything else is
 * relative to the referencing file and normalised. No percent-decoding. Unlike the server, which clamps a `..`
 * that climbs above the root, a path that leaves the repository is reported as `outside`.
 */
export function resolveRefTarget(ref: string, fromRel: string): RefTarget {
  if (!ref || ref.startsWith("#")) return { kind: "internal" };
  if (ref.startsWith("http://") || ref.startsWith("https://")) return { kind: "remote" };
  const hash = ref.indexOf("#");
  const filePart = hash >= 0 ? ref.slice(0, hash) : ref;
  if (!filePart) return { kind: "internal" };
  if (filePart.startsWith("/")) {
    const rooted = filePart.slice(1);
    return rooted.split("/").includes("..") ? { kind: "outside" } : { kind: "path", path: rooted };
  }
  const dir = path.posix.dirname(fromRel);
  const stack: string[] = [];
  for (const segment of `${dir === "." ? "" : dir + "/"}${filePart}`.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!stack.length) return { kind: "outside" };
      stack.pop();
    } else {
      stack.push(segment);
    }
  }
  return { kind: "path", path: stack.join("/") };
}

export interface LocalRefs {
  /** Repo-relative, de-duplicated, in document order. */
  paths: string[];
  remote: string[];
  outside: string[];
  /** False when the document is not valid YAML or JSON (no refs were read). */
  parsed: boolean;
}

/**
 * Local file refs of one spec file. Exported so the conformance vectors can pin it to the server's behaviour.
 */
export function extractLocalRefs(content: string, fromRel: string): LocalRefs {
  const out: LocalRefs = { paths: [], remote: [], outside: [], parsed: true };
  const doc = parseSpec(content);
  if (doc === undefined) return { ...out, parsed: false };
  const refs: string[] = [];
  collectRefs(doc, refs);
  const seen = new Set<string>();
  for (const ref of refs) {
    const target = resolveRefTarget(ref, fromRel);
    if (target.kind === "remote") out.remote.push(ref);
    else if (target.kind === "outside") out.outside.push(ref);
    else if (target.kind === "path" && !seen.has(target.path)) {
      seen.add(target.path);
      out.paths.push(target.path);
    }
  }
  return out;
}

/**
 * The root plus every file it reaches through local `$ref`s, root first. `complete` is false when a reference
 * cannot be satisfied from the checkout (missing, outside the repository, a symlink, too big, too many files):
 * the server refuses an incomplete tree, so the caller skips that root and reports `problems` instead.
 * Remote (`http(s):`) refs are reported but do not make the tree incomplete.
 */
export function resolveRefClosure(root: string, cwd: string): RefClosure {
  const files: string[] = [];
  const problems: string[] = [];
  let complete = true;
  const seen = new Set<string>([root]);
  const queue: { rel: string; from: string }[] = [{ rel: root, from: "" }];
  while (queue.length) {
    const { rel, from } = queue.shift()!;
    const content = readSpecFile(rel, cwd);
    if (content == null) {
      complete = false;
      problems.push(
        from
          ? `${rel} (referenced from ${from}) is missing, a symlink, too large or outside the repository`
          : `${rel} could not be read`,
      );
      continue;
    }
    if (files.length >= MAX_FILES_PER_ROOT) {
      complete = false;
      problems.push(`${root} references more than ${MAX_FILES_PER_ROOT} files`);
      break;
    }
    files.push(rel);
    const refs = extractLocalRefs(content, rel);
    if (!refs.parsed) {
      problems.push(`${rel} is not valid YAML or JSON, its references were not followed`);
      continue;
    }
    for (const ref of refs.remote) problems.push(`${rel} has a remote $ref (${ref}), which is not synced`);
    for (const ref of refs.outside) {
      complete = false;
      problems.push(`${rel} has a $ref outside the repository (${ref})`);
    }
    for (const target of refs.paths) {
      if (!OAS_FILE.test(target)) {
        complete = false;
        problems.push(`${rel} has a $ref to a file that is not YAML or JSON (${target})`);
      } else if (!seen.has(target)) {
        seen.add(target);
        queue.push({ rel: target, from: rel });
      }
    }
  }
  return { root, files, complete, problems };
}
