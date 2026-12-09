import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { watchFiles } from './watch';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'khala-companion-watch-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

it('reports changes to the watched names only', async () => {
  const onChange = vi.fn();
  const watcher = watchFiles(dir, ['wake-request.json'], onChange);
  try {
    await fs.writeFile(path.join(dir, 'companion.json'), '{}');
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(onChange).not.toHaveBeenCalled();
    await fs.writeFile(path.join(dir, 'wake-request.json'), '{}');
    await vi.waitFor(() => expect(onChange).toHaveBeenCalled());
  } finally { watcher.dispose(); }
});

it('tolerates a directory that does not exist', () => {
  expect(() => watchFiles(path.join(dir, 'missing'), ['wake-request.json'], vi.fn()).dispose()).not.toThrow();
});
