import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function stateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME)
    // Windows: the profile directory, never a HOME that Git Bash may export for some processes only.
    ? env.XDG_STATE_HOME : path.join(process.platform === 'win32' ? os.homedir() : env.HOME ?? os.homedir(), '.local', 'state');
  return path.join(base, 'khala');
}

/** Normalizes a folder path or `file:` URI so the MCP server, hooks and the companion agree on Windows too. */
export function normalizeWorkspace(root: string): string | null {
  let value = root.trim();
  if (!value || value.includes('${')) return null;
  if (/^file:\/\//iu.test(value)) {
    try { value = decodeURIComponent(new URL(value).pathname); } catch { return null; }
  }
  value = value.replaceAll('\\', '/');
  if (/^\/[A-Za-z]:(?:\/|$)/u.test(value)) value = value.slice(1);
  // Drive-letter paths are Windows paths, which compare case-insensitively.
  if (/^[A-Za-z]:(?:\/|$)/u.test(value)) value = value.toLowerCase();
  value = value.replace(/\/+$/u, '');
  if (/^[a-z]:$/u.test(value)) value += '/';
  return value || null;
}

export type WorkspaceBinding = { sessionDir: string; at: string };

/** `<stateRoot>/<harness>/.by-workspace/<sha256 of the normalized root>.json`, or null for no usable root. */
export function workspaceBindingFile(root: string, harness: string, workspace: string): string | null {
  const normalized = normalizeWorkspace(workspace);
  if (normalized === null || !/^[a-z][a-z0-9-]*$/u.test(harness)) return null;
  return path.join(root, harness, '.by-workspace', `${createHash('sha256').update(normalized).digest('hex')}.json`);
}

/** The session directory a hook last bound to this workspace; only a direct child of `<root>/<harness>`. */
export async function readWorkspaceBinding(root: string, harness: string, workspace: string): Promise<WorkspaceBinding | null> {
  const file = workspaceBindingFile(root, harness, workspace);
  if (!file) return null;
  let value: Partial<WorkspaceBinding>;
  try { value = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<WorkspaceBinding>; }
  catch { return null; }
  if (typeof value?.sessionDir !== 'string' || typeof value.at !== 'string') return null;
  // A binding file cannot point the companion outside this harness's state.
  if (path.dirname(path.resolve(value.sessionDir)) !== path.join(root, harness) || path.basename(value.sessionDir).startsWith('.')) return null;
  return { sessionDir: path.resolve(value.sessionDir), at: value.at };
}

/** The companion's capability report, written into each session directory it serves. */
export const COMPANION_FILE = 'companion.json';
export type CompanionReport = { ok: boolean; reason?: string; editor: string; version: string; at: string };
/** The agent's ladder asks the companion to submit one fixed wake line through this file. */
export const WAKE_REQUEST_FILE = 'wake-request.json';
export type WakeRequest = { nonce: string; line: string; at: number; deadline: number };
export const COMPANION_DRIVER = 'companion';
