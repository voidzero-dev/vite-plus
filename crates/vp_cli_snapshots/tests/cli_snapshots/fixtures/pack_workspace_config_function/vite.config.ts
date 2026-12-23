export default {
  pack: (_flags, { rootConfig }) =>
    rootConfig
      ? { entry: ['src/root.ts'] }
      : { workspace: ['.', 'packages/*'], entry: ['src/main.ts'] },
};
