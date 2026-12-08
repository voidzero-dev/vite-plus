import { resolveNpmAuthorization, resolveNpmRegistry } from '../../binding/index.js';
import { errorMessage } from './error.ts';

/**
 * Replace URL credentials in `text` with `***`, matching the Rust
 * `RedactedUrl`, so registry tokens in `user:token@host` URLs stay out of output.
 * Like URL parsers, the last `@` before the path ends the userinfo.
 */
export function redactUrlCredentials(text: string): string {
  return text.replaceAll(/([a-z][a-z\d+.-]*:\/\/)[^\s/?#]+@/gi, '$1***@');
}

/**
 * Resolve the npm registry base URL for the given scope (or the default
 * registry when `scope` is omitted). Honors `@scope:registry=...` entries
 * in `.npmrc` files and the matching `npm_config_@scope:registry` env
 * vars so private / mirrored registries work for org manifest fetches.
 */
export function getNpmRegistry(scope?: string): string {
  return resolveNpmRegistry(process.cwd(), scope?.replace(/^@/, ''));
}

/**
 * Build the `Authorization` header value for a registry URL from the
 * matching `//host[/path]/:_authToken=...` / `:_auth=...` entries in
 * `.npmrc`. Returns `undefined` when no credential is configured.
 */
export function getNpmAuthHeader(registryOrUrl: string): string | undefined {
  return resolveNpmAuthorization(process.cwd(), registryOrUrl) ?? undefined;
}

/**
 * `fetch` wrapper for npm registry URLs that retries with an
 * `Authorization` header on 401/403. Public registries never see the
 * token — we only reach into `.npmrc` when the server challenges us.
 *
 * `init.headers` is forwarded verbatim on both attempts (the retry
 * merges in the discovered auth header on top).
 */
export async function fetchNpmResource(
  url: string,
  init: Omit<RequestInit, 'signal'> & { timeoutMs: number },
): Promise<Response> {
  try {
    return await fetchWithAuthRetry(url, init);
  } catch (error) {
    if (error instanceof Error) {
      // Node's fetch rejects credential URLs with an error that repeats the URL.
      const text = error.cause ? `${error.message}: ${errorMessage(error.cause)}` : error.message;
      const redacted = redactUrlCredentials(text);
      if (redacted !== text) {
        // The original stack and cause repeat the credentials, so neither is kept.
        // oxlint-disable-next-line preserve-caught-error
        throw new Error(redacted);
      }
    }
    throw error;
  }
}

async function fetchWithAuthRetry(
  url: string,
  init: Omit<RequestInit, 'signal'> & { timeoutMs: number },
): Promise<Response> {
  const { timeoutMs, headers: callerHeaders, ...rest } = init;
  const first = await fetch(url, {
    ...rest,
    headers: callerHeaders,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (first.status !== 401 && first.status !== 403) {
    return first;
  }
  const authorization = getNpmAuthHeader(url);
  if (!authorization) {
    return first;
  }
  const headers = new Headers(callerHeaders);
  headers.set('authorization', authorization);
  return fetch(url, {
    ...rest,
    headers: Object.fromEntries(headers),
    signal: AbortSignal.timeout(timeoutMs),
  });
}
