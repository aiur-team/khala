import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { KHALA_AGENT_VERSION } from '../version';
import { EventsError } from './events';
import type { ToolRegistry } from './registry';
import { JSON_RPC_VERSION, failure, hasOnly, plainObject, success, toolError, type JsonRpcId, type JsonRpcResponse } from './tool';

const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MAX_FRAME_BYTES = 81_920;
/** Recent calls that a late cancel notice can still reach: messages are handled in order, so it is often read after the reply. */
const CANCELLABLE_CALLS = 32;

export type McpServerOptions = Readonly<{
  input: Readable;
  output: Writable;
  signal?: AbortSignal | undefined;
  tools: ToolRegistry;
  serverInfo?: Readonly<{ name: string; version: string }>;
}>;

export type McpMessageContext = Readonly<{
  tools: ToolRegistry;
  serverInfo?: Readonly<{ name: string; version: string }> | undefined;
  /** Ignore unknown `initialize` params keys. HTTP only; stdio stays strict. */
  lenientInitialize?: boolean | undefined;
  /** MCP Events (`events/*`), HTTP only: a stdio agent is woken by its own harness. */
  events?: ((method: string, params: unknown) => Promise<unknown>) | undefined;
  /** Aborts when this call was cancelled or its reply could not be written. */
  signal?: AbortSignal | undefined;
}>;

type ServerContext = Readonly<{
  tools: ToolRegistry;
  serverInfo: Readonly<{ name: string; version: string }>;
  lenientInitialize: boolean;
  events: McpMessageContext['events'];
  signal: AbortSignal | undefined;
}>;

/**
 * Runs the dependency-free MCP stdio transport. Each input line is one JSON-RPC
 * message and each response is one JSON line. The caller owns the streams.
 */
export async function runMcpServer(options: McpServerOptions): Promise<void> {
  const { input, output, signal } = options;
  const context: McpMessageContext = { tools: options.tools, serverInfo: options.serverInfo };
  const decoder = new StringDecoder('utf8');
  let buffered = '';
  let discarding = false;
  const iterator = input[Symbol.asyncIterator]();
  const inFlight = new Set<Promise<void>>();
  const calls: Calls = new Map();
  let failed: { error: unknown } | undefined;
  while (!signal?.aborted) {
    const next = await nextChunk(iterator, signal);
    if (next.done) break;
    const chunk = next.value;
    let text = decoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    if (discarding) {
      const boundary = text.indexOf('\n');
      if (boundary === -1) continue;
      text = text.slice(boundary + 1);
      discarding = false;
    }
    buffered += text;
    let newline = buffered.indexOf('\n');
    while (newline !== -1 && !signal?.aborted) {
      const line = buffered.slice(0, newline).replace(/\r$/, '');
      buffered = buffered.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_FRAME_BYTES) {
        await writeResponse(output, failure(null, -32600, 'Invalid Request'), signal);
      } else if (line.trim().length > 0) {
        if (waitCall(line)) {
          // A read wait blocks up to 50 s; it must not stall other tool calls (responses carry their ids).
          const task: Promise<void> = processLine(line, output, context, signal, calls).catch(error => { failed ??= { error }; }).finally(() => inFlight.delete(task));
          inFlight.add(task);
        } else {
          await processLine(line, output, context, signal, calls);
        }
      }
      newline = buffered.indexOf('\n');
    }
    if (signal?.aborted) break;
    if (Buffer.byteLength(buffered) > MAX_FRAME_BYTES) {
      buffered = '';
      discarding = true;
      await writeResponse(output, failure(null, -32600, 'Invalid Request'), signal);
    }
  }
  if (signal?.aborted) return;
  buffered += decoder.end();
  if (!discarding && buffered.trim().length > 0) {
    await processLine(buffered.replace(/\r$/, ''), output, context, signal, calls);
  }
  await Promise.all(inFlight);
  if (failed) throw failed.error;
}

function waitCall(line: string): boolean {
  if (!line.includes('"wait"')) return false;
  try {
    const message = JSON.parse(line);
    return message?.method === 'tools/call' && message.params?.arguments?.wait !== undefined;
  } catch { return false; }
}

type Calls = Map<JsonRpcId, AbortController>;
async function processLine(
  line: string,
  output: Writable,
  context: McpMessageContext,
  signal: AbortSignal | undefined,
  calls: Calls,
): Promise<void> {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    await writeResponse(output, failure(null, -32700, 'Parse error'), signal);
    return;
  }

  if (plainObject(message) && message.method === 'notifications/cancelled' && plainObject(message.params)) {
    calls.get(message.params.requestId as JsonRpcId)?.abort();
    return;
  }
  const call = plainObject(message) && message.method === 'tools/call' ? new AbortController() : undefined;
  if (call) {
    calls.set(requestId(message), call);
    if (calls.size > CANCELLABLE_CALLS) calls.delete(calls.keys().next().value!);
  }
  const response = await handleMcpMessage(message, call ? { ...context, signal: call.signal } : context);
  if (response === undefined) return;
  try { await writeResponse(output, response, signal); } catch (error) { call?.abort(); throw error; }
  if (signal?.aborted) call?.abort();
}

/**
 * Dispatches one parsed JSON-RPC message for any transport. Returns the
 * response, or `undefined` for a notification (its tool call still runs).
 */
export async function handleMcpMessage(message: unknown, context: McpMessageContext): Promise<JsonRpcResponse | undefined> {
  const notification = plainObject(message) && !Object.hasOwn(message, 'id');
  const response = await handleMessage(message, {
    tools: context.tools,
    serverInfo: context.serverInfo ?? { name: 'khala', version: KHALA_AGENT_VERSION },
    lenientInitialize: context.lenientInitialize === true,
    events: context.events,
    signal: context.signal,
  }, notification);
  return notification ? undefined : response;
}

async function handleMessage(
  message: unknown,
  context: ServerContext,
  notification: boolean,
): Promise<JsonRpcResponse> {
  if (!plainObject(message) || !hasOnly(message, ['jsonrpc', 'id', 'method', 'params'])
    || message.jsonrpc !== JSON_RPC_VERSION || typeof message.method !== 'string') {
    return failure(requestId(message), -32600, 'Invalid Request');
  }

  const id = requestId(message);
  if (Object.hasOwn(message, 'id') && !validId(message.id)) return failure(null, -32600, 'Invalid Request');
  const split = splitMeta(message.params);
  if (split === INVALID_META) return failure(id, -32602, 'Invalid params');
  const { params, meta } = split;

  switch (message.method) {
    case 'initialize':
      if (!validInitializeParams(params, context.lenientInitialize)) return failure(id, -32602, 'Invalid params');
      return success(id, {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false }, ...(context.events ? { events: {} } : {}) },
        serverInfo: context.serverInfo,
      });
    case 'ping':
      return emptyParams(params) ? success(id, {}) : failure(id, -32602, 'Invalid params');
    case 'tools/list':
      return emptyParams(params)
        ? success(id, { tools: context.tools.definitions() })
        : failure(id, -32602, 'Invalid params');
    case 'tools/call':
      return callTool(id, params, meta, context, notification);
    default:
      if (context.events && message.method.startsWith('events/')) return callEvents(id, message.method, params, context.events);
      return failure(id, -32601, 'Method not found');
  }
}

async function callEvents(id: JsonRpcId, method: string, params: unknown, events: NonNullable<McpMessageContext['events']>): Promise<JsonRpcResponse> {
  try { return success(id, await events(method, params)); } catch (error) {
    return error instanceof EventsError ? failure(id, error.code, error.message, error.data) : failure(id, -32603, 'Internal error');
  }
}

async function callTool(
  id: JsonRpcId,
  params: unknown,
  meta: Readonly<Record<string, unknown>> | undefined,
  context: ServerContext,
  notification: boolean,
): Promise<JsonRpcResponse> {
  if (!plainObject(params) || !hasOnly(params, ['name', 'arguments'])
    || typeof params.name !== 'string' || !plainObject(params.arguments)) {
    return failure(id, -32602, 'Invalid params');
  }
  const tool = context.tools.resolve(params.name);
  if (tool === undefined) return failure(id, -32602, 'Invalid params');
  try {
    return await tool.call(params.arguments, { id, notification, meta, ...(context.signal ? { signal: context.signal } : {}) });
  } catch {
    return success(id, toolError('internal_error'));
  }
}

function validInitializeParams(value: unknown, lenient: boolean): value is { protocolVersion?: string } {
  if (value === undefined) return true;
  if (!plainObject(value) || (!lenient && !hasOnly(value, ['protocolVersion', 'capabilities', 'clientInfo']))) return false;
  if (Object.hasOwn(value, 'protocolVersion') && typeof value.protocolVersion !== 'string') return false;
  if (Object.hasOwn(value, 'capabilities') && !plainObject(value.capabilities)) return false;
  return !Object.hasOwn(value, 'clientInfo') || plainObject(value.clientInfo);
}

const INVALID_META = Symbol('invalid _meta');

// MCP reserves `_meta` on every request's params; Codex 0.154.0 sends
// `{ _meta: { progressToken } }` on `tools/list` and its thread on `tools/call`.
// Split an object `_meta` off so the strict per-method checks below see only
// method parameters, and the tool receives the metadata.
function splitMeta(value: unknown): Readonly<{ params: unknown; meta: Readonly<Record<string, unknown>> | undefined }> | typeof INVALID_META {
  if (!plainObject(value) || !Object.hasOwn(value, '_meta')) return { params: value, meta: undefined };
  const { _meta: meta, ...rest } = value;
  return plainObject(meta) ? { params: rest, meta } : INVALID_META;
}

function emptyParams(value: unknown): boolean {
  return value === undefined || (plainObject(value) && Object.keys(value).length === 0);
}

function requestId(message: unknown): JsonRpcId {
  if (!plainObject(message) || !Object.hasOwn(message, 'id') || !validId(message.id)) return null;
  return message.id;
}

function validId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === 'string'
    || (typeof value === 'number' && Number.isFinite(value));
}

function writeResponse(
  output: Writable,
  response: JsonRpcResponse,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error | null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }
    output.write(`${JSON.stringify(response)}\n`, finish);
  });
}

function nextChunk(
  iterator: AsyncIterator<unknown>,
  signal: AbortSignal | undefined,
): Promise<IteratorResult<unknown>> {
  if (signal?.aborted) return Promise.resolve({ done: true, value: undefined });
  const pending = iterator.next();
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const abort = () => resolve({ done: true, value: undefined });
    signal.addEventListener('abort', abort, { once: true });
    pending.then(
      value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}
