import { defineConfig } from 'vite-plus';

const shared = {
  fmt: { singleQuote: true },
  lint: { options: { typeAware: true, typeCheck: true } },
};

export default defineConfig({
  ...shared,
  create: {
    templates: [
      { name: 'starter', description: 'TanStack app', template: './packages/tanstack-template' },
    ],
  },
});
