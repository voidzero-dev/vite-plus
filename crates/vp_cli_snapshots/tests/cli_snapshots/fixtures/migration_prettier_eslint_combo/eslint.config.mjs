// `@oxlint/migrate` turns the inline `prettier` plugin into
// `lint.jsPlugins: ["eslint-plugin-prettier"]`. Oxfmt replaces Prettier, so the
// plugin and its rule must not reach vite.config.ts.
export default [
  {
    plugins: {
      prettier: {
        rules: {
          prettier: {
            create() {
              return {};
            },
          },
        },
      },
    },
    rules: {
      'no-unused-vars': 'error',
      'prettier/prettier': 'error',
    },
  },
];
