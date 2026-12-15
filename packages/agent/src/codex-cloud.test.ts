import { expect, it } from 'vitest';
import { isManagedCodexCloud } from './codex-cloud';

it('needs CODEX_ENVIRONMENT_ID: CODEX_CI=1 is set on every Codex shell, local or Cloud (#1469)', () => {
  expect(isManagedCodexCloud({ CODEX_CI: '1' })).toBe(false);
  expect(isManagedCodexCloud({ CODEX_CI: '1', CODEX_ENVIRONMENT_ID: '' })).toBe(false);
  expect(isManagedCodexCloud({ CODEX_CI: '1', CODEX_ENVIRONMENT_ID: 'env-test' })).toBe(true);
});
