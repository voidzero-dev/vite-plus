/** What the varlock integration loads next: the state between Vite+ and `varlock-exec.ts`. */
export interface LoadRequest {
  /** The environment for a schema without `@currentEnv`: the Vite mode. */
  environment: string;
  /**
   * Whether a required item with `@dynamic=boot` can be without a value. The
   * schema says that the server gets it when it starts.
   */
  allowsMissingBootValues: boolean;
}

let request: LoadRequest | undefined;

/** Allow the varlock integration to load the schema, as `next` says. */
export function requestLoad(next: LoadRequest): void {
  request = next;
}

/** The last request, or `undefined` before the first load. */
export function currentLoadRequest(): LoadRequest | undefined {
  return request;
}
