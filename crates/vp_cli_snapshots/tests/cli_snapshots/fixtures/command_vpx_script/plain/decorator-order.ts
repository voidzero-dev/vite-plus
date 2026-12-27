// Prints each step of the TC39 order: evaluate the decorator expressions in source order, call
// the decorators (static, then instance methods and accessors, then static and instance fields,
// then the class), and run the initializers.
function trace(name: string) {
  console.log('evaluate', name);
  return (_target: unknown, context: DecoratorContext): any => {
    console.log('call', name);
    context.addInitializer(() => console.log('addInitializer', name));
    const init = (value: string) => {
      console.log('init', name);
      return `${value}, decorated`;
    };
    return context.kind === 'field' ? init : context.kind === 'accessor' ? { init } : undefined;
  };
}

function value(name: string) {
  console.log('value of', name);
  return name;
}

@trace('outer class')
@trace('inner class')
class Example {
  @trace('field') field = value('field');
  @trace('accessor') accessor accessor = value('accessor');
  @trace('outer method')
  @trace('inner method')
  method() {}
  @trace('getter')
  get getter() {
    return 'getter';
  }

  @trace('static field') static field = value('static field');
  @trace('static accessor') static accessor accessor = value('static accessor');
  @trace('static method')
  static method() {}
  static {
    console.log('static block');
  }

  constructor() {
    console.log('constructor body');
  }
}

console.log('--- new Example()');
const { field, accessor } = new Example();
console.log([field, accessor, Example.field, Example.accessor]);
