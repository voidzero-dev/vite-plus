// Oxc 0.164 loses this name, and `context.access` would write to a "null" property. When a
// new Oxc keeps the name, move this field to `field-names.ts`.
function column(_value: unknown, context: ClassFieldDecoratorContext) {
  console.log('decorating', context.name);
}

class User {
  @column 'first-name' = 'Ada';
}

console.log(new User());
