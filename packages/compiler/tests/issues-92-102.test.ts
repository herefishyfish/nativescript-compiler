import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Translator } from '../src/kotlin/translator.ts';
import { Translator as SwiftTranslator } from '../src/swift/translator.ts';
import { CoreKotlin } from '../src/kotlin/core-api.ts';
import { AndroidNativeAPI } from '../src/kotlin/native/api.ts';
import { ACC_PUBLIC, type JavaClass } from '../src/kotlin/native/classfiles.ts';
import { KIT_ANDROID, KIT_APPLE_SOURCES } from '../src/driver/paths.ts';
import { createProgram, nodeModules } from '../src/program/program.ts';
import { collectProperties } from '../src/program/properties.ts';

const modulesDir = nodeModules(import.meta.dirname);
const hasKotlinKit = existsSync(join(KIT_ANDROID, 'generated', 'kotlin'));
const hasSwiftKit = existsSync(join(KIT_APPLE_SOURCES, 'Core', 'kit-index.json'));
const skipWithoutKotlinKit = process.env.NS_REQUIRE_KOTLIN_KIT !== '1' && !hasKotlinKit ? 'requires generated kit-android (npm run kit:android)' : false;
const skipWithoutSwiftKit = process.env.NS_REQUIRE_SWIFT_KIT !== '1' && !hasSwiftKit ? 'requires generated kit-apple (npm run kit)' : false;

function translateKotlin(
	files: Record<string, string>,
	opts: { lenient?: boolean; withCore?: boolean; native?: (t: Translator) => AndroidNativeAPI } = {},
): string {
	const root = '/virtual-test-app';
	const virtual = new Map<string, string>();
	const roots: string[] = [];
	for (const [rel, text] of Object.entries(files)) {
		const abs = rel.startsWith('/') ? rel : `${root}/${rel}`;
		virtual.set(abs, text);
		if (!abs.endsWith('.d.ts')) roots.push(abs);
	}
	const decls = [...virtual.keys()].filter((k) => k.endsWith('.d.ts'));
	const prog = createProgram(roots, virtual, 'android', modulesDir, undefined, decls, {}, opts.lenient ? { strict: false, strictNullChecks: false } : {}, undefined, opts.lenient);
	const translator = new Translator(prog.checker, new Map(), prog.files, {
		lenient: !!opts.lenient,
		lenientApp: !!opts.lenient,
		properties: collectProperties(prog.checker, prog.files),
		core: opts.withCore === false ? undefined : (t) => new CoreKotlin(t),
		native: opts.native,
	});
	const seen = new Set<string>();
	return prog.files
		.filter((sf) => !sf.isDeclarationFile && roots.includes(sf.fileName) && !seen.has(sf.fileName) && (seen.add(sf.fileName), true))
		.map((sf) => translator.module(sf).code)
		.join('\n');
}

function translateSwift(
	files: Record<string, string>,
	opts: { lenient?: boolean; extraDecls?: string[] } = {},
): string {
	const root = '/virtual-swift-app';
	const virtual = new Map<string, string>();
	const roots: string[] = [];
	for (const [rel, text] of Object.entries(files)) {
		const abs = rel.startsWith('/') ? rel : `${root}/${rel}`;
		virtual.set(abs, text);
		if (!abs.endsWith('.d.ts')) roots.push(abs);
	}
	const decls = [...[...virtual.keys()].filter((k) => k.endsWith('.d.ts')), ...(opts.extraDecls ?? [])];
	const prog = createProgram(roots, virtual, 'ios', modulesDir, undefined, decls, {}, opts.lenient ? { strict: false, strictNullChecks: false } : {}, undefined, opts.lenient);
	const translator = new SwiftTranslator(prog.checker, new Map(), prog.files, {
		lenientApp: !!opts.lenient,
		properties: collectProperties(prog.checker, prog.files),
	});
	const seen = new Set<string>();
	return prog.files
		.filter((sf) => !sf.isDeclarationFile && roots.includes(sf.fileName) && !seen.has(sf.fileName) && (seen.add(sf.fileName), true))
		.map((sf) => translator.module(sf).code)
		.join('\n');
}

function displayMetricsClasspath() {
	const classes = new Map<string, JavaClass>();
	const add = (c: JavaClass) => classes.set(c.name, c);
	add({
		name: 'android/util/DisplayMetrics',
		superName: 'java/lang/Object',
		interfaces: [],
		access: ACC_PUBLIC,
		fields: [
			{ owner: 'android/util/DisplayMetrics', name: 'widthPixels', descriptor: 'I', access: ACC_PUBLIC },
			{ owner: 'android/util/DisplayMetrics', name: 'heightPixels', descriptor: 'I', access: ACC_PUBLIC },
			{ owner: 'android/util/DisplayMetrics', name: 'density', descriptor: 'F', access: ACC_PUBLIC },
		],
		methods: [],
	});
	add({
		name: 'android/content/res/Resources',
		superName: 'java/lang/Object',
		interfaces: [],
		access: ACC_PUBLIC,
		fields: [],
		methods: [{ owner: 'android/content/res/Resources', name: 'getDisplayMetrics', descriptor: '()Landroid/util/DisplayMetrics;', access: ACC_PUBLIC }],
	});
	add({
		name: 'android/view/View',
		superName: 'java/lang/Object',
		interfaces: [],
		access: ACC_PUBLIC,
		fields: [],
		methods: [{ owner: 'android/view/View', name: 'getResources', descriptor: '()Landroid/content/res/Resources;', access: ACC_PUBLIC }],
	});
	add({ name: 'java/lang/Object', superName: null, interfaces: [], access: ACC_PUBLIC, fields: [], methods: [] });
	return {
		get: (n: string) => classes.get(n),
		supertypes: (n: string) => {
			const out: JavaClass[] = [];
			for (let cur = classes.get(n); cur; cur = cur.superName ? classes.get(cur.superName) : undefined) out.push(cur);
			return out;
		},
		distance: (a: string, b: string) => (a === b ? 0 : null),
	};
}

test('#92: destructuring Java int/float fields widens them with .toDouble() on Kotlin', () => {
	const code = translateKotlin(
		{
			'/virtual-test-app/node_modules/@nativescript/types-android/lib/android/android-platform-35.d.ts': `
declare namespace android {
  namespace util { class DisplayMetrics { widthPixels: number; heightPixels: number; density: number; } }
  namespace content { namespace res { class Resources { getDisplayMetrics(): android.util.DisplayMetrics; } } }
  namespace view { class View { getResources(): android.content.res.Resources; } }
}
`,
			'metrics.ts': `
export function size(view: android.view.View): number {
  const { widthPixels, heightPixels, density } = view.getResources().getDisplayMetrics();
  return widthPixels + heightPixels + density;
}
`,
		},
		{ withCore: false, native: (t) => new AndroidNativeAPI(t, displayMetricsClasspath() as any) },
	);
	assert.ok(code.includes('val widthPixels: Double = __d_1.widthPixels.toDouble()'), `expected widthPixels.toDouble():\n${code}`);
	assert.ok(code.includes('val heightPixels: Double = __d_1.heightPixels.toDouble()'), `expected heightPixels.toDouble():\n${code}`);
	assert.ok(code.includes('val density: Double = __d_1.density.toDouble()'), `expected density.toDouble():\n${code}`);
});

test('#93: optional interface method called via ?.() pads omitted optional arguments (Kotlin & Swift)', () => {
	const files = {
		'driver.ts': `
interface Driver {
  sync?(view: object, excluding?: string): void;
}
export function go(driver: Driver, view: object) {
  driver.sync?.(view);
}
`,
	};
	const kt = translateKotlin(files, { withCore: false });
	assert.ok(kt.includes('driver.sync?.invoke(view, null)'), `expected padded null argument in Kotlin:\n${kt}`);

	const sw = translateSwift(files);
	assert.ok(sw.includes('driver.sync?(view, nil)'), `expected padded nil argument in Swift:\n${sw}`);
});

test('#94: PromiseLike forwarding optional/JSNullish then callbacks wraps them cleanly (Kotlin & Swift)', () => {
	const files = {
		'playback.ts': `
export class Playback<T = boolean> implements PromiseLike<T> {
  constructor(readonly finished: Promise<T>) {}
  then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return this.finished.then(onfulfilled, onrejected);
  }
}
`,
	};
	const kt = translateKotlin(files, { withCore: false });
	assert.ok(!kt.includes('.then<Any?>(onfulfilled.optional, onrejected.optional)'), `must not pass nullable .optional directly to JSPromise.then:\n${kt}`);
	assert.ok(kt.includes('val __f = onfulfilled.optional; if (__f != null)'), `expected wrapped optional fulfillment callback in Kotlin:\n${kt}`);
	assert.ok(kt.includes('val __g = onrejected.optional; if (__g != null)'), `expected wrapped optional rejection callback in Kotlin:\n${kt}`);
	assert.ok(kt.includes('throw JSException(__r)'), `expected rejection rethrow when onrejected is null in Kotlin:\n${kt}`);

	const sw = translateSwift(files);
	assert.ok(sw.includes('if !jsIsNullish(__f)') || sw.includes('if let __f = onfulfilled.optional'), `expected wrapped optional fulfillment callback in Swift:\n${sw}`);
	assert.ok(sw.includes('if let __g = onrejected.optional'), `expected wrapped optional rejection callback in Swift:\n${sw}`);
	assert.ok(sw.includes('throw JSException(__r)'), `expected rejection rethrow when onrejected is nil in Swift:\n${sw}`);
});

test('#95: promise.catch with a void handler returns null/nil for the wider nullable promise (Kotlin & Swift)', () => {
	const files = {
		'watch.ts': `
export function watch(finished: Promise<boolean>, fail: (error: unknown) => void): void {
  void finished.catch(fail);
}
`,
	};
	const kt = translateKotlin(files, { withCore: false });
	assert.ok(kt.includes('finished.then<Boolean?>({ __value: Boolean -> __value }, { __reason: Any? -> (fail)(__reason); null })'), `expected void catch handler returning null in Kotlin:\n${kt}`);

	const sw = translateSwift(files);
	assert.ok(sw.includes('try (fail)(__reason); return nil'), `expected void catch handler returning nil in Swift:\n${sw}`);
});

test('#96: arrays inside { ... } satisfies Record<K, V> keep their own non-null element type (Kotlin & Swift)', () => {
	const files = {
		'presets.ts': `
interface Preset {
  keyframes: { opacity?: (number | null)[]; scale?: number[] };
}
export const presets = {
  fadeIn: { keyframes: { opacity: [0, 1] } },
} satisfies Record<string, Preset>;
`,
	};
	const kt = translateKotlin(files, { withCore: false });
	assert.ok(kt.includes('opacity = JSArray.doublesOf(0.0, 1.0)'), `expected JSArray.doublesOf for opacity in Kotlin:\n${kt}`);
	assert.ok(!kt.includes('jsArrayOf<Double?>'), `must not emit nullable Double? array inside satisfies in Kotlin:\n${kt}`);

	const sw = translateSwift(files);
	assert.ok(sw.includes('opacity: JSArray<Double>([0, 1])'), `expected JSArray<Double> for opacity in Swift:\n${sw}`);
	assert.ok(!sw.includes('JSArray<Double?>'), `must not emit nullable Double? array inside satisfies in Swift:\n${sw}`);
});

test('#97: reassigning an intersection method on a core View routes through jsSet on Kotlin', { skip: skipWithoutKotlinKit }, () => {
	const kt = translateKotlin({
		'hook.ts': `
import { View } from '@nativescript/core';

export function hook(host: View, intercept: (view: View) => void) {
  const target = host as View & { _removeView(view: View): void };
  target._removeView = intercept;
}
`,
	});
	assert.ok(kt.includes('jsSet(target, "_removeView"'), `expected jsSet(target, "_removeView", ...) in Kotlin:\n${kt}`);
	assert.ok(!kt.includes('target._removeView ='), `must not assign directly to member function target._removeView:\n${kt}`);
});

test('#98: (entries = new Map()).set(...) unwraps the assigned non-nil Map without copying on Swift', () => {
	const sw = translateSwift({
		'map.ts': `
export function put(entries: Map<string, symbol> | undefined, k: string, v: symbol) {
  (entries = new Map()).set(k, v);
  (entries ??= new Map()).set(k, v);
}
`,
	});
	assert.ok(sw.includes('entries = JSMap<String, JSSymbol>(); return entries!'), `expected non-optional Map return from assignment in Swift:\n${sw}`);
	assert.ok(!sw.includes('entries?.set'), `must not optional-chain .set on freshly assigned Map:\n${sw}`);
});

const iosUiKitDecls = [
	join(modulesDir, '@nativescript/types-ios/lib/ios/objc-x86_64/objc!UIKit.d.ts'),
	join(modulesDir, '@nativescript/types-ios/lib/ios/objc-x86_64/objc!CoreFoundation.d.ts'),
	join(modulesDir, '@nativescript/types-ios/lib/ios/objc-x86_64/objc!CoreGraphics.d.ts'),
];
const hasIosSdk = process.platform === 'darwin' && iosUiKitDecls.every((p) => existsSync(p));

test('#99: conditional between native CGPoint and { x, y } literal constructs CGPoint directly on Swift', { skip: !hasIosSdk ? 'requires macOS iOS SDK and @nativescript/types-ios' : false }, () => {
	const sw = translateSwift(
		{
			'drag.ts': `
export function delta(ios: UIPanGestureRecognizer | undefined, view: UIView, x: number, y: number) {
  const moved = ios ? ios.translationInView(view) : { x, y };
  return moved.x + moved.y;
}
`,
		},
		{ extraDecls: iosUiKitDecls },
	);
	assert.ok(sw.includes('CGPoint(x: x, y: y)'), `expected CGPoint(x: x, y: y) in Swift:\n${sw}`);
	assert.ok(!sw.includes('Object_x_y'), `must not emit Object_x_y shape class in CGPoint conditional:\n${sw}`);
});

test('#100: destructuring EventData cast with as TouchGestureEventData reads custom event keys dynamically on Swift', { skip: skipWithoutSwiftKit }, () => {
	const sw = translateSwift({
		'press.ts': `
import type { EventData, TouchGestureEventData } from '@nativescript/core';

export function isDown(event: EventData) {
  const { action } = event as TouchGestureEventData;
  return action === 'down';
}
`,
	});
	assert.ok(sw.includes('__d_1[jsKey: "action"]'), `expected dynamic key read __d_1[jsKey: "action"] in Swift:\n${sw}`);
	assert.ok(!sw.includes('__d_1.action'), `must not emit direct .action member access on EventData:\n${sw}`);
});

test('#101: optional-chained constructor.name on a function value avoids closure member access and null crashes (Swift & Kotlin)', () => {
	const files = {
		'ctor.ts': `
export function isAsync(change?: () => void) {
  return change?.constructor.name === 'AsyncFunction';
}
`,
	};
	const sw = translateSwift(files);
	assert.ok(sw.includes('jsConstructorName(__v)'), `expected jsConstructorName in Swift:\n${sw}`);
	assert.ok(!sw.includes('.constructor'), `must not emit .constructor member access on closure in Swift:\n${sw}`);

	const kt = translateKotlin(files, { withCore: false });
	assert.ok(kt.includes('(change?.javaClass)?.let { jsConstructorName(it) }'), `expected null-safe (change?.javaClass)?.let { jsConstructorName(it) } in Kotlin:\n${kt}`);
	assert.ok(!kt.includes('jsCannotRead("constructor")'), `must not unwrap optional-chained change?.constructor in Kotlin:\n${kt}`);
});

const surfaceNarrowFiles = {
	'surface.ts': `
import { GridLayout, View } from '@nativescript/core';

class Surface extends GridLayout {
  custom(): number {
    return 1;
  }
}

export function check(view: View): boolean {
  return view.parent instanceof Surface && view.parent.getChildrenCount() === 1 && view.parent.custom() === 1;
}
`,
};

test('#102: core property narrowed by instanceof user View subclass casts on RHS of && (Kotlin)', { skip: skipWithoutKotlinKit }, () => {
	const kt = translateKotlin(surfaceNarrowFiles);
	assert.ok(kt.includes('(view.parent is Surface) && (view.parent as Surface).getChildrenCount() == 1.0'), `expected (view.parent as Surface).getChildrenCount() in Kotlin:\n${kt}`);
	assert.ok(kt.includes('(view.parent as Surface).custom() == 1.0'), `expected (view.parent as Surface).custom() in Kotlin:\n${kt}`);
	assert.ok(!kt.includes('jsCannotRead("getChildrenCount")'), `must not leave view.parent uncast as ViewBase? in Kotlin:\n${kt}`);
});

test('#102: core property narrowed by instanceof user View subclass casts on RHS of && (Swift)', { skip: skipWithoutSwiftKit }, () => {
	const sw = translateSwift(surfaceNarrowFiles);
	assert.ok(sw.includes('(view.parent is Surface)'), `expected instanceof check in Swift:\n${sw}`);
	assert.ok(sw.includes('(view.parent as! Surface)'), `expected cast to Surface in Swift:\n${sw}`);
});

test('CSS @layer kit regressions: [Symbol()] nullish fallback, lenient && array optionality, and erased library generic array widening', () => {
	const layerFiles = {
		'layer.ts': `
export function childPathOf(layerPath: readonly (string | symbol)[] | undefined, names: string[][]) {
	return [...(layerPath ?? []), ...(names[0] ?? [Symbol()])];
}
`,
	};
	for (const lenient of [false, true]) {
		const kt = translateKotlin(layerFiles, { lenient, withCore: false });
		assert.ok(kt.includes('jsArrayOf<JSSymbol>(jsSymbol(null))'), `expected JSArray<JSSymbol> in Kotlin (lenient=${lenient}):\n${kt}`);
		assert.ok(!kt.includes('jsArrayOf<String>(jsSymbol(null))'), `must not emit jsArrayOf<String>(jsSymbol(null)) in Kotlin (lenient=${lenient}):\n${kt}`);

		const sw = translateSwift(layerFiles, { lenient });
		assert.ok(sw.includes('JSArray<JSSymbol>([jsSymbol(nil)])'), `expected JSArray<JSSymbol> in Swift (lenient=${lenient}):\n${sw}`);
		assert.ok(!sw.includes('JSArray<String>([jsSymbol(nil)])'), `must not emit JSArray<String>([jsSymbol(nil)]) in Swift (lenient=${lenient}):\n${sw}`);
	}

	const libSrc = `
class RuleSet {}
interface AdditionalStylesheet { selectors: RuleSet[]; }
let applicationCssSelectors: RuleSet[] = [];
let applicationAdditionalStylesheets: AdditionalStylesheet[] = [];
function parse(tokens: unknown[]): string[][] | undefined {
	return tokens.length ? [['a']] : undefined;
}
export function parseImport(tokens: unknown[], close: number): string[] | undefined {
	const names = close >= 0 && parse(tokens);
	if (!names || names.length !== 1) return undefined;
	return names[0];
}
function mergeAdditionalCss<T>(base: T[], select: (stylesheet: AdditionalStylesheet) => T[]): T[] {
	const merged = base.slice();
	for (const stylesheet of applicationAdditionalStylesheets) {
		for (const item of select(stylesheet)) merged.push(item);
	}
	return merged;
}
export function getMerged(): RuleSet[] {
	return mergeAdditionalCss(applicationCssSelectors, (stylesheet) => stylesheet.selectors);
}
`;
	const virtual = new Map([['/virtual-lib/style.ts', libSrc]]);
	const prog = createProgram(['/virtual-lib/style.ts'], virtual, 'ios', modulesDir, undefined, [], {}, { strict: false, strictNullChecks: false }, undefined, true);
	const swLib = new SwiftTranslator(prog.checker, new Map(), prog.files, {
		lenient: true,
		library: { moduleName: () => 'M' },
		pluginFiles: new Set(['/virtual-lib/style.ts']),
		properties: collectProperties(prog.checker, prog.files),
	}).module(prog.files[0]).code;
	assert.ok(swLib.includes('-> JSArray<JSArray<String>>? in'), `expected optional JSArray return for lenient && in Swift:\n${swLib}`);
	assert.ok(!swLib.includes(': JSArray<JSArray<String>>()'), `must not return truthy empty array for falsy lenient && in Swift:\n${swLib}`);
	assert.ok(swLib.includes('jsUntypedArray('), `expected jsUntypedArray widening for erased library generic array arg:\n${swLib}`);
	assert.ok(swLib.includes('FunctionCell_AnyOpt_to_JSArray_AnyOpt.adapting('), `expected closure adaptation for erased library generic callback:\n${swLib}`);

	// Library .d.ts counterpart method returning `string | undefined` must stay `String?` at lenient call sites (ActionItemDefinition._getAccessibilityDescription).
	const dtsFiles = new Map([
		['/virtual-lib/item.d.ts', 'declare class ActionItemDef { _getAccessibilityDescription(): string | undefined; }'],
		[
			'/virtual-lib/use.ts',
			`
export function desc(item: ActionItemDef): string | undefined {
	const accessibilityDescription = item._getAccessibilityDescription();
	if (accessibilityDescription) return accessibilityDescription;
	return undefined;
}
`,
		],
	]);
	const dtsProg = createProgram(['/virtual-lib/use.ts'], dtsFiles, 'ios', modulesDir, undefined, ['/virtual-lib/item.d.ts'], {}, { strict: false, strictNullChecks: false }, undefined, true);
	const swDts = new SwiftTranslator(dtsProg.checker, new Map(), dtsProg.files, {
		lenient: true,
		library: {
			moduleName: () => 'M',
			sourceOf: (f) => (f === '/virtual-lib/item.d.ts' ? '/virtual-lib/item.ts' : null),
		},
		pluginFiles: new Set(['/virtual-lib/use.ts']),
		properties: collectProperties(dtsProg.checker, dtsProg.files),
	}).module(dtsProg.files.find((f) => f.fileName === '/virtual-lib/use.ts')!).code;
	assert.ok(swDts.includes('let accessibilityDescription: String? ='), `expected optional String? local for .d.ts counterpart nullable return:\n${swDts}`);
});

test('Swift Promise.then does not treat non-optional Any?-returning callback as optional', () => {
	const src = `
export function run(x: number): Promise<any> {
	function countdown(v: any): any {
		return v;
	}
	return Promise.resolve(x).then(countdown);
}
`;
	const sw = translateSwift({ 'index.ts': src });
	assert.ok(!sw.includes('if let __f = countdown'), `must not optional-bind non-optional callback:\n${sw}`);
});

test('Kotlin AndroidNativeAPI resolves ns:native/android/* global re-exports (NativeScript#11779)', () => {
	const code = translateKotlin(
		{
			'/virtual-test-app/node_modules/@nativescript/types-android/lib/android/android-platform-37.d.ts': `
declare module "ns:native/android/android.util" {
  export class DisplayMetrics { widthPixels: number; heightPixels: number; density: number; }
}
declare module "ns:native/android/android.content.res" {
  import * as ns_util from "ns:native/android/android.util";
  export class Resources { getDisplayMetrics(): ns_util.DisplayMetrics; }
}
declare module "ns:native/android/android.view" {
  import * as ns_res from "ns:native/android/android.content.res";
  export class View { getResources(): ns_res.Resources; }
}
`,
			'/virtual-test-app/node_modules/@nativescript/types-android/lib/android/android-platform-37.globals.d.ts': `
declare namespace android.util {
  const DisplayMetrics: typeof import("ns:native/android/android.util").DisplayMetrics;
  type DisplayMetrics = import("ns:native/android/android.util").DisplayMetrics;
}
declare namespace android.content.res {
  const Resources: typeof import("ns:native/android/android.content.res").Resources;
  type Resources = import("ns:native/android/android.content.res").Resources;
}
declare namespace android.view {
  const View: typeof import("ns:native/android/android.view").View;
  type View = import("ns:native/android/android.view").View;
}
`,
			'metrics.ts': `
export function size(view: android.view.View): number {
  const ViewCls = android.view.View;
  void ViewCls;
  const { widthPixels, heightPixels, density } = view.getResources().getDisplayMetrics();
  return widthPixels + heightPixels + density;
}
`,
		},
		{ withCore: false, native: (t) => new AndroidNativeAPI(t, displayMetricsClasspath() as any) },
	);
	assert.ok(code.includes('view: android.view.View'), `expected native View parameter type:\n${code}`);
	assert.ok(code.includes('val widthPixels: Double = __d_1.widthPixels.toDouble()'), `expected widthPixels.toDouble():\n${code}`);
	assert.ok(!code.includes('jsGet('), `must resolve ns:native/android/* natively without jsGet fallback:\n${code}`);
});

test('Kotlin byKey optional chaining on nullable JSRecord emits ?.get(...) instead of [...]', () => {
	const files = new Map([
		[
			'/virtual-form/form.ts',
			`
interface Control { touched: boolean; }
class Form {
  get formControls(): { [key: string]: Control } {
    return {};
  }
  isTouched(): boolean {
    return !!this.formControls?.birthDate.touched;
  }
}
export function check(f: Form): boolean {
  return f.isTouched();
}
`,
		],
	]);
	const prog = createProgram(['/virtual-form/form.ts'], files, 'android', modulesDir, undefined, [], {}, { strict: false, strictNullChecks: false }, undefined, true);
	const kt = new Translator(prog.checker, new Map(), prog.files, {
		lenientApp: true,
		properties: collectProperties(prog.checker, prog.files),
	}).module(prog.files[0]).code;
	assert.ok(kt.includes('this.formControls?.get("birthDate")'), `expected ?.get("birthDate") for optional-chained JSRecord property read:\n${kt}`);
	assert.ok(!kt.includes('this.formControls["birthDate"]?.let'), `must not emit unguarded [] subscript on optional-chained JSRecord:\n${kt}`);
});

test('Swift Array.prototype.filter with 0-arg literal closure passes padded unused parameter', () => {
	const sw = translateSwift({
		'filter.ts': `
export function empty(): number[] {
  return [11].filter(function() {});
}
`,
	});
	assert.ok(sw.includes(')(__e)'), `expected 0-arg literal callback with 1 padded Swift param to be invoked with (__e):\n${sw}`);
	assert.ok(!sw.includes(')()'), `must not invoke padded 1-param Swift closure with 0 args:\n${sw}`);
});
