function inject(_target: object, _key: string | undefined, _index: number) {}

class Service {
  constructor(@inject private readonly name: string) {}
}

console.log(new Service('service'));
