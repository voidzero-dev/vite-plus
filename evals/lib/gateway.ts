// A host-side gateway between the agent and the Anthropic API.
//
// The agent's sandbox can only reach loopback addresses, so Claude Code talks
// to this gateway and never holds the real credential: the gateway adds it to
// each request it forwards. It forwards only requests for the model under test
// without server-side web tools, so a Bash command in the sandbox cannot use
// the key to search the web or to ask a stronger model.

import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib';

import { isObjectValue, parseJsonValue } from '../../packages/cli/src/utils/json-value.ts';

export type GatewayCredential = { apiKey: string } | { authToken: string };

export interface GatewayOptions {
  /** The model under test: the only model a request may name. */
  model: string;
  /** The real credential. It stays in this process. */
  credential: GatewayCredential;
  /** The API origin to forward to (default https://api.anthropic.com). */
  upstream?: string;
  /** Receives one JSON line per request: no bodies, no credentials. */
  logFile: string;
  /** Called when the upstream API rejects the credential (HTTP 401 or 403). */
  onAuthFailure?: (status: number) => void;
}

export interface Gateway {
  /** Base URL for ANTHROPIC_BASE_URL. */
  url: string;
  /** The key the agent sends instead of the real one. Only this gateway accepts it. */
  token: string;
  close(): void;
}

const DEFAULT_UPSTREAM = 'https://api.anthropic.com';

// Requests that Claude Code makes. Anything else (batches, files, the
// legacy completions API) is refused.
const ROUTES: ReadonlyArray<{ method: string; path: RegExp; body: boolean }> = [
  { method: 'POST', path: /^\/v1\/messages$/, body: true },
  { method: 'POST', path: /^\/v1\/messages\/count_tokens$/, body: true },
  { method: 'GET', path: /^\/v1\/models(?:\/[^/]+)?$/, body: false },
];

// Server tools that reach the web or another model.
const FORBIDDEN_TOOL_TYPE = /^(?:web_search|web_fetch|advisor)/;

// Headers that belong to one connection, and the credentials this gateway replaces.
const DROPPED_HEADERS = new Set([
  'authorization',
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-api-key',
]);

// The Messages API takes request bodies of up to 32 MB. A compressed body may
// expand to twice that before the gateway refuses it.
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_DECODED_BYTES = 64 * 1024 * 1024;

interface LogEntry {
  time: string;
  method: string;
  path: string;
  model?: string;
  status: number;
  rejected?: string;
  durationMs: number;
}

function forwardedHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const result: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !DROPPED_HEADERS.has(name)) {
      result[name] = value;
    }
  }
  return result;
}

function decodeBody(body: Buffer, encoding: string | undefined): Buffer {
  const limit = { maxOutputLength: MAX_DECODED_BYTES };
  switch (encoding ?? 'identity') {
    case 'identity':
      return body;
    case 'gzip':
      return gunzipSync(body, limit);
    case 'deflate':
      return inflateSync(body, limit);
    case 'br':
      return brotliDecompressSync(body, limit);
    case 'zstd':
      return zstdDecompressSync(body, limit);
    default:
      throw new Error(`unsupported content-encoding ${encoding}`);
  }
}

/** The model a request names, and why the gateway refuses it, if it does. */
export interface RequestVerdict {
  model?: string;
  reason?: string;
}

/** Check a Messages API request body against the eval's policy. */
export function rejectionReason(text: string, model: string): RequestVerdict {
  let body;
  try {
    body = parseJsonValue(text);
  } catch {
    return { reason: 'the request body is not JSON' };
  }
  if (!isObjectValue(body)) {
    return { reason: 'the request body is not a JSON object' };
  }
  const requested = typeof body.model === 'string' ? body.model : undefined;
  if (requested !== model) {
    return {
      model: requested,
      reason: `model ${JSON.stringify(body.model ?? null)} is not allowed in this eval; use ${model}`,
    };
  }
  for (const tool of Array.isArray(body.tools) ? body.tools : []) {
    const type = isObjectValue(tool) ? tool.type : undefined;
    if (typeof type === 'string' && FORBIDDEN_TOOL_TYPE.test(type)) {
      return { model: requested, reason: `the server tool ${type} is not allowed in this eval` };
    }
  }
  if (body.mcp_servers !== undefined) {
    return { model: requested, reason: 'remote MCP servers are not allowed in this eval' };
  }
  if (body.fallbacks !== undefined) {
    return { model: requested, reason: 'fallbacks to another model are not allowed in this eval' };
  }
  return { model: requested };
}

/** The request body, or undefined once it grows past MAX_BODY_BYTES. */
function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        // Discard the rest, so the client can still read the refusal.
        req.off('data', onData);
        req.resume();
        chunks.length = 0;
        resolve(undefined);
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function isTooLarge(error: unknown): boolean {
  return error instanceof RangeError && 'code' in error && error.code === 'ERR_BUFFER_TOO_LARGE';
}

export async function startGateway(options: GatewayOptions): Promise<Gateway> {
  const upstream = new URL(options.upstream ?? DEFAULT_UPSTREAM);
  const upstreamBase = upstream.href.replace(/\/+$/, '');
  const send = upstream.protocol === 'https:' ? httpsRequest : httpRequest;
  const token = `vp-eval-${randomBytes(24).toString('hex')}`;
  let authFailureReported = false;

  const log = (entry: LogEntry) => {
    appendFileSync(options.logFile, `${JSON.stringify(entry)}\n`);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const started = Date.now();
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://gateway.invalid');
    let model: string | undefined;
    const finish = (status: number, rejected?: string) => {
      log({
        time: new Date(started).toISOString(),
        method,
        path: url.pathname,
        ...(model !== undefined && { model }),
        status,
        ...(rejected !== undefined && { rejected }),
        durationMs: Date.now() - started,
      });
    };
    const refuse = (status: number, reason: string) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: `vite-plus eval gateway: ${reason}` },
        }),
      );
      finish(status, reason);
    };

    const key = req.headers['x-api-key'];
    if (key !== token && req.headers.authorization !== `Bearer ${token}`) {
      refuse(401, 'missing or unknown gateway key');
      return;
    }
    const route = ROUTES.find((entry) => entry.method === method && entry.path.test(url.pathname));
    if (!route) {
      refuse(404, `${method} ${url.pathname} is not available in this eval`);
      return;
    }
    const tooLarge = (what: string, limit: number) =>
      refuse(413, `the ${what} is larger than ${limit} bytes`);
    const body =
      Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES ? undefined : await readBody(req);
    if (body === undefined) {
      tooLarge('request body', MAX_BODY_BYTES);
      return;
    }
    if (route.body) {
      let text: string;
      try {
        text = decodeBody(body, req.headers['content-encoding']).toString('utf8');
      } catch (error) {
        if (isTooLarge(error)) {
          tooLarge('decoded request body', MAX_DECODED_BYTES);
        } else {
          refuse(400, error instanceof Error ? error.message : String(error));
        }
        return;
      }
      const verdict = rejectionReason(text, options.model);
      ({ model } = verdict);
      if (verdict.reason !== undefined) {
        refuse(400, verdict.reason);
        return;
      }
    }

    const headers = forwardedHeaders(req.headers);
    if ('apiKey' in options.credential) {
      headers['x-api-key'] = options.credential.apiKey;
    } else {
      headers.authorization = `Bearer ${options.credential.authToken}`;
    }
    if (route.body) {
      headers['content-length'] = String(body.length);
    }
    const upstreamRequest = send(
      `${upstreamBase}${url.pathname}${url.search}`,
      { method, headers },
      (upstreamResponse) => {
        const status = upstreamResponse.statusCode ?? 502;
        if ((status === 401 || status === 403) && !authFailureReported) {
          authFailureReported = true;
          options.onAuthFailure?.(status);
        }
        // Stream the body as it arrives: Messages responses are server-sent events.
        res.writeHead(status, forwardedHeaders(upstreamResponse.headers));
        res.flushHeaders();
        upstreamResponse.pipe(res);
        upstreamResponse.on('error', () => res.destroy());
        res.on('close', () => finish(status, res.writableFinished ? undefined : 'aborted'));
      },
    );
    upstreamRequest.on('error', (error) => {
      if (res.headersSent) {
        res.destroy();
      } else {
        refuse(502, `upstream request failed: ${error.message}`);
      }
    });
    // The client went away: stop the upstream request too.
    res.on('close', () => {
      if (!res.writableFinished) {
        upstreamRequest.destroy();
      }
    });
    upstreamRequest.end(route.body ? body : undefined);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
      }
      res.end();
      log({
        time: new Date().toISOString(),
        method: req.method ?? 'GET',
        path: new URL(req.url ?? '/', 'http://gateway.invalid').pathname,
        status: 500,
        rejected: `gateway error: ${error instanceof Error ? error.message : String(error)}`,
        durationMs: 0,
      });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('The API gateway did not bind a TCP port');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    token,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
