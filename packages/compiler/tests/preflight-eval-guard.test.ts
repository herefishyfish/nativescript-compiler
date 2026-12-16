import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProgram, nodeModules } from '../src/program/program.ts';
import { preflight } from '../src/driver/preflight.ts';

const modulesDir = nodeModules(import.meta.dirname);

function checkPreflight(code: string) {
	const file = '/virtual-preflight-eval/app.ts';
	const prog = createProgram([file], new Map([[file, code]]), 'ios', modulesDir);
	const sf = prog.program.getSourceFile(file)!;
	return preflight(prog.checker, [sf]);
}

test('preflight refuses unguarded eval and new Function', () => {
	const evalFindings = checkPreflight(`export const x = eval('1 + 1');`);
	assert.ok(evalFindings.some((f) => f.id === 'eval'), `expected eval finding, got ${JSON.stringify(evalFindings)}`);

	const fnFindings = checkPreflight(`export const f = new Function('return 1');`);
	assert.ok(fnFindings.some((f) => f.id === 'function-constructor'), `expected function-constructor finding, got ${JSON.stringify(fnFindings)}`);

	const aliasFindings = checkPreflight(`const F = Function; export const f = new F('return 1');`);
	assert.ok(aliasFindings.some((f) => f.id === 'function-constructor'), `expected aliased function-constructor finding, got ${JSON.stringify(aliasFindings)}`);
});

test('preflight allows try/catch guarded capability-probe Function calls (Zod v4 allowsEval pattern)', () => {
	const directProbe = checkPreflight(`
		export function allowsEval(): boolean {
			try {
				const F = Function;
				new F('');
				return true;
			} catch (_) {
				return false;
			}
		}
	`);
	assert.equal(directProbe.length, 0, `unexpected findings: ${JSON.stringify(directProbe)}`);

	const bareProbe = checkPreflight(`
		export function probe(): boolean {
			try {
				new Function('');
				return true;
			} catch {
				return false;
			}
		}
	`);
	assert.equal(bareProbe.length, 0, `unexpected findings: ${JSON.stringify(bareProbe)}`);
});

test('preflight allows supported Reflect methods and delete __proto__, while refusing unsupported ones', () => {
	const ok = checkPreflight(`
		export function inspect(o: Record<string, unknown>) {
			delete o.__proto__;
			return [Reflect.ownKeys(o).length, Reflect.has(o, 'a'), Reflect.deleteProperty(o, 'b')];
		}
	`);
	assert.equal(ok.length, 0, `unexpected findings: ${JSON.stringify(ok)}`);

	const badProto = checkPreflight(`export function readProto(o: any) { return o.__proto__; }`);
	assert.ok(badProto.some((f) => f.id === 'proto'), `expected __proto__ finding, got ${JSON.stringify(badProto)}`);

	const badReflect = checkPreflight(`export function mk(C: any) { return Reflect.construct(C, []); }`);
	assert.ok(badReflect.some((f) => f.id === 'reflect'), `expected Reflect.construct finding, got ${JSON.stringify(badReflect)}`);
});
