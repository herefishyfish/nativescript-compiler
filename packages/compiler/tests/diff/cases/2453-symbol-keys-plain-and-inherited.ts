// Symbol-keyed reads and writes: own data, then the same symbol inherited from a prototype given later, a
// prototype swapped in that holds it, an accessor defined on the object, and delete / in along the way.
const key = Symbol('key');
const late = Symbol('late');

class Box {
	n = 1;
	read(): unknown {
		return (this as any)[key];
	}
	write(v: unknown): void {
		(this as any)[key] = v;
	}
	has(s: symbol): boolean {
		return s in this;
	}
}

const a = new Box();
console.log(a.read(), a.has(key));
a.write(5);
console.log(a.read(), a.has(key));
delete (a as any)[key];
console.log(a.read(), a.has(key));

// A symbol first read as missing, then put on the class's prototype: instances inherit it.
const b = new Box();
console.log((b as any)[late], late in b);
(Box.prototype as any)[late] = 'from proto';
console.log((b as any)[late], late in b);

// A prototype swapped in that holds the symbol.
const c = new Box();
const proto = Object.create(Box.prototype);
proto[key] = 'swapped';
Object.setPrototypeOf(c, proto);
console.log(c.read(), c.has(key));
c.write('own');
console.log(c.read(), proto[key]);

// An accessor on the object itself under the symbol.
const d = new Box();
let seen: unknown = 'none';
Object.defineProperty(d, key, { get: () => 'getter', set: (v) => { seen = v; }, configurable: true });
d.write(7);
console.log(d.read(), seen);

// Plain objects keyed by symbols, as lookup tables.
const table: Record<symbol, string> = {};
table[key] = 'k';
console.log(table[key], key in table, late in table);
