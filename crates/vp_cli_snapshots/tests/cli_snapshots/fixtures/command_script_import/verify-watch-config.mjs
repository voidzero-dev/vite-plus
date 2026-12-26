// Prints the files that a script reports to its watcher when it calls Vite's loadConfigFromFile().
// Vite imports a bundle of the config and deletes it. A watcher that has the bundle takes the
// deletion for an edit and runs the script again, in a loop. This script takes the place of the
// watcher, because the loop itself depends on when the watcher starts to watch the bundle.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { posix } from 'node:path';

async function report(thread) {
  const child = spawn(
    process.execPath,
    ['--import=vite-plus/register', 'src/watch-config/main.ts', thread],
    {
      env: { ...process.env, WATCH_REPORT_DEPENDENCIES: '1' },
      stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
    },
  );
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  const files = new Set();
  child.on('message', (message) => {
    for (const url of message['watch:import'] ?? []) {
      if (/\/watch-config\/|\/\.vite-temp\//.test(url)) {
        files.add(posix.basename(url));
      }
    }
  });
  // The channel closes after the last report.
  const [[code]] = await Promise.all([once(child, 'close'), once(child, 'disconnect')]);
  process.exitCode ||= code;
  return `${output}reported ${[...files].sort().join(', ')}\n`;
}

const reports = await Promise.all(['main', 'worker'].map(report));
process.stdout.write(
  reports.join('').replaceAll(/timestamp-\d+-[\da-f]+/g, 'timestamp-<ms>-<hex>'),
);
