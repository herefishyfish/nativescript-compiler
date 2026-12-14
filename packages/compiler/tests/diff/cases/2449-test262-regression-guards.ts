// Regression guards for Test262 conformance fixes across Kotlin and Swift:
// escaped Unicode method identifiers on prototype-inspected classes, array-destructured generator
// expressions stored in untyped variables, DataView byteLength null vs undefined,
// detached TypedArray.from TypeError, Object.values(Symbol()), await Promise.reject,
// shadowed outer var in parameter default closure, and object-rest destructuring.

class EscapedMethods {
	bre\u0061k(): number {
		return 42;
	}
}

const escapedInst = new EscapedMethods();
console.log('escaped:', escapedInst['break'](), typeof (EscapedMethods.prototype as any)['break']);

// Array-destructured generator and async generator expressions assigned to untyped variables.
let genFn: any;
genFn = function* ([x, y, z]: [any, any, any]) {
	yield x + y + z;
};
console.log('gen-dstr:', genFn([2, 3, 4]).next().value);

let asyncGenFn: any;
asyncGenFn = async function* ([x, y, z]: [any, any, any]) {
	yield x * y * z;
};

// DataView byteLength: null converts to 0 (ToIndex), while undefined uses remaining buffer length.
const ab = new ArrayBuffer(42);
const dynNull: any = null;
const dynUndef: any = undefined;
console.log(
	'dataview:',
	new DataView(ab, 0, null as any).byteLength,
	new DataView(ab, 0, undefined).byteLength,
	new DataView(ab, 0, dynNull).byteLength,
	new DataView(ab, 0, dynUndef).byteLength,
);

// Object.values / Object.keys on a primitive Symbol must be empty.
console.log('sym-values:', Object.values(Symbol('s') as any).length, Object.keys(Symbol('s') as any).length);

// Detached TypedArray.from must throw TypeError when invoked without a constructor receiver.
const detachedFrom = Float64Array.from;
let detachedThrew = false;
try {
	detachedFrom([]);
} catch (e) {
	detachedThrew = e instanceof TypeError;
}
console.log('ta-from-detached:', detachedThrew);

// Parameter default closure reading module-level variable shadowed in function body.
var outerVal = 'outside';
let probeParam: () => string = () => '';
let probeInner: () => string = () => '';
((_ = (probeParam = () => outerVal)) => {
	const outerVal = 'inside';
	probeInner = () => outerVal;
})();
console.log('param-scope:', probeParam(), probeInner());

// Object-rest destructuring invokes getters once.
let getterCount = 0;
let { ...restObj } = {
	get v() {
		getterCount++;
		return 7;
	},
};
console.log('rest-getter:', getterCount, restObj.v);

// Nested array-rest destructuring with default initializer in generator & async generator parameters.
const dstrValues = [2, 1, 3];
let dstrInitCount = 0;
let dstrCallCount = 0;
function* genDefaultRest([[...x] = (function (): any { dstrInitCount += 1; })()] = [dstrValues]) {
	console.log('gen-dflt-rest:', Array.isArray(x), x.length, x[0], x[1], x[2], dstrInitCount);
	dstrCallCount += 1;
}
genDefaultRest().next();
async function* asyncGenDefaultRest([[...x] = (function (): any { dstrInitCount += 1; })()] = [dstrValues]) {
	console.log('async-gen-dflt-rest:', Array.isArray(x), x.length, x[0], x[1], x[2], dstrInitCount);
	dstrCallCount += 1;
}

// await Promise.reject + async generator destructuring.
async function checkAsync() {
	let caught = '';
	try {
		await Promise.reject('boom');
	} catch (e) {
		caught = String(e);
	}
	const r = await (asyncGenFn([2, 3, 4]) as AsyncGenerator<number>).next();
	await asyncGenDefaultRest().next();
	console.log('async:', caught, r.value, dstrCallCount);
}
checkAsync();
