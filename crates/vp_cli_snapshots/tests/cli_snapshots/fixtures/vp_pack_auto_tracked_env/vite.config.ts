export default {
  pack: [
    { outDir: 'dist/default' },
    {
      outDir: 'dist/custom',
      envFile: 'build.env',
      envPrefix: 'APP_',
      format: { esm: {}, cjs: { envPrefix: 'CJS_' } },
    },
  ],
  run: {
    cache: true,
  },
};
