import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';

import { build } from 'rolldown';

import { bundleSbom } from '../../../scripts/bundle-sbom.ts';
import { bundledModuleIds } from '../../../scripts/generate-license.ts';

export function createModuleEntryFileName(module: string) {
  // remove the .js extension in the require path
  // like `require('semver/functions/coerce.js') -> npm_entry_semver_functions_coerce.cjs`
  return `npm_entry_${module.replaceAll('/', '_').replace('.js', '')}.cjs`;
}

export async function buildCjsDeps(
  modules: Map<string, Set<string>>,
  distDir: string,
): Promise<Array<string>> {
  if (!modules.size) {
    return [];
  }
  // Attribute each generated require() to its original callers in the ESM build.
  const entryImporters = new Map<string, Set<string>>();
  for (const [module, importers] of modules) {
    const filename = createModuleEntryFileName(module);
    const distFile = join(distDir, `_${filename}`);
    await writeFile(distFile, `module.exports = require('${module}')\n`);
    entryImporters.set(distFile, importers);
  }
  const entries = [...entryImporters.keys()];
  const { output } = await build({
    input: entries,
    plugins: [bundleSbom('cli-tsdown-cjs', { entryImporters })],
    platform: 'node',
    treeshake: true,
    onLog(level, log, defaultHandler) {
      // Rolldown keeps the unresolved `require`, which fails for users. Add the
      // module to the `devDependencies`.
      if (log.code === 'UNRESOLVED_IMPORT') {
        throw new Error(log.message);
      }
      defaultHandler(level, log);
    },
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

  for (const file of entries) {
    await rm(file);
  }
  return bundledModuleIds(output);
}
