// Stack frames name internal files and lines, which change with each build.
Error.stackTraceLimit = 0;

const reportThenFail = {
  name: 'report-then-fail',
  buildStart() {
    // More than a pipe holds, so the last lines still wait for the reader when
    // the build fails and the command exits.
    for (let index = 1; index <= 4000; index++) {
      console.log(`report line ${index} of 4000 ${'.'.repeat(40)}`);
    }
    this.error('the build fails after the report');
  },
};

export default {
  // For `vp build` and `vp test`.
  plugins: [reportThenFail],
  build: { rollupOptions: { input: 'src/index.js' } },
  pack: { entry: ['src/index.js'], plugins: [reportThenFail] },
};
