export function errorMessage(error: unknown): string {
  return error !== null &&
    typeof error === 'object' &&
    'message' in error &&
    typeof error.message === 'string'
    ? error.message
    : String(error);
}

export function errorCode(error: unknown): string | undefined {
  return error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined;
}

/**
 * An error of a Vite plugin hook without stack frames: they point into the
 * plugin runner of Vite, not at the cause.
 */
export function hookError(message: string): Error {
  const error = new Error(message);
  error.stack = `${error.name}: ${error.message}`;
  return error;
}

export function configLoadError(file: string, cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : String(cause);
  const failure = new Error(`Failed to load config from ${file}: ${message}`, { cause });
  return Object.assign(failure, { code: 'ERR_VP_CONFIG' });
}
