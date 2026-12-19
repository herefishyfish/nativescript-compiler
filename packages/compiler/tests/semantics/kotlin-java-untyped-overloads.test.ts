// A plugin's Java call whose untyped arguments (`any`, `x as never`) leave two overloads: a test of each value picks the
// overload as a direct Kotlin call (masonkit's `nativeView.addView(child.nativeViewProtected, index as never)`), the
// reflective call kept for a value neither takes; overloads no test tells apart stay reflective.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProgram } from '../../src/program/program.ts';
import { Translator } from '../../src/kotlin/translator.ts';
import { translateKotlinModules } from '../../src/kotlin/app-modules.ts';
import { AndroidNativeAPI } from '../../src/kotlin/native/api.ts';
import { androidClassPath } from '../../src/kotlin/native/classpath.ts';
import { typingsNear } from '../../src/plugins/source.ts';
import type { PluginSources } from '../../src/plugins/source.ts';

const modulesDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules');
const javac = spawnSync('javac', ['-version']).status === 0 && spawnSync('jar', ['--version']).status === 0;
const skip = !javac ? 'needs a JDK (javac, jar)' : !existsSync(join(modulesDir, '@nativescript/types-android')) ? 'needs the suite modules (npm ci --prefix tests)' : false;

const JAVA: Record<string, string> = {
	'com/example/mv/Item.java': 'package com.example.mv;\npublic class Item {}\n',
	'com/example/mv/Params.java': 'package com.example.mv;\npublic class Params {}\n',
	'com/example/mv/Shape.java': 'package com.example.mv;\npublic interface Shape {}\n',
	'com/example/mv/Group.java':
		'package com.example.mv;\npublic class Group {\n  public void addView(Item child) {}\n  public void addView(Item child, int index) {}\n  public void addView(Item child, Params params) {}\n  public int indexOf(Item child) { return 0; }\n  public int indexOf(Params params) { return 1; }\n  public void mark(Item item) {}\n  public void mark(Shape shape) {}\n}\n',
};

const TYPINGS = `declare module com {
	export module example {
		export module mv {
			export class Item { public constructor(); }
			export class Params { public constructor(); }
			export class Shape {}
			export class Group {
				public constructor();
				public addView(child: com.example.mv.Item): void;
				public addView(child: com.example.mv.Item, index: number): void;
				public addView(child: com.example.mv.Item, params: com.example.mv.Params): void;
				public indexOf(child: com.example.mv.Item): number;
				public indexOf(params: com.example.mv.Params): number;
				public mark(item: com.example.mv.Item): void;
				public mark(shape: com.example.mv.Shape): void;
			}
		}
	}
}
`;

const SOURCE = `export function attach(group: com.example.mv.Group, child: any, at: any): number {
	group.addView(child.native, at as never);
	group.mark(child as never);
	return group.indexOf(child);
}
`;

test('untyped arguments between Java overloads: a value test picks the overload as a direct call, reflection only for the rest', { skip }, () => {
	const dir = mkdtempSync(join(tmpdir(), 'ns-plugin-untyped-overloads-'));
	try {
		for (const [file, text] of Object.entries(JAVA)) {
			mkdirSync(dirname(join(dir, 'java', file)), { recursive: true });
			writeFileSync(join(dir, 'java', file), text);
		}
		const built = spawnSync('javac', ['-d', join(dir, 'classes'), ...Object.keys(JAVA).map((f) => join(dir, 'java', f))], { encoding: 'utf8' });
		assert.equal(built.status, 0, built.stderr);
		assert.equal(spawnSync('jar', ['cf', join(dir, 'mv.jar'), '-C', join(dir, 'classes'), '.']).status, 0);

		const plugin = join(dir, 'plugin');
		mkdirSync(join(plugin, 'types'), { recursive: true });
		writeFileSync(join(plugin, 'references.d.ts'), '/// <reference path="./types/android!Mv.d.ts" />\n');
		writeFileSync(join(plugin, 'types', 'android!Mv.d.ts'), TYPINGS);
		const file = join(plugin, 'index.android.ts');
		writeFileSync(file, SOURCE);

		const typings = typingsNear([file], 'android', plugin);
		const sources = { all: () => [{ root: plugin }] } as unknown as PluginSources;
		const { checker, program, files } = createProgram([file, ...typings], new Map(), 'android', modulesDir, sources);
		const translator = new Translator(checker, new Map(), files, {
			pluginFiles: [file],
			appModule: 'org.example.app',
			native: (t) => {
				const api = new AndroidNativeAPI(t, androidClassPath(null, { archives: [join(dir, 'mv.jar')], dependencies: [] }));
				for (const typing of typings) api.pluginTypings.add(typing);
				return api;
			},
		});
		const code = translateKotlinModules(translator, program, [file])
			.map((m) => m.code)
			.join('\n');
		const has = (re: RegExp, what: string) => assert.match(code, re, `${what}\n${code}`);
		// addView(Item, int) and addView(Item, Params): a number and a Params are never one value.
		has(/if \(__jr\d+ is com\.example\.mv\.Group && __ja\d+ is com\.example\.mv\.Item && __ja\d+ is Number\) \{ __jr\d+\.addView\(__ja\d+, __ja\d+\.toInt\(\)\); null \}/, 'addView(Item, int) for a number');
		has(/__ja\d+ is com\.example\.mv\.Params\) \{ __jr\d+\.addView\(__ja\d+, __ja\d+\); null \} else jsCallMethod\(__jr\d+, "addView", __ja\d+, __ja\d+\)/, 'addView(Item, Params) for params, reflection for any other value');
		// indexOf(Item) and indexOf(Params): unrelated classes; a result is the number script reads.
		has(/\.indexOf\(__ja\d+\)\) \?: JSNull/, "indexOf's int read as script's number");
		// mark(Item) and mark(Shape): an Item subclass may implement Shape, so the call stays reflective.
		has(/jsCallMethod\([^)]*"mark"/, 'a class and an interface left to reflection');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('optional-chain Java calls in lenient/library mode do not throw jsObjectRequired when discarded or stored nullable', { skip }, () => {
	const dir = mkdtempSync(join(tmpdir(), 'ns-native-optional-chain-'));
	try {
		const javaFiles: Record<string, string> = {
			'com/example/opt/Dialog.java': 'package com.example.opt;\npublic class Dialog { public String getTitle() { return ""; } }\n',
			'com/example/opt/Fragment.java': 'package com.example.opt;\npublic class Fragment { public Dialog getDialog() { return null; } public void setHeading(boolean h) {} public int getCount() { return 1; } }\n',
		};
		for (const [file, text] of Object.entries(javaFiles)) {
			mkdirSync(dirname(join(dir, 'java', file)), { recursive: true });
			writeFileSync(join(dir, 'java', file), text);
		}
		const built = spawnSync('javac', ['-d', join(dir, 'classes'), ...Object.keys(javaFiles).map((f) => join(dir, 'java', f))], { encoding: 'utf8' });
		assert.equal(built.status, 0, built.stderr);
		assert.equal(spawnSync('jar', ['cf', join(dir, 'opt.jar'), '-C', join(dir, 'classes'), '.']).status, 0);

		const plugin = join(dir, 'plugin');
		mkdirSync(join(plugin, 'types'), { recursive: true });
		writeFileSync(join(plugin, 'references.d.ts'), '/// <reference path="./types/android!Opt.d.ts" />\n');
		writeFileSync(
			join(plugin, 'types', 'android!Opt.d.ts'),
			`declare module com {
	export module example {
		export module opt {
			export class Dialog { public constructor(); public getTitle(): string; }
			export class Fragment { public constructor(); public getDialog(): com.example.opt.Dialog; public setHeading(h: boolean): void; public getCount(): number; }
		}
	}
}\n`,
		);
		const file = join(plugin, 'index.android.ts');
		writeFileSync(
			file,
			`export function check(frag: com.example.opt.Fragment) {
	const dialog = frag?.getDialog();
	frag?.setHeading(true);
	const n = frag?.getCount();
	return dialog ? dialog.getTitle() : String(n);
}\n`,
		);

		const typings = typingsNear([file], 'android', plugin);
		const sources = { all: () => [{ root: plugin }] } as unknown as PluginSources;
		const { checker, program, files } = createProgram([file, ...typings], new Map(), 'android', modulesDir, sources);
		const translator = new Translator(checker, new Map(), files, {
			pluginFiles: [file],
			lenient: true,
			library: { identities: new Set(), counterpart: () => null, moduleName: () => 'Core_opt' },
			native: (t) => {
				const api = new AndroidNativeAPI(t, androidClassPath(null, { archives: [join(dir, 'opt.jar')], dependencies: [] }));
				for (const typing of typings) api.pluginTypings.add(typing);
				return api;
			},
		});
		const code = translator.module(program.getSourceFile(file)!).code;
		assert.doesNotMatch(code, /jsObjectRequired/, `optional-chain Java calls must not throw jsObjectRequired:\n${code}`);
		assert.match(code, /frag\?\.getDialog\(\)/);
		assert.match(code, /frag\?\.setHeading\(true\)/);
		assert.match(code, /frag\?\.getCount\(\)\?\.toDouble\(\) \?: Double\.NaN/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
