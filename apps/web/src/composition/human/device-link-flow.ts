// Linking one person's devices (#1420). A linked device reads earlier history, hands it to agents, and links the next
// device; it is done once per device, not per channel. Either device asks and the other shows a prompt; then both show
// the same emoji (Matrix self-verification). The device that has the account's keys signs the other one and sends it
// those keys and the backup key over Olm. If neither has them, the approving device makes new ones (`account-keys.ts`).
// The server holds the key backup only encrypted. No recovery key, no escrow (P14 revised).

import type { MatrixClient } from 'matrix-js-sdk';
import {
  CryptoEvent,
  VerificationPhase,
  VerificationRequestEvent,
  VerifierEvent,
  type CryptoApi,
  type ShowSasCallbacks,
  type VerificationRequest,
  type Verifier,
} from 'matrix-js-sdk/lib/crypto-api';
import { holdsAccountKeys, type AccountKeyCrypto } from './account-keys';
import { ASK_TTL_MS, deviceKind, type DeviceKind, type LinkAsk, type LinkNews, type LinkSignals } from './device-link-signals';

export type DeviceLinkFailure = 'no_answer' | 'mismatch' | 'stopped' | 'error';
export type DeviceLinkState =
  | { kind: 'idle' }
  /** This device asked; another one has to approve. */
  | { kind: 'waiting' }
  /** Another device asked. `unlinksOthers`: approving here makes new account keys, so earlier links end. */
  | { kind: 'incoming'; from: DeviceKind; unlinksOthers: boolean }
  | { kind: 'connecting' }
  | { kind: 'compare'; sas: ShowSasCallbacks }
  /** The emoji are confirmed on this device; the other one is next. */
  | { kind: 'confirmed' }
  | { kind: 'linked' }
  | { kind: 'failed'; reason: DeviceLinkFailure };

/** `pushSecretToVerifiedDevices` is public on the rust backend `getCrypto()` returns, though not on `CryptoApi`. */
export type LinkCrypto = AccountKeyCrypto & Pick<CryptoApi, 'requestDeviceVerification' | 'getVerificationRequestsToDeviceInProgress'
  | 'getUserDeviceInfo' | 'getDeviceVerificationStatus' | 'getKeyBackupInfo' | 'isKeyBackupTrusted' | 'checkKeyBackupAndEnable' | 'restoreKeyBackup'>
  & { pushSecretToVerifiedDevices(name: string): Promise<void> };
export type CrossSigningResult = 'present' | 'foreign' | 'bootstrapped' | 'failed';
export type SettledStorage = Pick<Storage, 'getItem' | 'setItem'>;

export type DeviceLinkOptions = Readonly<{
  client: Pick<MatrixClient, 'on' | 'off' | 'getUserId' | 'getDeviceId'>;
  crypto: LinkCrypto;
  crossSigning: CrossSigningResult;
  signals: LinkSignals;
  /** Makes new account keys on this device, for when no device that has them takes part. */
  replaceAccountKeys(): Promise<void>;
  /** Makes sure that this page receives, called while it waits for an answer (`live-sync.ts`). */
  refresh?(): void;
  store?: SettledStorage | null;
}>;

export type DeviceLink = Readonly<{
  state(): DeviceLinkState;
  /** Whether this device is linked; null while that is unknown. */
  linked(): boolean | null;
  subscribe(listener: () => void): () => void;
  /** Asks this person's other devices to link with this one, or approves the one that is asking if that costs nothing. */
  start(): void;
  approve(): void;
  confirm(): void;
  dismiss(): void;
  dispose(): void;
}>;

/** What a linked device hands over. The backup key unlocks history; the signing keys let the new device link others. */
const SECRETS = ['m.megolm_backup.v1', 'm.cross_signing.master', 'm.cross_signing.self_signing', 'm.cross_signing.user_signing'];
/** A reload of the other device loses its prompt; asking again brings it back. */
const ASK_AGAIN_MS = 15_000;
/** The other device signs this one right after the emoji are confirmed on both. */
const SIGNED_WITHIN_MS = 15_000;

function until(request: VerificationRequest, done: () => boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (request.phase === VerificationPhase.Cancelled) { stop(); reject(new Error('verification cancelled')); }
      else if (done()) { stop(); resolve(); }
    };
    const stop = () => { request.off(VerificationRequestEvent.Change, check); };
    request.on(VerificationRequestEvent.Change, check);
    check();
  });
}

/** Only the device that sent the request starts the emoji, so the two never race to start. */
async function sasVerifier(request: VerificationRequest): Promise<Verifier> {
  if (request.initiatedByMe) {
    await until(request, () => request.phase === VerificationPhase.Ready);
    return request.startVerification('m.sas.v1');
  }
  await request.accept();
  await until(request, () => request.verifier !== undefined);
  return request.verifier!;
}

function failureOf(request: VerificationRequest | null): DeviceLinkFailure {
  if (request?.phase !== VerificationPhase.Cancelled) return 'error';
  if (request.cancellationCode === 'm.mismatched_sas') return 'mismatch';
  return request.cancellationCode === 'm.timeout' ? 'no_answer' : 'stopped';
}

// Requests that are over, per account: answered here ("Not mine" included) or taken back. They stay hidden after a
// reload, for which Synapse replays the sync responses of the last two minutes. Storage is optional (#1451).
const SETTLED_KEY = 'khala.device-link.settled.v1';
function settledStorage(): SettledStorage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}
function settledRequests(store: SettledStorage | null, userId: string) {
  const key = `${SETTLED_KEY}:${userId}`;
  let ids: string[] = [];
  try {
    const value = JSON.parse(store?.getItem(key) ?? '[]') as unknown;
    if (Array.isArray(value)) ids = value.filter((id): id is string => typeof id === 'string');
  } catch { /* Starts empty. */ }
  return {
    has: (id: string) => ids.includes(id),
    add(id: string) {
      if (ids.includes(id)) return;
      ids = [...ids, id].slice(-50);
      try { store?.setItem(key, JSON.stringify(ids)); } catch { /* Remembered until the page closes. */ }
    },
  };
}

export async function createDeviceLink({ client, crypto, crossSigning, signals, replaceAccountKeys, refresh, store = settledStorage() }: DeviceLinkOptions): Promise<DeviceLink> {
  const userId = client.getUserId()!, deviceId = client.getDeviceId()!;
  const settled = settledRequests(store, userId);
  let state: DeviceLinkState = { kind: 'idle' };
  let linked: boolean | null = null;
  const listeners = new Set<() => void>();
  const publish = () => { for (const listener of listeners) listener(); };
  const set = (next: DeviceLinkState) => { state = next; publish(); };

  /** This device's own request, while it waits for an answer. */
  let asking: { repeat(): void; stop(): void } | null = null;
  /** The request that the prompt shows. */
  let prompt: { id: string; deviceId: string | undefined; approve(): void; decline?(): void; expiry?: ReturnType<typeof setTimeout> } | null = null;
  /** The emoji comparison under way. */
  let attempt: { otherDevice: string | undefined; stop: AbortController } | null = null;
  const lastAsk = new Map<string, string>();
  let announceBackup = false;

  const readLinked = async () => {
    const status = await crypto.getDeviceVerificationStatus(userId, deviceId).catch(() => null);
    const next = status ? status.crossSigningVerified : linked;
    if (next !== linked) { linked = next; publish(); }
  };

  async function signed(): Promise<boolean> {
    for (const end = Date.now() + SIGNED_WITHIN_MS; ;) {
      await readLinked();
      if (linked || Date.now() > end) return linked === true;
      await new Promise(resolve => setTimeout(resolve, 500));
      await crypto.getUserDeviceInfo([userId], true);
    }
  }

  async function link(otherDevice: string | undefined, begin: (stopped: AbortSignal) => Promise<VerificationRequest>): Promise<void> {
    const stop = new AbortController();
    const current = attempt = { otherDevice, stop };
    clearTimeout(prompt?.expiry);
    prompt = null;
    let request: VerificationRequest | null = null;
    const cancel = () => { void request?.cancel().catch(() => undefined); };
    stop.signal.addEventListener('abort', cancel);
    const show = (next: DeviceLinkState) => { if (!stop.signal.aborted) set(next); };
    show({ kind: 'connecting' });
    try {
      request = await begin(stop.signal);
      stop.signal.throwIfAborted();
      const verifier = await sasVerifier(request);
      verifier.on(VerifierEvent.ShowSas, sas => show({ kind: 'compare', sas }));
      await verifier.verify();
      announceBackup = true;
      if ((await crypto.getCrossSigningStatus()).privateKeysCachedLocally.selfSigningKey) {
        for (const name of SECRETS) await crypto.pushSecretToVerifiedDevices(name).catch(() => undefined);
      }
      show(await signed() ? { kind: 'linked' } : { kind: 'failed', reason: 'error' });
    } catch {
      if (stop.signal.aborted) cancel();
      else show({ kind: 'failed', reason: failureOf(request) });
    } finally { if (attempt === current) attempt = null; }
  }

  /** The approving device sends the only verification request; the SDK cancels two that cross. */
  const approveAsk = (ask: LinkAsk) => link(ask.deviceId, async stopped => {
    if (await holdsAccountKeys(crypto, userId)) await keepBackup();
    else if (!ask.holdsKeys) { stopped.throwIfAborted(); await replaceAccountKeys(); }
    stopped.throwIfAborted();
    await crypto.getUserDeviceInfo([userId], true);
    return crypto.requestDeviceVerification(userId, ask.deviceId);
  });
  const acceptRequest = (request: VerificationRequest) => link(request.otherDeviceId, async () => {
    // The approving device may just have made new account keys. Comparing emoji confirms the ones known here.
    await crypto.userHasCrossSigningKeys(userId, true);
    return request;
  });

  /** A device that has the account's keys keeps a backup that every linked device can read. */
  async function keepBackup(): Promise<void> {
    const info = await crypto.getKeyBackupInfo();
    if (info && (await crypto.isKeyBackupTrusted(info)).trusted) return;
    // Another device may have replaced the account's keys and the backup since; then this one leaves both alone.
    if (await holdsAccountKeys(crypto, userId)) await crypto.resetKeyBackup();
  }
  const restore = () => { void crypto.checkKeyBackupAndEnable().then(() => crypto.restoreKeyBackup()).catch(() => undefined); };

  /** Whether another device is signed with account keys that approving on this one would replace. */
  async function wouldUnlinkOthers(ask: LinkAsk): Promise<boolean> {
    if (ask.holdsKeys || await holdsAccountKeys(crypto, userId)) return false;
    const mine = (await crypto.getUserDeviceInfo([userId], true)).get(userId)?.keys() ?? [];
    const others = [...mine].filter(id => id !== deviceId && id !== ask.deviceId);
    const statuses = await Promise.all(others.map(id => crypto.getDeviceVerificationStatus(userId, id)));
    return statuses.some(status => status?.signedByOwner);
  }

  function hidePrompt(id = prompt?.id): void {
    if (!prompt || prompt.id !== id) return;
    clearTimeout(prompt.expiry);
    prompt = null;
    if (state.kind === 'incoming') set({ kind: asking ? 'waiting' : 'idle' });
  }

  function approve(): void {
    if (!prompt || attempt) return;
    asking?.stop();
    prompt.approve();
  }

  function asked(ask: LinkAsk): void {
    if (settled.has(ask.id)) {
      // The other device leaves the answer to this one, which won't give it: asking again hands it the prompt.
      if (asking && deviceId < ask.deviceId) asking.repeat();
      return;
    }
    const repeated = lastAsk.get(ask.deviceId) === ask.id;
    lastAsk.set(ask.deviceId, ask.id);
    if (attempt) {
      // A new request from the device being linked means that its page was reloaded: this attempt is over.
      if (repeated || attempt.otherDevice !== ask.deviceId) return;
      attempt.stop.abort();
      attempt = null;
    }
    const yields = asking !== null && deviceId > ask.deviceId;
    if (yields && !repeated) {
      // Both devices were tapped. Exactly one may go on, so they agree on which: the other one, given a request.
      asking?.repeat();
      return;
    }
    // Still asking after that: the other one can't answer, so this one offers Approve too (#1518).
    // One prompt at a time. A third device asks again until its turn comes.
    if (prompt && prompt.deviceId !== ask.deviceId) return;
    const expiry = setTimeout(() => hidePrompt(ask.id), ASK_TTL_MS);
    if (prompt?.id === ask.id) {
      clearTimeout(prompt.expiry);
      prompt.expiry = expiry;
      return;
    }
    hidePrompt();
    prompt = { id: ask.id, deviceId: ask.deviceId, approve: () => { void approveAsk(ask); }, expiry };
    void wouldUnlinkOthers(ask).catch(() => true).then(unlinksOthers => {
      if (prompt?.id !== ask.id) return;
      // Tapping both devices is a yes on both, unless that yes would unlink others or could cross the other one's.
      if (asking && !unlinksOthers && !yields) approve();
      else set({ kind: 'incoming', from: ask.deviceKind, unlinksOthers });
    });
  }

  function received(request: VerificationRequest): void {
    const id = request.transactionId;
    if (!id || settled.has(id) || !request.isSelfVerification || request.initiatedByMe || request.phase !== VerificationPhase.Requested || attempt) return;
    // A page can't resume a request that it accepted before a reload.
    const accept = () => { settled.add(id); void acceptRequest(request); };
    if (asking) { asking.stop(); accept(); return; }
    // This page was reloaded while it waited, or the other device still runs an older Khala: ask here.
    hidePrompt();
    prompt = { id, deviceId: request.otherDeviceId, approve: accept, decline: () => { void request.cancel().catch(() => undefined); } };
    set({ kind: 'incoming', from: 'other', unlinksOthers: false });
    // Another of this human's devices may answer first; then this prompt goes away.
    void until(request, () => request.phase !== VerificationPhase.Requested).catch(() => undefined).then(() => hidePrompt(id));
  }

  const news = (next: LinkNews) => {
    if (next.kind === 'ask') asked(next);
    else if (next.kind === 'stop') { settled.add(next.id); hidePrompt(next.id); }
    else restore();
  };
  // The other device restores the backup as soon as it can, which may be before everything from here is in it.
  const backedUp = (remaining: number) => {
    if (remaining > 0 || !announceBackup) return;
    announceBackup = false;
    void signals.send({ kind: 'backed_up' }).catch(() => undefined);
  };
  const trustChanged = (changed: string) => { if (changed === userId) void readLinked(); };

  function ask(): void {
    const id = globalThis.crypto.randomUUID();
    const holdsKeys = holdsAccountKeys(crypto, userId);
    let last: Promise<void> = Promise.resolve();
    const send = () => last = holdsKeys.then(held => signals.send({ kind: 'ask', id, holdsKeys: held, deviceKind: deviceKind(navigator) }));
    const fail = (reason: DeviceLinkFailure) => {
      if (asking !== mine) return;
      mine.stop();
      if (state.kind === 'waiting') set({ kind: 'failed', reason });
    };
    const mine = asking = {
      repeat() { void send().catch(() => undefined); },
      stop() {
        clearInterval(again);
        clearTimeout(expiry);
        asking = null;
        void last.catch(() => undefined).then(() => signals.send({ kind: 'stop', id })).catch(() => undefined);
      },
    };
    const again = setInterval(() => { refresh?.(); mine.repeat(); }, ASK_AGAIN_MS);
    const expiry = setTimeout(() => fail('no_answer'), ASK_TTL_MS);
    set({ kind: 'waiting' });
    refresh?.();
    void send().catch(() => fail('error'));
  }

  const stopListening = signals.listen(news);
  client.on(CryptoEvent.VerificationRequestReceived, received);
  client.on(CryptoEvent.KeyBackupSessionsRemaining, backedUp);
  client.on(CryptoEvent.UserTrustStatusChanged, trustChanged);
  for (const request of crypto.getVerificationRequestsToDeviceInProgress(userId)) received(request);
  if (crossSigning === 'present' || crossSigning === 'bootstrapped') await keepBackup().catch(() => undefined);
  await readLinked();

  return {
    state: () => state,
    linked: () => linked,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    start() {
      if (state.kind === 'incoming' && !state.unlinksOthers) return approve();
      if (asking || attempt) return;
      hidePrompt();
      ask();
    },
    approve,
    confirm() {
      if (state.kind !== 'compare') return;
      const { sas } = state;
      set({ kind: 'confirmed' });
      void sas.confirm().catch(() => undefined);
    },
    dismiss() {
      if (state.kind === 'compare') return state.sas.mismatch();
      if (state.kind === 'incoming' && prompt) {
        settled.add(prompt.id);
        prompt.decline?.();
        return hidePrompt();
      }
      asking?.stop();
      attempt?.stop.abort();
      attempt = null;
      set({ kind: 'idle' });
    },
    dispose() {
      asking?.stop();
      clearTimeout(prompt?.expiry);
      stopListening();
      client.off(CryptoEvent.VerificationRequestReceived, received);
      client.off(CryptoEvent.KeyBackupSessionsRemaining, backedUp);
      client.off(CryptoEvent.UserTrustStatusChanged, trustChanged);
      listeners.clear();
    },
  };
}
