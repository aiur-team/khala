import { expect, it, vi } from 'vitest';
import { useSeparateConnections } from './http-connections';

const KEY = Symbol.for('undici.globalDispatcher.2');
class Agent { constructor(readonly options?: object) {} dispatch() {} }

it('turns shared HTTP/2 connections off where Node uses them by default', async () => {
  const scope: Record<symbol, unknown> = {};
  await useSeparateConnections({}, { undici: '8.7.0', scope, load: async () => { scope[KEY] = new Agent(); } });
  expect(scope[KEY]).toMatchObject({ options: { allowH2: false } });
});

it('keeps local servers off the proxy', async () => {
  const scope: Record<symbol, unknown> = { [KEY]: new Agent() };
  await useSeparateConnections({ HTTPS_PROXY: 'http://proxy', NO_PROXY: 'corp' }, { undici: '8.7.0', scope, load: async () => {} });
  expect(scope[KEY]).toMatchObject({ options: { allowH2: false, noProxy: 'corp,localhost,127.0.0.1,::1' } });
});

it('leaves older Node and an unknown dispatcher alone', async () => {
  const load = vi.fn(async () => {});
  const scope: Record<symbol, unknown> = { [KEY]: new Agent() };
  const before = scope[KEY];
  await useSeparateConnections({}, { undici: '7.28.0', scope, load });
  expect(load).not.toHaveBeenCalled();
  await useSeparateConnections({}, { undici: '9.0.0', scope: {}, load });
  class Odd { constructor(options?: object) { if (options) throw new Error('unsupported'); } }
  const odd = { [KEY]: new Odd() };
  await useSeparateConnections({}, { undici: '9.0.0', scope: odd, load });
  expect(odd[KEY]).toBeInstanceOf(Odd);
  expect(scope[KEY]).toBe(before);
});
