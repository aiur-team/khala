import { DEBUG_GRANT_HEADER, DEBUG_HARNESS, isHarnessId } from '@khala/contracts/m1/harness';
import { debugGrantValid } from './debug-grant';
import { AGENT_REJOIN_ROTATION_HEADER, agentConfirmPagePath, decodeAgentRejoinRequest, isAgentJoinFailure, validAgentSessionId, validAgentRejoinSecret, type Harness, type AgentJoinCreated } from '@khala/contracts/m1/agent-join';
import { validateAgentName } from '@khala/contracts/messaging/agent-names';
import { accountIdentityOf, nextRejoinSecret, REJOIN_SECRET_GRACE_MS, rejoinApprovalKey, rejoinIdentity, validRejoinApproval, type RejoinApproval } from './rejoin';
import { safeRead } from '../invitations/internal';
import { type ControlStore, type OwnerId, type RoomId } from '@khala/contracts/messaging/index';
import { consumeJoinBudget, consumeRejoinIdentityBudget, createJoinStore, effectiveState, isJoinId, JOIN_TTL_MS, hashPollSecret, openCredentials, pollSecretMatches, resolveJoinLink, sealInvite, type JoinRecord } from './store';
export { AGENT_JOIN_PATH } from '@khala/contracts/m1/agent-join';
export const AGENT_JOIN_POLL_PATH = '/api/agent/join/poll';
export const AGENT_JOIN_READY_PATH = '/api/agent/join/ready';
export const AGENT_JOIN_FAILED_PATH = '/api/agent/join/failed';
export const AGENT_REJOIN_PATH = '/api/agent/rejoin';
export type AgentJoinAgentDeps = Readonly<{
  joins: ReturnType<typeof createJoinStore>; store: ControlStore; clock: () => number;
  random: (bytes: number) => Uint8Array; origin: string; homeserver: string; secret: string;
  autoConfirm?: (joinId: string) => Promise<boolean>;
  /** Confirms a join as the member who switched Debug on; only for a join carrying control's debug grant. */
  confirmAs?: (joinId: string, ownerId: OwnerId) => Promise<boolean>;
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
    const debug = r.harness === DEBUG_HARNESS;
    // `link_unavailable` sends a reconnecting debug agent on to /rejoin, where its saved secret authorizes it.
    if (debug && !debugGrantValid(deps.secret, r.link, request.headers.get(DEBUG_GRANT_HEADER), deps.clock())) return error('link_unavailable', 404);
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
    // The link's issuer is the member who switched Debug on: control minted it for them with the grant.
    if (debug && !await deps.confirmAs?.(joinId, link.creatorOwnerId)) return error('unavailable', 503);
    if (deps.autoConfirm && !await deps.autoConfirm(joinId)) return error('unavailable', 503);
    const current = deps.autoConfirm ? await deps.joins.read(joinId) : undefined;
    if (current && current.kind !== 'found') return error('unavailable', 503);
    const result: AgentJoinCreated = { ...(current?.kind === 'found' && current.record.state === 'confirmed' ? { autoConfirmed: true } : {}), joinId, pollSecret, confirmUrl: deps.origin + agentConfirmPagePath(joinId), expiresAt: record.expiresAt, homeserver: deps.homeserver };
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
    const rotates = request.headers.get(AGENT_REJOIN_ROTATION_HEADER) === '1';
    const now = deps.clock();
    const identityRecord: JoinRecord = { joinId: 'AAAAAAAAAAAAAAAAAAAAAA', pollSecretHash: '0'.repeat(64), roomId: r.roomId,
      channelName: '', label: r.label, harness: r.harness, sessionId: r.sessionId, rejoinSecretHash: hashPollSecret(r.rejoinSecret),
      state: 'pending', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + JOIN_TTL_MS).toISOString() };
    const identity = rejoinIdentity(identityRecord);
    if (!identity) return error('rejoin_unavailable', 404);
    if (await consumeRejoinIdentityBudget(deps, identity) === 'limited') return error('rate_limited', 429);
    const approval = await safeRead(deps.store, rejoinApprovalKey(identity));
    if (approval.kind !== 'record' || !validRejoinApproval(approval.record.value) || approval.record.value.revoked
      || approval.record.value.graceUntil && Date.parse(approval.record.value.graceUntil) <= now) return error('rejoin_unavailable', 404);
    const joinId = Buffer.from(deps.random(16)).toString('base64url');
    const pollSecret = Buffer.from(deps.random(32)).toString('base64url');
    const record: JoinRecord = { ...identityRecord, joinId, channelName: await deps.roomName(approval.record.value.ownerId, r.roomId as RoomId) ?? 'Untitled channel',
      pollSecretHash: hashPollSecret(pollSecret) };
    if (await deps.joins.create(record) !== 'created') return error('rejoin_unavailable', 404);
    const refuse = async () => { await deps.joins.remove(joinId); return error('rejoin_unavailable', 404); };
    if (!deps.autoConfirm || !await deps.autoConfirm(joinId)) return await refuse();
    const current = await deps.joins.read(joinId);
    if (current.kind !== 'found' || current.record.state !== 'confirmed') return await refuse();
    if (current.record.ownerId !== approval.record.value.ownerId || !current.record.rejoinApproval) return await refuse();
    const oldKey = rejoinApprovalKey(identity);
    const latestApproval = await safeRead(deps.store, oldKey);
    if (latestApproval.kind !== 'record' || !validRejoinApproval(latestApproval.record.value) || latestApproval.record.value.revoked
      || latestApproval.record.value.ownerId !== approval.record.value.ownerId
      || latestApproval.record.value.graceUntil && Date.parse(latestApproval.record.value.graceUntil) <= deps.clock()) return await refuse();
    const result: AgentJoinCreated = { autoConfirmed: true, joinId, pollSecret, confirmUrl: deps.origin + agentConfirmPagePath(joinId), expiresAt: record.expiresAt };
    if (!rotates) {
      // Clients released before rotation never save a rotated secret, so theirs must stay valid.
      // A rotation still in grace (started before this client was recognised) is cancelled.
      if (latestApproval.record.value.successorIdentity) {
        const kept = { ...latestApproval.record.value }; delete kept.successorIdentity; delete kept.graceUntil;
        const restored = await deps.store.compareAndSet({ key: oldKey, expectedRevision: latestApproval.record.revision,
          operationId: `rejoin.keep.${joinId}`, next: { value: kept, expiresAt: null } });
        if (restored.kind !== 'applied') {
          const raced = await safeRead(deps.store, oldKey);
          if (raced.kind !== 'record' || !validRejoinApproval(raced.record.value) || raced.record.value.revoked
            || raced.record.value.ownerId !== approval.record.value.ownerId || raced.record.value.graceUntil) return await refuse();
        }
      }
      if (!await deps.announceRejoin(approval.record.value.ownerId, r.roomId as RoomId, joinId, current.record.label)) return await refuse();
      return json(result, 201);
    }
    const nextSecret = nextRejoinSecret(deps.secret, identity, latestApproval.record.value.generation);
    const nextIdentity = rejoinIdentity({ ...identityRecord, rejoinSecretHash: hashPollSecret(nextSecret) });
    if (!nextIdentity) return await refuse();
    let activeApproval: { value: RejoinApproval; revision: string } = { value: latestApproval.record.value, revision: latestApproval.record.revision };
    if (activeApproval.value.successorIdentity) {
      if (activeApproval.value.successorIdentity !== nextIdentity || !activeApproval.value.graceUntil
        || Date.parse(activeApproval.value.graceUntil) <= deps.clock()) return await refuse();
    } else {
      const graceUntil = new Date(deps.clock() + REJOIN_SECRET_GRACE_MS).toISOString();
      const rotated = await deps.store.compareAndSet({ key: oldKey, expectedRevision: activeApproval.revision,
        operationId: `rejoin.rotate.${joinId}`, next: { value: { ...activeApproval.value, successorIdentity: nextIdentity, graceUntil }, expiresAt: graceUntil } });
      if (rotated.kind === 'applied') activeApproval = { value: rotated.record.value as RejoinApproval, revision: rotated.record.revision };
      else {
        const raced = await safeRead(deps.store, oldKey);
        if (raced.kind !== 'record' || !validRejoinApproval(raced.record.value) || raced.record.value.revoked
          || raced.record.value.ownerId !== approval.record.value.ownerId || raced.record.value.successorIdentity !== nextIdentity
          || !raced.record.value.graceUntil || Date.parse(raced.record.value.graceUntil) <= deps.clock()) return await refuse();
        activeApproval = { value: raced.record.value, revision: raced.record.revision };
      }
    }
    const nextKey = rejoinApprovalKey(nextIdentity);
    const nextValue = { v: 1 as const, ownerId: activeApproval.value.ownerId, ownerLabel: activeApproval.value.ownerLabel,
      generation: activeApproval.value.generation + 1, previousIdentity: identity,
      accountIdentity: accountIdentityOf(identity, activeApproval.value) };
    const installed = await deps.store.compareAndSet({ key: nextKey, expectedRevision: null,
      operationId: `rejoin.install.${identity}`, next: { value: nextValue, expiresAt: null } });
    if (installed.kind !== 'applied') {
      const existing = await safeRead(deps.store, nextKey);
      if (existing.kind !== 'record' || !validRejoinApproval(existing.record.value) || existing.record.value.revoked
        || existing.record.value.ownerId !== nextValue.ownerId || existing.record.value.generation !== nextValue.generation
        || existing.record.value.previousIdentity !== identity) return await refuse();
    }
    const previousIdentity = activeApproval.value.previousIdentity;
    if (previousIdentity) {
      const previousKey = rejoinApprovalKey(previousIdentity);
      const previous = await safeRead(deps.store, previousKey);
      if (previous.kind === 'unavailable') return await refuse();
      if (previous.kind === 'record' && validRejoinApproval(previous.record.value) && !previous.record.value.revoked) {
        const invalidated = await deps.store.compareAndSet({ key: previousKey, expectedRevision: previous.record.revision,
          operationId: `rejoin.used.${identity}`, next: { value: { ...previous.record.value, revoked: true }, expiresAt: null } });
        if (invalidated.kind !== 'applied') {
          const confirmed = await safeRead(deps.store, previousKey);
          if (confirmed.kind === 'unavailable' || confirmed.kind === 'record'
            && (!validRejoinApproval(confirmed.record.value) || !confirmed.record.value.revoked)) return await refuse();
        }
      }
    }
    if (!await deps.announceRejoin(activeApproval.value.ownerId, r.roomId as RoomId, joinId, current.record.label)) return await refuse();
    // Deterministic within this approval generation, so a lost 201 can be retried.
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
    const next = { ...record, state: 'ready' as const }; delete next.failure;
    const write = await deps.joins.replace(record.joinId, revision, next, 'ready');
    if (write.kind === 'applied') return empty();
    if (write.kind === 'conflict') {
      const read = await deps.joins.read(record.joinId);
      if (read.kind === 'found' && read.record.state === 'ready') return empty();
    }
    return error('unavailable', 503);
  });
  const failed = guarded('POST', async request => {
    const auth = await authenticate(request);
    if (!auth) return error('not_found', 404);
    let reason: unknown;
    try { reason = (await request.json() as { reason?: unknown } | null)?.reason; } catch { /* Refused below. */ }
    if (!isAgentJoinFailure(reason)) return error('invalid_reason', 400);
    const { record, revision } = auth;
    // An agent that became ready was invited; trouble after that is not a failed join.
    if (record.state === 'ready') return empty();
    if (record.state !== 'claimed') return error('not_confirmed', 409);
    const write = await deps.joins.replace(record.joinId, revision, { ...record, failure: reason }, 'failed');
    return write.kind === 'applied' ? empty() : error('unavailable', 503);
  });
  return { create, rejoin, poll, ready, failed };
}
