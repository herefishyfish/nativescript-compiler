// The app's CSS as its NativeScript build ships it: the app's own PostCSS
// chain, run by its own bundler's loaders (worker.ts), parsed by rework-css
// into the AST core reads. Core keeps only rulesets, @media and @keyframes
// from that AST (style-scope's _populateRules); the kit gets those, as CSS text.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { ComponentStyle } from '../api/ir.ts';
import { BIN } from '../driver/paths.ts';

export type CssNode = { type: 'rule'; selectors: string[]; declarations: CssDeclaration[] } | { type: 'media'; media: string; rules: CssNode[] } | { type: 'keyframes'; name: string; vendor?: string; keyframes: { type: string; values?: string[]; declarations?: CssDeclaration[] }[] } | { type: string; [key: string]: unknown };
type CssDeclaration = { type: string; property?: string; value?: string };
export type Stylesheet = { file: string; css: string; ast: { type: 'stylesheet'; stylesheet: { rules: CssNode[] } } };

/** The NativeScript CLI's library, which the bundlers read nativescript.config.ts through. */
function cliLibrary(app: string): string {
	const fromEnv = process.env.NS_CLI_LIB;
	if (fromEnv && existsSync(fromEnv)) return fromEnv;
	for (let dir = resolve(app); ; dir = dirname(dir)) {
		const local = join(dir, 'node_modules', 'nativescript', 'lib', 'nativescript-cli-lib.js');
		if (existsSync(local)) return local;
		if (dirname(dir) === dir) break;
	}
	const probeDir = (dir: string): string | null => {
		if (!dir) return null;
		const beside = join(dir, 'node_modules', 'nativescript', 'lib', 'nativescript-cli-lib.js');
		if (existsSync(beside)) return beside;
		for (const bin of process.platform === 'win32' ? ['ns.cmd', 'ns'] : ['ns']) {
			const ns = join(dir, bin);
			if (!existsSync(ns)) continue;
			try {
				const real = dirname(realpathSync(ns));
				for (const candidate of [join(real, '..', 'lib', 'nativescript-cli-lib.js'), join(real, 'node_modules', 'nativescript', 'lib', 'nativescript-cli-lib.js')]) {
					if (existsSync(candidate)) return candidate;
				}
			} catch {}
		}
		return null;
	};
	for (const dir of (process.env.PATH ?? '').split(delimiter)) {
		const found = probeDir(dir);
		if (found) return found;
	}
	const besideNode = probeDir(dirname(process.execPath));
	if (besideNode) return besideNode;
	throw new Error("the NativeScript CLI (ns) is needed: its library reads nativescript.config.ts for the app's bundler");
}

/**
 * Each stylesheet the app's build applies, in the order core adds them:
 * app.css (or its platform or Sass variant), then `imported` (stylesheets
 * modules import, in evaluation order); and the `define` replacements the
 * app's bundler reads its sources with.
 */
export function appStylesheets(app: string, platform: 'ios' | 'android', imported: string[] = [], components: readonly ComponentStyle[] = []): { sheets: Stylesheet[]; defines: Record<string, string> | undefined } {
	const dir = mkdtempSync(join(tmpdir(), 'ns-compiled-css-'));
	const out = join(dir, 'sheets.json');
	const self = fileURLToPath(import.meta.url);
	const worker = join(dirname(self), self.endsWith('.js') ? 'worker.js' : 'worker.ts');
	// Components' stylesheets have no file of their own: the worker reads their text from here, by their paths.
	const virtual = join(dir, 'components.json');
	writeFileSync(virtual, JSON.stringify(Object.fromEntries(components.map((c) => [resolve(c.file), c.css]))));
	const ancestorNodeModules: string[] = [];
	for (let d = resolve(app); ; d = dirname(d)) {
		const nm = join(d, 'node_modules');
		if (existsSync(nm)) ancestorNodeModules.push(nm);
		if (dirname(d) === d) break;
	}
	const nodePath = [...ancestorNodeModules, ...(process.env.NODE_PATH ? [process.env.NODE_PATH] : [])].join(delimiter);
	try {
		try {
			execFileSync(process.execPath, [...stripTypes(), worker, out, cliLibrary(app), platform, ...imported.map((f) => resolve(f))], { cwd: resolve(app), stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, NS_COMPILED_COMPONENT_CSS: virtual, ...(nodePath ? { NODE_PATH: nodePath } : {}) } });
		} catch (e) {
			const reported = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')).error : undefined;
			throw reported ? new Error(reported) : e;
		}
		const result = JSON.parse(readFileSync(out, 'utf8'));
		return { sheets: result.sheets, defines: result.defines };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/**
 * The stylesheets the app's modules import (`import './theme.css'`), in the
 * order they evaluate from `entry`: a module's imports in source order, each
 * module's own before the module. A component's own stylesheets (`components`,
 * by the module that adds them) follow its imports, as its module adds them
 * when it evaluates. `extensions`: the framework's component file extensions
 * a specifier may leave out (`ModuleRules.componentExtensions`).
 */
export function importedStylesheets(entry: string, appDir: string, components: readonly ComponentStyle[] = [], extensions: readonly string[] = []): string[] {
	const owned = new Map<string, string[]>();
	for (const c of components) {
		const owner = resolve(c.file.replace(/\.style\d+\.css$/, ''));
		owned.set(owner, [...(owned.get(owner) ?? []), c.file]);
	}
	const sheets: string[] = [];
	const visited = new Set<string>();
	const resolveModule = (from: string, spec: string) => {
		const base = spec.startsWith('~/') || spec.startsWith('@/') ? join(appDir, spec.slice(2)) : spec.startsWith('.') ? join(dirname(from), spec) : null;
		if (!base) return null;
		return ['', '.ts', '.tsx', '.js', ...extensions, '/index.ts', '/index.js'].map((ext) => base + ext).find((f) => existsSync(f) && statSync(f).isFile()) ?? null;
	};
	const walk = (file: string) => {
		visited.add(file);
		const text = readFileSync(file, 'utf8');
		for (const m of text.matchAll(/^\s*import\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/gm)) {
			const target = resolveModule(file, m[1]);
			if (!target) continue;
			if (/\.s?css$/.test(target)) {
				if (!sheets.includes(target)) sheets.push(target);
			} else if (!visited.has(target)) walk(target);
		}
		for (const own of owned.get(resolve(file)) ?? []) if (!sheets.includes(own)) sheets.push(own);
	};
	walk(entry);
	return sheets;
}

/** Web-only pseudo-elements that NativeScript's selector engine never matches (e.g. Tailwind's `::before`/`::after`/`::backdrop` preflight rules). */
const WEB_ONLY_PSEUDO = /::(?:before|after|backdrop|placeholder|marker|selection|first-line|first-letter|-webkit-[\w-]+|-moz-[\w-]+)/i;

/** Splits a comma-separated selector list at top-level parentheses/brackets. */
function splitSelectorList(input: string): string[] {
	const parts: string[] = [];
	let depth = 0,
		start = 0;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i];
		if (ch === '(' || ch === '[') depth++;
		else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
		else if (ch === ',' && depth === 0) {
			parts.push(input.slice(start, i).trim());
			start = i + 1;
		}
	}
	parts.push(input.slice(start).trim());
	return parts.filter(Boolean);
}

/**
 * Strips `:not(...)` and inspects `:is(...)` / `:where(...)` functional pseudo-classes:
 * - `:not(...)` is removed so positive platform-class checks never misread negations.
 * - `:is(a, b)` / `:where(a, b)` is dead ONLY when every alternative inside it is dead for `platform`.
 */
function hasDeadPlatformSelector(selector: string, platform: 'ios' | 'android'): boolean {
	const deadRe = platform === 'ios' ? /\.ns-android(?:-\d+)?(?![\w-])/ : /\.ns-(?:ios|visionos)(?:-\d+)?(?![\w-])/;
	let outside = '';
	for (let i = 0; i < selector.length; ) {
		const rest = selector.slice(i);
		const m = /^:(not|is|where)\(/i.exec(rest);
		if (m) {
			const fn = m[1].toLowerCase();
			let depth = 1;
			let j = i + m[0].length;
			const innerStart = j;
			while (j < selector.length && depth > 0) {
				if (selector[j] === '(') depth++;
				else if (selector[j] === ')') depth--;
				j++;
			}
			const inner = selector.slice(innerStart, depth === 0 ? j - 1 : j);
			if (fn === 'is' || fn === 'where') {
				const alts = splitSelectorList(inner);
				if (alts.length > 0 && alts.every((alt) => hasDeadPlatformSelector(alt, platform))) return true;
			}
			i = j;
		} else {
			outside += selector[i++];
		}
	}
	return deadRe.test(outside);
}

function isDeadSelector(selector: string, platform?: 'ios' | 'android'): boolean {
	if (WEB_ONLY_PSEUDO.test(selector)) return true;
	if (!platform) return false;
	return hasDeadPlatformSelector(selector, platform);
}

function cleanDeclarations(declarations: CssDeclaration[] | undefined): CssDeclaration[] {
	if (!declarations?.length) return [];
	const cleaned: CssDeclaration[] = [];
	for (const d of declarations) {
		if (d.type !== 'declaration' || !d.property) continue;
		cleaned.push({ type: 'declaration', property: d.property, value: d.value ?? '' });
	}
	return cleaned;
}

function pruneCssNodes(nodes: CssNode[], platform?: 'ios' | 'android'): CssNode[] {
	const out: CssNode[] = [];
	for (const node of nodes) {
		if (node.type === 'import') throw new Error(`@import ${(node as { import?: string }).import}: the build leaves it for core to load at run time`);
		if (node.type === 'comment') continue;
		if (node.type === 'rule') {
			const rule = node as Extract<CssNode, { type: 'rule' }>;
			const selectors = (rule.selectors ?? []).filter((s) => !isDeadSelector(s, platform));
			const declarations = cleanDeclarations(rule.declarations);
			if (!selectors.length || !declarations.length) continue;
			out.push({ type: 'rule', selectors, declarations });
			continue;
		}
		if (node.type === 'media') {
			const media = node as Extract<CssNode, { type: 'media' }>;
			const inner = pruneCssNodes(media.rules ?? [], platform);
			if (!inner.length) continue;
			out.push({ type: 'media', media: media.media, rules: inner });
			continue;
		}
		if (node.type === 'keyframes') {
			const kf = node as Extract<CssNode, { type: 'keyframes' }>;
			const keyframes = (kf.keyframes ?? [])
				.filter((k) => k.type !== 'comment')
				.map((k) => ({ type: k.type, ...(k.values ? { values: k.values } : {}), ...(k.declarations ? { declarations: cleanDeclarations(k.declarations) } : {}) }));
			out.push({ type: 'keyframes', name: kf.name, ...(kf.vendor ? { vendor: kf.vendor } : {}), keyframes });
			continue;
		}
		// Preserve any other at-rule verbatim, stripping parser position metadata.
		const { position: _pos, ...rest } = node as Record<string, unknown>;
		out.push(rest as CssNode);
	}
	return out;
}

/**
 * The stylesheets as one pruned AST, as their NativeScript build ships them (`css2json-loader`'s
 * rework-css AST without positions): core applies it as it is, `@media` and `@keyframes`
 * included, where core's own runtime parser would drop every at-rule but `@import`.
 * Losslessly strips comments, web-only pseudo-element selectors (`::before`/`::after`/`::backdrop`),
 * opposite-platform selectors (`.ns-android` on iOS, `.ns-ios`/`.ns-visionos` on Android), and empty rules.
 */
export function kitAst(sheets: Stylesheet[], platform?: 'ios' | 'android'): string {
	const rules: CssNode[] = [];
	for (const sheet of sheets) rules.push(...pruneCssNodes(sheet.ast.stylesheet.rules, platform));
	return JSON.stringify({ type: 'stylesheet', stylesheet: { rules } }) + '\n';
}

/** The installed package's type-stripping hook, which a child process under node_modules needs to run the compiler's .ts. */
function stripTypes(): string[] {
	const hook = join(BIN, 'strip-types.js');
	return !fileURLToPath(import.meta.url).endsWith('.js') && existsSync(hook) ? ['--import', pathToFileURL(hook).href] : [];
}
