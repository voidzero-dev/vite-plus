import { writeFileSync } from 'node:fs';

// The relative paths fit in 8191 characters until cmd.exe quotes the spaces.
for (let i = 0; i < 128; i++) {
  const name = `entry ${String(i).padStart(3, '0')}${'-'.repeat(48)}.json`;
  writeFileSync(name, '{"ok":true}   \n');
}
