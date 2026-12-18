import { defineConfig } from 'tsdown';

import { bundleSbom } from '../../scripts/bundle-sbom.ts';

export default defineConfig({
  plugins: [bundleSbom('prompts')],
  deps: {
    onlyBundle: false,
  },
});
