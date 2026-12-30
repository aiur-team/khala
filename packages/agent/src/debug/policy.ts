import { createHash } from 'node:crypto';
import type { InboxEntry } from '@khala/contracts/m1/inbox';

/**
 * Whether `sender` is one of Khala's owners, or an agent of theirs. Both come from the authenticated Matrix sender,
 * never from a name: control encodes a human's owner id in their account and its hash in their agents' accounts.
 */
export function isKhalaOwner(sender: string, ownerUserIds: readonly string[]): boolean {
  return ownerUserIds.some(userId => {
    if (sender === userId) return true;
    const human = /^@khala_([^:]+)(:.+)$/u.exec(userId);
    const agent = /^@agent-([a-f0-9]{8})-[a-z0-9]{6}(:.+)$/u.exec(sender);
    if (!human || !agent || human[2] !== agent[2]) return false;
    const ownerId = Buffer.from(human[1]!.replace(/=([a-z])/gu, (_match, letter: string) => letter.toUpperCase()), 'base64url').toString('utf8');
    return createHash('sha256').update(ownerId).digest('hex').slice(0, 8) === agent[1];
  });
}

/** Only `@Name` wakes it: not the bare name, `@agents`, `@channel` or a longer name such as `@Name-2`. */
export function isPinged(entry: Pick<InboxEntry, 'kind' | 'body'>, name: string): boolean {
  if (entry.kind !== 'message') return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_@])@${escaped}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'iu').test(entry.body);
}

/** Text bound for a public GitHub issue: an `@name` from a chat must not notify a stranger there. */
export const withoutMentions = (text: string): string => text.replace(/@(?=[A-Za-z0-9])/gu, '@\u200b');

const HOUR_MS = 60 * 60_000;
/** At most `limit` runs an hour per channel, so two agents answering each other stop. */
export function createHourlyLimit(limit: number, now: () => number = Date.now): (key: string) => boolean {
  const runs = new Map<string, number[]>();
  return key => {
    const recent = (runs.get(key) ?? []).filter(at => now() - at < HOUR_MS);
    if (recent.length < limit) recent.push(now()); else { runs.set(key, recent); return false; }
    runs.set(key, recent);
    return true;
  };
}

export type Triage = Readonly<{ kind: 'bug' | 'fix' | 'reply'; title: string; body: string; reply: string; issue: number | null }>;
export const TRIAGE_SCHEMA = { type: 'object', additionalProperties: false, required: ['kind', 'title', 'body', 'reply', 'issue'], properties: {
  kind: { enum: ['bug', 'fix', 'reply'] }, title: { type: 'string' }, body: { type: 'string' }, reply: { type: 'string' },
  issue: { type: ['integer', 'null'] },
} } as const;
export function readTriage(value: unknown): Triage {
  const r = value as Partial<Triage> | null | undefined;
  if (!r || !['bug', 'fix', 'reply'].includes(r.kind as string) || typeof r.title !== 'string' || typeof r.body !== 'string'
    || typeof r.reply !== 'string' || !(r.issue === null || Number.isSafeInteger(r.issue) && r.issue! > 0)) throw new Error('bad_triage');
  if (r.kind === 'bug' && r.issue === null && (!r.title.trim() || !r.body.trim()) || r.kind === 'fix' && r.issue === null) throw new Error('bad_triage');
  return r as Triage;
}
