// ES module syntax in a "type": "commonjs" package with "module": "commonjs": CommonJS output,
// which require()s the runtime helpers for the standard decorators and the accessor field.
import { basename } from 'node:path';

function tagged(value: any, context: ClassDecoratorContext): any {
  console.log('decorating', context.kind, context.name);
  return class extends value {
    tag = `tagged ${context.name}`;
  };
}

function logged(method: () => string, context: ClassMethodDecoratorContext) {
  console.log('decorating', context.kind, context.name);
  return function (this: Service) {
    return `[${method.call(this)}]`;
  };
}

@tagged
export class Service {
  accessor file = basename(__filename);

  @logged
  run() {
    return `running ${this.file}`;
  }
}

// The export is the class that the decorator returned.
const service = new module.exports.Service();
console.log(`commonjs ${typeof module}`, service.tag, service.run());
