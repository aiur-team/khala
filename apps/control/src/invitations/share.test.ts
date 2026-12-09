import { describe, expect, it } from 'vitest';
import type { ControlStore } from '@khala/contracts/messaging/index';
import type { InviteRecord } from './policy';
import { ORIGIN, ROOM_ID, T0, fakeStore, harness } from './support.test';

const HOUR = 3600_000;
const expiryOf = (result: Awaited<ReturnType<ReturnType<typeof harness>['service']['share']>>) =>
  result.kind === 'ok' ? result.value.expiresAt : result;

describe('invite lifetime', () => {
  it('expires a new link after 24 hours by default', async () => {
    const h = harness({ inviteLifetimeMs: undefined as never });
    expect(expiryOf(await h.service.share({ operationId: 'share-1', roomId: ROOM_ID })))
      .toBe(new Date(T0 + 24 * HOUR).toISOString());
  });

  it('accepts a creator-chosen lifetime up to 7 days', async () => {
    const h = harness();
    expect(expiryOf(await h.service.share({ operationId: 'share-7d', roomId: ROOM_ID, lifetimeMs: 7 * 24 * HOUR })))
      .toBe(new Date(T0 + 7 * 24 * HOUR).toISOString());
  });

  it('refuses a lifetime over 7 days, zero or negative', async () => {
    const h = harness();
    for (const lifetimeMs of [8 * 24 * HOUR, 7 * 24 * HOUR + 1, 0, -HOUR, 1.5]) {
      expect(await h.service.share({ operationId: `share-${lifetimeMs}`, roomId: ROOM_ID, lifetimeMs }))
        .toEqual({ kind: 'rejected', code: 'forbidden' });
    }
    expect(h.store.records.size).toBe(0);
  });

  it('never configures links that do not expire', () => {
    expect(() => harness({ inviteLifetimeMs: null as never })).toThrow(/inviteLifetimeMs/);
    expect(() => harness({ inviteLifetimeMs: 8 * 24 * HOUR })).toThrow(/inviteLifetimeMs/);
  });

  it('reuses an unexpired personal link with its own expiry and mints a new one for a chosen lifetime', async () => {
    const h = harness({ inviteLifetimeMs: undefined as never });
    const first = await h.service.personalLink(ROOM_ID);
    expect(expiryOf(first)).toBe(new Date(T0 + 24 * HOUR).toISOString());
    h.advance(HOUR);
    expect(await h.service.personalLink(ROOM_ID)).toEqual(first);
    const week = await h.service.personalLink(ROOM_ID, undefined, 7 * 24 * HOUR);
    expect(expiryOf(week)).toBe(new Date(T0 + HOUR + 7 * 24 * HOUR).toISOString());
    if (first.kind !== 'ok' || week.kind !== 'ok') return;
    expect(week.value.shareUrl).not.toBe(first.value.shareUrl);
    // The earlier link still works until its own expiry.
    expect(await h.service.inspect(first.value.inviteRef)).toBe('eligible');
    expect(await h.service.personalLink(ROOM_ID)).toEqual(week);
  });
});

describe('share', () => {
  it('defaults to a reusable link with no earlier history and reconciles repeated issuance', async () => {
    const h = harness();
    const first = await h.service.share({ operationId: 'share-1', roomId: ROOM_ID });
    const retry = await h.service.share({ operationId: 'share-1', roomId: ROOM_ID });
    expect(retry).toEqual(first);
    expect(first.kind).toBe('ok');
    if (first.kind !== 'ok') return;
    expect(first.value.shareUrl).toBe(`${ORIGIN}/join/${first.value.inviteRef}`);
    expect(JSON.stringify([...h.store.records.values()])).not.toContain(first.value.inviteRef);
  });

  it('rejects operation reuse with a different per-link policy', async () => {
    const h = harness();
    await h.service.share({ operationId: 'share-1', roomId: ROOM_ID });
    expect(await h.service.share({
      operationId: 'share-1', roomId: ROOM_ID, policy: { v: 1, kind: 'link', history: 'full' },
    })).toEqual({ kind: 'rejected', code: 'operation_mismatch' });
  });

  it('keeps the original expiry when the same share operation is retried later', async () => {
    const h = harness();
    const first = await h.service.share({ operationId: 'share-1', roomId: ROOM_ID });
    h.advance(60_000);
    expect(await h.service.share({ operationId: 'share-1', roomId: ROOM_ID })).toEqual(first);
  });

  it('requires room authority and an allowlisted origin', async () => {
    const denied = harness({ authority: { async canShare() { return 'forbidden'; } } });
    expect(await denied.service.share({ operationId: 'share-1', roomId: ROOM_ID })).toEqual({ kind: 'rejected', code: 'forbidden' });
    expect(() => harness({ origin: 'https://evil.example.test' })).toThrow(/allowlisted/);
  });

  it('reports only fixed share stages when Matrix authority or invite storage fails', async () => {
    const secret = 'room-!private:example.test invite-private owner-private@example.test';
    const stages: string[] = [];
    const denied = harness({
      authority: { async canShare() { throw new Error(secret); } },
      diagnostic: stage => stages.push(stage),
    });
    expect((await denied.service.share({ operationId: secret, roomId: ROOM_ID })).kind).toBe('unavailable');
    expect(stages).toEqual(['authority_error']);

    const unavailable = harness({
      authority: { async canShare() { return 'unavailable'; } },
      diagnostic: stage => stages.push(stage),
    });
    expect((await unavailable.service.share({ operationId: secret, roomId: ROOM_ID })).kind).toBe('unavailable');
    expect(stages).toEqual(['authority_error', 'authority_unavailable']);
    expect(JSON.stringify(stages)).not.toContain(secret);
  });

  it('stores a named restriction without storing the email', async () => {
    const h = harness();
    const result = await h.service.share({
      operationId: 'share-named', roomId: ROOM_ID,
      policy: { v: 1, kind: 'named_email', email: 'Coworker@Example.Test', history: 'none' },
    });
    expect(result.kind).toBe('ok');
    expect(JSON.stringify([...h.store.records.values()])).not.toContain('Coworker@Example.Test');
    expect(JSON.stringify([...h.store.records.values()])).not.toContain('coworker@example.test');
  });

  it('keeps revoke operation bytes stable when authorization wins a CAS race', async () => {
    const backing = fakeStore(() => T0);
    let raced = false;
    const store: ControlStore = {
      ...backing.store,
      async compareAndSet(input, options) {
        if (!raced && input.operationId.startsWith('invitation.revoke.')) {
          raced = true;
          const current = backing.records.get(input.key);
          if (!current) throw new Error('expected invite record before revoke race');
          backing.records.set(input.key, {
            ...current,
            revision: `${current.revision}.authorized`,
            operationId: 'invitation.authorize.concurrent',
            value: {
              ...(current.value as InviteRecord),
              lastAuthorizedOperationDigest: 'concurrent-authorization',
            },
          });
        }
        return backing.store.compareAndSet(input, options);
      },
    };
    const h = harness({ store });
    const shared = await h.service.share({ operationId: 'share-race', roomId: ROOM_ID });
    expect(shared.kind).toBe('ok');
    if (shared.kind !== 'ok') return;

    expect(await h.service.revoke({ operationId: 'revoke-race', inviteRef: shared.value.inviteRef }))
      .toEqual({ kind: 'ok', value: null });
    expect([...backing.records.values()][0]?.value).toMatchObject({
      status: 'revoked',
      lastAuthorizedOperationDigest: null,
    });
  });
});
