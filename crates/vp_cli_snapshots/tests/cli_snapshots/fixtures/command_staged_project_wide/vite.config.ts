// The rule from docs/config/staged.md.
const projectWide = /(^|\/)(vite\.config\.ts|tsconfig[^/]*\.json|pnpm-lock\.yaml)$/;

export default {
  lint: {
    rules: {
      'no-console': 'off',
    },
  },
  staged: {
    '*': [
      'vp check --fix',
      (files: ReadonlyArray<string>) =>
        files.some((file) => projectWide.test(file)) ? 'vp check' : [],
    ],
  },
};
