// `undefined as never` clears slots of arrays typed by their elements, in a chained assignment.
const targets: object[] = [];
const values: unknown[] = [];
let depth = 0;

function begin(target: object, value: unknown): void {
	targets[depth] = target;
	values[depth] = value;
	depth++;
}

function end(): void {
	depth--;
	targets[depth] = values[depth] = undefined as never;
}

begin({ a: 1 }, 'x');
begin({ b: 2 }, 'y');
end();
console.log(depth, targets.length, targets[1], values[1]);
end();
console.log(depth, targets[0], values[0], null as never);
