import { describe, expect, it, vi } from 'vitest';
import type { AuthPrincipal, DeviceId, OwnerId, ParticipantId, RoomId } from '@khala/contracts/messaging/index';
import type { AuthService } from '../../auth/index';
import type { AdmissionService } from '../../invitations/index';
import type { MatrixSessionIssuer } from './matrix';
import {
  ADMIT_PATH,
  INSPECT_PATH,
  LOGOUT_PATH,
  ME_PATH,
  MATRIX_SESSION_PATH,
  SIGNING_KEYS_PATH,
  MATRIX_PARTICIPANTS_PATH,
  SHARE_PATH,
  createHumanHandlers,
  registerHumanHandlers,
  type HumanHandlerServices,
} from './handlers';

const ORIGIN = 'https://khala.aiur.team';
const FLOW_ROUTE_COUNT = 15;
const flowRoutes = () => registerHumanHandlers().slice(0, FLOW_ROUTE_COUNT);
const principal: AuthPrincipal = {
  v: 1,
  ownerId: 'owner_alice' as OwnerId,
  providerIssuer: 'https://issuer.example',
  providerSubject: 'alice',
  verifiedEmail: 'alice@example.test',
  sessionExpiresAt: '2030-01-01T00:00:00Z',
};

const unavailable = async () => ({ kind: 'unavailable' as const });

function services(overrides: {
  auth?: Partial<AuthService>;
  admission?: Partial<AdmissionService>;
  messaging?: Partial<NonNullable<HumanHandlerServices['messaging']>>;
  verifyBrowserSender?: HumanHandlerServices['verifyBrowserSender'];
} = {}): HumanHandlerServices {
  return {
    auth: {
      startSignIn: vi.fn(async () => ({ kind: 'unavailable' as const })),
      completeSignIn: vi.fn(async () => ({ kind: 'unavailable' as const, cookies: [] })),
      authenticateRequest: vi.fn(async () => ({ kind: 'authenticated' as const, context: { principal, csrfToken: 'csrf_1' } })),
      requireHumanMutation: vi.fn(async () => ({ kind: 'authorized' as const, context: { principal, csrfToken: 'csrf_1' } })),
      signOut: vi.fn(async () => ({ kind: 'signed_out' as const, cookies: [] })),
      messagingAccount: vi.fn(),
      identityFor: vi.fn(),
      ...overrides.auth,
    } as AuthService,
    admission: {
      share: vi.fn(async () => ({
        kind: 'ok' as const,
        value: { inviteRef: 'invite_1', shareUrl: `${ORIGIN}/join?invite=invite_1`, expiresAt: null },
      })),
      inspect: vi.fn(async () => 'eligible' as const),
      admit: vi.fn(async () => ({
        kind: 'ok' as const,
        value: {
          outcome: 'joined' as const,
          room: { roomId: 'room_1' as RoomId, title: null, membership: 'joined' as const, revision: '1' },
        },
      })),
      revoke: vi.fn(async () => ({ kind: 'ok' as const, value: null })),
      ...overrides.admission,
    } as AdmissionService,
    ...(overrides.messaging ? { messaging: {
      issue: unavailable, replaceSigningKeys: unavailable, resolveParticipants: unavailable, resolveRoomParticipants: unavailable, ...overrides.messaging,
    } } : {}),
    ...(overrides.verifyBrowserSender ? { verifyBrowserSender: overrides.verifyBrowserSender } : {}),
  };
}

function request(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return new Request(`${ORIGIN}${path}`, { ...init, headers });
}

function route(
  registrations: ReturnType<typeof createHumanHandlers>,
  path: string,
) {
  const found = registrations.find(registration => registration.path === path);
  if (!found) throw new Error(`missing route ${path}`);
  return found;
}

async function body(response: Response): Promise<Record<string, unknown>> {
  return await response.json() as Record<string, unknown>;
}

describe('human handler registration', () => {
  it('publishes a literal, duplicate-free method shape without a catch-all route', () => {
    const registrations = flowRoutes();
    const shape = registrations.map(({ path, methods }) => [path, methods]);

    expect(shape).toEqual([
      ['/api/human/auth/login', ['GET']],
      ['/api/human/auth/callback', ['GET']],
      [ME_PATH, ['GET']],
      [LOGOUT_PATH, ['POST']],
      [SHARE_PATH, ['POST']],
      [INSPECT_PATH, ['GET']],
      [ADMIT_PATH, ['POST']],
      ['/api/human/channels/creator', ['GET']],
      ['/api/human/channels/approve-joins', ['GET', 'POST']],
      ['/api/human/channels/debug-agent', ['POST']],
      ['/api/human/channels/remove-human', ['POST']],
      ['/api/human/channels/remove-agent', ['POST']],
      [MATRIX_SESSION_PATH, ['POST']],
      [SIGNING_KEYS_PATH, ['POST']],
      [MATRIX_PARTICIPANTS_PATH, ['POST']],
    ]);
    expect(new Set(shape.map(([path]) => path)).size).toBe(shape.length);
    const all = registerHumanHandlers();
    expect(new Set(all.map(({ path }) => path)).size).toBe(all.length);
    expect(registrations.every(({ path }) => path.startsWith('/api/human/') && !path.includes('*'))).toBe(true);
    expect(registrations.every(({ methods }) => methods.length > 0 && new Set(methods).size === methods.length)).toBe(true);
  });

  it('keeps production registrations fail-closed when deployment services are unavailable', async () => {
    vi.stubEnv('OIDC_ISSUER', '');
    try {
      for (const registration of flowRoutes()) {
        const response = await registration.handle(request(registration.path, {
          method: registration.methods[0]!,
          headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin' },
        }));
        expect(response.status, registration.path).toBe(503);
        expect(response.headers.get('cache-control'), registration.path).toBe('no-store');
        expect(await body(response), registration.path).toEqual({ code: 'unavailable' });
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('loads request-scoped services only when a registered handler executes', async () => {
    const load = vi.fn(async (loadedRequest: Request) => {
      void loadedRequest;
      return services();
    });
    const registrations = createHumanHandlers(load);

    expect(load).not.toHaveBeenCalled();
    await route(registrations, ME_PATH).handle(request(ME_PATH));
    await route(registrations, ME_PATH).handle(request(ME_PATH));

    expect(load).toHaveBeenCalledTimes(2);
    expect(load.mock.calls[0]?.[0]).toBeInstanceOf(Request);
  });
});

describe('auth route handlers', () => {
  it.each([
    ['provider_denied', '/?sign_in=cancelled'],
    ['provider_error', '/?sign_in=error'],
    // Never a raw JSON 400: a stale, replayed or crossed login offers a retry instead.
    ['login_expired', '/?sign_in=expired'],
    ['login_replayed', '/?sign_in=expired'],
    ['state_mismatch', '/?sign_in=expired'],
    ['invalid_response', '/?sign_in=error'],
  ] as const)('redirects %s with a cleared cookie and no provider detail', async (code, location) => {
    const auth = services({ auth: { completeSignIn: vi.fn(async () => ({ kind: 'rejected' as const, code, cookies: ['__Host-khala_login=; Max-Age=0'] })) } });
    const registrations = createHumanHandlers(async () => auth);
    const response = await route(registrations, '/api/human/auth/callback').handle(request('/api/human/auth/callback?error=secret&state=secret-state&error_description=secret-description'));
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe(location);
    expect(response.headers.get('set-cookie')).toBe('__Host-khala_login=; Max-Age=0');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(await response.text()).toBe('');
    expect(JSON.stringify([...response.headers])).not.toMatch(/secret|state=/);
  });
  it.each([
    ['service_init', async () => { throw new Error('secret callback URL and token'); }],
    ['handler_exception', async () => services({ auth: { completeSignIn: vi.fn(async () => { throw new Error('secret callback URL and token'); }) } })],
  ] as const)('reports a fixed callback %s label without exception details', async (stage, load) => {
    const reported = vi.fn();
    const registrations = createHumanHandlers(load, reported);
    const response = await route(registrations, '/api/human/auth/callback').handle(request('/api/human/auth/callback?code=secret-code&state=secret-state'));
    expect(response.status).toBe(503);
    expect(await body(response)).toEqual({ code: 'unavailable' });
    expect(reported).toHaveBeenCalledExactlyOnceWith(stage);
    expect(JSON.stringify(reported.mock.calls)).not.toMatch(/secret|token|callback URL/);
  });

  it('maps login, callback and current-session results without caching secrets', async () => {
    const auth = services({
      auth: {
        startSignIn: vi.fn(async () => ({ kind: 'redirect' as const, location: 'https://issuer.example/authorize', cookies: ['login=opaque; Secure'] })),
        completeSignIn: vi.fn(async () => ({ kind: 'signed_in' as const, location: '/rooms/room_1', cookies: ['session=opaque; Secure'], principal })),
      },
    });
    const registrations = createHumanHandlers(async () => auth);

    const login = await route(registrations, '/api/human/auth/login').handle(request('/api/human/auth/login?return_to=%2Fjoin%3Finvite%3Dinvite_1'));
    expect(login.status).toBe(302);
    expect(login.headers.get('location')).toBe('https://issuer.example/authorize');
    expect(login.headers.get('cache-control')).toBe('no-store');

    const callbackRequest = request('/api/human/auth/callback?code=code_1&state=state_1');
    const callback = await route(registrations, '/api/human/auth/callback').handle(callbackRequest);
    expect(callback.status).toBe(303);
    expect(callback.headers.get('location')).toBe('/rooms/room_1');
    expect(auth.auth.completeSignIn).toHaveBeenCalledWith(callbackRequest);

    const me = await route(registrations, ME_PATH).handle(request(ME_PATH));
    expect(me.status).toBe(200);
    const projected = await body(me);
    expect(projected).toEqual({ principal, csrfToken: 'csrf_1' });
    expect(JSON.stringify(projected)).not.toContain('opaque');
  });

  it('keeps signed-out and unavailable identity distinct', async () => {
    const signedOut = createHumanHandlers(async () => services({ auth: { authenticateRequest: vi.fn(async () => ({ kind: 'signed_out' as const })) } }));
    const unavailable = createHumanHandlers(async () => services({ auth: { authenticateRequest: vi.fn(async () => ({ kind: 'unavailable' as const })) } }));

    const signedOutResponse = await route(signedOut, ME_PATH).handle(request(ME_PATH));
    expect(signedOutResponse.status).toBe(401);
    expect(await body(signedOutResponse)).toEqual({ code: 'authentication_required' });
    const unavailableResponse = await route(unavailable, ME_PATH).handle(request(ME_PATH));
    expect(unavailableResponse.status).toBe(503);
    expect(await body(unavailableResponse)).toEqual({ code: 'unavailable' });
  });
});

describe('admission route handlers', () => {
  it('authorizes a mutation before parsing JSON and rejects malformed or extra authority fields', async () => {
    const events: string[] = [];
    const state = services({
      auth: { requireHumanMutation: vi.fn(async () => { events.push('authorize'); return { kind: 'authorized' as const, context: { principal, csrfToken: 'csrf_1' } }; }) },
      admission: { share: vi.fn(async () => { events.push('share'); return { kind: 'unavailable' as const, retryable: true as const }; }) },
    });
    const registrations = createHumanHandlers(async () => state);
    const handler = route(registrations, SHARE_PATH);

    const malformed = await handler.handle(request(SHARE_PATH, { method: 'POST', body: '{' }));
    expect(malformed.status).toBe(400);
    expect(await body(malformed)).toEqual({ code: 'invalid_request' });
    expect(events).toEqual(['authorize']);

    const forged = await handler.handle(request(SHARE_PATH, {
      method: 'POST',
      body: JSON.stringify({ operationId: 'operation_1', roomId: 'room_1', ownerId: 'owner_eve' }),
    }));
    expect(forged.status).toBe(400);
    expect(await body(forged)).toEqual({ code: 'invalid_request' });
    expect(state.admission.share).not.toHaveBeenCalled();
    expect(state.auth.requireHumanMutation).toHaveBeenCalledTimes(2);
  });

  it('passes only validated share and admit inputs to the request-scoped admission service', async () => {
    const state = services();
    const registrations = createHumanHandlers(async () => state);

    const share = await route(registrations, SHARE_PATH).handle(request(SHARE_PATH, {
      method: 'POST', body: JSON.stringify({ operationId: 'operation_1', roomId: 'room_1' }),
    }));
    expect(share.status).toBe(200);
    expect(state.admission.share).toHaveBeenCalledWith({ operationId: 'operation_1', roomId: 'room_1' as RoomId });

    const policy = { v: 1 as const, kind: 'named_email' as const, email: 'bob@example.test', history: 'none' as const };
    const policyShare = await route(registrations, SHARE_PATH).handle(request(SHARE_PATH, {
      method: 'POST', body: JSON.stringify({ operationId: 'operation_policy', roomId: 'room_1', policy }),
    }));
    expect(policyShare.status).toBe(200);
    expect(state.admission.share).toHaveBeenLastCalledWith({ operationId: 'operation_policy', roomId: 'room_1' as RoomId, policy });

    const unavailableHistory = await route(registrations, SHARE_PATH).handle(request(SHARE_PATH, {
      method: 'POST',
      body: JSON.stringify({
        operationId: 'operation_history',
        roomId: 'room_1',
        policy: { v: 1, kind: 'link', history: 'full' },
      }),
    }));
    expect(unavailableHistory.status).toBe(200);
    expect(state.admission.share).toHaveBeenLastCalledWith({ operationId: 'operation_history', roomId: 'room_1', policy: { v: 1, kind: 'link', history: 'full' } });

    const week = await route(registrations, SHARE_PATH).handle(request(SHARE_PATH, {
      method: 'POST', body: JSON.stringify({ operationId: 'operation_week', roomId: 'room_1', lifetimeMs: 604_800_000 }),
    }));
    expect(week.status).toBe(200);
    expect(state.admission.share).toHaveBeenLastCalledWith({ operationId: 'operation_week', roomId: 'room_1', lifetimeMs: 604_800_000 });
    const calls = vi.mocked(state.admission.share).mock.calls.length;
    for (const lifetimeMs of [691_200_000, 0, -1, '86400000']) {
      const refused = await route(registrations, SHARE_PATH).handle(request(SHARE_PATH, {
        method: 'POST', body: JSON.stringify({ operationId: 'operation_long', roomId: 'room_1', lifetimeMs }),
      }));
      expect(refused.status).toBe(400);
      expect(await body(refused)).toEqual({ code: 'invalid_lifetime', message: expect.stringContaining('at most 7 days') });
    }
    expect(state.admission.share).toHaveBeenCalledTimes(calls);

    const admit = await route(registrations, ADMIT_PATH).handle(request(ADMIT_PATH, {
      method: 'POST', body: JSON.stringify({ operationId: 'operation_2', inviteRef: 'invite_1', deviceId: 'device_1' }),
    }));
    expect(admit.status).toBe(200);
    expect(state.admission.admit).toHaveBeenCalledWith({ operationId: 'operation_2', inviteRef: 'invite_1', deviceId: 'device_1' as DeviceId });
  });

  it('mints a Matrix session only after mutation authorization', async () => {
    const issue = vi.fn(async () => ({
      kind: 'ok' as const,
      session: {
        homeserverOrigin: 'https://matrix.example.test',
        userId: '@alice:matrix.example.test',
        accessToken: 'device-token',
        deviceId: 'device_1' as DeviceId,
        publishedFingerprint: null,
      },
    }));
    const state = services({ messaging: { issue, resolveParticipants: vi.fn(async () => ({ kind: 'unavailable' as const })),
      resolveRoomParticipants: vi.fn(async () => ({ kind: 'unavailable' as const })) } });
    const registrations = createHumanHandlers(async () => state);

    const response = await route(registrations, MATRIX_SESSION_PATH).handle(request(MATRIX_SESSION_PATH, {
      method: 'POST', body: JSON.stringify({ deviceId: 'device_1' }),
    }));

    expect(response.status).toBe(200);
    expect(issue).toHaveBeenCalledWith(principal, 'device_1');
    expect(await body(response)).toMatchObject({ session: { accessToken: 'device-token', deviceId: 'device_1' } });
  });

  it('publishes the account keys a human just made: three public keys and nothing else', async () => {
    const replaceSigningKeys = vi.fn<MatrixSessionIssuer['replaceSigningKeys']>(async () => ({ kind: 'ok' }));
    const keys = { master_key: { usage: ['master'] }, self_signing_key: { usage: ['self_signing'] }, user_signing_key: { usage: ['user_signing'] } };
    const publish = (state: HumanHandlerServices, value: unknown) => route(createHumanHandlers(async () => state), SIGNING_KEYS_PATH)
      .handle(request(SIGNING_KEYS_PATH, { method: 'POST', body: JSON.stringify(value) }));
    const state = services({ messaging: { replaceSigningKeys } });

    expect((await publish(state, keys)).status).toBe(200);
    expect(replaceSigningKeys).toHaveBeenCalledExactlyOnceWith(principal, keys);
    replaceSigningKeys.mockClear();
    for (const invalid of [null, { master_key: keys.master_key }, { ...keys, auth: { type: 'm.login.password' } }, { ...keys, user_signing_key: 'key' }]) {
      expect((await publish(state, invalid)).status).toBe(400);
    }
    const signedOut = services({ messaging: { replaceSigningKeys }, auth: { requireHumanMutation: vi.fn(async () => ({ kind: 'rejected' as const, code: 'csrf_mismatch' as const })) } });
    expect((await publish(signedOut, keys)).status).toBe(403);
    expect(replaceSigningKeys).not.toHaveBeenCalled();

    replaceSigningKeys.mockResolvedValueOnce({ kind: 'unavailable' });
    expect((await publish(state, keys)).status).toBe(503);
  });

  it('returns only server-resolved Matrix participant identities', async () => {
    const userId = '@khala_owner:matrix.example.test';
    const resolveParticipants = vi.fn(async () => ({
      kind: 'ok' as const,
      participants: [{
        matrixUserId: userId,
        participantId: 'human_1' as ParticipantId,
        ownerId: principal.ownerId,
        displayName: userId,
        kind: 'human' as const,
      }],
    }));
    const state = services({ messaging: {
      issue: vi.fn(async () => ({ kind: 'unavailable' as const })),
      resolveParticipants,
      resolveRoomParticipants: vi.fn(async () => ({ kind: 'unavailable' as const })),
    } });
    const registrations = createHumanHandlers(async () => state);

    const response = await route(registrations, MATRIX_PARTICIPANTS_PATH).handle(request(MATRIX_PARTICIPANTS_PATH, {
      method: 'POST', body: JSON.stringify({ userIds: [userId] }),
    }));

    expect(response.status).toBe(200);
    expect(resolveParticipants).toHaveBeenCalledWith([userId]);
    expect(await body(response)).toMatchObject({ participants: [{ matrixUserId: userId, ownerId: principal.ownerId }] });
  });

  it('scopes agent participant lookup to the authenticated human and room', async () => {
    const resolveRoomParticipants = vi.fn(async () => ({ kind: 'forbidden' as const }));
    const state = services({ messaging: { issue: vi.fn(async () => ({ kind: 'unavailable' as const })),
      resolveParticipants: vi.fn(async () => ({ kind: 'unavailable' as const })), resolveRoomParticipants },
      verifyBrowserSender: vi.fn(async () => ({ matrixUserId: '@owner:matrix.example.test', deviceKey: 'A'.repeat(43) })) });
    const registrations = createHumanHandlers(async () => state);
    const response = await route(registrations, MATRIX_PARTICIPANTS_PATH).handle(request(MATRIX_PARTICIPANTS_PATH, {
      method: 'POST', body: JSON.stringify({ userIds: ['@khala_a_x:matrix.example.test'], roomId: 'room_1',
        deviceId: 'WEB_DEVICE', matrixAccessToken: 'browser-token-123456789' }),
    }));
    expect(response.status).toBe(403);
    expect(resolveRoomParticipants).toHaveBeenCalledWith(principal.ownerId, 'room_1', ['@khala_a_x:matrix.example.test'], undefined, [],
      { matrixUserId: '@owner:matrix.example.test', accessToken: 'browser-token-123456789' });
    expect(JSON.stringify(await body(response))).not.toContain('browser-token');
  });

  it('requires a verified browser device before any room participant read', async () => {
    const resolveRoomParticipants = vi.fn(async () => ({ kind: 'ok' as const, participants: [] }));
    const verifyBrowserSender = vi.fn(async () => null);
    const state = services({ messaging: { issue: vi.fn(async () => ({ kind: 'unavailable' as const })),
      resolveParticipants: vi.fn(async () => ({ kind: 'unavailable' as const })), resolveRoomParticipants }, verifyBrowserSender });
    const endpoint = route(createHumanHandlers(async () => state), MATRIX_PARTICIPANTS_PATH);
    const base = { userIds: [], roomId: 'room_1' };
    for (const payload of [base, { ...base, deviceId: 'WEB_DEVICE', matrixAccessToken: 'expired-token-123456789' }]) {
      const response = await endpoint.handle(request(MATRIX_PARTICIPANTS_PATH, { method: 'POST', body: JSON.stringify(payload) }));
      expect(response.status).toBe(payload === base ? 400 : 403);
      expect(JSON.stringify(await body(response))).not.toContain('expired-token');
    }
    expect(resolveRoomParticipants).not.toHaveBeenCalled();
    expect(verifyBrowserSender).toHaveBeenCalledTimes(1);
  });

  it('checks the OIDC owner before inspecting the Matrix browser bearer', async () => {
    const verifyBrowserSender = vi.fn(async () => ({ matrixUserId: '@owner:matrix.example.test', deviceKey: 'A'.repeat(43) }));
    const resolveRoomParticipants = vi.fn(async () => ({ kind: 'ok' as const, participants: [] }));
    const state = services({ auth: { requireHumanMutation: vi.fn(async () => ({ kind: 'rejected' as const, code: 'signed_out' as const })) },
      messaging: { issue: vi.fn(async () => ({ kind: 'unavailable' as const })),
        resolveParticipants: vi.fn(async () => ({ kind: 'unavailable' as const })), resolveRoomParticipants }, verifyBrowserSender });
    const response = await route(createHumanHandlers(async () => state), MATRIX_PARTICIPANTS_PATH).handle(request(MATRIX_PARTICIPANTS_PATH, {
      method: 'POST', body: JSON.stringify({ userIds: [], roomId: 'room_1', deviceId: 'WEB_DEVICE',
        matrixAccessToken: 'browser-token-123456789' }),
    }));
    expect(response.status).toBe(401);
    expect(verifyBrowserSender).not.toHaveBeenCalled();
    expect(resolveRoomParticipants).not.toHaveBeenCalled();
  });

  it('authenticates inspection and maps dependency failures to finite unavailable responses', async () => {
    const inspect = vi.fn(async () => 'unavailable' as const);
    const state = services({ admission: { inspect } });
    const registrations = createHumanHandlers(async () => state);

    const response = await route(registrations, INSPECT_PATH).handle(request(`${INSPECT_PATH}?invite=invite_1`));

    expect(state.auth.authenticateRequest).toHaveBeenCalledOnce();
    expect(inspect).toHaveBeenCalledWith('invite_1');
    expect(response.status).toBe(503);
    expect(await body(response)).toEqual({ code: 'unavailable' });
  });

  it('never invokes a mutation service when verified mutation authority is absent', async () => {
    const state = services({
      auth: { requireHumanMutation: vi.fn(async () => ({ kind: 'rejected' as const, code: 'signed_out' as const })) },
    });
    const registrations = createHumanHandlers(async () => state);
    const response = await route(registrations, ADMIT_PATH).handle(request(ADMIT_PATH, {
      method: 'POST', body: JSON.stringify({ operationId: 'operation_2', inviteRef: 'invite_1', deviceId: 'device_1' }),
    }));

    expect(response.status).toBe(401);
    expect(await body(response)).toEqual({ code: 'authentication_required' });
    expect(state.admission.admit).not.toHaveBeenCalled();
  });
});

describe('registerHumanHandlers', () => {
  it('registers exactly the fifteen human flow routes', () => {
    const registrations = registerHumanHandlers();
    expect(registrations).toHaveLength(FLOW_ROUTE_COUNT);
    expect(Object.isFrozen(registrations)).toBe(true);
  });

  it('appends the supplied channel-link route', () => {
    const r = { path: '/api/human/channel-link/resolve', methods: ['POST'], handle: async () => new Response() };
    const registrations = registerHumanHandlers({ channelLink: () => [r] });
    expect(registrations.slice(0, FLOW_ROUTE_COUNT).map(({ path, methods }) => ({ path, methods })))
      .toEqual(registerHumanHandlers().map(({ path, methods }) => ({ path, methods })));
    expect(registrations.at(-1)).toBe(r);
  });
});


it('authenticates creator lookup and authorizes human removal, mapping provider refusals precisely', async () => {
  const administration: NonNullable<HumanHandlerServices['administration']> = {
    creator: vi.fn(async () => ({ kind: 'ok' as const, ownerId: principal.ownerId })),
    removeHuman: vi.fn(async () => ({ kind: 'ok' as const })),
    removeAgent: vi.fn(async () => ({ kind: 'ok' as const })),
    summonDebugAgent: vi.fn(async () => true),
    approveJoins: vi.fn(async () => ({ kind: 'ok' as const, on: false, owner: true })),
    setApproveJoins: vi.fn(async () => ({ kind: 'ok' as const })),
  };
  const supplied = { ...services(), administration };
  const registrations = createHumanHandlers(() => supplied);
  const get = route(registrations, '/api/human/channels/creator');
  const post = route(registrations, '/api/human/channels/remove-human');
  expect(await body(await get.handle(request('/api/human/channels/creator?roomId=room_1')))).toEqual({ ownerId: principal.ownerId });
  expect((await get.handle(request('/api/human/channels/creator?roomId=room_1&extra=x'))).status).toBe(400);
  const mutation = () => request('/api/human/channels/remove-human', { method: 'POST', body: JSON.stringify({ roomId: 'room_1', ownerId: 'owner_bob' }) });
  expect(await body(await post.handle(mutation()))).toEqual({ kind: 'ok' });
  expect(administration.removeHuman).toHaveBeenCalledWith(principal, 'room_1', 'owner_bob');
  for (const [kind, status] of [['forbidden', 403], ['not_found', 404], ['unavailable', 503]] as const) {
    vi.mocked(administration.removeHuman).mockResolvedValueOnce({ kind });
    expect((await post.handle(mutation())).status).toBe(status);
  }
  vi.mocked(supplied.auth.requireHumanMutation).mockResolvedValueOnce({ kind: 'rejected', code: 'csrf_mismatch' });
  expect((await post.handle(mutation())).status).toBe(403);
});

it('removes one agent through the human-only route and maps refusals (#1396)', async () => {
  const administration: NonNullable<HumanHandlerServices['administration']> = {
    creator: vi.fn(async () => ({ kind: 'ok' as const, ownerId: principal.ownerId })),
    removeHuman: vi.fn(async () => ({ kind: 'ok' as const })),
    removeAgent: vi.fn(async () => ({ kind: 'ok' as const })),
    summonDebugAgent: vi.fn(async () => true),
    approveJoins: vi.fn(async () => ({ kind: 'ok' as const, on: false, owner: true })),
    setApproveJoins: vi.fn(async () => ({ kind: 'ok' as const })),
  };
  const supplied = { ...services(), administration };
  const post = route(createHumanHandlers(() => supplied), '/api/human/channels/remove-agent');
  const mutation = (value: unknown = { roomId: 'room_1', userId: '@agent:matrix.test' }) => request('/api/human/channels/remove-agent', { method: 'POST', body: JSON.stringify(value) });
  expect(await body(await post.handle(mutation()))).toEqual({ kind: 'ok' });
  expect(administration.removeAgent).toHaveBeenCalledWith(principal, 'room_1', '@agent:matrix.test');
  for (const bad of [{ roomId: 'room_1', userId: 'agent' }, { roomId: 'room_1' }, { roomId: 'room_1', userId: '@a:b', extra: 1 }]) {
    expect((await post.handle(mutation(bad))).status).toBe(400);
  }
  for (const [kind, status] of [['forbidden', 403], ['not_found', 404], ['unavailable', 503]] as const) {
    vi.mocked(administration.removeAgent).mockResolvedValueOnce({ kind });
    expect((await post.handle(mutation())).status).toBe(status);
  }
  // No human session (an agent's bearer included) never reaches the administration.
  vi.mocked(supplied.auth.requireHumanMutation).mockResolvedValueOnce({ kind: 'rejected', code: 'signed_out' });
  expect((await post.handle(mutation())).status).toBe(401);
  expect(administration.removeAgent).toHaveBeenCalledTimes(4);
});

it('reads Approve joins for members and lets only the owner change it', async () => {
  const administration: NonNullable<HumanHandlerServices['administration']> = {
    creator: vi.fn(async () => ({ kind: 'ok' as const, ownerId: principal.ownerId })),
    removeHuman: vi.fn(async () => ({ kind: 'ok' as const })),
    removeAgent: vi.fn(async () => ({ kind: 'ok' as const })),
    summonDebugAgent: vi.fn(async () => true),
    approveJoins: vi.fn(async () => ({ kind: 'ok' as const, on: true, owner: false })),
    setApproveJoins: vi.fn(async () => ({ kind: 'forbidden' as const })),
  };
  const supplied = { ...services(), administration };
  const handler = route(createHumanHandlers(() => supplied), '/api/human/channels/approve-joins');
  expect(await body(await handler.handle(request('/api/human/channels/approve-joins?roomId=room_1')))).toEqual({ on: true, owner: false });
  expect((await handler.handle(request('/api/human/channels/approve-joins?roomId=room_1&x=1'))).status).toBe(400);
  const set = (value: unknown) => request('/api/human/channels/approve-joins', { method: 'POST', body: JSON.stringify(value) });
  expect((await handler.handle(set({ roomId: 'room_1', on: false }))).status).toBe(403);
  expect(administration.setApproveJoins).toHaveBeenCalledWith(principal, 'room_1', false);
  expect((await handler.handle(set({ roomId: 'room_1', on: 'no' }))).status).toBe(400);
  vi.mocked(administration.setApproveJoins).mockResolvedValueOnce({ kind: 'ok' });
  expect(await body(await handler.handle(set({ roomId: 'room_1', on: false })))).toEqual({ on: false });
  vi.mocked(supplied.auth.requireHumanMutation).mockResolvedValueOnce({ kind: 'rejected', code: 'csrf_mismatch' });
  expect((await handler.handle(set({ roomId: 'room_1', on: true }))).status).toBe(403);
});

it('summons the debug agent over a fresh short-lived link of the member who asked', async () => {
  const administration = { summonDebugAgent: vi.fn(async () => true) } as unknown as NonNullable<HumanHandlerServices['administration']>;
  const supplied = { ...services(), administration };
  const share = vi.spyOn(supplied.admission, 'share').mockResolvedValue({ kind: 'ok', value: { inviteRef: 'inv_debug', shareUrl: 'https://khala.test/join/inv_debug', expiresAt: null } });
  const post = route(createHumanHandlers(() => supplied), '/api/human/channels/debug-agent');
  const mutation = (value: unknown = { roomId: 'room_1' }) => request('/api/human/channels/debug-agent', { method: 'POST', body: JSON.stringify(value) });
  expect(await body(await post.handle(mutation()))).toEqual({ kind: 'ok' });
  expect(share).toHaveBeenCalledWith(expect.objectContaining({ roomId: 'room_1', lifetimeMs: 600_000 }));
  expect(administration.summonDebugAgent).toHaveBeenCalledWith(principal, 'https://khala.test/join/inv_debug');
  expect((await post.handle(mutation({ roomId: 'room_1', on: true }))).status).toBe(400);
  vi.mocked(administration.summonDebugAgent).mockResolvedValueOnce(false);
  expect((await post.handle(mutation())).status).toBe(503);
  // Not a member: no link, so nothing is sent.
  share.mockResolvedValueOnce({ kind: 'rejected', code: 'forbidden' });
  expect((await post.handle(mutation())).status).toBe(403);
  vi.mocked(supplied.auth.requireHumanMutation).mockResolvedValueOnce({ kind: 'rejected', code: 'csrf_mismatch' });
  expect((await post.handle(mutation())).status).toBe(403);
  expect(administration.summonDebugAgent).toHaveBeenCalledTimes(2);
});
