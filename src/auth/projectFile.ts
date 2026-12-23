/** `.testchimp/project.json`: the committed, secret-free link between a repo and its TestChimp project. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type ProjectFile = {
  projectId: string;
  /** Only for non-SaaS deployments (staging, enterprise). */
  backendUrl?: string;
  ingressUrl?: string;
  cliVersion?: string;
};

const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function projectFilePath(root: string): string {
  return join(root, ".testchimp", "project.json");
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parse(path: string): ProjectFile | null {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const projectId = text(raw?.projectId);
  if (!projectId || !PROJECT_ID_PATTERN.test(projectId)) return null;
  const backendUrl = text(raw.backendUrl);
  const ingressUrl = text(raw.ingressUrl);
  const cliVersion = text(raw.cliVersion);
  return {
    projectId,
    ...(backendUrl ? { backendUrl } : {}),
    ...(ingressUrl ? { ingressUrl } : {}),
    ...(cliVersion ? { cliVersion } : {}),
  };
}

/** Nearest valid project.json at or above `startDir`. */
export function findProjectFile(startDir: string): { path: string; project: ProjectFile } | null {
  let dir = resolve(startDir);
  for (;;) {
    const path = projectFilePath(dir);
    if (existsSync(path)) {
      const project = parse(path);
      if (project) return { path, project };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function writeProjectFile(root: string, project: ProjectFile): string {
  const path = projectFilePath(root);
  mkdirSync(dirname(path), { recursive: true });
  const body = { schemaVersion: 1, ...project };
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`);
  return path;
}
