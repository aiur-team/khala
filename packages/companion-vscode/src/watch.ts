import * as fs from 'node:fs';
import path from 'node:path';

/** fs.watch on the directory, filtered to `names`. The companion's 2 s tick is the poll fallback for lost events. */
export function watchFiles(dir: string, names: readonly string[], onChange: () => void): { dispose(): void } {
  let watcher: fs.FSWatcher | undefined;
  try {
    watcher = fs.watch(dir, (_event, name) => { if (name === null || names.includes(path.basename(name.toString()))) onChange(); });
    watcher.on('error', () => { watcher?.close(); watcher = undefined; });
  } catch { /* Unsupported or missing: the tick still polls this directory. */ }
  return { dispose() { watcher?.close(); } };
}
