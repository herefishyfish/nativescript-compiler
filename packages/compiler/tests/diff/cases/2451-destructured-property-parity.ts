// Regression guard for #103: destructured property reads match normal property reads across JS, Swift, and Kotlin.

function checkStringAndTuple(s: string, pair: [number, string], triple: [number, number, number]): string {
	const { length: slen } = s;
	const { length: plen } = pair;
	const { length: tlen } = triple;
	return `${slen === s.length}:${plen === pair.length}:${tlen === triple.length}:${slen},${plen},${tlen}`;
}

const rec: Record<string, number> = { a: 10, b: 20 };
const { a, b, c = 99 } = rec;

class Box {
	private _v = 7;
	get doubled(): number {
		return this._v * 2;
	}
	label = 'ok';
}
const box = new Box();
const { doubled, label } = box;

console.log('str-tuple:', checkStringAndTuple('hello', [1, 'x'], [1, 2, 3]));
console.log('rec:', a, b, c);
console.log('box:', doubled, label);
