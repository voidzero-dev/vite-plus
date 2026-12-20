export default {
  staged: {
    '*.txt': 'node fix.cjs',
    // Backslashes stay literal, as in lint-staged, so Windows-style paths survive.
    '*.log': 'node args.cjs scripts\\lint.js',
  },
};
