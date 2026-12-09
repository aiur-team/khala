import path from 'node:path';
import { readJson, writeJsonAtomic } from '../state';
import type { WakeDriver } from './driver';
import { COMPANION_DRIVER, COMPANION_FILE, WAKE_REQUEST_FILE, type CompanionReport, type WakeRequest } from './shared/binding';

const DEADLINE_MS = 10_000;

/**
 * Rung 3: the companion editor extension submits the fixed line into the open chat.
 * The ladder keeps every wake rule; this driver only hands the line to the companion.
 */
export function createCompanionWakeDriver(): WakeDriver {
  const report = (dir: string) => readJson<CompanionReport>(path.join(dir, COMPANION_FILE));
  return {
    id: COMPANION_DRIVER, rung: 3, optIn: true, minIdleMs: 30_000, deadlineMs: DEADLINE_MS, verification: 'nonce',
    available: async ctx => (await report(ctx.files.dir))?.ok === true,
    unavailableReason: async ctx => {
      const value = await report(ctx.files.dir);
      return value?.ok ? undefined : value?.reason ?? 'companion_missing';
    },
    async wake(ctx, line) {
      const nonce = /\(k-([a-f0-9]{8})\)$/.exec(line)?.[1];
      if (!nonce) return 'skipped';
      await writeJsonAtomic(path.join(ctx.files.dir, WAKE_REQUEST_FILE),
        { nonce, line, at: ctx.now, deadline: ctx.now + DEADLINE_MS } satisfies WakeRequest);
    },
  };
}
