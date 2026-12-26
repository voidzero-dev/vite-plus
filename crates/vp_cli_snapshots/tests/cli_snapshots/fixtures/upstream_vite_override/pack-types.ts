import type { PackUserConfig, Rolldown } from 'vite-plus/pack';

// TypeScript accepts each value for a type that it cannot resolve. These two
// values are wrong, so each one must give an error.
export const chunk: Pick<Rolldown.OutputChunk, 'fileName'> = { fileName: 1 };
export const config: PackUserConfig = { dts: { oxc: { stripInternal: 'yes' } } };
