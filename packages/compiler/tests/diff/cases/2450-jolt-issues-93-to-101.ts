// Regression guards for issues #93, #94, #95, #96, #98, #101 (behavioral parity across JS, Swift, and Kotlin).

// #93: optional interface method called via ?.() pads omitted optional arguments
interface Driver {
	sync?(tag: string, excluding?: string): void;
}
const synced: string[] = [];
const driver: Driver = {
	sync(tag: string, excluding?: string) {
		synced.push(`${tag}:${excluding ?? 'none'}`);
	},
};
const emptyDriver: Driver = {};
driver.sync?.('first');
driver.sync?.('second', 'skip');
emptyDriver.sync?.('ignored');
console.log('93:', synced.join(','));

// #96: arrays inside `{ ... } satisfies Record<string, Preset>` keep non-null element types
interface Preset {
	keyframes: { opacity?: (number | null)[]; scale?: number[] };
}
const presets = {
	fadeIn: { keyframes: { opacity: [0, 1] } },
} satisfies Record<string, Preset>;
console.log('96:', presets.fadeIn.keyframes.opacity.length, presets.fadeIn.keyframes.opacity[0], presets.fadeIn.keyframes.opacity[1]);

// #98: `(entries = new Map()).set(...)` and `(entries ??= new Map()).set(...)` on optional Map
let entries: Map<string, symbol> | undefined;
const symA = Symbol('a');
const symB = Symbol('b');
(entries = new Map()).set('a', symA);
const firstSize = entries.size;
(entries ??= new Map()).set('b', symB);
console.log('98:', firstSize, entries.size, entries.get('a') === symA, entries.get('b') === symB);

// #101: `change?.constructor.name` on optional function value
function isFunctionCtor(change?: () => void): string {
	return `${change?.constructor.name === 'Function'}:${change?.constructor.name === 'AsyncFunction'}`;
}
console.log('101:', isFunctionCtor(undefined), isFunctionCtor(() => {}));

// #94 & #95: PromiseLike forwarding optional/nullish then callbacks & void catch handler
class Playback<T = boolean> implements PromiseLike<T> {
	constructor(readonly finished: Promise<T>) {}
	then<TResult1 = T, TResult2 = never>(
		onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
		onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
	): PromiseLike<TResult1 | TResult2> {
		return this.finished.then(onfulfilled, onrejected);
	}
}

async function runAsync() {
	const ok = new Playback(Promise.resolve(true));
	const v1 = await ok.then(undefined, undefined);
	const v2 = await ok.then((b) => (b ? 'yes' : 'no'));

	const failed = new Playback<boolean>(Promise.reject('boom'));
	let caught = '';
	try {
		await failed.then((b) => String(b), null);
	} catch (e) {
		caught = String(e);
	}
	const recovered = await failed.then(null, (r) => `recovered:${String(r)}`);

	// #95: promise.catch(fail) with a void handler
	let seenErr = '';
	const fail = (error: unknown): void => {
		seenErr = String(error);
	};
	const res95 = await Promise.reject<boolean>('err95').catch(fail);
	const res95Ok = await Promise.resolve(true).catch(fail);

	console.log('94:', v1, v2, caught, recovered);
	console.log('95:', seenErr, res95 === undefined, res95Ok);
}

void runAsync();
