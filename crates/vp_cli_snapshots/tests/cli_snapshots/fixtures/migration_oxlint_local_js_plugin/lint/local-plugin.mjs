export default {
  meta: { name: 'local' },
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
