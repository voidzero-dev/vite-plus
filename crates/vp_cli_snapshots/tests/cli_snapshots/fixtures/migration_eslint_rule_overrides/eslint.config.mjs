export default [
  {
    rules: {
      'no-unused-vars': 'error',
      'no-debugger': 'error',
    },
  },
  {
    rules: {
      // Later blocks override earlier severities in ESLint flat config;
      // vp migrate must keep them instead of the first block's severities.
      'no-debugger': 'warn',
      'no-unused-vars': 'off',
    },
  },
];
