import { defineConfig } from 'vite-plus';

export default defineConfig({
  create: {
    templates: [
      {
        name: 'starter',
        description: 'Writes the web package and replaces the manifest of the ui package.',
        template: './starter-template',
      },
    ],
  },
});
