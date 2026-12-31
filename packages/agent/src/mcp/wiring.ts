import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createKhalaAgentClient } from '../client-impl';
import { ensureStateDir, readJson, removeStateFile, sessionFiles, stateRoot } from '../state';
import type { createCodexWaker } from '../wake/codex';
import { createWakeLadder } from '../wake/ladder';
import { adapterFor } from '../harness';
import { wakeStatus, selectedWakeStatus, wakeDisableNotice, wakeStatusText } from '../wake/status';
import { qwenInboundAllowed } from '../wake/qwen-socket';
import { readWakeSettings } from '../wake/shared';
import { claudeWatchCommand, monitorArmed } from '../watch';
import type { ClientFactory } from './main';
import { KhalaClientError } from '../client';
import { isManagedCodexCloud } from '../codex-cloud';
import { claimAgent, markReleased, supersededHere } from '../folder-agent';

export function createRealClientFactory(env: NodeJS.ProcessEnv, deps: {
  platform?: NodeJS.Platform;
  createClient?: typeof createKhalaAgentClient;
  createWaker?: typeof createCodexWaker;
  supersedePollMs?: number;
} = {}): ClientFactory {
  const build: (input: Parameters<ClientFactory>[0], explicit: boolean) => ReturnType<ClientFactory> & { superseded(): boolean } = ({ harness, sessionId, rejoinable, onInboxAppend }, explicit) => {
    const files = sessionFiles(harness, sessionId, env);
    const adapter = adapterFor(harness);
    const drivers = adapter?.wakeLadder;
    const watcherStatus = harness === 'qwen' ? (deps.platform ?? process.platform) === 'win32' : adapter?.watcherStatus;
    // Managed Codex Cloud: no wake reaches the chat, so do not attempt one; status says to poll (#1469).
    const waker = drivers?.length && !(harness === 'codex' && isManagedCodexCloud(env)) ? deps.createWaker
      ? deps.createWaker({ files, threadId: sessionId })
      : createWakeLadder({ files, harness, sessionId, drivers, env,
        warningPrefix: adapter?.wakeWarningName ?? 'wake' }) : undefined;
    const watcherHint = async () => {
      if (harness === 'claude') return await monitorArmed(files) ? undefined
        : `Start a background Monitor on ${claudeWatchCommand(sessionId, env)} with timeout_ms 1800000; re-arm it when the Monitor deadline ends.`;
      if (harness !== 'qwen' || (deps.platform ?? process.platform) !== 'win32') return undefined;
      const settings = await readWakeSettings(stateRoot(env));
      if (!await qwenInboundAllowed(env) || settings.off['qwen/socket']) return undefined;
      const rows = await wakeStatus(harness, { env, files, sessionId });
      if (rows.some(row => row.state === 'held' || row.state === 'disabled')) return undefined;
      const installed = await readJson<{ command?: string }>(path.join(stateRoot(env), 'qwen', 'watch-command.json'));
      if (!installed?.command || await monitorArmed(files)) return undefined;
      return `Arm run_shell_command with ${JSON.stringify({ command: installed.command + ' --session ' + sessionId, is_background: true })}. When it completes, call the Khala read tool, then re-arm the same one-shot watcher.`;
    };
    const client = (deps.createClient ?? createKhalaAgentClient)({ harness, sessionId, ...(rejoinable !== undefined ? { rejoinable } : {}), env,
      ...(waker || onInboxAppend ? { onInboxAppend: entry => { waker?.notify(); onInboxAppend?.(entry); } } : {}) });
    // Restore authorization before the first tool call. Clear the previous process's join before
    // delegating any operation, so an expired join cannot reject a fresh one.
    // A Claude agent is its folder: the newest session there takes it over and an older one stands down.
    let superseded = false;
    let supersedeTimer: ReturnType<typeof setInterval> | undefined;
    let standingDown: Promise<void> | undefined;
    const standDown = () => standingDown ??= (async () => {
      superseded = true;
      clearInterval(supersedeTimer);
      await client.close().catch(() => {});
      await waker?.stop();
      await markReleased(files.dir);
    })();
    let preparation: Promise<void> | undefined;
    const prepare = () => preparation ??= (async () => {
      await ensureStateDir(files.dir);
      if (harness === 'claude') {
        if (!await claimAgent(files.dir, { explicit })) { superseded = true; return; }
        supersedeTimer = setInterval(() => {
          void supersededHere(files.dir).then(other => other ? standDown() : undefined).catch(() => {});
        }, deps.supersedePollMs ?? 1_000);
        supersedeTimer.unref();
      }
      await removeStateFile(files.dir, 'join.json');
      const joinsDir = path.join(files.dir, 'joins');
      await ensureStateDir(joinsDir);
      await fs.rm(joinsDir, { recursive: true, force: true });
    })();
    let initialization: Promise<void> | undefined;
    const initialize = () => initialization ??= (async () => {
      await prepare();
      if (!superseded) await client.resume?.();
    })();
    void initialize().catch(() => {});
    const live = async () => {
      await initialize();
      if (superseded) throw new KhalaClientError('not_connected', 'superseded', { reason: 'superseded',
        remedy: 'Another Claude session in this folder is using this Khala agent. To use it here instead, call `join` without a link.' });
    };
    return {
      superseded: () => superseded,
      async join(link, label) { await live(); const joined = await client.join(link, label); return { ...joined, ...(joined.state === 'connected' ? { watcherHint: await watcherHint() } : {}) }; },
      async status(channel) {
        await live();
        const status = await (channel === undefined ? client.status() : client.status(channel));
        let idleWake;
        try { idleWake = selectedWakeStatus(await wakeStatus(harness, { env, files, sessionId })); }
        catch { idleWake = wakeStatusText(drivers?.[0]?.id ?? 'watcher', 'unavailable', 'wake_status_unavailable'); }
        const withWake = { ...status, idleWake };
        const hint = await watcherHint();
        return watcherStatus && ['connected', 'send_failed'].includes(withWake.state)
          ? { ...withWake, watcherArmed: await monitorArmed(files), ...(hint ? { watcherHint: hint } : {}) } : withWake;
      },
      async read(limit, before, channel, filter) {
        await live();
        const result = await (filter ? client.read(limit, before, channel, filter) : channel === undefined ? client.read(limit, before) : client.read(limit, before, channel));
        const wakeNotice = await wakeDisableNotice(files.dir);
        return { ...result, ...(wakeNotice ? { wakeNotice } : {}) };
      },
      async send(text, channel) { await live(); return channel === undefined ? client.send(text) : client.send(text, channel); },
      async sendImage(file, caption, channel) { await live(); return client.sendImage(file, caption, channel); },
      async downloadImage(eventId, channel) { await live(); return client.downloadImage(eventId, channel); },
      async sendChannelEvent(content, channel) { await live(); return channel === undefined ? client.sendChannelEvent(content) : client.sendChannelEvent(content, channel); },
      async approvals(channel) { await live(); return client.approvals(channel); },
      async leave(channel, reason) { await live(); return reason === undefined ? client.leave(channel) : client.leave(channel, reason); },
      async setMode(mode, input, channel) { await live(); return client.setMode(mode, input, channel); },
      async close() {
        clearInterval(supersedeTimer);
        // A superseded client's status files belong to the other owner, so it closes without writing them.
        if (standingDown) return standingDown;
        if (superseded) { await waker?.stop(); return; }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            (async () => {
              // State that could never be prepared (an unwritable root) holds no session to clean up,
              // so the client's own close cannot record anything there either.
              const prepared = await prepare().then(() => true, () => false);
              // Closing aborts pending restores; do not wait for them before cancellation.
              await (prepared ? client.close() : client.close().catch(() => {}));
              await initialization?.catch(() => {});
            })(),
            new Promise<never>((_resolve, reject) => {
              // Reserve a second of the CLI deadline for waker child cleanup.
              timer = setTimeout(() => reject(new Error('cleanup_timeout')), 4000);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
          await waker?.stop();
        }
      },
    };
  };
  return input => {
    let current = build(input, false);
    return {
      // An explicit join takes the folder's agent back from another session; nothing else does.
      async join(...args) {
        const stale = current;
        try { return await stale.join(...args); } catch (error) {
          if (!stale.superseded()) throw error;
          await stale.close();
          if (current === stale) current = build(input, true);
          return current.join(...args);
        }
      },
      status: (...args) => current.status(...args),
      read: (...args) => current.read(...args),
      send: (...args) => current.send(...args),
      sendImage: (...args) => current.sendImage(...args),
      downloadImage: (...args) => current.downloadImage(...args),
      sendChannelEvent: (...args) => current.sendChannelEvent(...args),
      approvals: (...args) => current.approvals(...args),
      leave: (...args) => current.leave(...args),
      setMode: (...args) => current.setMode(...args),
      close: () => current.close(),
    };
  };
}
