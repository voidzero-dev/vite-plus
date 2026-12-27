import 'vitest';

declare module 'vitest' {
  interface TestContext {
    user: string;
  }
}
