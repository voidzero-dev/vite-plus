const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');

// The snapshot runner links its own vite-plus above the project. Run outside
// that tree so only Yarn's generated lockfile can identify the Vitest version.
const cli = join(dirname(require.resolve('vite-plus/package.json')), 'bin', 'vp');
const cwd = fs.mkdtempSync(join(tmpdir(), 'vp-pnp-catalog-'));
try {
  for (const file of ['package.json', '.yarnrc.yml', 'yarn.lock', '.pnp.cjs', '.yarn']) {
    fs.cpSync(file, join(cwd, file), { recursive: true });
  }
  const spec = require('./package.json').devDependencies['vite-plus'];
  execFileSync(
    process.execPath,
    ['--require', join(__dirname, 'check-loader.cjs'), cli, 'migrate', '--no-interactive'],
    { cwd, stdio: 'inherit' },
  );
  const pkg = JSON.parse(fs.readFileSync(join(cwd, 'package.json'), 'utf8'));
  assert.match(fs.readFileSync(join(cwd, '.yarnrc.yml'), 'utf8'), /^nodeLinker: node-modules$/m);
  assert.ok(fs.existsSync(join(cwd, 'node_modules/vite-plus/package.json')));
  if (spec) {
    assert.equal(pkg.devDependencies['vite-plus'], spec);
    console.log('Preserved ' + spec);
  } else {
    assert.equal(pkg.devDependencies['vite-plus'], 'catalog:');
    assert.equal(pkg.scripts.test, 'vp test run');
    console.log('Migrated test script to ' + pkg.scripts.test);
  }
} finally {
  fs.rmSync(cwd, { recursive: true, force: true });
}
