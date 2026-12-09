import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { COMPANION_DRIVER, COMPANION_FILE, driverAllowed, readWakeState, type CompanionReport } from './composition/wake';

/** The status-bar states; the wording follows `khala wake status`. */
export const COMPANION_STATES = {
  active: { reason: 'Idle wake is on.', remedy: '' },
  unbound: { reason: 'No Khala agent has joined from this window yet.', remedy: 'Join a channel from the agent in this window, then send it one prompt.' },
  needs_consent: { reason: 'Idle wake needs consent.', remedy: 'khala wake on --driver companion' },
  unsupported: { reason: 'This editor has no prompt submit command the companion can use.', remedy: 'Update the editor.' },
  waiting_for_unfocus: { reason: 'The companion wakes the agent only while the editor window is unfocused.', remedy: '' },
  disabled_after_failures: { reason: 'Idle wake was disabled after two unverified wakes.', remedy: 'khala wake on --driver companion' },
} as const;
export type CompanionState = keyof typeof COMPANION_STATES;

export type Capability = { commandOk: boolean; focused: boolean };

/** What the agent's ladder reads: only editor capability and focus; consent and disables are the agent's own state. */
export function companionReport(capability: Capability, editor: string, version: string, at: Date): CompanionReport {
  const reason = !capability.commandOk ? 'companion_command_missing' : capability.focused ? 'companion_waiting_for_unfocus' : undefined;
  return { ok: reason === undefined, ...(reason ? { reason } : {}), editor, version, at: at.toISOString() };
}

export async function companionState(root: string, harness: string, sessionDirs: readonly string[], capability: Capability): Promise<CompanionState> {
  if (!sessionDirs.length) return 'unbound';
  if (!capability.commandOk) return 'unsupported';
  if (!await driverAllowed(root, harness, COMPANION_DRIVER, true)) return 'needs_consent';
  const states = await Promise.all(sessionDirs.map(dir => readWakeState(dir)));
  if (states.every(state => state[COMPANION_DRIVER]?.disabled)) return 'disabled_after_failures';
  return capability.focused ? 'waiting_for_unfocus' : 'active';
}

export function statusText(state: CompanionState): { text: string; tooltip: string } {
  const { reason, remedy } = COMPANION_STATES[state];
  return { text: state === 'active' ? '$(bell) Khala' : '$(bell-slash) Khala', tooltip: remedy ? `${reason} ${remedy}` : reason };
}

/** Atomic, owner-only, and skipped when unchanged so the companion's own watch stays quiet. */
export async function writeCompanionReport(dir: string, report: CompanionReport): Promise<void> {
  const file = path.join(dir, COMPANION_FILE);
  try {
    const previous = JSON.parse(await fs.readFile(file, 'utf8')) as CompanionReport;
    if (JSON.stringify({ ...previous, at: report.at }) === JSON.stringify(report)) return;
  } catch { /* Missing or unreadable: rewrite it. */ }
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temp, JSON.stringify(report), { mode: 0o600 });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}
