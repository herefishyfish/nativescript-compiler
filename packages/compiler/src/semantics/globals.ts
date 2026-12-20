// JavaScript's library globals as both kits implement them. Each name is the kits' runtime class or helper of that name
// (`JS` and the global's name for the buffer and web classes, the error classes' as listed), so a backend reads these
// tables and spells the name.
import ts from 'typescript';
import type { Ledger } from './ledger.ts';
import type { StateBackend } from './states/value-states.ts';

export const TYPED_ARRAYS: readonly string[] = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'];

/** The library's buffer types, each the runtime's class of its name with a `JS` prefix; their constructors throw a RangeError for a length or an offset out of bounds. */
export const BUFFER_TYPES: ReadonlySet<string> = new Set(['ArrayBuffer', ...TYPED_ARRAYS, 'DataView']);

// No prototype: a name like `toString` is no error class.
export const ERRORS: Readonly<Record<string, string>> = Object.assign(Object.create(null), { Error: 'JSError', TypeError: 'JSTypeError', RangeError: 'JSRangeError', SyntaxError: 'JSSyntaxError', ReferenceError: 'JSReferenceError', EvalError: 'JSEvalError', URIError: 'JSURIError', AggregateError: 'JSAggregateError' });

/** The kit error class for an `extends Error` / `extends globalThis.Error` base name, or undefined if not a built-in error. */
export function errorClassName(baseName: string): string | undefined {
	return ERRORS[baseName.replace(/^globalThis\./, '')];
}

/** Whether `sym` is the ambient `globalThis` namespace value module. */
export function isGlobalThisSymbol(sym: ts.Symbol | undefined): boolean {
	return sym?.name === 'globalThis' && !!(sym.flags & ts.SymbolFlags.ValueModule);
}

/** The global constructor name of `new Foo(...)` or `new globalThis.Foo(...)`, or `''`. */
export function constructedGlobalName(callee: ts.Expression): string {
	return ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'globalThis' ? callee.name.text : '';
}

/**
 * A library error constructor's arguments (`new TypeError(message, options)`, an error class's `super(…)`): an
 * AggregateError's errors come first; the error's cause is the options' `cause`, read only when the options give one.
 */
export function errorArguments(name: string, args: readonly ts.Expression[]): { errors?: ts.Expression; message?: ts.Expression; options?: ts.Expression } {
	const [errors, message, options] = name === 'AggregateError' ? args : [undefined, ...args];
	return { errors, message, options };
}

/** WinterTC's web classes as NativeScript's globals declare them: the runtime's class of each name with a `JS` prefix. */
const WEB_CLASSES = ['TextEncoder', 'TextDecoder', 'Crypto', 'SubtleCrypto', 'CryptoKey', 'CryptoKeyPair', 'KeyAlgorithm', 'DOMException'];
/** The worker API's classes, web classes of a kit that runs workers. */
const WORKER_CLASSES = ['Worker', 'MessageEvent', 'ErrorEvent', 'URL'];

/** Web API classes that have native/kit representations (as opposed to DOM-only element/node interfaces held untyped). */
export const ALL_WEB_CLASSES: ReadonlySet<string> = new Set([...WEB_CLASSES, ...WORKER_CLASSES, 'URLSearchParams', 'AbortController', 'AbortSignal', 'Blob', 'File', 'FormData', 'Headers', 'Request', 'Response', 'Event', 'EventTarget', 'CustomEvent', 'CloseEvent', 'WebSocket', 'ReadableStream', 'WritableStream', 'TransformStream']);

/** `name` is a web class the kit implements. */
export function isWebClass(_ledger: Ledger, name: string): boolean {
	return WEB_CLASSES.includes(name) || WORKER_CLASSES.includes(name);
}

/** The kit class name for a web or worker global class (`Worker` → `JSWorker`, `DedicatedWorkerGlobalScope` → `JSWorker`). */
export function webClassName(ledger: Ledger, name: string): string | null {
	if (name === 'DedicatedWorkerGlobalScope') return 'JSWorker';
	return isWebClass(ledger, name) ? `JS${name}` : null;
}

/** The web's option and algorithm dictionaries, plus global-object web interfaces read by key. */
export const WEB_DICTIONARIES: readonly string[] = ['TextDecoderOptions', 'Algorithm', 'HmacKeyGenParams', 'RsaKeyGenParams', 'RsaHashedKeyGenParams', 'RsaOaepParams', 'Performance', 'Storage'];

/** Globals declared in `/__shims__/globals.d.ts` whose runtime values live on `jsGlobalThis`. */
export const SHIM_GLOBAL_OBJECT_VARS: ReadonlySet<string> = new Set(['performance', 'localStorage', 'sessionStorage']);

/** Standard ES library globals the compiled runtime intentionally omits (`typeof X` is `"undefined"`). */
export const UNSUPPORTED_LIB_GLOBALS: ReadonlySet<string> = new Set(['Proxy', 'Reflect', 'eval', 'Function', 'FinalizationRegistry', 'SharedArrayBuffer', 'Atomics']);

/** Library constants whose runtime spelling is identical in both Swift and Kotlin kits. */
export const SHARED_LIB_CONSTANTS: Readonly<Record<string, string>> = {
	'Symbol.iterator': 'JSSymbol.iterator',
	'Symbol.asyncIterator': 'JSSymbol.asyncIterator',
	'Symbol.toPrimitive': 'JSSymbol.toPrimitive',
	'Symbol.toStringTag': 'JSSymbol.toStringTag',
	'Symbol.hasInstance': 'JSSymbol.hasInstance',
	'Symbol.dispose': 'JSSymbol.dispose',
	'Symbol.asyncDispose': 'JSSymbol.asyncDispose',
	'Symbol.species': 'JSSymbol.species',
	'Object.prototype': 'JSPrototypes.objectPrototype',
	...Object.fromEntries(TYPED_ARRAYS.map((t) => [`${t}.BYTES_PER_ELEMENT`, `JS${t}.BYTES_PER_ELEMENT`])),
};

const LIB_GLOBALS = new Set(['Math', 'JSON', 'Object', 'Array', 'Number', 'Promise', 'console', 'String', 'Boolean', 'Map', 'Set', 'Date', 'RegExp', 'WeakRef', 'Symbol', 'WeakMap', 'WeakSet', 'BigInt', 'Reflect']);

/** `id` names one of the library's globals itself, not a program's declaration of that name. */
export function isLibGlobal(b: Pick<StateBackend, 'resolve'>, id: ts.Identifier): boolean {
	if (!LIB_GLOBALS.has(id.text) && !BUFFER_TYPES.has(id.text)) return false;
	const decl = b.resolve(id)?.declarations?.[0];
	return !decl || decl.getSourceFile().isDeclarationFile;
}

/** The standard library global name of `e` (`Number` or `globalThis.Number`), or null. */
export function libGlobalName(b: Pick<StateBackend, 'resolve'>, e: ts.Expression): string | null {
	if (ts.isIdentifier(e) && isLibGlobal(b, e)) return e.text;
	if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'globalThis' && (LIB_GLOBALS.has(e.name.text) || BUFFER_TYPES.has(e.name.text))) {
		const decls = b.resolve(e.expression)?.declarations ?? [];
		if (decls.every((d) => d.getSourceFile().isDeclarationFile)) return e.name.text;
	}
	return null;
}
