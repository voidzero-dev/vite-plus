// Legacy decorators on a class, a constructor parameter, a field, and an accessor field, with
// the types that emitDecoratorMetadata records. Projects get Reflect.metadata from a package
// such as reflect-metadata.
Object.assign(Reflect, {
  metadata: (type: string, value: any) => (_target: object, key?: string) => {
    // Oxc 0.164 also records an empty `design:paramtypes` for an accessor field, and tsc does not.
    if (type === 'design:type' || key === undefined) {
      console.log(type, key ?? 'class', [value].flat().map(({ name }) => name));
    }
  },
});

class Database {}

function service(target: Function) {
  console.log('service', target.name);
}

function inject(_target: object, _key: string | undefined, index: number) {
  console.log('inject parameter', index);
}

function column(_target: object, key: string, descriptor?: PropertyDescriptor) {
  console.log('column', key, descriptor && Object.keys(descriptor));
}

@service
class Users {
  @column table: string = 'users';
  @column accessor size: number = 3;
  accessor plain = 'no decorator';

  constructor(@inject readonly database: Database) {}
}

const users = new Users(new Database());
console.log(users.table, users.size, users.plain, users.database);
