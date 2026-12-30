export default {
  staged: {
    '*.txt': 'node edit.cjs',
    '*.fail': ['node fail.cjs', 'node should-skip.cjs'],
    '*.md': 'node revert.cjs',
  },
};
