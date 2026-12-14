export default {
  pack: {
    dts: true,
    // A single plugin object, not an array.
    plugins: {
      name: 'replace-marker',
      transform(code: string) {
        return code.replace('__MARKER__', 'from-plugin');
      },
    },
  },
};
