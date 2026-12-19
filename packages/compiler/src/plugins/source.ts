import ts from 'typescript';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, lstatSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { ActiveAdapter } from '../adapters/active.ts';
import { releaseOptions } from '../targets/resources.ts';
import { byName, compareVersions } from '../program/order.ts';
import { buildCache } from '../program/build-caches.ts';
import { cacheDir } from '../driver/paths.ts';
import { compiledEnv } from '../program/env.ts';
import { workspaceTarget } from './resolve.ts';

/**
 * A plugin's TypeScript source, as the release build compiles it instead of
 * the JavaScript npm installed: the repository and revision the published
 * package was built from, fetched into a cache and checked against the
 * published files, with each published file mapped to the source file it
 * was compiled from.
 *
 * The revision is the package's `gitHead`, else a release tag, else the
 * commit that set the published version in the package's package.json. A
 * project can point a package at a local checkout instead
 * (`nativescript.config.ts`: `release.pluginSources`), and can
 * carry source-level patches for it (`compiled/patches/<pkg>+<version>.patch`,
 * paths relative to the package's directory in its repository; not under
 * `patches/`, where patch-package would apply them to the installed package).
 */
export interface PluginSource {
	name: string;
	version: string;
	/** The installed package. */
	dir: string;
	/** Where the source lives: the cache checkout, a patched copy of its package directory, or the override. */
	root: string;
	repo: string | null;
	rev: string | null;
	/** Installed JavaScript file → the TypeScript file it was compiled from (null: none found). */
	files: Map<string, string | null>;
	/** Unpatched checkout files before a compiled/patches patch was applied, so verification can still check the base revision. */
	unpatchedFiles?: Map<string, string | null>;
	/** An installed file bundling several sources (an ES module package's `fesm2022/x.mjs`) → the sources its map lists. */
	bundles: Map<string, BundleSources>;
	/** The installed files whose source has been checked, as the build reaches them. */
	checked: Set<string>;
	/** Declarations of the package's native API next to its source (`typings/ios.d.ts`). */
	typings: string[];
	/** How the source was checked: against the published files, not at all (an override), or not needed (npm installed it with the files built from it). */
	verified: 'published' | 'override' | 'shipped';
}

/** What a bundle's source map lists: each source as the checkout has it (null: not there) and as the bundle was built from it. */
export interface BundleSources {
	listed: string[];
	files: (string | null)[];
	contents: (string | null)[];
	/** Unpatched checkout files before a compiled/patches patch was applied, so bundle verification still checks the base revision. */
	unpatchedFiles?: (string | null)[];
}

export interface SourceOptions {
	app: string;
	platform: 'ios' | 'android';
	cache?: string;
	overrides?: Record<string, string>;
	say?: (message: string) => void;
}

const DEFAULT_CACHE = cacheDir('plugins');

export class PluginSources {
	private packages = new Map<string, PluginSource>();
	private byFile = new Map<string, string>();
	private shippedCache = new Map<string, boolean>();
	readonly options: SourceOptions;

	constructor(options: SourceOptions) {
		this.options = options;
	}

	/** Whether `dir` ships its own TypeScript source (not a git-cloned plugin whose `.d.ts` declarations differ from its `.ts` source). */
	hasOrShipsSource(dir: string): boolean {
		const key = resolve(dir);
		let cached = this.shippedCache.get(key);
		if (cached === undefined) {
			try {
				const pkg = JSON.parse(readFileSync(join(key, 'package.json'), 'utf8'));
				cached = shipsSource(key, pkg);
			} catch {
				cached = false;
			}
			this.shippedCache.set(key, cached);
		}
		return cached;
	}

	/** Whether `dir` has already been acquired by a value import in this build. */
	has(dir: string): boolean {
		return this.packages.has(resolve(dir));
	}

	/** Every package acquired so far. */
	all(): PluginSource[] {
		return [...this.packages.values()];
	}

	/** The package installed at `dir`, acquired on first use. A link to a workspace package is that package's folder. */
	get(dir: string): PluginSource {
		const key = workspaceTarget(resolve(dir));
		let source = this.packages.get(key);
		if (!source) {
			source = acquire(key, this.options);
			this.packages.set(key, source);
			for (const js of source.files.keys()) this.byFile.set(js, key);
		}
		return source;
	}

	/** The source file an installed JavaScript file was compiled from; null for a file of no acquired package. */
	sourceOf(jsFile: string): string | null {
		const js = resolve(jsFile);
		if (/\.tsx?$/.test(js) && !js.endsWith('.d.ts') && existsSync(js)) return js;
		const owner = this.byFile.get(js);
		if (!owner) return null;
		const source = this.packages.get(owner)!;
		const src = source.files.get(js);
		if (!src) throw new Error(`${source.name}: ${relative(source.dir, js)} ${noSource(source, js)}`);
		return src;
	}

	/**
	 * Checks source files the build compiles against the published files they
	 * were built from, once each: what is compiled is what npm installed.
	 */
	verify(sources: Iterable<string>, onMismatch?: (message: string) => void) {
		const check = (fn: () => void) => {
			if (!onMismatch) {
				fn();
				return;
			}
			try {
				fn();
			} catch (e) {
				onMismatch((e as Error).message.split('\n')[0]);
			}
		};
		for (const src of sources) {
			for (const source of this.packages.values()) {
				// A bundle is checked when any source it bundles is compiled: its entry may be an index that only re-exports.
				// When a dual-format package ships both CJS and ESM outputs for the same source, prefer the ESM output.
				const matches = [...source.files].filter(([j, s]) => s === src || !!source.bundles.get(j)?.files.includes(src)).map(([j]) => j);
				const js = matches.find((j) => isEsModule(j)) ?? matches[0];
				if (js && !source.checked.has(js) && source.verified === 'shipped') check(() => verifyMap(source.name, js, this.options.app, source.version));
				if (!js || src === js) continue;
				if (!source.checked.has(js) && source.verified === 'published') {
					const bundle = source.bundles.get(js);
					if (bundle) check(() => verifyBundle(source.name, js, bundle, this.options.app, source.version));
					else {
						const unpatched = source.unpatchedFiles?.get(js);
						if (!unpatched || unpatched === src || readFileSync(src, 'utf8') === readFileSync(unpatched, 'utf8')) {
							check(() => verify(source.name, js, src, this.options.app, source.version));
						}
					}
				}
				source.checked.add(js);
			}
		}
	}

	/** The package a source file belongs to. */
	packageOfSource(src: string): PluginSource | null {
		for (const source of this.packages.values()) if ([...source.files.values()].includes(src)) return source;
		return null;
	}
}

/** Why an installed file has no source to compile; for a bundle, which of its sources the checkout lacks. */
function noSource(source: PluginSource, js: string): string {
	const bundle = source.bundles.get(js);
	if (!bundle) {
		if (isCommonJsModule(js)) return `is a CommonJS-only JavaScript module with no TypeScript or ES module source; replace the package with a TypeScript module of the app in release.pluginReplacements['${source.name}']`;
		return `has no TypeScript source in ${source.root}; point release.pluginSources['${source.name}'] at a checkout of its source, or replace the package with a TypeScript module of the app in release.pluginReplacements['${source.name}']`;
	}
	const found = bundle.files.filter(Boolean).length;
	return `bundles ${bundle.listed.length} sources, ${found ? `${found} of them in ${source.root} but not its entry` : `none of them in ${source.root}`}; point release.pluginSources['${source.name}'] at a checkout of its source`;
}

/** `release.pluginSources` for `platform` from the project's nativescript.config.ts, paths resolved against the project. */
export function configuredOverrides(app: string, platform: 'ios' | 'android'): Record<string, string> {
	const sources = releaseOptions(app, platform).pluginSources;
	return Object.fromEntries(
		Object.entries(sources && typeof sources === 'object' ? sources : {}).map(([name, path]) => {
			if (typeof path !== 'string') throw new Error(`nativescript.config: release.pluginSources entries are 'package': 'path'`);
			return [name, resolve(app, path)];
		}),
	);
}

const writtenStrictness = buildCache(new Map<string, boolean>());

/**
 * Whether a source's own tsconfig (its `extends` followed) checks null: code written without it is translated as core is.
 * The build's framework adapter's runtime (`adapter`) is written strict.
 */
export function writtenStrict(file: string, adapter?: ActiveAdapter): boolean {
	if (adapter?.isRuntimeSource(file)) return true;
	if (/\.m?js$/.test(file)) return false;
	const strictness = writtenStrictness;
	for (let dir = dirname(file); dirname(dir) !== dir; dir = dirname(dir)) {
		const config = join(dir, 'tsconfig.json');
		if (!existsSync(config)) continue;
		if (!strictness.has(config)) {
			const o = ts.getParsedCommandLineOfConfigFile(config, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })?.options ?? {};
			strictness.set(config, !!(o.strictNullChecks ?? o.strict));
		}
		return strictness.get(config)!;
	}
	return true;
}

// ---------------------------------------------------------------- acquisition

function acquire(dir: string, options: SourceOptions): PluginSource {
	const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
	const name: string = pkg.name;
	const version: string = pkg.version;
	const say = options.say ?? (() => {});
	const override = options.overrides?.[name] ? resolve(options.app, options.overrides[name]) : undefined;
	let root: string;
	let repo: string | null = null;
	let rev: string | null = null;
	const shipped = !override && shipsSource(dir, pkg);
	const shippedJs = !override && !shipped && shipsJsSource(dir, pkg);
	const workspaceRoot = !override && !shipped && !shippedJs ? localWorkspaceSourceRoot(dir, pkg) : null;
	let fromMaps = false;
	let fromInstalledJs = false;
	if (override) {
		if (!existsSync(override)) throw new Error(`${name}: the source configured in release.pluginSources (${override}) does not exist`);
		root = override;
	} else if (shipped || shippedJs) {
		root = dir;
	} else if (workspaceRoot) {
		root = workspaceRoot;
	} else {
		const checkout = join(options.cache ?? DEFAULT_CACHE, `${name.replace(/\//g, '+')}@${version}`);
		repo = repositoryOf(pkg);
		if (!repo) {
			const extracted = extractSourcesContent(dir, checkout, name, version, options.app);
			if (!extracted) throw new Error(`${name}@${version}: package.json names no repository; point release.pluginSources['${name}'] at a checkout of its source`);
			root = extracted;
			fromMaps = true;
		} else {
			try {
				const fetched = fetch(checkout, repo, pkg, dir, say);
				repo = fetched.repo;
				rev = fetched.rev;
				root = join(checkout, 'repo');
			} catch (err) {
				const extracted = extractSourcesContent(dir, checkout, name, version, options.app);
				if (extracted) {
					root = extracted;
					fromMaps = true;
				} else if (canCompileInstalledEsm(dir, pkg, options.platform)) {
					root = dir;
					fromInstalledJs = true;
				} else {
					throw err;
				}
			}
		}
	}

	const repoFiles = listFiles(root);
	const packageDir = sourcePackageDir(repoFiles, name);
	const bundles = new Map<string, BundleSources>();
	let files = fromInstalledJs ? mapInstalledEsm(dir, pkg) : mapFiles(dir, root, repoFiles, packageDir, bundles, pkg);

	// Source-level patches apply to a copy of the package's directory (or repo root when sources live in `src/<pkg>` outside `packages/<pkg>`).
	const patch = sourcePatch(options.app, `${name.replace(/\//g, '+')}+${version}.patch`);
	let unpatchedFiles: Map<string, string | null> | undefined;
	if (patch) {
		const text = readFileSync(patch, 'utf8');
		const firstTarget = /^---\s+a\/([^\s\n]+)/m.exec(text)?.[1];
		const patchBase = (firstTarget && packageDir && existsSync(join(packageDir, firstTarget)) ? packageDir : firstTarget && existsSync(join(root, firstTarget)) ? root : packageDir) ?? null;
		if (!patchBase) throw new Error(`${name}: ${relative(options.app, patch)} needs the package's directory in its source, which was not found`);
		const relBase = relative(root, patchBase);
		// The copy keeps the repository's layout below the patch's base; its name changes with that layout.
		const copy = join(override ? join(options.cache ?? DEFAULT_CACHE, 'overrides', name.replace(/\//g, '+')) : dirname(root), `patched-${createHash('sha1').update(`repo-layout\0${relBase}\0`).update(text).digest('hex').slice(0, 12)}`);
		const targetDir = relBase ? join(copy, relBase) : copy;
		if (!existsSync(join(copy, '.applied'))) {
			rmSync(copy, { recursive: true, force: true });
			mkdirSync(targetDir, { recursive: true });
			cpSync(patchBase, targetDir, { recursive: true, filter: (f) => !f.includes(`${sep}node_modules`) && !f.includes(`${sep}.git`) });
			if (relBase) {
				for (const f of readdirSync(root, { withFileTypes: true }).sort(byName)) {
					if (f.isFile() && (/^tsconfig.*\.json$/.test(f.name) || f.name.endsWith('.d.ts'))) cpSync(join(root, f.name), join(copy, f.name));
				}
			}
			try {
				execFileSync('git', ['apply', '--ignore-space-change', '--ignore-whitespace', '-p1', resolve(patch)], { cwd: targetDir, stdio: 'pipe' });
			} catch (e) {
				const err = e as { stderr?: Buffer; stdout?: Buffer };
				throw new Error(`${name}: ${relative(options.app, patch)} does not apply to the source at ${rev ?? override}:\n${err.stderr?.toString() || err.stdout?.toString() || e}`);
			}
			writeFileSync(join(copy, '.applied'), patch);
		}
		unpatchedFiles = files;
		files = new Map([...files].map(([js, src]) => [js, src?.startsWith(root + sep) ? join(copy, relative(root, src)) : src]));
		for (const b of bundles.values()) {
			b.unpatchedFiles = b.files;
			b.files = b.files.map((f) => (f?.startsWith(root + sep) ? join(copy, relative(root, f)) : f));
		}
		root = copy;
		say(`${name}: ${relative(options.app, patch)} applied to its source`);
	}

	const mapped = [...files.values()].filter((f): f is string => !!f);
	// A package that is only its source (a workspace package) has no installed files to map: its typings are beside its source.
	const typings = typingsNear(mapped.length || !shipped ? mapped : repoFiles.filter((f) => /\.tsx?$/.test(f) && !f.endsWith('.d.ts')), options.platform, root);
	say(`${name}@${version}: source from ${override ? `${override} (not verified: a configured source)` : shipped ? 'the package (it ships its TypeScript)' : shippedJs ? 'the package (pure JavaScript ES modules)' : fromInstalledJs ? 'installed ES modules (no matching git revision)' : workspaceRoot ? `${workspaceRoot} (local workspace source)` : fromMaps ? 'installed source maps (sourcesContent)' : `${repo} @ ${rev!.slice(0, 7)}`}`);
	return { name, version, dir, root, repo, rev, files, unpatchedFiles, bundles, typings, checked: new Set(), verified: override ? 'override' : shipped || shippedJs || fromInstalledJs || workspaceRoot ? 'shipped' : 'published' };
}

/**
 * Fallback for local tarballs, private packages, or untagged releases whose installed `.js.map`/`.mjs.map`
 * files embed TypeScript `sourcesContent`: validates each map against its installed JS with `verifyMap`,
 * extracts the `.ts`/`.tsx` sources into the plugin cache, and returns the extracted root directory.
 */
function extractSourcesContent(dir: string, checkout: string, name: string, version: string, app: string): string | null {
	const maps = listFiles(dir).filter((f) => /\.m?js\.map$/.test(f) && !f.includes(`${sep}platforms${sep}`) && !/\.(config|webpack)\.js\.map$/.test(f));
	const collected: { js: string; map: string; raw: string; files: { rel: string; content: string }[] }[] = [];
	for (const map of maps) {
		const js = map.slice(0, -'.map'.length);
		if (!existsSync(js)) continue;
		let raw: string;
		let parsed: { sources?: unknown; sourcesContent?: unknown };
		try {
			raw = readFileSync(map, 'utf8');
			parsed = JSON.parse(raw);
		} catch {
			continue;
		}
		if (!Array.isArray(parsed.sources) || !Array.isArray(parsed.sourcesContent)) continue;
		const files: { rel: string; content: string }[] = [];
		for (let k = 0; k < parsed.sources.length; k++) {
			const s = parsed.sources[k];
			const c = parsed.sourcesContent[k];
			if (typeof s !== 'string' || typeof c !== 'string' || !/\.tsx?$/.test(s) || s.endsWith('.d.ts')) continue;
			const parts = s
				.replace(/^[a-zA-Z]+:\/\/[^/]*\//, '')
				.replace(/\\/g, '/')
				.split('/')
				.filter((p) => p && p !== '.' && p !== '..');
			if (!parts.length) continue;
			files.push({ rel: parts.join(sep), content: c });
		}
		if (files.length) collected.push({ js, map, raw, files });
	}
	if (!collected.length) return null;
	// Require at least one package entry file (index.ios.js / index.android.js / index.js / pkg.main) to have embedded sources,
	// so partial source maps (e.g. only an `angular/` sub-entry) do not mask a missing main-entry fetch.
	const entryBases = new Set<string>(['index']);
	try {
		const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
		const addEntry = (e: unknown) => {
			if (typeof e === 'string') entryBases.add(e.replace(/^\.\//, '').replace(/\.(ios|android)?\.m?js$/, ''));
			else if (e && typeof e === 'object') for (const v of Object.values(e)) addEntry(v);
		};
		addEntry(pkg.main);
		addEntry(pkg.module);
		if (pkg.exports?.['.']) addEntry(pkg.exports['.']);
	} catch {}
	const hasMainEntry = collected.some((entry) => {
		const rel = relative(dir, entry.js).replace(/\\/g, '/').replace(/\.(ios|android)?\.m?js$/, '');
		return entryBases.has(rel);
	});
	if (!hasMainEntry) return null;
	// Verify every source map against its installed JS before trusting its embedded sourcesContent.
	for (const entry of collected) verifyMap(name, entry.js, app, version);
	const hasher = createHash('sha1');
	for (const entry of collected) hasher.update(`${relative(dir, entry.map)}\0${entry.raw}\0`);
	const extracted = join(checkout, `extracted-${hasher.digest('hex').slice(0, 12)}`);
	if (!existsSync(join(extracted, '.extracted'))) {
		rmSync(extracted, { recursive: true, force: true });
		mkdirSync(extracted, { recursive: true });
		for (const entry of collected) {
			for (const f of entry.files) {
				const dest = resolve(extracted, f.rel);
				if (!dest.startsWith(extracted + sep)) continue;
				mkdirSync(dirname(dest), { recursive: true });
				writeFileSync(dest, f.content);
			}
		}
		writeFileSync(join(extracted, 'package.json'), JSON.stringify({ name, version }));
		writeFileSync(join(extracted, '.extracted'), 'ok');
	}
	return extracted;
}

/**
 * When a local workspace-built package (`file:../../dist/packages/foo`, whose real path is outside `node_modules`)
 * emits source maps pointing to its live TypeScript sources on disk (`../../../packages/foo/index.ts`), returns
 * that workspace package's directory so the compiler compiles the local source directly instead of cloning a remote.
 */
function localWorkspaceSourceRoot(dir: string, pkg: any): string | null {
	let real: string;
	try {
		real = realpathSync(dir);
	} catch {
		return null;
	}
	if (real.includes(`${sep}node_modules${sep}`)) return null;
	const main = typeof pkg.main === 'string' ? pkg.main.replace(/\.js$/, '') : 'index';
	const candidates = [
		`${main}.js.map`,
		`${main}.ios.js.map`,
		`${main}.android.js.map`,
		'index.js.map',
		'index.ios.js.map',
		'index.android.js.map',
	].map((f) => resolve(real, f));
	for (const map of candidates) {
		if (!existsSync(map)) continue;
		try {
			const first = JSON.parse(readFileSync(map, 'utf8')).sources?.[0];
			if (typeof first !== 'string' || !/\.tsx?$/.test(first)) continue;
			const src = resolve(dirname(map), first);
			if (!existsSync(src) || src.includes(`${sep}node_modules${sep}`)) continue;
			for (let d = dirname(src); dirname(d) !== d; d = dirname(d)) {
				const manifest = join(d, 'package.json');
				if (!existsSync(manifest)) continue;
				try {
					if (JSON.parse(readFileSync(manifest, 'utf8')).name === pkg.name) return d;
				} catch {
					/* invalid json */
				}
			}
			return dirname(src);
		} catch {
			/* ignore malformed map */
		}
	}
	return null;
}

/** Whether the package's own TypeScript is installed with it (via its main file's source map, or a matching `.ts` source beside/under `src/`/`lib/`). */
function shipsSource(dir: string, pkg: any): boolean {
	const main = resolve(dir, typeof pkg.main === 'string' ? pkg.main : 'index.js');
	if (/\.tsx?$/.test(main) && !main.endsWith('.d.ts') && existsSync(main) && lstatSync(main).isFile()) return true;
	const map = (main.endsWith('.js') ? main : main + '.js') + '.map';
	if (existsSync(map)) {
		try {
			const first = JSON.parse(readFileSync(map, 'utf8')).sources?.[0];
			if (typeof first === 'string' && /\.tsx?$/.test(first)) {
				const src = resolve(dirname(map), first);
				if (src.startsWith(dir + sep) && existsSync(src)) return true;
			}
		} catch {
			/* ignore malformed map */
		}
	}
	const rel = relative(dir, main).replace(/\.m?js$/, '');
	const stripped = rel.replace(/^(?:dist|lib|build|out|esm|cjs|mjs)(?:[\\/](?:esm|esm5|cjs|mjs|es|es5|es2015|es2020|es2022|node|browser|src))?[\\/]/, '');
	const candidates = stripped !== rel ? [rel, join('src', stripped), stripped] : [rel, join('src', rel)];
	return candidates.some((base) => ['.ts', '.tsx', '.ios.ts', '.android.ts'].some((ext) => {
		const p = join(dir, base + ext);
		return !p.endsWith('.d.ts') && existsSync(p) && lstatSync(p).isFile();
	}));
}

/**
 * Whether an installed package is pure JavaScript (ships `src/*.js`, or ships JS with no repository to clone
 * and no `.ts`/`.tsx` sources or TypeScript source maps), so its installed ES modules can be compiled directly.
 */
function shipsJsSource(dir: string, pkg: any): boolean {
	const files = listFiles(dir);
	if (files.some((f) => /\.tsx?$/.test(f) && !f.endsWith('.d.ts'))) return false;
	const srcDir = join(dir, 'src');
	const hasJsInSrc = existsSync(srcDir) && lstatSync(srcDir).isDirectory() && files.some((f) => f.startsWith(srcDir + sep) && /\.m?js$/.test(f));
	const hasAnyJs = hasJsInSrc || (!repositoryOf(pkg) && files.some((f) => /\.m?js$/.test(f)));
	if (!hasAnyJs) return false;
	for (const f of files) {
		if (!f.endsWith('.js.map')) continue;
		try {
			const sources: unknown[] = JSON.parse(readFileSync(f, 'utf8')).sources ?? [];
			if (sources.some((s) => typeof s === 'string' && /\.tsx?$/.test(s))) return false;
		} catch {
			/* ignore malformed map */
		}
	}
	return true;
}

/** Whether a JavaScript file uses CommonJS syntax (`require(...)` or unconditional `module.exports`/`exports.`). */
function isCommonJsModule(js: string): boolean {
	try {
		const text = readFileSync(js, 'utf8');
		if (/(?:^|\n)\s*(?:import\s|export\s)/.test(text)) return false;
		if (/\brequire\s*\(/.test(text)) return true;
		// Standard UMD default export guard (`if (typeof module !== 'undefined' && module.exports) { module.exports = X; }`) can be desugared to ESM.
		const stripped = text.replace(/if\s*\(\s*typeof\s+module\s*!==?\s*['"]undefined['"]\s*&&\s*module\.exports\s*\)\s*(?:\{\s*module\.exports\s*=\s*[^;{}]+;?\s*\}|module\.exports\s*=\s*[^;]+;?)/g, '');
		return /\b(?:module\.exports|exports\.[A-Za-z_$])/.test(stripped);
	} catch {
		return false;
	}
}

/** Whether an installed package's entry for `platform` is a clean ES module that can be compiled directly as JS. */
function canCompileInstalledEsm(dir: string, pkg: any, platform: 'ios' | 'android'): boolean {
	const base = typeof pkg.main === 'string' ? pkg.main.replace(/\.m?js$/, '') : 'index';
	const candidates = [`${base}.${platform}.js`, `${base}.js`, `${base}.mjs`, `index.${platform}.js`, 'index.js', 'index.mjs'].map((f) => resolve(dir, f));
	const entry = candidates.find(existsSync);
	return !!entry && isEsModule(entry, pkg);
}

/** Maps every non-platform-binary ES module JS file in `dir` directly to itself. */
function mapInstalledEsm(dir: string, pkg: any): Map<string, string | null> {
	const out = new Map<string, string | null>();
	for (const f of listFiles(dir)) {
		if (!/\.m?js$/.test(f) || f.includes(`${sep}platforms${sep}`) || /\.(config|webpack)\.js$/.test(f)) continue;
		out.set(f, isEsModule(f, pkg) ? f : null);
	}
	return out;
}

/** Whether a JavaScript file can be compiled directly as an ES module (not CommonJS). */
function isEsModule(js: string, pkg?: any): boolean {
	try {
		const text = readFileSync(js, 'utf8');
		if (js.endsWith('.mjs')) return true;
		if (/\b(?:module\.exports|exports\.[A-Za-z_$]|require\s*\()/.test(text) && !/(?:^|\n)\s*(?:import\s|export\s)/.test(text)) return false;
		return pkg?.type === 'module' || /(?:^|\n)\s*(?:import\s|export\s)/.test(text);
	} catch {
		return false;
	}
}

/** The repository URL a package.json names: `repository`, else its issue tracker's or homepage's repository. */
export function repositoryOf(pkg: any): string | null {
	const raw = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
	const candidates = [raw, pkg.bugs?.url?.replace(/\/issues\/?$/, ''), pkg.homepage].filter((x): x is string => typeof x === 'string');
	for (let url of candidates) {
		url = url
			.replace(/^git\+/, '')
			.replace(/^git:\/\//, 'https://')
			.replace(/^github:/, 'https://github.com/')
			.replace(/#.*$/, '');
		if (/^[\w-]+\/[\w.-]+$/.test(url)) url = `https://github.com/${url}`;
		const gh = /^(?:https?:\/\/|ssh:\/\/git@|git@)github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url);
		if (gh) return `https://github.com/${gh[1]}/${gh[2]}.git`;
		if (/^https?:\/\/.+\.git$/.test(url) || url.startsWith('file://')) return url;
	}
	return null;
}

// The commit graph off: a blobless clone's graph can list a commit its object database lacks (git 2.50), so `log -p` over it fails
// as corruption and the package falls back to its JavaScript.
function git(cwd: string, args: string[]): string {
	return execFileSync('git', ['-c', 'core.commitGraph=false', '-c', 'core.longpaths=true', '-c', 'advice.detachedHead=false', '-c', 'filter.lfs.smudge=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false', ...args], {
		cwd,
		encoding: 'utf8',
		env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' },
		stdio: ['ignore', 'pipe', 'pipe'],
		maxBuffer: 256 << 20,
	}).trim();
}

/** The package.json at `ref` that names the package: the one in the folder its `repository.directory` names, else any. */
function treeHasPackage(dir: string, ref: string, pkg: any): string | null {
	const declared = typeof pkg.repository?.directory === 'string' ? `${pkg.repository.directory.replace(/^\.\/|\/+$/g, '')}/package.json` : null;
	if (declared) {
		try {
			if (JSON.parse(git(dir, ['show', `${ref}:${declared}`])).name === pkg.name) return declared;
		} catch {
			/* not at that path at this revision */
		}
	}
	const manifests = git(dir, ['ls-tree', '-r', '--name-only', ref])
		.split('\n')
		.filter((f) => /(^|\/)package\.json$/.test(f) && !f.includes('node_modules/'));
	return (
		manifests.find((f) => {
			try {
				return JSON.parse(git(dir, ['show', `${ref}:${f}`])).name === pkg.name;
			} catch {
				return false;
			}
		}) ?? null
	);
}

/**
 * The remote's default branch. Git before 2.48 does not record `origin/HEAD` on fetch, so where it is missing the remote is
 * asked (`remote set-head --auto`).
 */
function defaultBranch(dir: string): string {
	const read = () => git(dir, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).replace(/^origin\//, '');
	try {
		return read() || 'HEAD';
	} catch {
		git(dir, ['remote', 'set-head', 'origin', '--auto']);
		return read() || 'HEAD';
	}
}

/** Clones (blobless) into `checkout/repo` at the package's revision, once; returns the repository and revision. */
function fetch(checkout: string, primaryRepo: string, pkg: any, pkgDir: string, say: (m: string) => void): { repo: string; rev: string } {
	const meta = join(checkout, 'source.json');
	if (existsSync(meta)) {
		const parsed = JSON.parse(readFileSync(meta, 'utf8'));
		return { repo: parsed.repo ?? primaryRepo, rev: parsed.rev };
	}
	const dir = join(checkout, 'repo');
	const head = pkg['git' + 'Head'];
	const short = pkg.name.split('/').pop();
	const wantedTags = [`${pkg.version}-${short}`, `v${pkg.version}`, `${pkg.version}`, `${pkg.name}@${pkg.version}`, `${short}@${pkg.version}`, `${short}-v${pkg.version}`, `${short}-${pkg.version}`];
	const fallbacks: { repo: string; own: string; commits: string[] }[] = [];

	for (const repo of [primaryRepo]) {
		rmSync(checkout, { recursive: true, force: true });
		mkdirSync(dir, { recursive: true });
		say(`${pkg.name}@${pkg.version}: fetching ${repo}`);
		git(dir, ['init', '-q']);
		git(dir, ['remote', 'add', 'origin', repo]);
		let rev: string | null = null;
		let how = '';
		if (typeof head === 'string' && /^[0-9a-f]{40}$/.test(head)) {
			try {
				git(dir, ['fetch', '-q', '--filter=blob:none', '--depth', '1', 'origin', head]);
				if (treeHasPackage(dir, head, pkg)) {
					rev = head;
					how = 'package.json gitHead';
				}
			} catch {
				/* not a directly fetchable ref on this remote */
			}
		}
		if (!rev) {
			try {
				const tags = git(dir, ['ls-remote', '--tags', 'origin'])
					.split('\n')
					.map((l) => l.split('\t')[1]?.replace(/^refs\/tags\//, ''))
					.filter(Boolean);
				const tag = wantedTags.find((t) => tags.includes(t));
				if (tag) {
					git(dir, ['fetch', '-q', '--filter=blob:none', '--depth', '1', 'origin', `refs/tags/${tag}:refs/tags/${tag}`]);
					const tagRev = git(dir, ['rev-list', '-n', '1', tag]);
					if (treeHasPackage(dir, tagRev, pkg)) {
						rev = tagRev;
						how = `tag ${tag}`;
					}
				}
			} catch {
				/* remote unreachable or no tags */
			}
		}
		if (!rev) {
			try {
				git(dir, ['fetch', '-q', '--filter=blob:none', 'origin']);
				if (typeof head === 'string' && /^[0-9a-f]{40}$/.test(head)) {
					try {
						git(dir, ['cat-file', '-e', `${head}^{commit}`]);
						if (treeHasPackage(dir, head, pkg)) {
							rev = head;
							how = 'package.json gitHead';
						}
					} catch {
						/* not in fetched branches */
					}
				}
				const branch = defaultBranch(dir);
				const ref = `origin/${branch}`;
				const own = treeHasPackage(dir, ref, pkg);
				if (!rev && own) {
					// Read recent package.json diffs in a single git invocation (avoids per-commit network fetches on blobless clones).
					const versionNeedle = `"version": "${pkg.version}"`;
					for (const scope of [ref, '--all']) {
						const log = git(dir, ['log', '-n', '100', '-p', '--format=__COMMIT__%H', scope, '--', own]);
						const matches: string[] = [];
						let current = '';
						for (const line of log.split('\n')) {
							if (line.startsWith('__COMMIT__')) current = line.slice('__COMMIT__'.length).trim();
							else if (current && line.startsWith('+') && line.includes(versionNeedle)) matches.push(current);
						}
						for (const c of matches.reverse()) {
							try {
								if (JSON.parse(git(dir, ['show', `${c}:${own}`])).version === pkg.version) {
									rev = c;
									how = `the commit that set version ${pkg.version} in ${own}`;
									break;
								}
							} catch {
								/* manifest did not parse at that commit */
							}
						}
						if (rev) break;
					}
					if (!rev) {
						const pkgSubdir = dirname(own);
						const major = String(pkg.version).split('.')[0];
						const candidates = git(dir, ['log', '-n', '25', '--format=%H', ref, '--', pkgSubdir === '.' ? own : pkgSubdir])
							.split('\n')
							.filter(Boolean)
							.filter((c) => {
								try {
									const v = String(JSON.parse(git(dir, ['show', `${c}:${own}`])).version ?? '');
									return v.split('.')[0] === major && compareVersions(v, pkg.version) <= 0;
								} catch {
									return false;
								}
							});
						if (candidates.length) fallbacks.push({ repo, own, commits: candidates });
					}
				}
			} catch {
				/* the remote unreachable or its default branch unknown */
			}
		}
		if (rev) {
			git(dir, ['checkout', '-q', rev]);
			writeFileSync(meta, JSON.stringify({ repo, rev, how }, null, 2));
			say(`${pkg.name}@${pkg.version}: ${repo} @ ${rev.slice(0, 7)} (${how})`);
			return { repo, rev };
		}
	}

	// A package published from a monorepo without pushing its version bump: the commit of the same major version whose
	// TypeScript matches the installed JavaScript.
	for (const fb of fallbacks) {
		rmSync(checkout, { recursive: true, force: true });
		mkdirSync(dir, { recursive: true });
		git(dir, ['init', '-q']);
		git(dir, ['remote', 'add', 'origin', fb.repo]);
		git(dir, ['fetch', '-q', '--filter=blob:none', 'origin']);
		const pkgSubdir = dirname(fb.own);
		const jsFiles = ['index.ios.js', 'index.android.js', 'common.js', 'index.js'].map((f) => join(pkgDir, f)).filter(existsSync);
		for (const c of fb.commits) {
			const ok =
				jsFiles.length > 0 &&
				jsFiles.every((js) => {
					const tsRel = (pkgSubdir === '.' ? '' : pkgSubdir + '/') + basename(js).replace(/\.js$/, '.ts');
					try {
						const srcText = git(dir, ['show', `${c}:${tsRel}`]);
						const jsText = readFileSync(js, 'utf8');
						const lowered = /@NativeClass\b/.test(srcText) ? lowerNativeClasses(srcText, tsRel) : srcText;
						return unexplained(normalize(lowered, tsRel, jsText), normalize(jsText, js, jsText)).length === 0;
					} catch {
						return false;
					}
				});
			if (ok) {
				const how = `commit matching published files in ${pkgSubdir}`;
				git(dir, ['checkout', '-q', c]);
				writeFileSync(meta, JSON.stringify({ repo: fb.repo, rev: c, how }, null, 2));
				say(`${pkg.name}@${pkg.version}: ${fb.repo} @ ${c.slice(0, 7)} (${how})`);
				return { repo: fb.repo, rev: c };
			}
		}
	}

	throw new Error(`${pkg.name}@${pkg.version}: no revision of ${primaryRepo} matches the published package (no gitHead, no release tag, no commit setting the version); point release.pluginSources['${pkg.name}'] at a checkout of its source`);
}

function listFiles(root: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const f of readdirSync(d).sort()) {
			if (f === 'node_modules' || f === '.git' || f.startsWith('patched-')) continue;
			const p = join(d, f);
			const st = lstatSync(p);
			if (st.isDirectory()) walk(p);
			else if (st.isFile()) out.push(p);
		}
	};
	walk(root);
	return out;
}

/** The directory of the package.json in the source that names the package. */
function sourcePackageDir(files: string[], name: string): string | null {
	const manifests = files.filter((f) => basename(f) === 'package.json').sort((a, b) => a.length - b.length);
	for (const m of manifests) {
		try {
			if (JSON.parse(readFileSync(m, 'utf8')).name === name) return dirname(m);
		} catch {
			/* not JSON */
		}
	}
	return null;
}

/**
 * Each runtime JavaScript file of the installed package → the TypeScript file it was compiled from. A file whose source
 * map lists several sources is a bundle of them, compiled from its entry.
 */
function mapFiles(dir: string, root: string, repoFiles: string[], packageDir: string | null, bundles: Map<string, BundleSources>, pkg?: any): Map<string, string | null> {
	const sources = repoFiles.filter((f) => /\.tsx?$/.test(f) && !f.endsWith('.d.ts'));
	const out = new Map<string, string | null>();
	const installed = listFiles(dir).filter((f) => /\.m?js$/.test(f) && !f.includes(`${sep}platforms${sep}`) && !/\.(config|webpack)\.js$/.test(f));
	// Pure-JavaScript package (no TypeScript source in package or checkout): compile installed ES modules and non-CommonJS scripts directly.
	if (sources.length === 0) {
		for (const js of installed) out.set(js, isEsModule(js, pkg) || !isCommonJsModule(js) ? js : null);
		return out;
	}
	const reexportTarget = (js: string): string | null => {
		try {
			const text = readFileSync(js, 'utf8');
			if (text.length > 512) return null;
			const m = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*export\s*(?:\*|\{[^}]*\})\s*from\s*['"](\.[^'"]+)['"];?\s*$/.exec(text);
			if (!m) return null;
			const target = resolve(dirname(js), m[1]);
			for (const candidate of [target, target + '.js', target + '.mjs', join(target, 'index.js'), join(target, 'index.mjs')]) {
				if (candidate.startsWith(dir + sep) && existsSync(candidate) && lstatSync(candidate).isFile()) return candidate;
			}
		} catch {
			/* unreadable */
		}
		return null;
	};
	const resolved = new Map<string, string | null>();
	const resolveOne = (js: string, seen = new Set<string>()): string | null => {
		if (resolved.has(js)) return resolved.get(js)!;
		if (seen.has(js)) return null;
		seen.add(js);
		const jsInSubdir = dirname(relative(dir, js)) !== '.';
		const isToolingPath = (f: string) => /(?:^|[\\/])(scripts|__tests__|tests?|specs?|examples?|demos?|benchmarks?)[\\/]/.test(relative(root, f));
		const bySuffix = (suffix: string, allowTooling = true) => {
			if (jsInSubdir && !suffix.includes(sep)) return null;
			const hits = sources.filter((f) => (allowTooling || !isToolingPath(f)) && (f === join(root, suffix) || f.endsWith(sep + suffix)));
			if (hits.length <= 1) return hits[0] ?? null;
			const inPkg = packageDir ? hits.filter((f) => f.startsWith(packageDir + sep)) : hits;
			if (inPkg.length === 1) return inPkg[0];
			if (packageDir && inPkg.includes(join(packageDir, suffix))) return join(packageDir, suffix);
			return (inPkg.length ? inPkg : hits).sort((a, b) => a.length - b.length)[0];
		};
		let src: string | null = null;
		const map = js + '.map';
		if (existsSync(map)) {
			const parsed = JSON.parse(readFileSync(map, 'utf8'));
			const listed: string[] = parsed.sources ?? [];
			// The longest tail of the listed path that names a file in the source.
			const inSource = (path: string) => {
				const parts = path
					.replace(/\\/g, '/')
					.split('/')
					.filter((p) => p && p !== '..' && p !== '.');
				for (let k = 0; k < parts.length; k++) {
					const f = bySuffix(parts.slice(k).join(sep));
					if (f) return f;
				}
				return null;
			};
			if (listed.length === 1) src = inSource(listed[0]);
			else if (listed.length > 1) {
				const bundle = { listed, files: listed.map(inSource), contents: (parsed.sourcesContent ?? []).map((c: unknown) => (typeof c === 'string' ? c : null)) };
				bundles.set(js, bundle);
				src = bundleEntry(bundle, js, inSource);
				if (!src && bundle.files.some(Boolean)) {
					src = bundle.files.find((f): f is string => !!f && /(?:^|[\\/])public[-_]api\.tsx?$/.test(f)) ?? null;
					if (!src && typeof pkg?.main === 'string' && /\.tsx?$/.test(pkg.main) && !pkg.main.endsWith('.d.ts')) {
						const mainTs = resolve(root, pkg.main);
						if (existsSync(mainTs)) src = mainTs;
					}
				}
			}
		}
		// A thin ESM/CJS barrel (`export * from '../../dist/esm/.../index.js'`) without its own source map: follow to the real compiled module.
		if (!src) {
			const target = reexportTarget(js);
			if (target) src = resolveOne(target, seen);
		}
		if (!src) {
			const rel = relative(dir, js).replace(/\.m?js$/, '');
			const stripped = rel.replace(/^(?:dist|lib|build|out|esm|cjs|mjs)(?:[\\/](?:esm|esm5|cjs|mjs|es|es5|es2015|es2020|es2022|node|browser|src))?[\\/]/, '');
			const bases = stripped !== rel ? [rel, join('src', stripped), stripped] : [join('src', rel), rel];
			for (const base of bases) {
				for (const candidate of [base + '.ts', base + '.tsx', join(base, 'index.ts'), join(base, 'index.tsx')]) src ??= bySuffix(candidate, false);
			}
			// Monorepo re-bundled sibling workspace folder (e.g. `dist/scales/point.js` -> `packages/charts-scales/src/point.ts`).
			const parts = stripped.split(sep);
			if (!src && parts.length >= 2) {
				const [seg, ...rest] = parts;
				const tail = join('src', ...rest);
				for (const ext of ['.ts', '.tsx']) {
					const hits = sources.filter((f) => f.endsWith(`-${seg}${sep}${tail}${ext}`) || f.endsWith(`${sep}${seg}${sep}${tail}${ext}`));
					if (hits.length === 1) {
						src = hits[0];
						break;
					}
				}
			}
		}
		// Unmapped standalone ES module in a directory without source maps (e.g. a monorepo package re-exporting sibling workspace files into `dist/`) or pure-JS script in a repo with no TypeScript sources: compile the installed JS directly.
		if (!src && !bundles.has(js) && !existsSync(js + '.map') && ((isEsModule(js, pkg) && !installed.some((f) => dirname(f) === dirname(js) && existsSync(f + '.map'))) || (!sources.length && !isCommonJsModule(js)))) src = js;
		resolved.set(js, src);
		return src;
	};
	for (const js of installed) out.set(js, resolveOne(js));
	return out;
}

/**
 * The source a bundle is compiled from: its entry, the source its map lists under the bundle's own name (else last). A
 * bundler's generated index (a library packager's `<package>.ts`), which the checkout lacks, re-exports the entry.
 */
function bundleEntry(b: BundleSources, bundle: string, inSource: (path: string) => string | null): string | null {
	const own = b.listed.findIndex((l) => basename(l).replace(/\.tsx?$/, '') === basename(bundle).replace(/\.m?js$/, ''));
	let k = own >= 0 ? own : b.listed.length - 1;
	for (const seen = new Set<number>(); !seen.has(k);) {
		seen.add(k);
		if (b.files[k]) return b.files[k];
		const reexported = /^(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*)*export\s*\*\s*from\s*['"](\.[^'"]+)['"];?\s*$/.exec(b.contents[k] ?? '')?.[1];
		if (!reexported) return null;
		const target = join(dirname(b.listed[k]), reexported);
		const listed = b.listed.findIndex((l) => [target + '.ts', target + '.tsx', join(target, 'index.ts')].includes(join(l)));
		if (listed < 0) return inSource(target + '.ts') ?? inSource(join(target, 'index.ts'));
		k = listed;
	}
	return null;
}

/**
 * Native API declarations a package's source keeps beside it or in a folder above it within its
 * source root (its `references.d.ts` and `typings/`; ui-material's are in `src/typings`), and those a
 * `references.d.ts` references within the root (ncharts' `types/android!MPAndroidChart.d.ts`), for the platform.
 */
export function typingsNear(sources: string[], platform: 'ios' | 'android', root: string): string[] {
	const foreign = (f: string) => (platform === 'ios' ? f.includes('android') : f.includes('ios') || f.startsWith('objc!'));
	const dirs = new Set<string>();
	for (const f of sources) {
		for (let d = dirname(f); !dirs.has(d); d = dirname(d)) {
			dirs.add(d);
			if (d === root || !d.startsWith(root + sep)) break;
		}
	}
	const out = new Set<string>();
	const referenced = (file: string) => {
		for (const m of readFileSync(file, 'utf8').matchAll(/^\s*\/\/\/\s*<reference\s+path\s*=\s*["']([^"']+)["']/gm)) {
			const f = resolve(dirname(file), m[1]);
			if (out.has(f) || !f.startsWith(root + sep) || !f.endsWith('.d.ts') || foreign(basename(f)) || !existsSync(f)) continue;
			out.add(f);
			referenced(f);
		}
	};
	for (const d of dirs) {
		const references = join(d, 'references.d.ts');
		if (existsSync(references) && !out.has(references)) {
			out.add(references);
			referenced(references);
		}
		const typings = join(d, 'typings');
		if (!existsSync(typings)) continue;
		for (const f of readdirSync(typings).sort()) {
			if (f.endsWith('.d.ts') && !foreign(f)) out.add(join(typings, f));
		}
	}
	return [...out];
}

// ---------------------------------------------------------------- verification

/** Where an app keeps its source-level patches of plugins, from its root. */
export const SOURCE_PATCHES = 'compiled/patches';

/** The app's source-level patch of this name, if any. */
function sourcePatch(app: string, file: string): string | null {
	const patch = join(app, SOURCE_PATCHES, file);
	return existsSync(patch) ? patch : null;
}

function patchHint(app: string | undefined, name: string, version: string | undefined): string {
	if (!app || !version) return '';
	const patchName = `${name.replace(/\//g, '+')}+${version}.patch`;
	if (existsSync(join(app, 'patches', patchName)) && !sourcePatch(app, patchName)) {
		return ` (the installed package is patched by patches/${patchName}; port its source changes to ${SOURCE_PATCHES}/${patchName})`;
	}
	return '';
}

/**
 * Each source file transpiled and compared with the published file it maps
 * to. Both are printed by the same transpiler; what may differ is what a
 * whole-program build emits differently from a single-file one: decorator
 * helpers, const enum members inlined as their values, imports elided as
 * type-only. Anything else stops the build.
 */
export function verify(name: string, js: string, src: string, app?: string, version?: string) {
	const source = readFileSync(src, 'utf8');
	const jsText = readFileSync(js, 'utf8');
	const lowered = /@NativeClass\b/.test(source) ? lowerNativeClasses(source, src) : source;
	const bad = unexplained(normalize(lowered, src, jsText), normalize(jsText, js, jsText));
	if (compiledEnv('DEBUG_VERIFY')) console.log(JSON.stringify(bad));
	if (bad.length)
		throw new Error(
			`${name}: ${src} does not match the published ${js}${patchHint(app, name, version)}:\n${bad
				.slice(0, 12)
				.map((l) => '    ' + l)
				.join('\n')}${bad.length > 12 ? `\n    … ${bad.length - 12} more lines` : ''}`,
		);
}

/**
 * A bundle checked against the sources its map embeds: each must be the checkout's file as it is. A source the checkout
 * lacks may be the bundler's own index, re-exporting only.
 */
export function verifyBundle(name: string, js: string, b: BundleSources, app?: string, version?: string) {
	if (!b.unpatchedFiles) verifyMap(name, js, app, version);
	if (b.contents.length !== b.listed.length) throw new Error(`${name}: ${js} has no sources in its source map to check its source against (sourcesContent)`);
	const checkFiles = b.unpatchedFiles ?? b.files;
	const bad = b.listed.filter((_listed, k) => (checkFiles[k] ? readFileSync(checkFiles[k]!, 'utf8') !== b.contents[k] : !/^(\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*|export\s*(\*|\{[^}]*\})\s*from\s*['"][^'"]+['"];?)*$/.test(b.contents[k] ?? '')));
	if (bad.length) throw new Error(`${name}: ${js} was not built from its source at this revision${patchHint(app, name, version)}: ${bad.slice(0, 6).join(', ')}${bad.length > 6 ? ` and ${bad.length - 6} more` : ''} differ`);
}

/**
 * An installed file against its own source map: a map written with its file names only positions inside it, so one
 * naming a line the file lacks, or a column past its line's end, was written for another file. Checks nothing more: an
 * edit leaving every mapped position inside its line passes.
 */
export function verifyMap(name: string, js: string, app?: string, version?: string) {
	let mappings: unknown;
	try {
		mappings = JSON.parse(readFileSync(js + '.map', 'utf8')).mappings;
	} catch {
		return;
	}
	if (typeof mappings !== 'string') return;
	const lines = readFileSync(js, 'utf8').split('\n');
	let outside = 0;
	mappings.split(';').forEach((group, line) => {
		let column = 0;
		for (const segment of group.split(',')) {
			if (!segment) continue;
			column += vlqFirst(segment);
			if (line >= lines.length || column > lines[line].length) outside++;
		}
	});
	if (outside) throw new Error(`${name}: ${js} is not the file its source map describes (the map is stale: the installed file was changed after it was built) — its source cannot be compiled as the code the app runs${patchHint(app, name, version)}; ${outside} mapped position${outside === 1 ? '' : 's'} lie outside it`);
}

const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** A source map segment's first field (its generated column, relative to the previous segment's on the line). */
function vlqFirst(segment: string): number {
	let value = 0;
	for (let k = 0, shift = 0; k < segment.length; k++, shift += 5) {
		const digit = BASE64.indexOf(segment[k]);
		value += (digit & 31) * 2 ** shift;
		if (!(digit & 32)) break;
	}
	return value % 2 ? -(value - 1) / 2 : value / 2;
}

// Both sides are lowered to one target, so the published file's own target does not show.
const PRINT: ts.CompilerOptions = {
	target: ts.ScriptTarget.ES2017,
	module: ts.ModuleKind.ESNext,
	removeComments: true,
	experimentalDecorators: true,
	useDefineForClassFields: false,
	importHelpers: false,
	noEmitHelpers: true,
	verbatimModuleSyntax: false,
	isolatedModules: false,
};

/**
 * Each `@NativeClass` class lowered on its own to ES5 without the decorator,
 * as NativeScript's build does when a plugin is published.
 */
function lowerNativeClasses(text: string, file: string): string {
	const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const edits: { start: number; end: number; text: string }[] = [];
	const visit = (n: ts.Node) => {
		if (ts.isClassDeclaration(n) && (ts.getDecorators(n) ?? []).some((d) => /^NativeClass\b/.test(d.expression.getText()))) {
			let code = text.slice(n.getStart(sf), n.end);
			for (const d of ts.getDecorators(n)!) if (/^NativeClass\b/.test(d.expression.getText())) code = code.replace(d.getText(), '');
			const exported = /^\s*export\s+class\b/.test(code);
			let down = ts
				.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES5, experimentalDecorators: true, noEmitHelpers: true, useDefineForClassFields: false } })
				.outputText.replace(/enumerable:\s*false/g, 'enumerable: true')
				.replace(/export \{\};?\s*$/m, '');
			if (exported && n.name && !new RegExp(`export\\s*\\{\\s*${n.name.text}\\s*\\}`).test(down)) down += `\nexport { ${n.name.text} };\n`;
			edits.push({ start: n.getStart(sf), end: n.end, text: down });
		}
		ts.forEachChild(n, visit);
	};
	visit(sf);
	for (const e of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
	return text;
}

function normalize(text: string, file: string, jsReference?: string): string[] {
	if (jsReference !== undefined && text !== jsReference && /\bconst\s+enum\b/.test(text)) {
		const tsf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
		const drops: { start: number; end: number }[] = [];
		for (const st of tsf.statements) {
			if (ts.isEnumDeclaration(st) && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ConstKeyword) && !new RegExp(`\\b(?:var|let|const)\\s+${st.name.text}\\b`).test(jsReference)) {
				drops.push({ start: st.getStart(tsf), end: st.end });
			}
		}
		for (const d of drops.sort((a, b) => b.start - a.start)) text = text.slice(0, d.start) + text.slice(d.end);
	}
	const isCjs = !!jsReference && /\bObject\.defineProperty\(exports,\s*["']__esModule["']/.test(jsReference);
	const isEs5 = !!jsReference && isCjs && /\.prototype\.|\bvar \w+ = (?:\s*\/\*\* @class \*\/\s*)?\(function \(/.test(jsReference);
	const options: ts.CompilerOptions = isCjs || isEs5 ? { ...PRINT, module: isCjs ? ts.ModuleKind.CommonJS : PRINT.module, target: isEs5 ? ts.ScriptTarget.ES5 : PRINT.target } : PRINT;
	const out = ts.transpileModule(text, { compilerOptions: options, fileName: file.replace(/\.js$/, '.ts') }).outputText;
	const sf = ts.createSourceFile('x.js', out, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	// Decorator and CommonJS helpers: imported from tslib, or declared inline by the emitter.
	const kept = sf.statements.filter((st) => {
		if (ts.isImportDeclaration(st) && (st.moduleSpecifier as ts.StringLiteral).text === 'tslib') return false;
		if (ts.isVariableStatement(st) && st.declarationList.declarations.every((d) => /^__\w+$/.test(d.name.getText()))) return false;
		if (ts.isFunctionDeclaration(st) && st.name && /^__\w+$/.test(st.name.text)) return false;
		if (ts.isExpressionStatement(st)) {
			const t = st.getText(sf).trim();
			if (t === '"use strict";' || t === "'use strict';" || /^Object\.defineProperty\(exports,\s*["']__esModule["']/.test(t) || /^(?:exports\.\w+\s*=\s*)+void 0;$/.test(t)) return false;
		}
		return true;
	});
	const printer = ts.createPrinter({ removeComments: true });
	const singleLine = (st: ts.Statement): string => {
		const raw = printer.printNode(ts.EmitHint.Unspecified, st, sf);
		// Collapse continuation newlines inside a single statement (e.g. multi-line ternary/logical expressions vs esbuild single-line output)
		// while preserving statement/block boundaries (`;`, `{`, `}`).
		const outLines: string[] = [];
		for (const line of raw.split('\n')) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			if (outLines.length && ((!/[;{}]$/.test(outLines[outLines.length - 1]) && !/^(?:case |default:)/.test(outLines[outLines.length - 1]) && !/^[{}]/.test(trimmed)) || (/^\}\s*$/.test(outLines[outLines.length - 1]) && /^:\s*\{$/.test(trimmed)) || /^:\s+/.test(trimmed) || /^\]/.test(trimmed))) {
				outLines[outLines.length - 1] += (trimmed.startsWith('.') ? '' : ' ') + trimmed;
			} else {
				outLines.push(trimmed);
			}
		}
		return outLines.join('\n');
	};
	// Decorator metadata (`__metadata("design:paramtypes", [])`), which a build with emitDecoratorMetadata adds,
	// plus SWC arrow-parameter destructuring (`(acc, param) => { let [k, v] = param; ... }`).
	const printed = kept
		.map(singleLine)
		.join('\n')
		.replace(/,?\s*(?:\b(?:tslib_\d+|tslib)\.)?__metadata\("design:\w+",\s*(?:\[[^\]]*\]|[\w.$]+|void 0)\)/g, '')
		.replace(/\(([^()]*,\s*)?param\)\s*=>\s*\{\n(?:let|var|const)\s+(\[[^\]]+\])\s*=\s*param;\nreturn\s+([^\n]+);\n\}/g, '($1$2) => $3')
		.replace(/\(([^()]*,\s*)?param\)\s*=>\s*\{\n(?:let|var|const)\s+(\[[^\]]+\])\s*=\s*param;\n/g, '($1$2) => {\n')
		.replace(/=>\s*\{\s*(?:var\s+(?:_[a-zA-Z0-9_]+,\s*)*_[a-zA-Z0-9_]+;\s*)?return\s+([^;\n]+);\s*\}/g, '=> {\nreturn $1;\n}')
		.replace(/\{\n\}/g, '{}')
		.replace(/^\}\s*([\]):,])/gm, '}\n$1');
	return printed
		.split('\n')
		.map((l) =>
			l
				.trim()
				.replace(/\b(tslib_\d+|tslib)\.(__\w+)/g, '$2')
				.replace(/\bvoid 0\b/g, 'undefined')
				.replace(/"(?:\\.|[^"\\])*"|'((?:\\.|[^'\\])*)'/g, (m, sq?: string) => (sq !== undefined && !sq.includes('"') && !sq.includes('\\') ? `"${sq}"` : m))
				.replace(/\b0[xX][0-9a-fA-F]+\b/g, (h) => String(parseInt(h, 16)))
				.replace(/\b\d+(?:\.\d+)?[eE][+-]?\d+\b/g, (n) => String(Number(n)))
				.replace(/,\s*([}\]])/g, ' $1')
				.replace(/\s+([}\]])/g, '$1')
				.replace(/,$/, '')
				.replace(/^var ([A-Za-z_$][\w$]*) = \(\(\1\d*\) => \{$/, '(function ($1) {')
				.replace(/^\}\)\(([A-Za-z_$][\w$]*) \|\| \{\}\);$/, '})($1 || ($1 = {}));')
				.replace(/^\)\(([A-Za-z_$][\w$]*) \|\| \{\}\);$/, ')($1 || ($1 = {}));'),
		)
		.filter((l) => l && !l.startsWith('//# sourceMappingURL') && l !== 'export {};' && l !== '"use strict";' && l !== "'use strict';" && !/^var (?:_[a-zA-Z0-9_]+,\s*)*_[a-zA-Z0-9_]+;$/.test(l));
}

/** Lines of a diff between the source's output `a` and the published `b` that no benign difference explains. */
function unexplained(a: string[], b: string[]): string[] {
	const ops = diff(a, b);
	const bad: string[] = [];
	// Inlined enum members and emitter temp aliases (`_a`, `_b`): a line whose only difference is `E.Member` against a literal or `_a` vs `_b`.
	const shape = (l: string) =>
		l
			.replace(/^export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\s+)/, '')
			.replace(/^__exportStar\(require\(([^)]+)\),\s*exports\);$/, '__export(require($1));')
			.replace(/^\}\)\((\w+)\s*\|\|\s*\(exports\.\1\s*=\s*\1\s*=\s*\{\}\)\);$/, '})($1 = exports.$1 || (exports.$1 = {}));')
			.replace(/^\}\s*([\]):,])/, '$1')
			.replace(/\(([A-Za-z_$][\w$]*)\)\s*=>/g, '$1 =>')
			.replace(/(?<=^|[{,\s])([A-Za-z_$][\w$]*)\s*:\s*\1\d*(?=\s*[,}]|$)/g, '$1')
			.replace(/^(?:const|let)\s+\{\s*(\w+)\s*\}\s*=\s*(\w+);$/, 'var $1 = $2.$1;')
			.replace(/(?:^|(?<=for\s*\(\s*))(?:const|let)\s+/, 'var ')
			.replace(/"[^"]*"|'[^']*'|`[^`]*`/g, '"#"')
			.replace(/"#"(?:\s*\+\s*"#")+/g, '"#"')
			.replace(/"#"\.concat\([^)]*\)/g, '"#"')
			.replace(/\s*\{\s*\}?\s*$/, '')
			.replace(/var\s+(_[a-z])\s*=\s*([A-Za-z_$][\w$.]*),\s*(\{[^}]+\})\s*=\s*\1,\s*([A-Za-z_$][\w$]*)\s*=\s*__rest\(\1,/g, 'var $3 = $2, $4 = __rest($2,')
			.replace(/\((_[a-z])\s*=\s*\((_[a-z])\s*=\s*([A-Za-z_$][\w$.]*)\)(\.[A-Za-z_$][\w$]*|\[[^\]]+\])\)\s*===\s*null\s*\|\|\s*\1\s*===\s*undefined\s*\?\s*undefined\s*:\s*\1\.call\(\2/g, '(_a = $3$4) === null || _a === undefined ? undefined : _a.call($3')
			.replace(/\((_[a-zA-Z0-9_]+)\s*=\s*([^()]+?)\s*===\s*null\s*\|\|\s*\2\s*===\s*undefined\s*\?\s*undefined\s*:\s*([^()]+?)\)\s*===\s*null\s*\|\|\s*\1\s*===\s*undefined\s*\?\s*undefined\s*:\s*\1\./g, '$3?.')
			.replace(/([A-Za-z_$][\w$.]*)\s*===\s*null\s*\|\|\s*\1\s*===\s*undefined\s*\?\s*undefined\s*:\s*\((_[a-zA-Z0-9_]+)\s*=\s*([^()]+?)\)\s*===\s*null\s*\|\|\s*\2\s*===\s*undefined\s*\?\s*undefined\s*:\s*\2\./g, '$3?.')
			.replace(/\((_[a-z])\s*=\s*([A-Za-z_$][\w$]*)\)\s*!==\s*null\s*&&\s*\1\s*!==\s*undefined\s*\?\s*\1\s*:/g, '$2 !== null && $2 !== undefined ? $2 :')
			.replace(/\b(?:_[a-z]|param)\b/g, '_a')
			.replace(/"#"|\b[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+\b|-?\b\d+(\.\d+)?\b/g, '#');
	const stripParens = (s: string) => s.replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
	const stripShadowSuffix = (s: string) => s.replace(/\b([A-Za-z_$](?:[A-Za-z0-9_$]*[A-Za-z_$])?)\d+(_\d+)?\b/g, '$1$2');
	const isImportOrReexport = (l: string) => /^(?:import\b|export\s+(?:\*|\{))/.test(l);
	for (let i = 0; i < ops.length;) {
		if (ops[i].op === '=') {
			i++;
			continue;
		}
		const del: string[] = [],
			add: string[] = [];
		while (i < ops.length && ops[i].op !== '=') {
			(ops[i].op === '-' ? del : add).push(ops[i].line);
			i++;
		}
		const filteredDel = del.filter((l) => l !== '}' && !/^export var [A-Za-z_$][\w$]*;$/.test(l) && !isImportOrReexport(l));
		const filteredAdd = add.filter((l) => l !== '}' && !isImportOrReexport(l));
		for (let k = 0; k < Math.max(filteredDel.length, filteredAdd.length); k++) {
			const x = filteredDel[k],
				y = filteredAdd[k];
			if (x !== undefined && y !== undefined && (shape(x) === shape(y) || stripShadowSuffix(stripParens(shape(x))) === stripShadowSuffix(stripParens(shape(y))))) continue;
			if (x === undefined && y !== undefined && /^return [A-Za-z_$][A-Za-z_$]*\d+;$/.test(y)) continue;
			// Imports and re-exports a whole-program build elides as type-only, or esbuild/rollup rewrites (`export { x } from './y'` -> `import { x as x2 } from './y'`).
			if (x !== undefined && y === undefined && /^(import|export) \{?/.test(x) && !/^export (default |const |let |var |function |class |async )/.test(x)) continue;
			if (x !== undefined && y !== undefined && /^(import|export)\b/.test(x) && /^import\b/.test(y)) continue;
			const names = (l: string) =>
				/^export \{([^}]*)\}/
					.exec(l)?.[1]
					.split(',')
					.map((n) => n.trim())
					.filter(Boolean);
			if (x !== undefined && y !== undefined && names(x) && names(y) && names(y)!.every((n) => names(x)!.includes(n))) continue;
			if (x !== undefined) bad.push(`- ${x}`);
			if (y !== undefined) bad.push(`+ ${y}`);
		}
	}
	// Cancel out constructor parameter-property assignments (`this.x = x;`) reordered around private-field initializers by esbuild vs tsc.
	const movedProp = /^([+-]) (this\.[A-Za-z_$][\w$]* = [A-Za-z_$][\w$]*;)$/;
	const dels = new Map<string, number[]>();
	const adds = new Map<string, number[]>();
	bad.forEach((line, idx) => {
		const m = movedProp.exec(line);
		if (!m) return;
		const map = m[1] === '-' ? dels : adds;
		(map.get(m[2]) ?? map.set(m[2], []).get(m[2])!).push(idx);
	});
	const cancelled = new Set<number>();
	for (const [stmt, dIdx] of dels) {
		const aIdx = adds.get(stmt);
		if (!aIdx) continue;
		const pairs = Math.min(dIdx.length, aIdx.length);
		for (let p = 0; p < pairs; p++) {
			cancelled.add(dIdx[p]);
			cancelled.add(aIdx[p]);
		}
	}
	return cancelled.size ? bad.filter((_, idx) => !cancelled.has(idx)) : bad;
}

function diff(a: string[], b: string[]): { op: '=' | '-' | '+'; line: string }[] {
	const n = a.length,
		m = b.length;
	const lcs = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
	for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
	const out: { op: '=' | '-' | '+'; line: string }[] = [];
	let i = 0,
		j = 0;
	while (i < n && j < m) {
		if (a[i] === b[j]) {
			out.push({ op: '=', line: a[i] });
			i++;
			j++;
		} else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ op: '-', line: a[i++] });
		else out.push({ op: '+', line: b[j++] });
	}
	while (i < n) out.push({ op: '-', line: a[i++] });
	while (j < m) out.push({ op: '+', line: b[j++] });
	return out;
}
