// Public application-level verification checkpoint & behavioral trace API (`@nstudio/nativescript-compiler/verification`).
// Zero external dependencies and platform-neutral so it runs identically in NativeScript JS and compiled Swift/Kotlin builds.
// When verification is disabled (ordinary production releases), calls are zero-overhead no-ops.

export type VerificationChannel =
	| 'network'
	| 'storage'
	| 'sqlite'
	| 'lifecycle'
	| 'event'
	| 'worker'
	| 'state'
	| 'checkpoint'
	| 'error'
	| 'navigation'
	| 'ui';

export interface VerificationRecord {
	v: number;
	seq: number;
	channel: VerificationChannel;
	action: string;
	screen?: string;
	target?: string;
	payload?: unknown;
	timestampMs?: number;
	meta?: Record<string, unknown>;
}

export type VerificationSink = (line: string, record: VerificationRecord) => void;

const UNDEFINED_MARKER = '__NS_VERIFY_UNDEFINED__';
const EVENT_PREFIX = 'NS_VERIFY_EVENT';

let enabledOverride: boolean | undefined;
let seqCounter = 0;
let currentScreen: string | undefined;
let customSink: VerificationSink | undefined;

function readGlobalFlag(): boolean {
	const g = globalThis as Record<string, unknown>;
	return g.__NS_VERIFY__ === true || g.__NS_VERIFY_ENABLED__ === true;
}

function encodeValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
	if (value === undefined) return UNDEFINED_MARKER;
	if (value === null) return null;
	if (typeof value === 'number') {
		if (Number.isNaN(value)) return '__NS_VERIFY_NAN__';
		if (value === Infinity) return '__NS_VERIFY_INF__';
		if (value === -Infinity) return '__NS_VERIFY_NEG_INF__';
		if (Object.is(value, -0)) return '__NS_VERIFY_NEG_ZERO__';
		return value;
	}
	if (typeof value === 'bigint') return `__NS_VERIFY_BIGINT__:${value.toString()}`;
	if (typeof value === 'boolean' || typeof value === 'string') return value;
	if (value instanceof Date) return { __nsType: 'Date', iso: Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString() };
	if (value instanceof Error) return { __nsType: 'Error', name: value.name, message: value.message };
	if (typeof value !== 'object') return String(value);
	if (seen.has(value)) return '__NS_VERIFY_CIRCULAR__';
	seen.add(value);
	try {
		if (Array.isArray(value)) return value.map((item) => encodeValue(item, seen));
		const out: Record<string, unknown> = {};
		const obj = value as Record<string, unknown>;
		const keys = Object.keys(obj).sort();
		for (let i = 0; i < keys.length; i++) {
			const k = keys[i];
			out[k] = encodeValue(obj[k], seen);
		}
		return out;
	} finally {
		seen.delete(value);
	}
}

function emit(record: VerificationRecord): void {
	const line = `${EVENT_PREFIX} ${JSON.stringify(record)}`;
	if (customSink) {
		customSink(line, record);
		return;
	}
	const c = (globalThis as { console?: { log?: (msg: string) => void } }).console;
	if (c && typeof c.log === 'function') {
		c.log(line);
	}
}

export const Verification = {
	/** Returns true when behavioral verification tracing is enabled in this process. */
	isEnabled(): boolean {
		return enabledOverride !== undefined ? enabledOverride : readGlobalFlag();
	},

	/** Explicitly enables or disables behavioral verification tracing (pass `undefined` to defer to global `__NS_VERIFY__`). */
	setEnabled(enabled: boolean | undefined): void {
		enabledOverride = enabled;
	},

	/** Sets the current logical screen name attached to subsequent events. */
	setScreen(screen: string | undefined): void {
		currentScreen = screen;
	},

	/** Installs a custom output sink (useful for unit tests and in-process harnesses). Pass `undefined` to restore default logging. */
	setSink(sink: VerificationSink | undefined): void {
		customSink = sink;
	},

	/** Resets the sequence counter and current screen (primarily for tests). */
	reset(): void {
		seqCounter = 0;
		currentScreen = undefined;
	},

	/** Records a named business-state checkpoint (`Verification.checkpoint('cart.updated', { ... })`). */
	checkpoint(name: string, payload?: unknown, screen?: string): void {
		if (!Verification.isEnabled()) return;
		const rec: VerificationRecord = {
			v: 1,
			seq: ++seqCounter,
			channel: 'checkpoint',
			action: 'checkpoint',
			target: name,
			...(screen ?? currentScreen ? { screen: screen ?? currentScreen } : {}),
			...(payload !== undefined ? { payload: encodeValue(payload) } : {}),
			timestampMs: Date.now(),
		};
		emit(rec);
	},

	/** Records an observable behavioral event on any verification channel (network, storage, sqlite, lifecycle, event, worker, state, error, navigation, ui). */
	record(
		channel: VerificationChannel,
		action: string,
		options?: { target?: string; payload?: unknown; screen?: string; meta?: Record<string, unknown> },
	): void {
		if (!Verification.isEnabled()) return;
		const rec: VerificationRecord = {
			v: 1,
			seq: ++seqCounter,
			channel,
			action,
			...(options?.screen ?? currentScreen ? { screen: options?.screen ?? currentScreen } : {}),
			...(options?.target !== undefined ? { target: options.target } : {}),
			...(options && 'payload' in options ? { payload: encodeValue(options.payload) } : {}),
			...(options?.meta !== undefined ? { meta: encodeValue(options.meta) as Record<string, unknown> } : {}),
			timestampMs: Date.now(),
		};
		emit(rec);
	},
} as const;
