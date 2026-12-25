import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import corePkg from '../../../core/package.json' with { type: 'json' };
import cliPkg from '../../package.json' with { type: 'json' };
import type { JsonObject } from '../utils/json-value.ts';

// The core version encodes the bundled Vite version, so it differs from the
// CLI version (rfcs/core-version-alignment.md).
export const CORE_VERSION = corePkg.version;

export function writePackageJson(directory: string, manifest: JsonObject): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest));
}

/** Write core, or with another `name`, a Vite that does not export Rolldown. */
export function writeCore(
  directory: string,
  name = '@voidzero-dev/vite-plus-core',
  version = CORE_VERSION,
): void {
  writePackageJson(directory, {
    name,
    version,
    exports: {
      '.': './index.js',
      ...(name === '@voidzero-dev/vite-plus-core' && {
        './rolldown': './rolldown.js',
        './rolldown/filter': './filter.js',
      }),
      './package.json': './package.json',
    },
  });
  for (const file of ['index.js', 'rolldown.js', 'filter.js']) {
    writeFileSync(join(directory, file), '');
  }
}

export function writeRolldown(directory: string): void {
  writePackageJson(directory, {
    name: 'rolldown',
    exports: { '.': './index.js', './filter': './filter.js' },
  });
  writeFileSync(join(directory, 'index.js'), '');
  writeFileSync(join(directory, 'filter.js'), '');
}

export function writeCli(
  directory: string,
  version = cliPkg.version,
  viteSpec = `npm:@voidzero-dev/vite-plus-core@${CORE_VERSION}`,
): void {
  writePackageJson(directory, {
    name: 'vite-plus',
    version,
    dependencies: { vite: viteSpec },
    exports: { './package.json': './package.json' },
  });
}
