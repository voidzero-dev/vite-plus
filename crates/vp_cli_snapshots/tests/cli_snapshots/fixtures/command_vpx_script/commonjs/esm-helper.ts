import fallback, { name } from 'esm-only';

export const helper: string = `${name}, ${fallback}`;

export function position(options: { depth: number } = { depth: 1 }): string | undefined {
  const depth: number = options.depth; const { stack = '' } = new Error('position');
  return /esm-helper\.ts:\d+/.exec(stack.split('\n')[depth] ?? '')?.[0];
}
