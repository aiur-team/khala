import { describe, expect, test } from 'vitest';
import { createHumanRouteCodec } from './routes';

describe('createHumanRouteCodec', () => {
  const codec = createHumanRouteCodec({ origin: 'https://khala.aiur.team', basePath: '/' });

  test('maps the legacy new path to the index alongside join and room locations', () => {
    expect(codec.parse('https://khala.aiur.team/new')).toEqual({ kind: 'conversations', path: '/new' });
    expect(codec.conversationsPath()).toBe('/conversations');
    expect(codec.parse('/conversations')).toEqual({ kind: 'conversations', path: '/conversations' });
    expect(codec.archivedPath()).toBe('/archived');
    expect(codec.parse('/archived')).toEqual({ kind: 'archived', path: '/archived' });
    expect(codec.parse('/archived?x=1')).toEqual({ kind: 'not_found', path: '/archived?x=1' });
    expect(codec.parse('https://khala.aiur.team/')).toEqual({ kind: 'not_found', path: '/' });
    expect(codec.parse('/join?invite=invite_1')).toEqual({ kind: 'join', path: '/join?invite=invite_1', inviteRef: 'invite_1' });
    expect(codec.parse('/channels/room_1')).toEqual({ kind: 'channel', path: '/channels/room_1', roomId: 'room_1' });
  });

  test('opens the index at the bare channels path', () => {
    expect(codec.parse('/channels')).toEqual({ kind: 'conversations', path: '/conversations' });
    expect(codec.parse('/channels/')).toEqual({ kind: 'conversations', path: '/conversations' });
    expect(codec.parse('/channels?x=1')).toEqual({ kind: 'not_found', path: '/channels?x=1' });
    const based = createHumanRouteCodec({ origin: 'https://preview.example', basePath: '/khala' });
    expect(based.parse('/khala/channels')).toEqual({ kind: 'conversations', path: '/khala/conversations' });
  });

  test.each(['/channels/room_1/tools', '/channel-requests', '/channel-requests/careq_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopq'])('rejects removed route %s', path => {
    expect(codec.parse(path)).toEqual({ kind: 'not_found', path });
  });

  test('accepts the canonical /join/<inviteRef> share-link form', () => {
    expect(codec.parse('https://khala.aiur.team/join/invite_1')).toEqual({ kind: 'join', path: '/join?invite=invite_1', inviteRef: 'invite_1' });
    expect(codec.parseJoinLocation('https://khala.aiur.team/join/invite_1')).toEqual({ inviteRef: 'invite_1' });
    expect(codec.parse('/join/')).toEqual({ kind: 'not_found', path: '/join/' });
    expect(codec.parse('/join/invite_1/extra')).toEqual({ kind: 'not_found', path: '/join/invite_1/extra' });
    expect(codec.parse('/join/%E0%A4%A')).toEqual({ kind: 'not_found', path: '/join/%E0%A4%A' });
    expect(codec.parse('/join/invite_1?invite=other')).toEqual({ kind: 'not_found', path: '/join/invite_1?invite=other' });
  });

  test('keeps a configured base path in every generated route', () => {
    const based = createHumanRouteCodec({ origin: 'https://preview.example', basePath: '/khala' });
    expect(based.createPath()).toBe('/khala/new');
    expect(based.conversationsPath()).toBe('/khala/conversations');
    expect(based.parse(based.archivedPath())).toEqual({ kind: 'archived', path: '/khala/archived' });
    expect(based.joinPath('invite 1')).toBe('/khala/join?invite=invite%201');
    expect(based.roomPath('room_1')).toBe('/khala/channels/room_1');
    expect(based.parse('/khala/channels/room_1')).toEqual({ kind: 'channel', path: '/khala/channels/room_1', roomId: 'room_1' });
  });

  test('rejects foreign origins, reserved API paths and malformed identifiers', () => {
    expect(codec.parse('https://evil.example/join?invite=invite_1')).toEqual({ kind: 'not_found', path: '/join?invite=invite_1' });
    expect(codec.parse('/api/human/auth/callback')).toEqual({ kind: 'not_found', path: '/api/human/auth/callback' });
    expect(codec.parse('/join?invite=')).toEqual({ kind: 'not_found', path: '/join?invite=' });
    expect(codec.parse('/channels/%00')).toEqual({ kind: 'not_found', path: '/channels/%00' });
    expect(codec.parse('/channel-requests/not-a-handle')).toEqual({ kind: 'not_found', path: '/channel-requests/not-a-handle' });
  });

  test('validates the injected origin and base path', () => {
    expect(() => createHumanRouteCodec({ origin: 'http://khala.aiur.team', basePath: '/' })).toThrow(/https origin/);
    expect(() => createHumanRouteCodec({ origin: 'https://khala.aiur.team/path', basePath: '/' })).toThrow(/exact origin/);
    expect(() => createHumanRouteCodec({ origin: 'https://khala.aiur.team', basePath: '//evil.example' })).toThrow(/base path/);
  });
});

describe('agent confirmation routes', () => {
  const codec = createHumanRouteCodec({ origin: 'https://khala.aiur.team', basePath: '/' });
  test('preserves the confirmation path and join identifier', () => {
    expect(codec.parse('/agent/confirm?joinId=j_7Qx2')).toEqual({ kind: 'agent_confirm', path: '/agent/confirm?joinId=j_7Qx2', joinId: 'j_7Qx2' });
    expect(codec.parse('/agent/confirm?joinId=%6A1')).toEqual({ kind: 'agent_confirm', path: '/agent/confirm?joinId=j1', joinId: 'j1' });
    const based = createHumanRouteCodec({ origin: 'https://khala.aiur.team', basePath: '/khala' });
    expect(based.agentConfirmPath('j1')).toBe('/khala/agent/confirm?joinId=j1');
    expect(based.parse(based.agentConfirmPath('j1')).kind).toBe('agent_confirm');
  });
  test('ignores tracking parameters that chat apps add to shared links', () => {
    const tag = 'utm_source=chatgpt.com';
    expect(codec.parse(`/agent/confirm?joinId=j1&${tag}`)).toEqual({ kind: 'agent_confirm', path: '/agent/confirm?joinId=j1', joinId: 'j1' });
    expect(codec.parse(`/join/inv_abc?${tag}`)).toEqual({ kind: 'join', path: '/join?invite=inv_abc', inviteRef: 'inv_abc' });
    expect(codec.parse(`${codec.roomPath('!room:khala.example')}?${tag}`)).toMatchObject({ kind: 'channel', roomId: '!room:khala.example' });
  });
  test.each(['/agent/confirm', '/agent/confirm/j_7Qx2', '/agent/confirm?joinId=a&joinId=b',
    '/agent/confirm?joinId=%2F', '/agent/confirm?joinId=',
    `/agent/confirm?joinId=${'x'.repeat(129)}`, '/agent/confirm?joinId=a%20b',
    'https://other.example/agent/confirm?joinId=j1'])('rejects invalid confirmation link %s', path => {
    expect(codec.parse(path).kind).toBe('not_found');
  });
});
