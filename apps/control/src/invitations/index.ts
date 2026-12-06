import type {
  Admission,
  AdmissionPort,
  AdmissionRejection,
  AuthPrincipal,
  CallOptions,
  ControlStore,
  DeviceId,
  IdentityPort,
  InviteState,
  OperationResult,
  OwnerId,
  RoomId,
  ChannelSummary,
  ShareGrant,
  TrustedClock,
} from '@khala/contracts/messaging/index';
import { admitInvite } from './admit';
import { inspectInvite } from './inspect';
import { type Digests, createDigests, validateOrigin } from './internal';
import { type AdmissionHistory, type AdmissionPolicy, DEFAULT_INVITE_LIFETIME_MS, inviteLifetimeError } from './policy';
import { personalLink } from './personal';
import { revokeInvite, shareInvite } from './share';

export type ShareInput = Readonly<{
  operationId: string;
  roomId: RoomId;
  /** Omitted means the product default: anyone with the link, no earlier history. */
  policy?: AdmissionPolicy;
  /** Omitted means the service default. Validate with `inviteLifetimeError` first. */
  lifetimeMs?: number;
}>;


export interface InvitationAuthority {
  canShare(
    input: Readonly<{ principal: AuthPrincipal; roomId: RoomId }>,
    options?: CallOptions,
  ): Promise<'allowed' | 'forbidden' | 'unavailable'>;
}

export type GatewayAdmission =
  | Readonly<{ kind: 'joined'; room: ChannelSummary; historyReady: boolean }>
  | Readonly<{ kind: 'unavailable' }>
  | Readonly<{ kind: 'outcome_unknown' }>
  | Readonly<{ kind: 'forbidden' }>;

export type GatewayLookup =
  | Readonly<{ kind: 'joined'; room: ChannelSummary; historyReady: boolean }>
  | Readonly<{ kind: 'absent' }>
  | Readonly<{ kind: 'unavailable' }>
  | Readonly<{ kind: 'outcome_unknown' }>;

export type GatewayInspection =
  | Readonly<{ kind: 'joined'; historyReady: boolean }>
  | Readonly<{ kind: 'absent' }>
  | Readonly<{ kind: 'unavailable' }>;

export type GatewayRequest = Readonly<{
  operationId: string;
  roomId: RoomId;
  principal: AuthPrincipal;
  deviceId: DeviceId;
  history: AdmissionHistory;
  inviteRevision: string;
  removalGeneration?: number;
  inviteCreatorOwnerId?: OwnerId;
}>;

/** Provider boundary: membership and key/history disclosure share one idempotent operation identity. */
export interface AdmissionGateway {
  inspectMembership(
    input: Readonly<{ roomId: RoomId; principal: AuthPrincipal; history: AdmissionHistory }>,
    options?: CallOptions,
  ): Promise<GatewayInspection>;
  admit(input: GatewayRequest, options?: CallOptions): Promise<GatewayAdmission>;
  lookup(input: GatewayRequest, options?: CallOptions): Promise<GatewayLookup>;
}

export type AdmissionServiceOptions = Readonly<{
  store: ControlStore;
  identity: IdentityPort;
  authority: InvitationAuthority;
  gateway: AdmissionGateway;
  clock: TrustedClock;
  origin: string;
  allowedOrigins: readonly string[];
  /** Deployment secret for purpose-separated HMACs. At least 32 bytes. */
  secret: string | Uint8Array;
  /**
   * Default lifetime of a new link (default 24 hours, at most 7 days). Business expiry is
   * retained in the record so inspection can distinguish it from revocation. Every link expires.
   */
  inviteLifetimeMs?: number;
  /** Fixed stage codes only; no room, owner, operation or invitation data. */
  diagnostic?: (stage: ShareDiagnosticStage) => void;
}>;

export type ShareDiagnosticStage =
  | 'identity_required' | 'identity_unavailable' | 'policy_invalid'
  | 'authority_forbidden' | 'authority_unavailable' | 'authority_error'
  | 'invite_read_unavailable' | 'invite_record_invalid'
  | 'invite_write_unavailable' | 'invite_write_unknown' | 'invite_write_mismatch';

export type AdmissionRuntime = AdmissionServiceOptions & Readonly<{ origin: string; digests: Digests; inviteLifetimeMs: number }>;

export interface AdmissionService extends AdmissionPort {
  share(input: ShareInput, options?: CallOptions): Promise<OperationResult<ShareGrant, AdmissionRejection>>;
  /** Stable for one authenticated human and room; membership is rechecked on every call. */
  personalLink(roomId: RoomId, options?: CallOptions, lifetimeMs?: number): Promise<OperationResult<ShareGrant, AdmissionRejection>>;
  revoke(
    input: Readonly<{ operationId: string; inviteRef: string }>,
    options?: CallOptions,
  ): Promise<OperationResult<null, AdmissionRejection>>;
}

export function createAdmissionService(options: AdmissionServiceOptions): AdmissionService {
  const inviteLifetimeMs = options.inviteLifetimeMs === undefined ? DEFAULT_INVITE_LIFETIME_MS : options.inviteLifetimeMs;
  if (inviteLifetimeError(inviteLifetimeMs)) throw new Error('inviteLifetimeMs must be a positive safe integer of at most 7 days; links always expire');
  const runtime: AdmissionRuntime = {
    ...options,
    inviteLifetimeMs,
    origin: validateOrigin(options.origin, options.allowedOrigins),
    digests: createDigests(options.secret),
  };
  return {
    share: (input, callOptions) => shareInvite(runtime, input, callOptions),
    personalLink: (roomId, callOptions, lifetimeMs) => personalLink(runtime, roomId, callOptions, lifetimeMs),
    inspect: (inviteRef: string, callOptions?: CallOptions): Promise<InviteState> => inspectInvite(runtime, inviteRef, callOptions),
    admit: (
      input: Readonly<{ operationId: string; inviteRef: string; deviceId: DeviceId }>,
      callOptions?: CallOptions,
    ): Promise<OperationResult<Admission, AdmissionRejection>> => admitInvite(runtime, input, callOptions),
    revoke: (input, callOptions) => revokeInvite(runtime, input, callOptions),
  };
}

export {
  DEFAULT_ADMISSION_POLICY,
  DEFAULT_INVITE_LIFETIME_MS,
  INVITE_LIFETIME_ERROR,
  MAX_INVITE_LIFETIME_MS,
  inviteLifetimeError,
  type AdmissionHistory,
  type AdmissionPolicy,
} from './policy';
