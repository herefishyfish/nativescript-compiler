import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Translator } from '../src/kotlin/translator.ts';
import { Translator as SwiftTranslator } from '../src/swift/translator.ts';
import { CoreKotlin } from '../src/kotlin/core-api.ts';
import { AndroidNativeAPI } from '../src/kotlin/native/api.ts';
import { ACC_PUBLIC, ACC_STATIC, ACC_FINAL, type JavaClass, type JavaMember } from '../src/kotlin/native/classfiles.ts';
import { KIT_ANDROID, KIT_APPLE_SOURCES } from '../src/driver/paths.ts';
import { createProgram, nodeModules } from '../src/program/program.ts';
import { collectProperties } from '../src/program/properties.ts';

const modulesDir = nodeModules(import.meta.dirname);
const hasKotlinKit = existsSync(join(KIT_ANDROID, 'generated', 'kotlin'));
const hasSwiftKit = existsSync(join(KIT_APPLE_SOURCES, 'Core', 'kit-index.json'));
const skipWithoutKotlinKit = process.env.NS_REQUIRE_KOTLIN_KIT !== '1' && !hasKotlinKit ? 'requires generated kit-android (npm run kit:android)' : false;
const skipWithoutSwiftKit = process.env.NS_REQUIRE_SWIFT_KIT !== '1' && !hasSwiftKit ? 'requires generated kit-apple (npm run kit)' : false;

function translateKotlin(files: Record<string, string>, opts: { lenient?: boolean; withCore?: boolean } = {}): string {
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
	});
	const seen = new Set<string>();
	return prog.files
		.filter((sf) => !sf.isDeclarationFile && !seen.has(sf.fileName) && (seen.add(sf.fileName), true))
		.map((sf) => translator.module(sf).code)
		.join('\n');
}

function translateSwift(files: Record<string, string>, opts: { lenient?: boolean; withCore?: boolean } = {}): string {
	const root = '/virtual-swift-app';
	const virtual = new Map<string, string>();
	const roots: string[] = [];
	for (const [rel, text] of Object.entries(files)) {
		const abs = rel.startsWith('/') ? rel : `${root}/${rel}`;
		virtual.set(abs, text);
		if (!abs.endsWith('.d.ts')) roots.push(abs);
	}
	const decls = [...virtual.keys()].filter((k) => k.endsWith('.d.ts'));
	const prog = createProgram(roots, virtual, 'ios', modulesDir, undefined, decls, {}, opts.lenient ? { strict: false, strictNullChecks: false } : {}, undefined, opts.lenient);
	const translator = new SwiftTranslator(prog.checker, new Map(), prog.files, {
		lenientApp: !!opts.lenient,
		properties: collectProperties(prog.checker, prog.files),
	});
	const seen = new Set<string>();
	return prog.files
		.filter((sf) => !sf.isDeclarationFile && !seen.has(sf.fileName) && (seen.add(sf.fileName), true))
		.map((sf) => translator.module(sf).code)
		.join('\n');
}

test('#78: plain object literal passed to Record<K, V> emits a single JSRecord without double-copy', () => {
	const code = translateKotlin({
		'rec.ts': `
export function h(props?: Record<string, unknown> | null) {
  return props;
}
export function make(height: number) {
  return h({ className: 'tile', height });
}
`,
	});
	assert.ok(code.includes('JSRecord<Any?>(listOf(Pair("className", "tile"), Pair("height", height)))'), `expected single JSRecord literal:\n${code}`);
	assert.ok(!code.includes('__s.jsKeys.map'), `must not double-copy literal into a second JSRecord:\n${code}`);
});

const cssTypeFiles = {
	'box.ts': `
import { CSSType, View } from '@nativescript/core';

@CSSType('MyBox')
export class MyBox extends View {}

export class PlainCard extends View {}
`,
};

test('#79: @CSSType emits lowercase cssType on Kotlin', { skip: skipWithoutKotlinKit }, () => {
	const kt = translateKotlin(cssTypeFiles);
	assert.ok(kt.includes('override var cssType: String\n        get() = "mybox"'), `expected lowercase "mybox" in Kotlin:\n${kt}`);
	assert.ok(!kt.includes('override var cssType: String\n        get() = "MyBox"'), `must not emit mixed-case "MyBox" for cssType in Kotlin:\n${kt}`);
	assert.ok(kt.includes('?.lowercase() ?: super.cssType'), `expected lowercasing fallback for undecorated View subclass in Kotlin:\n${kt}`);
});

test('#79: @CSSType emits lowercase cssType on Swift', { skip: skipWithoutSwiftKit }, () => {
	const sw = translateSwift(cssTypeFiles);
	assert.ok(sw.includes('override var cssType: String { get { "mybox" } set {} }'), `expected lowercase "mybox" in Swift:\n${sw}`);
	assert.ok(sw.includes('override var cssType: String { get { "plaincard" } set {} }'), `expected lowercase "plaincard" in Swift:\n${sw}`);
	assert.ok(!sw.includes('override var cssType: String { get { "MyBox" }'), `must not emit mixed-case "MyBox" in Swift:\n${sw}`);
});

const scriptValueFiles = {
	'lv.ts': `
import { ListView } from '@nativescript/core';

interface Item { kind: string; }

export function setup(lv: ListView) {
  lv.itemTemplateSelector = (item: Item) => item.kind;
  lv.itemTemplateSelector = function (item: Item) { return item.kind; };
  lv.bindingContext = () => { const x = 1; void x; };
}
`,
};

test('#80: scriptValue preserves return values on non-void inline callbacks while void callbacks return null (Kotlin)', { skip: skipWithoutKotlinKit }, () => {
	const kt = translateKotlin(scriptValueFiles);
	const selectorLines = kt.split('\n').filter((l) => l.includes('lv.itemTemplateSelector ='));
	assert.equal(selectorLines.length, 2, `expected two itemTemplateSelector assignments:\n${kt}`);
	for (const line of selectorLines) {
		assert.ok(!line.includes('; null }'), `non-void itemTemplateSelector must not discard return value:\n${line}`);
	}
	assert.ok(kt.includes('; null }'), `void callback in scriptValue should still return null:\n${kt}`);
});

test('#80: scriptValue preserves return values on non-void inline callbacks while void callbacks return nil (Swift)', { skip: skipWithoutSwiftKit }, () => {
	const sw = translateSwift(scriptValueFiles);
	const swSelectorLines = sw.split('\n').filter((l) => l.includes('lv.itemTemplateSelector ='));
	assert.equal(swSelectorLines.length, 2, `expected two itemTemplateSelector assignments in Swift:\n${sw}`);
	for (const line of swSelectorLines) {
		assert.ok(!line.includes('return nil'), `non-void itemTemplateSelector must not discard return value in Swift:\n${line}`);
		assert.ok(line.includes('return try '), `expected return of callback result in Swift:\n${line}`);
	}
	assert.ok(sw.includes('; return nil } as JSFunction'), `void callback in Swift scriptValue should still return nil:\n${sw}`);
});

test('#81: Kotlin native kotlinProperty resolves @JvmStatic properties on Kotlin object singletons', () => {
	const appFonts: JavaClass = {
		name: 'org/example/AppFonts',
		superName: 'java/lang/Object',
		interfaces: [],
		access: ACC_PUBLIC | ACC_FINAL,
		kotlin: true,
		kotlinStrings: new Set(['fontsDirectory', 'getFontsDirectory$annotations', 'setCustom', 'getInstance']),
		fields: [
			{ owner: 'org/example/AppFonts', name: 'INSTANCE', descriptor: 'Lorg/example/AppFonts;', access: ACC_PUBLIC | ACC_STATIC | ACC_FINAL },
			{ owner: 'org/example/AppFonts', name: 'fontsDirectory', descriptor: 'Ljava/lang/String;', access: ACC_STATIC },
		],
		methods: [
			{ owner: 'org/example/AppFonts', name: 'getFontsDirectory', descriptor: '()Ljava/lang/String;', access: ACC_PUBLIC | ACC_STATIC | ACC_FINAL },
			{ owner: 'org/example/AppFonts', name: 'setFontsDirectory', descriptor: '(Ljava/lang/String;)V', access: ACC_PUBLIC | ACC_STATIC | ACC_FINAL },
			{ owner: 'org/example/AppFonts', name: 'setCustom', descriptor: '(Ljava/lang/String;)V', access: ACC_PUBLIC | ACC_STATIC | ACC_FINAL },
			{ owner: 'org/example/AppFonts', name: 'getInstance', descriptor: '()Lorg/example/AppFonts;', access: ACC_PUBLIC | ACC_STATIC | ACC_FINAL },
		],
	};
	const classes = new Map<string, JavaClass>([[appFonts.name, appFonts]]);
	const fakeClasspath = { get: (n: string) => classes.get(n), supertypes: (n: string) => (classes.has(n) ? [classes.get(n)!] : []) };
	const api = new AndroidNativeAPI({} as any, fakeClasspath as any);
	const callOf = (m: JavaMember, params: string[], ret: string) => ({ m, params, ret, varargs: false });

	assert.equal(api.kotlinProperty(callOf(appFonts.methods[1], ['Ljava/lang/String;'], 'V')), 'fontsDirectory');
	assert.equal(api.kotlinProperty(callOf(appFonts.methods[0], [], 'Ljava/lang/String;')), 'fontsDirectory');
	// Setter-only function without a getter must remain a method call.
	assert.equal(api.kotlinProperty(callOf(appFonts.methods[2], ['Ljava/lang/String;'], 'V')), null);
	// @JvmStatic fun getInstance() without $annotations or setter must remain a method call.
	assert.equal(api.kotlinProperty(callOf(appFonts.methods[3], [], 'Lorg/example/AppFonts;')), null);
});

test('#82: Kotlin emits explicit type arguments when calling generic function/method with unconstrained type params', () => {
	const code = translateKotlin({
		'factory.ts': `
export class Tile { label = ''; }

export function h<T extends object>(
  Ctor: new () => T,
  props?: Record<string, unknown> | null,
): T {
  const v = new Ctor();
  if (props) for (const k in props) (v as any)[k] = props[k];
  return v;
}

export class Factory {
  make<T extends object>(Ctor: new () => T): T {
    return new Ctor();
  }
}

export function makeBars(bars: number[], f: Factory): Tile[] {
  const one = f.make(Tile);
  void one;
  return bars.map((height) => h(Tile, { label: String(height) }));
}
`,
	});
	assert.ok(code.includes('h<Tile>('), `expected explicit type argument h<Tile>(...):\n${code}`);
	assert.ok(code.includes('f.make<Tile>('), `expected explicit type argument f.make<Tile>(...):\n${code}`);
});

test('#83: Kotlin emits @JvmOverloads on constructors with default parameters', () => {
	const code = translateKotlin({
		'ctors.ts': `
export class Text {
  constructor(public type: number = 0, public label: string = '') {}
}
export class SubText extends Text {}
export class Plain {
  constructor(public x: number) {}
}
`,
	});
	assert.ok(code.includes('@JvmOverloads constructor(type: Double = 0.0, label: String = "")'), `expected @JvmOverloads on Text:\n${code}`);
	assert.ok(code.includes('@JvmOverloads constructor(type: Double = 0.0, label: String = "") : super(type, label)'), `expected @JvmOverloads on SubText:\n${code}`);
	assert.ok(!code.includes('@JvmOverloads constructor(x: Double)'), `Plain has no defaults and should not emit @JvmOverloads:\n${code}`);
});

test('Swift lenientApp optional-chain property access inside || null does not force-unwrap', () => {
	const code = translateSwift(
		{
			'opt.ts': `
export class Ctrl { id = 1; }
export class Win { root: Ctrl; }
export function getRoot(w: Win | null): Ctrl | null {
  return w?.root || null;
}
`,
		},
		{ lenient: true, withCore: false },
	);
	assert.ok(!code.includes('root)!'), `must not force-unwrap optional-chain property in lenientApp:\n${code}`);
});
