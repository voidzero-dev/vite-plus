import { realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

if (process.argv[2] === 'allow') {
  const folder = realpathSync('local-tool');
  writeFileSync(path.join(homedir(), '.npmrc'), `allow-scripts=${folder}\n`);
} else {
  symlinkSync(path.resolve('local-tool'), 'linked-tool', 'dir');
}
