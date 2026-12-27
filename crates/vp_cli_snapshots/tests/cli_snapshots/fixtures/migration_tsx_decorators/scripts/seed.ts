// A small model with standard (TC39) decorators on a class and on its fields, accessor, and
// method. It prints the order of the decorator calls and initializers, the results of the class
// and the elements that the decorators replaced, and the decorator metadata.
const events: string[] = [];

function record(context: DecoratorContext) {
  const element = `${context.kind} ${String(context.name)}`;
  events.push(`call ${element}`);
  context.addInitializer(() => events.push(`initialize ${element}`));
}

function table(name: string) {
  return (model: any, context: ClassDecoratorContext): any => {
    record(context);
    return class extends model {
      static table = name;
    };
  };
}

function column(target: any, context: ClassFieldDecoratorContext | ClassAccessorDecoratorContext): any {
  record(context);
  ((context.metadata.columns ??= []) as unknown[]).push(context.name);
  const init = (value: string) => value.trim();
  if (context.kind === 'field') {
    return init;
  }
  return {
    init,
    get(this: unknown) {
      return target.get.call(this).toUpperCase();
    },
  };
}

function bound(method: Function, context: ClassMethodDecoratorContext) {
  record(context);
  context.addInitializer(function (this: any) {
    this[context.name] = method.bind(this);
  });
}

@table('users')
class User {
  @column name = ' Ada ';
  @column accessor role = ' admin ';
  @column static source = ' seed ';

  @bound
  greet() {
    return `${this.name} is ${this.role}`;
  }
}

const { greet } = new User();
console.log(events.join('\n'));
console.log(greet(), 'from', User.source);
console.log((User as any).table, (User as any)[Symbol.metadata ?? Symbol.for('Symbol.metadata')]);
