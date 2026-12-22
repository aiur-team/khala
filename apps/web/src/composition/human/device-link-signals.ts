// What one person's devices tell each other while they are being linked: Matrix to-device messages, so one sent
// to a closed page waits on the server until it opens. They only show or hide a prompt, or start a restore.
// Trust comes from comparing the emoji (`device-link.tsx`), never from one of these.

import { ClientEvent, type MatrixClient, type ReceivedToDeviceMessage } from 'matrix-js-sdk';
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api';

const SIGNAL_TYPE = 'com.khala.device_link.v1';
/** An unanswered request is dropped after this long, on the device that asked and on the ones it reached. */
export const ASK_TTL_MS = 10 * 60_000;

const DEVICE_KINDS = ['iphone', 'ipad', 'android', 'mac', 'windows', 'linux', 'other'] as const;
export type DeviceKind = typeof DEVICE_KINDS[number];

/** `ask`: link with me; repeated while it waits. `stop`: that request is over. `backed_up`: my messages' keys are in the backup. */
export type LinkSignal =
  | Readonly<{ kind: 'ask'; id: string; holdsKeys: boolean; deviceKind: DeviceKind }>
  | Readonly<{ kind: 'stop'; id: string }>
  | Readonly<{ kind: 'backed_up' }>;
export type LinkAsk = Extract<LinkSignal, { kind: 'ask' }> & Readonly<{ deviceId: string }>;
/** `restore`: the backup has something new for this device. */
export type LinkNews = LinkAsk | Extract<LinkSignal, { kind: 'stop' }> | Readonly<{ kind: 'restore' }>;

export type LinkSignals = Readonly<{
  /** Reaches every other device of this account, also those whose page is closed. */
  send(signal: LinkSignal): Promise<void>;
  /** Hands over what came since `listenForLinkSignals`, then everything after it. */
  listen(listener: (news: LinkNews) => void): () => void;
  stop(): void;
}>;

type SignalClient = Pick<MatrixClient, 'on' | 'off' | 'getUserId' | 'getDeviceId' | 'sendToDevice'>;

function readSignal({ message }: ReceivedToDeviceMessage, me: string | null, deviceId: string | null): LinkNews | null {
  if (message.type !== SIGNAL_TYPE || message.sender !== me) return null;
  const { kind, id, device_id: from, holds_keys: holdsKeys, device_kind: named, sent_at: sentAt } = message.content as Record<string, unknown>;
  if (typeof from !== 'string' || from === deviceId || typeof sentAt !== 'number') return null;
  if (kind === 'backed_up') return { kind: 'restore' };
  if (typeof id !== 'string') return null;
  if (kind === 'stop') return { kind, id };
  if (kind !== 'ask' || Date.now() - sentAt > ASK_TTL_MS) return null;
  return { kind, id, deviceId: from, holdsKeys: holdsKeys === true, deviceKind: DEVICE_KINDS.find(value => value === named) ?? 'other' };
}

/** Listens from before the first sync, which delivers what was sent while this page was closed. */
export function listenForLinkSignals(client: SignalClient): LinkSignals {
  const me = client.getUserId(), deviceId = client.getDeviceId();
  const waiting: LinkNews[] = [];
  let listener: ((news: LinkNews) => void) | null = null;
  const pass = (news: LinkNews) => { if (listener) listener(news); else waiting.push(news); };
  const received = (message: ReceivedToDeviceMessage) => {
    const news = readSignal(message, me, deviceId);
    if (news) pass(news);
  };
  const keyArrived = () => pass({ kind: 'restore' });
  client.on(ClientEvent.ReceivedToDeviceMessage, received);
  client.on(CryptoEvent.KeyBackupDecryptionKeyCached, keyArrived);
  return {
    async send(signal) {
      if (!me) return;
      await client.sendToDevice(SIGNAL_TYPE, new Map([[me, new Map([['*', {
        kind: signal.kind, device_id: deviceId, sent_at: Date.now(),
        ...(signal.kind === 'backed_up' ? {} : { id: signal.id }),
        ...(signal.kind === 'ask' ? { holds_keys: signal.holdsKeys, device_kind: signal.deviceKind } : {}),
      }]])]]));
    },
    listen(next) {
      listener = next;
      for (const news of waiting.splice(0)) next(news);
      return () => { if (listener === next) listener = null; };
    },
    stop() {
      client.off(ClientEvent.ReceivedToDeviceMessage, received);
      client.off(CryptoEvent.KeyBackupDecryptionKeyCached, keyArrived);
    },
  };
}

export function deviceKind({ userAgent, maxTouchPoints }: Pick<Navigator, 'userAgent' | 'maxTouchPoints'>): DeviceKind {
  if (/iPhone/u.test(userAgent)) return 'iphone';
  // An iPad asks for desktop pages by default, so its browser calls itself a Mac.
  if (/iPad/u.test(userAgent) || (/Macintosh/u.test(userAgent) && maxTouchPoints > 1)) return 'ipad';
  if (/Android/u.test(userAgent)) return 'android';
  if (/Macintosh/u.test(userAgent)) return 'mac';
  if (/Windows/u.test(userAgent)) return 'windows';
  return /Linux/u.test(userAgent) ? 'linux' : 'other';
}
