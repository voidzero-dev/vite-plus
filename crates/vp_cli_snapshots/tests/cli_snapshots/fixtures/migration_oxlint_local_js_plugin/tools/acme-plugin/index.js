export default {
  // Oxlint uses this name, not the `@acme` prefix of the package name.
  meta: { name: 'acme' },
  rules: {
    'no-bar': {
      create(context) {
        return {
          Identifier(node) {
            if (node.name === 'bar') {
              context.report({ node, message: 'Do not name things "bar".' });
            }
          },
        };
      },
    },
  },
};
