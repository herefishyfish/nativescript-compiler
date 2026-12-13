import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { rewrite } from '../../compiler/src/api/rewrite.ts';
import { canonical, ELEMENTS, MODELS } from '../../compiler/src/api/elements.ts';
import { scopeTemplate } from '../../compiler/src/api/ir.ts';
import { useCore } from '../core-api.ts';
import adapter from '../index.ts';
import { solidComponent, solidRoutes, solidStore } from '../solid.ts';

const coreStub = { ts, rewrite, canonical, ELEMENTS, MODELS, scopeTemplate } as never;
useCore(coreStub);

test('solidRoutes extracts StackRouter initialRouteName and Route entries', () => {
	const parsed = solidRoutes(`
export function App() {
  return (
    <StackRouter initialRouteName="Home">
      <Route name="Home" component={Home} />
      <Route name="Detail" component={Detail} />
    </StackRouter>
  );
}
`);
	assert.equal(parsed.initial, 'Home');
	assert.deepEqual(parsed.routes, [
		{ name: 'Home', component: 'Home' },
		{ name: 'Detail', component: 'Detail' },
	]);
});

test('solidComponent lowers createSignal and JSX event/attribute bindings', () => {
	const src = `
import { createSignal } from 'solid-js';
export function Home() {
  const [count, setCount] = createSignal(0);
  return (
    <stacklayout>
      <label text={\`Count: \${count()}\`} />
      <button text="Inc" on:tap={() => setCount(count() + 1)} />
    </stacklayout>
  );
}
`;
	const sf = ts.createSourceFile('/app/components/Home.tsx', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
	const fn = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s))!;
	const comp = solidComponent('/app/components/Home.tsx', fn, [{ name: 'Home', component: 'Home' }], new Set(['Home']));
	assert.equal(comp.name, 'Home');
	assert.ok(comp.source.includes('$state') || comp.source.includes('$writable') || comp.source.includes('$signal'), `expected reactive signal in lowered component:\n${comp.source}`);
	assert.ok(comp.template.length > 0);
});

test('solidStore lowers createSignal module exports', () => {
	const out = solidStore(`
import { createSignal } from 'solid-js';
export const [count, setCount] = createSignal(0);
`);
	assert.ok(out && out.includes('$writable') && out.includes('$state'), `expected $writable/$state in lowered solid store:\n${out}`);
});

test('solid adapter frontEnd throws a clear error instead of crashing on missing StackRouter', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ns-solid-test-'));
	try {
		const entry = join(dir, 'app.ts');
		const screen = join(dir, 'Home.tsx');
		writeFileSync(entry, 'export {};\n');
		writeFileSync(screen, 'export function Home() { return <label text="Hi" />; }\n');
		const solidAdapter = adapter(coreStub);
		assert.throws(
			() =>
				solidAdapter.frontEnd({
					root: dir,
					entry,
					files: [entry, screen],
					sources: [entry],
					nodeModules: join(dir, 'node_modules'),
					platform: 'ios',
					aliased: () => null,
				} as never),
			/no <StackRouter> with <Route> found/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
