// Grant store for the embedded OAuth server (RM-04). All state is one 0600 file,
// `<sessionDir>/oauth.json`, holding only SHA-256 hashes of codes and tokens.
// Every read-modify-write holds an exclusive lock, so a CLI revoke in another
// process can never be undone by a stale server write.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import type { Harness } from '@khala/contracts/m1/agent-join';
import { ensureStateDir, readJson, writeStateFile } from '../../state';

export type GrantSession = { harness: Harness; sessionId: string };
export type Clock = () => number;
export type RandomSource = (bytes: number) => Buffer;

export const PAIRING_TTL_MS = 10 * 60_000;
export const PAIRING_MAX_ATTEMPTS = 5;
export const ACCESS_TTL_MS = 10 * 60_000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
// ponytail: only the last 100 rotated refresh hashes are kept for reuse detection; older replays get a plain invalid_grant.
const ROTATED_KEEP = 100;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

type Grant = {
  id: string; clientId: string; session: GrantSession; resource: string; scope: string; createdAt: string; revoked: boolean;
  refresh: { hash: string; expiresAt: number } | null; rotated: string[];
};
type OAuthFile = {
  version: 1;
  pairing: { hash: string; expiresAt: number; attempts: number } | null;
  grants: Grant[];
  access: { hash: string; grantId: string; expiresAt: number }[];
};
export type IssuedTokens = { grantId: string; accessToken: string; refreshToken: string; scope: string };
export type GrantSummary = { id: string; clientId: string; createdAt: string; revoked: boolean };

export const hashSecret = (secret: string): string => createHash('sha256').update(secret).digest('hex');
/** Constant-time comparison (pattern from apps/control/src/auth/csrf.ts). */
export function safeEqual(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function openGrantStore({ sessionDir, clock = Date.now, random = randomBytes }: { sessionDir: string; clock?: Clock; random?: RandomSource }) {
  const file = path.join(sessionDir, 'oauth.json');
  const empty = (): OAuthFile => ({ version: 1, pairing: null, grants: [], access: [] });
  const read = async (): Promise<OAuthFile> => {
    await ensureStateDir(sessionDir);
    return (await readJson<OAuthFile>(file)) ?? empty();
  };
  async function mutate<T>(change: (state: OAuthFile, now: number) => T): Promise<T> {
    await ensureStateDir(sessionDir);
    // Lock options follow matrix/crypto-store.ts, with shorter retry waits: these sections take milliseconds.
    const release = await lockfile.lock(file, { realpath: false, lockfilePath: `${file}.lock`,
      stale: 10_000, update: 2000, retries: { retries: 12, minTimeout: 25, maxTimeout: 1000 } });
    try {
      const state = (await readJson<OAuthFile>(file)) ?? empty();
      const now = clock();
      const result = change(state, now);
      state.access = state.access.filter(token => token.expiresAt > now);
      if (state.pairing && state.pairing.expiresAt <= now) state.pairing = null;
      await writeStateFile(sessionDir, 'oauth.json', state);
      return result;
    } finally {
      await release();
    }
  }
  const token = (): string => random(32).toString('base64url');
  const revoke = (grant: Grant): void => { grant.revoked = true; grant.refresh = null; };
  const dropAccess = (state: OAuthFile, ids: Set<string>): void => { state.access = state.access.filter(a => !ids.has(a.grantId)); };
  const mint = (state: OAuthFile, grant: Grant, now: number): IssuedTokens => {
    const accessToken = token();
    const refreshToken = token();
    state.access.push({ hash: hashSecret(accessToken), grantId: grant.id, expiresAt: now + ACCESS_TTL_MS });
    grant.refresh = { hash: hashSecret(refreshToken), expiresAt: now + REFRESH_TTL_MS };
    return { grantId: grant.id, accessToken, refreshToken, scope: grant.scope };
  };

  return {
    clock,
    random,
    /** A new code replaces any unused one: at most one pairing code is live. */
    async createPairingCode(): Promise<string> {
      const code = [...random(10)].map(byte => BASE32[byte & 31]).join('');
      await mutate((state, now) => { state.pairing = { hash: hashSecret(code), expiresAt: now + PAIRING_TTL_MS, attempts: 0 }; });
      return code;
    },
    /** `none` means no live code (never made, used, expired or burned). */
    consumePairingCode(presented: string): Promise<'ok' | 'wrong' | 'none'> {
      const normalized = presented.trim().toUpperCase();
      return mutate((state, now) => {
        const pairing = state.pairing;
        if (!pairing || pairing.expiresAt <= now) return 'none';
        if (safeEqual(hashSecret(normalized), pairing.hash)) { state.pairing = null; return 'ok'; }
        pairing.attempts += 1;
        if (pairing.attempts >= PAIRING_MAX_ATTEMPTS) state.pairing = null;
        return 'wrong';
      });
    },
    issueGrant(input: { clientId: string; session: GrantSession; resource: string; scope: string }): Promise<IssuedTokens> {
      return mutate((state, now) => {
        const grant: Grant = { id: 'g_' + random(8).toString('hex'), ...input, createdAt: new Date(now).toISOString(),
          revoked: false, refresh: null, rotated: [] };
        state.grants.push(grant);
        return mint(state, grant, now);
      });
    },
    /** Rotates on every use. A rotated token presented again revokes its grant. `allow` runs under the lock (rate limits). */
    refresh(presented: string, allow: (grantId: string) => boolean = () => true): Promise<IssuedTokens | 'invalid_grant' | 'rate_limited'> {
      const hash = hashSecret(presented);
      return mutate((state, now) => {
        const grant = state.grants.find(g => g.refresh && safeEqual(hash, g.refresh.hash));
        if (!grant || !grant.refresh) {
          const replayed = state.grants.find(g => g.rotated.includes(hash));
          if (replayed) { revoke(replayed); dropAccess(state, new Set([replayed.id])); }
          return 'invalid_grant';
        }
        if (grant.revoked || grant.refresh.expiresAt <= now) return 'invalid_grant';
        if (!allow(grant.id)) return 'rate_limited';
        grant.rotated = [...grant.rotated, grant.refresh.hash].slice(-ROTATED_KEEP);
        return mint(state, grant, now);
      });
    },
    /** RFC 7009: any token of a grant (access, refresh or rotated refresh) revokes the whole grant. */
    async revokeToken(presented: string): Promise<void> {
      const hash = hashSecret(presented);
      await mutate(state => {
        const id = state.access.find(a => safeEqual(hash, a.hash))?.grantId
          ?? state.grants.find(g => (g.refresh && safeEqual(hash, g.refresh.hash)) || g.rotated.includes(hash))?.id;
        const grant = state.grants.find(g => g.id === id);
        if (grant) { revoke(grant); dropAccess(state, new Set([grant.id])); }
      });
    },
    /** Re-reads the file on every call, so a revoke from another process applies on the next request. */
    async verifyAccess(presented: string): Promise<{ grantId: string; session: GrantSession; resource: string } | null> {
      const state = await read();
      const hash = hashSecret(presented);
      const now = clock();
      const access = state.access.find(a => safeEqual(hash, a.hash));
      if (!access || access.expiresAt <= now) return null;
      const grant = state.grants.find(g => g.id === access.grantId);
      return grant && !grant.revoked ? { grantId: grant.id, session: grant.session, resource: grant.resource } : null;
    },
    /** Returns how many live grants were revoked. */
    revokeGrants(target: string | 'all'): Promise<number> {
      return mutate(state => {
        const hit = state.grants.filter(g => !g.revoked && (target === 'all' || g.id === target));
        hit.forEach(revoke);
        dropAccess(state, new Set(hit.map(g => g.id)));
        return hit.length;
      });
    },
    async listGrants(): Promise<GrantSummary[]> {
      return (await read()).grants.map(({ id, clientId, createdAt, revoked }) => ({ id, clientId, createdAt, revoked }));
    },
  };
}
export type GrantStore = ReturnType<typeof openGrantStore>;
