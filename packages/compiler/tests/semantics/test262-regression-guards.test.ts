import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { Translator as KotlinTranslator } from '../../src/kotlin/translator.ts';
import { Translator as SwiftTranslator } from '../../src/swift/translator.ts';

function compileMulti(files: Record<string, string>, strict = false) {
	const paths = Object.keys(files);
	const options: ts.CompilerOptions = {
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		strict,
		noEmit: true,
	};
	const host = ts.createCompilerHost(options);
	const readLib = host.getSourceFile.bind(host);
	host.getSourceFile = (name, version) => (Object.hasOwn(files, name) ? ts.createSourceFile(name, files[name], version, true) : readLib(name, version));
	const program = ts.createProgram(paths, options, host);
	const sfs = paths.map((p) => program.getSourceFile(p)!);
	return { checker: program.getTypeChecker(), sfs };
}

test('prototypeMethodList decodes escaped Unicode identifier method names on Kotlin and Swift', () => {
	const src = `
		export class C {
			bre\\u0061k() { return 42; }
			\\u0063onst() { return 7; }
		}
		export const proto = C.prototype;
	`;
	const { checker, sfs } = compileMulti({ '/app/escaped.ts': src });
	const ktMod = new KotlinTranslator(checker, new Map(), sfs).module(sfs[0]);
	const kt = `${ktMod.code}\n${ktMod.init.join('\n')}`;
	assert.doesNotMatch(kt, /bre_u0061k|_u0063onst|bre\\\\u0061k/, `Kotlin emitted raw Unicode escape in prototype method registration:\n${kt}`);
	assert.match(kt, /defineProperty\("break"/, `Kotlin must register decoded "break" prototype key:\n${kt}`);
	assert.match(kt, /defineProperty\("const"/, `Kotlin must register decoded "const" prototype key:\n${kt}`);

	const swMod = new SwiftTranslator(checker, new Map(), sfs).module(sfs[0]);
	const sw = `${swMod.code}\n${swMod.init.join('\n')}`;
	assert.doesNotMatch(sw, /bre_u0061k|_u0063onst|bre\\\\u0061k/, `Swift emitted raw Unicode escape in prototype method registration:\n${sw}`);
	assert.match(sw, /defineProperty\("break"/, `Swift must register decoded "break" prototype key:\n${sw}`);
	assert.match(sw, /defineProperty\("const"/, `Swift must register decoded "const" prototype key:\n${sw}`);
});

test('Kotlin topNames disambiguates block-scoped hoisted classes colliding with top-level classes across modules', () => {
	const { checker, sfs } = compileMulti({
		'/app/modA.ts': `
			export class C {
				static m() { return 1; }
			}
		`,
		'/app/modB.ts': `
			export let ok = false;
			try {
				class C {
					static x = 2;
				}
				ok = C.x === 2;
			} catch {}
		`,
	});
	const translator = new KotlinTranslator(checker, new Map(), sfs);
	const codeA = translator.module(sfs[0]).code;
	const codeB = translator.module(sfs[1]).code;
	const declA = /class (C\w*)\b/.exec(codeA)?.[1];
	const declB = /class (C\w*)\b/.exec(codeB)?.[1];
	assert.ok(declA && declB, `expected both modules to emit a class C declaration:\nA:\n${codeA}\nB:\n${codeB}`);
	assert.notEqual(declA, declB, `block-scoped hoisted class C must be disambiguated from top-level class C (${declA} vs ${declB})`);
});

test('renamedTypeOf ignores object-rest binding symbols when top-level variable names collide across modules', () => {
	const { checker, sfs } = compileMulti({
		'/app/a.ts': `
			export let { ...x } = { get v() { return 1; } };
		`,
		'/app/b.ts': `
			export let { ...x } = { get v() { return 2; } };
		`,
	});
	const translator = new KotlinTranslator(checker, new Map(), sfs);
	const codeB = translator.module(sfs[1]).code;
	assert.doesNotMatch(codeB, /lateinit var (x__\w+):\s*\1\b/, `object-rest variable must not use its own renamed binding name as its type:\n${codeB}`);
	assert.match(codeB, /lateinit var x__\w+:\s*Object_v\b/, `object-rest variable should be typed as its anonymous shape:\n${codeB}`);
});

test('Kotlin Array.includes/indexOf does not coerce mismatched string argument into number element type', () => {
	const { checker, sfs } = compileMulti({
		'/app/includes.ts': `
			export const sample = [42, 0, 1, NaN];
			export const hit = sample.includes("42" as any);
			export const raw = (sample as any[]).includes("42");
		`,
	});
	const kt = new KotlinTranslator(checker, new Map(), sfs).module(sfs[0]).code;
	assert.doesNotMatch(kt, /jsAssertedNumberOrNull\("42"\)/, `Array.includes must not coerce string searchElement to Double?:\n${kt}`);
});

test('DataView byteLength preserves null -> 0 while keeping undefined optional on both backends', () => {
	const src = `
		export function make(ab: ArrayBuffer) {
			const a = new DataView(ab, 0, null as any);
			const b = new DataView(ab, 0, undefined);
			return a.byteLength + b.byteLength;
		}
	`;
	const { checker, sfs } = compileMulti({ '/app/dv.ts': src });
	const kt = new KotlinTranslator(checker, new Map(), sfs).module(sfs[0]).code;
	assert.match(kt, /JSDataView\(ab, 0\.0, 0\.0\)/, `Kotlin DataView(ab, 0, null) must pass 0.0:\n${kt}`);
	assert.doesNotMatch(kt, /\(null\?\.let \{ jsToNumber/, `Kotlin must not collapse literal null to Kotlin null in DataView:\n${kt}`);

	const sw = new SwiftTranslator(checker, new Map(), sfs).module(sfs[0]).code;
	assert.match(sw, /JSDataView\(buffer: ab, 0, 0\)/, `Swift DataView(ab, 0, null) must pass 0:\n${sw}`);
});

test('Swift qualifies shadowed module-level vars inside param and catch-param initializers and lowers top-level arrow this to nil', () => {
	const src = `
		var x = 'outside';
		export let p1: any;
		export let p2: any;
		((_ = (p1 = () => x)) => {
			const x = 'inside';
			return x;
		})();
		try {
			throw [];
		} catch ([_ = (p2 = () => x)]) {
			let x = 'inside';
			void x;
		}
		export let topThis: any;
		[1].forEach(() => {
			topThis = this;
		});
	`;
	const { checker, sfs } = compileMulti({ '/app/swift_scope.ts': src });
	const tr = new SwiftTranslator(checker, new Map(), sfs, { appModule: 'Main' });
	const mod = tr.module(sfs[0]);
	const sw = `${mod.code}\n${mod.init.join('\n')}`;
	const mainXMatches = sw.match(/\bMain\.x\b/g) ?? [];
	assert.equal(mainXMatches.length, 2, `expected Main.x qualification in both param and catch-param closures:\n${sw}`);
	assert.doesNotMatch(sw, /\bjsUndefined\(self\)|\bself\b/, `module top-level arrow 'this' must emit nil, not self:\n${sw}`);
});

test('Kotlin typedFunctionValue wraps Pair/Triple array-binding params but preserves raw JSArray for nested patterns', () => {
	const src = `
		export let tripleFn: any;
		tripleFn = async function* ([x, y, z]: [any, any, any]) {
			yield [x, y, z];
		};
		export let nestedFn: any;
		nestedFn = async function* ([[x]]: any) {
			yield x;
		};
	`;
	const { checker, sfs } = compileMulti({ '/app/dstr_fn.ts': src });
	const mod = new KotlinTranslator(checker, new Map(), sfs).module(sfs[0]);
	const kt = `${mod.code}\n${mod.init.join('\n')}`;
	const tripleInit = kt.slice(kt.indexOf('tripleFn ='), kt.indexOf('nestedFn ='));
	const nestedInit = kt.slice(kt.indexOf('nestedFn ='));
	assert.match(tripleInit, /(?:jsAdapt1|jsFunction\("tripleFn", 1\))[\s\S]*Triple\(/, `Pair/Triple array-binding param should adapt JSArray to Triple:\n${tripleInit}`);
	assert.doesNotMatch(nestedInit, /jsArrayFrom\(__u0\)/, `nested array-binding param must not coerce null elements via jsArrayFrom:\n${nestedInit}`);
});
