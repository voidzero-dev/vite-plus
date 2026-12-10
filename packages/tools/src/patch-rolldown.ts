/**
 * Backport Rolldown's oxc_resolver 11.25 migration to the pinned v1.4.0 source.
 *
 * oxc-node 1.0.4 requires oxc_resolver 11.25, whose ResolveOptions and TsConfig
 * APIs are incompatible with 11.24. Rolldown fixed this upstream in
 * https://github.com/rolldown/rolldown/commit/0567a27e5; keep this patch until
 * the pinned release contains that commit. CI runs this after checkout, and
 * sync-remote runs it after resetting the vendored repository.
 *
 * Keep this free of package imports: CI runs it before installing dependencies.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { parseCargoOxcVersions, replaceCargoCrateVersion } from './cargo-toml.ts';

const ROLLDOWN_DIR = 'rolldown';
const RESOLVER_PATCH = join('packages', 'tools', 'patches', 'rolldown-oxc-resolver-11.25.patch');
const PATCH_ADDED_PATHS = [
  'crates/rolldown/tests/rolldown/warnings/tsconfig_circular_extend',
  'crates/rolldown/tests/rolldown/warnings/tsconfig_extends_not_found',
  'packages/rolldown/tests/utils/fixtures/extends-missing/tsconfig.json',
];

export function patchRolldown(rootDir: string = process.cwd()): void {
  const resolverConfigPath = join(
    rootDir,
    ROLLDOWN_DIR,
    'crates/rolldown_resolver/src/resolver_config.rs',
  );
  const resolverConfig = readFileSync(resolverConfigPath, 'utf8');

  if (!resolverConfig.includes('package_map: None')) {
    // sync-remote resets tracked files but leaves fixtures added by an earlier
    // application behind. Clean only the paths owned by this patch.
    execFileSync('git', ['clean', '-fd', '--', ...PATCH_ADDED_PATHS], {
      cwd: join(rootDir, ROLLDOWN_DIR),
      stdio: 'inherit',
    });
    const patchPath = resolve(rootDir, RESOLVER_PATCH);
    execFileSync('git', ['apply', '--check', '--directory=rolldown', patchPath], {
      cwd: rootDir,
      stdio: 'inherit',
    });
    execFileSync('git', ['apply', '--directory=rolldown', patchPath], {
      cwd: rootDir,
      stdio: 'inherit',
    });
    console.log('[patch-rolldown] ✓ Backported oxc_resolver 11.25 compatibility');
  }

  const cargoPath = join(rootDir, ROLLDOWN_DIR, 'Cargo.toml');
  const originalCargoToml = readFileSync(cargoPath, 'utf8');
  let cargoToml = originalCargoToml;
  const versions = parseCargoOxcVersions(cargoToml);
  for (const crate of ['oxc_resolver', 'oxc_resolver_napi']) {
    if (versions.get(crate) === '11.24.3') {
      cargoToml = replaceCargoCrateVersion(cargoToml, crate, '11.25.0');
    }
  }
  if (originalCargoToml !== cargoToml) {
    writeFileSync(cargoPath, cargoToml);
    console.log('[patch-rolldown] ✓ Cargo.toml: synchronized oxc_resolver 11.25');
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  import.meta.filename === realpathSync(process.argv[1])
) {
  patchRolldown();
}
