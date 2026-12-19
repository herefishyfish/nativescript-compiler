import ts from 'typescript';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { foldPlatform, type Platform } from './platform.ts';
import { desugarConstructorFactories } from './constructor-factories.ts';
import { desugarClassMixins } from './class-mixins.ts';
import { expandImportMetaGlob } from './glob.ts';
import { NO_VITE_PLUGINS, type ViteAppPlugins } from './vite-plugins.ts';
import { NATIVE_CONTROLLERS, NATIVE_VIEWS, nativeViewOf } from './core-facts.ts';
import type { PluginSources } from '../plugins/source.ts';
import { packageOf, resolvePackageImport, runtimeFile, workspacePackageDir } from '../plugins/resolve.ts';
import { localFilePackages } from '../targets/resources.ts';
import { NATIVE_VIEWS_ANDROID } from '../kotlin/core-api.ts';
import { BuildContext } from './build-context.ts';
import { buildCache } from './build-caches.ts';
import { compiledEnv } from './env.ts';
import { unfoundPackages, type UnfoundImport } from './unfound-packages.ts';
import { preparePluginJs } from './plugin-js.ts';
export { preparePluginJs };

/**
 * The release build's own primitives, which front ends' sources import beside their framework's modules (the
 * adapter's shims). Only their types matter here: the translator recognizes the calls (`$signal`, `$writable`,
 * `$state`, `$navigateTo`) and emits Swift for them.
 */
const SHIMS: Record<string, string> = {
	'@nativescript/release': `
    export interface Sig<T> { value: T }
    export declare function $signal<T>(value: T): Sig<T>;
    /** Deeply reactive: arrays and objects it holds notify on mutation. */
    export interface DeepRef<T> { value: T }
    export declare function $ref<T>(value: T): DeepRef<T>;
    import type { ItemEventData, PanGestureEventData, PinchGestureEventData, PropertyChangeData, RotationGestureEventData, SwipeGestureEventData, TouchGestureEventData, Pointer as CorePointer } from '@nativescript/core';
    /** A template handler's \$event: whichever of core's event types the handler declares. */
    export type EventData = ItemEventData & PanGestureEventData & PinchGestureEventData & PropertyChangeData & RotationGestureEventData & SwipeGestureEventData & TouchGestureEventData & { value: any; item: any; target?: any; currentTarget?: any; preventDefault?(): void; stopPropagation?(): void };
    export type Pointer = CorePointer;
    export declare function $navigate(page: () => any): void;
    export interface WritableSignal<T> { (): T; set(value: T): void; update(fn: (value: T) => T): void; $write(value: T | ((previous: T) => T)): void }
    export declare function $writable<T>(value: T): WritableSignal<T>;
    /** Component state its handlers read as of the last commit. */
    export declare function $state<T>(signal: WritableSignal<T>): WritableSignal<T>;
    export declare function $navigateTo(component: any, options?: { props?: Record<string, any> }): void;
    /** An event a component emits, to the listener its parent gives. */
    export interface OutputEmitterRef<T> { emit(value: T): void; next(value: T): void; readonly observed: boolean }
    export declare function output<T = void>(options?: any): OutputEmitterRef<T>;
  `,
};

/** Globals NativeScript provides that neither the ES library nor core's declarations type. */
const GLOBALS = `
  declare var console: {
    log(...data: any[]): void; info(...data: any[]): void; warn(...data: any[]): void; error(...data: any[]): void; debug(...data: any[]): void;
    time(label?: string): void; timeLog(label?: string, ...data: any[]): void; timeEnd(label?: string): void;
    count(label?: string): void; countReset(label?: string): void; assert(condition?: boolean, ...data: any[]): void; dir(item?: any, options?: any): void; trace(...data: any[]): void;
    dirxml(...data: any[]): void; group(...label: any[]): void; groupCollapsed(...label: any[]): void; groupEnd(): void; table(tabularData?: any, properties?: string[]): void;
  };
  declare function queueMicrotask(callback: () => void): void;
  // Core declares the delay required; JavaScript defaults it to 0.
  declare function setTimeout(callback: (...args: any[]) => void): number;
  declare function setInterval(callback: (...args: any[]) => void): number;
  /** What \`types: ["node"]\` gives an app for the timers' results. */
  declare namespace NodeJS { type Timeout = number; type Timer = number; type Immediate = number }
  declare var global: typeof globalThis;
  declare function requestAnimationFrame(callback: (frameTime: number) => void): number;
  declare function cancelAnimationFrame(id: number | undefined): void;
  declare function __nsRegisterAppModules(modules: any): void;
  declare function __nsClass(make: () => any): any;
  declare function __nsRegisterCompiledBinding(key: string, binding: any): void;
  declare function __nsRegisterPage(file: string, factory: ((exports: any, moduleName: string, xmlModule: string) => any) | undefined, codeModule?: string, codeExports?: any): void;
  declare function atob(data: string): string;
  declare function btoa(data: string): string;
  interface TextEncoder { readonly encoding: string; encode(input?: string): Uint8Array<ArrayBuffer> }
  declare var TextEncoder: { prototype: TextEncoder; new (): TextEncoder };
  interface TextDecoderOptions { fatal?: boolean; ignoreBOM?: boolean }
  interface TextDecoder { readonly encoding: string; readonly fatal: boolean; readonly ignoreBOM: boolean; decode(input?: AllowSharedBufferSource): string }
  declare var TextDecoder: { prototype: TextDecoder; new (label?: string, options?: TextDecoderOptions): TextDecoder };
  type AllowSharedBufferSource = ArrayBufferLike | ArrayBufferView;
  type BufferSource = ArrayBufferView<ArrayBuffer> | ArrayBuffer;
  interface Algorithm { name: string }
  type AlgorithmIdentifier = Algorithm | string;
  type HashAlgorithmIdentifier = AlgorithmIdentifier;
  type BigInteger = Uint8Array<ArrayBuffer>;
  type KeyType = 'private' | 'public' | 'secret';
  type KeyUsage = 'decrypt' | 'deriveBits' | 'deriveKey' | 'encrypt' | 'sign' | 'unwrapKey' | 'verify' | 'wrapKey';
  interface KeyAlgorithm { name: string }
  interface HmacKeyGenParams extends Algorithm { hash: HashAlgorithmIdentifier; length?: number }
  interface RsaKeyGenParams extends Algorithm { modulusLength: number; publicExponent: BigInteger }
  interface RsaHashedKeyGenParams extends RsaKeyGenParams { hash: HashAlgorithmIdentifier }
  interface RsaOaepParams extends Algorithm { label?: BufferSource }
  interface CryptoKey { readonly algorithm: KeyAlgorithm; readonly extractable: boolean; readonly type: KeyType; readonly usages: KeyUsage[] }
  interface CryptoKeyPair { privateKey: CryptoKey; publicKey: CryptoKey }
  interface SubtleCrypto {
    digest(algorithm: AlgorithmIdentifier, data: BufferSource): Promise<ArrayBuffer>;
    generateKey(algorithm: RsaHashedKeyGenParams, extractable: boolean, keyUsages: ReadonlyArray<KeyUsage>): Promise<CryptoKeyPair>;
    generateKey(algorithm: HmacKeyGenParams, extractable: boolean, keyUsages: ReadonlyArray<KeyUsage>): Promise<CryptoKey>;
    sign(algorithm: AlgorithmIdentifier, key: CryptoKey, data: BufferSource): Promise<ArrayBuffer>;
    verify(algorithm: AlgorithmIdentifier, key: CryptoKey, signature: BufferSource, data: BufferSource): Promise<boolean>;
    encrypt(algorithm: AlgorithmIdentifier | RsaOaepParams, key: CryptoKey, data: BufferSource): Promise<ArrayBuffer>;
    decrypt(algorithm: AlgorithmIdentifier | RsaOaepParams, key: CryptoKey, data: BufferSource): Promise<ArrayBuffer>;
  }
  interface Crypto {
    readonly subtle: SubtleCrypto;
    getRandomValues<T extends ArrayBufferView | null>(array: T): T;
    randomUUID(): \`\${string}-\${string}-\${string}-\${string}-\${string}\`;
  }
  declare var crypto: Crypto;
  interface DOMException extends Error {
    readonly code: number;
    readonly message: string;
    readonly name: string;
  }
  declare var DOMException: { prototype: DOMException; new (message?: string, name?: string): DOMException };
  interface Performance {
    now(): number;
    readonly timeOrigin: number;
  }
  declare var performance: Performance;
  interface Storage {
    readonly length: number;
    clear(): void;
    getItem(key: string): string | null;
    key(index: number): string | null;
    removeItem(key: string): void;
    setItem(key: string, value: string): void;
    [name: string]: any;
  }
  declare var localStorage: Storage;
  declare var sessionStorage: Storage;
  interface SymbolConstructor {
    readonly dispose: unique symbol;
    readonly asyncDispose: unique symbol;
  }
`;

/**
 * The worker API Android's kit runs (kit-android `runtime/Workers.kt`): workers compiled with the app, a transfer list copied.
 * Both platforms type it, so an iOS build refuses it by name (semantics/platform-globals.ts) rather than failing to type-check.
 */
const WORKER_GLOBALS = `
  interface MessageEvent<T = any> { readonly data: T }
  interface ErrorEvent { readonly message: string }
  interface Worker {
    onmessage: ((ev: MessageEvent) => any) | null;
    onerror: ((ev: ErrorEvent) => any) | null;
    postMessage(message: any, transfer?: any[]): void;
    terminate(): void;
  }
  declare var Worker: { prototype: Worker; new (scriptURL: string | URL): Worker };
  interface URL { readonly href: string; toString(): string }
  declare var URL: { prototype: URL; new (url: string | URL, base?: string | URL): URL };
  declare function postMessage(message: any, transfer?: any[]): void;
  declare function close(): void;
`;

/** Minimal non-DOM globals added when the app's tsconfig includes `lib: ["dom"]` (which already declares console, URL, Worker, crypto, etc.). */
const DOM_COMPAT_GLOBALS = `
  declare function setTimeout(callback: (...args: any[]) => void): number;
  declare function setInterval(callback: (...args: any[]) => void): number;
  declare namespace NodeJS { type Timeout = number; type Timer = number; type Immediate = number }
  declare var global: typeof globalThis;
  declare function cancelAnimationFrame(id: number | undefined): void;
  declare function __nsRegisterAppModules(modules: any): void;
  declare function __nsClass(make: () => any): any;
  declare function __nsRegisterCompiledBinding(key: string, binding: any): void;
  declare function __nsRegisterPage(file: string, factory: ((exports: any, moduleName: string, xmlModule: string) => any) | undefined, codeModule?: string, codeExports?: any): void;
  interface SymbolConstructor {
    readonly dispose: unique symbol;
    readonly asyncDispose: unique symbol;
  }
`;

/** The platform's native API typings, as an app's `references.d.ts` includes them. */
const PLATFORM_TYPES: Record<Platform, string> = { ios: '@nativescript/types-ios/index.d.ts', android: '@nativescript/types-android/index.d.ts' };

/** Resolves `subpath` inside `fromModules` or any ancestor `node_modules` directory (monorepo hoisting). */
function resolveInNodeModules(fromModules: string, subpath: string): string {
	for (let dir = dirname(fromModules); ; dir = dirname(dir)) {
		const candidate = resolve(dir, 'node_modules', subpath);
		if (existsSync(candidate)) return candidate;
		if (dirname(dir) === dir) break;
	}
	return resolve(fromModules, subpath);
}

/** The nearest `node_modules` above `from` that has @nativescript/core. */
export function nodeModules(from: string): string {
	for (let dir = from; ; dir = dirname(dir)) {
		if (existsSync(resolve(dir, 'node_modules/@nativescript/core/package.json'))) return resolve(dir, 'node_modules');
		if (dirname(dir) === dir) throw new Error(`${from}: no node_modules with @nativescript/core above it`);
	}
}

export interface Program {
	program: ts.Program;
	checker: ts.TypeChecker;
	/** The app's files and the components' virtual files, in translation order. */
	files: ts.SourceFile[];
	/** The plugins' source files the program reached, beside the app's. */
	pluginFiles: string[];
	/** The file a module specifier resolved to from a file, as the program resolved it. */
	resolved: (containing: string, specifier: string) => string | undefined;
	/** The app's own configuration checks without strictNullChecks. */
	lenient: boolean;
	/** The app's configuration assigns class fields rather than defining them (`useDefineForClassFields` off). */
	assignsFields: boolean;
}

/**
 * Packages whose imports stay on their declarations: core is NativeScriptKit,
 * the framework's are its adapter's, and the rest are typings or tooling.
 */
const NOT_PLUGINS = /^(@nativescript\/(core|types|types-ios|types-android|types-minimal|webpack|vite|tailwind|android|ios)|tslib|typescript|vite)$/;

/**
 * Rewrites ES `export default <expr>;` (`ts.ExportAssignment`) into `export { <id> as default };` (introducing
 * `const __nsDefault = <expr>;` when `<expr>` is not already a plain identifier) so TypeScript's `getAliasedSymbol`
 * resolves default and namespace imports directly to a real declaration in both Swift and Kotlin backends.
 */
function desugarDefaultExport(code: string, name: string): string {
	// Desugar standard UMD `if (typeof module !== 'undefined' && module.exports) { module.exports = X; }` to an ES default export.
	if (/\.m?js$/.test(name) && code.includes('module.exports') && !/\brequire\s*\(/.test(code)) {
		code = code.replace(
			/if\s*\(\s*typeof\s+module\s*!==?\s*['"]undefined['"]\s*&&\s*module\.exports\s*\)\s*(?:\{\s*module\.exports\s*=\s*([^;{}]+?);?\s*\}|module\.exports\s*=\s*([^;]+?);?)/g,
			(_, a: string | undefined, b: string | undefined) => {
				const rhs = (a ?? b ?? '').trim();
				return /^[A-Za-z_$][\w$]*$/.test(rhs) ? `export { ${rhs} as default };` : `const __nsDefault = ${rhs}; export { __nsDefault as default };`;
			},
		);
	}
	if (!code.includes('export default')) return code;
	const sf = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true);
	const edits: { start: number; end: number; text: string }[] = [];
	for (const st of sf.statements) {
		if (!ts.isExportAssignment(st) || st.isExportEquals) continue;
		const exprText = code.slice(st.expression.getStart(sf), st.expression.getEnd());
		if (ts.isIdentifier(st.expression)) {
			edits.push({ start: st.getStart(sf), end: st.getEnd(), text: `export { ${exprText} as default };` });
		} else {
			edits.push({ start: st.getStart(sf), end: st.getEnd(), text: `const __nsDefault = ${exprText}; export { __nsDefault as default };` });
		}
	}
	if (!edits.length) return code;
	let out = code;
	for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
	return out;
}

/**
 * A program over the app's modules and the components' virtual classes,
 * typed by the real ES2022 library, @nativescript/core's own declarations
 * and the platform's native API typings. `appLenient` says whether the app's
 * own configuration is non-strict where no tsconfig.json of its says (a test's). `build`: the framework adapter's module
 * rules, the plugins built as stand-ins and the bundler's defines it is read with (by default, none).
 */
export function createProgram(roots: string[], virtual: Map<string, string>, platform: Platform = 'ios', modulesDir?: string, plugins?: PluginSources, declarations: string[] = [], replacements: Record<string, string> = {}, overrides: ts.CompilerOptions = {}, aliased: (specifier: string, importer?: string) => string | undefined = () => undefined, appLenient?: boolean, build: BuildContext = new BuildContext(), vitePlugins: ViteAppPlugins = NO_VITE_PLUGINS): Program {
	const shimPath = (m: string) => `/__shims__/${m.replace(/[@/]/g, '_')}.d.ts`;
	const rules = build.adapter.rules;
	const notPlugin = (pkg: string) => NOT_PLUGINS.test(pkg) || build.adapter.isFrameworkPackage(pkg) || build.stubbedPlugins.has(pkg);
	// A build that compiles packages from their source compiles some packages the framework's adapter otherwise shims.
	const shims: Record<string, string> = { ...SHIMS, ...rules.shims, ...(plugins ? {} : rules.fallbackShims) };
	const normPath = (p: string) => p.replace(/\\/g, '/');
	const substituted = new Set(Object.values(rules.substitutions ?? {}).map((s) => normPath(s.file)));
	const virtualNorm = new Set([...virtual.keys()].map(normPath));
	const files = new Map<string, string>([...virtual].map(([k, v]) => [normPath(k), v]));
	for (const [m, text] of Object.entries(shims)) files.set(shimPath(m), text);
	const hasDom = appIncludesDomLib(roots[0] ?? [...virtual.keys()][0]);
	files.set('/__shims__/globals.d.ts', hasDom ? DOM_COMPAT_GLOBALS : GLOBALS + WORKER_GLOBALS);
	const modules = modulesDir ?? nodeModules(dirname([...roots, ...virtual.keys()][0]));
	const platformTypes = resolveInNodeModules(modules, PLATFORM_TYPES[platform]);
	if (!existsSync(platformTypes)) throw new Error(`${platformTypes} is missing: install ${PLATFORM_TYPES[platform].split('/index')[0]}`);

	const options: ts.CompilerOptions = {
		target: ts.ScriptTarget.ES2022,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		// Of ES2024, only what both runtimes implement (groupBy, withResolvers): the rest would type-check and then not translate.
		strict: true,
		lib: ['lib.es2023.d.ts', 'lib.es2024.object.d.ts', 'lib.es2024.collection.d.ts', 'lib.es2024.promise.d.ts', ...(hasDom ? ['lib.dom.d.ts', 'lib.dom.iterable.d.ts'] : [])],
		types: [],
		skipLibCheck: true,
		experimentalDecorators: true,
		noEmit: true,
		allowJs: true,
		allowImportingTsExtensions: true,
		jsx: ts.JsxEmit.Preserve,
		// Each file is a module, as the bundler makes it: a file without imports does not merge into the platform's globals (`double`, `long`).
		moduleDetection: ts.ModuleDetectionKind.Force,
		// A lenient app's caught values are `any`, as its own build types them.
		...(appStrictness(roots[0] ?? [...virtual.keys()][0]) ? { useUnknownInCatchVariables: false } : {}),
		...overrides,
	};
	const host = ts.createCompilerHost(options);
	const readLib = host.getSourceFile.bind(host);
	// The app's declarations may reach `@nativescript/types`, which declares both platforms, as the app's own build reads them:
	// the other platform's types name what code for that platform holds (`signal<android.view.View | null>`).
	const pluginFiles = new Set<string>();
	const extraRoots = new Set<string>();
	const isSource = (name: string) => {
		const n = normPath(name);
		return !n.startsWith('/__shims__/') && !n.endsWith('.d.ts') && (build.adapter.isRuntimeSource(n) || !n.includes('/node_modules/'));
	};
	const isApp = (name: string) => isSource(name) && !pluginFiles.has(normPath(name));
	// The app's declarations are read for the native APIs they declare: the frameworks' own typings they reference would replace the shims.
	const appTypings = new Set(declarations.map(normPath));
	const nativeReferences = (text: string, file: string) =>
		text.replace(/^\/\/\/\s*<reference\s+(path|types)="([^"]*)"\s*\/>.*$/gm, (line, kind: string, ref: string) => {
			const target = resolve(dirname(file), ref);
			const pkg = /[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(target)?.[1].replace(/\\/g, '/');
			return kind === 'path' && (!pkg || pkg.startsWith('@nativescript/types') || !notPlugin(pkg)) ? line : '';
		});
	// TypeScript loads a file's `/// <reference path>` sources (a package's index referencing its operators barrel) before resolving
	// the file's imports, so a plugin's referenced source is claimed here or its imports resolve as the app's.
	const declaredExports = (name: string, code: string) => {
		if (!pluginFiles.has(normPath(name))) return code;
		for (const [, ref] of code.matchAll(/^\/\/\/\s*<reference\s+path="([^"]*\.tsx?)"\s*\/>/gm)) if (!ref.endsWith('.d.ts')) pluginFiles.add(normPath(resolve(dirname(name), ref)));
		return pluginDeclaredExports(code, name, platform);
	};
	const appRoot = plugins?.options?.app ? normPath(resolve(plugins.options.app)) : null;
	const rootSet = new Set(roots.map(normPath));
	host.getSourceFile = (name, version, onError) => {
		const key = normPath(name);
		const text = files.get(key) ?? (isSource(key) && existsSync(name) ? readFileSync(name, 'utf8') : appTypings.has(key) ? nativeReferences(readFileSync(name, 'utf8'), name) : undefined);
		if (text === undefined) {
			// A package's own TypeScript (or pure-JS ESM) source.
			if (!/\.(tsx?|m?js)$/.test(name) || name.endsWith('.d.ts') || !existsSync(name)) return readLib(name, version, onError);
			const raw = desugarDefaultExport(expandImportMetaGlob(readFileSync(name, 'utf8'), name, appRoot), name);
			if (/\.m?js$/.test(name)) {
				// Folded for the platform as TypeScript sources are: a package's `__WINDOWS__ || __LINUX__` branches are not this build's.
				return ts.createSourceFile(name, preparePluginJs(foldPlatform(raw, name, platform, modules, build.defines), name, plugins), version, true, ts.ScriptKind.JS);
			}
			const adapterTransformed = rules.transformSource ? rules.transformSource(raw, name) : raw;
			const lowered = desugarClassMixins(desugarConstructorFactories(declaredExports(name, adapterTransformed), name), name);
			return ts.createSourceFile(name, foldPlatform(lowered, name, platform, modules, build.defines), version, true);
		}
		const transformed = !key.startsWith('/__shims__/') && !key.startsWith('/__raw__/') && !key.startsWith('/__vite__/') && !key.endsWith('.d.ts') ? vitePlugins.transform(text, name) : text;
		const expanded = !key.startsWith('/__shims__/') && !key.endsWith('.d.ts') ? desugarDefaultExport(expandImportMetaGlob(transformed, name, appRoot), name) : transformed;
		const adapterTransformed = /\.tsx?$/.test(key) && !key.endsWith('.d.ts') && !key.startsWith('/__shims__/') && rules.transformSource ? rules.transformSource(expanded, name) : expanded;
		const code = /\.tsx?$/.test(key) && !key.endsWith('.d.ts') ? desugarClassMixins(desugarConstructorFactories(declaredExports(name, adapterTransformed), name), name) : adapterTransformed;
		return ts.createSourceFile(name, isSource(key) ? foldPlatform(code, name, platform, modules, build.defines) : code, version, true);
	};
	const fileExists = host.fileExists.bind(host);
	host.fileExists = (name) => files.has(normPath(name)) || fileExists(name);
	const readFile = host.readFile.bind(host);
	host.readFile = (name) => files.get(normPath(name)) ?? readFile(name);
	const resolutions = new Map<string, string>();
	const unfound = new Map<string, UnfoundImport>();
	const typeOnlyPluginFallbacks = new Set<string>();
	// A plugin's augmentations of other packages (`declare module '@nativescript/firebase-core'`), which its source keeps in
	// the declarations beside it (`index.d.ts`), apply as its published typings apply them.
	const augmenting = new Map<string, string | null>();
	const augmentations = (source: string) => {
		if (!augmenting.has(source)) {
			// Platform files (`*.ios.ts` / `*.android.ts`) inline `declare module` augmentations in `pluginDeclaredExports`
			// so augmented methods refer to the compiled `.ios.ts` classes instead of duplicate `.d.ts` classes.
			if (source.endsWith(`.${platform}.ts`)) {
				augmenting.set(source, null);
				return null;
			}
			const beside = source.replace(/(\.(ios|android))?\.tsx?$/, '.d.ts');
			augmenting.set(source, beside !== source && existsSync(beside) && /^\s*declare module ['"]/m.test(readFileSync(beside, 'utf8')) ? beside : null);
		}
		return augmenting.get(source);
	};
	host.resolveModuleNameLiterals = (literals, containing) =>
		literals.map((lit) => {
			const r = resolveLiteral(lit, containing);
			if (r.resolvedModule) resolutions.set(`${normPath(containing)}\0${lit.text}`, normPath(r.resolvedModule.resolvedFileName));
			return r;
		});
	const localPackages = appRoot ? localFilePackages(appRoot) : new Map<string, string>();
	const resolveLiteral = (lit: ts.StringLiteralLike, containing: string): ts.ResolvedModuleWithFailedLookupLocations => {
		{
			// Vite `?raw` asset import (`import css from 'pkg/file.css?raw'` or `'./example.ts?raw'`): inline file contents as default export.
			if (lit.text.endsWith('?raw')) {
				const rawSpec = lit.text.slice(0, -4);
				const aliasedRaw = isSource(containing) ? aliased(rawSpec, containing) : undefined;
				const candidate = aliasedRaw ?? (rawSpec.startsWith('.') || isAbsolute(rawSpec) ? resolve(dirname(containing), rawSpec) : resolve(modules, rawSpec));
				if (existsSync(candidate)) {
					const hash = createHash('sha256').update(candidate).digest('hex').slice(0, 16);
					const rawPath = `/__raw__/${hash}.ts`;
					if (!files.has(rawPath)) files.set(rawPath, `const __nsRaw_${hash}: string = ${JSON.stringify(readFileSync(candidate, 'utf8'))};\nexport { __nsRaw_${hash} as default };\n`);
					pluginFiles.add(rawPath);
					return { resolvedModule: { resolvedFileName: rawPath, extension: ts.Extension.Ts } };
				}
			}
			// JSON module import (`import data from 'pkg/data.json'` or `'./data.json'`): parse at runtime via JSON.parse so large data maps don't explode into native struct definitions.
			if (lit.text.endsWith('.json') && !containing.startsWith('/__shims__/')) {
				const aliasedJson = isSource(containing) ? aliased(lit.text, containing) : undefined;
				let candidate = aliasedJson ?? (lit.text.startsWith('.') || isAbsolute(lit.text) ? resolve(dirname(containing), lit.text) : resolve(modules, lit.text));
				if (!existsSync(candidate) && !lit.text.startsWith('.') && !isAbsolute(lit.text)) {
					for (let dir = dirname(containing); ; dir = dirname(dir)) {
						const probe = resolve(dir, 'node_modules', lit.text);
						if (existsSync(probe)) {
							candidate = probe;
							break;
						}
						if (dirname(dir) === dir) break;
					}
				}
				if (existsSync(candidate)) {
					const hash = createHash('sha256').update(candidate).digest('hex').slice(0, 16);
					const jsonPath = `/__json__/${hash}.ts`;
					if (!files.has(jsonPath)) files.set(jsonPath, `const __nsJson_${hash}: any = JSON.parse(${JSON.stringify(readFileSync(candidate, 'utf8'))});\nexport { __nsJson_${hash} as default };\n`);
					pluginFiles.add(jsonPath);
					return { resolvedModule: { resolvedFileName: jsonPath, extension: ts.Extension.Ts } };
				}
			}
			// Custom Vite plugin `load(id)` hook for query-suffixed virtual modules (e.g. `.md?ns-analog-content`).
			const qIdx = lit.text.indexOf('?');
			if (qIdx > 0) {
				const baseSpec = lit.text.slice(0, qIdx);
				const query = lit.text.slice(qIdx);
				const resolvedBase = baseSpec.startsWith('.') || isAbsolute(baseSpec) ? resolve(dirname(containing), baseSpec) : (isSource(containing) ? aliased(baseSpec, containing) : undefined) ?? resolve(modules, baseSpec);
				const loaded = vitePlugins.load(resolvedBase + query);
				if (loaded !== undefined) {
					const hash = createHash('sha256').update(resolvedBase + query).digest('hex').slice(0, 16);
					const vPath = `/__vite__/${hash}.ts`;
					if (!files.has(vPath)) files.set(vPath, desugarDefaultExport(loaded, vPath));
					pluginFiles.add(vPath);
					return { resolvedModule: { resolvedFileName: vPath, extension: ts.Extension.Ts } };
				}
			}
			// The app's own tsconfig `paths` / Vite aliases (`~/app/x`), as its bundler resolves them: workspace sources outside node_modules share them.
			const aliasTarget = isSource(containing) ? aliased(lit.text, containing) : undefined;
			const m = aliasTarget ?? lit.text;
			const substitution = rules.substitutions && Object.hasOwn(rules.substitutions, m) && !replacements[m] ? rules.substitutions[m] : undefined;
			if (substitution && (plugins || !substitution.sourcesOnly)) {
				const subFile = normPath(substitution.file);
				pluginFiles.add(subFile);
				return { resolvedModule: { resolvedFileName: subFile, extension: ts.Extension.Ts } };
			}
			if (substitution?.otherwise) return { resolvedModule: { resolvedFileName: shimPath(substitution.otherwise), extension: ts.Extension.Dts } };
			if (shims[m]) return { resolvedModule: { resolvedFileName: shimPath(m), extension: ts.Extension.Dts } };
			const stub = !m.startsWith('.') && !isAbsolute(m) ? build.pluginStubModules.get(packageOf(m)) : undefined;
			if (stub) {
				const stubFile = normPath(stub);
				pluginFiles.add(stubFile);
				return { resolvedModule: { resolvedFileName: stubFile, extension: ts.Extension.Ts } };
			}
			// The build's own glue imports app modules by absolute path (`__elements.release.ts`).
			if (m.startsWith('.') || (isAbsolute(m) && !m.startsWith('/__shims__/'))) {
				const base = normPath(resolve(dirname(containing), m));
				const stem = base.replace(/\.m?js$/, '');
				const containingNorm = normPath(containing);
				// A platform's own file first, as NativeScript's bundler resolves `./x` to `x.ios.ts`.
				// A platform file importing its own module's name (`import type { HingeListener } from './hinge-tracker'` in
				// hinge-tracker.ios.ts) means the module's declarations: `x.d.ts`, else the platforms' shared `x.ts`.
				const typeOnly = (ts.isImportDeclaration(lit.parent) && !!lit.parent.importClause?.isTypeOnly) || (ts.isExportDeclaration(lit.parent) && lit.parent.isTypeOnly);
				// A type-only import is TypeScript's, which reads `x.d.ts` beside the platforms' files; only the bundler picks `x.ios.ts`.
				const own = containingNorm === `${stem}.${platform}.ts` || (typeOnly && existsSync(stem + '.d.ts'));
				const direct = /\.(tsx?|d\.ts)$/.test(base) ? [base] : [];
				// A plugin's JavaScript resolves `./x` as the bundler does: the platform's file first (`x.android.js`, `x/index.android.js`), so a
				// class it extends from a sibling module (`class BlockElement extends Scroll`) is the compiled one, not `x/index.d.ts`'s.
				const jsFallback = pluginFiles.has(containingNorm) ? [...(/\.m?js$/.test(base) ? [base] : []), `${stem}.${platform}.js`, stem + '.js', stem + '.mjs', `${stem}/index.${platform}.js`, stem + '/index.js', stem + '/index.mjs'] : [];
				for (const candidate of own ? [...direct, stem + '.d.ts', stem + '.ts'] : [...direct, `${stem}.${platform}.ts`, stem + '.ts', stem + '.tsx', `${stem}/index.${platform}.ts`, stem + '/index.ts', ...jsFallback]) {
					if (files.has(candidate) || existsSync(candidate)) {
						if (candidate.endsWith('.d.ts')) return { resolvedModule: { resolvedFileName: candidate, extension: ts.Extension.Dts } };
						// A component file replaced by a compiled `.release.ts` virtual file must resolve to the virtual file everywhere so classes with private members stay nominally identical.
						const released = candidate.endsWith('.ts') && !candidate.endsWith('.release.ts') ? candidate.replace(/\.ts$/, '.release.ts') : undefined;
						if (released && virtualNorm.has(released) && containingNorm !== released) return { resolvedModule: { resolvedFileName: released, extension: ts.Extension.Ts } };
						// A plugin's own modules, a substitution's file, or a monorepo workspace library outside the app folder
						// (not already compiled as an app/component root) are compiled through closed-world reachability.
						const isCompiledRoot = rootSet.has(candidate) || virtualNorm.has(candidate) || virtualNorm.has(candidate.replace(/\.ts$/, '.release.ts'));
						if (!isCompiledRoot && (pluginFiles.has(containingNorm) || substituted.has(candidate) || (aliasTarget && appRoot && !candidate.startsWith(appRoot + '/')))) pluginFiles.add(candidate);
						// A specifier the app maps to a workspace package's source names the package an install would: its native code is the app's.
						const workspacePackage = plugins && aliasTarget && appRoot && !candidate.startsWith(appRoot + '/') && !notPlugin(packageOf(lit.text)) ? workspacePackageDir(candidate, packageOf(lit.text)) : null;
						if (workspacePackage) plugins!.get(workspacePackage);
						const extension = candidate.endsWith('.tsx') ? ts.Extension.Tsx : candidate.endsWith('.mjs') ? ts.Extension.Mjs : candidate.endsWith('.js') ? ts.Extension.Js : ts.Extension.Ts;
						return { resolvedModule: { resolvedFileName: candidate, extension } };
					}
				}
			}
			// A package the app replaces for the native build is the app's module.
			const replacement = !m.startsWith('.') && !isAbsolute(m) ? replacements[packageOf(m)] : undefined;
			if (replacement) return { resolvedModule: { resolvedFileName: normPath(replacement), extension: ts.Extension.Ts } };
			// Node package.json `#subpath` imports (e.g. `#dev`, `#hot`), resolved with release (`production`) conditions.
			if (plugins && m.startsWith('#')) {
				const sub = resolvePackageImport(m, containing, platform);
				if (sub) {
					plugins.get(sub.packageDir);
					const rawSource = plugins.sourceOf(sub.file);
					const source = rawSource ? normPath(rawSource) : null;
					if (source) {
						pluginFiles.add(source);
						const extension = source.endsWith('.tsx') ? ts.Extension.Tsx : source.endsWith('.mjs') ? ts.Extension.Mjs : source.endsWith('.js') ? ts.Extension.Js : ts.Extension.Ts;
						return { resolvedModule: { resolvedFileName: source, extension } };
					}
				}
			}
			// A plugin is compiled from its source: an import that reaches its code resolves to the file it was built from,
			// from the app or from another plugin's source (one shipped in its package sits under node_modules).
			// A type-only import still resolves to the source where the file also imports values from the package or the
			// package ships its own TypeScript source (so nominal brands/unique symbols never split across src/*.ts vs dist/*.d.ts).
			const containingNorm = normPath(containing);
			const valueImport = (st: ts.Statement) => ts.isImportDeclaration(st) && !st.importClause?.isTypeOnly && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text === m;
			const typeOnly = !containingNorm.startsWith('/__shims__/') && ts.isImportDeclaration(lit.parent) && !!lit.parent.importClause?.isTypeOnly && !(lit.parent.parent && ts.isSourceFile(lit.parent.parent) && lit.parent.parent.statements.some(valueImport));
			// A plugin's augmentation of another's module augments the module the program compiles: that package's source.
			const augments = ts.isModuleDeclaration(lit.parent) && lit.parent.name === lit && !!plugins?.all().some((p) => containingNorm.startsWith(normPath(p.root) + '/'));
			// Every import of `rxjs` (including `import type` and `.d.ts` files like `@angular/cdk`) must resolve to the same compiled `rxjs` source so Observable/OperatorFunction types match across the whole program.
			const sharedRxjs = m === 'rxjs' || m.startsWith('rxjs/');
			const appNodeModules = appRoot ? resolve(appRoot, 'node_modules') : undefined;
			if (plugins && (isSource(containingNorm) || pluginFiles.has(containingNorm) || augments || containingNorm.startsWith('/__shims__/') || containingNorm.endsWith('.d.ts')) && !m.startsWith('.') && !isAbsolute(m) && !notPlugin(packageOf(m))) {
				const js = runtimeFile(m, modules, platform, localPackages, appNodeModules);
				// Node builtins, scheme-prefixed and `#subpath` specifiers name no installed package.
				if (!js && !typeOnly && ts.isImportDeclaration(lit.parent) && !containingNorm.endsWith('.d.ts') && !containingNorm.startsWith('/__shims__/') && !m.startsWith('#') && !/^[a-z][\w+.-]*:/i.test(m) && !isBuiltin(m)) unfound.set(`${containingNorm}\0${m}`, { file: containingNorm, specifier: m });
				const allowTypeOnly = sharedRxjs || (!!js && (plugins.hasOrShipsSource(js.packageDir) || plugins.has(js.packageDir)));
				if (js && typeOnly && !allowTypeOnly) typeOnlyPluginFallbacks.add(js.packageDir);
				if (js && (!containingNorm.endsWith('.d.ts') || allowTypeOnly || augments) && (!typeOnly || allowTypeOnly)) {
					plugins.get(js.packageDir);
					const rawSource = plugins.sourceOf(js.file);
					const source = rawSource ? normPath(rawSource) : null;
					// An entry whose components the front end compiles from their source keeps its declarations: claiming it
					// would compile those components' files a second time, as plugin modules.
					const library = !!source && !!rules.isLibraryEntry?.(m, source, [...virtual.keys()]);
					// The entry's own declarations are the app's modules when the front end compiles their file with the app's.
					if (source && rootSet.has(source)) return { resolvedModule: { resolvedFileName: source, extension: ts.Extension.Ts } };
					if (source && !library) {
						pluginFiles.add(source);
						for (const t of plugins.get(js.packageDir).typings) extraRoots.add(normPath(t));
						const beside = augmentations(source);
						if (beside) extraRoots.add(normPath(beside));
						const extension = source.endsWith('.tsx') ? ts.Extension.Tsx : source.endsWith('.mjs') ? ts.Extension.Mjs : source.endsWith('.js') ? ts.Extension.Js : ts.Extension.Ts;
						return { resolvedModule: { resolvedFileName: source, extension } };
					}
				}
			}
			// Type-only imports of local `file:` packages (outside node_modules): resolve to the package's typings.
			if (!m.startsWith('.') && !isAbsolute(m)) {
				const localDir = localPackages.get(packageOf(m));
				if (localDir) {
					const deep = m.slice(packageOf(m).length).replace(/^\//, '');
					const target = deep ? resolve(localDir, deep) : resolve(localDir, 'index');
					for (const dts of [target + '.d.ts', resolve(target, 'index.d.ts')]) {
						if (existsSync(dts)) return { resolvedModule: { resolvedFileName: normPath(dts), extension: ts.Extension.Dts } };
					}
				}
			}
			// The shims import core's types from the app's node_modules; a plugin's source is typed against the app's packages.
			// Shims, plugins' sources and plugin components compiled with the app (outside its folder) import the app's packages.
			const from = containingNorm.startsWith('/__shims__/') || pluginFiles.has(containingNorm) || (!m.startsWith('.') && !containingNorm.startsWith(normPath(dirname(modules)) + '/')) ? resolve(modules, '..', 'index.ts') : containing;
			if (pluginFiles.has(containingNorm) && m.startsWith('.')) return ts.resolveModuleName(m, containing, options, host);
			return ts.resolveModuleName(m, from, options, host);
		}
	};

	// An Android build types iOS API too, as an app's references to `@nativescript/types` do: code reaching it is code NativeScript runs only on iOS.
	// An iOS build types Android API where the app names it (`android.view.View` in code shared by both platforms), which is large to load otherwise.
	const namesAndroid = platform === 'ios' && roots.some((f) => /(?<![.\w$])(android|androidx|java|org)\.[a-z]/.test(ts.sys.readFile(f) ?? ''));
	const otherTypes = platform === 'android' || namesAndroid ? resolveInNodeModules(modules, PLATFORM_TYPES[platform === 'android' ? 'ios' : 'android']) : null;
	const rootNames = [...roots, ...virtual.keys(), '/__shims__/globals.d.ts', platformTypes, ...(otherTypes && existsSync(otherTypes) ? [otherTypes] : []), resolveInNodeModules(modules, '@nativescript/core/global-types.d.ts'), ...declarations];
	// A copy: a program keeps the array it is given, and a later program with equal root names reuses its files.
	let program = ts.createProgram([...rootNames], options, host);
	// A type-only import resolved before a value import of the same plugin fell back to node_modules' .d.ts while the
	// value import acquired its source; rebuild without reusing stale module resolutions so nominal classes stay one type.
	const splitTypeOnlyPlugins = !!plugins && [...typeOnlyPluginFallbacks].some((dir) => plugins.has(dir));
	// A plugin's sources use frameworks the default typings leave out (CoreLocation): every framework's, where the package has them.
	const complete = platform === 'ios' ? resolve(dirname(platformTypes), 'complete.d.ts') : null;
	if (pluginFiles.size && complete && existsSync(complete)) extraRoots.add(complete);
	// A plugin's native API declarations (`typings/ios.d.ts`) are found as its sources are.
	if (extraRoots.size || splitTypeOnlyPlugins) {
		rootNames.push(...extraRoots);
		program = ts.createProgram([...rootNames], options, host, splitTypeOnlyPlugins ? undefined : program);
	}
	// `import * as fs from '@nativescript/core/file-system'` then `fs.knownFolders`: each member read as it would be imported by name.
	const named = coreNamespaceMembers(program, isSource);
	if (named.size) {
		for (const [name, text] of named) files.set(name, text);
		program = ts.createProgram(rootNames, options, host, program);
	}
	// kit-android does not compile core's fetch and XMLHttpRequest yet, but it does compile core's dialogs (`alert`, `confirm`, ...).
	const webGlobals = coreGlobalImports(program, (name) => isSource(name) || pluginFiles.has(normPath(name)), modules, platform === 'ios' ? undefined : new Set(['@nativescript/core/ui/dialogs']));
	if (webGlobals.size) {
		for (const [name, text] of webGlobals) files.set(name, text);
		program = ts.createProgram(rootNames, options, host, program);
	}
	// `view.ios` is `any` in core's declarations: typed as the view's native class, everything read from it is typed too.
	const casts = nativeViewCasts(program, isSource, platform);
	if (casts.size) {
		for (const [name, text] of casts) files.set(name, text);
		program = ts.createProgram(rootNames, options, host, program);
	}
	const uncompiled = unfound.size ? unfoundPackages(program, unfound.values(), new Set([...roots, ...virtual.keys(), ...pluginFiles].map(normPath)), appRoot) : [];
	if (uncompiled.length) throw new Error(`packages the app imports that the build compiles no module of:\n${uncompiled.join('\n')}`);
	// The build types the app strictly; an app whose own configuration is not strict is held only to what that configuration checks.
	const lenient = appLenient ?? appStrictness(roots[0] ?? [...virtual.keys()][0]);
	const strictOnly = new Set([
		2322, 2345, 2531, 2532, 2533, 2454, 2564, 2722, 7005, 7006, 7008, 7015, 7031, 7034, 7053, 18047, 18048, 18049,
		// What JavaScript defines that a lenient app's own build does not check: a key a spread overwrites, a `??` that never applies,
		// an operand always nullish, truthy or falsy.
		2783, 2869, 2871, 2872, 2873,
	]);
	// Strict narrowing leaves a lenient program's value `never` where its own build reads it as declared.
	const neverRead = (d: ts.Diagnostic) => d.code === 2339 && /on type 'never'/.test(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
	// Another platform's file (`x.android.ts`, which a declaration file may import for its types) is not part of this build.
	const otherPlatform = platform === 'android' ? /\.ios\.tsx?$/ : /\.android\.tsx?$/;
	// The app is checked with its own configuration's checks; the program it is translated from stays strict, for the types it gives.
	// Class fields as the app's target defines them: a field redeclaring a base accessor is an error only where fields are defined (ES2022).
	const defineFields = appDefinesFields(roots[0] ?? [...virtual.keys()][0]);
	const checks: ts.CompilerOptions = {
		...(lenient ? { strict: false, strictNullChecks: false, strictFunctionTypes: false, strictBindCallApply: false, strictPropertyInitialization: false, noImplicitAny: false, noImplicitThis: false, useUnknownInCatchVariables: false } : {}),
		...(defineFields === false ? { useDefineForClassFields: false } : {}),
	};
	const checked = Object.keys(checks).length ? ts.createProgram([...rootNames], { ...options, ...checks }, host, program) : program;
	// A plugin's components (`<package>/<framework>`) compile with the app's but are typed by the plugin's own build, against its declarations
	// rather than this platform's implementation.
	const pluginRoots = (plugins?.all() ?? []).map((p) => normPath(p.root) + '/');
	const ofPlugin = (name: string) => {
		const n = normPath(name);
		return pluginRoots.some((r) => n.startsWith(r));
	};
	const diagnostics = ts.getPreEmitDiagnostics(checked).filter((d) => d.category === ts.DiagnosticCategory.Error && (!d.file || (isApp(d.file.fileName) && !ofPlugin(d.file.fileName) && !otherPlatform.test(d.file.fileName))) && !(lenient && (strictOnly.has(d.code) || neverRead(d))));
	if (diagnostics.length) {
		const text = ts.formatDiagnostics(diagnostics.slice(0, Number(compiledEnv('DIAGNOSTICS') ?? 12)), { getCanonicalFileName: (f) => f, getCurrentDirectory: () => '/', getNewLine: () => '\n' });
		throw new Error(`the app does not type-check as the release build sees it:\n${text}`);
	}
	const ordered = [...roots, ...virtual.keys(), ...pluginFiles].map((f) => program.getSourceFile(f) ?? program.getSourceFile(normPath(f))!).filter(Boolean);
	return { program, checker: program.getTypeChecker(), files: ordered, pluginFiles: [...pluginFiles], resolved: (containing, specifier) => resolutions.get(`${normPath(containing)}\0${specifier}`), lenient, assignsFields: defineFields === false };
}

/**
 * Each app file's text with a core module imported whole (`import * as fs from '@nativescript/core/file-system'`) read
 * by member: `fs.knownFolders` is `__fs_knownFolders`, imported by name from the same module, as the kit has each
 * member under its own name, not the module's. A member written to (`ns.x = …`) stays as it is.
 */
function coreNamespaceMembers(program: ts.Program, isApp: (name: string) => boolean): Map<string, string> {
	const checker = program.getTypeChecker();
	const out = new Map<string, string>();
	const writes = (sf: ts.SourceFile, symbol: ts.Symbol | undefined): boolean => {
		let found = false;
		const visit = (n: ts.Node) => {
			if (found) return;
			if (ts.isIdentifier(n) && checker.getSymbolAtLocation(n) === symbol && !ts.isVariableDeclaration(n.parent)) {
				const p = n.parent;
				found = (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) || ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken));
			}
			ts.forEachChild(n, visit);
		};
		visit(sf);
		return found;
	};
	for (const sf of program.getSourceFiles()) {
		if (!isApp(sf.fileName)) continue;
		const edits: { at: number; end: number; text: string }[] = [];
		for (const st of sf.statements) {
			const clause = ts.isImportDeclaration(st) ? st.importClause : undefined;
			if (!clause || clause.isTypeOnly || !clause.namedBindings || !ts.isNamespaceImport(clause.namedBindings)) continue;
			const spec = (st as ts.ImportDeclaration).moduleSpecifier;
			if (!ts.isStringLiteral(spec) || !/^@nativescript\/core(\/|$)/.test(spec.text)) continue;
			const ns = clause.namedBindings.name;
			const local = checker.getSymbolAtLocation(ns);
			const members = new Map<string, string>();
			const renamed: string[] = [];
			const aliasOf = (member: string) => members.get(member) ?? (members.set(member, `__${ns.text}_${member}`), members.get(member)!);
			const visit = (n: ts.Node) => {
				// `const { Color } = colorModule`: each name bound to the member imported by name.
				if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer && ts.isIdentifier(n.initializer) && checker.getSymbolAtLocation(n.initializer) === local && n.name.elements.every((el) => !el.dotDotDotToken && !el.initializer && ts.isIdentifier(el.name) && (!el.propertyName || ts.isIdentifier(el.propertyName)))) {
					const statement = n.parent.parent;
					// At the module's top, alone in its statement: the names imported, a class then the class itself, as an import is.
					if (ts.isVariableStatement(statement) && statement.parent === sf && statement.declarationList.declarations.length === 1) {
						for (const el of n.name.elements) renamed.push(`${((el.propertyName ?? el.name) as ts.Identifier).text} as ${(el.name as ts.Identifier).text}`);
						edits.push({ at: statement.getStart(), end: statement.getEnd(), text: ' '.repeat(statement.getEnd() - statement.getStart()) });
						return;
					}
					const bound = n.name.elements.map((el) => `${(el.name as ts.Identifier).text} = ${aliasOf(((el.propertyName ?? el.name) as ts.Identifier).text)}`);
					edits.push({ at: n.getStart(), end: n.getEnd(), text: bound.join(', ') });
					return;
				}
				// `var Color = colorModule.Color` at the module's top, never written again: imported under that name.
				if (ts.isVariableStatement(n) && n.parent === sf && n.declarationList.declarations.length === 1) {
					const d = n.declarationList.declarations[0];
					const init = d.initializer;
					if (ts.isIdentifier(d.name) && !d.type && init && ts.isPropertyAccessExpression(init) && ts.isIdentifier(init.expression) && checker.getSymbolAtLocation(init.expression) === local && !n.modifiers?.length && !writes(sf, checker.getSymbolAtLocation(d.name))) {
						renamed.push(`${init.name.text} as ${d.name.text}`);
						edits.push({ at: n.getStart(), end: n.getEnd(), text: ' '.repeat(n.getEnd() - n.getStart()) });
						return;
					}
				}
				if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && checker.getSymbolAtLocation(n.expression) === local && !(ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)) {
					const member = checker.getSymbolAtLocation(n.name);
					const target = member && member.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(member) : member;
					if (target && target.flags & ts.SymbolFlags.Value) {
						edits.push({ at: n.getStart(), end: n.getEnd(), text: aliasOf(n.name.text) });
						return;
					}
				}
				ts.forEachChild(n, visit);
			};
			visit(sf);
			const names = [...[...members].map(([m, a]) => `${m} as ${a}`), ...renamed];
			if (names.length) edits.push({ at: st.getEnd(), end: st.getEnd(), text: `\nimport { ${names.join(', ')} } from ${spec.getText()};` });
		}
		if (!edits.length) continue;
		let text = sf.text;
		for (const e of edits.sort((a, b) => b.at - a.at)) text = text.slice(0, e.at) + e.text + text.slice(e.end);
		out.set(sf.fileName, text);
	}
	return out;
}

/**
 * The globals core installs from its own modules (`globals/index.ts`), and the types the web names beside them
 * (`type`): what the NativeScript runtime runs for `fetch` or `new XMLHttpRequest()` is core's module.
 */
const CORE_GLOBALS: [module: string, names: string[]][] = [
	// core's ui index sets them on `global`.
	['@nativescript/core/ui/dialogs', ['alert', 'confirm', 'prompt', 'login', 'action']],
	['@nativescript/core/fetch', ['fetch', 'Headers', 'Request', 'Response', 'type BodyInit', 'type HeadersInit', 'type RequestInfo', 'type RequestInit', 'type ResponseInit']],
	['@nativescript/core/xhr', ['XMLHttpRequest', 'FormData', 'Blob', 'File', 'FileReader']],
	['@nativescript/core/abortcontroller', ['AbortController', 'AbortSignal']],
];

/**
 * Each app file's text with the core globals it names (and does not declare or import) imported from core's
 * modules at its end, where the import moves no line: `fetch(…)` is then core's `fetch`, as the kit has it.
 * A core whose module has no typed declarations (a fetch before core's own TypeScript one) is left out.
 */
function coreGlobalImports(program: ts.Program, isApp: (name: string) => boolean, modules: string, onlyModules?: ReadonlySet<string>): Map<string, string> {
	const checker = program.getTypeChecker() as ts.TypeChecker & { resolveName(name: string, at: ts.Node, meaning: ts.SymbolFlags, excludeGlobals: boolean): ts.Symbol | undefined };
	const available = CORE_GLOBALS.filter(([m]) => (!onlyModules || onlyModules.has(m)) && existsSync(resolveInNodeModules(modules, `${m}/index.d.ts`)));
	const wanted = new Map(available.flatMap(([m, names]) => names.map((n) => [n.replace(/^type /, ''), { module: m, spec: n }] as const)));
	const K = ts.SyntaxKind;
	const named = (n: ts.Identifier): boolean => {
		const p = n.parent;
		if (ts.isPropertyAccessExpression(p)) return p.name === n;
		if (ts.isQualifiedName(p)) return p.right === n;
		if (ts.isBindingElement(p)) return p.propertyName === n;
		if ([K.PropertyAssignment, K.PropertyDeclaration, K.PropertySignature, K.MethodDeclaration, K.MethodSignature, K.GetAccessor, K.SetAccessor, K.EnumMember, K.JsxAttribute].includes(p.kind)) return (p as ts.NamedDeclaration).name === n;
		return [K.ImportSpecifier, K.ExportSpecifier, K.ImportClause, K.NamespaceImport, K.LabeledStatement, K.BreakStatement, K.ContinueStatement].includes(p.kind);
	};
	// Undeclared (the DOM's names, which the program's library leaves out), or declared in the global scope by a declaration file (including `declare global` in `@types/node`).
	const global = (s: ts.Symbol | undefined) => !s || (!(s.flags & ts.SymbolFlags.Alias) && (!(s as { parent?: ts.Symbol }).parent || (s as { parent?: ts.Symbol }).parent!.name === '__global') && !!s.declarations?.length && s.declarations.every((d) => d.getSourceFile().isDeclarationFile));
	const out = new Map<string, string>();
	for (const sf of program.getSourceFiles()) {
		if (!isApp(sf.fileName) || !wanted.size) continue;
		const used = new Map<string, Set<string>>();
		const visit = (n: ts.Node) => {
			if (ts.isImportDeclaration(n)) return;
			const want = ts.isIdentifier(n) ? wanted.get(n.text) : undefined;
			if (want && !named(n as ts.Identifier) && global(checker.resolveName((n as ts.Identifier).text, n, ts.SymbolFlags.Value | ts.SymbolFlags.Type, false))) {
				(used.get(want.module) ?? used.set(want.module, new Set()).get(want.module)!).add(want.spec);
			}
			ts.forEachChild(n, visit);
		};
		visit(sf);
		if (!used.size) continue;
		out.set(sf.fileName, sf.text + [...used].map(([m, names]) => `\nimport { ${[...names].join(', ')} } from '${m}';`).join(''));
	}
	return out;
}

/** Each app file's text with `x.ios` (x a core view) written `(x.ios as UILabel)`, or `x.android` as its Android class. */
function nativeViewCasts(program: ts.Program, isApp: (name: string) => boolean, platform: Platform): Map<string, string> {
	const members = platform === 'android' ? ['android', 'nativeView', 'nativeViewProtected'] : ['ios', 'nativeView', 'nativeViewProtected'];
	const table = platform === 'android' ? NATIVE_VIEWS_ANDROID : undefined;
	const checker = program.getTypeChecker();
	// The cast only where what the code reads of it is the native class's: a member newer than the typings
	// (`prominentTabIdentifier`), or a property called (`visibleCells()`), stays as untyped as core declares it.
	// A value given where a narrower type is declared (`let lb: LayoutBase = view.android`) stays untyped, as the app's assignment needs it.
	const fits = (n: ts.PropertyAccessExpression, native: string): boolean => {
		const cls = (checker as unknown as { resolveName(name: string, at: ts.Node, meaning: ts.SymbolFlags, excludeGlobals: boolean): ts.Symbol | undefined }).resolveName(native, n, ts.SymbolFlags.Type, false);
		if (!ts.isPropertyAccessExpression(n.parent) || n.parent.expression !== n) {
			const wanted = checker.getContextualType(n);
			if (!wanted || wanted.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;
			// A qualified Java class (`android.view.View`): its namespaces' exports, one name at a time.
			const [first, ...rest] = native.split('.');
			let sym = rest.length ? (checker as unknown as { resolveName(name: string, at: ts.Node, meaning: ts.SymbolFlags, excludeGlobals: boolean): ts.Symbol | undefined }).resolveName(first, n, ts.SymbolFlags.Namespace, false) : cls;
			for (const part of rest) sym = sym && checker.getExportsOfModule(sym).find((s) => s.name === part);
			return !sym || checker.isTypeAssignableTo(checker.getDeclaredTypeOfSymbol(sym), wanted);
		}
		if (!cls) return false;
		const member = checker.getDeclaredTypeOfSymbol(cls).getProperty(n.parent.name.text);
		if (!member) return false;
		const called = ts.isCallExpression(n.parent.parent) && n.parent.parent.expression === n.parent;
		return !called || checker.getTypeOfSymbolAtLocation(member, n).getCallSignatures().length > 0;
	};
	const out = new Map<string, string>();
	for (const sf of program.getSourceFiles()) {
		if (!isApp(sf.fileName)) continue;
		const edits: { at: number; text: string }[] = [];
		const visit = (n: ts.Node) => {
			if (
				ts.isPropertyAccessExpression(n) &&
				members.includes(n.name.text) &&
				!ts.isAsExpression(n.parent) &&
				// An optional chain stays as written: a cast around it would stop TypeScript narrowing its root.
				!n.questionDotToken &&
				checker.getTypeAtLocation(n).flags & ts.TypeFlags.Any
			) {
				const native = nativeViewOf(checker, checker.getTypeAtLocation(n.expression), table ?? (n.name.text === 'ios' ? { ...NATIVE_VIEWS, ...NATIVE_CONTROLLERS } : NATIVE_VIEWS));
				if (native && fits(n, native)) edits.push({ at: n.getStart(), text: '(' }, { at: n.getEnd(), text: ` as ${native})` });
			}
			ts.forEachChild(n, visit);
		};
		visit(sf);
		if (!edits.length) continue;
		let text = sf.text;
		for (const e of edits.sort((a, b) => b.at - a.at)) text = text.slice(0, e.at) + e.text + text.slice(e.at);
		out.set(sf.fileName, text);
	}
	return out;
}

const tsConfigCache = buildCache(new Map<string, ts.ParsedCommandLine | undefined>());
const parseTsConfig = (file: string) => {
	const abs = resolve(file);
	let key = abs;
	try {
		const st = statSync(abs);
		key = `${abs}\0${st.mtimeMs}\0${st.size}`;
	} catch {
		return undefined;
	}
	if (tsConfigCache.has(key)) return tsConfigCache.get(key);
	const parsed = ts.getParsedCommandLineOfConfigFile(abs, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} });
	tsConfigCache.set(key, parsed);
	return parsed;
};

/** Nearest tsconfig.json walking up from `from`, parsed once per build via `parseTsConfig`. */
function nearestAppTsConfig(from: string | undefined): ts.ParsedCommandLine | undefined {
	if (!from) return undefined;
	for (let dir = dirname(from); dirname(dir) !== dir; dir = dirname(dir)) {
		const file = resolve(dir, 'tsconfig.json');
		if (existsSync(file)) return parseTsConfig(file);
	}
	return undefined;
}

/** The declaration files the app's tsconfig.json (and solution project references such as tsconfig.app.json) includes, outside node_modules. */
export function appDeclarations(app: string): string[] {
	const out = new Set<string>();
	const seen = new Set<string>();
	const collect = (file: string) => {
		const abs = resolve(file);
		if (seen.has(abs) || !existsSync(abs)) return;
		seen.add(abs);
		const parsed = parseTsConfig(abs);
		for (const f of parsed?.fileNames ?? []) {
			if (f.endsWith('.d.ts') && !f.includes('/node_modules/')) out.add(f);
		}
		for (const ref of parsed?.projectReferences ?? []) {
			if (/(?:spec|test|e2e|editor)\.json$/i.test(ref.path)) continue;
			const target = ref.path.endsWith('.json') ? ref.path : resolve(ref.path, 'tsconfig.json');
			collect(target);
		}
	};
	collect(resolve(app, 'tsconfig.json'));
	return [...out];
}

/** Whether the app's configuration defines class fields (`useDefineForClassFields`, on from target ES2022); undefined where it has none. */
function appDefinesFields(from: string | undefined): boolean | undefined {
	const parsed = nearestAppTsConfig(from);
	if (!parsed) return undefined;
	const o = parsed.options ?? {};
	return o.useDefineForClassFields ?? (o.target ?? ts.ScriptTarget.ES5) >= ts.ScriptTarget.ES2022;
}

/** Whether the app's tsconfig.json (its `extends` followed) includes the DOM library (`"dom"`). */
function appIncludesDomLib(from: string | undefined): boolean {
	const libs = nearestAppTsConfig(from)?.options?.lib ?? [];
	return libs.some((l) => /^lib\.dom(\.|$)/i.test(l) || /^dom$/i.test(l));
}

/** Whether the app's tsconfig.json (its `extends` followed) leaves strict checking off. */
function appStrictness(from: string | undefined): boolean {
	const parsed = nearestAppTsConfig(from);
	if (!parsed) return false;
	const o = parsed.options ?? {};
	return !(o.strict || o.strictNullChecks);
}

/**
 * A plugin's platform file (`index.ios.ts`) with the exports of the declarations beside it (`index.d.ts`) that it
 * lacks: an app is written against those declarations, and the build compiles the platform file in their place. A
 * name the file declares or imports is exported as it is; a type only the declarations have is exported from them. A
 * value only the declarations have is left out: the platform's JavaScript doesn't define it either.
 */
export function pluginDeclaredExports(code: string, file: string, platform: Platform): string {
	const stem = file.endsWith(`.${platform}.ts`) ? file.slice(0, -`.${platform}.ts`.length) : null;
	if (!stem) return code;
	const dtsFile = existsSync(`${stem}.d.ts`) ? `${stem}.d.ts` : basename(stem) !== 'index' && existsSync(resolve(dirname(file), 'index.d.ts')) ? resolve(dirname(file), 'index.d.ts') : null;
	if (!dtsFile) return code;
	const exportsOf = (sf: ts.SourceFile) => {
		const exported = new Set<string>(),
			local = new Map<string, 'type' | 'value'>(),
			stars = new Set<string>(),
			from = new Map<string, string>();
		for (const st of sf.statements) {
			const isExported = ts.canHaveModifiers(st) && !!ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
			const names = ts.isVariableStatement(st) ? st.declarationList.declarations.flatMap((d) => (ts.isIdentifier(d.name) ? [d.name.text] : [])) : (ts.isClassDeclaration(st) || ts.isFunctionDeclaration(st) || ts.isEnumDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) && st.name ? [st.name.text] : [];
			for (const n of names) {
				local.set(n, ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) ? 'type' : 'value');
				if (isExported) exported.add(n);
			}
			const spec = (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier) ? st.moduleSpecifier.text : null;
			if (ts.isImportDeclaration(st) && spec) {
				const c = st.importClause;
				for (const n of [c?.name, c?.namedBindings && ts.isNamespaceImport(c.namedBindings) ? c.namedBindings.name : undefined, ...(c?.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements.map((e) => e.name) : [])]) {
					if (n) {
						local.set(n.text, 'value');
						from.set(n.text, spec);
					}
				}
			} else if (ts.isExportDeclaration(st)) {
				if (!st.exportClause && spec) stars.add(spec);
				else if (st.exportClause && ts.isNamedExports(st.exportClause))
					for (const e of st.exportClause.elements) {
						exported.add(e.name.text);
						if (spec && !e.propertyName) from.set(e.name.text, spec);
					}
			}
		}
		return { exported, local, stars, from };
	};
	const ownSf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
	const declaredSf = ts.createSourceFile(dtsFile, readFileSync(dtsFile, 'utf8'), ts.ScriptTarget.Latest, false);
	const own = exportsOf(ownSf);
	const declared = exportsOf(declaredSf);
	const relBase = `./${basename(dtsFile, '.d.ts')}`;
	const BUILTIN_TYPES = new Set(['Promise', 'Array', 'ReadonlyArray', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Record', 'Partial', 'Required', 'Readonly', 'Pick', 'Omit', 'Exclude', 'Extract', 'NonNullable', 'ReturnType', 'Parameters', 'Date', 'RegExp', 'Error', 'ArrayBuffer', 'Uint8Array', 'Int8Array', 'Uint16Array', 'Int16Array', 'Uint32Array', 'Int32Array', 'Float32Array', 'Float64Array', 'Object', 'Function', 'Symbol']);
	const typeRefsIn = (node: ts.Node): string[] => {
		const refs: string[] = [];
		const visit = (n: ts.Node) => {
			if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) refs.push(n.typeName.text);
			ts.forEachChild(n, visit);
		};
		visit(node);
		return refs;
	};
	// Give unannotated exported functions in a plugin's platform file their sibling `.d.ts` return type so callers see the published contract,
	// unless the return type refers to a type already declared in `ownSf` (where `import(relBase)` would split it from module augmentations).
	const dtsFns = new Map<string, ts.FunctionDeclaration[]>();
	for (const st of declaredSf.statements) {
		if (!ts.isFunctionDeclaration(st) || !st.name || st.typeParameters?.length) continue;
		const list = dtsFns.get(st.name.text) ?? [];
		list.push(st);
		dtsFns.set(st.name.text, list);
	}
	const requiredParamCount = (params: ts.NodeArray<ts.ParameterDeclaration>) => {
		let count = 0;
		for (const p of params) {
			if (p.questionToken || p.initializer || p.dotDotDotToken) break;
			count++;
		}
		return count;
	};
	const edits: { at: number; text: string }[] = [];
	for (const st of ownSf.statements) {
		if (!ts.isFunctionDeclaration(st) || !st.name || !st.body || st.typeParameters?.length) continue;
		const isExported = !!ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
		const sigs = dtsFns.get(st.name.text);
		if (!isExported || !sigs?.length) continue;
		// Propagate optional trailing parameters from the sibling `.d.ts` contract (e.g. `shareUrl(url, text, subject)` vs `subject?: string`).
		const minReq = Math.min(...sigs.map((s) => requiredParamCount(s.parameters)));
		if (minReq < requiredParamCount(st.parameters)) {
			for (let i = minReq; i < st.parameters.length; i++) {
				const p = st.parameters[i];
				if (p.questionToken || p.initializer || p.dotDotDotToken) break;
				edits.push({ at: p.name.getEnd(), text: '?' });
			}
		}
		if (st.type || sigs.length !== 1 || !sigs[0].type) continue;
		const refs = typeRefsIn(sigs[0].type);
		if (refs.some((r) => own.local.has(r))) continue;
		edits.push({ at: st.body.getStart(ownSf), text: `: ReturnType<typeof import(${JSON.stringify(relBase)}).${st.name.text}> ` });
	}
	// Align class methods in the platform file with the sibling `.d.ts` contract:
	// - optional trailing parameters where `.d.ts` allows fewer arguments (e.g. `pause()`, `getItem(src)`);
	// - return types for unannotated methods whose `.d.ts` return type uses in-scope types (e.g. `static signIn(): Promise<User>`);
	// - declaration-merged interfaces for overloaded inherited methods (e.g. `Canvas.getContext('2d')`, `Task.on('progress', ...)`).
	const dtsTypes = new Map<string, (ts.ClassElement | ts.TypeElement)[]>();
	for (const st of declaredSf.statements) {
		if ((ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st)) && st.name) {
			dtsTypes.set(st.name.text, [...(dtsTypes.get(st.name.text) ?? []), ...st.members]);
		}
	}
	const lines: string[] = [];
	const typeImports = new Map<string, Set<string>>();
	const needType = (name: string): boolean => {
		if (own.local.has(name) || BUILTIN_TYPES.has(name)) return true;
		const spec = declared.from.get(name);
		if (spec) {
			const set = typeImports.get(spec) ?? new Set<string>();
			set.add(name);
			typeImports.set(spec, set);
			return true;
		}
		if (declared.exported.has(name)) {
			const set = typeImports.get(relBase) ?? new Set<string>();
			set.add(name);
			typeImports.set(relBase, set);
			return true;
		}
		return false;
	};
	const isStaticMember = (m: ts.Node) => ts.canHaveModifiers(m) && !!ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
	const memberKey = (m: ts.ClassElement | ts.TypeElement) => (m.name && ts.isIdentifier(m.name) ? `${isStaticMember(m) ? 'static:' : ''}${m.name.text}` : null);
	for (const st of ownSf.statements) {
		if (!ts.isClassDeclaration(st) || !st.name) continue;
		const dtsMembers = dtsTypes.get(st.name.text);
		if (!dtsMembers?.length) continue;
		const byKey = new Map<string, (ts.MethodDeclaration | ts.MethodSignature)[]>();
		for (const m of dtsMembers) {
			if (!ts.isMethodDeclaration(m) && !ts.isMethodSignature(m)) continue;
			const k = memberKey(m);
			if (!k) continue;
			const list = byKey.get(k) ?? [];
			list.push(m);
			byKey.set(k, list);
		}
		const ownMethodKeys = new Set<string>();
		for (const m of st.members) {
			if (!ts.isMethodDeclaration(m) || !m.body || m.typeParameters?.length) continue;
			const k = memberKey(m);
			if (!k) continue;
			ownMethodKeys.add(k);
			const sigs = byKey.get(k);
			if (!sigs?.length) continue;
			const minReq = Math.min(...sigs.map((s) => requiredParamCount(s.parameters)));
			for (let i = minReq; i < m.parameters.length; i++) {
				const p = m.parameters[i];
				if (!p.questionToken && !p.initializer && !p.dotDotDotToken) edits.push({ at: p.name.getEnd(), text: '?' });
			}
			if (!m.type && sigs.length === 1 && sigs[0].type && !sigs[0].typeParameters?.length) {
				const refs = typeRefsIn(sigs[0].type);
				if (refs.every(needType)) edits.push({ at: m.body.getStart(ownSf), text: `: ${sigs[0].type.getText(declaredSf)} ` });
			}
		}
		const merged: string[] = [];
		for (const [k, sigs] of byKey) {
			if (k.startsWith('static:') || ownMethodKeys.has(k) || sigs.length < 2) continue;
			if (sigs.some((s) => s.typeParameters?.length)) continue;
			const refs = sigs.flatMap((s) => [...s.parameters.flatMap((p) => (p.type ? typeRefsIn(p.type) : [])), ...(s.type ? typeRefsIn(s.type) : [])]);
			if (!refs.every(needType)) continue;
			for (const s of sigs) merged.push(`  ${s.getText(declaredSf).replace(/^(?:public|private|protected|abstract|readonly)\s+/, '').replace(/;\s*$/, '')};`);
		}
		if (merged.length) {
			const isExported = !!ts.getModifiers(st)?.some((x) => x.kind === ts.SyntaxKind.ExportKeyword);
			lines.push(`${isExported ? 'export ' : ''}interface ${st.name.text} {\n${merged.join('\n')}\n}`);
		}
	}
	// Inline `declare module '...'` augmentations (and any sibling interfaces they reference, such as Firebase's
	// `declare module '@nativescript/firebase-core' { export interface Firebase extends FirebaseAnalytics {} }`)
	// into the platform `.ts` file so return types bind to the compiled `.ts` classes instead of duplicate `.d.ts` classes.
	const declIfaces = new Map<string, ts.InterfaceDeclaration | ts.TypeAliasDeclaration>();
	for (const st of declaredSf.statements) {
		if ((ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) && st.name) declIfaces.set(st.name.text, st);
	}
	const inlinedIfaces = new Set<string>();
	const inlineIface = (name: string) => {
		if (inlinedIfaces.has(name) || own.local.has(name)) return;
		const decl = declIfaces.get(name);
		if (!decl) return;
		inlinedIfaces.add(name);
		for (const ref of typeRefsIn(decl)) {
			if (declIfaces.has(ref)) inlineIface(ref);
			else needType(ref);
		}
		// Strip invalid `static ` modifiers on interface members (present in `@nativescript/firebase-*` `.d.ts` files).
		lines.push(decl.getText(declaredSf).replace(/^(\s*)static\s+/gm, '$1'));
	};
	for (const st of declaredSf.statements) {
		if (!ts.isModuleDeclaration(st) || !ts.isStringLiteral(st.name)) continue;
		for (const ref of typeRefsIn(st)) {
			if (declIfaces.has(ref)) inlineIface(ref);
			else needType(ref);
		}
		// Also walk heritage clauses (`extends FirebaseAnalytics`) inside the module declaration.
		const visitHeritage = (n: ts.Node) => {
			if (ts.isExpressionWithTypeArguments(n) && ts.isIdentifier(n.expression)) {
				if (declIfaces.has(n.expression.text)) inlineIface(n.expression.text);
			}
			ts.forEachChild(n, visitHeritage);
		};
		visitHeritage(st);
		lines.push(st.getText(declaredSf));
	}
	let patched = code;
	for (const e of edits.sort((a, b) => b.at - a.at)) patched = patched.slice(0, e.at) + e.text + patched.slice(e.at);
	for (const [spec, names] of typeImports) lines.unshift(`import type { ${[...names].join(', ')} } from ${JSON.stringify(spec)};`);
	for (const name of declared.exported) {
		if (own.exported.has(name) || inlinedIfaces.has(name)) continue;
		const spec = declared.from.get(name);
		if (own.local.has(name)) lines.push(`export { ${name} };`);
		else if (spec) lines.push(`export { ${name} } from ${JSON.stringify(spec)};`);
		else if (declared.local.get(name) === 'type') lines.push(`export type { ${name} } from ${JSON.stringify(relBase)};`);
	}
	for (const spec of declared.stars) if (!own.stars.has(spec)) lines.push(`export * from ${JSON.stringify(spec)};`);
	return lines.length ? `${patched}\n${lines.join('\n')}\n` : patched;
}
