// The CommonJS output require()s the runtime helpers that main.ts imports.
function report(_value: unknown, context: DecoratorContext) {
  console.log(context.kind, context.name);
}

@report
class Example {
  @report accessor name = 'example';

  @report
  greet() {
    return `hello from ${this.name}`;
  }
}

console.log(new Example().greet(), typeof module);
