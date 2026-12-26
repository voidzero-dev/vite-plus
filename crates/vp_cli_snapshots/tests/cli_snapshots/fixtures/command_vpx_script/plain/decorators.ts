// Standard (TC39) decorators and an `accessor` field. This tsconfig does not set
// experimentalDecorators, and Node.js cannot run either syntax itself.
function logged(method: () => string, context: ClassMethodDecoratorContext) {
  console.log('decorating', context.kind, context.name);
  return function (this: Service) {
    return `[${method.call(this)}]`;
  };
}

class Service {
  accessor name = 'service';

  @logged
  run() {
    return `running ${this.name}`;
  }
}

console.log(new Service().run());
