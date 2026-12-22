import { defineConfig } from 'vite-plus';

export default defineConfig({
  build: {
    // Keep the entry to the fixture's own code, under a stable file name, so
    // that the steps can read it and the scan reports a stable location.
    modulePreload: { polyfill: false },
    rolldownOptions: { output: { entryFileNames: 'assets/[name].js' } },
  },
  worker: {
    rolldownOptions: { output: { entryFileNames: 'assets/[name].js' } },
  },
});
