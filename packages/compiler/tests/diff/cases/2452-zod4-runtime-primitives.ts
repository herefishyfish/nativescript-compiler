// Runtime and language primitives exercised by Zod v4 (without runtime codegen):
// - Reflect.ownKeys / Reflect.has / Reflect.deleteProperty
// - Object.getOwnPropertyDescriptors + 2-arg Object.create(proto, descriptors)
// - delete obj.__proto__
// - Local empty dynamic subclass (`class Sub extends Parent {}`) captured by hoisted fn, with Parent = Error + Object.defineProperty(err, '_zod', { enumerable: false }) + Symbol.hasInstance
// - Constructible local function `.prototype` isolation + `defineBound` (`fn.bind(this)`)
// - `isPlainObject` (`ctor.prototype.hasOwnProperty('isPrototypeOf')`) on plain objects, records, and Object.create(null)
// - Overloaded contextual method parameter (`default(d)`), definite-assignment `let x!: string[]`, overload optional param

const sym = Symbol('tag');
const base: Record<string | symbol, unknown> = { a: 1, [sym]: 's' };
Object.defineProperty(base, 'hidden', { value: 9, enumerable: false, configurable: true, writable: true });
const ownKeys = Reflect.ownKeys(base);
console.log('ownKeys:', ownKeys.map((k) => (typeof k === 'symbol' ? 'SYM' : String(k))).join(','));
console.log('has:', Reflect.has(base, 'a'), Reflect.has(base, 'hidden'), Reflect.has(base, 'missing'));
console.log('del:', Reflect.deleteProperty(base, 'hidden'), Reflect.has(base, 'hidden'));

const descs = Object.getOwnPropertyDescriptors({ x: 10, get y() { return 20; } });
const clone = Object.create(Object.prototype, descs) as { x: number; y: number };
console.log('create2:', clone.x, clone.y);

const clean: Record<string, unknown> = { ok: true };
delete clean.__proto__;
console.log('delProto:', clean.ok);

function isPlainObject(o: unknown): boolean {
	if (typeof o !== 'object' || o === null) return false;
	const ctor = (o as Record<string, unknown>).constructor;
	if (ctor === undefined) return true;
	if (typeof ctor !== 'function') return true;
	const prot = ctor.prototype;
	if (typeof prot !== 'object' || prot === null) return false;
	if (Object.prototype.hasOwnProperty.call(prot, 'isPrototypeOf') === false) return false;
	return true;
}
console.log('plain:', isPlainObject({ a: 1 }), isPlainObject(Object.create(null)), isPlainObject([1]), isPlainObject(new Date()));

function defineBound(proto: any, key: string, fn: (...args: any[]) => any) {
	Object.defineProperty(proto, key, {
		configurable: true,
		get(this: any) {
			if (this == null) return fn;
			const bound = fn.bind(this);
			Object.defineProperty(this, key, { configurable: true, writable: true, enumerable: true, value: bound });
			return bound;
		},
		set(this: any, v: any) {
			Object.defineProperty(this, key, { configurable: true, writable: true, enumerable: true, value: v });
		},
	});
}

interface BoxProto {
	val: string;
	wrap(v: string): string;
	wrap(v: () => string): string;
	tag(): string;
}

function makeCtor(name: string, protoMembers: Partial<BoxProto>, parent?: any): any {
	function init(inst: any, val: string) {
		if (!inst._zod) {
			Object.defineProperty(inst, '_zod', { value: { val, traits: new Set<string>() }, enumerable: false });
		}
		inst._zod.traits.add(name);
		inst.val = val;
	}
	function _(this: any, val: string) {
		const inst = parent ? new Definition() : this;
		init(inst, val);
		return inst;
	}
	const Parent = parent ?? Object;
	class Definition extends Parent {}
	Object.defineProperty(_, Symbol.hasInstance, {
		value: (inst: any) => Boolean(inst?._zod?.traits?.has(name)),
	});
	for (const k of Object.keys(protoMembers)) {
		defineBound(_.prototype, k, (protoMembers as any)[k]);
	}
	return _;
}

const Box = makeCtor('Box', {
	wrap(d) {
		return typeof d === 'function' ? d() : d;
	},
	tag() {
		return this.val + '!';
	},
});
const b1 = new Box('one');
const b2 = new Box('two');
console.log('box:', b1 instanceof Box, b1.tag(), b2.tag(), b1.wrap('hi'), b2.wrap(() => 'fn'));

const CustomErr = makeCtor('CustomErr', { tag() { return this.val ?? ''; } }, Error);
const err = new CustomErr('boom');
console.log('err:', err instanceof CustomErr, err instanceof Error, err._zod.val, err.val);

function collectKeys(items: string[]): string {
	let missing!: string[];
	for (const it of items) {
		if (it.startsWith('!')) {
			missing ??= [];
			missing.push(it);
		}
	}
	return missing && missing.length > 0 ? missing.join(',') : 'none';
}
console.log('missing:', collectKeys(['a', '!x', '!y']), collectKeys(['a']));

function literal(value: string, params?: { label?: string }): string;
function literal(value: number, params?: { label?: string }): string;
function literal(value: any, params: any): string {
	return `${value}:${params?.label ?? 'default'}`;
}
console.log('lit:', literal('ok'), literal(7, { label: 'num' }));
