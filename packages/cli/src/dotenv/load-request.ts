/** What the varlock integration loads next: the state between Vite+ and `varlock-exec.ts`. */
export interface LoadRequest {
  /** The environment for a schema without `@currentEnv`: the Vite mode. */
  environment: string;
}

let request: LoadRequest | undefined;

/** Allow the varlock integration to load the schema, for the environment in `next`. */
export function requestLoad(next: LoadRequest): void {
  request = next;
}

/** The last request, or `undefined` before the first load. */
export function currentLoadRequest(): LoadRequest | undefined {
  return request;
}
