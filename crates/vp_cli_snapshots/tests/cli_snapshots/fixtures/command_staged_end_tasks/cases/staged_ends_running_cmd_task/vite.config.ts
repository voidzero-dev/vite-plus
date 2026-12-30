export default {
  staged: {
    '*.txt': 'slow',
    '*.md': ['node wait-for-slow.mjs', 'node fail.mjs'],
  },
};
