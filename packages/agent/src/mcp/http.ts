// Streamable HTTP door for `khala mcp --http` (RM-05, KTD1/KTD5). Stateless: POST /mcp returns JSON, no SSE, no
// Mcp-Session-Id. The bearer token is the only identity. Never log headers, tokens or bodies.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { MentionEvents } from './events';
import type { OAuth, OAuthHandler } from './oauth/routes';
import type { ToolRegistry } from './registry';
import { handleMcpMessage, MAX_FRAME_BYTES } from './server';
import { failure, plainObject, type JsonRpcId } from './tool';

export const MAX_IN_FLIGHT_PER_GRANT = 4;

export type McpHttpOptions = {
  port: number;
  /** https origin the tunnel serves, e.g. https://nook.example.ts.net */
  publicUrl: string;
  tools: ToolRegistry;
  oauth: OAuth;
  events?: MentionEvents;
  log?: (line: string) => void;
};

class TooLarge extends Error {}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) { chunks.length = 0; req.removeAllListeners('data'); req.resume(); reject(new TooLarge()); }
      else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('cache-control', 'no-store');
  res.setHeader('x-content-type-options', 'nosniff');
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
  if (body === undefined) { res.end(); return; }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

const short = (value: unknown) => typeof value === 'string' ? value.slice(0, 64) : undefined;

export function createMcpHttpServer(options: McpHttpOptions) {
  const publicUrl = new URL(options.publicUrl);
  const log = options.log ?? (line => { process.stderr.write(line + '\n'); });
  const challenge = `Bearer resource_metadata="${publicUrl.origin}/.well-known/oauth-protected-resource", scope="khala"`;
  const inFlight = new Map<string, number>();
  const logged = new Set<string>();
  const { routes } = options.oauth;
  const oauthRoutes: Record<string, OAuthHandler> = {
    '/.well-known/oauth-protected-resource': routes.protectedResource,
    '/.well-known/oauth-authorization-server': routes.authServerMetadata,
    '/authorize': routes.authorize,
    '/token': routes.token,
    '/revoke': routes.revoke,
  };
  let port = 0;

  async function oauthRoute(handler: OAuthHandler, req: IncomingMessage, res: ServerResponse) {
    const headers = new Headers();
    for (const name of ['cookie', 'content-type', 'origin'] as const) {
      const value = req.headers[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    const method = req.method ?? 'GET';
    const body = method === 'GET' || method === 'HEAD' ? undefined : (await readBody(req)).toString('utf8');
    const response = await handler(new Request(publicUrl.origin + req.url, { method, headers, ...body === undefined ? {} : { body } }));
    res.statusCode = response.status;
    response.headers.forEach((value, key) => { if (key !== 'set-cookie') res.setHeader(key, value); });
    const cookies = response.headers.getSetCookie();
    if (cookies.length) res.setHeader('set-cookie', cookies);
    res.end(Buffer.from(await response.arrayBuffer()));
  }

  function logHandshake(message: unknown) {
    if (!plainObject(message) || (message.method !== 'initialize' && message.method !== 'server/discover') || logged.has(message.method)) return;
    logged.add(message.method);
    const params = plainObject(message.params) ? message.params : {};
    const client = plainObject(params.clientInfo) ? params.clientInfo : {};
    log(JSON.stringify({ at: 'mcp_handshake', method: message.method, protocolVersion: short(params.protocolVersion),
      clientInfo: { name: short(client.name), version: short(client.version) }, paramKeys: Object.keys(params).map(short) }));
  }

  async function mcp(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== 'POST') return send(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
    const bearer = /^Bearer ([A-Za-z0-9_-]{16,256})$/.exec(req.headers.authorization ?? '')?.[1];
    const grant = bearer === undefined ? null : await options.oauth.verify(bearer);
    if (grant === null) { req.resume(); return send(res, 401, { error: 'invalid_token' }, { 'www-authenticate': challenge }); }
    let message: unknown;
    try { message = JSON.parse((await readBody(req)).toString('utf8')); }
    catch (error) {
      if (error instanceof TooLarge) return send(res, 413, { error: 'payload_too_large' }, { connection: 'close' });
      return send(res, 400, failure(null, -32700, 'Parse error'));
    }
    const id: JsonRpcId = plainObject(message) && (typeof message.id === 'string' || typeof message.id === 'number') ? message.id : null;
    const count = inFlight.get(grant.grantId) ?? 0;
    if (count >= MAX_IN_FLIGHT_PER_GRANT) return send(res, 200, failure(id, -32000, 'busy'));
    inFlight.set(grant.grantId, count + 1);
    try {
      logHandshake(message);
      const response = await handleMcpMessage(message, { tools: options.tools, lenientInitialize: true,
        ...(options.events ? { events: (method, params) => options.events!.handle(method, params, grant.grantId) } : {}) });
      return response === undefined ? send(res, 202) : send(res, 200, response);
    } finally {
      const left = (inFlight.get(grant.grantId) ?? 1) - 1;
      if (left > 0) inFlight.set(grant.grantId, left); else inFlight.delete(grant.grantId);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    try {
      const host = req.headers.host?.toLowerCase();
      if (host !== publicUrl.host && host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 421, { error: 'misdirected' });
      if (req.headers.origin !== undefined && req.headers.origin !== publicUrl.origin) return send(res, 403, { error: 'forbidden_origin' });
      if (Number(req.headers['content-length']) > MAX_FRAME_BYTES) { req.resume(); return send(res, 413, { error: 'payload_too_large' }, { connection: 'close' }); }
      const pathname = new URL(req.url ?? '/', publicUrl.origin).pathname;
      if (pathname === '/mcp') return await mcp(req, res);
      const handler = oauthRoutes[pathname];
      if (handler) return await oauthRoute(handler, req, res);
      send(res, 404, { error: 'not_found' });
    } catch (error) {
      if (error instanceof TooLarge) return send(res, 413, { error: 'payload_too_large' }, { connection: 'close' });
      // Only the error class: messages can carry request data.
      log(JSON.stringify({ at: 'mcp_http', reason: error instanceof Error ? error.name : 'unknown_error' }));
      if (!res.headersSent) send(res, 500, { error: 'internal_error' });
    }
  }

  const server = createServer((req, res) => { void handle(req, res); });
  return {
    listen(): Promise<{ port: number }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        // Loopback only: the tunnel is the one way in.
        server.listen({ host: '127.0.0.1', port: options.port }, () => {
          server.off('error', reject);
          const address = server.address();
          if (!address || typeof address === 'string') return reject(new Error('invalid_address'));
          port = address.port;
          resolve({ port });
        });
      });
    },
    close(): Promise<void> {
      return new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    },
  };
}
