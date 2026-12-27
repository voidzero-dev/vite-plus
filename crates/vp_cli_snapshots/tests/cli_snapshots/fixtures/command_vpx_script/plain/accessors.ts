// Accessor fields of every kind. The first class has no decorators, so each field only becomes
// a getter and a setter over private storage.
const key = 'computed';

class Counter {
  accessor open = 1;
  accessor #closed = 2;
  accessor [key] = 3;
  static accessor shared = 4;
  static accessor #own = 5;

  bump() {
    this.open++;
    this.#closed++;
    this[key]++;
    Counter.shared++;
    Counter.#own++;
    return [this.open, this.#closed, this[key], Counter.shared, Counter.#own];
  }
}

class Override extends Counter {
  override accessor open = 10;
  both() {
    return [this.open, super.open];
  }
}

const counter = new Counter();
console.log('undecorated', counter.bump(), 'own keys', Object.keys(counter));
// tsx throws on the inherited static accessor. vpx reads it, as tsc's output does.
console.log('inherited', new Override().both(), Override.shared);

// The result of the decorator replaces the getter, the setter, and the initial value.
function scaled(
  target: ClassAccessorDecoratorTarget<any, number>,
  { kind, name, private: isPrivate, static: isStatic }: ClassAccessorDecoratorContext,
): ClassAccessorDecoratorResult<any, number> {
  console.log('decorating', kind, name, { isPrivate, isStatic });
  return {
    get() {
      return target.get.call(this) * 2;
    },
    set(value) {
      target.set.call(this, value + 1);
    },
    init: (value) => value * 10,
  };
}

class Scaled {
  @scaled accessor open = 1;
  @scaled accessor #closed = 2;
  @scaled accessor [key] = 3;
  @scaled static accessor shared = 4;
  @scaled static accessor #own = 5;

  values() {
    return [this.open, this.#closed, this[key], Scaled.shared, Scaled.#own];
  }
  reset() {
    this.open = this.#closed = this[key] = Scaled.shared = Scaled.#own = 0;
    return this.values();
  }
}

const decorated = new Scaled();
console.log('decorated', decorated.values(), 'after a write of 0', decorated.reset());
