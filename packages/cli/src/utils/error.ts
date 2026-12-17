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

export function configLoadError(file: string, cause: unknown): Error {
  const message = cause instanceof Error ? cause.message : String(cause);
  const failure = new Error(`Failed to load config from ${file}: ${message}`, { cause });
  return Object.assign(failure, { code: 'ERR_VP_CONFIG' });
}
