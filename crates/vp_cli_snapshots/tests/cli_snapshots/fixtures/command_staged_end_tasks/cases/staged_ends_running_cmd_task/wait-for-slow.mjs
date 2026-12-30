import { existsSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

while (!existsSync('slow.started')) {
  await setTimeout(50);
}
