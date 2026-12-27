// The plugin template from the ESLint docs: `configs` refers to the plugin itself.
const plugin = {
  meta: { name: 'template' },
  configs: {},
  rules: {
    'no-foo': {
      create(context) {
        return {
          Identifier(node) {
            if (node.name === 'foo') {
              context.report({ node, message: 'Do not name things "foo".' });
            }
          },
        };
      },
    },
  },
};

Object.assign(plugin.configs, {
  recommended: { plugins: { template: plugin }, rules: { 'template/no-foo': 'error' } },
});

export default plugin;
