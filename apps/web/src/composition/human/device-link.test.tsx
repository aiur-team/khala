import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { CryptoEvent, VerificationPhase, VerificationRequestEvent, VerifierEvent, type VerificationRequest } from 'matrix-js-sdk/lib/crypto-api';
import { ActiveDeviceLinkPrompt, AfterDeviceLinkPrompt, createDeviceLink, DeviceLinkPrompt, startDeviceLink, type LinkCrypto } from './device-link';

function setup(verified = false) {
  const client = Object.assign(new EventEmitter(), { getUserId: () => '@me:test', getDeviceId: () => 'NEW' });
  const crypto = {
    requestOwnUserVerification: vi.fn(),
    getKeyBackupInfo: vi.fn(async () => null),
    resetKeyBackup: vi.fn(async () => {}),
    checkKeyBackupAndEnable: vi.fn(async () => null),
    restoreKeyBackup: vi.fn(async () => ({ total: 0, imported: 0 })),
    getDeviceVerificationStatus: vi.fn(async () => ({ crossSigningVerified: verified })),
    pushSecretToVerifiedDevices: vi.fn<(name: string) => Promise<void>>(async () => {}),
  };
  return { client, crypto: crypto as unknown as LinkCrypto & typeof crypto };
}

function request(initiatedByMe: boolean) {
  const verifier = Object.assign(new EventEmitter(), { verify: vi.fn(() => new Promise<void>(() => {})) });
  const req = Object.assign(new EventEmitter(), {
    isSelfVerification: true, initiatedByMe, phase: VerificationPhase.Requested, verifier: undefined as unknown,
    accept: vi.fn(async () => { req.phase = VerificationPhase.Started; req.verifier = verifier; req.emit(VerificationRequestEvent.Change); }),
    startVerification: vi.fn(async () => { req.verifier = verifier; return verifier; }),
    cancel: vi.fn(async () => {}),
  });
  return { req, verifier, asRequest: req as unknown as VerificationRequest };
}

const sas = { sas: { emoji: [['🐶', 'Dog'], ['🔑', 'Key']] }, confirm: vi.fn(async () => {}), mismatch: vi.fn(), cancel: vi.fn() };

describe('device approval (#1420)', () => {
  it('starts the encrypted backup on the device that holds the signing keys', async () => {
    const { client, crypto } = setup();
    const link = await createDeviceLink(client as never, crypto, 'bootstrapped');
    expect(crypto.resetKeyBackup).toHaveBeenCalledOnce();
    expect(link.state().kind).toBe('idle');
  });
  it('keeps an existing backup', async () => {
    const { client, crypto } = setup();
    crypto.getKeyBackupInfo.mockResolvedValueOnce({ version: '1' } as never);
    await createDeviceLink(client as never, crypto, 'present');
    expect(crypto.resetKeyBackup).not.toHaveBeenCalled();
  });
  it.each([[false, 'locked'], [true, 'idle']])('a later device (cross-signed: %s) starts %s', async (verified, kind) => {
    const { client, crypto } = setup(verified);
    expect((await createDeviceLink(client as never, crypto, 'foreign')).state().kind).toBe(kind);
    expect(crypto.resetKeyBackup).not.toHaveBeenCalled();
  });

  it('does not render a locked-history notice or actions in the chat', async () => {
    const { client, crypto } = setup();
    const link = await createDeviceLink(client as never, crypto, 'foreign');
    const html = renderToStaticMarkup(<DeviceLinkPrompt link={link} />);
    expect(html).toBe('');
    expect(html).not.toContain('Unlock with another device');
    expect(html).not.toContain('Not now');
  });

  it('retains the separate incoming-device approval prompt', async () => {
    const { client, crypto } = setup();
    const { asRequest } = request(false);
    const link = await createDeviceLink(client as never, crypto, 'present');
    client.emit(CryptoEvent.VerificationRequestReceived, asRequest);
    const html = renderToStaticMarkup(<DeviceLinkPrompt link={link} />);
    expect(html).toContain('A new device signed in as you wants to read your earlier messages.');
    expect(html).toContain('Approve');
    expect(html).toContain('Not mine');
  });

  it('a locked device asks for approval, starts SAS when ready and shows the emoji', async () => {
    const { client, crypto } = setup();
    const { req, verifier, asRequest } = request(true);
    crypto.requestOwnUserVerification.mockResolvedValue(asRequest);
    const link = await createDeviceLink(client as never, crypto, 'foreign');
    link.unlock();
    expect(link.state().kind).toBe('waiting');
    await vi.waitFor(() => expect(crypto.requestOwnUserVerification).toHaveBeenCalledOnce());
    req.phase = VerificationPhase.Ready; req.emit(VerificationRequestEvent.Change);
    await vi.waitFor(() => expect(req.startVerification).toHaveBeenCalledWith('m.sas.v1'));
    await vi.waitFor(() => expect(verifier.verify).toHaveBeenCalled());
    verifier.emit(VerifierEvent.ShowSas, sas);
    expect(link.state()).toEqual({ kind: 'compare', sas });
    const html = renderToStaticMarkup(<DeviceLinkPrompt link={link} />);
    expect(html).toContain('Dog');
    expect(html).toContain('They match');
  });

  it('an approving device pushes the backup and signing keys once verified', async () => {
    const { client, crypto } = setup();
    const { verifier, asRequest } = request(false);
    let finish!: () => void;
    verifier.verify.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const link = await createDeviceLink(client as never, crypto, 'present');
    client.emit(CryptoEvent.VerificationRequestReceived, asRequest);
    expect(link.state().kind).toBe('incoming');
    link.approve();
    await vi.waitFor(() => expect(verifier.verify).toHaveBeenCalled());
    finish();
    await vi.waitFor(() => expect(link.state()).toEqual({ kind: 'linked', approver: true }));
    expect(crypto.pushSecretToVerifiedDevices.mock.calls.map(call => call[0]))
      .toEqual(['m.megolm_backup.v1', 'm.cross_signing.master', 'm.cross_signing.self_signing', 'm.cross_signing.user_signing']);
  });

  it('ignores requests from other users and its own requests', async () => {
    const { client, crypto } = setup();
    const link = await createDeviceLink(client as never, crypto, 'present');
    client.emit(CryptoEvent.VerificationRequestReceived, { ...request(false).req, isSelfVerification: false });
    client.emit(CryptoEvent.VerificationRequestReceived, request(true).asRequest);
    expect(link.state().kind).toBe('idle');
  });

  it('clears the prompt when another device answers first', async () => {
    const { client, crypto } = setup();
    const { req, asRequest } = request(false);
    const link = await createDeviceLink(client as never, crypto, 'present');
    client.emit(CryptoEvent.VerificationRequestReceived, asRequest);
    req.phase = VerificationPhase.Cancelled; req.emit(VerificationRequestEvent.Change);
    await vi.waitFor(() => expect(link.state().kind).toBe('idle'));
  });

  it('restores the backup when its key arrives', async () => {
    const { client, crypto } = setup();
    await createDeviceLink(client as never, crypto, 'foreign');
    client.emit(CryptoEvent.KeyBackupDecryptionKeyCached, '1');
    await vi.waitFor(() => expect(crypto.restoreKeyBackup).toHaveBeenCalledOnce());
  });
});

describe('one prompt at a time, remembered dismissals (#1451)', () => {
  const memory = () => {
    const items = new Map<string, string>();
    return { getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => { items.set(key, value); } };
  };
  const from = (deviceId: string) => Object.assign(request(false).req, { otherDeviceId: deviceId });

  it('a device answered "Not mine" stays hidden after a reload, and is never approved', async () => {
    const store = memory();
    const first = setup();
    const link = await createDeviceLink(first.client as never, first.crypto, 'present', store);
    const phone = from('PHONE');
    first.client.emit(CryptoEvent.VerificationRequestReceived, phone);
    link.dismiss();
    expect(phone.cancel).toHaveBeenCalledOnce();

    const reloaded = setup();
    const next = await createDeviceLink(reloaded.client as never, reloaded.crypto, 'present', store);
    const again = from('PHONE');
    reloaded.client.emit(CryptoEvent.VerificationRequestReceived, again);
    expect(next.state().kind).toBe('idle');
    expect(again.accept).not.toHaveBeenCalled();
    reloaded.client.emit(CryptoEvent.VerificationRequestReceived, from('TABLET'));
    expect(next.state().kind).toBe('incoming');
  });

  it('holds other load prompts back while the device prompt shows', async () => {
    const { client, crypto } = setup();
    const stop = await startDeviceLink(client as never, crypto, 'present');
    const other = <AfterDeviceLinkPrompt><p>name prompt</p></AfterDeviceLinkPrompt>;
    try {
      expect(renderToStaticMarkup(other)).toContain('name prompt');
      client.emit(CryptoEvent.VerificationRequestReceived, request(false).asRequest);
      const html = renderToStaticMarkup(<><ActiveDeviceLinkPrompt />{other}</>);
      expect(html).toContain('kh-devlink');
      expect(html).not.toContain('name prompt');
    } finally { stop(); }
    expect(renderToStaticMarkup(other)).toContain('name prompt');
  });
});
