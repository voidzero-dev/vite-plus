import { formatBadge } from '../src/index.ts';

enum RegisterKind {
  Preload = 'preload',
}

console.log(`REGISTER:${RegisterKind.Preload}:${formatBadge('hook', 'warn')}`);
