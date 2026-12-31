import { KhalaClientError } from './client';

/**
 * better-sqlite3 needs Node-API 10 (Node 22.14, 23.6 or 24). On an older Node, loading it is a segfault that
 * no catch can see: the MCP server vanishes with its tools. Refuse before anything loads it.
 */
export function assertNodeSupported(): void {
  if (Number(process.versions.napi) >= 10) return;
  console.error(`khala: unsupported_node ${process.version}`);
  throw new KhalaClientError('update_required', 'unsupported_node', { detail: process.version,
    remedy: `Khala is running on Node ${process.version}, which it does not support. Tell your user to make Node 22.18 or later in the 22.x series, or Node 24.11 or newer, their default, then resume this session from a new terminal (one that was already open keeps the old Node; node -v shows it) and join again.` });
}
