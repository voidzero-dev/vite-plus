// Standard (TC39) decorators, because this tsconfig sets experimentalDecorators to false.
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

console.log(new Example().greet(), import.meta.url.endsWith('/main.ts'));
