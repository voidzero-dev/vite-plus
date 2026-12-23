#!/usr/bin/env tsx
import { formatBadge } from '../src/index.ts';

enum ReleaseChannel {
  Stable = 'stable',
}

console.log(`RELEASE:${ReleaseChannel.Stable}:${formatBadge('1.0.0', 'ok')}`);
