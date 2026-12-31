import { accountIdentityOf, rejoinIdentity, rejoinApprovalKey, validRejoinApproval, type RejoinApproval } from './rejoin';
import { agentRemoved, readRoomRemovals, setAgentRemoved } from '../invitations/removals';
import { readApproveJoins } from '../invitations/approve-joins';
import { rememberAgentSession, rememberRoomAgent } from './session-status';
import { createHash } from 'node:crypto';
import type { AgentJoinView } from '@khala/contracts/m1/agent-join';
import { agentOwnerRecordKey, decodeAgentOwnerRecord, type AgentOwnerRecord } from '@khala/contracts/m1/participants';
import { freeAgentName } from '@khala/contracts/m1/channel-names';
import { suggestUsername } from '@khala/contracts/m1/names';
import { decodeProfileRecord, profileRecordKey } from '@khala/contracts/m1/profile';
import type { AuthPrincipal, ControlStore, DeviceId, OwnerId, RoomId } from '@khala/contracts/messaging/index';
import type { AuthService } from '../auth/index';
import type { AdmissionService, GatewayInspection } from '../invitations/index';
import { safeRead, writeAndResolve } from '../invitations/internal';
import { indexOwnerAgent } from './names';
import type { AgentProvisioner } from './provision';
import { createJoinStore, effectiveState, isJoinId, openInvite, sealCredentials, type JoinRecord } from './store';

export const AGENT_JOIN_HUMAN_VIEW_PATH = '/api/human/agent-join';
export const AGENT_JOIN_HUMAN_CONFIRM_PATH = '/api/human/agent-join/confirm';
export const AGENT_JOIN_HUMAN_STATUS_PATH = '/api/human/agent-join/status';
export type AgentJoinHumanDeps = Readonly<{
  auth: Pick<AuthService, 'authenticateRequest' | 'requireHumanMutation'>;
  joins: ReturnType<typeof createJoinStore>; store: ControlStore; clock: () => number;
  random: (bytes: number) => Uint8Array; sealSecret: string;
  inspectMembership(ownerId: OwnerId, roomId: RoomId): Promise<GatewayInspection>;
  /** The display names the channel's joined members hold there, read as `ownerId`; `null` when unavailable. */
  roomMemberNames(ownerId: OwnerId, roomId: RoomId): Promise<readonly string[] | null>;
  provisioner: AgentProvisioner;
  revokeAgentSession?: (userId: string, roomId: RoomId) => Promise<boolean>;
  /** `/join` admission as the requesting human, so a non-member confirmer is held to the same invite rules. */
  admissionFor(request: Request): Promise<Pick<AdmissionService, 'inspect' | 'admit'> | null>;
}>;
const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: {
  'cache-control': 'no-store', 'content-type': 'application/json', 'x-content-type-options': 'nosniff',
} });
const error = (status: number, code: string) => json(status, { error: code });
const unavailable = () => error(503, 'unavailable');

export function createAgentJoinHumanHandlers(deps: AgentJoinHumanDeps) {
  async function usernameOf(principal: Pick<AuthPrincipal, 'ownerId' | 'verifiedEmail'>, fallbackUsername?: string): Promise<string | null> {
    const read = await safeRead(deps.store, profileRecordKey(principal.ownerId));
    if (read.kind === 'unavailable') return null;
    if (read.kind === 'absent') return fallbackUsername ?? suggestUsername(principal.verifiedEmail);
    const decoded = decodeProfileRecord(read.record.value);
    return decoded.ok && decoded.value.ownerId === principal.ownerId ? decoded.value.username : null;
  }
  /**
   * A non-member may confirm through the invite the agent joined with, under the same
   * rules as `/join`: null when they may (`admit` then admits them), else the refusal.
   */
  async function inviteAccess(request: Request, principal: AuthPrincipal, record: JoinRecord, admit: boolean): Promise<Response | null> {
    const inviteRef = record.sealedInvite ? openInvite(deps.sealSecret, record.joinId, record.sealedInvite) : null;
    if (!inviteRef) return error(403, 'not_member');
    const admission = await deps.admissionFor(request);
    if (!admission) return unavailable();
    if (!admit) {
      const state = await admission.inspect(inviteRef);
      if (state === 'eligible' || state === 'already_joined') return null;
      return inviteRefusal(state);
    }
    // One operation per join and human, so a retried click resumes the same admission.
    const operationId = `agent-join.${record.joinId}.${createHash('sha256').update(principal.ownerId).digest('hex').slice(0, 16)}`;
    const result = await admission.admit({ operationId, inviteRef, deviceId: `agent-join.${record.joinId}` as DeviceId });
    return result.kind === 'ok' ? null : inviteRefusal(result.kind === 'rejected' ? result.code : 'unavailable');
  }
  function inviteRefusal(code: string): Response {
    if (code === 'identity_mismatch') return error(403, 'wrong_account');
    if (code === 'expired' || code === 'revoked') return error(410, 'invite_unavailable');
    if (code === 'auth_required') return error(401, 'signed_out');
    if (code === 'forbidden') return error(403, 'not_member');
    return unavailable();
  }
  function viewOf(record: JoinRecord): AgentJoinView {
    const state = effectiveState(record, deps.clock());
    return { joinId: record.joinId, label: record.label, harness: record.harness, channelName: record.channelName,
      roomId: record.roomId, state,
      ...(record.agentUserId ? { agentUserId: record.agentUserId } : {}),
      ...(record.failure ? { failure: record.failure } : {}),
    };
  }
  async function membership(principal: Pick<AuthPrincipal, 'ownerId'>, record: JoinRecord): Promise<Response | null> {
    const result = await deps.inspectMembership(principal.ownerId, record.roomId as RoomId);
    return result.kind === 'joined' ? null : result.kind === 'absent' ? error(403, 'not_member') : unavailable();
  }
  /** What the agent's account is derived from; null when the approval store is unavailable. */
  async function accountIdentity(record: JoinRecord, ownerId: OwnerId): Promise<string | null> {
    const identity = rejoinIdentity(record);
    if (identity === undefined) return record.joinId;
    const read = await safeRead(deps.store, rejoinApprovalKey(identity));
    if (read.kind === 'unavailable') return null;
    return accountIdentityOf(identity, read.kind === 'record' && validRejoinApproval(read.record.value) && read.record.value.ownerId === ownerId ? read.record.value : undefined);
  }
  async function confirm(joinId: string, principal: Pick<AuthPrincipal, 'ownerId' | 'verifiedEmail'>, approvedUsername?: string): Promise<Response> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const read = await deps.joins.read(joinId);
      if (read.kind !== 'found') return read.kind === 'absent' ? error(404, 'not_found') : unavailable();
      let { record, revision } = read;
      const denied = await membership(principal, record);
      if (denied) return denied;
      // Members only: an expired view names the agent and channel.
      if (effectiveState(record, deps.clock()) === 'expired') return json(200, viewOf(record));
      if (record.ownerId && record.ownerId !== principal.ownerId) return error(409, 'already_confirmed_by_other');
      if (record.state === 'confirmed' || record.state === 'claimed' || record.state === 'ready') {
        if (record.rejoinApproval && !await rememberApproval(record, record.rejoinApproval.ownerLabel, record.rejoinApproval.generation, true)) return unavailable();
        return json(200, viewOf(record));
      }
      if (!record.ownerId) {
        const locked = { ...record, ownerId: principal.ownerId };
        const result = await deps.joins.replace(joinId, revision, locked, 'owner');
        if (result.kind === 'conflict') continue;
        if (result.kind !== 'applied') return unavailable();
        record = locked; revision = result.revision;
      }
      const username = await usernameOf(principal, approvedUsername);
      if (!username) return unavailable();
      const identityId = await accountIdentity(record, principal.ownerId);
      if (identityId === null) return unavailable();
      const userId = deps.provisioner.agentUserId(identityId, principal.ownerId);
      // Only a human confirm (no approvedUsername) re-adds an agent someone removed (#1396).
      if (approvedUsername === undefined && !await setAgentRemoved(deps.store, record.roomId as RoomId, userId, false)) return unavailable();
      const existing = await safeRead(deps.store, agentOwnerRecordKey(userId));
      if (existing.kind === 'unavailable') return unavailable();
      const decoded = existing.kind === 'record' ? decodeAgentOwnerRecord(existing.record.value) : null;
      if (existing.kind === 'record' && (!decoded?.ok || decoded.value.ownerId !== principal.ownerId || decoded.value.harness !== record.harness)) return unavailable();
      const previous = decoded?.ok ? decoded.value : undefined;
      // A rejoining session keeps its name. Agent names are not unique across Khala, only within a
      // channel: a new agent takes its session title or default name, or the lowest free `-N` when someone here holds it.
      const rejoin = previous !== undefined;
      let name = previous?.label ?? (record.agentUserId === userId ? record.label : null);
      if (name === null) {
        const names = await deps.roomMemberNames(principal.ownerId, record.roomId as RoomId);
        if (!names) return unavailable();
        name = freeAgentName(username, record.harness, names, record.label);
      }
      const removal = await readRoomRemovals(deps.store, record.roomId as RoomId);
      if (removal === 'unavailable' || removal?.owners[principal.ownerId] && !removal.owners[principal.ownerId]!.complete) return unavailable();
      const issuedGeneration = removal?.generation ?? 0;
      if (!await rememberRoomAgent(deps.store, record.roomId as RoomId, principal.ownerId, userId)) return unavailable();
      const provisioned = await deps.provisioner.provision({ joinId, ...(record.sessionId === undefined ? {} : { identityId }), ownerId: principal.ownerId, label: name, roomId: record.roomId });
      if (provisioned.kind !== 'ok') return unavailable();
      const { credentials } = provisioned;
      if (credentials.userId !== userId) return unavailable();
      if (!await rememberAgentSession(deps.store, credentials, issuedGeneration)) return unavailable();
      const after = await readRoomRemovals(deps.store, record.roomId as RoomId);
      const deniedAfter = await membership(principal, record);
      if (after === 'unavailable' || deniedAfter || (after?.owners[principal.ownerId]?.generation ?? 0) > issuedGeneration) {
        if (!await deps.revokeAgentSession?.(credentials.userId, record.roomId as RoomId)) return unavailable();
        return deniedAfter ?? error(403, 'not_member');
      }
      const owner: AgentOwnerRecord = { matrixUserId: credentials.userId, ownerId: principal.ownerId,
        ownerLabel: username, harness: record.harness, label: name, createdAt: previous?.createdAt ?? new Date(deps.clock()).toISOString() };
      const mapped = await writeAndResolve(deps.store, { key: agentOwnerRecordKey(credentials.userId), expectedRevision: existing.kind === 'record' ? existing.record.revision : null,
        operationId: `agents.${createHash('sha256').update(credentials.userId).digest('hex')}.create.${Buffer.from(deps.random(8)).toString('hex')}`,
        next: { value: owner, expiresAt: null },
      });
      if (mapped.kind !== 'applied' && !(mapped.kind === 'conflict' && mapped.current?.value.ownerId === principal.ownerId && mapped.current.value.label === name)) return unavailable();
      if (effectiveState(record, deps.clock()) === 'expired') return json(200, viewOf(record));
      // Persist the cleanup pointer before making the claim permanent. A failed final
      // confirmation (including a process crash) remains a pending, expirable join.
      const staged: JoinRecord = { ...record, ...(rejoin ? { rejoin: true } : {}), label: name, agentUserId: userId };
      let stagedResult = await deps.joins.replace(joinId, revision, staged, 'name');
      if (stagedResult.kind === 'conflict') {
        const latest = await deps.joins.read(joinId);
        if (latest.kind !== 'found' || latest.record.ownerId !== principal.ownerId) return unavailable();
        if (['confirmed', 'claimed', 'ready'].includes(latest.record.state)) return json(200, viewOf(latest.record));
        if (latest.record.state !== 'pending' || effectiveState(latest.record, deps.clock()) === 'expired') return json(200, viewOf(latest.record));
        if (latest.record.agentUserId === userId && latest.record.label === name) stagedResult = { kind: 'applied', revision: latest.revision };
        else stagedResult = await deps.joins.replace(joinId, latest.revision, staged, 'name');
      }
      if (stagedResult.kind !== 'applied') return unavailable();
      record = staged; revision = stagedResult.revision;
      if (effectiveState(record, deps.clock()) === 'expired') { await deps.joins.read(joinId); return json(200, viewOf(record)); }
      if (approvedUsername !== undefined) {
        const approval = await safeRead(deps.store, rejoinApprovalKey(rejoinIdentity(record) ?? joinId));
        if (approval.kind !== 'record' || !validRejoinApproval(approval.record.value)
          || approval.record.value.revoked || approval.record.value.ownerId !== principal.ownerId) return unavailable();
      }
      const next: JoinRecord = { ...record, ...(rejoinIdentity(record) ? { rejoinApproval: { ownerLabel: username, generation: issuedGeneration } } : {}), label: name, ownerId: principal.ownerId, state: 'confirmed', agentUserId: credentials.userId,
        sealedCredentials: sealCredentials(deps.sealSecret, joinId, credentials) };
      const result = await deps.joins.replace(joinId, revision, next, 'confirm');
      if (result.kind === 'applied') {
        await indexOwnerAgent(deps.store, principal.ownerId, userId);
        if (!await rememberApproval(next, username, issuedGeneration, approvedUsername !== undefined)) return unavailable();
        return json(200, viewOf(next));
      }
      if (result.kind === 'conflict') {
        const latest = await deps.joins.read(joinId);
        if (latest.kind === 'found' && latest.record.ownerId === principal.ownerId
          && ['confirmed', 'claimed', 'ready'].includes(latest.record.state)) {
          await indexOwnerAgent(deps.store, principal.ownerId, userId);
          return json(200, viewOf(latest.record));
        }
      }
      return unavailable();
    }
    return unavailable();
  }
  async function rememberApproval(record: JoinRecord, ownerLabel: string, generation: number, repairOnly = false): Promise<boolean> {
    const identity = rejoinIdentity(record);
    if (!identity || !record.ownerId) return true;
    const key = rejoinApprovalKey(identity);
    const read = await safeRead(deps.store, key);
    if (read.kind === 'unavailable') return false;
    if (read.kind === 'record' && (!validRejoinApproval(read.record.value) || read.record.value.ownerId !== record.ownerId)) return false;
    // A confirmed retry repairs an absent grant; it never reverses a later revocation.
    if (read.kind === 'record' && (repairOnly || (read.record.value as RejoinApproval).generation > generation)) return true;
    const account = accountIdentityOf(identity, read.kind === 'record' ? read.record.value as RejoinApproval : undefined);
    const value: RejoinApproval = { v: 1, ownerId: record.ownerId as OwnerId, ownerLabel, generation, ...(account === identity ? {} : { accountIdentity: account }) };
    const result = await writeAndResolve(deps.store, { key, expectedRevision: read.kind === 'record' ? read.record.revision : null,
      operationId: `rejoin.${record.joinId}`, next: { value, expiresAt: null } });
    return result.kind === 'applied' || result.kind === 'conflict' && validRejoinApproval(result.current?.value)
      && result.current.value.ownerId === record.ownerId && !result.current.value.revoked && result.current.value.generation >= generation;
  }
  /** Internal only: this is wired to agent creation, never exposed as a human route. */
  async function autoConfirm(joinId: string): Promise<boolean> {
    const read = await deps.joins.read(joinId);
    if (read.kind !== 'found') throw Error('unavailable');
    const identity = rejoinIdentity(read.record);
    if (!identity) return true;
    const approval = await safeRead(deps.store, rejoinApprovalKey(identity));
    if (approval.kind === 'absent') return true;
    if (approval.kind !== 'record' || !validRejoinApproval(approval.record.value)) throw Error('unavailable');
    const grant = approval.record.value;
    if (grant.revoked) return true;
    const removals = await readRoomRemovals(deps.store, read.record.roomId as RoomId);
    if (removals === 'unavailable') throw Error('unavailable');
    const removal = removals?.owners[grant.ownerId];
    if (removal && (!removal.complete || removal.generation > grant.generation)) return true;
    const agentGone = await agentRemoved(deps.store, read.record.roomId as RoomId, deps.provisioner.agentUserId(accountIdentityOf(identity, grant), grant.ownerId));
    if (agentGone === 'unavailable') throw Error('unavailable');
    if (agentGone) return true;
    const response = await confirm(joinId, { ownerId: grant.ownerId, verifiedEmail: '' }, grant.ownerLabel);
    // Losing membership never reuses approval; the ordinary human flow can authorize anew.
    if (response.status === 403) {
      const result = await writeAndResolve(deps.store, { key: rejoinApprovalKey(identity), expectedRevision: approval.record.revision,
        operationId: `rejoin.revoke.${joinId}`, next: { value: { ...grant, revoked: true }, expiresAt: null } });
      return result.kind === 'applied' || result.kind === 'conflict';
    }
    return response.ok;
  }
  /** Internal only: the owner's Debug switch is their confirmation (agent-routes checks the grant first). */
  const confirmAs = async (joinId: string, ownerId: OwnerId): Promise<boolean> => (await confirm(joinId, { ownerId, verifiedEmail: '' })).ok;
  const handler = (mutation: boolean) => async (request: Request): Promise<Response> => {
    try {
      if (request.method !== (mutation ? 'POST' : 'GET')) return error(405, 'method_not_allowed');
      let principal: AuthPrincipal;
      if (mutation) {
        const auth = await deps.auth.requireHumanMutation(request);
        if (auth.kind === 'unavailable') return unavailable();
        if (auth.kind === 'rejected') return error(auth.code === 'signed_out' ? 401 : auth.code === 'not_a_mutation' ? 405 : 403,
          auth.code === 'not_a_mutation' ? 'method_not_allowed' : auth.code);
        principal = auth.context.principal;
      } else {
        const auth = await deps.auth.authenticateRequest(request);
        if (auth.kind !== 'authenticated') return auth.kind === 'signed_out' ? error(401, 'signed_out') : unavailable();
        principal = auth.context.principal;
      }
      const params = new URL(request.url).searchParams;
      const keys = [...params.keys()], joinId = params.get('joinId');
      if (keys.length !== 1 || keys[0] !== 'joinId' || !isJoinId(joinId)) return error(404, 'not_found');
      const read = await deps.joins.read(joinId);
      if (read.kind !== 'found') return read.kind === 'absent' ? error(404, 'not_found') : unavailable();
      let denied = await membership(principal, read.record);
      // Only this human route, on a pending join, ever admits; autoConfirm calls confirm() directly and never does.
      const joining = denied?.status === 403 && read.record.state === 'pending' && effectiveState(read.record, deps.clock()) === 'pending';
      if (joining) denied = await inviteAccess(request, principal, read.record, mutation);
      // confirm() keeps its own checks (expiry, membership, owner); it now runs after any admission.
      if (mutation) return joining && denied ? denied : await confirm(joinId, principal);
      if (denied) return denied;
      const view: AgentJoinView = { ...viewOf(read.record), ...(joining ? { access: 'join' as const } : {}) };
      // Approve joins off: a member opening the confirm page for an agent using their own link needs no click.
      // Never for a non-member or a revoked link, and an unreadable setting keeps the click.
      if (!joining && view.state === 'pending' && read.record.issuerOwnerId === principal.ownerId
        && await readApproveJoins(deps.store, read.record.roomId as RoomId) === false
        && await inviteAccess(request, principal, read.record, false) === null) view.access = 'auto';
      if (view.state === 'pending') {
        const username = await usernameOf(principal);
        if (!username) return unavailable();
        // The name it will join as, as confirm() picks it: a rejoining agent keeps its current name (owner renames
        // included); a new one takes its session title or default, numbered when someone in this channel holds it.
        const userId = deps.provisioner.agentUserId(await accountIdentity(read.record, principal.ownerId) ?? joinId, principal.ownerId);
        const owned = await safeRead(deps.store, agentOwnerRecordKey(userId));
        const previous = owned.kind === 'record' ? decodeAgentOwnerRecord(owned.record.value) : null;
        if (previous?.ok && previous.value.ownerId === principal.ownerId) view.label = previous.value.label;
        else {
          const names = await deps.roomMemberNames(principal.ownerId, read.record.roomId as RoomId);
          view.label = freeAgentName(username, read.record.harness, names ?? [], read.record.label);
        }
      }
      return json(200, view);
    } catch { return unavailable(); }
  };
  return { view: handler(false), confirm: handler(true), status: handler(false), autoConfirm, confirmAs };
}
