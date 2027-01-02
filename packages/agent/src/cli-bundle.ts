// Published entry, bundled to npm/dist/khala.mjs. Each command is its own lazy chunk so a
// hook never loads the MCP server or matrix-js-sdk.
import { runCli } from './cli';
import { useSeparateConnections } from './http-connections';
import { applyEnvProxy } from './proxy';

const hooks: Record<string, () => Promise<{ default: (stdin: string, argv: readonly string[]) => unknown }>> = {
  'session-start': () => import('../hooks/session-start'),
  deliver: () => import('../hooks/deliver'),
  'claude-wake': () => import('../hooks/claude-wake'),
};

const reexecuted = await applyEnvProxy();
// Hooks run on every turn and hold no connection open.
if (reexecuted === undefined && process.argv[2] !== 'hook') await useSeparateConnections();
process.exitCode = reexecuted ?? await runCli(process.argv.slice(2), {
  mcp: () => () => import('./mcp/main'),
  watch: () => () => import('./watch'),
  local: () => () => import('./local/cli'),
  install: () => () => import('./install/main'),
  wake: () => () => import('./wake/cli'),
  cloud: () => () => import('./cloud'),
  hook: name => Object.hasOwn(hooks, name) ? hooks[name] : undefined,
});
