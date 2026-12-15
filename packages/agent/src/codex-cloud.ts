/**
 * Managed Codex Cloud (a hosted chat driving a remote executor), as opposed to the Codex CLI or
 * desktop app. Heuristic, not a public Codex API: the 2026-12 managed executor sets CODEX_CI=1 and
 * CODEX_ENVIRONMENT_ID (#1468), the local CLI sets neither. Without both, Khala keeps its Codex CLI
 * behaviour. Revisit if Codex documents a stable signal.
 */
export function isManagedCodexCloud(env: NodeJS.ProcessEnv): boolean {
  return env.CODEX_CI === '1' && Boolean(env.CODEX_ENVIRONMENT_ID);
}

export const CODEX_CLOUD_INSTALL_NOTICE = [
  'managed Codex Cloud detected (CODEX_CI=1 and CODEX_ENVIRONMENT_ID are set)',
  // khala-terminology-allow: names the Codex Cloud chat surface, not a Khala channel
  'configured the Codex CLI inside this executor only; this managed Codex Cloud chat will not load these MCP tools or hooks, and restarting the executor does not reload its tools',
  'use the Khala Cloud bridge instead: khala cloud status, then khala cloud join \'<link your user gave you>\' (https://github.com/aiur-team/khala/blob/main/packages/agent/README.md#codex-cloud)',
];

/** The supported way to listen in managed Cloud: Khala cannot start a turn in an idle managed chat. */
export const CODEX_CLOUD_POLL = 'khala cloud read --channel <channel> --wait 50';
