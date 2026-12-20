// Symmetric runtime hot-path & allocation guards across both Swift and Kotlin backends.
import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import { Translator as SwiftTranslator } from '../../src/swift/translator.ts';
import { Translator as KotlinTranslator } from '../../src/kotlin/translator.ts';

function compileBoth(source: string, opts: { strict?: boolean; library?: boolean } = {}): { swift: string; kotlin: string } {
	const file = '/app/hotpath.ts';
	const compilerOptions: ts.CompilerOptions = {
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		strict: opts.strict ?? true,
		noEmit: true,
	};
	const host = ts.createCompilerHost(compilerOptions);
	const readLib = host.getSourceFile.bind(host);
	host.getSourceFile = (name, version) => (name === file ? ts.createSourceFile(name, source, version, true) : readLib(name, version));
	const program = ts.createProgram([file], compilerOptions, host);
	const sf = program.getSourceFile(file)!;
	const swift = new SwiftTranslator(program.getTypeChecker(), new Map(), [sf], opts.library ? { library: { declarations: new Set() } as never } : {}).module(sf).code;
	const kotlin = new KotlinTranslator(program.getTypeChecker(), new Map(), [sf]).module(sf).code;
	return { swift, kotlin };
}

test('Multi-field classes emit single pre-sized key list accumulators (no chained + allocations or .apply shadowing)', () => {
	const { swift, kotlin } = compileBoth(`
		export class Base {
			first = 1;
			second?: string;
		}
		export class Sub extends Base {
			third = 3;
			fourth?: number;
			fifth = true;
			sixth?: boolean;
			get computed(): number { return this.first + this.third; }
		}
	`);

	// Swift: single pre-sized accumulator via var __k + reserveCapacity, never chained + ["third"] + ...
	assert.match(swift, /var __k: \[String\] = \[\]; __k\.reserveCapacity\(/, `expected pre-sized Swift key accumulator:\n${swift}`);
	assert.doesNotMatch(swift, /super\.jsKeys \+ \["third"\]/, `must not chain + array allocations in Swift jsKeys:\n${swift}`);
	// Prototype getter 'computed' must not be listed in jsKeys.
	assert.doesNotMatch(swift, /__k\.append\("computed"\)/, `must not include prototype getter in Swift jsKeys:\n${swift}`);

	// Kotlin: single pre-sized ArrayList(...).also { __k -> ... }, never .apply or chained + listOf(...)
	assert.match(kotlin, /ArrayList<String>\(\d+\)\.also \{ __k ->/, `expected pre-sized Kotlin .also accumulator:\n${kotlin}`);
	assert.doesNotMatch(kotlin, /ArrayList<String>\(\d+\)\.apply \{/, `must never use .apply in Kotlin jsKeys (shadows this / SequencedCollection.first):\n${kotlin}`);
	assert.doesNotMatch(kotlin, /\+ listOf\("third"\)/, `must not chain + listOf(...) in Kotlin jsKeys:\n${kotlin}`);
	assert.doesNotMatch(kotlin, /__k\.add\("computed"\)/, `must not include prototype getter in Kotlin jsKeys:\n${kotlin}`);
});

test('Classes with declared symbol fields emit O(1) symbol presence checks without allocating jsSymbolKeys', () => {
	const { swift, kotlin } = compileBoth(`
		const TAG = Symbol('tag');
		const OPT = Symbol('opt');
		export class Tagged {
			[TAG] = 'v1';
			[OPT]?: number;
		}
	`);

	assert.match(swift, /func jsHasSymbolKey\(_ key: String\) -> Bool/, `expected O(1) Swift jsHasSymbolKey:\n${swift}`);
	assert.doesNotMatch(swift, /func jsHasSymbolKey\(_ key: String\) -> Bool \{[^}]*jsSymbolKeys/, `Swift jsHasSymbolKey must not allocate jsSymbolKeys:\n${swift}`);
	assert.match(kotlin, /override fun jsHasDeclaredSymbol\(key: String\): Boolean/, `expected O(1) Kotlin jsHasDeclaredSymbol:\n${kotlin}`);
	assert.doesNotMatch(kotlin, /override fun jsHasDeclaredSymbol\(key: String\): Boolean =[^}\n]*jsSymbolKeys/, `Kotlin jsHasDeclaredSymbol must not allocate jsSymbolKeys:\n${kotlin}`);
});

test('Symbol-keyed Property/CssProperty reads, writes, presence-default ternaries, and deletes emit specialized sym ops on both backends', () => {
	const { swift, kotlin } = compileBoth(`
		export function propOps(target: any, key: symbol, fallback: unknown, value: unknown): unknown {
			const old = key in target ? target[key] : fallback;
			target[key] = value;
			const has = key in target;
			const got = target[key];
			delete target[key];
			return has ? got : old;
		}
	`);

	assert.match(swift, /\bjsGetSymOr\(/, `expected Swift jsGetSymOr:\n${swift}`);
	assert.match(swift, /\bjsSetSym\(/, `expected Swift jsSetSym:\n${swift}`);
	assert.match(swift, /\bjsHasSym\(/, `expected Swift jsHasSym:\n${swift}`);
	assert.match(swift, /\bjsGetSym\(/, `expected Swift jsGetSym:\n${swift}`);
	assert.match(swift, /\bjsDeleteSym\(/, `expected Swift jsDeleteSym:\n${swift}`);

	assert.match(kotlin, /\bjsGetSymOr\(/, `expected Kotlin jsGetSymOr:\n${kotlin}`);
	assert.match(kotlin, /\bjsSetSym\(/, `expected Kotlin jsSetSym:\n${kotlin}`);
	assert.match(kotlin, /\bjsHasSym\(/, `expected Kotlin jsHasSym:\n${kotlin}`);
	assert.match(kotlin, /\bjsGetSym\(/, `expected Kotlin jsGetSym:\n${kotlin}`);
	assert.match(kotlin, /\bjsDeleteSym\(/, `expected Kotlin jsDeleteSym:\n${kotlin}`);
});
