export default {
  pack: (flags) => ({
    entry: ['src/index.ts', 'src/cli.ts'],
    outDir: flags.format === 'cjs' ? 'dist-cjs' : 'dist',
  }),
};
