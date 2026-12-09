import { readWorkspaceBinding } from './composition/wake';

/** One `.vsix` serves both editors; each keeps its own Khala harness state. */
export function harnessFor(appName: string): 'cursor' | 'vscode' {
  return /cursor/iu.test(appName) ? 'cursor' : 'vscode';
}

/** Session directories the agent's hooks last bound to these workspace folders. */
export async function boundSessionDirs(root: string, harness: string, folders: readonly string[]): Promise<string[]> {
  const dirs = new Set<string>();
  for (const folder of folders) {
    const binding = await readWorkspaceBinding(root, harness, folder);
    if (binding) dirs.add(binding.sessionDir);
  }
  return [...dirs];
}
