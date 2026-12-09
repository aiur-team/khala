import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { cancelAttempt, COMPANION_DRIVER, driverAllowed, failAttempt, readWakeState, WAKE_REQUEST_FILE, wakeLine, type WakeRequest } from './composition/wake';

export const SUBMIT_COMMAND = 'workbench.action.chat.open';

/** The slice of the `vscode` API the companion uses: commands and window focus only. */
export type EditorApi = {
  commands: { getCommands(filterInternal?: boolean): PromiseLike<string[]>; executeCommand(command: string, ...rest: unknown[]): PromiseLike<unknown> };
  window: { state: { focused: boolean } };
};
export type SubmitOutcome = 'none' | 'invalid' | 'expired' | 'no_consent' | 'disabled' | 'busy' | 'waiting_for_unfocus' | 'command_missing' | 'failed' | 'submitted';

export async function hasSubmitCommand(api: EditorApi): Promise<boolean> {
  return (await api.commands.getCommands(true)).includes(SUBMIT_COMMAND);
}

/** Claim the request by renaming it, so two windows on one workspace cannot both submit it. */
async function claim(dir: string): Promise<Partial<WakeRequest> | null> {
  const file = path.join(dir, WAKE_REQUEST_FILE);
  const claimed = `${file}.${randomBytes(8).toString('hex')}.claimed`;
  try { await fs.rename(file, claimed); } catch { return null; }
  try { return JSON.parse(await fs.readFile(claimed, 'utf8')) as Partial<WakeRequest>; }
  catch { return {}; }
  finally { await fs.rm(claimed, { force: true }); }
}

async function idle(dir: string): Promise<boolean> {
  try { return (JSON.parse(await fs.readFile(path.join(dir, 'activity.json'), 'utf8')) as { state?: unknown }).state === 'idle'; }
  catch { return false; }
}

/**
 * Submit the agent's pending wake line into the open chat. Every refusal voids the attempt, so a
 * skip never counts toward the two-failure disable; only a submit the editor rejects does.
 */
export async function handleWakeRequest(api: EditorApi, root: string, harness: string, dir: string, now: () => number = Date.now): Promise<SubmitOutcome> {
  const request = await claim(dir);
  if (!request) return 'none';
  const { nonce, line, deadline } = request;
  try { if (typeof nonce !== 'string' || line !== wakeLine(nonce)) return 'invalid'; }
  catch { return 'invalid'; }
  // Late: the agent settles it as a failure at its deadline.
  if (typeof deadline !== 'number' || now() > deadline) return 'expired';
  const skip = async (outcome: SubmitOutcome) => { await cancelAttempt(dir, nonce); return outcome; };
  if (!await driverAllowed(root, harness, COMPANION_DRIVER, true)) return skip('no_consent');
  if ((await readWakeState(dir))[COMPANION_DRIVER]?.disabled) return skip('disabled');
  if (!await idle(dir)) return skip('busy');
  // KD1: the submit moves keyboard focus inside the window until U16 proves otherwise.
  if (api.window.state.focused) return skip('waiting_for_unfocus');
  if (!await hasSubmitCommand(api)) return skip('command_missing');
  try {
    // preserveInput keeps any draft the user has typed in the chat box.
    await api.commands.executeCommand(SUBMIT_COMMAND, { query: line, isPartialQuery: false, preserveInput: true, mode: 'agent' });
    return 'submitted';
  } catch {
    await failAttempt(dir, nonce, now());
    return 'failed';
  }
}
