// Swift as kit generation writes it from core (lenient, library mode, not strict): constructs whose output must compile.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { Translator } from '../../src/swift/translator.ts';
import { throwsOutside } from '../../src/swift/syntax.ts';
import { tables } from '../../src/swift/native/sdk-tables.ts';
import type { NativeClass, NativeMethod, NativeProperty } from '../../src/swift/native/sdk-types.ts';
import { collectProperties } from '../../src/program/properties.ts';

const MOD = '__TestKitNative';

function nativeClass(name: string, instance: Record<string, NativeMethod | NativeProperty> = {}, base = 'NSObject'): NativeClass {
	return { swift: name, kind: 'class', module: MOD, ...(name === 'NSObject' ? {} : { base }), instance, static: {}, constructors: {}, inits: {} };
}

/**
 * `code` translated as core is for the kit (or, with `library: false`, as a lenient plugin is), with `dts` a native module
 * of `classes`; then the object classes it uses.
 */
function kitSwift(code: string, dts = '', classes: NativeClass[] = [], { library: asLibrary = true, functions = {} as Record<string, NativeMethod>, structs = {} as Record<string, { swift: string; fields: Record<string, string> }> } = {}): string {
	if (classes.length || Object.keys(functions).length || Object.keys(structs).length) tables.set(MOD, { module: MOD, sdk: 'test', classes: Object.fromEntries(classes.map((c) => [c.swift, c])), enums: {}, functions, constants: {}, structs });
	try {
		const dtsFile = `/objc!${MOD}.d.ts`;
		const fileName = '/kit-case.ts';
		const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: false, useDefineForClassFields: false, experimentalDecorators: true };
		const host = ts.createCompilerHost(options);
		const getSourceFile = host.getSourceFile.bind(host);
		const fileExists = host.fileExists.bind(host);
		const readFile = host.readFile.bind(host);
		host.getSourceFile = (name, lang) => (name === dtsFile ? ts.createSourceFile(name, dts, lang, true) : name === fileName ? ts.createSourceFile(name, code, lang, true) : getSourceFile(name, lang));
		host.fileExists = (name) => name === dtsFile || name === fileName || fileExists(name);
		host.readFile = (name) => (name === dtsFile ? dts : name === fileName ? code : readFile(name));
		const program = ts.createProgram(dts ? [dtsFile, fileName] : [fileName], options, host);
		const sf = program.getSourceFile(fileName)!;
		const checker = program.getTypeChecker();
		const library = { identities: new Set<string>(), counterpart: () => null, moduleName: (f: string) => (f.endsWith('.d.ts') ? null : 'Module_kit_case') };
		const translator = new Translator(checker, new Map(), [sf], { lenient: true, ...(asLibrary ? { library } : {}), pluginFiles: [fileName], properties: collectProperties(checker, [sf]) });
		const swift = translator.module(sf).code;
		return `${swift}\n${translator.shapesCode()}`;
	} finally {
		tables.delete(MOD);
	}
}

const property = (swift: string, type: string): NativeMethod | NativeProperty => ({ kind: 'property', swift, type, readonly: false });
const method = (swift: string, labels: (string | null)[], params: string[], returns: string, selector: string): NativeMethod | NativeProperty => ({ kind: 'method', swift, labels, params, returns, selector });

test('Swift either-union members in lenient plugin code: a throwing argument is tried, an optional member is held implicitly; the kit reads them dynamically', () => {
	const view = (name: string, font: string) =>
		nativeClass(name, {
			font: property('font', font),
			addRecognizer: method('addRecognizer', [null], ['KcRecognizer'], 'Void', 'addRecognizer:'),
		});
	const source: [string, string, NativeClass[]] = [
		`
		export class Holder {
			private _tap: KcRecognizer;
			get view(): ViewA | ViewB { return null; }
			attach() {
				this._tap = new KcRecognizer();
				this.view.addRecognizer(this._tap);
			}
			font(): KcFont {
				return this.view.font;
			}
		}
		export function use(h: Holder): KcFont {
			h.attach();
			return h.font();
		}
		`,
		`
		declare class NSObject { }
		declare class KcFont extends NSObject { }
		declare class KcRecognizer extends NSObject { }
		declare class ViewA extends NSObject { font: KcFont; addRecognizer(r: KcRecognizer): void; }
		declare class ViewB extends NSObject { font: KcFont; addRecognizer(r: KcRecognizer): void; }
		`,
		[nativeClass('NSObject'), nativeClass('KcFont'), nativeClass('KcRecognizer'), view('ViewA', 'KcFont!'), view('ViewB', 'KcFont?')],
	];
	const swift = kitSwift(...source, { library: false });
	assert.doesNotMatch(kitSwift(...source), /let __either/, 'the kit reads a union member as the runtime finds it, whatever class the object is');
	assert.ok(swift.includes('if let __o = __either as? ViewA { try __o.addRecognizer(jsObjectRequired(self._tap)); return }'), `a case's own throwing argument needs its own try:\n${swift}`);
	assert.ok(swift.includes('jsImplicit(({ () throws -> KcFont? in let __either: Any? = '), `an optional member's closure gives the optional, held implicitly:\n${swift}`);
	assert.ok(swift.includes('if let __o = __either as? ViewB { return __o.font }; return nil }()))'), `each case returns the member as Swift has it, and no class reads undefined:\n${swift}`);
});

test('Swift chained assignment in lenient code holds a native initializer present', () => {
	const swift = kitSwift(
		`
		export function appearance(): KcBarAppearance {
			const a = KcBarAppearance.new();
			a.stacked = a.compact = KcItemAppearance.new();
			return a;
		}
		`,
		`
		declare class NSObject { static new(): NSObject; }
		declare class KcItemAppearance extends NSObject { static new(): KcItemAppearance; }
		declare class KcBarAppearance extends NSObject { static new(): KcBarAppearance; stacked: KcItemAppearance; compact: KcItemAppearance; }
		`,
		[nativeClass('NSObject'), nativeClass('KcItemAppearance'), nativeClass('KcBarAppearance', { stacked: property('stacked', 'KcItemAppearance'), compact: property('compact', 'KcItemAppearance') })],
	);
	assert.ok(swift.includes('let __assigned1: KcItemAppearance = KcItemAppearance(); a.compact = __assigned1; a.stacked = __assigned1'), `the native properties take the value present:\n${swift}`);
});

test('Swift member read after an untyped optional chain checked present reads it with a plain dot', () => {
	const swift = kitSwift(`
		export class KcTransition { id: number; }
		export interface NavigationTransition { instance?: KcTransition; }
		export function update(id: number) {}
		export class KcFrame {
			get(entry: any): NavigationTransition { return entry; }
			nav(entry: any) {
				const t = this.get(entry);
				if (t?.instance) update(t?.instance.id);
			}
		}
	`);
	assert.ok(/jsUnwrap\(jsImplicit\(jsShaped\(jsGetIfPresent\(t, "instance"\)\) \{ KcTransition\(\) \}\), "id"\)\.id\)/.test(swift), `the checked receiver's member is read with '.':\n${swift}`);
	assert.ok(!swift.includes('"id")?.id'), `no '?.' after jsUnwrap:\n${swift}`);
});

test('Swift lenient generic parameter already checked present is passed to a callback as it is', () => {
	const swift = kitSwift(`
		export class KcView { parent: KcView; onLoaded() {} }
		export function applySelectors<T extends KcView>(view: T, callback: (view: T) => void) {
			if (view.parent) {
				view.onLoaded();
				callback(view);
			}
		}
	`);
	assert.ok(swift.includes('try jsCallable(callback, "callback")(jsObjectRequired(view))'), `the present check is the argument:\n${swift}`);
	assert.ok(!swift.includes('jsImplicit(jsObjectRequired(view))'), `a present value is not held implicitly again:\n${swift}`);
});

test('Swift function literal choosing against a function takes every parameter the slot passes', () => {
	const swift = kitSwift(`
		interface SourceTracker { (component: any, p: any): void; }
		export function tracker(uri): SourceTracker {
			return (component: any, p: any) => { console.log(uri, component, p); };
		}
		export function load(debug: boolean, xmlModule: string) {
			const track = debug && xmlModule ? tracker(xmlModule) : () => {};
			track(1, 2);
		}
	`);
	assert.ok(swift.includes('{ (_ __unused0: Any?, _ __unused1: Any?) -> Void in'), `the literal takes both parameters:\n${swift}`);
	assert.ok(!swift.includes('{ () -> Void in'), `no closure of fewer parameters than the slot:\n${swift}`);
});

test('Swift async iteration closes its iterator and throws without a closure literal a formatter could make a trailing closure', () => {
	const swift = kitSwift(`
		export class Snap {
			async run(items: Iterable<any>, cb: (x: any) => Promise<void>) {
				for (const data of items) await cb(data);
			}
		}
	`);
	assert.ok(swift.includes('({ __async1.throwValue($0) })(__e_1)'), `the error is thrown through the parenthesized handler:\n${swift}`);
	assert.doesNotMatch(swift, /^\s*\{ __async\d+\.throwValue\(\$0\) \}\(/m, 'no closure literal called at the start of a line');
	assert.doesNotMatch(swift, /[(,]\s*__async\d+\.throwValue\s*[,)]/, 'no bare method reference passed as the error handler');
});

test('Swift object class of symbol-keyed members read from an untyped object holds a missing method as a TypeError', () => {
	const swift = kitSwift(`
		export class KcSignal {}
		if (typeof Symbol === 'function' && typeof Symbol.toStringTag === 'symbol') {
			Object.defineProperty(KcSignal.prototype, Symbol.toStringTag, { configurable: true, value: 'AbortSignal' });
		}
	`);
	assert.ok(swift.includes('var jsHasInstance: (Any?) throws -> Bool'), `the symbol-keyed method is held present:\n${swift}`);
	assert.ok(swift.includes('jsHasInstance: (FunctionCell_AnyOpt_to_Bool.fromScriptOrNil(jsMethodField(jsObject, "jsHasInstance")) ?? { (_: Any?) throws -> Bool in throw JSException(JSTypeError("jsHasInstance is not a function")) })'), `one the object lacks is a TypeError when called:\n${swift}`);
});

test('Swift: a method declared `never` that returns another `never` call stays Never', () => {
	const swift = kitSwift(`
		export class KcParser {
			raise(message: string): never {
				throw new Error(message);
			}
			unexpected(): never {
				return this.raise('unexpected');
			}
		}
	`);
	assert.match(swift, /func unexpected\(\) throws -> Never/);
});

test('Swift throwsOutside: a closure argument inside parentheses leaves the blocks after the call as blocks', () => {
	const body = (handler: string) => [`g.delegate(it, { (t: Any?) -> Void in`, `    n()`, `}, ${handler}, { (r: Any?) -> Void in`, `    g.returnValue(r)`, `})`, `if a {`, `    let x = try foo()`, `}`].join('\n');
	for (const handler of ['{ g.throwValue($0) }', '({ g.throwValue($0) })']) assert.equal(throwsOutside(body(handler)), true, handler);
	assert.equal(throwsOutside('g.delegate(it, { try n() })\nif a {\n    x()\n}'), false, 'a try inside a closure argument stays inside it');
});

test('Swift: an untyped read of an optional Set member in lenient code holds undefined instead of trapping', () => {
	const swift = kitSwift(`
		export interface Changes { attributes?: Set<string>; }
		function namesEqual(a: Set<string> | undefined, b: Set<string> | undefined): boolean {
			return a === b || (!!a && !!b && a.size === b.size);
		}
		export function same(changes: any, current: any): boolean {
			const c: Changes = current;
			return namesEqual(changes.attributes, c.attributes);
		}
	`);
	assert.doesNotMatch(swift, /JSSet<String>\.fromJS\(/, `no trapping conversion of a member that may be missing:\n${swift}`);
	assert.match(swift, /JSSet<String>\.fromJSOrNil\(/);
});

test('Swift: a CFDictionary? native return bridges cleanly to an optional Swift dictionary in lenient code', () => {
	const swift = kitSwift(
		`
		export function applyVariations(font: UIFont, target: NSMutableDictionary<number, number>) {
			const current = CTFontCopyVariation(font);
			if (current) {
				target.addEntriesFromDictionary(current);
			}
		}
		`,
		`
		declare class NSObject {}
		declare class UIFont extends NSObject {}
		declare class NSDictionary<K, V> extends NSObject {}
		declare class NSMutableDictionary<K, V> extends NSDictionary<K, V> {
			addEntriesFromDictionary(otherDictionary: NSDictionary<K, V>): void;
		}
		declare function CTFontCopyVariation(font: UIFont): NSDictionary<number, number>;
		`,
		[
			nativeClass('NSObject'),
			nativeClass('UIFont'),
			nativeClass('NSDictionary'),
			nativeClass('NSMutableDictionary', {
				addEntriesFromDictionary: { kind: 'method', swift: 'addEntries', labels: ['from'], params: ['[AnyHashable: Any]'], returns: 'Void', selector: 'addEntriesFromDictionary:' },
			}, 'NSDictionary'),
		],
		{
			functions: {
				CTFontCopyVariation: { kind: 'func', swift: 'CTFontCopyVariation', labels: [null], params: ['UIFont'], returns: 'CFDictionary?', selector: 'CTFontCopyVariation' } as any,
			},
		},
	);
	assert.match(swift, /let current: \[AnyHashable: Any\]\? = .*as\? \[AnyHashable: Any\]/, `expected CFDictionary? cast to [AnyHashable: Any]?:\n${swift}`);
	assert.doesNotMatch(swift, /let current: \[AnyHashable: Any\]\? = CTFontCopyVariation\(/, `raw CFDictionary? must not be assigned to [AnyHashable: Any]?:\n${swift}`);
});

test('instanceof on a native struct constructor variable emits a Swift is check rather than jsInstanceOf on a bare type name', () => {
	const swift = kitSwift(
		`
		export function isInsets(insets: any): boolean {
			return insets instanceof UIEdgeInsets;
		}
		export function structRef(): any {
			return UIEdgeInsets;
		}
		`,
		`
		declare namespace interop { interface StructType<T> { new (): T; } }
		interface UIEdgeInsets { top: number; left: number; bottom: number; right: number; }
		declare var UIEdgeInsets: interop.StructType<UIEdgeInsets>;
		`,
		[],
		{
			structs: {
				UIEdgeInsets: { swift: 'UIEdgeInsets', fields: { top: 'CGFloat', left: 'CGFloat', bottom: 'CGFloat', right: 'CGFloat' } },
			},
		},
	);
	assert.match(swift, /insets is UIEdgeInsets/, `expected Swift 'is UIEdgeInsets' check:\n${swift}`);
	assert.doesNotMatch(swift, /jsInstanceOf\(.*UIEdgeInsets\)/, `must not emit bare UIEdgeInsets inside jsInstanceOf:\n${swift}`);
	assert.match(swift, /UIEdgeInsets\.self/, `struct value reference must emit .self metatype:\n${swift}`);
});

test('lenient && with untyped left operand coerced to Double maps nullish falsy values to .nan so != null checks do not treat null as 0', () => {
	const swift = kitSwift(`
		declare function lookup(s: string): number;
		export function parseColorKeyword(keyword: any): number {
			const parsed = keyword && lookup(keyword.value);
			if (parsed != null) return parsed + keyword.end;
			return -1;
		}
	`);
	assert.match(swift, /\(jsLenientNumberOrNil\(__v_\d+\) \?\? \.nan\)/, `expected nullish-to-.nan coercion:\n${swift}`);
	assert.doesNotMatch(swift, /:\s*jsLenientNumber\(__v_\d+\)/, `must not coerce nullish && left operand to 0 via jsLenientNumber:\n${swift}`);
});

test('lenient forward-declared JSArray/JSMap/JSSet variables hold lenientRef optional types so untyped destructuring reassignment compiles', () => {
	const swift = kitSwift(`
		type Token = { type: string } | { type: number };
		export function parseLikeCssWhat(stack: { tokens: Token[]; seen: Map<string, number> }[]): Token[] {
			let tokens: Token[] = [];
			var seen: Map<string, number> = new Map();
			function pushToken(t: Token) {
				tokens.push(t);
				seen.set('k', tokens.length);
			}
			pushToken({ type: 'a' });
			({ tokens, seen } = stack[stack.length - 1]);
			return tokens;
		}
	`);
	assert.match(swift, /var tokens: JSArray<Any\?>\? = JSArray<Any\?>\(\)/, `forward-declared lenient array must be optional (JSArray<Any?>?):\n${swift}`);
	assert.match(swift, /var seen: JSMap<String, Double>\? = JSMap<String, Double>\(\)/, `forward-declared lenient map must be optional (JSMap<String, Double>?):\n${swift}`);
});

test('non-strict app fromAny on implicitly-unwrapped composite types (JSRecord/JSArray/JSMap/JSSet/JSDate/JSPromise) uses *OrNil conversion and never emits as! T!', () => {
	const code = `
		export class AbstractControl { value: any; }
		export class FormGroup { controls: any; }
		export class FormDialog {
			form: FormGroup;
			raw: any;
			get formControls(): Record<string, AbstractControl> {
				return this.form.controls;
			}
			get items(): AbstractControl[] {
				return this.raw;
			}
			get lookup(): Map<string, number> {
				return this.raw;
			}
			get tags(): Set<string> {
				return this.raw;
			}
			get when(): Date {
				return this.raw;
			}
			get pending(): Promise<string> {
				return this.raw;
			}
		}
	`;
	const fileName = '/app-case.ts';
	const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: false, strictNullChecks: false, useDefineForClassFields: false };
	const host = ts.createCompilerHost(options);
	const getSourceFile = host.getSourceFile.bind(host);
	const fileExists = host.fileExists.bind(host);
	const readFile = host.readFile.bind(host);
	host.getSourceFile = (name, lang) => (name === fileName ? ts.createSourceFile(name, code, lang, true) : getSourceFile(name, lang));
	host.fileExists = (name) => name === fileName || fileExists(name);
	host.readFile = (name) => (name === fileName ? code : readFile(name));
	const program = ts.createProgram([fileName], options, host);
	const sf = program.getSourceFile(fileName)!;
	const checker = program.getTypeChecker();
	const translator = new Translator(checker, new Map(), [sf], { lenientApp: true, properties: collectProperties(checker, [sf]) });
	const swift = translator.module(sf).code;
	assert.doesNotMatch(swift, /\bas[?!]?\s+[^)\n]+!/, `must never emit invalid Swift cast target ending in '!':\n${swift}`);
	assert.match(swift, /jsRecordOrNil\(/, `JSRecord<...>! must unbox via jsRecordOrNil instead of forced cast:\n${swift}`);
	assert.match(swift, /jsArrayOrNil\(/, `JSArray<...>! must unbox via jsArrayOrNil:\n${swift}`);
	assert.match(swift, /JSMap<String, Double>\.fromJSOrNil\(/, `JSMap<...>! must unbox via fromJSOrNil:\n${swift}`);
	assert.match(swift, /JSSet<String>\.fromJSOrNil\(/, `JSSet<...>! must unbox via fromJSOrNil:\n${swift}`);
	assert.match(swift, /jsDateOrNil\(/, `JSDate! must unbox via jsDateOrNil:\n${swift}`);
	assert.match(swift, /jsUnlessNullish\(.*jsPromiseOf\(/, `JSPromise<...>! must unbox via jsUnlessNullish + jsPromiseOf:\n${swift}`);
});

test('non-strict app null-initialized signal on RHS of || or && inside a condition does not emit jsObjectRequired', () => {
	const code = `
		interface WritableSignal<T> { (): T; set(v: T): void; }
		declare function signal<T>(initial: T): WritableSignal<T>;
		export interface TodayCard { id: string; }
		export class TodayDataService {
			items = signal<TodayCard[]>([]);
			morningCheckin = signal<TodayCard | null>(null);
			hasContent(): boolean {
				if (this.items().length || this.morningCheckin()) {
					return true;
				}
				if (this.items().length > 0 && this.morningCheckin()) {
					return true;
				}
				return false;
			}
		}
	`;
	const fileName = '/today-case.ts';
	const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: false, strictNullChecks: false, useDefineForClassFields: false };
	const host = ts.createCompilerHost(options);
	const getSourceFile = host.getSourceFile.bind(host);
	const fileExists = host.fileExists.bind(host);
	const readFile = host.readFile.bind(host);
	host.getSourceFile = (name, lang) => (name === fileName ? ts.createSourceFile(name, code, lang, true) : getSourceFile(name, lang));
	host.fileExists = (name) => name === fileName || fileExists(name);
	host.readFile = (name) => (name === fileName ? code : readFile(name));
	const program = ts.createProgram([fileName], options, host);
	const sf = program.getSourceFile(fileName)!;
	const checker = program.getTypeChecker();
	const hooks = { signalTypes: { WritableSignal: 'writable' as const }, signalConstructors: { signal: { equality: 'identity' as const } } };
	const translator = new Translator(checker, new Map(), [sf], { lenientApp: true, hooks, properties: collectProperties(checker, [sf]) });
	const swift = translator.module(sf).code;
	assert.doesNotMatch(swift, /jsObjectRequired\(self\.morningCheckin/, `truthiness test of null-initialized signal on RHS of || / && must not throw via jsObjectRequired:\n${swift}`);
	assert.match(swift, /jsTruthy\(self\.morningCheckin\.value\)/, `expected direct jsTruthy on optional signal read:\n${swift}`);
});
