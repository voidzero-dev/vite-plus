import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { build } from 'rolldown';

import { bundleSbom } from '../../../scripts/bundle-sbom.ts';

export function createModuleEntryFileName(module: string) {
  // remove the .js extension in the require path
  // like `require('semver/functions/coerce.js') -> npm_entry_semver_functions_coerce.cjs`
  return `npm_entry_${module.replaceAll('/', '_').replace('.js', '')}.cjs`;
}

export async function buildCjsDeps(modules: Map<string, Set<string>>, distDir: string) {
  // Attribute each generated require() to its original callers in the ESM build.
  const distFiles = new Map<string, Set<string>>();
  for (const [module, importers] of modules) {
    const filename = createModuleEntryFileName(module);
    const distFile = join(distDir, `_${filename}`);
    await writeFile(distFile, `module.exports = require('${module}')\n`);
    distFiles.set(distFile, importers);
  }
  if (distFiles.size === 0) {
    return;
  }
  await build({
    input: Array.from(distFiles.keys()),
    plugins: [bundleSbom('core-tsdown-cjs', { entryImporters: distFiles })],
    platform: 'node',
    treeshake: true,
    output: {
      format: 'cjs',
      dir: distDir,
      entryFileNames: (chunkInfo) => {
        return `${chunkInfo.name.slice(1)}.cjs`;
      },
      chunkFileNames: (chunkInfo) => {
        return `npm_cjs_chunk_${chunkInfo.name || 'index'}.cjs`;
      },
    },
  });

  for (const file of distFiles.keys()) {
    await rm(file);
  }
}
