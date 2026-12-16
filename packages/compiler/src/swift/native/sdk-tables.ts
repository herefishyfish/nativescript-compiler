// The iOS SDK's tables built from its symbol graphs: the SDK's path and version, the table caches, extraction and idioms.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { IOS_NATIVE_DECL_RE } from '../../semantics/throws.ts';
import { buildCache } from '../../program/build-caches.ts';
import { cacheDir } from '../../driver/paths.ts';
import { compiledEnv } from '../../program/env.ts';
import type { NativeTable, NativeClass, NativeMethod, NativeProperty, SwiftType, NativeEnum, NativeConstant, NativeFunction } from './sdk-types.ts';

/** A declaration's kind as a scoped import names it (`import class Module.Name`). */
export type ScopedKind = 'class' | 'struct' | 'enum' | 'protocol' | 'typealias';
const SCOPED_KINDS: Record<string, ScopedKind> = { 'swift.class': 'class', 'swift.struct': 'struct', 'swift.enum': 'enum', 'swift.protocol': 'protocol', 'swift.typealias': 'typealias' };

export const TARGET = 'arm64-apple-ios17.0-simulator';

let sdkInfo: { path: string; version: string; build: string } | undefined;
export function sdk() {
	return (sdkInfo ??= {
		path: execFileSync('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-path'], { encoding: 'utf8' }).trim(),
		version: execFileSync('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-version'], { encoding: 'utf8' }).trim(),
		build: execFileSync('xcrun', ['--sdk', 'iphonesimulator', '--show-sdk-build-version'], { encoding: 'utf8' }).trim(),
	});
}
/** A framework the SDK ships only for its umbrella to re-export (`UIUtilities` by UIKit): imported, it auto-links nothing. */
export function isSubframework(module: string): boolean {
	if (process.platform !== 'darwin') return false;
	return existsSync(join(sdk().path, 'System', 'Library', 'SubFrameworks', `${module}.framework`));
}

// By the SDK's build too: a beta and its release candidate share a version and differ in API.
export const tableCache = () => join(compiledEnv('TABLE_CACHE') ?? cacheDir('native-tables'), `ios-${sdk().version}-${sdk().build}`);
/** The layout tables are written in: availability of enums, escaping block parameters, optional protocol properties, typedefs of a plugin's headers, nested @objc types, convenience initializers, a Swift plugin's typealiases expanded, ObjC-only methods and selector arity overloads. */
const TABLE_FORMAT = 12;

export const tables = buildCache(new Map<string, NativeTable>());
/** The key each module outside the SDK was loaded under. */
export const tableKeys = buildCache(new Map<string, string>());

export interface TableOptions {
	/** Arguments that make the module visible to the extractor (`-I`, `-F`); a function runs only when the table is generated. */
	extraArgs?: string[] | (() => string[]);
	/**
	 * A module outside the SDK (a plugin's): its table is cached under this key,
	 * a hash of its sources, apart from the SDK's, and failing to extract it is an error.
	 */
	key?: string;
	/** Internal declarations are in the table too: the module is the app's own, compiled with the code that calls it. */
	internal?: boolean;
}

export function nativeTable(module: string, options: TableOptions = {}): NativeTable {
	let table = tables.get(module);
	if (table && (!options.key || tableKeys.get(module) === options.key)) return table;
	if (process.platform !== 'darwin') return { module, sdk: '', format: TABLE_FORMAT, classes: {}, enums: {}, functions: {}, constants: {}, structs: {} };
	table = undefined;
	const file = options.key ? join(moduleCache(), `${module}-${options.key}.json`) : join(tableCache(), `${module}.json`);
	if (existsSync(file)) table = JSON.parse(readFileSync(file, 'utf8')) as NativeTable;
	if (!table || (table.format ?? 1) !== TABLE_FORMAT) {
		const extraArgs = typeof options.extraArgs === 'function' ? options.extraArgs() : (options.extraArgs ?? []);
		table = generate(module, extraArgs, !!options.key, options.internal);
		// An SDK module the extractor could not read this time (not a module of the SDK at all) is not remembered as empty.
		if (options.key || !isEmptyTable(table)) {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, JSON.stringify(table));
		}
	}
	tables.set(module, table);
	if (options.key) tableKeys.set(module, options.key);
	for (const c of Object.values(table.classes)) if (c.generics?.length) eraseGenerics(c);
	// Memberwise idioms need only the table's structs: a table cached before one was added gets it here.
	for (const [js, spec] of Object.entries(IDIOMS[module] ?? {})) if (spec && !table.functions[js] && MEMBERWISE.test(spec)) memberwiseIdiom(table, js, spec);
	for (const c of Object.values(table.classes)) {
		if (!c.extension) continue;
		for (const m of [...Object.values(c.instance), ...Object.values(c.static), ...Object.values(c.inits)]) categoryModules.set(m, module);
	}
	return table;
}

/** Every top-level type name a module gives Swift code importing it, Swift-only ones too. */
export function swiftTypeNames(t: NativeTable): string[] {
	const names = [
		...Object.values(t.classes)
			.filter((c) => !c.extension)
			.map((c) => c.swift),
		...Object.values(t.enums).flatMap((e) => (e.swift ? [e.swift] : [])),
		...Object.values(t.structs).map((x) => x.swift),
		...Object.keys(t.typealiases ?? {}),
		...Object.keys(t.swiftTypes ?? {}),
	];
	return names.filter((n) => !n.includes('.'));
}

/**
 * An Objective-C generic class (`NSCache<KeyType, ObjectType>`): its members take and give `AnyObject` for each
 * parameter, as the class is named with `AnyObject` arguments (Objective-C generics are erased at run time).
 */
function eraseGenerics(c: NativeClass): void {
	const erase = (t: string) => c.generics!.reduce((s, g) => s.replace(new RegExp(`\\b${g}\\b`, 'g'), 'AnyObject'), t);
	for (const m of [...Object.values(c.instance), ...Object.values(c.static), ...Object.values(c.inits)] as unknown as Record<string, unknown>[]) {
		if (Array.isArray(m.params)) m.params = (m.params as string[]).map(erase);
		if (typeof m.returns === 'string') m.returns = erase(m.returns);
		if (typeof m.type === 'string') m.type = erase(m.type);
	}
}

export const categoryModules = new WeakMap<object, string>();

/** The module adding a member to a class another module declares (`UIView.setPassThroughParent` is TNSWidgets'), which code calling it imports. */
export const categoryModule = (m: NativeMethod | NativeProperty): string | null => categoryModules.get(m) ?? null;

/** The iOS simulator SDK and target the tables are generated for, for building a module to extract. */
export const iosTarget = () => ({ target: TARGET, sdk: sdk().path });

/** Where the tables of modules outside the SDK are cached. */
export const moduleCache = () => join(tableCache(), 'plugins');

/** A module outside the SDK whose table could not be extracted: its lookups find nothing, rather than an SDK module of its name being extracted. */
export function setEmptyTable(module: string, key: string) {
	const table = emptyTable(module);
	mkdirSync(moduleCache(), { recursive: true });
	writeFileSync(join(moduleCache(), `${module}-${key}.json`), JSON.stringify(table));
	tables.set(module, table);
	tableKeys.set(module, key);
}

const declarationModules = buildCache(new Map<string, string>());
const declarationSymbolModules = buildCache(new Map<string, string>());

/** Declarations in `dtsFile` (a plugin's typings) are `module`'s. */
export function registerDeclarationModule(dtsFile: string, module: string) {
	declarationModules.set(resolve(dtsFile), module);
}

/** A specific declaration `name` in `dtsFile` is `module`'s (when one `.d.ts` declares symbols from multiple modules, e.g. ObjC + Swift). */
export function registerDeclarationSymbolModule(dtsFile: string, name: string, module: string) {
	declarationSymbolModules.set(`${resolve(dtsFile)}\0${name}`, module);
}

export function moduleOfDeclaration(fileName: string, symbolName?: string): string | null {
	const resolved = resolve(fileName);
	if (symbolName) {
		const exact = declarationSymbolModules.get(`${resolved}\0${symbolName}`);
		if (exact) return exact;
	}
	return declarationModules.get(resolved) ?? IOS_NATIVE_DECL_RE.exec(fileName)?.[1] ?? /^objc!(.+)\.d\.ts$/.exec(basename(fileName))?.[1] ?? null;
}

// ---------------------------------------------------------------- generation

interface Fragment {
	kind: string;
	spelling: string;
	preciseIdentifier?: string;
}
interface Sym {
	usr: string;
	kind: string;
	path: string[];
	decl: Fragment[];
	params?: { decl: Fragment[] }[];
	returns?: Fragment[];
	introduced?: string;
	mainActor?: boolean;
	objcOnly?: boolean;
	/** A class Swift source declares with initializers of its own (any access level). */
	declaresInit?: boolean;
}
interface Rel {
	kind: string;
	source: string;
	target: string;
	targetFallback?: string;
}

function generate(module: string, extraArgs: string[], plugin = false, internal = false): NativeTable {
	const dir = mkdtempSync(join(tmpdir(), `symbols-${module}-`));
	try {
		try {
			execFileSync(
				'xcrun',
				[
					'swift-symbolgraph-extract',
					'-module-name',
					module,
					'-target',
					TARGET,
					'-sdk',
					sdk().path,
					'-output-dir',
					dir,
					// `private` keeps the `__`-prefixed spellings of NS_REFINED_FOR_SWIFT APIs; non-public symbols are dropped below.
					'-minimum-access-level',
					'private',
					'-skip-synthesized-members',
					'-skip-inherited-docs',
					...extraArgs,
				],
				{ stdio: plugin ? ['ignore', 'ignore', 'pipe'] : 'ignore', maxBuffer: 1 << 28 },
			);
		} catch (e: any) {
			if (!plugin) return emptyTable(module);
			const errors = String(e.stderr ?? '')
				.split('\n')
				.filter((l) => /^\S.*\berror:/.test(l));
			throw new Error(`swift-symbolgraph-extract could not read module ${module}:\n${errors.join('\n') || String(e.stderr ?? e.message).trim()}`);
		}
		function* graphs(): Generator<SymbolGraph> {
			for (const f of readdirSync(dir).sort()) {
				if (f !== `${module}.symbols.json` && !f.startsWith(`${module}@`)) continue;
				const graph = JSON.parse(readFileSync(join(dir, f), 'utf8'));
				rmSync(join(dir, f));
				yield { ...graph, main: f === `${module}.symbols.json` };
			}
		}
		return tableOfGraphs(module, graphs(), { plugin, internal });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** A symbol graph `swift-symbolgraph-extract` writes: the module's own (`main`), or one of its extensions to another module. */
export interface SymbolGraph {
	main: boolean;
	symbols: any[];
	relationships: Rel[];
}

/** A module's table from its symbol graphs; `plugin`, a module outside the SDK. */
export function tableOfGraphs(module: string, graphs: Iterable<SymbolGraph>, { plugin = false, internal = false, sdkVersion }: { plugin?: boolean; internal?: boolean; sdkVersion?: string } = {}): NativeTable {
	const symbols = new Map<string, Sym>();
	const rels: Rel[] = [];
	const swiftTypes: Record<string, ScopedKind> = {};
	// A Swift module's `@objc` declarations (`c:@M@Module@objc(cs)…`, `c:@M@Module@E@…` for an `@objc enum`; in extensions
	// `c:@CM@Module@…`, `c:@CM@Module@@…`) under the USRs Objective-C's would have. A typedef outside the SDK's system
	// headers is named with its header (`c:Branch.h@T@BranchStandardEvent`), an SDK one without (`c:@T@…`).
	const objcUSR = plugin
		? (usr: string) =>
				usr
					.replace(/^c:@C?M@\w+(?:@[A-Z]+@\w+)*@@?(?=objc\()/, 'c:')
					.replace(/^c:@M@\w+@(?=E@)/, 'c:@')
					.replace(/(^|::SYNTHESIZED::)c:[^@:]+@(?=T@)/, '$1c:@')
		: (usr: string) => usr;
	for (const graph of graphs) {
		const initOwners = new Set<string>(plugin ? graph.symbols.filter((s: any) => s.kind.identifier === 'swift.init').map((s: any) => s.pathComponents.slice(0, -1).join('.')) : []);
		if (graph.main) {
			for (const s of graph.symbols) {
				const kind = SCOPED_KINDS[s.kind.identifier];
				if (kind && s.pathComponents.length === 1 && (s.accessLevel === 'public' || s.accessLevel === 'open') && !s.pathComponents[0].startsWith('_')) swiftTypes[s.pathComponents[0]] = kind;
			}
		}
		const swiftObjcMap = new Map<string, string>();
		// A nested `@objc enum` (`YAxis.AxisDependency`) has a Swift USR, where a top-level one has its C enum's.
		const swiftEnums = new Set<string>();
		const swiftEnumSymbols = new Set<unknown>();
		if (plugin) {
			for (const s of graph.symbols) {
				if (!s.identifier.precise.startsWith('s:') || !['swift.protocol', 'swift.class', 'swift.enum'].includes(s.kind.identifier)) continue;
				const declText = (s.declarationFragments ?? []).map((x: Fragment) => x.spelling).join('');
				if (!/@objc\b/.test(declText)) continue;
				const explicit = /@objc\((\w+)\)/.exec(declText)?.[1];
				const name = explicit ?? s.pathComponents.at(-1);
				if (!name) continue;
				const usr = s.kind.identifier === 'swift.enum' ? `c:@E@${name}` : `c:objc(${s.kind.identifier === 'swift.protocol' ? 'pl' : 'cs'})${name}`;
				swiftObjcMap.set(s.identifier.precise, usr);
				if (s.kind.identifier === 'swift.enum') {
					swiftEnums.add(usr);
					swiftEnumSymbols.add(s);
				}
			}
			if (swiftObjcMap.size) {
				const ownerOf = new Map<string, string>();
				for (const r of graph.relationships as Rel[]) if ((r.kind === 'memberOf' || r.kind === 'requirementOf') && swiftObjcMap.has(r.target)) ownerOf.set(r.source, swiftObjcMap.get(r.target)!);
				for (const s of graph.symbols) {
					const mapped = swiftObjcMap.get(s.identifier.precise);
					if (mapped) {
						s.identifier.precise = mapped;
						continue;
					}
					const ownerUsr = ownerOf.get(s.identifier.precise);
					if (!ownerUsr || !s.identifier.precise.startsWith('s:')) continue;
					const declText = (s.declarationFragments ?? []).map((x: Fragment) => x.spelling).join('');
					const last = s.pathComponents.at(-1) ?? '';
					// Objective-C names a case by its enum's name and its own (`AxisDependencyLeft`), unless it names one itself.
					if (s.kind.identifier === 'swift.enum.case' && swiftEnums.has(ownerUsr)) {
						const usr = `${ownerUsr}@${/@objc\((\w+)\)/.exec(declText)?.[1] ?? ownerUsr.slice('c:@E@'.length) + upperFirst(last)}`;
						swiftObjcMap.set(s.identifier.precise, usr);
						s.identifier.precise = usr;
						swiftEnumSymbols.add(s);
						continue;
					}
					if (!/@objc\b/.test(declText) && !ownerUsr.includes('objc(pl)')) continue;
					if (s.kind.identifier === 'swift.method' || s.kind.identifier === 'swift.type.method' || s.kind.identifier === 'swift.init') {
						const part = s.kind.identifier === 'swift.type.method' ? 'cm' : 'im';
						const explicitSel = /@objc\(([^)]+)\)/.exec(declText)?.[1];
						const m = /^(\w+)\(([^)]*)\)$/.exec(last);
						const lbls = m && m[2] ? m[2].split(':').slice(0, -1) : [];
						const sel = explicitSel ?? (m ? `${m[1]}${lbls.length ? (lbls[0] === '_' ? ':' : `With${upperFirst(lbls[0])}:`) + lbls.slice(1).map((l) => (l === '_' ? ':' : `${l}:`)).join('') : ''}` : last);
						swiftObjcMap.set(s.identifier.precise, `${ownerUsr}(${part})${sel}`);
						s.identifier.precise = `${ownerUsr}(${part})${sel}`;
					} else if (s.kind.identifier === 'swift.property' || s.kind.identifier === 'swift.type.property') {
						const part = s.kind.identifier === 'swift.type.property' ? 'cpy' : 'py';
						swiftObjcMap.set(s.identifier.precise, `${ownerUsr}(${part})${last}`);
						s.identifier.precise = `${ownerUsr}(${part})${last}`;
					}
				}
			}
		}
		for (const s of graph.symbols) {
			const swiftClass = plugin && s.kind.identifier === 'swift.class' && /^c:@M@/.test(s.identifier.precise);
			s.identifier.precise = objcUSR(s.identifier.precise);
			const sym = compact(s, internal);
			if (sym && swiftClass && initOwners.has(sym.path.join('.'))) sym.declaresInit = true;
			if (sym && plugin && sym.decl.some((f, i) => f.spelling === 'MainActor' && sym.decl[i - 1]?.spelling === '@')) sym.mainActor = true;
			if (!sym) continue;
			const prev = symbols.get(sym.usr);
			// An Objective-C method with a completion handler is imported twice under one USR; the `async` variant drops the handler.
			// A Swift enum's own declaration over the C enum its module's generated header makes of it, which Swift code cannot pass.
			if (!prev || isAsync(prev) || swiftEnumSymbols.has(s)) symbols.set(sym.usr, sym);
		}
		for (const r of graph.relationships as Rel[]) rels.push({ ...r, source: objcUSR(swiftObjcMap.get(r.source) ?? r.source), target: objcUSR(swiftObjcMap.get(r.target) ?? r.target) });
	}
	return { ...build(module, symbols, rels, plugin, sdkVersion ?? sdk().version), swiftTypes };
}

const isEmptyTable = (t: NativeTable) => [t.classes, t.enums, t.functions, t.constants, t.structs].every((x) => !Object.keys(x).length);

function emptyTable(module: string, sdkVersion = sdk().version): NativeTable {
	return { module, sdk: sdkVersion, format: TABLE_FORMAT, classes: {}, enums: {}, functions: {}, constants: {}, structs: {} };
}

function compact(s: any, internal = false): Sym | null {
	let usr: string = s.identifier.precise;
	// Fields of a struct Swift knows by its typedef (`_NSRange` as `NSRange`) appear only as the typedef's synthesized members.
	const typedefField = /@FI@(\w+)::SYNTHESIZED::(c:@T@\w+)$/.exec(usr);
	if (typedefField) usr = `${typedefField[2]}@FI@${typedefField[1]}`;
	else if (usr.includes('::SYNTHESIZED::')) return null;
	// Visible only to a module importing its SPI (`@_spi(Name) import`).
	if (s.spi && !internal) return null;
	if (s.accessLevel !== 'public' && s.accessLevel !== 'open' && !(internal && s.accessLevel === 'internal')) return null;
	const avail: any[] = s.availability ?? [];
	const applies = (a: any) => !a.domain || a.domain === 'iOS' || a.domain === 'Swift' || a.domain === '*';
	if (avail.some((a) => applies(a) && (a.isUnconditionallyUnavailable || a.obsoleted))) return null;
	const ios = avail.find((a) => a.domain === 'iOS')?.introduced;
	const objcOnly = avail.some((a) => a.domain === 'Swift' && a.introduced && a.introduced.major >= 100);
	return {
		usr,
		kind: s.kind.identifier,
		path: s.pathComponents,
		decl: s.declarationFragments ?? [],
		params: s.functionSignature?.parameters?.map((p: any) => ({ decl: p.declarationFragments })),
		returns: s.functionSignature?.returns,
		introduced: ios ? `${ios.major}.${ios.minor ?? 0}` : undefined,
		...(objcOnly ? { objcOnly: true } : {}),
	};
}

const isAsync = (s: Sym) => s.decl.some((f) => f.kind === 'keyword' && f.spelling === 'async');
const hasKeyword = (s: Sym, k: string) => s.decl.some((f) => f.kind === 'keyword' && f.spelling === k);

/** A printable Swift type from declaration fragments. */
function typeText(fragments: Fragment[]): SwiftType {
	return fragments
		.map((f) => f.spelling)
		.join('')
		.replace(/@escaping /g, '')
		.replace(/\s+/g, ' ')
		.trim()
		.replace(/\[(\w[\w.]*) : /g, '[$1: ');
}

function paramType(fragments: Fragment[]): SwiftType {
	const text = typeText(fragments);
	return text.slice(text.indexOf(': ') + 2);
}

/** The type of a property or variable declaration. */
function valueType(s: Sym): SwiftType {
	const at = s.decl.findIndex((f) => f.kind === 'identifier');
	const text = typeText(s.decl.slice(at + 1));
	return text
		.replace(/^: /, '')
		.replace(/ \{.*\}$/, '')
		.replace(/ = .*$/, '');
}

function returnType(s: Sym): SwiftType {
	const text = s.returns ? typeText(s.returns) : '';
	return text === '' || text === '()' ? 'Void' : text;
}

/** `present(_:animated:completion:)` → base name and argument labels. */
function swiftName(s: Sym) {
	const last = s.path[s.path.length - 1];
	const m = /^(.*?)\((.*)\)$/.exec(last);
	if (!m) return { base: last, labels: [] as (string | null)[] };
	return {
		base: m[1],
		labels: m[2]
			.split(':')
			.slice(0, -1)
			.map((l) => (l === '_' ? null : l)),
	};
}

const owner = (s: Sym) => s.path.slice(0, -1).join('.');
export const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** NativeScript's name for a selector: the parts joined, each after the first capitalized. */
export function jsSelectorName(selector: string): string {
	return selector
		.split(':')
		.filter(Boolean)
		.map((p, i) => (i ? upperFirst(p) : p))
		.join('');
}

/** NativeScript's object-constructor keys for an `init…` selector; the `NSError **` part is not one. */
function constructorKeys(selector: string, errorPart?: number): string {
	const parts = selector.includes(':') ? selector.split(':').slice(0, -1).filter(Boolean) : [];
	const keys = parts
		.filter((_, i) => i !== errorPart)
		.map((p, i) => {
			if (i) return p;
			const rest = p.replace(/^init/, '').replace(/^With(?=[A-Z_])/, '');
			return /^[A-Z][A-Z]/.test(rest) ? rest : rest.charAt(0).toLowerCase() + rest.slice(1);
		});
	return keys.join(',');
}

const errorPartOf = (selector: string) => {
	const parts = selector.split(':').filter(Boolean);
	for (let i = parts.length - 1; i >= 0; i--) if (/error$/i.test(parts[i])) return i;
	return parts.length - 1;
};

function method(s: Sym, selector: string, ownerSwift: string): NativeMethod {
	const { base, labels } = swiftName(s);
	const isInit = s.kind === 'swift.init';
	const params = (s.params ?? []).map((p) => paramType(p.decl));
	const escaping = escapingParams(s);
	const m: NativeMethod = { kind: isInit ? 'init' : 'method', swift: base, labels, params, returns: 'Void', selector };
	if (isInit) {
		const text = typeText(s.decl);
		const optional = /\binit\?/.test(text) ? '?' : /\binit!/.test(text) ? '!' : '';
		m.returns = ownerSwift + optional;
		if (optional) m.failable = true;
		if (hasKeyword(s, 'convenience')) m.convenience = true;
	} else m.returns = returnType(s);
	if (hasKeyword(s, 'throws')) {
		m.throws = true;
		m.errorParam = errorPartOf(selector);
	}
	if (escaping.length) m.escaping = escaping;
	if (s.introduced) m.introduced = s.introduced;
	if (s.mainActor) m.mainActor = true;
	if (s.objcOnly) m.objcOnly = true;
	return m;
}

/** Which parameters of a declaration are `@escaping`, by the declaration's own fragments (the signature's leave the attribute out). */
function escapingParams(s: Sym): number[] {
	const out: number[] = [];
	let k = -1;
	let afterExternal = false;
	for (const f of s.decl) {
		if (f.kind === 'externalParam' || (f.kind === 'internalParam' && !afterExternal)) k++;
		afterExternal = f.kind === 'externalParam' || (afterExternal && f.kind === 'text' && !f.spelling.trim());
		if (k >= 0 && /@escaping/.test(f.spelling) && !out.includes(k)) out.push(k);
	}
	return out;
}

/** Which parameters of a declaration have default values. */
function defaultedParams(s: Sym): boolean[] {
	const out: boolean[] = [];
	for (const f of s.decl) {
		if (f.kind === 'externalParam') out.push(false);
		else if (f.kind === 'text' && out.length && / = /.test(f.spelling)) out[out.length - 1] = true;
	}
	return out;
}

function property(s: Sym): NativeProperty {
	const readonly = hasKeyword(s, 'let') || (!hasKeyword(s, 'set') && s.decl.some((f) => f.spelling.includes('{')));
	const p: NativeProperty = { kind: 'property', swift: s.path[s.path.length - 1], type: valueType(s), readonly };
	if (s.introduced) p.introduced = s.introduced;
	if (s.mainActor) p.mainActor = true;
	return p;
}

const OBJC = /^c:objc\((cs|pl)\)([A-Za-z0-9_]+)(?:\((im|cm|py|cpy)\)(.+))?$/;

/**
 * A Swift plugin's own typealiases (`NSUIColor` of `UIColor`, `DefaultFillFormatter.Block` of a closure type) spelled as
 * the types they name wherever its declarations use them: Swift takes either, and conversions match on the named type.
 */
function expandSwiftTypealiases(symbols: Map<string, Sym>): void {
	const aliases = new Map<string, Fragment[]>();
	for (const s of symbols.values()) {
		if (s.kind !== 'swift.typealias' || !s.usr.startsWith('s:')) continue;
		const eq = s.decl.findIndex((f) => f.spelling.includes('='));
		if (eq < 0 || s.decl.slice(0, eq).some((f) => f.spelling.includes('<'))) continue;
		const rest = s.decl[eq].spelling.slice(s.decl[eq].spelling.indexOf('=') + 1);
		aliases.set(s.usr, [...(rest.trim() ? [{ kind: 'text', spelling: rest }] : []), ...s.decl.slice(eq + 1)]);
	}
	if (!aliases.size) return;
	const expand = (fragments: Fragment[], depth = 0): Fragment[] => {
		const out: Fragment[] = [];
		fragments.forEach((f, i) => {
			const named = f.kind === 'typeIdentifier' && f.preciseIdentifier && depth < 8 ? aliases.get(f.preciseIdentifier) : undefined;
			if (!named) return void out.push(f);
			// The alias's qualifier (`DefaultFillFormatter.` of `DefaultFillFormatter.Block`) goes with it.
			while (out.length >= 2 && out[out.length - 1].kind === 'text' && out[out.length - 1].spelling === '.' && out[out.length - 2].kind === 'typeIdentifier') out.length -= 2;
			const text = typeText(expand(named, depth + 1));
			const suffixed = /^[?!.]/.test(fragments[i + 1]?.spelling ?? '');
			out.push({ kind: 'typeIdentifier', spelling: suffixed && /->|&/.test(text) ? `(${text})` : text });
		});
		return out;
	};
	for (const s of symbols.values()) {
		if (s.kind === 'swift.typealias') continue;
		s.decl = expand(s.decl);
		if (s.params) s.params = s.params.map((p) => ({ decl: expand(p.decl) }));
		if (s.returns) s.returns = expand(s.returns);
	}
}

function build(module: string, symbols: Map<string, Sym>, rels: Rel[], plugin: boolean, sdkVersion: string): NativeTable {
	const table = emptyTable(module, sdkVersion);
	if (plugin) expandSwiftTypealiases(symbols);
	const types: Record<string, string> = {};
	const memberOf = new Map<string, Rel>();
	const members = new Map<string, string[]>();
	const optionalRequirements = new Set(rels.filter((r) => r.kind === 'optionalRequirementOf').map((r) => r.source));
	for (const r of rels) {
		if (r.kind !== 'memberOf') continue;
		memberOf.set(r.source, r);
		let list = members.get(r.target);
		if (!list) members.set(r.target, (list = []));
		list.push(r.source);
	}
	const classNames = new Set<string>();
	for (const usr of symbols.keys()) {
		const m = OBJC.exec(usr);
		if (m && m[1] === 'cs' && !m[3]) classNames.add(m[2]);
	}
	// A protocol named like a class is `<Name>Protocol` in JavaScript (`NSObjectProtocol`).
	const jsTypeName = (kind: string, name: string) => (kind === 'pl' && (classNames.has(name) || name === 'NSObject') ? name + 'Protocol' : name);
	const fallbackModule = (r?: Rel) => r?.targetFallback?.split('.')[0];
	const fallbackSwift = (r?: Rel) => r?.targetFallback?.split('.').slice(1).join('.');

	const classOf = (usr: string, rel?: Rel): NativeClass | null => {
		const m = OBJC.exec(usr);
		if (!m) return null;
		const js = jsTypeName(m[1], m[2]);
		let c = table.classes[js];
		if (!c) {
			const own = symbols.get(usr);
			table.classes[js] = c = {
				swift: own ? own.path.join('.') : (fallbackSwift(rel) ?? m[2]),
				kind: m[1] === 'cs' ? 'class' : 'protocol',
				module: own ? module : (fallbackModule(rel) ?? module),
				instance: {},
				static: {},
				constructors: {},
				inits: {},
			};
			if (!own) c.extension = true;
			if (own?.introduced) c.introduced = own.introduced;
			if (own?.declaresInit) c.ownInits = true;
			const generics = own?.decl.filter((f) => f.kind === 'genericParameter').map((f) => f.spelling);
			if (generics?.length) c.generics = generics;
		}
		return c;
	};

	for (const r of rels) {
		if ((r.kind !== 'inheritsFrom' && r.kind !== 'conformsTo') || !symbols.has(r.source)) continue;
		const c = OBJC.exec(r.source)?.[3] ? null : classOf(r.source);
		const t = OBJC.exec(r.target);
		if (!c || c.extension || !t || t[3]) continue;
		const name = jsTypeName(t[1], t[2]);
		if (!symbols.has(r.target) && r.targetFallback) types[name] = fallbackModule(r)!;
		if (r.kind === 'inheritsFrom') c.base = name;
		else if (t[1] === 'pl') (c.protocols ??= []).includes(name) || c.protocols.push(name);
	}

	const enumOf = (usr: string, rel?: Rel): NativeEnum | null => {
		const m = /^c:@(?:E|EA|T)@(\w+)$/.exec(usr);
		if (!m) return null;
		const own = symbols.get(usr);
		let e = table.enums[m[1]];
		if (!e) {
			const raw = (members.get(usr) ?? []).map((u) => symbols.get(u)).find((s) => s?.kind === 'swift.init' && s.path[s.path.length - 1] === 'init(rawValue:)');
			table.enums[m[1]] = e = {
				swift: own ? own.path.join('.') : (fallbackSwift(rel) ?? m[1]),
				kind: usr.startsWith('c:@T@') ? 'typedConstants' : own?.kind === 'swift.enum' ? 'enum' : 'options',
				raw: raw?.params?.length ? paramType(raw.params[0].decl) : '',
				cases: {},
			};
			if (own?.introduced) e.introduced = own.introduced;
		}
		return e;
	};

	const fieldsOf = (struct: string) => {
		const fields: Record<string, SwiftType> = {};
		for (const [u, f] of symbols) {
			const field = u.startsWith(struct + '@FI@') && /@FI@(\w+)$/.exec(u);
			if (field) fields[field[1]] = valueType(f);
		}
		return fields;
	};

	const enumCases = new Map<string, { usr: string; cName: string; swift: string }[]>();
	for (const [usr, s] of symbols) {
		const objc = OBJC.exec(usr);
		if (objc) {
			if (!objc[3]) {
				classOf(usr);
				continue;
			}
			const rel = memberOf.get(usr);
			const c = classOf(rel?.target ?? `c:objc(${objc[1]})${objc[2]}`, rel);
			if (!c) continue;
			const [, , , part, name] = objc;
			const isStatic = part === 'cm' || part === 'cpy';
			if (s.kind === 'swift.property' || s.kind === 'swift.type.property') {
				const target = isStatic ? c.static : c.instance;
				const js = part === 'py' || part === 'cpy' ? name : jsSelectorName(name);
				target[js] ??= property(s);
				if (optionalRequirements.has(usr)) (target[js] as NativeProperty).optional = true;
			} else if (s.kind === 'swift.method' || s.kind === 'swift.type.method' || s.kind === 'swift.init') {
				const m = method(s, name, c.swift);
				if (optionalRequirements.has(usr)) m.optional = true;
				const js = jsSelectorName(name);
				if (m.kind === 'init' && !isStatic) {
					c.inits[js] ??= m;
					c.constructors[constructorKeys(name, m.throws ? m.errorParam : undefined)] ??= m;
				} else {
					const bucket = isStatic ? c.static : c.instance;
					const existing = bucket[js];
					if (!existing) bucket[js] = m;
					else if (existing.kind === 'method' && m.kind === 'method' && existing.params.length !== m.params.length && !(existing.overloads ?? []).some((o) => o.params.length === m.params.length)) {
						(existing.overloads ??= []).push(m);
					}
				}
			}
			continue;
		}
		let m: RegExpExecArray | null;
		if (usr.startsWith('s:') && s.kind === 'swift.init') {
			const rel = memberOf.get(usr);
			const c = rel && OBJC.test(rel.target) ? classOf(rel.target, rel) : null;
			if (c) (c.swiftInits ??= []).push({ ...method(s, '', c.swift), errorParam: undefined, defaults: defaultedParams(s) });
		} else if ((m = /^c:@(?:E|EA)@(\w+)@(\w+)$/.exec(usr))) {
			const rel = memberOf.get(usr);
			const e = enumOf(rel?.target ?? `c:@E@${m[1]}`, rel);
			if (!e) continue;
			let list = enumCases.get(m[1]);
			if (!list) enumCases.set(m[1], (list = []));
			list.push({ usr, cName: m[2], swift: s.path.join('.') });
		} else if ((m = /^c:@(?:Ea@\w+@|macro@)?(\w+)$/.exec(usr)) && /property|var/.test(s.kind)) {
			const rel = memberOf.get(usr);
			const typed = rel && /^c:@T@(\w+)$/.exec(rel.target);
			const constant: NativeConstant = { swift: s.path.join('.'), type: valueType(s) };
			if (typed) {
				const e = enumOf(rel.target, rel)!;
				e.cases[m[1]] = { swift: s.path[s.path.length - 1] };
				constant.enumType = typed[1];
			}
			table.constants[m[1]] ??= constant;
		} else if ((m = /^c:@F@(\w+)$/.exec(usr))) {
			const f = cFunction(s);
			if (f) table.functions[m[1]] ??= f;
		} else if ((m = /^c:@SA?@(\w+)$/.exec(usr)) && s.kind === 'swift.struct') {
			table.structs[m[1]] = { swift: s.path.join('.'), fields: fieldsOf(usr) };
		} else if ((m = /^c:@T@(\w+)$/.exec(usr)) && s.kind === 'swift.typealias') {
			const aliased = s.decl.slice(s.decl.findIndex((f) => f.spelling.includes('=')) + 1);
			const target = aliased.length === 1 && /^c:@SA?@\w+$/.test(aliased[0].preciseIdentifier ?? '') ? aliased[0].preciseIdentifier : undefined;
			const fields = fieldsOf(target ?? usr);
			if (target || Object.keys(fields).length) table.structs[m[1]] ??= { swift: s.path.join('.'), fields };
			const text = typeText(s.decl);
			(table.typealiases ??= {})[s.path.join('.')] = text.slice(text.indexOf('=') + 1).trim();
		} else if (s.kind === 'swift.var' && usr.startsWith('s:So') && s.path.length === 1) {
			// An anonymous enum's constant, imported as a global variable.
			table.constants[s.path[0]] ??= { swift: s.path[0], type: valueType(s) };
		} else if (/^c:@(?:E|EA|T)@\w+$/.test(usr) && (s.kind === 'swift.enum' || s.kind === 'swift.struct')) {
			enumOf(usr);
		}
	}

	// A plugin's extension of another module's class adopting a protocol (`extension UIView: Pinging`): the extension's entry has it.
	if (plugin)
		for (const r of rels) {
			const from = OBJC.exec(r.source),
				to = OBJC.exec(r.target);
			if (r.kind !== 'conformsTo' || symbols.has(r.source) || !from || from[1] !== 'cs' || from[3] || !to || to[1] !== 'pl' || to[3]) continue;
			const c = table.classes[jsTypeName('cs', from[2])];
			const name = jsTypeName('pl', to[2]);
			if (c?.extension && !c.protocols?.includes(name)) (c.protocols ??= []).push(name);
		}

	for (const [js, list] of enumCases) {
		const e = table.enums[js];
		const prefix = enumPrefix(
			list.map((c) => c.cName),
			js,
		);
		const global = list.every((c) => !c.swift.includes('.'));
		if (global) e.swift = '';
		for (const c of list) e.cases[c.cName.slice(prefix.length)] = { swift: global ? c.swift : c.swift.slice(c.swift.lastIndexOf('.') + 1) };
	}
	// A type of constants the SDK declares none of (`UNNotificationSoundName`) stays where Swift makes one from its raw value: script passes those.
	for (const [js, e] of Object.entries(table.enums)) if (e.kind === 'typedConstants' && !Object.keys(e.cases).length && !e.raw) delete table.enums[js];

	// A subclass of a UIKit class is isolated as its superclass is, which Swift imports as preconcurrency: calls need nothing.
	for (const c of Object.values(table.classes)) {
		let base = c.base;
		while (base && table.classes[base] && !table.classes[base].extension) base = table.classes[base].base;
		if (c.kind === 'protocol' || (!c.extension && (!base || base === 'NSObject'))) continue;
		for (const m of [...Object.values(c.instance), ...Object.values(c.static), ...Object.values(c.inits)]) delete m.mainActor;
	}
	if (module === 'ObjectiveC') addNSObjectFactories(table);
	// CoreFoundation declares CGFloat itself, so its own symbol graph spells the C typedef as `Double`; every floating field of its CG structs is a CGFloat.
	if (module === 'CoreFoundation') {
		for (const [js, st] of Object.entries(table.structs)) {
			if (!js.startsWith('CG')) continue;
			for (const f in st.fields) if (st.fields[f] === 'Double') st.fields[f] = 'CGFloat';
		}
	}
	if (IDIOMS[module]) addIdioms(table, symbols, IDIOMS[module]);
	if (Object.keys(types).length) table.types = types;
	return table;
}

/**
 * The prefix NativeScript drops from an enum's members: the characters the
 * members and the enum's name share, cut back to where a word starts in every
 * member, and one word more if a member would then start with a digit.
 */
function enumPrefix(names: string[], enumName: string): string {
	let p = commonPrefix([...names, enumName]);
	const backOff = () => {
		let i = p.length - 1;
		while (i > 0 && !/[A-Z]/.test(p[i])) i--;
		p = p.slice(0, Math.max(i, 0));
	};
	while (p && names.some((n) => n.length === p.length || /[a-z]/.test(n[p.length]))) backOff();
	if (p && names.some((n) => /\d/.test(n[p.length]))) backOff();
	while (p && names.every((n) => n[p.length] === '_' && n.length > p.length + 1)) p += '_';
	return p;
}

function commonPrefix(names: string[]): string {
	let p = names[0] ?? '';
	for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1);
	return p;
}

function cFunction(s: Sym): NativeFunction | null {
	const { base, labels } = swiftName(s);
	const params = (s.params ?? []).map((p) => paramType(p.decl));
	const f: NativeFunction = { kind: 'function', swift: base, labels, params, returns: returnType(s) };
	switch (s.kind) {
		case 'swift.func':
			break;
		case 'swift.init': {
			const optional = /\binit\?/.test(typeText(s.decl)) ? '?' : '';
			Object.assign(f, { kind: 'init', owner: owner(s), swift: 'init', returns: owner(s) + optional });
			break;
		}
		case 'swift.method':
			Object.assign(f, { kind: 'method', owner: owner(s), self: 0 });
			break;
		case 'swift.type.method':
			Object.assign(f, { kind: 'staticMethod', owner: owner(s) });
			break;
		case 'swift.property':
			Object.assign(f, { kind: 'property', owner: owner(s), self: 0, returns: valueType(s) });
			break;
		case 'swift.type.property':
			Object.assign(f, { kind: 'staticProperty', owner: owner(s), returns: valueType(s) });
			break;
		default:
			return null;
	}
	if (s.introduced) f.introduced = s.introduced;
	return f;
}

/** `NSObject.new()` is unavailable in Swift; it means `NSObject()`. */
function addNSObjectFactories(table: NativeTable) {
	const c = table.classes.NSObject;
	if (!c) return;
	const init: NativeMethod = { kind: 'init', swift: 'init', labels: [], params: [], returns: c.swift, selector: 'new' };
	c.static.new = init;
	c.constructors[''] ??= { ...init, selector: 'init' };
}

/**
 * C functions and constants with an idiomatic Swift spelling the importer does
 * not record against the C name (most still compile as C). Each JavaScript name maps to:
 * - an overlay symbol path, `#Type` choosing the overload by its first parameter's type;
 * - `Struct(field:field:)`, a struct's memberwise initializer, with `Module:` if another module declares the struct;
 * - null: unavailable in Swift, with no member to call instead.
 */
const IDIOMS: Record<string, Record<string, string | null>> = {
	CoreGraphics: {
		CGRectMake: 'CGRect.init(x:y:width:height:)#CGFloat',
		CGPointMake: 'CoreFoundation:CGPoint(x:y:)',
		CGSizeMake: 'CoreFoundation:CGSize(width:height:)',
		CGVectorMake: 'CoreFoundation:CGVector(dx:dy:)',
		CGRectGetWidth: 'CGRect.width',
		CGRectGetHeight: 'CGRect.height',
		CGRectGetMinX: 'CGRect.minX',
		CGRectGetMidX: 'CGRect.midX',
		CGRectGetMaxX: 'CGRect.maxX',
		CGRectGetMinY: 'CGRect.minY',
		CGRectGetMidY: 'CGRect.midY',
		CGRectGetMaxY: 'CGRect.maxY',
		CGRectIsEmpty: 'CGRect.isEmpty',
		CGRectIsNull: 'CGRect.isNull',
		CGRectIsInfinite: 'CGRect.isInfinite',
		CGRectStandardize: 'CGRect.standardized',
		CGRectIntegral: 'CGRect.integral',
		CGRectInset: 'CGRect.insetBy(dx:dy:)',
		CGRectOffset: 'CGRect.offsetBy(dx:dy:)',
		CGRectUnion: 'CGRect.union(_:)',
		CGRectIntersection: 'CGRect.intersection(_:)',
		CGRectContainsPoint: 'CGRect.contains(_:)#CGPoint',
		CGRectContainsRect: 'CGRect.contains(_:)#CGRect',
		CGRectIntersectsRect: 'CGRect.intersects(_:)',
		CGRectEqualToRect: 'CGRect.equalTo(_:)',
		CGRectApplyAffineTransform: 'CGRect.applying(_:)',
		CGPointEqualToPoint: 'CGPoint.equalTo(_:)',
		CGSizeEqualToSize: 'CGSize.equalTo(_:)',
		CGPointApplyAffineTransform: 'CGPoint.applying(_:)',
		CGSizeApplyAffineTransform: 'CGSize.applying(_:)',
		CGAffineTransformMake: 'CGAffineTransform.init(a:b:c:d:tx:ty:)#CGFloat',
		CGAffineTransformMakeRotation: 'CGAffineTransform.init(rotationAngle:)',
		CGAffineTransformMakeScale: 'CGAffineTransform.init(scaleX:y:)',
		CGAffineTransformMakeTranslation: 'CGAffineTransform.init(translationX:y:)',
		CGAffineTransformRotate: 'CGAffineTransform.rotated(by:)',
		CGAffineTransformScale: 'CGAffineTransform.scaledBy(x:y:)',
		CGAffineTransformTranslate: 'CGAffineTransform.translatedBy(x:y:)',
		CGAffineTransformInvert: 'CGAffineTransform.inverted()',
		CGAffineTransformConcat: 'CGAffineTransform.concatenating(_:)',
		CGAffineTransformIsIdentity: 'CGAffineTransform.isIdentity',
		CGRectZero: 'CGRect.zero',
		CGRectNull: 'CGRect.null',
		CGRectInfinite: 'CGRect.infinite',
		CGPointZero: 'CGPoint.zero',
		CGSizeZero: 'CGSize.zero',
		CGAffineTransformIdentity: 'CGAffineTransform.identity',
	},
	Foundation: {
		NSMakeRange: 'NSRange(location:length:)',
	},
	QuartzCore: {
		CAFrameRateRangeMake: 'CAFrameRateRange(minimum:maximum:preferred:)',
	},
};

const MEMBERWISE = /^(?:(\w+):)?(\w+)\((.*)\)$/;

function memberwiseIdiom(table: NativeTable, js: string, spec: string, introduced?: string) {
	const [, home, struct, labelList] = MEMBERWISE.exec(spec)!;
	const fields = (home ? nativeTable(home) : table).structs[struct]?.fields;
	const labels = labelList.split(':').slice(0, -1);
	if (!fields || labels.some((l) => !fields[l])) return;
	table.functions[js] = { kind: 'init', owner: struct, swift: 'init', labels, params: labels.map((l) => fields[l]), returns: struct, introduced };
}

function addIdioms(table: NativeTable, symbols: Map<string, Sym>, idioms: Record<string, string | null>) {
	const byPath = new Map<string, Sym[]>();
	for (const s of symbols.values()) {
		if (!s.usr.startsWith('s:')) continue;
		const key = s.path.join('.');
		let list = byPath.get(key);
		if (!list) byPath.set(key, (list = []));
		list.push(s);
	}
	for (const [js, spec] of Object.entries(idioms)) {
		const introduced = table.functions[js]?.introduced;
		if (spec === null) {
			delete table.functions[js];
			continue;
		}
		if (MEMBERWISE.test(spec)) {
			memberwiseIdiom(table, js, spec, introduced);
			continue;
		}
		const [path, firstType] = spec.split('#');
		const s = byPath.get(path)?.find((s) => !firstType || (s.params?.[0] && paramType(s.params[0].decl) === firstType));
		if (!s) continue;
		if (s.kind === 'swift.type.property') {
			table.constants[js] = { swift: path, type: valueType(s) };
			continue;
		}
		const f = cFunction(s);
		if (f) table.functions[js] = { ...f, introduced };
	}
}
