import { createHmac } from 'node:crypto';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InboxEntry } from '@khala/contracts/m1/inbox';
import type { ListeningMode } from '@khala/contracts/m1/listening-mode';
import { sessionFiles } from '../state';
import { createMentionEvents, isPublicAddress, postWebhook, type MentionEvents, type WebhookPost } from './events';
import { createToolRegistry } from './registry';
import { handleMcpMessage } from './server';

const SECRET = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const OTHER_SECRET = 'whsec_' + Buffer.alloc(32, 9).toString('base64');
const URL_A = 'https://callback.example/hook/a';
const subscribeParams = (over: Record<string, unknown> = {}, delivery: Record<string, unknown> = {}) =>
  ({ name: 'mention', arguments: {}, cursor: null, ttlMs: null, delivery: { mode: 'webhook', url: URL_A, secret: SECRET, ...delivery }, ...over });
const message = (body: string, over: Partial<InboxEntry> = {}): InboxEntry => ({ eventId: '$m1', roomId: '!r', ts: '2026-12-31T18:00:00.000Z', sender: '@owner:hs',
  senderLabel: 'Owner', senderKind: 'human', kind: 'message', body, ...over });

let root: string; let sessionDir: string; let now: number; let grants: Set<string>; let mode: ListeningMode; let events: MentionEvents;
let posts: { url: string; headers: Record<string, string>; body: Record<string, unknown>; raw: string }[];
let answer: (body: Record<string, unknown>) => { status: number; body: string };
const post: WebhookPost = async (url, headers, raw) => {
  const body = JSON.parse(raw) as Record<string, unknown>;
  posts.push({ url, headers, body, raw });
  return answer(body);
};
const echo = (body: Record<string, unknown>) => ({ status: 200, body: JSON.stringify(body.type === 'verification' ? { challenge: body.challenge } : {}) });
const open = () => createMentionEvents({ sessionDir, post, clock: () => now, retryDelaysMs: [1, 1], log: () => {}, activeGrants: async () => grants,
  channel: async roomId => roomId === '!r' ? { name: 'Team', you: 'dot', mode } : null });
const delivered = () => posts.filter(item => item.body.type !== 'verification');

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-events-'));
  sessionDir = sessionFiles('chatgpt', 'dot', { XDG_STATE_HOME: root }).dir;
  now = Date.parse('2026-12-31T18:00:00Z'); grants = new Set(['g_1']); mode = 'async'; posts = []; answer = echo;
  events = open();
});
afterEach(async () => { events.close(); await fs.rm(root, { recursive: true, force: true }); });

describe('subscribing', () => {
  it('checks the callback with a signed challenge, and repeats are the same subscription', async () => {
    const first = await events.handle('events/subscribe', subscribeParams(), 'g_1') as Record<string, unknown>;
    expect(first).toEqual({ id: expect.stringMatching(/^sub_/), refreshBefore: '2027-01-01T18:00:00.000Z', cursor: null, truncated: false });
    expect(posts).toHaveLength(1);
    const { headers, raw } = posts[0]!;
    expect(headers['webhook-signature']).toBe('v1,' + createHmac('sha256', Buffer.alloc(32, 7)).update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.${raw}`).digest('base64'));
    expect(headers['X-MCP-Subscription-Id']).toBe(first.id);
    expect(await events.handle('events/subscribe', subscribeParams({ ttlMs: 3_600_000 }), 'g_1')).toMatchObject({ id: first.id, refreshBefore: '2026-12-31T19:00:00.000Z' });
    expect(posts).toHaveLength(1);
    await events.notify(message('@dot hi'));
    expect(delivered()).toHaveLength(1);
    if (process.platform !== 'win32') expect((await fs.stat(path.join(sessionDir, 'events.json'))).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['a wrong challenge', () => ({ status: 200, body: '{"challenge":"no"}' }), 'challenge_mismatch'],
    ['an error status', () => ({ status: 500, body: '' }), 'unexpected_status'],
    ['a refused address', () => { throw new Error('blocked_address'); }, 'blocked_address'],
  ])('stores nothing after %s', async (_name, reply, reason) => {
    answer = reply;
    await expect(events.handle('events/subscribe', subscribeParams(), 'g_1')).rejects.toMatchObject({ code: -32015, data: { reason } });
    answer = echo; posts = [];
    await events.notify(message('@dot hi'));
    expect(posts).toHaveLength(0);
  });

  it.each([
    ['another event', subscribeParams({ name: 'other' })], ['unknown arguments', subscribeParams({ arguments: { channel: 'x' } })],
    ['plain http', subscribeParams({}, { url: 'http://callback.example/a' })], ['credentials in the URL', subscribeParams({}, { url: 'https://u:p@callback.example/a' })],
    ['a short secret', subscribeParams({}, { secret: 'whsec_c2hvcnQ=' })], ['polling', subscribeParams({}, { mode: 'poll' })], ['a bad ttl', subscribeParams({ ttlMs: -1 })],
  ])('refuses %s before any request', async (_name, params) => {
    await expect(events.handle('events/subscribe', params, 'g_1')).rejects.toMatchObject({ code: -32602 });
    expect(posts).toHaveLength(0);
  });

  it('re-checks the callback for a new secret and signs with both for a while', async () => {
    await events.handle('events/subscribe', subscribeParams(), 'g_1');
    await events.handle('events/subscribe', subscribeParams({}, { secret: OTHER_SECRET }), 'g_1');
    expect(posts).toHaveLength(2);
    await events.notify(message('@dot hi'));
    expect(delivered()[0]!.headers['webhook-signature']!.split(' ')).toHaveLength(2);
    now += 11 * 60_000;
    await events.notify(message('@dot again', { eventId: '$m2' }));
    expect(delivered()[1]!.headers['webhook-signature']!.split(' ')).toHaveLength(1);
  });
});

describe('delivery', () => {
  beforeEach(async () => { await events.handle('events/subscribe', subscribeParams(), 'g_1'); posts = []; });

  it('sends the channel, sender and message ID, never the text', async () => {
    await events.notify(message('@dot the secret plan'));
    const { body, headers, raw } = delivered()[0]!;
    expect(body).toEqual({ eventId: expect.stringMatching(/^evt_/), name: 'mention', timestamp: '2026-12-31T18:00:00.000Z', cursor: null,
      data: { channel: 'Team', from: 'Owner', messageId: '$m1' } });
    expect(headers['webhook-id']).toBe(body.eventId);
    expect(raw).not.toContain('secret plan');
  });

  it('follows the listening mode', async () => {
    await events.notify(message('nothing for you'));
    expect(posts).toHaveLength(0);
    mode = 'mute';
    await events.notify(message('@dot hi'));
    expect(posts).toHaveLength(0);
    mode = 'sync';
    await events.notify(message('anyone?'));
    expect(posts).toHaveLength(1);
  });

  it('retries a failure with the same event ID, then gives up', async () => {
    let calls = 0;
    answer = body => { calls += 1; return calls === 1 ? { status: 503, body: '' } : echo(body); };
    await events.notify(message('@dot hi'));
    expect(posts.map(item => item.headers['webhook-id'])).toEqual([posts[0]!.body.eventId, posts[0]!.body.eventId]);
    posts = []; answer = () => ({ status: 503, body: '' });
    await events.notify(message('@dot hi'));
    expect(posts).toHaveLength(3);
  });

  it('stops for good after 410, and does not retry 413', async () => {
    answer = () => ({ status: 413, body: '' });
    await events.notify(message('@dot hi'));
    expect(posts).toHaveLength(1);
    answer = () => ({ status: 410, body: '' });
    await events.notify(message('@dot hi'));
    await events.notify(message('@dot hi'));
    expect(posts).toHaveLength(2);
  });

  it('stays silent after unsubscribe, expiry or a revoked grant', async () => {
    grants = new Set();
    await events.notify(message('@dot hi'));
    grants = new Set(['g_1']);
    now += 25 * 60 * 60_000;
    await events.notify(message('@dot hi'));
    await events.handle('events/subscribe', subscribeParams(), 'g_1');
    const params = { name: 'mention', arguments: {}, delivery: { mode: 'webhook', url: URL_A } };
    for (let i = 0; i < 2; i += 1) expect(await events.handle('events/unsubscribe', params, 'g_1')).toEqual({});
    await events.notify(message('@dot hi'));
    expect(delivered()).toHaveLength(0);
  });

  it('keeps the subscription across a restart', async () => {
    events.close();
    events = open();
    await events.notify(message('@dot hi'));
    expect(delivered()).toHaveLength(1);
  });
});

it('never connects to an address that is not public', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '100.100.0.1', '169.254.169.254', '172.20.0.1', '192.168.1.1', '224.0.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', '2001:db8::1', '64:ff9b::a00:1']) expect(isPublicAddress(address), address).toBe(false);
  for (const address of ['1.1.1.1', '104.18.2.3', '2606:4700::1111']) expect(isPublicAddress(address), address).toBe(true);
  for (const url of ['https://127.0.0.1/x', 'https://[::1]/x', 'https://localhost/x', 'https://169.254.169.254/latest']) await expect(postWebhook(url, {}, '{}')).rejects.toThrow('blocked_address');
});

it('is advertised and served over HTTP only', async () => {
  const tools = createToolRegistry([]);
  const handle = vi.fn(async (method: string, params: unknown) => events.handle(method, params, 'g_1'));
  const call = (method: string, params: unknown, on = true) => handleMcpMessage({ jsonrpc: '2.0', id: 1, method, params }, { tools, ...(on ? { events: handle } : {}) });
  expect((await call('initialize', {}))?.result).toMatchObject({ capabilities: { events: {} } });
  expect((await call('initialize', {}, false))?.result).not.toHaveProperty('capabilities.events');
  expect((await call('events/list', {}))?.result).toMatchObject({ events: [{ name: 'mention', delivery: ['webhook'] }] });
  expect((await call('events/list', {}, false))?.error?.code).toBe(-32601);
  answer = () => ({ status: 500, body: '' });
  expect((await call('events/subscribe', subscribeParams()))?.error).toEqual({ code: -32015, message: 'Callback verification failed', data: { reason: 'unexpected_status' } });
});
