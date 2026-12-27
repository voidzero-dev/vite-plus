// No import or export in a package without "type": CommonJS output, as for ../deco.ts, but this
// tsconfig does not set experimentalDecorators, so the decorator is a standard one.
function logged(method: () => number, context: ClassMethodDecoratorContext) {
  console.log('decorating', context.kind, context.name);
  return method;
}

class Service {
  accessor count = 1;

  @logged
  run() {
    return this.count;
  }
}

console.log(`commonjs ${typeof module}, count ${new Service().run()}`);
