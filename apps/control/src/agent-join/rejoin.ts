import { createHash, createHmac } from 'node:crypto';
import type { JoinRecord } from './store';
import type { OwnerId } from '@khala/contracts/messaging/index';

/** A secret proves possession only within this room, harness and session. */
export function rejoinIdentity(record: JoinRecord): string | undefined {
  if (record.sessionId === undefined || record.rejoinSecretHash === undefined) return;
  return 'session.' + createHash('sha256').update(JSON.stringify([record.roomId, record.harness, record.sessionId, record.rejoinSecretHash])).digest('hex');
}
export const rejoinApprovalKey = (identity: string) => `agent-rejoin-approval.v1.${identity}`;
export const REJOIN_SECRET_GRACE_MS = 24 * 60 * 60 * 1000;
export function nextRejoinSecret(secret: string, identity: string, generation: number): string {
  return createHmac('sha256', secret).update('khala.agent.rejoin.rotation.v1\0').update(identity)
    .update('\0').update(String(generation)).digest('base64url');
}
export type RejoinApproval = {
  v: 1; ownerId: OwnerId; ownerLabel: string; generation: number;
  successorIdentity?: string; graceUntil?: string; previousIdentity?: string; revoked?: true;
  /** The identity the agent's account was first made from. A rotated secret changes `identity`, never the account. */
  accountIdentity?: string;
};
/** Approvals written before `accountIdentity` existed name the first identity as their predecessor after one rotation. */
export const accountIdentityOf = (identity: string, approval: RejoinApproval | undefined): string =>
  approval?.accountIdentity ?? approval?.previousIdentity ?? identity;
export function validRejoinApproval(value: unknown): value is RejoinApproval {
  if (!value || typeof value !== 'object') return false;
  const r = value as RejoinApproval;
  const successorValid = (!Object.hasOwn(r, 'successorIdentity') && !Object.hasOwn(r, 'graceUntil'))
    || typeof r.successorIdentity === 'string' && /^session\.[a-f0-9]{64}$/u.test(r.successorIdentity)
    && typeof r.graceUntil === 'string' && Number.isFinite(Date.parse(r.graceUntil));
  return r.v === 1 && typeof r.ownerId === 'string' && r.ownerId.length > 0 && typeof r.ownerLabel === 'string'
    && r.ownerLabel.length > 0 && (!Object.hasOwn(r, 'revoked') || r.revoked === true)
    && successorValid
    && (!Object.hasOwn(r, 'accountIdentity') || typeof r.accountIdentity === 'string' && /^session\.[a-f0-9]{64}$/u.test(r.accountIdentity))
    && (!Object.hasOwn(r, 'previousIdentity') || typeof r.previousIdentity === 'string' && /^session\.[a-f0-9]{64}$/u.test(r.previousIdentity))
    && Number.isSafeInteger(r.generation) && r.generation >= 0;
}
