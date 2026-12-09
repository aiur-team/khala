import path from 'node:path';
import { expect, it } from 'vitest';
import * as wake from './wake';

it('re-exports the shared wake rules the companion bundles', () => {
  expect(wake.wakeLine('0123abcd')).toBe('Khala: channel messages are waiting. Continue. (k-0123abcd)');
  expect(wake.COMPANION_DRIVER).toBe('companion');
  expect(wake.WAKE_REQUEST_FILE).toBe('wake-request.json');
  expect(wake.stateRoot({ XDG_STATE_HOME: path.resolve('/state') })).toBe(path.join(path.resolve('/state'), 'khala'));
});
