import { afterEach, expect, it, vi } from 'vitest';
import { accountKeyReplacement, holdsAccountKeys, type AccountKeyCrypto } from './account-keys';

const upload = 'https://matrix.test/_matrix/client/v3/keys/device_signing/upload';
const keys = { master_key: { usage: ['master'] }, self_signing_key: {}, user_signing_key: {} };
afterEach(() => { vi.unstubAllGlobals(); });

/** The SDK as far as it matters here: new keys go out through the client's `fetch`. */
function setup(published: boolean) {
  const network = vi.fn<typeof globalThis.fetch>(async () => Response.json({ from: 'matrix' }));
  vi.stubGlobal('fetch', network);
  const publish = vi.fn(async () => published);
  const accountKeys = accountKeyReplacement(publish);
  let held = false;
  const order: string[] = [];
  const crypto = {
    bootstrapCrossSigning: vi.fn<AccountKeyCrypto['bootstrapCrossSigning']>(async options => {
      await options.authUploadDeviceSigningKeys!(async () => {
        const response = await accountKeys.fetch(upload, { method: 'POST', body: JSON.stringify(keys) });
        if (!response.ok) throw new Error(`refused ${response.status}`);
        held = true;
        return undefined as never;
      });
    }),
    userHasCrossSigningKeys: vi.fn(async () => { order.push('asked the server'); return true; }),
    getCrossSigningStatus: vi.fn(async () => { order.push('read the keys here'); return { privateKeysCachedLocally: { masterKey: held, selfSigningKey: held, userSigningKey: held } }; }),
    resetKeyBackup: vi.fn(async () => undefined),
  };
  return { network, publish, accountKeys, crypto: crypto as unknown as AccountKeyCrypto & typeof crypto, order, hold: () => { held = true; } };
}

it('publishes new account keys through Khala, then starts a backup with them', async () => {
  const { network, publish, accountKeys, crypto } = setup(true);
  await accountKeys.replace(crypto, '@me:test');
  expect(crypto.bootstrapCrossSigning).toHaveBeenCalledWith(expect.objectContaining({ setupNewCrossSigning: true }));
  expect(publish).toHaveBeenCalledExactlyOnceWith(keys);
  expect(crypto.resetKeyBackup).toHaveBeenCalledOnce();
  expect(network).not.toHaveBeenCalled();
});

it('leaves every other request to Matrix, also a key upload that nobody asked for here', async () => {
  const { network, publish, accountKeys } = setup(true);
  const init = { method: 'POST', body: '{}' };
  for (const input of [upload, new Request(upload), new URL('https://matrix.test/_matrix/client/v3/sync')]) {
    expect(await (await accountKeys.fetch(input, init)).json()).toEqual({ from: 'matrix' });
  }
  expect(network).toHaveBeenCalledTimes(3);
  expect(publish).not.toHaveBeenCalled();
});

it('fails without touching the backup when the keys were refused, unless they are in place after all', async () => {
  const refused = setup(false);
  await expect(refused.accountKeys.replace(refused.crypto, '@me:test')).rejects.toThrow('refused 502');
  expect(refused.crypto.resetKeyBackup).not.toHaveBeenCalled();

  const lostReply = setup(false);
  lostReply.publish.mockImplementation(async () => { lostReply.hold(); return false; });
  await lostReply.accountKeys.replace(lostReply.crypto, '@me:test');
  expect(lostReply.crypto.resetKeyBackup).toHaveBeenCalledOnce();
});

it('asks the server before it trusts the keys kept here', async () => {
  const { crypto, order, hold } = setup(true);
  expect(await holdsAccountKeys(crypto, '@me:test')).toBe(false);
  hold();
  expect(await holdsAccountKeys(crypto, '@me:test')).toBe(true);
  expect(crypto.userHasCrossSigningKeys).toHaveBeenCalledWith('@me:test', true);
  expect(order.slice(0, 2)).toEqual(['asked the server', 'read the keys here']);
});
