import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { Translator as KotlinTranslator } from '../src/kotlin/translator.ts';
import { CoreKotlin } from '../src/kotlin/core-api.ts';
import { KIT_ANDROID } from '../src/driver/paths.ts';
import { createProgram, nodeModules } from '../src/program/program.ts';
import { collectProperties } from '../src/program/properties.ts';

const modulesDir = nodeModules(import.meta.dirname);
const repoRoot = resolve(import.meta.dirname, '../../..');
const hasKotlinKit = existsSync(join(KIT_ANDROID, 'generated', 'kotlin'));
const skipWithoutKotlinKit = process.env.NS_REQUIRE_KOTLIN_KIT !== '1' && !hasKotlinKit ? 'requires generated kit-android (npm run kit:android)' : false;

function translateKotlin(
	files: Record<string, string>,
	opts: { lenient?: boolean; lenientApp?: boolean; pluginFiles?: string[]; withCore?: boolean } = {},
): { code: string; translator: KotlinTranslator; program: ts.Program } {
	const root = '/virtual-android-qual';
	const virtual = new Map<string, string>();
	const roots: string[] = [];
	for (const [rel, text] of Object.entries(files)) {
		const abs = rel.startsWith('/') ? rel : `${root}/${rel}`;
		virtual.set(abs, text);
		if (!abs.endsWith('.d.ts')) roots.push(abs);
	}
	const decls = [...virtual.keys()].filter((k) => k.endsWith('.d.ts'));
	const nonStrict = !!(opts.lenient || opts.lenientApp);
	const prog = createProgram(roots, virtual, 'android', modulesDir, undefined, decls, {}, nonStrict ? { strict: false, strictNullChecks: false } : { strict: true }, undefined, nonStrict);
	const uniqueFiles = [...new Set(prog.files)];
	const translator = new KotlinTranslator(prog.checker, new Map(), uniqueFiles, {
		pluginFiles: opts.pluginFiles ?? [],
		lenient: !!opts.lenient,
		lenientApp: !!opts.lenientApp,
		core: opts.withCore ? (t) => new CoreKotlin(t) : undefined,
		properties: collectProperties(prog.checker, uniqueFiles),
	});
	const out = uniqueFiles
		.filter((sf) => !sf.isDeclarationFile)
		.map((sf) => translator.module(sf).code)
		.join('\n');
	const shapes = translator.shapesCode();
	return { code: `${out}\n${shapes}`, translator, program: prog.program };
}

test('JSON.parse over call with null default coalesces to "null" instead of ""', { skip: skipWithoutKotlinKit }, () => {
	const { code } = translateKotlin(
		{
			'settings.ts': `
import { ApplicationSettings } from '@nativescript/core';
export function readUser(): any {
  return JSON.parse(ApplicationSettings.getString('relatedUser', null));
}
`,
		},
		{ lenientApp: true, withCore: true },
	);
	assert.ok(code.includes('?: "null"'), `expected null-default JSON.parse to coalesce to "null":\n${code}`);
	assert.ok(!code.includes('?: ""'), `must not coalesce null-default JSON.parse argument to empty string:\n${code}`);
});

test('optional-chained nullable local never emits (x ?: jsObjectRequired())?.member', () => {
	const { code } = translateKotlin(
		{
			'ctx.ts': `
export interface AppCtx { getApplicationContext(): AppCtx | null; }
export function resolveCtx(a: AppCtx | null, b: AppCtx | null): AppCtx | null {
  const ctx = a || b;
  return ctx?.getApplicationContext() ?? ctx ?? null;
}
`,
		},
		{ lenientApp: true },
	);
	assert.ok(!code.includes('jsObjectRequired())?.'), `must not wrap optional-chain receiver in jsObjectRequired():\n${code}`);
	assert.ok(!code.includes('(ctx ?: jsObjectRequired())'), `must not assert nullable optional-chain receiver ctx:\n${code}`);
});

test('nested kit class name (RegionPart.Child) does not shadow app interface in isShapeType', () => {
	const { code } = translateKotlin(
		{
			'child.ts': `
export interface Child { childID: string; firstName: string; }
export function loadChild(raw: string): Child {
  return JSON.parse(raw);
}
`,
		},
		{ lenientApp: true, withCore: true },
	);
	assert.ok(code.includes('Child.fromJS(') || code.includes('Child.jsView('), `expected Child.fromJS / Child.jsView instead of unchecked cast:\n${code}`);
	assert.ok(!code.includes('jsUnchecked<Child>'), `must not emit jsUnchecked<Child> when Child is only nested in kit:\n${code}`);
});

test('higher-order function crossing Any? adapts function parameter return values and avoids spurious CHECKCAST', () => {
	const { code, translator } = translateKotlin(
		{
			'store.ts': `
export interface AppState { count: number; }
export type Reducer<S> = (state: S | undefined, action: any) => S;
export type MetaReducer<S> = (reducer: Reducer<S>) => Reducer<S>;
export function readMeta(raw: any): MetaReducer<AppState> {
  return raw;
}
`,
		},
		{ lenientApp: true },
	);
	// Parameter reducer inside readMeta converts its return value via AppState.jsView / AppState.fromJS
	assert.ok(code.includes('AppState.jsView(') || code.includes('AppState.fromJS('), `expected AppState boundary conversion for higher-order reducer:\n${code}`);
	// Adapting typed Reducer<AppState> into Reducer<any> via convert() avoids CHECKCAST AppState on return
	const adapted = translator.convert('r', '(AppState?, Any?) -> AppState', '(Any?, Any?) -> Any?');
	assert.ok(adapted.includes('jsUnchecked<(AppState?, Any?) -> Any?>(__f)'), `expected jsUnchecked cast to Any?-returning function when adapting to untyped return:\n${adapted}`);
});

test('as const 2- and 3-element tuple asserted to readonly array converts to JSArray instead of jsAs', () => {
	const { code } = translateKotlin(
		{
			'survey.ts': `
const PARENT_IDS = ['q1', 'q2', 'q3'] as const;
const CHILD_IDS = ['c1', 'c2'] as const;
export function isParent(id: string): boolean {
  return (PARENT_IDS as readonly string[]).includes(id);
}
export function isChild(id: string): boolean {
  return (CHILD_IDS as readonly string[]).includes(id);
}
`,
		},
		{ lenientApp: true },
	);
	assert.ok(!code.includes('jsAs<JSArray<String>>(PARENT_IDS)'), `must not jsAs<JSArray> a Triple:\n${code}`);
	assert.ok(!code.includes('jsAs<JSArray<String>>(CHILD_IDS)'), `must not jsAs<JSArray> a Pair:\n${code}`);
	assert.ok(code.includes('__t.first, __t.second, __t.third'), `expected Triple -> jsArrayOf conversion:\n${code}`);
	assert.ok(code.includes('__t.first, __t.second)'), `expected Pair -> jsArrayOf conversion:\n${code}`);
});

test('lenientApp does not emit throwing jsRequired on uninitialized primitive/enum field assignments', () => {
	const { code } = translateKotlin(
		{
			'auth.ts': `
export enum Progress { START = 1, DONE = 2 }
export class Auth {
  private progress: Progress;
  setProgress(p?: Progress) {
    this.progress = p;
  }
}
`,
		},
		{ lenientApp: true },
	);
	assert.ok(!code.includes('jsRequired('), `must not throw jsRequired in lenientApp:\n${code}`);
});

test('case-insensitive top-level class names and object shapes avoid macOS .class collisions', () => {
	const { code } = translateKotlin(
		{
			'a/Observable.ts': `export class Observable { a = 1; }`,
			'b/observable.ts': `export class Observable { b = 2; }`,
			'shapes.ts': `
export function f(): { Today: number } { return { Today: 1 }; }
export function g(): { today: number } { return { today: 2 }; }
`,
		},
		{ lenientApp: true },
	);
	const classNames = [...code.matchAll(/^open class (\w+)|^class (\w+)/gm)].map((m) => m[1] ?? m[2]);
	const lower = new Set<string>();
	for (const name of classNames) {
		const lc = name.toLowerCase();
		assert.ok(!lower.has(lc), `case-insensitive Kotlin class collision for ${name} among [${classNames.join(', ')}]`);
		lower.add(lc);
	}
});

test('Android kit runtime preserves JS globals, non-callable falsiness, Object.prototype.constructor, Unit in jsRecordOrNull, and nested outlets', () => {
	const realm = readFileSync(resolve(repoRoot, 'packages/compiler/kit-android/src/main/kotlin/org/nativescript/kit/runtime/Realm.kt'), 'utf8');
	assert.ok(realm.includes('it["androidx"] = JSJavaPackage("androidx")'), 'JSRealm.global must expose androidx');
	assert.ok(realm.includes('it["zonedCallback"] ='), 'JSRealm.global must expose zonedCallback');

	const dynamic = readFileSync(resolve(repoRoot, 'packages/compiler/kit-android/src/main/kotlin/org/nativescript/kit/runtime/Dynamic.kt'), 'utf8');
	const values = readFileSync(resolve(repoRoot, 'packages/compiler/kit-android/src/main/kotlin/org/nativescript/kit/runtime/Values.kt'), 'utf8');
	assert.ok(dynamic.includes('interface JSNonCallable'), 'Dynamic.kt must preserve falsy non-callables');
	assert.ok(values.includes('is JSNonCallable -> jsTruthy(value.original)'), 'jsTruthy must unwrap JSNonCallable');
	assert.ok(values.includes('target !is JSExpando'), 'JSDynamic JSPrototypes fallback must skip JSExpando subclasses');
	assert.ok(values.includes('put("name", "Object")'), 'jsObjectBuiltin must expose name "Object"');

	const prototypes = readFileSync(resolve(repoRoot, 'packages/compiler/kit-android/src/main/kotlin/org/nativescript/kit/runtime/Prototypes.kt'), 'utf8');
	assert.ok(prototypes.includes('p["constructor"] = cls'), 'JSPrototypes.of must attach non-enumerable constructor');
	assert.ok(prototypes.includes('if (key == "constructor" && !table.containsKey(cls) && !declared.containsKey(cls))'), 'JSPrototypes.value must return the concrete class for constructor before walking to a decorated superclass prototype');

	const kotlinKitGen = readFileSync(resolve(repoRoot, 'packages/compiler/src/kotlin/kit-gen.ts'), 'utf8');
	assert.ok(kotlinKitGen.includes('patchAndroidApplicationAccessibility'), 'Kotlin kit-gen must guard non-View ViewBase children in backfillAccessibilityForLoadedViews');
	assert.ok(kotlinKitGen.includes('if (view is View)'), 'Kotlin kit-gen backfillAccessibilityForLoadedViews patch must check view is View');

	const swiftKitGen = readFileSync(resolve(repoRoot, 'packages/compiler/src/swift/kit-gen.ts'), 'utf8');
	assert.ok(swiftKitGen.includes('if let __view = view as? View'), 'Swift kit-gen must guard non-View ViewBase children in backfillAccessibilityForLoadedViews');

	const collections = readFileSync(resolve(repoRoot, 'packages/compiler/kit-android/src/main/kotlin/org/nativescript/kit/runtime/Collections.kt'), 'utf8');
	assert.ok(collections.includes('null, Unit, JSNull -> null'), 'jsRecordOrNull must treat Unit as undefined/null');

	const router = readFileSync(resolve(repoRoot, 'packages/angular/kit-android/fromcore/AngularRouter.kt'), 'utf8');
	assert.ok(router.includes('buildingOutlets'), 'AngularRouter.kt must support nested primary page-router-outlets');
	assert.ok(router.includes('it.routeConfig = JSObject("path" to'), 'AngularRouter.kt must populate ActivatedRoute.routeConfig');
});
