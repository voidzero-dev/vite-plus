// An ES module whose standard decorator compiles to an import of a runtime helper.
function logged(method: () => string, context: ClassMethodDecoratorContext) {
  console.log('decorating', context.kind, context.name);
  return method;
}

class Service {
  @logged
  run() {
    return 'running';
  }
}

export const result = new Service().run();
