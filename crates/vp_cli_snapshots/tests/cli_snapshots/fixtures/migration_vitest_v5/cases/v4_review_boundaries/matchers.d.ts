import type { Assertion as A } from 'vitest';
declare global { namespace jest { interface Matchers<R, T> { toBeCustom(): R; } } }
type Result = A<string>;
