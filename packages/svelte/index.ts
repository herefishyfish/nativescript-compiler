import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { AppSources, CoreApi, FrameworkAdapter, FrontEndResult, TemplateBehaviour } from '@nstudio/nativescript-compiler/adapter-api';
import { useCore } from './core-api.ts';
import { kotlinHooks, swiftHooks } from './hooks.ts';
import { modules } from './modules.ts';
import { svelteComponent } from './svelte.ts';
import { svelte5Component, svelteModule } from './svelte5.ts';

/**
 * Svelte 4 sets an element's props after its children's, and mounts a block's views top-down once they are all made;
 * Svelte 5 sets a template's static attributes as it makes its views and the rest in one effect after its blocks and
 * components, adds its listeners after that, and updates in effect-tree order: creation order, nested.
 */
const SVELTE4: TemplateBehaviour = { schedule: 'microtask', eventScope: 'none', propsOrder: 'post', deferBindings: false, insertion: 'mounted', listenersAfterBindings: false, effectScope: 'component', checkEveryBinding: 'off', slots: false, rowSignals: 'off', fragments: false, kit: { scope: { template: 'EffectOrder.component' } } };
const SVELTE5: TemplateBehaviour = { schedule: 'microtask', eventScope: 'none', propsOrder: 'pre', deferBindings: true, insertion: 'built', listenersAfterBindings: true, effectScope: null, checkEveryBinding: 'off', slots: false, rowSignals: 'off', fragments: false };

export default function adapter(core: CoreApi): FrameworkAdapter {
  useCore(core);
  return {
    apiVersion: 1,
    name: 'svelte',
    packages: ['@nativescript-community/svelte-native', 'svelte'],
    behaviour: SVELTE4,
    reach: 'project',
    swift: swiftHooks,
    kotlin: kotlinHooks,
    modules,
    frontEnd: async (app) => {
      const sveltePkg = (() => {
        const direct = join(app.nodeModules, 'svelte', 'package.json');
        if (existsSync(direct)) return direct;
        try {
          return createRequire(join(app.root, 'package.json')).resolve('svelte/package.json');
        } catch {
          return direct;
        }
      })();
      return Number(JSON.parse(readFileSync(sveltePkg, 'utf8')).version.split('.')[0]) >= 5 ? svelte5(app) : svelte4(app);
    },
  };
}

/** Svelte 5: parsed by the app's own compiler; `.svelte.ts` modules' runes as Svelte compiles them. */
async function svelte5(app: AppSources): Promise<FrontEndResult> {
  const { parse, compile } = createRequire(join(app.root, 'package.json'))('svelte/compiler');
  const styled = (await svelteCss(app.root, 'external')) === 'injected';
  const isStoreFile = (f: string) => /from\s+['"]svelte\/store['"]/.test(readFileSync(f, 'utf8'));
  const { svelteFiles, modules } = reachableFromEntry(app);
  const texts = new Map(svelteFiles.map((f) => [f, readFileSync(f, 'utf8')]));
  const passedProps = collectPassedProps(texts);
  const components = svelteFiles.map((f) =>
    svelte5Component(f, texts.get(f)!, parse, app.platform, styled ? compile : undefined, {
      isStoreModule: (spec) => {
        const target = resolve(dirname(f), spec);
        return [target + '.ts', target + '/index.ts', target + '.js', target + '/index.js'].some((t) => existsSync(t) && isStoreFile(t));
      },
      restPropKeys: [...(passedProps.get(basename(f, '.svelte')) ?? [])],
    }),
  );
  const overrides = new Map<string, string>();
  for (const f of modules) {
    const module = f.endsWith('.svelte.ts') ? svelteModule(f, readFileSync(f, 'utf8')) : null;
    if (module) overrides.set(f, module);
  }
  return { components, modules, overrides, root: rootComponent(app), behaviour: SVELTE5 };
}

/** Walks imports starting from `app.entry` so test harnesses / excluded `.svelte` files are never compiled into the app. */
function reachableFromEntry(app: AppSources): { svelteFiles: string[]; modules: string[] } {
  const known = new Set([...app.files, app.entry]);
  const plat = app.platform === 'android' ? '.android.ts' : '.ios.ts';
  const resolveTarget = (from: string, spec: string): string | null => {
    const aliased = app.aliased(spec);
    if (aliased && known.has(aliased)) return aliased;
    if (!spec.startsWith('.')) return null;
    const base = resolve(dirname(from), spec);
    for (const candidate of [base, base + plat, base + '.ts', base + '.svelte.ts', base + '.svelte', base + '.js', join(base, 'index.ts'), join(base, 'index.js')]) {
      if (known.has(candidate)) return candidate;
    }
    return null;
  };
  const visited = new Set<string>([app.entry]);
  const queue = [app.entry];
  while (queue.length) {
    const file = queue.shift()!;
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    for (const m of text.matchAll(/(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      const target = resolveTarget(file, m[1]);
      if (target && !visited.has(target)) {
        visited.add(target);
        queue.push(target);
      }
    }
  }
  const svelteFiles = app.files.filter((f) => f.endsWith('.svelte') && visited.has(f));
  const modules = app.sources.filter((f) => visited.has(f));
  return svelteFiles.length ? { svelteFiles, modules } : { svelteFiles: app.files.filter((f) => f.endsWith('.svelte')), modules: app.sources };
}

/** Collects attribute names passed to `<Component attr=...>` tags across all Svelte files, for `{...$$restProps}` forwarding. */
function collectPassedProps(texts: Map<string, string>): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const text of texts.values()) {
    for (const m of text.matchAll(/<([A-Z]\w*)\b([^>]*?)\/?>/g)) {
      const comp = m[1];
      const attrs = m[2];
      let set = out.get(comp);
      for (const a of attrs.matchAll(/\b([a-zA-Z_][\w-]*)\s*=/g)) {
        const name = a[1];
        if (name.startsWith('on:') || name.startsWith('bind:') || name.startsWith('let:')) continue;
        if (!set) { set = new Set(); out.set(comp, set); }
        set.add(name);
      }
    }
  }
  return out;
}

async function svelte4(app: AppSources): Promise<FrontEndResult> {
  const isStoreFile = (f: string) => /from\s+['"]svelte\/store['"]/.test(readFileSync(f, 'utf8'));
  const styled = (await svelteCss(app.root, 'injected')) === 'injected';
  const components = app.files.filter((f) => f.endsWith('.svelte')).map((f) => svelteComponent(f, readFileSync(f, 'utf8'), (spec) => {
    const target = resolve(dirname(f), spec);
    return [target + '.ts', target + '/index.ts'].some((t) => existsSync(t) && isStoreFile(t));
  }, styled ? createRequire(join(app.root, 'package.json'))('svelte/compiler').compile : undefined));
  return { components, modules: app.sources, root: rootComponent(app) };
}

/** The component the entry starts the app with: `svelteNative(App)`. */
function rootComponent(app: AppSources): string {
  const rootImport = /svelteNative(?:NoFrame)?\(\s*(\w+)/.exec(app.entryText)?.[1];
  const rootFile = rootImport && new RegExp(`import\\s+${rootImport}\\s+from\\s+['"]([^'"]+)['"]`).exec(app.entryText)?.[1];
  if (!rootFile) throw new Error(`${app.entry}: no svelteNative(Component)`);
  return basename(rootFile, '.svelte');
}

/**
 * Where the app's Svelte puts a component's `<style>` (`compilerOptions.css` of svelte.config.js, else the version's
 * default): `injected` styles svelte-native adds when the component mounts; `external` ones svelte-loader drops unless
 * the app emits them itself, as NativeScript's webpack configuration does not.
 */
async function svelteCss(app: string, fallback: 'injected' | 'external'): Promise<string> {
  const file = ['svelte.config.js', 'svelte.config.mjs', 'svelte.config.cjs'].map((f) => join(app, f)).find((f) => existsSync(f));
  if (!file) return fallback;
  const config = await import(pathToFileURL(file).href);
  const css = (config.default ?? config)?.compilerOptions?.css;
  return css === true ? 'injected' : css === false ? 'external' : typeof css === 'string' ? css : fallback;
}
