const { execFileSync } = require('node:child_process');
const { copyFileSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');

// The runner links vite-plus above every fixture. Move outside that lookup tree
// so the project declares vite-plus but Node cannot resolve it.
const cli = dirname(require.resolve('vite-plus/package.json'));
const cwd = mkdtempSync(join(tmpdir(), 'vp-version-'));
try {
  copyFileSync('package.json', join(cwd, 'package.json'));
  writeFileSync(
    join(cwd, '.pnp.cjs'),
    `module.exports = { resolveToUnqualified: () => ${JSON.stringify(cli)} };`,
  );
  execFileSync(process.execPath, [join(cli, 'bin', 'vp'), process.argv[2]], { cwd, stdio: 'inherit' });
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
