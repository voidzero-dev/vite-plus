import { outDir } from './pack-options.ts';

export default {
  pack: {
    entry: ['index.ts'],
    outDir,
    dts: false,
    minify: false,
    onSuccess() {
      process.send?.('built');
    },
  },
};
