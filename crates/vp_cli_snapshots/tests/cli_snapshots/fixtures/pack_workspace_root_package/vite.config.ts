export default {
  pack: {
    workspace: ['.', 'packages/*'],
    plugins: [
      {
        name: 'append-suffix',
        // Each run of the transform adds one `-suffix`.
        transform(code: string, id: string) {
          return id.endsWith('.ts') ? code.replace('original', 'original-suffix') : undefined;
        },
      },
    ],
  },
};
