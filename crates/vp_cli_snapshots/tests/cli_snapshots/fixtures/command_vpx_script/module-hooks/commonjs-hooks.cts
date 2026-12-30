// Node.js cannot strip the types of an enum: the loader compiles this file.
enum Name {
  commonjs = 'commonjs',
}

exports.resolve = (
  specifier: string,
  context: unknown,
  nextResolve: (specifier: string, context: unknown) => unknown,
) => nextResolve(specifier === Name.commonjs ? './message.js' : specifier, context);
