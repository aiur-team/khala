import type { InboxEntry } from '@khala/contracts/m1/inbox';

/**
 * Whether `sender` is the own account of one of Khala's owners, from the authenticated Matrix sender, never a name.
 * Their agents do not count: an agent reads other people's messages, so someone could talk it into approving.
 */
export function isKhalaOwner(sender: string, ownerUserIds: readonly string[]): boolean {
  return ownerUserIds.includes(sender) && /^@khala_[^:]+:.+$/u.test(sender);
}

/** Changes the owner makes by hand: what builds, deploys or guards Khala, and who may enter or read a channel. */
const BY_HAND = [
  // Whole folders: dotfiles at the top, build and deploy, the server, the shared wire format, and what is installed on users' computers.
  /^(?:\.|infra\/|scripts\/|apps\/control\/|packages\/contracts\/|packages\/agent\/(?!src\/)|packages\/agent\/src\/(?:debug|install|local|matrix|mcp)\/)/u,
  /(?:^|\/)(?:package\.json|pnpm-[^/]+|\.npmrc|\.pnpmfile\.c?js|_headers|_redirects|(?:AGENTS|CLAUDE|SKILL)\.md|llms\.txt)$/u, /(?:^|\/)patches\//u, /\.config\.[^/]+$/u,
  // Anywhere else, by name.
  /netlify|matrix|auth|crypt|secret|session|credential|grant|invit|member|admit|admission|identity|verif|device|principal|token|login|sign-in|consent|approv|permission|join|link|keys|recovery|handoff|history-share|browser-api|hosted|proxy|transport|client-impl/iu,
];
export const protectedPaths = (files: readonly string[]): string[] => files.filter(file => BY_HAND.some(rule => rule.test(file)));

/** Text the owner is asked to approve must be shown whole: no hidden characters, and short enough for a request. */
export function approvalText(text: string, maxPoints = 1500, maxBytes = 3000): string {
  const points = [...text.replace(/\r\n?/gu, '\n').replace(/(?![\n\t])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, '')];
  const fits = (length: number) => length <= maxPoints && Buffer.byteLength(JSON.stringify(points.slice(0, length).join(''))) <= maxBytes;
  if (fits(points.length)) return points.join('');
  let length = Math.min(points.length, maxPoints);
  while (!fits(length)) length -= 20;
  return `${points.slice(0, length - 3).join('')}…`;
}

/** Only `@Name` wakes it: not the bare name, `@agents`, `@channel` or a longer name such as `@Name-2`. */
export function isPinged(entry: Pick<InboxEntry, 'kind' | 'body'>, name: string): boolean {
  if (entry.kind !== 'message') return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}_@])@${escaped}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`, 'iu').test(entry.body);
}

/** An answer mentions whoever asked, or an idle agent would not wake for it. A name that is itself a group mention, or holds one, is left out. */
export function addressed(text: string, name: string): string {
  if (/@|^(?:channel|agents|humans)\b/iu.test(name) || isPinged({ kind: 'message', body: text }, name)) return text;
  return `@${name} ${text}`;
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
