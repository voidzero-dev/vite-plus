import { defineConfig } from 'tsdown';

import { bundleSbom } from '../../scripts/bundle-sbom.ts';

export default defineConfig({
  plugins: [bundleSbom('prompts')],
  deps: {
    // The CLI bundles this dist. A dependency inlined here would be missing from
    // the CLI LICENSE, so declare it in `dependencies`.
    onlyBundle: [],
  },
});
