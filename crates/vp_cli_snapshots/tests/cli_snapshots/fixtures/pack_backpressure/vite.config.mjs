export default {
  pack: {
    entry: ['src/index.js'],
    plugins: [
      {
        name: 'report-then-fail',
        buildStart() {
          // More than a pipe holds, so the last lines still wait for the reader
          // when the build fails and the pack entry exits.
          for (let index = 1; index <= 4000; index++) {
            console.log(`report line ${index} of 4000 ${'.'.repeat(40)}`);
          }
          this.error('the build fails after the report');
        },
      },
    ],
  },
};
