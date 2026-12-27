function column(_value: unknown, context: ClassFieldDecoratorContext) {
  console.log('decorating', context.name);
}

export class User {
  @column 'first-name' = 'Ada';
}

console.log(typeof module, new User());
