import { defineConfig, type Plugin } from 'vite';

// Like the plugins of SvelteKit and TanStack Start, this one supplies the entry.
const framework: Plugin = {
  name: 'framework',
  config: () => ({ build: { rolldownOptions: { input: 'src/main.ts' } } }),
};

export default defineConfig({ plugins: [framework] });
