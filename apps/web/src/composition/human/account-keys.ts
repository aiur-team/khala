// The account's keys (Matrix cross-signing) say which of a person's devices belong together. The first browser that
// signs in makes them. When no device that has them is at hand, a device its owner is linking makes new ones here.

import type { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';

/** Publishes the new public keys through Khala's server; the browser never has the password Matrix asks for. */
export type PublishSigningKeys = (keys: Record<string, unknown>) => Promise<boolean>;
export type AccountKeyCrypto = Pick<CryptoApi, 'userHasCrossSigningKeys' | 'getCrossSigningStatus' | 'bootstrapCrossSigning' | 'resetKeyBackup'>;

const UPLOAD_PATH = '/_matrix/client/v3/keys/device_signing/upload';

/** Asks the server first: once another device has replaced the account keys, the SDK drops the old ones kept here. */
export async function holdsAccountKeys(crypto: Pick<AccountKeyCrypto, 'userHasCrossSigningKeys' | 'getCrossSigningStatus'>, userId: string): Promise<boolean> {
  await crypto.userHasCrossSigningKeys(userId, true);
  const { masterKey, selfSigningKey, userSigningKey } = (await crypto.getCrossSigningStatus()).privateKeysCachedLocally;
  return masterKey && selfSigningKey && userSigningKey;
}

/**
 * `fetch` goes to the Matrix client. The SDK shows the keys it uploads to nobody, so `fetch` is where they are
 * picked up, and only while `replace` runs.
 */
export function accountKeyReplacement(publish: PublishSigningKeys) {
  let replacing = false;
  return {
    async fetch(...[input, init]: Parameters<typeof globalThis.fetch>): Promise<Response> {
      if (!replacing || new URL(input instanceof Request ? input.url : input).pathname !== UPLOAD_PATH) return globalThis.fetch(input, init);
      const published = await publish(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(published ? {} : { errcode: 'M_UNKNOWN', error: 'New account keys were not published' }),
        { status: published ? 200 : 502, headers: { 'content-type': 'application/json' } });
    },
    /** Makes new account keys, and with them a new encrypted backup of the message keys this device has. */
    async replace(crypto: AccountKeyCrypto, userId: string): Promise<void> {
      replacing = true;
      try {
        await crypto.bootstrapCrossSigning({ setupNewCrossSigning: true, authUploadDeviceSigningKeys: async upload => { await upload(null); } });
      } catch (error) {
        // The SDK already stored the new keys. This drops them again, unless they reached the server after all.
        if (!await holdsAccountKeys(crypto, userId)) throw error;
      } finally { replacing = false; }
      await crypto.resetKeyBackup();
    },
  };
}
