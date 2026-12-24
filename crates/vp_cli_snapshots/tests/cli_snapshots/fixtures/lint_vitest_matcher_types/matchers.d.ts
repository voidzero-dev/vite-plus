import 'vite-plus/test';

interface CustomMatchers<R = unknown> {
  toBePositive(): R;
}

declare module 'vite-plus/test' {
  interface Assertion<T = any> extends CustomMatchers<T> {}
  interface AsymmetricMatchersContaining extends CustomMatchers {}
}
