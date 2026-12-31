import { EventEmitter } from 'node:events';
import { ClientEvent } from 'matrix-js-sdk';
import { CryptoEvent, VerificationPhase, VerificationRequestEvent, VerifierEvent } from 'matrix-js-sdk/lib/crypto-api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDeviceLink, type DeviceLinkState } from './device-link-flow';
import { listenForLinkSignals } from './device-link-signals';

const ME = '@me:test';
const settle = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** One account's devices, connected the way the Matrix server and the SDK connect them. */
function account(linked: string[] = []) {
  const clients = new Map<string, EventEmitter>(), known = new Set(linked);
  /** Devices with the account's private keys, and devices signed with them. */
  let holders = new Set(linked), signed = new Set(linked);
  let backup: { version: string } | null = null;
  const stores = new Map<string, Map<string, string>>();
  /** Everything a device received, for a server that sends it once more after a reload. */
  const replays = new Map<string, (() => void)[]>();
  const requests: string[][] = [];

  function deliver(to: string, event: string, first: unknown, again: () => unknown = () => first): void {
    replays.set(to, [...(replays.get(to) ?? []), () => clients.get(to)?.emit(event, again())]);
    clients.get(to)?.emit(event, first);
  }

  function verification(from: string, to: string) {
    requests.push([from, to]);
    let finish!: () => void, fail!: (error: Error) => void;
    const finished = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    void finished.catch(() => undefined);
    let ready = 0, confirmed = 0;
    const sas = {
      sas: { emoji: [['🐶', 'Dog'], ['🔑', 'Key']] }, cancel: () => end('m.user'), mismatch: () => end('m.mismatched_sas'),
      async confirm() {
        if ((confirmed += 1) < 2) return;
        if (holders.has(from)) signed.add(to); else if (holders.has(to)) signed.add(from);
        finish();
      },
    };
    const verifiers = [0, 1].map(() => Object.assign(new EventEmitter(), {
      verify() { if ((ready += 1) === 2) for (const verifier of verifiers) verifier.emit(VerifierEvent.ShowSas, sas); return finished; },
    }));
    const side = (mine: 0 | 1) => Object.assign(new EventEmitter(), {
      transactionId: `request-${requests.length}`, isSelfVerification: true, initiatedByMe: mine === 0, otherDeviceId: mine ? from : to,
      phase: VerificationPhase.Requested, cancellationCode: null as string | null, verifier: undefined as unknown,
      accept: async () => move(VerificationPhase.Ready),
      async startVerification() { sides.forEach((each, index) => { each.verifier = verifiers[index]; }); move(VerificationPhase.Started); return verifiers[mine]; },
      cancel: async () => end('m.user'),
    });
    const sides = [side(0), side(1)];
    const move = (phase: VerificationPhase) => { for (const each of sides) { each.phase = phase; each.emit(VerificationRequestEvent.Change); } };
    const end = (code: string) => {
      if (sides[0]!.phase === VerificationPhase.Cancelled) return;
      for (const each of sides) each.cancellationCode = code;
      move(VerificationPhase.Cancelled);
      fail(new Error(code));
    };
    const replayed = side(1);
    deliver(to, CryptoEvent.VerificationRequestReceived, sides[1], () => replayed);
    return sides[0]!;
  }

  async function open(id: string) {
    known.add(id);
    const store = stores.get(id) ?? new Map<string, string>();
    stores.set(id, store);
    const client = Object.assign(new EventEmitter(), {
      getUserId: () => ME, getDeviceId: () => id,
      async sendToDevice(type: string, batch: Map<string, Map<string, unknown>>) {
        const message = { type, sender: ME, content: batch.get(ME)!.get('*') };
        for (const device of clients.keys()) deliver(device, ClientEvent.ReceivedToDeviceMessage, { message, encryptionInfo: null });
      },
    });
    clients.set(id, client);
    const has = () => holders.has(id);
    const crypto = {
      userHasCrossSigningKeys: vi.fn(async () => holders.size > 0),
      getCrossSigningStatus: async () => ({ privateKeysCachedLocally: { masterKey: has(), selfSigningKey: has(), userSigningKey: has() } }),
      getDeviceVerificationStatus: async (_user: string, device: string) => ({ crossSigningVerified: signed.has(device), signedByOwner: signed.has(device) }),
      getUserDeviceInfo: async () => new Map([[ME, new Map([...known].map(device => [device, {}]))]]),
      getVerificationRequestsToDeviceInProgress: () => [],
      requestDeviceVerification: async (_user: string, device: string) => verification(id, device),
      getKeyBackupInfo: async () => backup,
      isKeyBackupTrusted: async () => ({ trusted: has() }),
      resetKeyBackup: vi.fn(async () => { backup = { version: id }; }),
      checkKeyBackupAndEnable: async () => null,
      restoreKeyBackup: vi.fn(async () => ({ total: 0, imported: 0 })),
      pushSecretToVerifiedDevices: vi.fn<(name: string) => Promise<void>>(async () => { for (const device of signed) holders.add(device); }),
    };
    const signals = listenForLinkSignals(client as never);
    const replaceAccountKeys = vi.fn(async () => {
      holders = new Set([id]);
      signed = new Set([id]);
      for (const device of clients.values()) device.emit(CryptoEvent.UserTrustStatusChanged, ME);
    });
    const refresh = vi.fn();
    const link = await createDeviceLink({ client: client as never, crypto: crypto as never, crossSigning: has() ? 'present' : 'foreign', signals, replaceAccountKeys, refresh,
      store: { getItem: key => store.get(key) ?? null, setItem: (key, value) => { store.set(key, value); } } });
    const shown: DeviceLinkState['kind'][] = [];
    link.subscribe(() => { if (link.state().kind !== shown.at(-1)) shown.push(link.state().kind); });
    /** The page is gone: from here on it neither sends nor receives. */
    const close = () => { clients.delete(id); client.sendToDevice = async () => undefined; link.dispose(); signals.stop(); };
    return { link, crypto, client, replaceAccountKeys, refresh, shown, close, kind: () => link.state().kind,
      async reload() { close(); const page = await open(id); for (const again of [...replays.get(id) ?? []]) { again(); await settle(); } return page; } };
  }
  return { open, requests, verification, unsign: (id: string) => { signed.delete(id); }, setBackup: (next: typeof backup) => { backup = next; } };
}
type Page = Awaited<ReturnType<ReturnType<typeof account>['open']>>;

async function compared(...pages: Page[]): Promise<void> {
  await settle();
  expect(pages.map(page => page.kind())).toEqual(pages.map(() => 'compare'));
  for (const page of pages) page.link.confirm();
  await settle();
}

it('links a new phone from a linked laptop, which hands over what the phone needs to read history and link the next device', async () => {
  const { open } = account(['LAPTOP']);
  const laptop = await open('LAPTOP'), phone = await open('PHONE');
  expect([laptop.link.linked(), phone.link.linked()]).toEqual([true, false]);
  phone.link.start();
  await settle();
  expect(phone.kind()).toBe('waiting');
  expect(laptop.link.state()).toEqual({ kind: 'incoming', from: 'other', unlinksOthers: false });
  laptop.link.approve();
  await compared(laptop, phone);
  expect(laptop.shown).toEqual(['incoming', 'connecting', 'compare', 'confirmed', 'linked']);
  expect(phone.shown).toEqual(['waiting', 'connecting', 'compare', 'confirmed', 'linked']);
  expect(phone.link.linked()).toBe(true);
  expect(laptop.replaceAccountKeys).not.toHaveBeenCalled();
  expect(laptop.crypto.pushSecretToVerifiedDevices.mock.calls.map(call => call[0]))
    .toEqual(['m.megolm_backup.v1', 'm.cross_signing.master', 'm.cross_signing.self_signing', 'm.cross_signing.user_signing']);

  phone.link.dismiss();
  const tablet = await open('TABLET');
  tablet.link.start();
  await settle();
  expect([laptop.kind(), phone.kind()]).toEqual(['incoming', 'incoming']);
  laptop.close();
  phone.link.approve();
  await compared(tablet, phone);
  expect([tablet.kind(), phone.replaceAccountKeys.mock.calls.length]).toEqual(['linked', 0]);
});

it('links two phones when no linked device is at hand: the one that approves makes new account keys, and says that it unlinks others', async () => {
  const { open } = account(['LOST']);
  const one = await open('ONE'), two = await open('TWO');
  two.link.start();
  await settle();
  expect(one.link.state()).toMatchObject({ kind: 'incoming', unlinksOthers: true });
  one.link.approve();
  await compared(one, two);
  expect([one, two].map(phone => [phone.kind(), phone.link.linked(), phone.replaceAccountKeys.mock.calls.length])).toEqual([['linked', true, 1], ['linked', true, 0]]);
  const lost = await open('LOST');
  expect(lost.link.linked()).toBe(false);
});

it('works the other way round: a linked laptop asks and the new phone approves, with the keys that exist', async () => {
  const { open } = account(['LAPTOP']);
  const laptop = await open('LAPTOP'), phone = await open('PHONE');
  laptop.link.start();
  await settle();
  expect(phone.link.state()).toMatchObject({ kind: 'incoming', unlinksOthers: false });
  phone.link.start(); // “Link this device” in the channel list approves the device that is asking
  await compared(laptop, phone);
  expect(phone.shown).toEqual(['incoming', 'connecting', 'compare', 'confirmed', 'linked']);
  expect([phone.link.linked(), phone.replaceAccountKeys.mock.calls.length]).toEqual([true, 0]);
});

it.each([['ONE', 'TWO'], ['TWO', 'ONE']])('sends one request when both devices were tapped, %s first', async (first, second) => {
  const { open, requests } = account();
  const pages = [await open(first), await open(second)];
  for (const page of pages) page.link.start();
  await settle();
  expect(requests).toEqual([['ONE', 'TWO']]);
  await compared(...pages);
  expect(pages.map(page => page.kind())).toEqual(['linked', 'linked']);
});

it('offers Approve on the other device when the one that should answer said “Not mine” before it was tapped (#1518)', async () => {
  const { open, requests } = account();
  const one = await open('ONE'), two = await open('TWO');
  two.link.start();
  await settle();
  one.link.dismiss(); // “Not mine”
  one.link.start();
  await settle();
  expect([one.kind(), two.kind()]).toEqual(['waiting', 'incoming']);
  two.link.approve();
  await compared(one, two);
  expect(requests).toEqual([['TWO', 'ONE']]);
  expect([one.kind(), two.kind()]).toEqual(['linked', 'linked']);
});

it('offers Approve on the other device when the one that should answer drops every request (#1518)', async () => {
  const { open } = account();
  const one = await open('ONE'), two = await open('TWO');
  const emit = one.client.emit.bind(one.client);
  one.client.emit = (event: string | symbol, ...args: unknown[]) => event !== ClientEvent.ReceivedToDeviceMessage && emit(event, ...args);
  for (const page of [one, two]) page.link.start();
  await vi.advanceTimersByTimeAsync(15_000);
  expect([one.kind(), two.kind()]).toEqual(['waiting', 'incoming']);
  two.link.approve();
  await compared(one, two);
  expect([one.kind(), two.kind()]).toEqual(['linked', 'linked']);
});

it('makes sure it can receive the answer, at once and each time it asks again', async () => {
  const phone = await account().open('PHONE');
  expect(phone.refresh).not.toHaveBeenCalled();
  phone.link.start();
  expect(phone.refresh).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(phone.refresh).toHaveBeenCalledTimes(3);
  phone.link.dismiss();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(phone.refresh).toHaveBeenCalledTimes(3);
});

it('still asks before it unlinks others when both devices were tapped, and a linked device can answer meanwhile', async () => {
  const { open } = account(['LAPTOP']);
  const one = await open('ONE'), two = await open('TWO');
  for (const page of [one, two]) page.link.start();
  await settle();
  expect([one.link.state(), two.kind()]).toEqual([{ kind: 'incoming', from: 'other', unlinksOthers: true }, 'waiting']);
  const laptop = await open('LAPTOP');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(laptop.kind()).toBe('incoming');
  laptop.link.approve();
  await compared(laptop, one);
  expect([laptop, one, two].map(page => [page.link.linked(), page.replaceAccountKeys.mock.calls.length])).toEqual([[true, 0], [true, 0], [false, 0]]);
});

it('takes its own request back when it approves the other one after all', async () => {
  const { open } = account(['LAPTOP']);
  const laptop = await open('LAPTOP'), one = await open('ONE'), two = await open('TWO');
  one.link.start();
  await settle();
  expect(laptop.kind()).toBe('incoming');
  two.link.start();
  await settle();
  one.link.approve();
  await compared(one, two);
  expect([laptop, one, two].map(page => [page.kind(), page.link.linked()])).toEqual([['idle', false], ['linked', true], ['linked', true]]);
});

it('shows one request at a time when two devices ask', async () => {
  const { open } = account(['LAPTOP']);
  const laptop = await open('LAPTOP'), one = await open('ONE'), two = await open('TWO');
  one.link.start();
  await settle();
  laptop.link.dismiss();
  expect(two.link.state()).toMatchObject({ kind: 'incoming', unlinksOthers: true });
  two.link.start(); // asks the laptop instead of unlinking it
  await settle();
  expect(laptop.shown).toEqual(['incoming', 'idle', 'incoming']);
  one.link.dismiss(); // “Not mine”, for the request from TWO
  expect(one.kind()).toBe('waiting');
  one.link.dismiss();
  one.link.start();
  await vi.advanceTimersByTimeAsync(40_000);
  expect(laptop.shown).toEqual(['incoming', 'idle', 'incoming']);
  two.link.dismiss(); // “Not mine”, for the request from ONE
  expect(two.kind()).toBe('waiting');
  two.link.dismiss();
  await vi.advanceTimersByTimeAsync(15_000);
  expect(laptop.shown).toEqual(['incoming', 'idle', 'incoming', 'idle', 'incoming']);
});

it('says so on both devices when the emoji differ, and starts over from either', async () => {
  const { open } = account(['LAPTOP']);
  const laptop = await open('LAPTOP'), phone = await open('PHONE');
  phone.link.start();
  await settle();
  laptop.link.approve();
  await settle();
  phone.link.dismiss(); // “They don't match”
  await settle();
  expect([laptop, phone].map(page => page.link.state())).toEqual([{ kind: 'failed', reason: 'mismatch' }, { kind: 'failed', reason: 'mismatch' }]);
  expect(phone.link.linked()).toBe(false);
  laptop.link.start();
  await settle();
  phone.link.approve();
  await compared(laptop, phone);
  expect(phone.link.linked()).toBe(true);
});

it('keeps a request that was answered “Not mine” hidden while it is repeated and after a reload, and shows a new one', async () => {
  const { open, requests } = account(['LAPTOP']);
  const laptop = await open('LAPTOP'), phone = await open('PHONE');
  phone.link.start();
  await settle();
  laptop.link.dismiss();
  await vi.advanceTimersByTimeAsync(40_000);
  expect(laptop.shown).toEqual(['incoming', 'idle']);
  const reloaded = await laptop.reload();
  expect([reloaded.kind(), requests.length]).toEqual(['idle', 0]);
  phone.link.dismiss();
  phone.link.start();
  await settle();
  expect(reloaded.kind()).toBe('incoming');
});

it('takes the prompt back when the other device cancels, and shows nothing that is over after a reload', async () => {
  const { open } = account(['LAPTOP']);
  let laptop = await open('LAPTOP'), phone = await open('PHONE');
  phone.link.start();
  await settle();
  phone.link.dismiss();
  await settle();
  expect(laptop.shown).toEqual(['incoming', 'idle']);
  phone.link.start();
  await settle();
  laptop.link.approve();
  await compared(laptop, phone);
  laptop = await laptop.reload();
  phone = await phone.reload();
  expect([laptop, phone].map(page => [page.kind(), page.shown, page.link.linked()])).toEqual([['idle', [], true], ['idle', [], true]]);
});

it('reaches a device that opens later, and gives up on both after ten minutes', async () => {
  const { open } = account(['LAPTOP']);
  const phone = await open('PHONE');
  phone.link.start();
  await vi.advanceTimersByTimeAsync(5_000);
  const laptop = await open('LAPTOP');
  await vi.advanceTimersByTimeAsync(15_000);
  expect([phone.kind(), laptop.kind()]).toEqual(['waiting', 'incoming']);
  await vi.advanceTimersByTimeAsync(10 * 60_000);
  expect(phone.link.state()).toEqual({ kind: 'failed', reason: 'no_answer' });
  expect(laptop.kind()).toBe('idle');
});

it('drops the request of a device that is gone', async () => {
  const { open } = account(['LAPTOP']);
  const laptop = await open('LAPTOP'), phone = await open('PHONE');
  phone.link.start();
  await settle();
  phone.close();
  await vi.advanceTimersByTimeAsync(9 * 60_000);
  expect(laptop.kind()).toBe('incoming');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(laptop.kind()).toBe('idle');
});

it('gives the next device its turn when the approved one is gone', async () => {
  const { open } = account(['LAPTOP']);
  const laptop = await open('LAPTOP'), phone = await open('PHONE'), tablet = await open('TABLET');
  phone.link.start();
  await settle();
  phone.close();
  laptop.link.approve();
  await settle();
  expect(laptop.kind()).toBe('connecting');
  laptop.link.dismiss();
  tablet.link.start();
  await settle();
  expect(laptop.shown).toEqual(['incoming', 'connecting', 'idle', 'incoming']);
});

it('starts over when the device being linked was reloaded', async () => {
  const { open } = account(['LAPTOP']);
  const laptop = await open('LAPTOP');
  let phone = await open('PHONE');
  phone.link.start();
  await settle();
  laptop.link.approve();
  await settle();
  phone = await phone.reload();
  expect([laptop.kind(), phone.kind()]).toEqual(['compare', 'idle']);
  phone.link.start();
  await settle();
  expect(laptop.kind()).toBe('incoming');
  laptop.link.approve();
  await compared(laptop, phone);
  expect(phone.kind()).toBe('linked');
});

it.each([['ONE', 'TWO'], ['TWO', 'ONE']])('reports account keys that %s could not make for %s, and links at the second try, however long that takes', async (approver, asker) => {
  const { open } = account();
  const one = await open(approver), two = await open(asker);
  const make = one.replaceAccountKeys.getMockImplementation()!;
  one.replaceAccountKeys.mockRejectedValueOnce(new Error('refused'));
  two.link.start();
  await settle();
  one.link.approve();
  await settle();
  expect([one.link.state(), two.kind()]).toEqual([{ kind: 'failed', reason: 'error' }, 'waiting']);
  for (const phone of [one, two]) phone.replaceAccountKeys.mockImplementationOnce(async () => { await new Promise(resolve => setTimeout(resolve, 20_000)); await make(); });
  one.link.start(); // “Try again”
  await settle();
  expect([one.kind(), two.kind()].sort()).toEqual(['connecting', 'waiting']);
  await vi.advanceTimersByTimeAsync(20_000);
  await compared(one, two);
  expect([one, two].map(phone => phone.kind())).toEqual(['linked', 'linked']);
});

it('says that linking failed when the other device never signs this one', async () => {
  const { open, unsign } = account(['LAPTOP']);
  const laptop = await open('LAPTOP'), phone = await open('PHONE');
  phone.link.start();
  await settle();
  laptop.link.approve();
  await settle();
  laptop.link.confirm();
  phone.link.confirm();
  unsign('PHONE');
  await vi.advanceTimersByTimeAsync(16_000);
  expect(phone.link.state()).toEqual({ kind: 'failed', reason: 'error' });
});

it('answers a request that came without an ask, from an older Khala or after a reload, but none from other people', async () => {
  const { open, verification } = account(['LAPTOP']);
  const laptop = await open('LAPTOP');
  laptop.client.emit(CryptoEvent.VerificationRequestReceived, Object.assign(new EventEmitter(), { transactionId: 'theirs', isSelfVerification: false, initiatedByMe: false, phase: VerificationPhase.Requested }));
  expect(laptop.kind()).toBe('idle');
  const old = verification('OLD', 'LAPTOP');
  expect(laptop.link.state()).toEqual({ kind: 'incoming', from: 'other', unlinksOthers: false });
  laptop.link.approve();
  await settle();
  expect(old.phase).toBe(VerificationPhase.Ready);
  verification('OTHER', 'LAPTOP');
  expect(laptop.kind()).toBe('connecting');
  await old.cancel();
  await settle();
  expect(laptop.link.state()).toEqual({ kind: 'failed', reason: 'stopped' });
});

it('keeps a backup that linked devices can read, and leaves it alone on the others', async () => {
  const { open, setBackup } = account(['LAPTOP']);
  expect((await open('PHONE')).crypto.resetKeyBackup).not.toHaveBeenCalled();
  const laptop = await open('LAPTOP');
  expect(laptop.crypto.resetKeyBackup).toHaveBeenCalledOnce();
  expect((await laptop.reload()).crypto.resetKeyBackup).not.toHaveBeenCalled();
  setBackup(null);
  expect((await laptop.reload()).crypto.resetKeyBackup).toHaveBeenCalledOnce();
});

it('restores earlier messages when the backup key arrives, and once more when the other device has uploaded its own', async () => {
  const { open } = account(['LAPTOP']);
  const laptop = await open('LAPTOP'), phone = await open('PHONE');
  laptop.client.emit(CryptoEvent.KeyBackupSessionsRemaining, 0);
  phone.link.start();
  await settle();
  laptop.link.approve();
  await compared(laptop, phone);
  phone.client.emit(CryptoEvent.KeyBackupDecryptionKeyCached, '1');
  await settle();
  expect(phone.crypto.restoreKeyBackup).toHaveBeenCalledTimes(1);
  for (const remaining of [12, 0, 0]) laptop.client.emit(CryptoEvent.KeyBackupSessionsRemaining, remaining);
  await settle();
  expect(phone.crypto.restoreKeyBackup).toHaveBeenCalledTimes(2);
});
