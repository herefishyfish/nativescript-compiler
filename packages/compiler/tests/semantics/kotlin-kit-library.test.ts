// The Kotlin translator in library mode, configured as kotlin/kit-gen.ts generates kit-android from core.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { Translator as KotlinTranslator } from '../../src/kotlin/translator.ts';
import { collectProperties } from '../../src/program/properties.ts';
import type { KotlinNative } from '../../src/kotlin/translator-types.ts';

const MAIN = '/core/main.ts';

/** `files` maps absolute paths to sources; every `.ts` one is compiled as a core file, the `.d.ts` ones only declare. */
function kitKotlin(files: Record<string, string>, native?: KotlinNative | ((checker: ts.TypeChecker) => KotlinNative)): string {
	const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, useDefineForClassFields: false, module: ts.ModuleKind.ESNext, strict: false, experimentalDecorators: true, noEmit: true };
	const host = ts.createCompilerHost(options);
	const readLib = host.getSourceFile.bind(host);
	const exists = host.fileExists.bind(host);
	const read = host.readFile.bind(host);
	const dirExists = host.directoryExists?.bind(host);
	host.getSourceFile = (name, version) => (Object.hasOwn(files, name) ? ts.createSourceFile(name, files[name], version, true) : readLib(name, version));
	host.fileExists = (name) => Object.hasOwn(files, name) || exists(name);
	host.readFile = (name) => (Object.hasOwn(files, name) ? files[name] : read(name));
	host.directoryExists = (dir) => Object.keys(files).some((f) => f.startsWith(dir + '/')) || !!dirExists?.(dir);
	const program = ts.createProgram(Object.keys(files), options, host);
	const checker = program.getTypeChecker();
	const compiled = program.getSourceFiles().filter((f) => Object.hasOwn(files, f.fileName) && !f.isDeclarationFile);
	const resolvedNative = typeof native === 'function' ? native(checker) : native;
	const translator = new KotlinTranslator(checker, new Map(), compiled, {
		pluginFiles: compiled.map((f) => f.fileName),
		properties: collectProperties(checker, compiled),
		lenient: true,
		native: resolvedNative && (() => resolvedNative),
		library: { identities: new Set(), counterpart: () => null, moduleName: (file) => (compiled.some((f) => f.fileName === file) ? 'Core_main' : null) },
	});
	return translator.module(program.getSourceFile(MAIN)!).code;
}

test('a function declaring `this` given to a `(this: T, value) => void` parameter takes the receiver as its `this`', () => {
	const kotlin = kitKotlin({
		[MAIN]: `
			export class Style {
				values: Record<string, unknown> = {};
			}
			export function localSetter(cssName: string, set: (this: Style, value: any) => void) {
				return function (this: Style, value: any) {
					set.call(this, value);
				};
			}
			function setTopLevel(this: Style, value: any): void {
				this.values['top'] = value;
			}
			function setPlain(value: any): void {
				console.log(value);
			}
			export class CssProperty<T extends Style, U> {
				localValueDescriptor: PropertyDescriptor;
				topDescriptor: PropertyDescriptor;
				plainDescriptor: PropertyDescriptor;
				constructor(name: string) {
					function setLocalValue(this: T, newValue: U): void {
						this.values[name] = newValue;
					}
					this.localValueDescriptor = { set: localSetter(name, setLocalValue) };
					this.topDescriptor = { set: localSetter(name, setTopLevel) };
					this.plainDescriptor = { set: localSetter(name, setPlain) };
				}
			}
		`,
	});
	assert.match(kotlin, /localSetter\(name, \{ (__r0): Style, (__r1): Any\? -> setLocalValue\(\1, \2\) \}\)/);
	assert.match(kotlin, /localSetter\(name, \{ (__r0): Style, (__r1): Any\? -> Core_main\.setTopLevel\(\1, \2\) \}\)/);
	assert.match(kotlin, /localSetter\(name, \{ _: Style, (__r1): Any\? -> Core_main\.setPlain\(\1\) \}\)/);
	assert.doesNotMatch(kotlin, /set(LocalValue|TopLevel)\(null\b/);
});

test('a method declared `never` that returns another `never` call stays Kotlin Nothing', () => {
	const kotlin = kitKotlin({
		[MAIN]: `
			export class Parser {
				raise(message: string): never {
					throw new Error(message);
				}
				unexpected(): never {
					return this.raise('unexpected');
				}
			}
		`,
	});
	assert.match(kotlin, /fun unexpected\(\): Nothing/);
});

test("a field core declares without a value and registers as a view property is read as its declared type, not nullable", () => {
	const kotlin = kitKotlin({
		[MAIN]: `
			class Property<T, U> {
				constructor(public options: { name: string }) {}
				register(cls: any): void {}
			}
			export class Picker {
				public year: number;
				public showTime: boolean;
				label(): string {
					if (this.showTime) return 'time';
					return String(this.year - 1);
				}
			}
			export const yearProperty = new Property<Picker, number>({ name: 'year' });
			yearProperty.register(Picker);
			export const showTimeProperty = new Property<Picker, boolean>({ name: 'showTime' });
			showTimeProperty.register(Picker);
		`,
	});
	assert.match(kotlin, /open var year: Double\b/);
	assert.match(kotlin, /if \(this\.showTime\) \{/);
	assert.match(kotlin, /js\(this\.year - 1\.0\)/);
});

test("an optional method of a core class's declaration file is looked up when called with `?.()`, not called as a Kotlin method", () => {
	const declarations = '/node_modules/@nativescript/core/ui/transition/index.d.ts';
	const kotlin = kitKotlin({
		[declarations]: `
			export declare class Transition {
				getDuration(): number;
				androidFragmentTransactionCallback?(fragmentTransaction: any, currentEntry: any, newEntry: any): void;
			}
			export interface NavigationTransition {
				instance?: Transition;
			}
		`,
		[MAIN]: `
			import { NavigationTransition } from '../node_modules/@nativescript/core/ui/transition/index';
			export class Transition {
				getDuration(): number {
					return 0;
				}
			}
			export function setup(navigationTransition: NavigationTransition, transaction: any, currentEntry: any, newEntry: any): void {
				const instance = navigationTransition.instance;
				instance?.androidFragmentTransactionCallback?.(transaction, currentEntry, newEntry);
			}
		`,
	});
	assert.match(kotlin, /val instance: Transition\? =/);
	assert.match(kotlin, /jsCallOptional\(jsGetOptional\(instance, "androidFragmentTransactionCallback"\), transaction, currentEntry, newEntry\)/);
	assert.doesNotMatch(kotlin, /\.androidFragmentTransactionCallback\(/);
});

test('a string property script may never set reads undefined until set, not the string "undefined"', () => {
	const kotlin = kitKotlin({
		[MAIN]: `
			export class TabViewItem {
				private _iconSource: string;
				private _id: string;
				get iconSource(): string {
					return this._iconSource;
				}
				set iconSource(value: string) {
					this._iconSource = value;
				}
				get id(): string {
					return this._id;
				}
			}
			export function hasIcon(item: TabViewItem): boolean {
				if (item.iconSource) {
					return true;
				}
				return false;
			}
		`,
	});
	assert.match(kotlin, /open var iconSource: String\?/);
	assert.doesNotMatch(kotlin, /_iconSource \?: "undefined"/);
	assert.match(kotlin, /open val id: String\b(?!\?)/);
});

/** The Android SDK binding as far as these cases reach it: `android.graphics.Rect`, declared in `typings`. */
function rectBinding(typings: string): KotlinNative {
	const declared = (d: ts.Node) => d.getSourceFile().fileName === typings;
	return {
		type: (t) => (((t.aliasSymbol ?? t.getSymbol())?.declarations ?? []).some(declared) ? 'android.graphics.Rect' : null),
		isValueType: () => false,
		expressionName: (type) => type,
		isNativeDeclaration: declared,
		identifier: () => null,
		property: () => null,
		call: () => null,
		construct: () => null,
		assign: () => null,
		structLiteral: () => null,
		classDecl: () => null,
		isClassAlias: () => false,
		extensionClass: () => null,
		sharedClass: () => null,
		toNumber: () => null,
		toJava: (e) => e.getText(),
		fromJava: (code) => code,
	};
}

test("an override narrowing the base's untyped parameter to a Java class it only reads fields of takes a script object holding them", () => {
	const typings = '/types-android/android.d.ts';
	const kotlin = kitKotlin(
		{
			[typings]: `declare namespace android.graphics { class Rect { constructor(); top: number; right: number; bottom: number; left: number; width(): number; } }`,
			[MAIN]: `
				export class ViewBase {
					_setDefaultPaddings(insets: any): void {}
					_measure(rect: any): void {}
				}
				export class View extends ViewBase {
					_defaultPaddingTop: number;
					_defaultPaddingLeft: number;
					_width: number;
					override _setDefaultPaddings(insets: android.graphics.Rect): void {
						if (insets) {
							this._defaultPaddingTop = insets.top;
							this._defaultPaddingLeft = insets.left;
						} else {
							this._defaultPaddingTop = 0;
						}
					}
					override _measure(rect: android.graphics.Rect): void {
						this._width = rect.width();
					}
				}
			`,
		},
		rectBinding(typings),
	);
	assert.match(kotlin, /val insets: android\.graphics\.Rect\? = jsCastReadingFields\(insets, android\.graphics\.Rect::class\.java\)/);
	assert.match(kotlin, /val rect: android\.graphics\.Rect\? = jsCast\(rect, android\.graphics\.Rect::class\.java\)/);
});

test('library mode keeps Java package and class value reads instead of emitting jsGet on bare package names', () => {
	const typings = '/types-android/androidx.d.ts';
	const kotlin = kitKotlin(
		{
			[typings]: `
				declare namespace androidx.core.graphics { class BlendModeCompat {} }
				declare namespace androidx.appcompat.widget { class AppCompatTextView {} }
			`,
			[MAIN]: `
				const androidxGraphics = androidx.core.graphics;
				let AppCompatTextView: any;
				export function init() {
					AppCompatTextView = androidx.appcompat.widget.AppCompatTextView;
					return [androidxGraphics, AppCompatTextView];
				}
			`,
		},
		rectBinding(typings),
	);
	assert.match(kotlin, /JSJavaPackage\("androidx\.core\.graphics"\)/);
	assert.match(kotlin, /androidx\.appcompat\.widget\.AppCompatTextView::class\.java/);
	assert.doesNotMatch(kotlin, /jsGet\(androidx,/);
});

test('library mode treats ns:native/android global class re-exports merged with nested-type namespaces as Java classes, not JSJavaPackage', () => {
	const modulesTypings = '/types-android/androidx-modules.d.ts';
	const globalsTypings = '/types-android/androidx-globals.d.ts';
	const isTypings = (d: ts.Node) => d.getSourceFile().fileName === modulesTypings || d.getSourceFile().fileName === globalsTypings;
	const kotlin = kitKotlin(
		{
			[modulesTypings]: `
				declare module "ns:native/android/androidx.core.view" {
					export class ViewCompat { static setElevation(v: any, e: number): void; }
					export namespace ViewCompat { export interface OnApplyWindowInsetsListener {} }
				}
				declare module "ns:native/android/android.view" {
					export class ViewGroup {}
					export namespace ViewGroup { export class LayoutParams {} }
				}
				declare module "ns:native/android/android.os" {
					export class Build { static FINGERPRINT: string; }
					export namespace Build { export class VERSION { static SDK_INT: number; } }
				}
			`,
			[globalsTypings]: `
				declare namespace androidx.core.graphics { class BlendModeCompat {} }
				declare namespace androidx.core.view {
					const ViewCompat: typeof import("ns:native/android/androidx.core.view").ViewCompat;
					type ViewCompat = import("ns:native/android/androidx.core.view").ViewCompat;
					namespace ViewCompat { type OnApplyWindowInsetsListener = import("ns:native/android/androidx.core.view").ViewCompat.OnApplyWindowInsetsListener; }
				}
				declare namespace android.view {
					const ViewGroup: typeof import("ns:native/android/android.view").ViewGroup;
					type ViewGroup = import("ns:native/android/android.view").ViewGroup;
					namespace ViewGroup { type LayoutParams = import("ns:native/android/android.view").ViewGroup.LayoutParams; }
				}
				declare namespace android.os {
					const Build: typeof import("ns:native/android/android.os").Build;
					type Build = import("ns:native/android/android.os").Build;
					namespace Build { type VERSION = import("ns:native/android/android.os").Build.VERSION; }
				}
			`,
			[MAIN]: `
				const androidxGraphics = androidx.core.graphics;
				export function check(v: any) {
					const compat = <any>androidx.core.view.ViewCompat;
					const { FINGERPRINT } = android.os.Build;
					const isGroup = v instanceof android.view.ViewGroup;
					return [androidxGraphics, compat, FINGERPRINT, isGroup];
				}
			`,
		},
		(checker) => ({
			...rectBinding(globalsTypings),
			isNativeDeclaration: isTypings,
			unwrapNativeClassSymbol: (sym) => {
				if (!sym) return undefined;
				if (sym.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Enum)) return sym;
				const vd = sym.declarations?.find((d): d is ts.VariableDeclaration => ts.isVariableDeclaration(d) && !!d.type && (ts.isTypeQueryNode(d.type) || (ts.isImportTypeNode(d.type) && !!d.type.isTypeOf)));
				if (vd) {
					const target = checker.getTypeOfSymbolAtLocation(sym, vd).getSymbol();
					if (target && target !== sym && target.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Enum)) return target;
				}
				return undefined;
			},
			type: (ty) => {
				const raw = ty.aliasSymbol ?? ty.getSymbol();
				if (raw?.name === 'ViewGroup') return 'android.view.ViewGroup';
				return null;
			},
		}),
	);
	assert.match(kotlin, /JSJavaPackage\("androidx\.core\.graphics"\)/);
	assert.match(kotlin, /androidx\.core\.view\.ViewCompat::class\.java/);
	assert.match(kotlin, /android\.os\.Build\.FINGERPRINT/);
	assert.match(kotlin, /is android\.view\.ViewGroup/);
	assert.doesNotMatch(kotlin, /JSJavaPackage\("androidx\.core\.view\.ViewCompat"\)/);
	assert.doesNotMatch(kotlin, /JSJavaPackage\("android\.os\.Build"\)/);
	assert.doesNotMatch(kotlin, /JSJavaPackage\("android\.view\.ViewGroup"\)/);
});

test('object literals typed `{ value }` without eventName are kept as plain JSObjects instead of EventData.fromJS under generatedKit', () => {
	const files: Record<string, string> = {
		'/app/main.ts': `
			function send(payload: { value: string }): any { return payload; }
			function notify(ev: { eventName: string; object: any }): any { return ev; }
			export function run(text: string, target: any) {
				return [send({ value: text }), notify({ eventName: 'tap', object: target })];
			}
		`,
	};
	const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: false, noEmit: true };
	const host = ts.createCompilerHost(options);
	const readLib = host.getSourceFile.bind(host);
	host.getSourceFile = (name, version) => (Object.hasOwn(files, name) ? ts.createSourceFile(name, files[name], version, true) : readLib(name, version));
	const program = ts.createProgram(Object.keys(files), options, host);
	const compiled = program.getSourceFiles().filter((f) => Object.hasOwn(files, f.fileName));
	const coreObj = new Proxy({ has: (name: string) => name === 'EventData', kitExtends: () => false, viewable: () => false } as Record<string, unknown>, { get: (o, k) => (typeof k === 'string' && k in o ? o[k] : () => null) });
	const translator = new KotlinTranslator(program.getTypeChecker(), new Map(), compiled, { core: () => coreObj as never });
	const kotlin = compiled.map((f) => translator.module(f).code).join('\n');
	assert.match(kotlin, /send\(jsObjectOf\("value" to text\)\)/);
	assert.match(kotlin, /notify\(EventData\.fromJS\(jsObjectOf\("eventName" to "tap", "object" to target\)\)\)/);
});

test('optional function members read off untyped options objects in library mode wrap jsFunctionN in jsUnlessNullish', () => {
	const kotlin = kitKotlin({
		[MAIN]: `
			export interface PropertyOptions {
				valueChanged?: (target: any, oldValue: any, newValue: any) => void;
				equalityComparer?: (a: any, b: any) => boolean;
			}
			export class Prop {
				constructor(options: PropertyOptions) {
					let valueChanged = options.valueChanged;
					let equalityComparer = options.equalityComparer;
					const reset = (next: PropertyOptions) => {
						valueChanged = next.valueChanged;
					};
					if (valueChanged) {
						valueChanged(this, 1, 2);
					}
					if (equalityComparer) {
						equalityComparer(1, 2);
					}
					reset(options);
				}
			}
		`,
	});
	assert.match(kotlin, /var valueChanged: \(\(Any\?, Any\?, Any\?\) -> Unit\)\? = jsUnlessNullish\(jsGet\(options, "valueChanged"\)\) \{ jsFunction3<Any\?, Any\?, Any\?, Unit>\(it\) \}/);
	assert.match(kotlin, /valueChanged = jsUnlessNullish\(jsGet\(next, "valueChanged"\)\) \{ jsFunction3<Any\?, Any\?, Any\?, Unit>\(it\) \}/);
	assert.match(kotlin, /val equalityComparer: \(\(Any\?, Any\?\) -> Boolean\)\? = jsUnlessNullish\(jsGet\(options, "equalityComparer"\)\) \{ jsFunction2<Any\?, Any\?, Boolean>\(it\) \}/);
});

test('adapting a nullable function read off an untyped object uses safe ?.let before jsAdapt', () => {
	const files: Record<string, string> = {
		[MAIN]: `
			interface EventData { eventName: string; }
			function off(name: string, cb?: (data: EventData) => void) { return cb; }
			export function detach(map: Map<number, { init: () => void; [k: string]: any }>, tag: number) {
				const listeners = map.get(tag);
				if (listeners) {
					off('init', listeners.init);
				}
			}
		`,
	};
	const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, strict: false, noEmit: true };
	const host = ts.createCompilerHost(options);
	const readLib = host.getSourceFile.bind(host);
	host.getSourceFile = (name, version) => (Object.hasOwn(files, name) ? ts.createSourceFile(name, files[name], version, true) : readLib(name, version));
	const program = ts.createProgram(Object.keys(files), options, host);
	const compiled = program.getSourceFiles().filter((f) => Object.hasOwn(files, f.fileName));
	const translator = new KotlinTranslator(program.getTypeChecker(), new Map(), compiled, { pluginFiles: new Set([MAIN]) });
	const kotlin = compiled.map((f) => translator.module(f).code).join('\n');
	assert.doesNotMatch(kotlin, /jsUnlessNullish\([^)]*\)\s*\{[^}]*\}\.let\s*\{/);
	assert.match(kotlin, /jsUnlessNullish\(jsGet\(listeners, "init"\)\)\s*\{\s*jsFunction0<Unit>\(it\)\s*\}\?\.let\s*\{\s*__f\s*->\s*jsAdapt1</);
});

test('a library-mode object literal holding functions returning leniently nullable native SDK objects preserves nullable return types in the shape without jsObjectRequired', () => {
	const typings = '/types-android/android.d.ts';
	const files: Record<string, string> = {
		[typings]: `
			declare namespace android.graphics {
				class Rect {}
			}
		`,
		'/core/helper.ts': `
			let current: android.graphics.Rect = null as any;
			export function getCurrentRect(): android.graphics.Rect {
				return current;
			}
		`,
		[MAIN]: `
			import { getCurrentRect } from './helper';
			export const android = {
				getCurrentRect,
			};
		`,
	};
	const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, useDefineForClassFields: false, module: ts.ModuleKind.ESNext, strict: false, experimentalDecorators: true, noEmit: true };
	const host = ts.createCompilerHost(options);
	const readLib = host.getSourceFile.bind(host);
	const exists = host.fileExists.bind(host);
	const read = host.readFile.bind(host);
	const dirExists = host.directoryExists?.bind(host);
	host.getSourceFile = (name, version) => (Object.hasOwn(files, name) ? ts.createSourceFile(name, files[name], version, true) : readLib(name, version));
	host.fileExists = (name) => Object.hasOwn(files, name) || exists(name);
	host.readFile = (name) => (Object.hasOwn(files, name) ? files[name] : read(name));
	host.directoryExists = (dir) => Object.keys(files).some((f) => f.startsWith(dir + '/')) || !!dirExists?.(dir);
	const program = ts.createProgram(Object.keys(files), options, host);
	const checker = program.getTypeChecker();
	const compiled = program.getSourceFiles().filter((f) => Object.hasOwn(files, f.fileName) && !f.isDeclarationFile);
	const native = rectBinding(typings);
	const translator = new KotlinTranslator(checker, new Map(), compiled, {
		pluginFiles: compiled.map((f) => f.fileName),
		properties: collectProperties(checker, compiled),
		lenient: true,
		native: () => native,
		library: { identities: new Set(), counterpart: () => null, moduleName: (file) => (file.endsWith('helper.ts') ? 'Core_helper' : 'Core_main') },
	});
	const mainCode = translator.module(program.getSourceFile(MAIN)!).code;
	const shapesCode = translator.shapesCode();
	assert.match(shapesCode, /var getCurrentRect: \(\) -> android\.graphics\.Rect\?/);
	assert.doesNotMatch(mainCode, /jsObjectRequired/);
});

test('a class property setter declaring `this: T`, `T` bound to a core class, reads the receiver as that class', () => {
	const kotlin = kitKotlin({
		[MAIN]: `
			export class Style {
				viewRef: WeakRef<object> | undefined;
				count = 0;
				version: number;
			}
			Style.prototype.version = 0;
			export class CssProperty<T extends Style, U> {
				public readonly key: symbol;
				constructor(name: string) {
					this.key = Symbol(name);
					const key = this.key;
					function setCssValue(this: T, newValue: U): void {
						const view = this.viewRef?.deref();
						if (!view) return;
						this.count = this.count + 1;
						this[key] = newValue;
					}
					Object.defineProperty(Style.prototype, name, { set: setCssValue, configurable: true });
					Object.defineProperty(Style.prototype, name + 'Local', {
						set(this: T, value: U) {
							this.count++;
							this.version++;
							this[key] = value;
						},
						configurable: true,
					});
				}
			}
		`,
	});
	assert.match(kotlin, /val __thisT: Style = jsCastPresent\(__this, Style::class\.java\)/);
	assert.match(kotlin, /__thisT\.count = /);
	assert.doesNotMatch(kotlin, /jsGet\(__thisT, "(count|version)"\)/, kotlin);
	assert.doesNotMatch(kotlin, /jsGet\(__this\w*, "viewRef"\)/);
});
