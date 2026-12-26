import { join } from 'node:path';

import { defineConfig } from 'tsdown';

import { bundleSbom } from '../../scripts/bundle-sbom.ts';
import { bundledModuleIds, generateLicenseFile } from '../../scripts/generate-license.ts';

export default defineConfig({
  plugins: [bundleSbom('prompts')],
  deps: {
    onlyBundle: false,
  },
  hooks: {
    'build:done'({ chunks }) {
      generateLicenseFile({
        title: 'Vite-Plus prompts license',
        packageName: 'Vite-Plus prompts',
        // The release uploads only `dist`. The CLI bundles `dist` and quotes this file.
        outputPath: join(import.meta.dirname, 'dist', 'LICENSE'),
        coreLicensePath: join(import.meta.dirname, 'LICENSE'),
        bundledModules: bundledModuleIds(chunks),
        excludePackageNames: ['@voidzero-dev/vite-plus-prompts'],
      });
    },
  },
});
