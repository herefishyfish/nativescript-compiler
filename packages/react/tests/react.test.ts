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
import { reactComponent, reactScreens, zustandStore } from '../react.ts';

const coreStub = { ts, rewrite, canonical, ELEMENTS, MODELS, scopeTemplate } as never;
useCore(coreStub);

test('reactScreens extracts Navigator screens, initialRouteName, and container name', () => {
	const parsed = reactScreens(`
import * as React from 'react';
export const MainStack = () => (
  <BaseNavigationContainer>
    <StackNavigator.Navigator initialRouteName="Home">
      <StackNavigator.Screen name="Home" component={HomeScreen} />
      <StackNavigator.Screen name="Details" component={DetailsScreen} />
    </StackNavigator.Navigator>
  </BaseNavigationContainer>
);
`);
	assert.equal(parsed.initial, 'Home');
	assert.equal(parsed.container, 'MainStack');
	assert.deepEqual(parsed.screens.map((s) => ({ name: s.name, component: s.component })), [
		{ name: 'Home', component: 'HomeScreen' },
		{ name: 'Details', component: 'DetailsScreen' },
	]);
});

test('reactComponent lowers useState and JSX event/attribute bindings into a component class', () => {
	const src = `
import * as React from 'react';
export function HomeScreen() {
  const [count, setCount] = React.useState(0);
  return (
    <stackLayout>
      <label text={\`Count: \${count}\`} />
      <button text="Inc" onTap={() => setCount(count + 1)} />
    </stackLayout>
  );
}
`;
	const sf = ts.createSourceFile('/app/HomeScreen.tsx', src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
	const fn = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s))!;
	const comp = reactComponent('/app/HomeScreen.tsx', src, fn, [{ name: 'Home', component: 'HomeScreen' }], new Map([['/app/HomeScreen.tsx', src]]), new Map([['HomeScreen', '/app/HomeScreen.tsx']]));
	assert.equal(comp.name, 'HomeScreen');
	assert.ok(comp.source.includes('$state') || comp.source.includes('$signal'), `expected reactive state in lowered component:\n${comp.source}`);
	assert.ok(comp.template.length > 0);
});

test('zustandStore lowers create<T>()(...) store into a reactive store class', () => {
	const out = zustandStore(`
import { create } from 'zustand';
export const useCounter = create<CounterState>()((set) => ({
  count: 0,
  inc: () => set((s) => ({ count: s.count + 1 })),
}));
`);
	assert.ok(out && out.includes('class CounterStore'), `expected CounterStore in lowered zustand store:\n${out}`);
});

test('react adapter frontEnd throws a clear error when no <Navigator.Screen> is found', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ns-react-test-'));
	try {
		const entry = join(dir, 'app.ts');
		const screen = join(dir, 'App.tsx');
		writeFileSync(entry, 'export {};\n');
		writeFileSync(screen, 'export function App() { return <label text="Hi" />; }\n');
		const reactAdapter = adapter(coreStub);
		assert.throws(
			() =>
				reactAdapter.frontEnd({
					root: dir,
					entry,
					files: [entry, screen],
					sources: [entry],
					nodeModules: join(dir, 'node_modules'),
					platform: 'ios',
					aliased: () => null,
				} as never),
			/no <Navigator\.Screen> found/,
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
