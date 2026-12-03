import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const cli = join(dirname(require.resolve('vite-plus/package.json')), 'dist/pack-bin.js');
const child = fork(cli, ['--watch'], { silent: true });
const childExited = new AbortController();
child.once('exit', (code, signal) => {
  childExited.abort(new Error(`pack --watch exited before completing a build: ${signal ?? code}`));
});
let logs = '';
child.stdout.on('data', (data) => {
  logs += data;
});
child.stderr.on('data', (data) => {
  logs += data;
});

function waitForBuild() {
  return once(child, 'message', {
    signal: AbortSignal.any([childExited.signal, AbortSignal.timeout(20000)]),
  });
}

async function updateConfig(file, contents) {
  // Replace the complete file so the watcher cannot reload a temporarily empty config.
  const tempFile = `${file}.tmp`;
  await writeFile(tempFile, contents);
  await Promise.all([waitForBuild(), rename(tempFile, file)]);
}

try {
  // The onSuccess IPC message synchronizes edits with completed builds on every platform.
  await waitForBuild();
  const filename = (await readdir('dist')).find((file) => /\.m?js$/.test(file));
  const output = join('dist', filename);
  const before = await readFile(output, 'utf8');
  assert.match(before, /\n/);

  const config = await readFile('vite.config.ts', 'utf8');
  await updateConfig('vite.config.ts', config.replace('minify: false', 'minify: true'));

  const after = await readFile(output, 'utf8');
  assert.notEqual(after, before, 'the rebuilt output must use the updated pack configuration');
  assert.ok(
    after.trim().split('\n').length < before.trim().split('\n').length,
    'the rebuilt output must be minified',
  );
  // The second edit checks that the dependency is still watched after the config reloads.
  for (const outDir of ['dist-next', 'dist-final']) {
    await updateConfig('pack-options.ts', `export const outDir = '${outDir}';\n`);
    assert.equal(await readFile(join(outDir, filename), 'utf8'), after);
  }
  console.log('pack --watch applied the minify change and both outDir changes from the imported file');
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
}
