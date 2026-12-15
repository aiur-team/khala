import { statSync } from 'node:fs';
import { expect, test } from 'vitest';

// Every cold visit downloads these. The logo renders at most 224 px tall on the splash and 24 px in the app header,
// so a 2x / 4x copy looks the same; the 1215x1068 original was 594 KB, most of a cold splash load (#1484).
const BUDGETS = [
  ['./public/assets/aiur-logo.png', 150_000],
  ['../ui/khala/assets/aiur-logo-header.png', 16_000],
] as const;

test.each(BUDGETS)('%s stays within its byte budget', (path, budget) => {
  expect(statSync(new URL(path, import.meta.url)).size).toBeLessThanOrEqual(budget);
});
