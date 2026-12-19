// A field a module's symbol names, declared with its initializer in a base class, written through `this` in a
// subclass's constructor and methods and read back through the base, the subclass, and a function taking the base.
const isMason_ = Symbol('[[isMason]]');
const count_ = Symbol('[[count]]');

class Base {
  [isMason_] = false;
  [count_]: number | undefined;
  describe(): string {
    return `${this[isMason_]}:${this[count_] ?? 'unset'}`;
  }
}

class MasonView extends Base {
  constructor() {
    super();
    this[isMason_] = true;
  }
  bump(): number {
    this[count_] = (this[count_] ?? 0) + 1;
    return this[count_]!;
  }
  reset(): void {
    this[count_] = undefined;
  }
}

function flags(b: Base): string {
  return b.describe();
}

const plain = new Base();
const view = new MasonView();
console.log(flags(plain), flags(view));
view.bump();
console.log(view.bump(), flags(view));
view.reset();
console.log(flags(view), view[isMason_], plain[isMason_]);
