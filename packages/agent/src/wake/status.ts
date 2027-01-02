import path from 'node:path';
import { nativeWakeInstallation } from './installation';
import { antigravityRegisterCommand } from './antigravity-registration';
import { HARNESS_REGISTRY } from '@khala/contracts/m1/harness';
import { adapterFor } from '../harness';
import { CODEX_CLOUD_POLL, isManagedCodexCloud } from '../codex-cloud';
import { filesForDir, readStateFile, stateRoot, type SessionFiles } from '../state';
import { readWakeSettings, readWakeState } from './shared';
import { monitorArmed } from '../watch';
import type { WakeDriver } from './driver';

export const CODEX_DAEMON_WAKE_NOTE = 'Codex threads can keep answering mentions while the app-server daemon runs, even after the TUI exits. Stop with the Khala leave tool, khala wake off --harness codex, or codex app-server daemon stop.';

export const WAKE_STATES = {
  held: { reason: 'Held by your Qwen setting.', remedy: '/peers accept, or change agents.crossSessionInbound in Qwen settings.' },
  active: { reason: 'Idle wake is on.', remedy: '' },
  needs_consent: { reason: 'Idle wake needs consent.', remedy: 'khala wake on --driver <d>' },
  unavailable: { reason: 'No remote-control API is available.', remedy: '', reasons: {
    wake_status_unavailable: 'Wake status is unavailable.',
    antigravity_credentials_missing: 'Antigravity native wake credentials are missing.',
    antigravity_credentials_rejected: 'Antigravity native wake credentials were rejected.',
    qwen_session_missing: 'Run wake status inside a Qwen session; its messaging socket is not inherited here.',
    qwen_socket_missing: 'Qwen session registry or private controller credential is unavailable.',
    qwen_watcher_missing: 'The Qwen background shell watcher is not armed; call the Khala status tool inside Qwen for its installed run_shell_command command.',
    qwen_refused: 'Qwen cross-session messaging is refused or off.',
    queue_missing: 'Codex queue is missing.',
    codex_binary_missing: 'Codex queue is missing.',
    codex_queue_unavailable: 'Codex queue is unavailable.',
    nonce_timeout: 'The wake verification deadline passed.',
    windows: 'Windows has no supported remote-control API.',
    driver_missing: 'No wake driver is installed for this transport.',
    monitor_missing: 'The Muse monitor is not armed; start monitor on khala watch with persistent: true, wake_delay_ms: 0, show_lines: true.',
    watcher_missing: 'The Claude watcher is not armed.',
    watcher_failing: 'The Claude watcher hit a storage error and cannot wake you until it recovers.',
    terminal_aborted: 'The terminal wake check was cancelled.',
    terminal_unavailable_on_platform: 'This platform has no supported terminal remote-control API.',
    terminal_empty_prompt_unavailable: 'This harness has no verified empty-prompt pattern.',
    terminal_consent_required: 'Terminal wake needs consent; run khala wake on --driver terminal.',
    terminal_capture_pending_prompt: 'Terminal capture is pending; send the first Codex prompt.',
    'no remote-control API': 'No terminal remote-control API is available.',
    terminal_not_idle: 'The agent must be idle for at least 30 seconds before a terminal wake.',
    terminal_agent_exited: 'The captured agent process has exited or changed.',
    terminal_pane_unsafe: 'The terminal pane is unavailable or its input mode is unsafe.',
    terminal_pane_not_owned: 'The agent does not own the terminal pane foreground process group.',
    terminal_prompt_not_empty: 'The terminal prompt contains a draft or its cursor has moved.',
    terminal_probe_failed: 'The terminal remote-control check failed.',
    wezterm_pane_missing: 'The captured WezTerm pane is no longer available.',
    wezterm_tty_unavailable: 'WezTerm did not report the pane terminal device; ownership cannot be verified.',
    wezterm_cursor_unavailable: 'WezTerm did not report the cursor position; an empty prompt cannot be verified.',
    companion_missing: 'The Khala companion extension is not active in this editor window.',
    companion_command_missing: 'This editor has no prompt submit command the companion can use.',
    companion_waiting_for_unfocus: 'The companion wakes the agent only while the editor window is unfocused.',
  } },
  disabled: { reason: 'Idle wake is off.', remedy: 'khala wake on --driver <d>' },
  disabled_after_failures: { reason: 'Idle wake was disabled after two unverified wakes.', remedy: 'khala wake on --driver <d>' },
  lapsed: { reason: 'The Claude watcher passed its deadline; any prompt re-arms it.', remedy: 'Send any prompt to re-arm the watcher.' },
  none_by_design: { reason: 'The generic tier has no idle wake by design.', remedy: '' },
  // khala-terminology-allow: names the Codex Cloud chat surface, not a Khala channel
  unsupported_managed_cloud: { reason: 'Khala cannot start a turn in an idle managed Codex Cloud chat, and the Codex CLI hooks the installer wrote in the executor do not reach it. New messages stay unread until you read them.', remedy: `Poll: ${CODEX_CLOUD_POLL}` },
} as const;
export type WakeStateName = keyof typeof WAKE_STATES;
export type IdleWakeStatus = { driver: string; state: WakeStateName; reason: string; remedy?: string; note?: string };
export type WakeStatusRow = IdleWakeStatus & { harness: string; rung: number };
export type WakeUnavailableReason = keyof typeof WAKE_STATES.unavailable.reasons;
export function wakeStatusText(driver: string, state: WakeStateName, unavailableReason?: WakeUnavailableReason): IdleWakeStatus {
  const text = WAKE_STATES[state];
  return { driver, state, reason: state === 'unavailable' && unavailableReason ? WAKE_STATES.unavailable.reasons[unavailableReason] : text.reason, ...(text.remedy ? { remedy: text.remedy.replace('<d>', driver) } : {}) };
}
export type WakeDescriptor = Pick<WakeDriver, 'id' | 'rung' | 'optIn'> & { runtime?: WakeDriver };
/** Consent declarations cover fallback transports before their runtime unit lands. */
export function wakeDrivers(harness: string): WakeDescriptor[] {
  const adapter = adapterFor(harness);
  const drivers: WakeDescriptor[] = (adapter?.wakeLadder ?? []).map(driver => ({ ...driver, runtime: driver }));
  for (const driver of adapter?.wakeConsentDrivers ?? []) if (!drivers.some(item => item.id === driver.id)) drivers.push(driver);
  if (harness === 'claude' && !drivers.some(driver => driver.id === 'watcher')) drivers.unshift({ id: 'watcher', rung: 2, optIn: false });
  return drivers.sort((a, b) => a.rung - b.rung);
}
function watcherAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
export async function wakeStatus(harness: string, options: { env?: NodeJS.ProcessEnv; files?: SessionFiles; sessionId?: string } = {}): Promise<WakeStatusRow[]> {
  const env = options.env ?? process.env;
  // A queue probe can succeed in the executor while nothing reaches the managed chat (#1469).
  if (harness === 'codex' && isManagedCodexCloud(env)) return wakeDrivers(harness).map(driver => ({ harness, rung: driver.rung, ...wakeStatusText(driver.id, 'unsupported_managed_cloud') }));
  const settings = await readWakeSettings(stateRoot(env));
  const states = options.files ? await readWakeState(options.files.dir) : {};
  const drivers = wakeDrivers(harness);
  if (!drivers.length) return [{ harness, rung: 0, ...wakeStatusText('none', harness === 'generic' ? 'none_by_design' : 'unavailable', harness === 'generic' ? undefined : 'driver_missing') }];
  const rows: WakeStatusRow[] = [];
  for (const driver of drivers) {
    const key = `${harness}/${driver.id}`;
    let state: WakeStateName;
    let unavailableReason: WakeUnavailableReason | undefined;
    if (!Object.hasOwn(settings.off, key) && !states[driver.id]?.disabled
      && ((harness === 'codex' && driver.id === 'queue') || (harness === 'opencode' && driver.id === 'opencode-native'))) {
      const reason = await nativeWakeInstallation(harness, env);
      if (reason) {
        rows.push({ harness, rung: driver.rung, driver: driver.id, state: 'unavailable', reason, remedy: `khala install ${harness}` });
        continue;
      }
    }
    if (Object.hasOwn(settings.off, key)) state = 'disabled';
    else if (states[driver.id]?.disabled) state = 'disabled_after_failures';
    else if (driver.optIn && !Object.hasOwn(settings.consent, key)) state = 'needs_consent';
    else if (driver.id === 'watcher') {
      const watcher = options.files ? await readStateFile<{ state?: string; pid?: unknown }>(options.files.dir, 'watcher.json') : null;
      state = watcher?.state === 'expired' ? 'lapsed' : watcher?.state === 'armed' && watcherAlive(watcher.pid) ? 'active' : 'unavailable';
      // `khala watch` in a Claude Monitor wakes the chat too, without the Stop hook's watcher.json.
      if (state !== 'active' && options.files && await monitorArmed(options.files)) state = 'active';
      if (state === 'unavailable') unavailableReason = watcher?.state === 'failing' && watcherAlive(watcher.pid) ? 'watcher_failing' : 'watcher_missing';
    } else if (driver.runtime) {
      const files = options.files ?? filesForDir(path.join(stateRoot(env), harness, 'status'));
      const ctx = { files, harness, sessionId: options.sessionId ?? 'status', env, signal: new AbortController().signal, now: Date.now() };
      const available = await driver.runtime.available(ctx);
      state = available ? 'active' : 'unavailable';
      if (!available) {
        const reason = await driver.runtime.unavailableReason?.(ctx);
        if (reason === 'qwen_held') state = 'held';
        if (reason && Object.hasOwn(WAKE_STATES.unavailable.reasons, reason)) unavailableReason = reason as WakeUnavailableReason;
      }
    } else {
      state = 'unavailable';
      unavailableReason = process.platform === 'win32' && driver.id === 'terminal' ? 'windows' : 'driver_missing';
    }
    const status = wakeStatusText(driver.id, state, unavailableReason);
    if (harness === 'antigravity' && driver.id === 'antigravity-native') {
      if (!options.sessionId && state === 'unavailable') { status.reason = 'Antigravity native wake credentials are scoped to a conversation.'; status.note = 'Credential availability is session-scoped; run this command inside the Antigravity agent shell.'; }
      else if (unavailableReason === 'antigravity_credentials_missing' || unavailableReason === 'antigravity_credentials_rejected') status.remedy = antigravityRegisterCommand(env) + ' through the agent shell';
    }
    rows.push({ harness, rung: driver.rung, ...status,
      ...(harness === 'antigravity' && driver.id === 'antigravity-native' ? { note: (status.note ? status.note + ' ' : '') + 'Native wake and Sync continuation use billed model turns.' } : {}),
      ...(harness === 'codex' && driver.id === 'queue' ? { note: CODEX_DAEMON_WAKE_NOTE } : {}) });
  }
  return rows;
}
export function selectedWakeStatus(rows: WakeStatusRow[]): IdleWakeStatus {
  const row = rows.find(item => item.state === 'active') ?? rows[0]!;
  const { driver, state, reason, remedy, note } = row;
  return { driver, state, reason, ...(remedy ? { remedy } : {}), ...(note ? { note } : {}) };
}
export const WAKE_HARNESSES = HARNESS_REGISTRY.map(row => row.id);

export async function wakeDisableNotice(dir: string): Promise<string | undefined> {
  const { takeWakeDisableNotices } = await import('./shared/nonce');
  let drivers: string[];
  try {
    const states = await readWakeState(dir);
    if (!Object.values(states).some(state => state.disabled && !state.noticeShown)) return undefined;
    drivers = await takeWakeDisableNotices(dir);
  } catch { return undefined; } // Diagnostics cannot suppress message delivery.
  return drivers.length ? drivers.map(driver => {
    const status = wakeStatusText(driver, 'disabled_after_failures');
    return `Idle wake (${driver}): ${status.reason} Run \`${status.remedy}\` to re-enable it.`;
  }).join('\n') : undefined;
}
