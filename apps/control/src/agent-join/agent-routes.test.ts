import type { AgentJoinCreated, AgentJoinPoll } from '@khala/contracts/m1/agent-join';
import { randomBytes } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { ControlStore } from '@khala/contracts/messaging/index';
import { createControlStore, type BlobsStoreLike } from '../runtime/control-store';
import { createDigests } from '../invitations/internal';
import { createJoinStore, hashPollSecret, joinKey, openInvite, sealCredentials, type JoinRecord } from './store';
import { createAgentJoinAgentHandlers } from './agent-routes';
import { DEBUG_GRANT_TTL_MS, debugGrant } from './debug-grant';
import { rejoinApprovalKey, rejoinIdentity, validRejoinApproval } from './rejoin';
const origin = 'https://khala.test';
const secret = 'invitation-secret-with-more-than-32-bytes';
const credentials = { homeserver: 'https://matrix.test', userId: '@agent:matrix.test', accessToken: 'token', deviceId: 'DEVICE', roomId: '!room:matrix.test' };
const rotating = { 'content-type': 'application/json', 'x-khala-rejoin-rotation': '1' };
function durableStores() {
  const namespaces = new Map<string, Map<string, { data: unknown; etag: string }>>();
  let revision = 0;
  const storeFor = (name: string): BlobsStoreLike => {
    let records = namespaces.get(name);
    if (!records) { records = new Map(); namespaces.set(name, records); }
    const backing = records;
    return {
      async getWithMetadata(key) { return backing.get(key) ?? null; },
      async setJSON(key, data, options) {
        const current = backing.get(key);
        if (options?.onlyIfNew && current) return { modified: false, etag: current.etag };
        if (options?.onlyIfMatch && current?.etag !== options.onlyIfMatch) return { modified: false, ...(current ? { etag: current.etag } : {}) };
        const etag = String(++revision);
        backing.set(key, { data: structuredClone(data), etag });
        return { modified: true, etag };
      },
    };
  };
  return { storeFor };
}
async function fixture(state: JoinRecord['state'] = 'pending') {
  let now = Date.parse('2026-10-01T12:00:00.000Z'); const clock = () => now;
  const blobs = durableStores();
  const store = createControlStore({ records: blobs.storeFor('records'), operations: blobs.storeFor('operations'), clock });
  const joins = createJoinStore({ store, clock, random: randomBytes });
  const joinId = randomBytes(16).toString('base64url'), pollSecret = randomBytes(32).toString('base64url');
  const record: JoinRecord = { joinId, pollSecretHash: hashPollSecret(pollSecret), roomId: credentials.roomId, channelName: 'Channel', label: 'Agent', harness: 'claude', state, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 600000).toISOString(),
    ...(state === 'confirmed' ? { ownerId: 'owner', agentUserId: credentials.userId, sealedCredentials: sealCredentials(secret, joinId, credentials) } : {}),
    ...(state === 'claimed' || state === 'ready' ? { ownerId: 'owner', agentUserId: credentials.userId } : {}) };
  expect(await joins.create(record)).toBe('created');
  const ref = 'inv_abcdefgh', digests = createDigests(secret);
  await store.compareAndSet({ key: digests.inviteKey(ref), expectedRevision: null, operationId: 'invite', next: { value: { v: 1, roomId: credentials.roomId, creatorOwnerId: 'owner', inviteRefDigest: digests.inviteRef(ref), policyRevision: 1, policy: { v: 1, kind: 'link', history: 'none' }, status: 'active', expiresAt: null, lastAuthorizedOperationDigest: null }, expiresAt: null } });
  const deps = { store, clock, random: randomBytes, joins, origin, homeserver: credentials.homeserver, secret, roomName: vi.fn(async () => 'Channel'), inviteAgent: vi.fn(async () => true), announceRejoin: vi.fn(async () => true) };
  const request = (method = 'GET', query = `joinId=${joinId}`, bearer: string | null = `Bearer ${pollSecret}`) => new Request(`${origin}/api/agent/join/poll?${query}`, { method, headers: bearer === null ? {} : { authorization: bearer } });
  const createRequest = (body: unknown = { link: `${origin}/join/${ref}`, harness: 'codex', label: ' Agent ' }, contentType = 'application/json') => new Request(`${origin}/api/agent/join`, { method: 'POST', headers: { 'content-type': contentType }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  return { deps, joins, store, record, joinId, pollSecret, request, createRequest, handlers: createAgentJoinAgentHandlers(deps), advance: (ms: number) => { now += ms; } };
}
it('creates normalized pending joins without persisting poll secrets', async () => {
  const f = await fixture(); const response = await f.handlers.create(f.createRequest());
  expect(response.status).toBe(201);
  const result = await response.json() as AgentJoinCreated;
  expect(result.joinId).toMatch(/^[A-Za-z0-9_-]{22}$/); expect(result.pollSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(result.confirmUrl).toBe(`${origin}/agent/confirm?joinId=${result.joinId}`);
  // So the agent can check that it reaches the message server before a human is asked to approve it.
  expect(result.homeserver).toBe('https://matrix.test');
  const read = await f.joins.read(result.joinId); if (read.kind !== 'found') throw Error();
  expect(read.record.label).toBe('Agent'); expect(read.record.channelName).toBe('Channel'); expect(read.record.pollSecretHash).toBe(hashPollSecret(result.pollSecret));
  expect(JSON.stringify(read.record)).not.toContain(result.pollSecret);
  // The invite it joined with is bound to the record, sealed, and never returned.
  expect(openInvite(secret, result.joinId, read.record.sealedInvite!)).toBe('inv_abcdefgh');
  expect(read.record.issuerOwnerId).toBe('owner');
  expect(JSON.stringify(read.record)).not.toContain('inv_abcdefgh'); expect(JSON.stringify(result)).not.toContain('inv_abcdefgh');
  expect(f.deps.roomName).toHaveBeenCalledWith('owner', credentials.roomId);
  expect(response.headers.get('cache-control')).toBe('no-store'); expect(response.headers.get('x-content-type-options')).toBe('nosniff'); expect(response.headers.get('content-type')).toBe('application/json');
});
it('validates methods and request fields in contract order', async () => {
  const f = await fixture();
  expect((await f.handlers.create(new Request(origin))).status).toBe(405);
  const cases: [unknown, string][] = [[{}, 'invalid_link'], [{ link: 'bad', harness: 'bad_id', label: '' }, 'invalid_harness'], [{ link: 'bad', harness: 'claude', label: 'system' }, 'invalid_label'], [{ link: 'bad', harness: 'claude', label: 'x'.repeat(41) }, 'invalid_label'], [{ link: 'bad', harness: 'claude', label: 'Agent' }, 'invalid_link'], [{ link: `${origin}/join/inv_absent`, harness: 'claude', label: 'Agent' }, 'link_unavailable']];
  for (const [body, code] of cases) expect(await (await f.handlers.create(f.createRequest(body))).json()).toEqual({ error: code });
  expect((await f.handlers.create(f.createRequest('{'))).status).toBe(400);
  expect((await f.handlers.create(f.createRequest({}, 'text/plain'))).status).toBe(400);
  expect((await f.handlers.poll(f.request('POST'))).status).toBe(405);
  expect((await f.handlers.ready(f.request())) .status).toBe(405);
});
it('uses the same 404 for malformed, absent and unauthorized joins', async () => {
  const f = await fixture();
  const requests = [f.request('GET', ''), f.request('GET', `joinId=${f.joinId}&joinId=${f.joinId}`), f.request('GET', `joinId=${f.joinId}&extra=x`), f.request('GET', 'joinId=bad'), f.request('GET', `joinId=${randomBytes(16).toString('base64url')}`), f.request('GET', undefined, null), f.request('GET', undefined, 'Bearer wrong'), f.request('GET', undefined, `bearer ${f.pollSecret}`), f.request('GET', undefined, `Bearer ${f.pollSecret} extra`)];
  for (const request of requests) { const response = await f.handlers.poll(request); expect(response.status).toBe(404); expect(await response.json()).toEqual({ error: 'not_found' }); }
  expect((await f.handlers.ready(f.request('POST', 'joinId=bad'))).status).toBe(404);
});
it('reports logical expiry without writing and preserves claimed states', async () => {
  for (const state of ['pending', 'confirmed', 'claimed', 'ready'] as const) {
    const f = await fixture(state); const before = await f.store.read(joinKey(f.joinId)); f.advance(600000);
    expect(await (await f.handlers.poll(f.request())).json()).toEqual({ state: state === 'claimed' || state === 'ready' ? 'claimed' : 'expired' });
    expect(await f.store.read(joinKey(f.joinId))).toEqual(before);
  }
});
it('releases credentials to exactly one concurrent poll and removes ciphertext', async () => {
  const f = await fixture('confirmed');
  const responses = await Promise.all(Array.from({ length: 6 }, () => f.handlers.poll(f.request())));
  const bodies = await Promise.all(responses.map(async response => await response.json() as AgentJoinPoll));
  expect(bodies.filter(body => body.state === 'confirmed')).toEqual([{ state: 'confirmed', credentials }]);
  expect(bodies.filter(body => body.state === 'claimed')).toHaveLength(5);
  const read = await f.joins.read(f.joinId); if (read.kind !== 'found') throw Error();
  expect(read.record.state).toBe('claimed'); expect(read.record).not.toHaveProperty('sealedCredentials');
  expect(await (await f.handlers.poll(f.request())).json()).toEqual({ state: 'claimed' });
});
it('ready is idempotent under concurrency and cannot bypass claiming', async () => {
  for (const state of ['pending', 'confirmed', 'expired'] as const) {
    const f = await fixture(state); const response = await f.handlers.ready(f.request('POST'));
    expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: 'not_confirmed' });
  }
  const f = await fixture('claimed');
  const responses = await Promise.all([f.handlers.ready(f.request('POST')), f.handlers.ready(f.request('POST'))]);
  for (const response of responses) { expect(response.status).toBe(204); expect(await response.text()).toBe(''); expect(response.headers.get('cache-control')).toBe('no-store'); }
  expect((await f.handlers.ready(f.request('POST'))).status).toBe(204);
});
it('invites the agent as its owner before reporting ready, so no browser tab has to', async () => {
  const f = await fixture('claimed');
  expect((await f.handlers.ready(f.request('POST'))).status).toBe(204);
  expect(f.deps.inviteAgent).toHaveBeenCalledExactlyOnceWith('owner', credentials.roomId, credentials.userId);
  expect((await f.handlers.ready(f.request('POST'))).status).toBe(204);
  expect(f.deps.inviteAgent).toHaveBeenCalledTimes(1);
});
it('keeps the join claimed when the owner invite fails, so ready can be retried', async () => {
  const f = await fixture('claimed');
  f.deps.inviteAgent.mockResolvedValueOnce(false);
  const failed = await f.handlers.ready(f.request('POST'));
  expect(failed.status).toBe(503); expect(await failed.json()).toEqual({ error: 'unavailable' });
  const read = await f.joins.read(f.joinId); if (read.kind !== 'found') throw Error();
  expect(read.record.state).toBe('claimed');
  expect((await f.handlers.ready(f.request('POST'))).status).toBe(204);
});
it('records why an approved agent gave up, and nothing for one that was never approved', async () => {
  const report = (f: Awaited<ReturnType<typeof fixture>>, body: unknown, bearer = `Bearer ${f.pollSecret}`) => f.handlers.failed(new Request(`${origin}/api/agent/join/failed?joinId=${f.joinId}`, {
    method: 'POST', headers: { authorization: bearer, 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }));
  const stored = async (f: Awaited<ReturnType<typeof fixture>>) => { const read = await f.joins.read(f.joinId); if (read.kind !== 'found') throw Error(); return read.record; };
  const f = await fixture('claimed');
  for (const body of ['{', null, {}, { reason: 'made up by the agent' }, { reason: 1 }]) {
    const refused = await report(f, body);
    expect(refused.status).toBe(400); expect(await refused.json()).toEqual({ error: 'invalid_reason' });
  }
  expect((await report(f, { reason: 'other' }, `Bearer ${'x'.repeat(43)}`)).status).toBe(404);
  expect(await stored(f)).not.toHaveProperty('failure');
  const accepted = await report(f, { reason: 'homeserver_unreachable' });
  expect(accepted.status).toBe(204); expect(accepted.headers.get('cache-control')).toBe('no-store');
  expect(await stored(f)).toMatchObject({ state: 'claimed', failure: 'homeserver_unreachable' });
  // An agent that gets through after all is ready, with no leftover reason.
  expect((await f.handlers.ready(f.request('POST'))).status).toBe(204);
  expect(await stored(f)).toMatchObject({ state: 'ready' }); expect(await stored(f)).not.toHaveProperty('failure');
  expect((await report(f, { reason: 'other' })).status).toBe(204);
  expect(await stored(f)).toMatchObject({ state: 'ready' }); expect(await stored(f)).not.toHaveProperty('failure');
  for (const state of ['pending', 'confirmed', 'expired'] as const) {
    const early = await fixture(state), response = await report(early, { reason: 'other' });
    expect(response.status).toBe(409); expect(await response.json()).toEqual({ error: 'not_confirmed' });
    expect(await stored(early)).not.toHaveProperty('failure');
  }
});
it('never releases credentials on unknown writes or unresolved conflicts', async () => {
  const f = await fixture('confirmed');
  for (const kind of ['unknown', 'unavailable', 'conflict'] as const) {
    const handlers = createAgentJoinAgentHandlers({ ...f.deps, joins: { ...f.joins, replace: async () => ({ kind }) } });
    const response = await handlers.poll(f.request()); expect(response.status).toBe(503); expect(await response.json()).toEqual({ error: 'unavailable' });
  }
  const broken = { ...f.record, sealedCredentials: 'v1.broken' };
  const handlers = createAgentJoinAgentHandlers({ ...f.deps, joins: { ...f.joins, read: async () => ({ kind: 'found', record: broken, revision: '1' }) } });
  expect((await handlers.poll(f.request())).status).toBe(503);
});
it('returns unavailable for exceptions and creation failures', async () => {
  const f = await fixture();
  const throwing = createAgentJoinAgentHandlers({ ...f.deps, roomName: async () => { throw Error(); } });
  expect((await throwing.create(f.createRequest())).status).toBe(503);
  const failed = createAgentJoinAgentHandlers({ ...f.deps, joins: { ...f.joins, create: async () => 'unavailable' } });
  expect((await failed.create(f.createRequest())).status).toBe(503);
  const unavailable: ControlStore = { ...f.store, read: async () => ({ kind: 'unavailable' }) };
  const outage = createAgentJoinAgentHandlers({ ...f.deps, store: unavailable });
  expect((await outage.create(f.createRequest())).status).toBe(503);
});
it('limits creates before parsing their bodies', async () => {
  const f = await fixture();
  for (let i = 0; i < 10; i++) expect((await f.handlers.create(f.createRequest('{'))).status).toBe(400);
  const response = await f.handlers.create(f.createRequest()); expect(response.status).toBe(429); expect(await response.json()).toEqual({ error: 'rate_limited' });
});
it('returns the same refusal for a wrong secret and an unknown rejoin identity', async () => {
  const f = await fixture();
  const request = (sessionId: string, rejoinSecret: string) => new Request(`${origin}/api/agent/rejoin`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecret, label: 'Agent' }),
  });
  const wrongSecret = await f.handlers.rejoin(request('thread-1', 'S'.repeat(43)));
  const unknownSession = await f.handlers.rejoin(request('thread-2', 'T'.repeat(43)));
  expect(wrongSecret.status).toBe(404);
  expect(await wrongSecret.json()).toEqual({ error: 'rejoin_unavailable' });
  expect(unknownSession.status).toBe(404);
  expect(await unknownSession.json()).toEqual({ error: 'rejoin_unavailable' });
});
it('refuses revoked approvals and removes staged joins when auto-confirm fails', async () => {
  const f = await fixture();
  const rejoinSecret = 'S'.repeat(43), sessionId = 'thread-refusal';
  const identity = rejoinIdentity({ ...f.record, roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecretHash: hashPollSecret(rejoinSecret) });
  if (!identity) throw Error('missing rejoin identity');
  const key = rejoinApprovalKey(identity);
  await f.store.compareAndSet({ key, expectedRevision: null, operationId: 'grant-revoked', next: {
    value: { v: 1, ownerId: 'owner', ownerLabel: 'Agent', generation: 0, revoked: true }, expiresAt: null,
  } });
  const request = () => new Request(`${origin}/api/agent/rejoin`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecret, label: 'Agent' }) });
  expect(await (await f.handlers.rejoin(request())).json()).toEqual({ error: 'rejoin_unavailable' });

  const revoked = await f.store.read(key);
  if (revoked.kind !== 'record') throw Error('missing approval');
  await f.store.compareAndSet({ key, expectedRevision: revoked.record.revision, operationId: 'grant-active',
    next: { value: { v: 1, ownerId: 'owner', ownerLabel: 'Agent', generation: 0 }, expiresAt: null } });
  const refusing = createAgentJoinAgentHandlers({ ...f.deps, autoConfirm: async () => false });
  const remove = vi.spyOn(f.joins, 'remove');
  expect(await (await refusing.rejoin(request())).json()).toEqual({ error: 'rejoin_unavailable' });
  expect(remove).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^[A-Za-z0-9_-]{22}$/u));
});
it('rate limits rejoin by IP and by registered identity', async () => {
  const byIp = await fixture();
  const malformed = () => new Request(`${origin}/api/agent/rejoin`, { method: 'POST', headers: {
    'content-type': 'text/plain', 'x-nf-client-connection-ip': '198.51.100.10',
  }, body: '{}' });
  for (let index = 0; index < 10; index++) expect((await byIp.handlers.rejoin(malformed())).status).toBe(400);
  expect((await byIp.handlers.rejoin(malformed())).status).toBe(429);

  const byIdentity = await fixture();
  const request = (index: number) => new Request(`${origin}/api/agent/rejoin`, { method: 'POST', headers: {
    'content-type': 'application/json', 'x-nf-client-connection-ip': `198.51.100.${index + 20}`,
  }, body: JSON.stringify({ roomId: credentials.roomId, harness: 'codex', sessionId: 'rate-test', rejoinSecret: 'R'.repeat(43), label: 'Agent' }) });
  for (let index = 0; index < 10; index++) expect((await byIdentity.handlers.rejoin(request(index))).status).toBe(404);
  expect((await byIdentity.handlers.rejoin(request(10))).status).toBe(429);
});
it('keeps rejoin retryable after a lost response, then invalidates the prior secret when the replacement is used', async () => {
  const f = await fixture();
  const rejoinSecret = 'S'.repeat(43), sessionId = 'thread-1';
  const identity = rejoinIdentity({ ...f.record, roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecretHash: hashPollSecret(rejoinSecret) });
  if (!identity) throw Error('missing rejoin identity');
  await f.store.compareAndSet({ key: rejoinApprovalKey(identity), expectedRevision: null, operationId: 'grant-rejoin',
    next: { value: { v: 1, ownerId: 'owner', ownerLabel: 'Agent', generation: 0 }, expiresAt: null } });
  const grant = await f.store.read(rejoinApprovalKey(identity));
  expect(grant).toMatchObject({ kind: 'record', record: { value: { v: 1, ownerId: 'owner', ownerLabel: 'Agent', generation: 0 } } });
  if (grant.kind === 'record') expect(validRejoinApproval(grant.record.value)).toBe(true);
  const autoConfirm = vi.fn(async (joinId: string) => {
    const read = await f.joins.read(joinId);
    if (read.kind !== 'found') return false;
    return (await f.joins.replace(joinId, read.revision, { ...read.record, ownerId: 'owner', agentUserId: credentials.userId,
      state: 'confirmed', sealedCredentials: sealCredentials(secret, joinId, credentials) }, 'confirm')).kind === 'applied';
  });
  let tick = Date.parse('2026-10-01T12:00:00.000Z');
  const handlers = createAgentJoinAgentHandlers({ ...f.deps, clock: () => tick++, autoConfirm: async id => {
    const ok = await autoConfirm(id);
    const read = await f.joins.read(id);
    if (read.kind === 'found') await f.joins.replace(id, read.revision, { ...read.record, rejoinApproval: { ownerLabel: 'Agent', generation: 0 } }, 'approval');
    return ok;
  }, announceRejoin: async () => {
    const old = await f.store.read(rejoinApprovalKey(identity));
    if (old.kind !== 'record' || !validRejoinApproval(old.record.value) || !old.record.value.successorIdentity) return false;
    return (await f.store.read(rejoinApprovalKey(old.record.value.successorIdentity))).kind === 'record';
  } });
  const response = await handlers.rejoin(new Request(`${origin}/api/agent/rejoin`, { method: 'POST',
    headers: rotating, body: JSON.stringify({ roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecret, label: 'Agent' }) }));
  expect(response.status).toBe(201);
  expect(autoConfirm).toHaveBeenCalledOnce();
  const result = await response.json() as AgentJoinCreated;
  expect(result.autoConfirmed).toBe(true);
  expect(result.rejoinSecret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(result.rejoinSecret).not.toBe(rejoinSecret);
  const nextIdentity = rejoinIdentity({ ...f.record, roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecretHash: hashPollSecret(result.rejoinSecret!) });
  expect(nextIdentity).toBeDefined();
  expect(await f.store.read(rejoinApprovalKey(nextIdentity!))).toMatchObject({ kind: 'record', record: { value: { ownerId: 'owner' } } });
  expect(await f.store.read(rejoinApprovalKey(identity))).toMatchObject({ kind: 'record', record: { value: { successorIdentity: nextIdentity } } });
  const oldApproval = await f.store.read(rejoinApprovalKey(identity));
  if (oldApproval.kind !== 'record' || !validRejoinApproval(oldApproval.record.value)) throw Error('missing old approval');
  expect(oldApproval.record.value.revoked).toBeUndefined();
  const record = await f.joins.read(result.joinId);
  expect(record.kind).toBe('found');
  if (record.kind === 'found') expect(record.record).not.toHaveProperty('sealedInvite');
  // The first 201 was lost before the client saved it. Replaying the old secret returns
  // the same replacement, while preserving the old approval until that replacement is used.
  const replay = await handlers.rejoin(new Request(`${origin}/api/agent/rejoin`, { method: 'POST', headers: rotating,
    body: JSON.stringify({ roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecret, label: 'Agent' }) }));
  expect(replay.status).toBe(201);
  expect((await replay.json() as AgentJoinCreated).rejoinSecret).toBe(result.rejoinSecret);
  const useReplacement = await handlers.rejoin(new Request(`${origin}/api/agent/rejoin`, { method: 'POST', headers: rotating,
    body: JSON.stringify({ roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecret: result.rejoinSecret, label: 'Agent' }) }));
  expect(useReplacement.status).toBe(201);
  expect(await f.store.read(rejoinApprovalKey(identity))).toMatchObject({ kind: 'record', record: { value: { revoked: true } } });
  f.advance(24 * 60 * 60 * 1000 + 1);
  const expiredRetry = await handlers.rejoin(new Request(`${origin}/api/agent/rejoin`, { method: 'POST', headers: rotating,
    body: JSON.stringify({ roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecret, label: 'Agent' }) }));
  expect(expiredRetry.status).toBe(404);
});
it('lets concurrent retries of the same old secret converge on one replacement', async () => {
  const f = await fixture();
  const rejoinSecret = 'C'.repeat(43), sessionId = 'thread-race';
  const identity = rejoinIdentity({ ...f.record, roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecretHash: hashPollSecret(rejoinSecret) });
  if (!identity) throw Error('missing rejoin identity');
  await f.store.compareAndSet({ key: rejoinApprovalKey(identity), expectedRevision: null, operationId: 'grant-race',
    next: { value: { v: 1, ownerId: 'owner', ownerLabel: 'Agent', generation: 0 }, expiresAt: null } });
  let waiting = 0;
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const handlers = createAgentJoinAgentHandlers({ ...f.deps, autoConfirm: async id => {
    const read = await f.joins.read(id);
    if (read.kind !== 'found') return false;
    const confirmed = await f.joins.replace(id, read.revision, { ...read.record, ownerId: 'owner', agentUserId: credentials.userId,
      state: 'confirmed', sealedCredentials: sealCredentials(secret, id, credentials) }, 'confirm');
    if (confirmed.kind !== 'applied') return false;
    waiting++;
    if (waiting === 2) release();
    await barrier;
    const current = await f.joins.read(id);
    return current.kind === 'found' && (await f.joins.replace(id, current.revision,
      { ...current.record, rejoinApproval: { ownerLabel: 'Agent', generation: 0 } }, 'race-approval')).kind === 'applied';
  } });
  const request = (ip: string) => new Request(`${origin}/api/agent/rejoin`, { method: 'POST', headers: {
    ...rotating, 'x-forwarded-for': ip,
  }, body: JSON.stringify({ roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecret, label: 'Agent' }) });
  const [left, right] = await Promise.all([handlers.rejoin(request('192.0.2.1')), handlers.rejoin(request('192.0.2.2'))]);
  expect(left.status).toBe(201);
  expect(right.status).toBe(201);
  const leftBody = await left.json() as AgentJoinCreated;
  const rightBody = await right.json() as AgentJoinCreated;
  expect(leftBody.rejoinSecret).toBe(rightBody.rejoinSecret);
  const successor = rejoinIdentity({ ...f.record, roomId: credentials.roomId, harness: 'codex', sessionId,
    rejoinSecretHash: hashPollSecret(leftBody.rejoinSecret!) });
  expect(successor).toBeDefined();
  expect(await f.store.read(rejoinApprovalKey(successor!))).toMatchObject({ kind: 'record', record: { value: { generation: 1, previousIdentity: identity } } });
  expect(f.deps.announceRejoin).toHaveBeenCalledTimes(2);
});
async function legacyRejoinFixture(sessionId: string, rejoinSecret: string) {
  const f = await fixture();
  const identity = rejoinIdentity({ ...f.record, roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecretHash: hashPollSecret(rejoinSecret) });
  if (!identity) throw Error('missing rejoin identity');
  await f.store.compareAndSet({ key: rejoinApprovalKey(identity), expectedRevision: null, operationId: 'grant-legacy',
    next: { value: { v: 1, ownerId: 'owner', ownerLabel: 'Agent', generation: 0 }, expiresAt: null } });
  const handlers = createAgentJoinAgentHandlers({ ...f.deps, autoConfirm: async id => {
    const read = await f.joins.read(id);
    if (read.kind !== 'found') return false;
    return (await f.joins.replace(id, read.revision, { ...read.record, ownerId: 'owner', agentUserId: credentials.userId, state: 'confirmed',
      sealedCredentials: sealCredentials(secret, id, credentials), rejoinApproval: { ownerLabel: 'Agent', generation: 0 } }, 'confirm')).kind === 'applied';
  } });
  // Clients released before rotation send no rotation header and never save a returned secret.
  const rejoin = (headers: Record<string, string> = { 'content-type': 'application/json' }) => handlers.rejoin(new Request(`${origin}/api/agent/rejoin`, {
    method: 'POST', headers, body: JSON.stringify({ roomId: credentials.roomId, harness: 'codex', sessionId, rejoinSecret, label: 'Agent' }) }));
  return { ...f, identity, rejoin };
}
it('keeps the secret of a client that does not ask for rotation, across rejoins more than a day apart', async () => {
  const f = await legacyRejoinFixture('thread-legacy', 'L'.repeat(43));
  const first = await f.rejoin();
  expect(first.status).toBe(201);
  expect(await first.json()).not.toHaveProperty('rejoinSecret');
  const approval = await f.store.read(rejoinApprovalKey(f.identity));
  expect(approval).toMatchObject({ kind: 'record', record: { value: { v: 1, ownerId: 'owner', generation: 0 } } });
  if (approval.kind === 'record') expect(approval.record.value).not.toHaveProperty('successorIdentity');
  f.advance(25 * 60 * 60 * 1000);
  const second = await f.rejoin();
  expect(second.status).toBe(201);
  expect((await second.json() as AgentJoinCreated).autoConfirmed).toBe(true);
  expect(f.deps.announceRejoin).toHaveBeenCalledTimes(2);
});
it('cancels a rotation still in grace when the client turns out not to save rotated secrets', async () => {
  const f = await legacyRejoinFixture('thread-upgrade', 'U'.repeat(43));
  // A rotation already started for this secret (as every rejoin did before the header), and the client ignored the new secret.
  const rotated = await f.rejoin(rotating);
  expect((await rotated.json() as AgentJoinCreated).rejoinSecret).toMatch(/^[A-Za-z0-9_-]{43}$/u);
  expect(await f.store.read(rejoinApprovalKey(f.identity))).toMatchObject({ kind: 'record', record: { value: { graceUntil: expect.any(String) } } });
  f.advance(60 * 60 * 1000);
  expect((await f.rejoin()).status).toBe(201);
  const kept = await f.store.read(rejoinApprovalKey(f.identity));
  if (kept.kind !== 'record') throw Error('missing approval');
  expect(kept.record.value).not.toHaveProperty('graceUntil');
  expect(kept.record.value).not.toHaveProperty('successorIdentity');
  f.advance(25 * 60 * 60 * 1000);
  expect((await f.rejoin()).status).toBe(201);
});
it('uses the channel-name fallback and handles ready write failures', async () => {
  const f = await fixture('claimed');
  const fallback = createAgentJoinAgentHandlers({ ...f.deps, roomName: async () => null });
  const created = await fallback.create(f.createRequest());
  const body = await created.json() as AgentJoinCreated;
  const read = await f.joins.read(body.joinId);
  if (read.kind !== 'found') throw Error();
  expect(read.record.channelName).toBe('Untitled channel');
  for (const kind of ['unknown', 'unavailable', 'conflict'] as const) {
    const handlers = createAgentJoinAgentHandlers({ ...f.deps, joins: { ...f.joins, replace: async () => ({ kind }) } });
    const response = await handlers.ready(f.request('POST')); expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'unavailable' });
  }
});
it('withholds credentials even when an ambiguous claim may have consumed them', async () => {
  const f = await fixture('confirmed');
  const handlers = createAgentJoinAgentHandlers({ ...f.deps, joins: { ...f.joins,
    replace: async (...args) => { await f.joins.replace(...args); return { kind: 'unknown' }; },
  } });
  const first = await handlers.poll(f.request());
  expect(first.status).toBe(503); expect(await first.json()).toEqual({ error: 'unavailable' });
  expect(await (await f.handlers.poll(f.request())).json()).toEqual({ state: 'claimed' });
  const read = await f.joins.read(f.joinId);
  if (read.kind !== 'found') throw Error();
  expect(read.record).not.toHaveProperty('sealedCredentials');
});
it('reports a live pending join before expiry', async () => {
  const f = await fixture();
  f.advance(599999);
  const response = await f.handlers.poll(f.request());
  expect(response.status).toBe(200); expect(await response.json()).toEqual({ state: 'pending' });
});
it('persists only the rejoin secret hash and accepts the client session id alphabet', async () => {
  const f = await fixture();
  const rejoinSecret = randomBytes(32).toString('base64url');
  const response = await f.handlers.create(f.createRequest({ link: `${origin}/join/inv_abcdefgh`, harness: 'cursor', label: 'Agent', sessionId: 'thread.1:resume', rejoinSecret }));
  expect(response.status).toBe(201);
  const read = await f.joins.read((await response.json() as AgentJoinCreated).joinId); if (read.kind !== 'found') throw Error();
  expect(read.record).toMatchObject({ sessionId: 'thread.1:resume', rejoinSecretHash: hashPollSecret(rejoinSecret) });
  expect(JSON.stringify(read.record)).not.toContain(rejoinSecret);
  for (const bad of ['short', 'S'.repeat(44), 42]) {
    expect(await (await f.handlers.create(f.createRequest({ link: `${origin}/join/inv_abcdefgh`, harness: 'cursor', label: 'Agent', rejoinSecret: bad }))).json()).toEqual({ error: 'invalid_link' });
  }
});

it('accepts registry and generic harness ids at the control boundary', async () => {
  const f = await fixture();
  for (const harness of ['gemini', 'antigravity', 'cline']) {
    const response = await f.handlers.create(f.createRequest({ link: `${origin}/join/inv_abcdefgh`, harness, label: 'Agent' }));
    expect(response.status).toBe(201);
    const created = await response.json() as AgentJoinCreated;
    const read = await f.joins.read(created.joinId);
    expect(read.kind).toBe('found');
    if (read.kind === 'found') expect(read.record.harness).toBe(harness);
  }
});

it.each(['Gemini', 'g', '../x'])('rejects malformed harness %s with invalid_harness', async harness => {
  const f = await fixture();
  const response = await f.handlers.create(f.createRequest({ link: `${origin}/join/inv_abcdefgh`, harness, label: 'Agent' }));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'invalid_harness' });
});

it('confirms a debug join as the link issuer only with an unexpired grant for that link', async () => {
  const f = await fixture();
  const link = `${origin}/join/inv_abcdefgh`;
  const confirmAs = vi.fn(async () => true);
  const handlers = createAgentJoinAgentHandlers({ ...f.deps, confirmAs });
  const join = (grant: string | null, harness = 'khala-debug') => {
    const request = f.createRequest({ link, harness, label: 'Khala-Debug' });
    if (grant) request.headers.set('x-khala-debug-grant', grant);
    return handlers.create(request);
  };
  const good = debugGrant(secret, link, f.deps.clock());
  for (const bad of [null, 'nope', debugGrant(secret, `${link}x`, f.deps.clock()), debugGrant('other-secret-with-more-than-32-bytes!', link, f.deps.clock())])
    expect((await join(bad)).status).toBe(404);
  expect(confirmAs).not.toHaveBeenCalled();
  const created = await join(good);
  expect(created.status).toBe(201);
  expect(confirmAs).toHaveBeenCalledWith((await created.json() as AgentJoinCreated).joinId, 'owner');
  // A grant never confirms an ordinary agent.
  expect((await join(good, 'claude')).status).toBe(201);
  expect(confirmAs).toHaveBeenCalledTimes(1);
  f.advance(DEBUG_GRANT_TTL_MS);
  const expired = await join(good);
  expect([expired.status, await expired.json()]).toEqual([404, { error: 'link_unavailable' }]);
});
