import { chmodSync, copyFileSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// A standalone `vp` outside VP_HOME, as a CI job downloads it, with its own home.
const caseHome = process.env.VP_HOME;
if (process.argv[2] === 'copy') {
  mkdirSync('launcher');
  copyFileSync(path.join(caseHome, 'current', 'bin', 'vp'), path.join('launcher', 'vp'));
  chmodSync(path.join('launcher', 'vp'), 0o755);
  // The home reuses the case's Node.js runtimes, so it owns a nonempty directory.
  mkdirSync('home');
  writeFileSync(path.join('home', '.vp-owned'), 'vite-plus-owned-directory\n');
  symlinkSync(realpathSync(path.join(caseHome, 'js_runtime')), path.join('home', 'js_runtime'));
} else {
  // Setup skipped the managed copy's dependencies; link the case's vite-plus instead.
  const modules = path.join('home', 'launcher-test', 'node_modules');
  mkdirSync(modules, { recursive: true });
  const vitePlus = realpathSync(path.join(caseHome, 'current', 'node_modules', 'vite-plus'));
  symlinkSync(vitePlus, path.join(modules, 'vite-plus'));
}
