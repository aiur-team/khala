import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { sessionFiles } from '../../state';
import { openGrantStore } from './store';

const SESSION = { harness: 'codex' as const, sessionId: 's1' };
let root: string;
let dir: string;
let now: number;
const clock = () => now;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-oauth-store-'));
  dir = sessionFiles('codex', 's1', { XDG_STATE_HOME: root }).dir;
  now = Date.parse('2026-12-14T00:00:00Z');
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('keeps a 0600 file with hashes only', async () => {
  const store = openGrantStore({ sessionDir: dir, clock });
  const pairing = await store.createPairingCode();
  const issued = await store.issueGrant({ clientId: 'c', session: SESSION, resource: 'https://h/mcp', scope: 'khala' });
  const rotated = await store.refresh(issued.refreshToken);
  if (typeof rotated === 'string') throw new Error(rotated);
  const file = path.join(dir, 'oauth.json');
  if (process.platform !== 'win32') expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  const content = await fs.readFile(file, 'utf8');
  for (const secret of [pairing, issued.accessToken, issued.refreshToken, rotated.accessToken, rotated.refreshToken]) expect(content).not.toContain(secret);
});

it('makes single-use pairing codes that a new code replaces', async () => {
  const store = openGrantStore({ sessionDir: dir, clock });
  const first = await store.createPairingCode();
  const second = await store.createPairingCode();
  expect(second).toMatch(/^[A-Z2-7]{10}$/);
  expect(await store.consumePairingCode(first)).toBe('wrong');
  expect(await store.consumePairingCode(` ${second.toLowerCase()} `)).toBe('ok');
  expect(await store.consumePairingCode(second)).toBe('none');
});

it('revokes one grant by id or all of them, from any instance', async () => {
  const server = openGrantStore({ sessionDir: dir, clock });
  const a = await server.issueGrant({ clientId: 'c', session: SESSION, resource: 'r', scope: 'khala' });
  const b = await server.issueGrant({ clientId: 'c', session: SESSION, resource: 'r', scope: 'khala' });
  const cli = openGrantStore({ sessionDir: dir, clock });
  expect(await cli.revokeGrants(a.grantId)).toBe(1);
  expect(await server.verifyAccess(a.accessToken)).toBeNull();
  expect(await server.verifyAccess(b.accessToken)).not.toBeNull();
  expect(await cli.revokeGrants('all')).toBe(1);
  expect(await cli.revokeGrants('all')).toBe(0);
  expect(await server.verifyAccess(b.accessToken)).toBeNull();
  expect(await server.refresh(b.refreshToken)).toBe('invalid_grant');
  expect((await cli.listGrants()).map(g => g.revoked)).toEqual([true, true]);
});

it('expires refresh tokens after thirty days', async () => {
  const store = openGrantStore({ sessionDir: dir, clock });
  const issued = await store.issueGrant({ clientId: 'c', session: SESSION, resource: 'r', scope: 'khala' });
  now += 30 * 24 * 60 * 60_000;
  expect(await store.refresh(issued.refreshToken)).toBe('invalid_grant');
});

it('lists nothing before any grant exists', async () => {
  expect(await openGrantStore({ sessionDir: dir, clock }).listGrants()).toEqual([]);
});
