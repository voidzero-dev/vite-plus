// A decorator gets the name of each field, and reads and writes the field through it.
const contexts: (ClassFieldDecoratorContext | ClassAccessorDecoratorContext)[] = [];
function column(_value: unknown, context: (typeof contexts)[number]) {
  contexts.push(context);
}

class User {
  @column ['first-name'] = 'Ada';
  @column accessor 'last-name' = 'Lovelace';
  @column static 'table-name' = 'users';
}

const user = new User();
for (const { access, name, static: isStatic } of contexts) {
  const target = isStatic ? User : user;
  const before = access.get(target);
  access.set(target, `${before}!`);
  console.log(name, before, access.get(target), Reflect.get(target, name));
}
console.log(Object.keys(user), 'null' in user, 'null' in User);
