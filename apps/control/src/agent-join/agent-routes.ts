import { isHarnessId } from '@khala/contracts/m1/harness';
import { agentConfirmPagePath, decodeAgentRejoinRequest, validAgentSessionId, validAgentRejoinSecret, type Harness, type AgentJoinCreated } from '@khala/contracts/m1/agent-join';
import { validateAgentName } from '@khala/contracts/messaging/agent-names';
import { rejoinApprovalKey, rejoinIdentity, validRejoinApproval } from './rejoin';
import { safeRead } from '../invitations/internal';
import { type ControlStore, type OwnerId, type RoomId } from '@khala/contracts/messaging/index';
import { consumeJoinBudget, consumeRejoinIdentityBudget, createJoinStore, effectiveState, isJoinId, JOIN_TTL_MS, hashPollSecret, openCredentials, pollSecretMatches, resolveJoinLink, sealInvite, type JoinRecord } from './store';
export { AGENT_JOIN_PATH } from '@khala/contracts/m1/agent-join';
export const AGENT_JOIN_POLL_PATH = '/api/agent/join/poll';
export const AGENT_JOIN_READY_PATH = '/api/agent/join/ready';
export const AGENT_REJOIN_PATH = '/api/agent/rejoin';
export type AgentJoinAgentDeps = Readonly<{
  joins: ReturnType<typeof createJoinStore>; store: ControlStore; clock: () => number;
  random: (bytes: number) => Uint8Array; origin: string; secret: string;
  autoConfirm?: (joinId: string) => Promise<boolean>;
  roomName(ownerId: OwnerId, roomId: RoomId): Promise<string | null>;
  /** Invites the agent as its owner, so no browser tab or device lock is needed to finish joining. */
  inviteAgent(ownerId: OwnerId, roomId: RoomId, userId: string): Promise<boolean>;
  announceRejoin(ownerId: OwnerId, roomId: RoomId, joinId: string, label: string): Promise<boolean>;
}>;
const headers = { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });
const error = (code: string, status: number) => json({ error: code }, status);
const empty = () => new Response(null, { status: 204, headers });

export function createAgentJoinAgentHandlers(deps: AgentJoinAgentDeps) {
  function guarded(method: string, handler: (request: Request) => Promise<Response>) {
    return async (request: Request): Promise<Response> => {
      try {
        if (request.method !== method) return error('method_not_allowed', 405);
        return await handler(request);
      } catch { return error('unavailable', 503); }
    };
  }
  async function authenticate(request: Request): Promise<{ record: JoinRecord; revision: string } | null> {
    const params = new URL(request.url).searchParams;
    const entries = [...params];
    if (entries.length !== 1 || entries[0]![0] !== 'joinId') return null;
    const joinId = params.get('joinId');
    const bearer = /^Bearer ([^\s]+)$/u.exec(request.headers.get('authorization') ?? '');
    if (!isJoinId(joinId) || !bearer) return null;
    const read = await deps.joins.read(joinId);
    if (read.kind !== 'found' || !pollSecretMatches(bearer[1]!, read.record.pollSecretHash)) return null;
    return read;
  }
  const create = guarded('POST', async request => {
    if (await consumeJoinBudget(deps, request.headers.get('x-nf-client-connection-ip') ?? 'unknown') === 'limited') return error('rate_limited', 429);
    if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return error('invalid_link', 400);
    let body: unknown;
    try { body = await request.json(); } catch { return error('invalid_link', 400); }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return error('invalid_link', 400);
    const r = body as Record<string, unknown>;
    if (Object.keys(r).some(key => !['link', 'harness', 'label', 'sessionId', 'rejoinSecret'].includes(key)) || !['link', 'harness', 'label'].every(key => Object.hasOwn(r, key)) || typeof r.link !== 'string') return error('invalid_link', 400);
    if (Object.hasOwn(r, 'sessionId') && !validAgentSessionId(r.sessionId)) return error('invalid_link', 400);
    if (Object.hasOwn(r, 'rejoinSecret') && !validAgentRejoinSecret(r.rejoinSecret)) return error('invalid_link', 400);
    if (!isHarnessId(r.harness)) return error('invalid_harness', 400);
    const label = validateAgentName(r.label);
    if (!label.ok || [...label.name].length > 40) return error('invalid_label', 400);
    const link = await resolveJoinLink({ ...deps, link: r.link });
    if (link.kind !== 'ok') return error(link.kind, link.kind === 'invalid_link' ? 400 : link.kind === 'link_unavailable' ? 404 : 503);
    const channelName = await deps.roomName(link.creatorOwnerId, link.roomId) ?? 'Untitled channel';
    const joinId = Buffer.from(deps.random(16)).toString('base64url');
    const pollSecret = Buffer.from(deps.random(32)).toString('base64url');
    const now = deps.clock();
    const record: JoinRecord = { joinId, pollSecretHash: hashPollSecret(pollSecret), roomId: link.roomId, channelName,
      ...(r.rejoinSecret === undefined ? {} : { rejoinSecretHash: hashPollSecret(r.rejoinSecret as string) }), ...(r.sessionId === undefined ? {} : { sessionId: r.sessionId as string }), label: label.name, harness: r.harness as Harness, state: 'pending', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + JOIN_TTL_MS).toISOString(),
      sealedInvite: sealInvite(deps.secret, joinId, link.inviteRef), issuerOwnerId: link.creatorOwnerId };
    if (await deps.joins.create(record) !== 'created') return error('unavailable', 503);
    if (deps.autoConfirm && !await deps.autoConfirm(joinId)) return error('unavailable', 503);
    const current = deps.autoConfirm ? await deps.joins.read(joinId) : undefined;
    if (current && current.kind !== 'found') return error('unavailable', 503);
    const result: AgentJoinCreated = { ...(current?.kind === 'found' && current.record.state === 'confirmed' ? { autoConfirmed: true } : {}), joinId, pollSecret, confirmUrl: deps.origin + agentConfirmPagePath(joinId), expiresAt: record.expiresAt };
    return json(result, 201);
  });
  const rejoin = guarded('POST', async request => {
    if (await consumeJoinBudget(deps, request.headers.get('x-nf-client-connection-ip') ?? 'unknown') === 'limited') return error('rate_limited', 429);
    if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return error('invalid_link', 400);
    let body: unknown;
    try { body = await request.json(); } catch { return error('invalid_link', 400); }
    const decoded = decodeAgentRejoinRequest(body);
    if (!decoded.ok) return error('invalid_link', 400);
    const r = decoded.value;
    const now = deps.clock();
    const identityRecord: JoinRecord = { joinId: 'AAAAAAAAAAAAAAAAAAAAAA', pollSecretHash: '0'.repeat(64), roomId: r.roomId,
      channelName: '', label: r.label, harness: r.harness, sessionId: r.sessionId, rejoinSecretHash: hashPollSecret(r.rejoinSecret),
      state: 'pending', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + JOIN_TTL_MS).toISOString() };
    const identity = rejoinIdentity(identityRecord);
    if (!identity) return error('rejoin_unavailable', 404);
    if (await consumeRejoinIdentityBudget(deps, identity) === 'limited') return error('rate_limited', 429);
    const approval = await safeRead(deps.store, rejoinApprovalKey(identity));
    if (approval.kind !== 'record' || !validRejoinApproval(approval.record.value) || approval.record.value.revoked) return error('rejoin_unavailable', 404);
    const joinId = Buffer.from(deps.random(16)).toString('base64url');
    const pollSecret = Buffer.from(deps.random(32)).toString('base64url');
    const record: JoinRecord = { ...identityRecord, joinId, channelName: await deps.roomName(approval.record.value.ownerId, r.roomId as RoomId) ?? 'Untitled channel',
      pollSecretHash: hashPollSecret(pollSecret) };
    if (await deps.joins.create(record) !== 'created') return error('rejoin_unavailable', 404);
    const refuse = async () => { await deps.joins.remove(joinId); return error('rejoin_unavailable', 404); };
    if (!deps.autoConfirm || !await deps.autoConfirm(joinId)) return await refuse();
    const current = await deps.joins.read(joinId);
    if (current.kind !== 'found' || current.record.state !== 'confirmed') return await refuse();
    if (!await deps.announceRejoin(approval.record.value.ownerId, r.roomId as RoomId, joinId, current.record.label)) return await refuse();
    const nextSecret = Buffer.from(deps.random(32)).toString('base64url');
    if (current.record.ownerId !== approval.record.value.ownerId || !current.record.rejoinApproval) return await refuse();
    const oldKey = rejoinApprovalKey(identity);
    const latestApproval = await safeRead(deps.store, oldKey);
    if (latestApproval.kind !== 'record' || !validRejoinApproval(latestApproval.record.value) || latestApproval.record.value.revoked
      || latestApproval.record.value.ownerId !== approval.record.value.ownerId) return await refuse();
    const nextIdentity = rejoinIdentity({ ...identityRecord, rejoinSecretHash: hashPollSecret(nextSecret) });
    if (!nextIdentity) return await refuse();
    const nextKey = rejoinApprovalKey(nextIdentity);
    const installed = await deps.store.compareAndSet({ key: nextKey, expectedRevision: null,
      operationId: `rejoin.rotate.${joinId}`, next: { value: { ...latestApproval.record.value, generation: latestApproval.record.value.generation + 1 }, expiresAt: null } });
    if (installed.kind !== 'applied') return await refuse();
    const revoked = await deps.store.compareAndSet({ key: oldKey, expectedRevision: latestApproval.record.revision,
      operationId: `rejoin.revoke.${joinId}`, next: { value: { ...latestApproval.record.value, revoked: true }, expiresAt: null } });
    if (revoked.kind !== 'applied') return await refuse();
    // New secret is returned once; only its hash is persisted in a future rejoin identity.
    const result: AgentJoinCreated = { autoConfirmed: true, joinId, pollSecret, confirmUrl: deps.origin + agentConfirmPagePath(joinId), expiresAt: record.expiresAt };
    return json({ ...result, rejoinSecret: nextSecret }, 201);
  });
  const poll = guarded('GET', async request => {
    const auth = await authenticate(request);
    if (!auth) return error('not_found', 404);
    const { record, revision } = auth;
    const state = effectiveState(record, deps.clock());
    if (state !== 'confirmed') return json({ state: state === 'ready' ? 'claimed' : state });
    const credentials = openCredentials(deps.secret, record.joinId, record.sealedCredentials ?? '');
    if (!credentials) return error('unavailable', 503);
    const next = { ...record, state: 'claimed' as const }; delete next.sealedCredentials;
    const write = await deps.joins.replace(record.joinId, revision, next, 'claim');
    if (write.kind === 'applied') return json({ state: 'confirmed', credentials });
    if (write.kind === 'conflict') {
      const read = await deps.joins.read(record.joinId);
      if (read.kind === 'found' && (read.record.state === 'claimed' || read.record.state === 'ready')) return json({ state: 'claimed' });
    }
    return error('unavailable', 503);
  });
  const ready = guarded('POST', async request => {
    const auth = await authenticate(request);
    if (!auth) return error('not_found', 404);
    const { record, revision } = auth;
    const state = effectiveState(record, deps.clock());
    if (state === 'ready') return empty();
    if (state !== 'claimed') return error('not_confirmed', 409);
    // Invite before marking ready: a failed invite leaves the join claimed, so the agent can retry ready.
    if (!record.ownerId || !record.agentUserId
      || !await deps.inviteAgent(record.ownerId as OwnerId, record.roomId as RoomId, record.agentUserId)) return error('unavailable', 503);
    const write = await deps.joins.replace(record.joinId, revision, { ...record, state: 'ready' }, 'ready');
    if (write.kind === 'applied') return empty();
    if (write.kind === 'conflict') {
      const read = await deps.joins.read(record.joinId);
      if (read.kind === 'found' && read.record.state === 'ready') return empty();
    }
    return error('unavailable', 503);
  });
  return { create, rejoin, poll, ready };
}
