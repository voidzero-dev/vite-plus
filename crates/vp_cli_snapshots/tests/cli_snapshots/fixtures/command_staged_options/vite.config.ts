export default {
  staged: {
    '*.txt': 'node fix.cjs',
    // Backslashes stay literal, as in lint-staged, so Windows-style paths survive.
    // Keep a leading space before `\` so the Windows snapshot redactor does not rewrite
    // `word\word` into `word/word`.
    '*.log': 'node args.cjs \\lint.js',
  },
};
