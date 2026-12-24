export default {
  pack: (_flags, { rootConfig }) => (rootConfig ? {} : { entry: ['src/index.ts'] }),
};
