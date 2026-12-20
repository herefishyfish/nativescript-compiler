import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { BUILTIN_PLUGIN_NAMES, BUILTIN_PLUGIN_PREFIX } from '../../src/program/vite-plugins.ts';
import { createProgram } from '../../src/program/program.ts';
import { PluginSources } from '../../src/plugins/source.ts';
import { androidManifest } from '../../src/targets/android/resources.ts';
import { undeclaredReadOf } from '../../src/semantics/lang.ts';
import { preflight } from '../../src/driver/preflight.ts';
import { nullishSlots } from '../../src/semantics/nullish.ts';
import { Translator as SwiftTranslator } from '../../src/swift/translator.ts';
import { Translator as KotlinTranslator } from '../../src/kotlin/translator.ts';
import { ClassPath } from '../../src/kotlin/native/classfiles.ts';
import { AndroidNativeAPI } from '../../src/kotlin/native/api.ts';

const modulesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules');
const skip = !existsSync(join(modulesDir, '@nativescript/types-ios')) ? 'needs the suite modules (npm ci --prefix tests)' : false;

const write = (file: string, text: string) => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, text);
};

test('vite-plugins skips framework bundler plugins while keeping app plugins', () => {
	const skipped = (name: string) => BUILTIN_PLUGIN_PREFIX.test(name) || BUILTIN_PLUGIN_NAMES.has(name);
	for (const name of ['octane', '@octanejs/vite-plugin', 'vite-plugin-svelte', 'vite-plugin-svelte:config', '@sveltejs/vite-plugin-svelte', '@vitejs/plugin-vue', 'solid']) {
		assert.equal(skipped(name), true, `${name} should be skipped`);
	}
	for (const name of ['my-app-markdown-loader', 'custom-virtual-docs']) {
		assert.equal(skipped(name), false, `${name} should not be skipped`);
	}
});

test('androidManifest raises minSdkVersion below kit minimum and keeps higher values', () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'ns-android-minsdk-')));
	try {
		const manifest = join(root, 'App_Resources', 'Android', 'src', 'main', 'AndroidManifest.xml');
		write(manifest, '<manifest package="__PACKAGE__"><uses-sdk android:minSdkVersion="21" android:targetSdkVersion="36"/><application><activity android:name="com.tns.NativeScriptActivity"/></application></manifest>');
		const logs: string[] = [];
		const raised = androidManifest({ app: root, applicationId: 'org.example.app', activity: 'com.tns.NativeScriptActivity', minSdk: 24, say: (m) => logs.push(m) });
		assert.ok(raised?.includes('android:minSdkVersion="24"'));
		assert.equal(logs.length, 1);
		assert.match(logs[0], /minSdkVersion 21 raised to 24/);

		write(manifest, '<manifest package="__PACKAGE__"><uses-sdk android:minSdkVersion="26" android:targetSdkVersion="36"/><application><activity android:name="com.tns.NativeScriptActivity"/></application></manifest>');
		const keptLogs: string[] = [];
		const kept = androidManifest({ app: root, applicationId: 'org.example.app', activity: 'com.tns.NativeScriptActivity', minSdk: 24, say: (m) => keptLogs.push(m) });
		assert.ok(kept?.includes('android:minSdkVersion="26"'));
		assert.equal(keptLogs.length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('type-only import before value import of an acquired plugin shares one nominal class', { skip }, () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'ns-typeonly-plugin-')));
	try {
		const pluginRepo = join(root, 'plugin-repo');
		write(join(pluginRepo, 'package.json'), JSON.stringify({ name: 'fake-plugin', version: '1.0.0' }));
		write(join(pluginRepo, 'index.ios.ts'), 'export class Manager { private secret = 1; run(): number { return this.secret; } }\n');

		const app = join(root, 'app');
		mkdirSync(join(app, 'node_modules'), { recursive: true });
		symlinkSync(join(modulesDir, '@nativescript'), join(app, 'node_modules', '@nativescript'), 'dir');
		const installed = join(app, 'node_modules', 'fake-plugin');
		write(join(installed, 'package.json'), JSON.stringify({ name: 'fake-plugin', version: '1.0.0', main: 'index.js', types: 'index.d.ts', nativescript: { platforms: { ios: '8.0.0' } } }));
		write(join(installed, 'index.ios.js'), 'export class Manager { constructor() { this.secret = 1; } run() { return this.secret; } }\n');
		write(join(installed, 'index.d.ts'), 'export declare class Manager { private secret; run(): number; }\n');
		write(join(app, 'package.json'), JSON.stringify({ name: 'demo', dependencies: { 'fake-plugin': '1.0.0' } }));

		// File A (resolved first!) uses `import type`; File B uses value `import` which acquires the plugin source.
		const aFile = join(app, 'src', 'a-state.ts');
		const bFile = join(app, 'src', 'b-use.ts');
		write(aFile, "import type { Manager } from 'fake-plugin';\nexport const holder: { current: Manager | null } = { current: null };\n");
		write(bFile, "import { Manager } from 'fake-plugin';\nimport { holder } from './a-state';\nexport function use(): boolean { const m = new Manager(); holder.current = m; return holder.current === m; }\n");

		const plugins = new PluginSources({ app, platform: 'ios', overrides: { 'fake-plugin': pluginRepo } });
		const { program } = createProgram([aFile, bFile], new Map(), 'ios', join(app, 'node_modules'), plugins);
		const diags = ts.getPreEmitDiagnostics(program).filter((d) => d.file && (d.file.fileName === aFile || d.file.fileName === bFile));
		assert.deepEqual(
			diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')),
			[],
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('undeclaredReadOf treats a union member declared on a subclass branch as dynamic expando read', () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'ns-union-read-')));
	try {
		const f = join(root, 'index.ts');
		write(
			f,
			`class Base { x = 1; }
class Sub extends Base { tryCancel(): void {} }
declare function getRoot(): Sub | Base;
export function run() {
  const r = getRoot();
  (r as Sub | Base)?.tryCancel?.();
}
`,
		);
		const program = ts.createProgram([f], { strict: false, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
		const checker = program.getTypeChecker();
		const sf = program.getSourceFile(f)!;
		let found: ts.PropertyAccessExpression | undefined;
		const visit = (n: ts.Node) => {
			if (ts.isPropertyAccessExpression(n) && n.name.text === 'tryCancel') found = n;
			ts.forEachChild(n, visit);
		};
		visit(sf);
		assert.ok(found);
		assert.equal(undeclaredReadOf(found, checker), true);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('preflight does not flag interface extends Function as function-constructor', () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'ns-preflight-iface-')));
	try {
		const f = join(root, 'index.ts');
		write(
			f,
			`export interface ServiceCtor extends Function {
	id: string;
}
export function describe(c: ServiceCtor): string {
	return c.id;
}
`,
		);
		const program = ts.createProgram([f], { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
		const findings = preflight(program.getTypeChecker(), [program.getSourceFile(f)!]);
		assert.deepEqual(findings, []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('nullishSlots allows interface method forwarding T | null | undefined to a non-observing callee', () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'ns-nullish-fwd-')));
	try {
		const f = join(root, 'index.ts');
		write(
			f,
			`interface PipeTransform {
	transform(value: any, ...args: any[]): any;
}
export function checkProduct(p: { title?: string } | null | undefined): boolean {
	if (!p) return false;
	return !!p.title;
}
export function observesNull(p: { title?: string } | null | undefined): boolean {
	return p === null;
}
export function hasDefault(p: { title?: string } | null | undefined = { title: 'x' }): boolean {
	return !!p;
}
export class GoodPipe implements PipeTransform {
	transform(p: { title?: string } | null | undefined): boolean {
		return checkProduct(p);
	}
}
export class ObservingPipe implements PipeTransform {
	transform(p: { title?: string } | null | undefined): boolean {
		return observesNull(p);
	}
}
export class DefaultingPipe implements PipeTransform {
	transform(p: { title?: string } | null | undefined): boolean {
		return hasDefault(p);
	}
}
`,
		);
		const program = ts.createProgram([f], { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
		const sf = program.getSourceFile(f)!;
		const { refused } = nullishSlots(program.getTypeChecker(), [sf], () => false);
		const refusedClasses = refused.map(([n]) => {
			let cur: ts.Node | undefined = n;
			while (cur && !ts.isClassDeclaration(cur)) cur = cur.parent;
			return cur?.name?.text;
		});
		assert.ok(!refusedClasses.includes('GoodPipe'), `GoodPipe should not be refused, got ${refusedClasses}`);
		assert.ok(refusedClasses.includes('ObservingPipe'), 'ObservingPipe must still be refused');
		assert.ok(refusedClasses.includes('DefaultingPipe'), 'DefaultingPipe must still be refused');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('Swift optional call on protocol optional MethodSignature guards via jsIsNullish and returns Optional', () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'ns-swift-opt-proto-')));
	try {
		const f = join(root, 'index.ts');
		write(
			f,
			`export interface PostMediaSource {
	postImageUrl(post: any): string;
	postPresets?(post: any): { id: string }[];
}
export class Hub implements PostMediaSource {
	postImageUrl(post: any): string { return ''; }
}
export function firstPreset(post: any, media: PostMediaSource): { id: string } | null {
	return media.postPresets?.(post)?.[0] || null;
}
`,
		);
		const program = ts.createProgram([f], { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
		const sf = program.getSourceFile(f)!;
		const t = new SwiftTranslator(program.getTypeChecker(), new Map(), [sf]);
		const out = t.module(sf).code;
		assert.ok(out.includes('jsIsNullish(') && out.includes('[jsKey: "postPresets"]'), `expected jsIsNullish guard on protocol optional method:\n${out}`);
		assert.ok(!out.includes('.postPresets?('), `must not emit Swift optional chaining on non-optional protocol method:\n${out}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test('Kotlin topNames renames top-level variable shadowing a Java root package on the classpath', () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'ns-kotlin-pkg-root-')));
	try {
		const f = join(root, 'pl_index.ts');
		write(f, `export const pl = { code: 'pl' };\nexport function usePl() { return pl.code; }\n`);
		const program = ts.createProgram([f], { strict: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });
		const sf = program.getSourceFile(f)!;
		const cp = new ClassPath([], new Map([['pl.droidsonroids.gif:android-gif-drawable', '1.2.21']]));
		assert.ok(cp.packageRoots().has('pl'));
		const t = new KotlinTranslator(program.getTypeChecker(), new Map(), [sf]);
		(t as unknown as { native: AndroidNativeAPI }).native = new AndroidNativeAPI(t, cp);
		const out = t.module(sf).code;
		assert.ok(!/\b(?:val|var) pl:/.test(out), `top-level pl must be renamed away from Java root package 'pl':\n${out}`);
		assert.ok(/\b(?:val|var) pl__pl_index:/.test(out), `expected module-suffixed rename pl__pl_index:\n${out}`);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
