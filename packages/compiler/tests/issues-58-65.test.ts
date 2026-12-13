import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { Translator } from '../src/kotlin/translator.ts';
import { Translator as SwiftTranslator } from '../src/swift/translator.ts';
import { CoreKotlin } from '../src/kotlin/core-api.ts';
import { kotlinKitIndex, KIT } from '../src/kotlin/core-index.ts';
import { AndroidNativeAPI } from '../src/kotlin/native/api.ts';
import { KIT_NAMES_ANDROID } from '../src/kotlin/library.ts';
import { KIT_ANDROID } from '../src/driver/paths.ts';
import { programClassName } from '../src/semantics/top-names.ts';
import { readCompileIosOptions, buildCompileArgs } from '../src/cli/runtime.ts';
import { createProgram, nodeModules } from '../src/program/program.ts';
import { collectProperties } from '../src/program/properties.ts';

const modulesDir = nodeModules(import.meta.dirname);
const hasKotlinKit = existsSync(join(KIT_ANDROID, 'generated', 'kotlin'));
const skipWithoutKotlinKit = process.env.NS_REQUIRE_KOTLIN_KIT !== '1' && !hasKotlinKit ? 'requires generated kit-android (npm run kit:android)' : false;

function translateKotlin(files: Record<string, string>, opts: { lenient?: boolean; pluginFiles?: string[]; withCore?: boolean } = {}): { code: string; translator: Translator; program: ts.Program } {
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
		pluginFiles: opts.pluginFiles ?? [],
		lenient: !!opts.lenient,
		lenientApp: !!opts.lenient,
		properties: collectProperties(prog.checker, prog.files),
		core: opts.withCore === false ? undefined : (t) => new CoreKotlin(t),
	});
	const out = prog.files
		.filter((sf) => !sf.isDeclarationFile)
		.map((sf) => translator.module(sf).code)
		.join('\n');
	return { code: out, translator, program: prog.program };
}

test('#58 CLI: readCompileIosOptions reads --for-device from argv/getOptionValue and forwards --device', () => {
	const service = {
		argv: { 'for-device': true, 'team-id': 'TEAM99' },
		getOptionValue(k: string) {
			return k === 'forDevice' ? true : undefined;
		},
	};
	const ctx = {
		args: [],
		params: {},
		options: { exportMethod: 'app-store-connect' },
		injector: { get: (token: unknown) => (token === 'options' ? service : undefined) as any },
		fail: (m: string): never => {
			throw new Error(m);
		},
	};
	const opts = readCompileIosOptions(ctx as any);
	assert.equal(opts.forDevice, true);
	assert.equal(opts.teamId, 'TEAM99');
	const args = buildCompileArgs('ios', { projectDir: '/app', projectName: 'App', platformsDir: '/app/platforms', initializeProjectData() {} }, opts, '/out');
	assert.ok(args.includes('--device'));
	assert.ok(args.includes('--team-id') && args.includes('TEAM99'));
});

test('#60 Windows: AndroidNativeAPI.isNativeDeclaration normalizes backslash pluginTypings', () => {
	const api = new AndroidNativeAPI({} as any, {} as any);
	api.pluginTypings.add('C:\\fake\\plugin\\typings\\android.d.ts');
	const sf = ts.createSourceFile('C:/fake/plugin/typings/android.d.ts', 'declare namespace foo {}', ts.ScriptTarget.ES2020, true);
	assert.equal(api.isNativeDeclaration(sf.statements[0]), true);
});

test('#60 Windows + #65.1: kotlinKitIndex keeps top-level FontWeight separate from CoreTypes.FontWeight', { skip: skipWithoutKotlinKit }, () => {
	const idx = kotlinKitIndex([join(KIT_ANDROID, 'generated/kotlin'), KIT]);
	const fw = idx.get('FontWeight');
	assert.ok(fw, 'top-level FontWeight exists');
	assert.equal(fw.outer, undefined, 'top-level FontWeight is not nested under CoreTypes');
	assert.ok(fw.members.has('parse'), 'top-level FontWeight has parse()');
	const coreFw = idx.get('CoreTypes.FontWeight');
	assert.ok(coreFw, 'CoreTypes.FontWeight exists under qualified key');
	assert.equal(coreFw.outer, 'CoreTypes');
});

test('#61: programClassName disambiguates same-named classes across plugins using target.from', () => {
	const { translator } = translateKotlin({
		'mason/button.ts': 'export class Button { kind = "mason"; }',
		'ui/button.ts': 'export class Button { kind = "ui"; }',
	});
	const masonName = programClassName(translator, 'Button', { name: 'Button', from: '/virtual-test-app/mason/button.ts' });
	const uiName = programClassName(translator, 'Button', { name: 'Button', from: '/virtual-test-app/ui/button.ts' });
	assert.notEqual(masonName, uiName, 'two plugin Button classes resolve to distinct Kotlin names');
	assert.ok(masonName.includes('Button') && uiName.includes('Button'));
});

test('#62: new DataView(buf, offset, length) preserves null for optional Double? and Any? args', () => {
	const { code } = translateKotlin({
		'dv.ts': `
export function makeView(buf: ArrayBuffer, offset?: number, length?: number) {
  return new DataView(buf, offset, length);
}
export function makeViewAny(buf: ArrayBuffer, offset: any, length: any) {
  return new DataView(buf, offset, length);
}
`,
	});
	assert.ok(code.includes('JSDataView(buf, offset, length)'), `expected nullable Double? preserved, got:\n${code}`);
	assert.ok(code.includes('offset?.let { jsToNumber(it) }'), `expected null-safe Any? conversion, got:\n${code}`);
});

test('#63: KIT_NAMES_ANDROID does not alias ViewBase to View', () => {
	assert.equal(Object.hasOwn(KIT_NAMES_ANDROID, 'ViewBase'), false);
	const { code } = translateKotlin({
		'vb.ts': `
import { ViewBase } from '@nativescript/core';
export function unwrap(ref: WeakRef<ViewBase>) {
  return ref.get();
}
`,
	});
	assert.ok(code.includes('JSWeakRef<ViewBase>'), `expected ViewBase (not View), got:\n${code}`);
});

test('#64: implicit undefined return in Double/Boolean function returns Double.NaN/false instead of throwing', () => {
	const { code } = translateKotlin(
		{
			'grav.ts': `
export function getVerticalGravity(value: 'top' | 'middle' | 'bottom') {
  switch (value) {
    case 'top': return 48;
    case 'middle': return 16;
    case 'bottom': return 80;
  }
}
export function isFlag(value: 'yes' | 'no') {
  switch (value) {
    case 'yes': return true;
    case 'no': return false;
  }
}
`,
		},
		{ lenient: true },
	);
	assert.ok(code.includes('return Double.NaN'), `expected Double.NaN fallback, got:\n${code}`);
	assert.ok(code.includes('return false'), `expected false fallback, got:\n${code}`);
	assert.ok(!code.includes('no value returned where the declared type needs one'), `should not throw JSTypeError, got:\n${code}`);
});

test('#65.1-7: FontWeight.parse, aliased core ValueModule, optional static kit call, bare require, narrowed never, x || null', { skip: skipWithoutKotlinKit }, () => {
	const { code } = translateKotlin(
		{
			'cases.ts': `
import { Color, knownFolders } from '@nativescript/core';
import { FontWeight } from '@nativescript/core/ui/styling/font-common';
import { layout as coreLayout } from '@nativescript/core/utils';

declare function require(id: string): any;

export function f1(v: any) { return FontWeight.parse(v); }
export function f2() { return { ...coreLayout }; }
export function f3() { return knownFolders.currentApp?.().path; }
export function f4() { return require('@nativescript-community/text'); }
export function f5(value: Color) {
  const c = value instanceof Color ? value.android : value;
  return c;
}
export function f6(x: string): string { return x || null; }
`,
		},
		{ lenient: true },
	);
	assert.ok(code.includes('FontWeight.parse(') && !code.includes('CoreTypes.FontWeight.parse('), `f1 FontWeight.parse failed:\n${code}`);
	assert.ok(code.includes('org.nativescript.kit.layout') && !code.includes('coreLayout'), `f2 aliased ValueModule failed:\n${code}`);
	assert.ok(!code.includes('.currentApp?.invoke('), `f3 optional static kit call failed:\n${code}`);
	assert.ok(code.includes('jsRequire("@nativescript-community/text")'), `f4 bare require failed:\n${code}`);
	assert.ok(!/else\s+value\)/.test(code), `f5 narrowed never failed:\n${code}`);
	assert.ok(/fun f6\([^)]*\): String\?/.test(code), `f6 x || null return type failed:\n${code}`);
});

test('#65.8-9: computed [prop.setNative] override/call alignment and plugin toJSON/valueOf kept', { skip: skipWithoutKotlinKit }, () => {
	const { code } = translateKotlin(
		{
			'plugin.ts': `
import { Color, Property, View } from '@nativescript/core';

export const tintProperty = new Property<BaseView, Color>({ name: 'tint' });

export class BaseView extends View {
  [tintProperty.setNative](value: Color) {
    void value;
  }
  toJSON() {
    return { ok: true };
  }
  valueOf() {
    return 42;
  }
}

export class SubView extends BaseView {
  [tintProperty.setNative](value: any) {
    void value;
  }
  reset() {
    this[tintProperty.setNative](null);
  }
}

export function callReset(v: SubView) {
  v.reset();
}
`,
		},
		{ lenient: true, pluginFiles: ['/virtual-test-app/plugin.ts'] },
	);
	assert.ok(code.includes('override fun __setNative_tint(value: Color?)'), `setNative override alignment failed:\n${code}`);
	assert.ok(code.includes('this.__setNative_tint(null)'), `setNative call arg coercion failed:\n${code}`);
	assert.ok(code.includes('open fun toJSON(') || code.includes('fun toJSON('), `plugin toJSON was pruned:\n${code}`);
	assert.ok(code.includes('open fun valueOf(') || code.includes('fun valueOf('), `plugin valueOf was pruned:\n${code}`);
});

test('#65.10-11: non-Android windows.d.ts ambient & dropped Kotlin base does not emit override', () => {
	const { code } = translateKotlin(
		{
			'windows.d.ts': `
declare namespace NativeScript {
  class MasonView {
    id: number;
  }
}
`,
			'use.ts': `
export function winCheck(): NativeScript.MasonView | null {
  return typeof NativeScript !== 'undefined' ? null : null;
}
declare class ExternalEvent {
  type: string;
  preventDefault(): void;
}
export class MyPointerEvent extends ExternalEvent {
  type = 'pointer';
  preventDefault() {}
}
`,
		},
		{ lenient: true },
	);
	assert.ok(code.includes('fun winCheck(): Any?'), `windows.d.ts type should be Any?:\n${code}`);
	assert.ok(!code.includes('override fun preventDefault'), `dropped base should not mark override:\n${code}`);
});

test('mixed-primitive && inside || null emits typed if/else instead of jsAnd<Comparable<Boolean & String>>', () => {
	const { code } = translateKotlin(
		{
			'mixed.ts': `
declare const SDK_VERSION: number;
declare function getName(): string;
declare function getAcc(): string;
export function f() {
  const oldClassName = getName() || (SDK_VERSION >= 28 && getAcc()) || null;
  return oldClassName;
}
export function g(currentScopeTag: string, tag?: string | number) {
  const m = new Map<string | number, string>();
  const tagScope = currentScopeTag || (tag && m.has(tag) && m.get(tag)) || null;
  return tagScope;
}
`,
		},
		{ lenient: true },
	);
	assert.ok(!code.includes('jsAnd('), `should not emit jsAnd for Boolean && String:\n${code}`);
	assert.ok(code.includes('val oldClassName: String? = jsOr('), `expected String? initializer with jsOr:\n${code}`);
	assert.ok(code.includes('val tagScope: String? = jsOr('), `expected tagScope String? initializer with jsOr:\n${code}`);
	assert.ok(code.includes('else ""'), `expected String zero fallback on falsy &&:\n${code}`);
	assert.ok(code.includes('{ null }'), `expected null fallback on || null:\n${code}`);
});

test('Swift lenient/library optional array indexing keeps ?.element on optional-held arrays', () => {
	const files = new Map([
		[
			'/virtual-swift/arr.ts',
			`
export class Item {}
export function getItems(): Item[] { return []; }
export function fromParam(value: Item[]) { return value?.[0]; }
export function fromLocal() { const items = getItems(); return items?.[0]; }
export function fromCall() { return getItems()?.[0]; }
export function fromSlice() { const xs = [1, 2]; return xs.slice(0)?.[0]; }
export function fromPresent() { const xs = [1, 2]; return xs?.[0]; }
`,
		],
	]);
	const prog = createProgram(['/virtual-swift/arr.ts'], files, 'ios', modulesDir, undefined, [], {}, { strict: false, strictNullChecks: false }, undefined, true);
	const tr = new SwiftTranslator(prog.checker, new Map(), prog.files, {
		pluginFiles: prog.files.map((f) => f.fileName),
		lenient: true,
		library: { identities: new Set(), counterpart: () => null, moduleName: () => 'M', internalTypes: new Set(), resultShapes: new Map() },
	});
	const code = tr.module(prog.files[0]).code;
	assert.ok(code.includes('value?.element(0)'), `expected value?.element(0):\n${code}`);
	assert.ok(code.includes('items?.element(0)'), `expected items?.element(0):\n${code}`);
	assert.ok(code.includes('jsImplicit(M.getItems())?.element(0)'), `expected jsImplicit(M.getItems())?.element(0):\n${code}`);
	assert.ok(code.includes('jsImplicit(xs.slice(0))?.element(0)'), `expected jsImplicit(xs.slice(0))?.element(0):\n${code}`);
	assert.ok(code.includes('xs.element(0)'), `expected non-optional xs.element(0):\n${code}`);
});

test('Kotlin kit index distinguishes val vs var on ViewBase.android', { skip: skipWithoutKotlinKit }, () => {
	const idx = kotlinKitIndex([join(KIT_ANDROID, 'generated/kotlin'), KIT]);
	const androidProp = idx.get('ViewBase')?.members.get('android')?.[0];
	assert.ok(androidProp, 'ViewBase.android exists');
	assert.notEqual(androidProp.mutable, true, 'ViewBase.android is read-only val');
});

test('dynamic any[arr[i].setNative] uses jsCallMethod', () => {
	const { code } = translateKotlin(
		{
			'dyn.ts': `
export function applyProp(view: any, group: { physical: { setNative: symbol }[] }, slot: number, val: any) {
  view[group.physical[slot].setNative](val);
}
`,
		},
		{ lenient: true },
	);
	assert.ok(!code.includes('__setNative_group_physical_slot_'), `should not emit static __setNative_ on any receiver:\n${code}`);
	assert.ok(code.includes('jsCallMethod('), `expected jsCallMethod dispatch:\n${code}`);
});

test('Swift unwraps narrowed optional shorthand properties and (param as never)[key]', () => {
	const files = new Map([
		[
			'/virtual-swift/narrow.ts',
			`
export function f(title: string | undefined) {
  return { ...(title ? { title } : {}), a: 1 };
}
export function g(corner: [number, number] | undefined, circle: number | undefined) {
  return { ...(corner && { corner }), ...(circle != null && { circle }), a: 1 };
}
export class Style { color = ''; }
export function readNever(style: Style | undefined, key: string) {
  return (style as never)[key];
}
`,
		],
	]);
	const prog = createProgram(['/virtual-swift/narrow.ts'], files, 'ios', modulesDir, undefined, [], {}, { strict: true });
	const tr = new SwiftTranslator(prog.checker, new Map(), prog.files, { lenient: true });
	const code = tr.module(prog.files[0]).code;
	assert.ok(code.includes('title: title!'), `expected unwrapped title!:\n${code}`);
	assert.ok(code.includes('corner: corner!'), `expected unwrapped corner!:\n${code}`);
	assert.ok(code.includes('circle: circle!'), `expected unwrapped circle!:\n${code}`);
	assert.ok(code.includes('style![jsKey: key]'), `expected unwrapped style![jsKey: key]:\n${code}`);
});
