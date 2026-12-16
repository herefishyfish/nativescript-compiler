import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { Translator as SwiftTranslator } from '../src/swift/translator.ts';
import { createProgram, nodeModules } from '../src/program/program.ts';
import { collectProperties } from '../src/program/properties.ts';
import { SourceLines } from '../src/program/source-lines.ts';
import { scopedImports, usedImports, type ModuleTypes } from '../src/plugins/native-ios.ts';
import { definedNamesOf } from '../src/semantics/shape-defined-keys.ts';

const modulesDir = nodeModules(import.meta.dirname);

function translateSwift(
	files: Record<string, string>,
	opts: { lenient?: boolean; lenientApp?: boolean; pluginFiles?: string[] } = {},
): { code: string; translator: SwiftTranslator; program: ts.Program } {
	const root = '/virtual-ios-qual';
	const virtual = new Map<string, string>();
	const roots: string[] = [];
	for (const [rel, text] of Object.entries(files)) {
		const abs = rel.startsWith('/') ? rel : `${root}/${rel}`;
		virtual.set(abs, text);
		if (!abs.endsWith('.d.ts')) roots.push(abs);
	}
	const decls = [...virtual.keys()].filter((k) => k.endsWith('.d.ts'));
	const nonStrict = !!(opts.lenient || opts.lenientApp);
	const prog = createProgram(roots, virtual, 'ios', modulesDir, undefined, decls, {}, nonStrict ? { strict: false, strictNullChecks: false } : { strict: true }, undefined, nonStrict);
	const translator = new SwiftTranslator(prog.checker, new Map(), prog.files, {
		pluginFiles: opts.pluginFiles ?? [],
		lenient: !!opts.lenient,
		lenientApp: !!opts.lenientApp,
		properties: collectProperties(prog.checker, prog.files),
	});
	const out = prog.files
		.filter((sf) => !sf.isDeclarationFile)
		.map((sf) => translator.module(sf).code)
		.join('\n');
	return { code: out, translator, program: prog.program };
}

test('instanceof on untyped globals / native Apple classes never folds to constant true', () => {
	const { code } = translateSwift(
		{
			'socket.ts': `
declare var NSNull: any;
declare var NSArray: any;
declare var NSDictionary: any;
export function deserialize(data: any): any {
  if (data instanceof NSNull) return null;
  if (data instanceof NSArray) return [];
  if (data instanceof NSDictionary) return {};
  return data;
}
export function isDyn(x: any, ctor: any): boolean {
  return x instanceof ctor;
}
`,
		},
		{ lenient: true },
	);
	if (process.platform === 'darwin') {
		assert.ok(code.includes('is NSNull'), `expected NSNull type check:\n${code}`);
		assert.ok(code.includes('is NSArray'), `expected NSArray type check (must not be dead-code eliminated):\n${code}`);
		assert.ok(code.includes('is NSDictionary'), `expected NSDictionary type check:\n${code}`);
	} else {
		assert.ok(!code.includes('if true'), `instanceof on untyped native globals must not fold to constant true:\n${code}`);
		assert.ok(code.includes('jsGlobalThis[jsKey: "NSNull"]'), `expected runtime NSNull lookup when Apple SDK is unavailable:\n${code}`);
	}
	assert.ok(code.includes('jsInstanceOf('), `expected dynamic jsInstanceOf for unknown ctor:\n${code}`);
});

test('lenientApp object-shape destructuring preserves IUO array fields without nil force-unwrap', () => {
	const { code } = translateSwift(
		{
			'reducer.ts': `
export interface Item { id: string; }
export interface State { items: Item[]; loaded: boolean; }
export function reduce(action: { items: Item[]; type: string }): State {
  const { items } = action;
  return { items, loaded: true };
}
`,
		},
		{ lenientApp: true },
	);
	assert.ok(/let items: JSArray<Item>! = \w+\.items/.test(code), `expected IUO JSArray<Item>! binding:\n${code}`);
});

test('optional-chained JSRecord indexing keeps optional chaining without force-unwrap', () => {
	const { code } = translateSwift(
		{
			'storage.ts': `
export function readStatus(data: Record<string, Record<string, Record<string, boolean>>> | null, day: string, id: string, key: string): boolean {
  return !!data?.[day]?.[id]?.[key];
}
`,
		},
		{ lenientApp: true },
	);
	assert.ok(!code.includes(']!['), `must not force-unwrap intermediate JSRecord chain links:\n${code}`);
	assert.ok(code.includes('[day]?[id]?[key]'), `expected chained optional subscripts:\n${code}`);
});

test('chained ?? over indexed array lookup does not force-unwrap element(0)!', () => {
	const { code } = translateSwift(
		{
			'users.ts': `
export interface User { id: string; }
export function pick(stillLinked: User | null, list: User[]): User | null {
  return stillLinked ?? list[0] ?? null;
}
`,
		},
		{ lenientApp: true },
	);
	assert.ok(!code.includes('element(0)!'), `must not force-unwrap list.element(0) inside ?? chain:\n${code}`);
});

test('SourceLines.swiftName flattens colliding basenames to avoid Swift #fileID warnings', () => {
	const lines = new SourceLines(new Map());
	const baseOwners = new Map<string, Set<string>>([
		['index.ios.ts', new Set(['@pkg/a/index.ios.ts', '@pkg/b/index.ios.ts'])],
		['unique.ts', new Set(['src/app/unique.ts'])],
	]);
	lines.name = (f) => f;
	lines.swiftName = (f) => {
		const base = f.split('/').pop() ?? f;
		return (baseOwners.get(base)?.size ?? 0) > 1 ? f.replace(/\//g, '.') : f;
	};
	const sfA = ts.createSourceFile('@pkg/a/index.ios.ts', 'const a = 1;\n', ts.ScriptTarget.Latest, true);
	const sfU = ts.createSourceFile('src/app/unique.ts', 'const u = 1;\n', ts.ScriptTarget.Latest, true);
	const outA = lines.swift(`${lines.mark(sfA.statements[0])}let a = 1`);
	const outU = lines.swift(`${lines.mark(sfU.statements[0])}let u = 1`);
	assert.ok(outA.includes('#sourceLocation(file: "@pkg.a.index.ios.ts", line: 1)'), `expected flattened colliding filename:\n${outA}`);
	assert.ok(outU.includes('#sourceLocation(file: "src/app/unique.ts", line: 1)'), `expected untouched unique path:\n${outU}`);
});

test('shapesParts separates object shape classes and function cells for sharding', () => {
	const { translator } = translateSwift({
		'shapes.ts': `
export function make(cb: (x: number) => string) {
  const obj = { alpha: 1, beta: cb(2) };
  return { obj, cb };
}
`,
	});
	const parts = translator.shapesParts(true);
	assert.ok(parts.objects.length >= 2, `expected separate object shape entries, got ${parts.objects.length}`);
	assert.ok(parts.objects.every((d) => !d.includes('struct FunctionCell_')), 'objects shard must not contain FunctionCell structs');
	assert.ok(parts.cells.every((d) => d.includes('struct FunctionCell_')), 'cells shard must only contain FunctionCell structs');
});

test('Java/Android reverse-DNS ambient namespaces map to Any? and jsUndeclared on iOS', () => {
	const { code } = translateSwift({
		'widgets-stand-in.ts': `
declare namespace org {
  namespace nativescript {
    namespace widgets {
      class RemoteViewsManager {}
      namespace AppWidgetManager {
        const INSTANCE: { register(name: string, impl: any): void };
        class WidgetListener {
          constructor(hooks: any);
        }
      }
    }
  }
}
export interface WidgetHooks {
  onUpdate?: (mgr: org.nativescript.widgets.RemoteViewsManager) => void;
}
export function register(hooks: WidgetHooks): void {
  hooks.onUpdate?.(null as any);
  const impl = new org.nativescript.widgets.AppWidgetManager.WidgetListener(hooks);
  org.nativescript.widgets.AppWidgetManager.INSTANCE.register('p', impl);
}
`,
	});
	assert.ok(!code.includes('org.nativescript'), `expected Java/Android ambient namespace erased to Any? / jsUndeclared on iOS:\n${code}`);
	assert.ok(code.includes('jsUndeclared("org")'), `expected value-position org root to emit jsUndeclared:\n${code}`);
});

test('scopedImports and usedImports handle @preconcurrency import lines', () => {
	const src = `import Foundation\n@preconcurrency import RevenueCat\n@preconcurrency import UnusedMod\nimport StoreKit\n\nlet p: SubscriptionPeriod.Unit = .month\n`;
	const used = usedImports(
		src,
		new Map([
			['RevenueCat', new Set(['SubscriptionPeriod'])],
			['UnusedMod', new Set(['OtherThing'])],
		]),
	);
	assert.ok(!used.includes('UnusedMod'), `expected unused @preconcurrency import to be stripped:\n${used}`);
	const mods = new Map<string, ModuleTypes>([
		['RevenueCat', { types: { SubscriptionPeriod: 'class' }, named: new Set(['SubscriptionPeriod']) }],
		['StoreKit', { types: { SubscriptionPeriod: 'typealias' }, named: new Set() }],
	]);
	const scoped = scopedImports(used, mods, 'NativeScriptKit', () => false);
	assert.ok(scoped.includes('import class RevenueCat.SubscriptionPeriod'), `expected scoped import for @preconcurrency module:\n${scoped}`);
});

test('definedNamesOf skips non-byName classes (components/services) even when Object.defineProperty uses the same key', () => {
	const { translator, program } = translateSwift({
		'plugin.ts': `
export function patch(obj: any) {
  Object.defineProperty(obj, 'canvas', { value: 1, writable: true, configurable: true });
}
`,
		'component.ts': `
export class AmbientCanvas {
  private canvas: string | null = null;
  setCanvas(v: string) {
    this.canvas = v;
  }
}
`,
	});
	const sf = program.getSourceFile('/virtual-ios-qual/component.ts')!;
	const cls = sf.statements.find(ts.isClassDeclaration)!;
	const baseFacts = translator.shapeFacts();
	assert.deepEqual(definedNamesOf(cls, translator.states, { ...baseFacts, byName: () => true }), ['canvas']);
	assert.deepEqual(definedNamesOf(cls, translator.states, { ...baseFacts, byName: () => false }), []);
});

test('assigning an optional value to an implicitly unwrapped field or local does not force-unwrap', () => {
	const { code } = translateSwift(
		{
			'entry.ts': `
export interface Item { id: string; }
declare function getStream(): { subscribe(cb: (v: Item | null) => void): void };
export class Holder {
  current: Item;
  update(items: Item[], id: string) {
    let local: Item;
    const found = items.find((i) => i.id === id);
    local = found;
    getStream().subscribe((v) => {
      this.current = v;
    });
    return local;
  }
}
`,
		},
		{ lenientApp: true },
	);
	assert.ok(code.includes('var local: Item!'), `expected implicitly unwrapped local:\n${code}`);
	assert.ok(!code.includes('local = found!'), `must not force-unwrap optional written to IUO local:\n${code}`);
	assert.ok(code.includes('local = found'), `expected plain assignment to IUO local:\n${code}`);
	assert.ok(!code.includes('self.current = v!'), `must not force-unwrap optional written to IUO field:\n${code}`);
	assert.ok(code.includes('self.current = v'), `expected plain assignment to IUO field:\n${code}`);
});

test('if #available with multiple throwing && conditions hoists try outside &&', () => {
	if (process.platform !== 'darwin') return;
	const { code } = translateSwift(
		{
			'objc!UIKit.d.ts': `
declare class UITab {}
`,
			'entry.ts': `
export interface Box { items: number[]; flag: boolean; }
export function check(box: Box, value: number): boolean {
  if (typeof UITab !== 'undefined' && !box.flag && box.items && value < box.items.length) {
    return true;
  }
  return false;
}
`,
		},
		{ lenient: true },
	);
	assert.ok(code.includes('if #available(iOS 18, *), try ('), `expected hoisted try outside && after #available:\n${code}`);
	assert.ok(!code.includes(') && (try '), `must not emit throwing && with inner (try ...):\n${code}`);
});

test('lenient native object-literal constructor unwraps non-optional parameter with jsObjectRequired', () => {
	if (process.platform !== 'darwin') return;
	const { code } = translateSwift(
		{
			'objc!WebKit.d.ts': `
declare class WKWebViewConfiguration { static new(): WKWebViewConfiguration; }
declare class WKWebView { constructor(params: { frame: any; configuration: WKWebViewConfiguration }); }
`,
			'objc!CoreGraphics.d.ts': `
declare const CGRectZero: any;
`,
			'entry.ts': `
export function makeView(configuration: WKWebViewConfiguration): WKWebView {
  return new WKWebView({ frame: CGRectZero, configuration: configuration });
}
`,
		},
		{ lenient: true },
	);
	assert.ok(code.includes('configuration: jsObjectRequired(configuration)'), `expected jsObjectRequired(configuration) in WKWebView init:\n${code}`);
	assert.ok(code.includes('return try WKWebView('), `expected try on WKWebView init with jsObjectRequired:\n${code}`);
});

test('unannotated setter paired with throwing getter keeps parameter untyped (not Void)', () => {
	const { code } = translateSwift(
		{
			'entry.ts': `
export let captured: any;
export function make(): any {
  return {
    get y() { throw new Error('no get'); },
    set y(val) { captured = val; },
  };
}
`,
		},
		{ lenient: true },
	);
	assert.ok(!code.includes('let val: Void'), `setter parameter must not be typed Void:\n${code}`);
	assert.ok(code.includes('val: Any?'), `expected untyped setter parameter:\n${code}`);
});
