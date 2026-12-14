// Static route discovery, in-session route sweep synthesis, and route coverage reporting for `ns compile verify`.
// Supports Angular Routes trees (including lazy `loadChildren`, imported child arrays, named outlets, `canActivate` guards,
// and enum/const path expressions) as well as plain NativeScript XML page projects.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import type { BehavioralTrace } from './protocol.ts';
import type { VerifyStep } from './recorder.ts';

export interface DiscoveredRoute {
	/** Stable filesystem-safe identifier derived from the route URL (e.g. `talk__today`). */
	id: string;
	/** Full Angular/NativeScript navigable route path (e.g. `/talk/(todayTab:today)`, `/login`). */
	url: string;
	/** Optional named router outlet (e.g. `todayTab`, `chatbot`). */
	outlet?: string;
	/** True when this route or any ancestor declares a route guard (`canActivate`, `canActivateChild`, `canMatch`). */
	guarded: boolean;
	/** True when the route contains dynamic `:param` segments. */
	parameterized: boolean;
	/** Parameter names extracted from `:param` segments (if any). */
	params: string[];
	/** Component class name if statically visible (`component` or `loadComponent`). */
	component?: string;
	/** Relative source file where this route entry was declared. */
	sourceFile: string;
}

export interface DiscoveredRedirect {
	from: string;
	to: string;
	sourceFile: string;
}

export interface RouteManifest {
	framework: 'angular' | 'nativescript-core' | 'unknown';
	appDir: string;
	entryFiles: string[];
	routes: DiscoveredRoute[];
	redirects: DiscoveredRedirect[];
}

export interface RouteCoverageSummary {
	framework: RouteManifest['framework'];
	totalRoutes: number;
	navigableRoutes: number;
	coveredCount: number;
	coveragePct: number;
	unguardedTotal: number;
	unguardedCovered: number;
	guardedTotal: number;
	guardedCovered: number;
	visited: string[];
	uncovered: Array<{ url: string; guarded: boolean; parameterized: boolean; component?: string }>;
}

export type RouteSweepSelection = 'all' | 'unguarded' | 'guarded' | string[];

export interface RouteSweepOptions {
	selection?: RouteSweepSelection;
	routeParams?: Record<string, string>;
	setup?: readonly VerifyStep[];
	/** Settle wait (seconds) after each in-session route navigation (default: 1.5). */
	waitSec?: number;
	/** Maximum number of routes included in the sweep (default: 50). */
	maxRoutes?: number;
}

export const DEFAULT_VERIFY_ROUTE_SCHEME = 'ns-verify://route';

function toPosix(p: string): string {
	return p.split(sep).join('/');
}

function slugifyRoute(url: string): string {
	const cleaned = url
		.replace(/^\/+/, '')
		.replace(/[():]+/g, '_')
		.replace(/[^a-zA-Z0-9]+/g, '_')
		.replace(/^_+|_+$/g, '')
		.toLowerCase();
	return cleaned || 'root';
}

function joinRoutePath(parentUrl: string, seg: string, outlet?: string): string {
	const cleanParent = parentUrl === '/' ? '' : parentUrl.replace(/\/+$/, '');
	const cleanSeg = seg.replace(/^\/+|\/+$/g, '');
	if (outlet) {
		const outletPart = `(${outlet}:${cleanSeg})`;
		return cleanParent ? `${cleanParent}/${outletPart}` : `/${outletPart}`;
	}
	if (!cleanSeg) return cleanParent || '/';
	return `${cleanParent}/${cleanSeg}`;
}

function extractParams(url: string): string[] {
	const params: string[] = [];
	for (const m of url.matchAll(/(?:^|[/(]):([A-Za-z_][A-Za-z0-9_]*)/g)) {
		if (!params.includes(m[1])) params.push(m[1]);
	}
	return params;
}

/** Detects the project's source root (`src/` or `app/`) from `nativescript.config.ts` or directory layout. */
function detectAppRoot(appDir: string): string {
	const nsConfig = join(appDir, 'nativescript.config.ts');
	if (existsSync(nsConfig)) {
		try {
			const text = readFileSync(nsConfig, 'utf8');
			const m = /appPath\s*:\s*['"]([^'"]+)['"]/.exec(text);
			if (m) {
				const candidate = resolve(appDir, m[1]);
				if (existsSync(candidate)) return candidate;
			}
		} catch {}
	}
	for (const candidate of ['src', 'app']) {
		const full = join(appDir, candidate);
		if (existsSync(full) && statSync(full).isDirectory()) return full;
	}
	return appDir;
}

/** Resolves a TypeScript module specifier (relative or `~/...`) to a `.ts` file on disk. */
function resolveTsModule(fromFile: string, specifier: string, srcRoot: string): string | null {
	let base: string | null = null;
	if (specifier.startsWith('~/')) {
		base = resolve(srcRoot, specifier.slice(2));
	} else if (specifier.startsWith('./') || specifier.startsWith('../')) {
		base = resolve(dirname(fromFile), specifier);
	} else {
		return null;
	}
	const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')];
	for (const c of candidates) {
		if (existsSync(c) && statSync(c).isFile()) return c;
	}
	return null;
}

interface ParsedFileCache {
	sf: ts.SourceFile;
	imports: Map<string, { file: string; exportName: string }>;
	enums: Map<string, Map<string, string>>;
	consts: Map<string, ts.Expression>;
}

function parseTsFile(file: string, srcRoot: string, cache: Map<string, ParsedFileCache>): ParsedFileCache | null {
	const abs = resolve(file);
	const cached = cache.get(abs);
	if (cached) return cached;
	if (!existsSync(abs)) return null;
	let sf: ts.SourceFile;
	try {
		sf = ts.createSourceFile(abs, readFileSync(abs, 'utf8'), ts.ScriptTarget.Latest, true);
	} catch {
		return null;
	}
	const imports = new Map<string, { file: string; exportName: string }>();
	const enums = new Map<string, Map<string, string>>();
	const consts = new Map<string, ts.Expression>();

	for (const stmt of sf.statements) {
		if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
			const target = resolveTsModule(abs, stmt.moduleSpecifier.text, srcRoot);
			if (!target) continue;
			const nb = stmt.importClause?.namedBindings;
			if (nb && ts.isNamedImports(nb)) {
				for (const el of nb.elements) {
					const local = el.name.text;
					const exported = el.propertyName ? el.propertyName.text : local;
					imports.set(local, { file: target, exportName: exported });
				}
			}
		} else if (ts.isEnumDeclaration(stmt)) {
			const members = new Map<string, string>();
			for (const m of stmt.members) {
				const name = ts.isIdentifier(m.name) || ts.isStringLiteralLike(m.name) ? m.name.text : null;
				if (!name || !m.initializer) continue;
				if (ts.isStringLiteralLike(m.initializer)) {
					members.set(name, m.initializer.text);
				}
			}
			enums.set(stmt.name.text, members);
		} else if (ts.isVariableStatement(stmt)) {
			for (const decl of stmt.declarationList.declarations) {
				if (ts.isIdentifier(decl.name) && decl.initializer) {
					consts.set(decl.name.text, decl.initializer);
				}
			}
		}
	}

	const entry: ParsedFileCache = { sf, imports, enums, consts };
	cache.set(abs, entry);
	return entry;
}

/** Evaluates simple static string expressions (string literals, enum member accesses, template literals, const aliases). */
function evalStaticString(expr: ts.Expression, file: ParsedFileCache, srcRoot: string, cache: Map<string, ParsedFileCache>, depth = 0): string | null {
	if (depth > 8) return null;
	const inner = ts.skipOuterExpressions(expr);
	if (ts.isStringLiteralLike(inner)) return inner.text;
	if (ts.isTemplateExpression(inner)) {
		let out = inner.head.text;
		for (const span of inner.templateSpans) {
			const part = evalStaticString(span.expression, file, srcRoot, cache, depth + 1);
			if (part === null) return null;
			out += part + span.literal.text;
		}
		return out;
	}
	if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
		const l = evalStaticString(inner.left, file, srcRoot, cache, depth + 1);
		const r = evalStaticString(inner.right, file, srcRoot, cache, depth + 1);
		return l !== null && r !== null ? l + r : null;
	}
	if (ts.isIdentifier(inner)) {
		const local = file.consts.get(inner.text);
		if (local) return evalStaticString(local, file, srcRoot, cache, depth + 1);
		const imp = file.imports.get(inner.text);
		if (imp) {
			const target = parseTsFile(imp.file, srcRoot, cache);
			const exp = target?.consts.get(imp.exportName);
			if (target && exp) return evalStaticString(exp, target, srcRoot, cache, depth + 1);
		}
		return null;
	}
	if (ts.isPropertyAccessExpression(inner) && ts.isIdentifier(inner.expression)) {
		const enumName = inner.expression.text;
		const memberName = inner.name.text;
		const localEnum = file.enums.get(enumName);
		if (localEnum?.has(memberName)) return localEnum.get(memberName)!;
		const imp = file.imports.get(enumName);
		if (imp) {
			const target = parseTsFile(imp.file, srcRoot, cache);
			const targetEnum = target?.enums.get(imp.exportName);
			if (targetEnum?.has(memberName)) return targetEnum.get(memberName)!;
		}
	}
	return null;
}

function getProp(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
	for (const p of obj.properties) {
		if (!ts.isPropertyAssignment(p)) continue;
		const key = ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name) ? p.name.text : null;
		if (key === name) return p.initializer;
	}
	return undefined;
}

/** Extracts a dynamic `import('...').then(m => m.ExportName)` target from `loadChildren` or `loadComponent`. */
function extractDynamicImport(expr: ts.Expression): { specifier: string; exportName?: string } | null {
	let specifier: string | null = null;
	let exportName: string | undefined;
	const walk = (n: ts.Node): void => {
		if (ts.isCallExpression(n)) {
			if (n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments.length >= 1 && ts.isStringLiteralLike(n.arguments[0])) {
				specifier = n.arguments[0].text;
			} else if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'then' && n.arguments.length >= 1) {
				const cb = n.arguments[0];
				if (ts.isArrowFunction(cb) && ts.isPropertyAccessExpression(cb.body)) {
					exportName = cb.body.name.text;
				}
			}
		}
		ts.forEachChild(n, walk);
	};
	walk(expr);
	return specifier ? { specifier, exportName } : null;
}

function extractComponentName(obj: ts.ObjectLiteralExpression): string | undefined {
	const comp = getProp(obj, 'component');
	if (comp && ts.isIdentifier(comp)) return comp.text;
	const loadComp = getProp(obj, 'loadComponent');
	if (loadComp) {
		const dyn = extractDynamicImport(loadComp);
		if (dyn?.exportName) return dyn.exportName;
	}
	return undefined;
}

function findRoutesArrayInFile(file: ParsedFileCache, exportName?: string): ts.ArrayLiteralExpression | null {
	if (exportName) {
		const expr = file.consts.get(exportName);
		if (expr && ts.isArrayLiteralExpression(ts.skipOuterExpressions(expr))) {
			return ts.skipOuterExpressions(expr) as ts.ArrayLiteralExpression;
		}
	}
	// Fallback: look for any exported variable typed as `Routes` or named `*routes*`.
	for (const stmt of file.sf.statements) {
		if (!ts.isVariableStatement(stmt)) continue;
		for (const decl of stmt.declarationList.declarations) {
			if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
			const init = ts.skipOuterExpressions(decl.initializer);
			if (!ts.isArrayLiteralExpression(init)) continue;
			const typeText = decl.type?.getText(file.sf) ?? '';
			if (typeText === 'Routes' || /routes/i.test(decl.name.text)) {
				return init;
			}
		}
	}
	return null;
}

function walkAngularRoutesArray(
	arr: ts.ArrayLiteralExpression,
	file: ParsedFileCache,
	appDir: string,
	srcRoot: string,
	parentUrl: string,
	parentGuarded: boolean,
	cache: Map<string, ParsedFileCache>,
	visitedArrays: Set<string>,
	outRoutes: DiscoveredRoute[],
	outRedirects: DiscoveredRedirect[],
): void {
	const arrayKey = `${file.sf.fileName}:${arr.pos}:${parentUrl}:${parentGuarded}`;
	if (visitedArrays.has(arrayKey)) return;
	visitedArrays.add(arrayKey);

	const relFile = toPosix(relative(appDir, file.sf.fileName));
	for (const el of arr.elements) {
		const node = ts.skipOuterExpressions(el);
		if (!ts.isObjectLiteralExpression(node)) continue;

		const pathExpr = getProp(node, 'path');
		const seg = pathExpr ? (evalStaticString(pathExpr, file, srcRoot, cache) ?? '') : '';
		const outletExpr = getProp(node, 'outlet');
		const outlet = outletExpr ? (evalStaticString(outletExpr, file, srcRoot, cache) ?? undefined) : undefined;
		const guarded = parentGuarded || Boolean(getProp(node, 'canActivate') || getProp(node, 'canActivateChild') || getProp(node, 'canMatch'));
		const fullUrl = joinRoutePath(parentUrl, seg, outlet);

		const redirectExpr = getProp(node, 'redirectTo');
		if (redirectExpr) {
			const to = evalStaticString(redirectExpr, file, srcRoot, cache) ?? redirectExpr.getText(file.sf);
			outRedirects.push({ from: fullUrl, to, sourceFile: relFile });
			continue;
		}

		const childrenExpr = getProp(node, 'children');
		const loadChildrenExpr = getProp(node, 'loadChildren');
		const hasChildren = Boolean(childrenExpr || loadChildrenExpr);
		const component = extractComponentName(node);

		// Leaf or component route (record shell components only if they have no children, to avoid duplicating wrapper layouts).
		if (!hasChildren && (component || seg || outlet)) {
			const params = extractParams(fullUrl);
			outRoutes.push({
				id: slugifyRoute(fullUrl),
				url: fullUrl,
				...(outlet ? { outlet } : {}),
				guarded,
				parameterized: params.length > 0,
				params,
				...(component ? { component } : {}),
				sourceFile: relFile,
			});
		}

		if (childrenExpr) {
			const inner = ts.skipOuterExpressions(childrenExpr);
			if (ts.isArrayLiteralExpression(inner)) {
				walkAngularRoutesArray(inner, file, appDir, srcRoot, fullUrl, guarded, cache, visitedArrays, outRoutes, outRedirects);
			} else if (ts.isIdentifier(inner)) {
				const local = file.consts.get(inner.text);
				if (local && ts.isArrayLiteralExpression(ts.skipOuterExpressions(local))) {
					walkAngularRoutesArray(ts.skipOuterExpressions(local) as ts.ArrayLiteralExpression, file, appDir, srcRoot, fullUrl, guarded, cache, visitedArrays, outRoutes, outRedirects);
				} else {
					const imp = file.imports.get(inner.text);
					if (imp) {
						const target = parseTsFile(imp.file, srcRoot, cache);
						const targetArr = target ? findRoutesArrayInFile(target, imp.exportName) : null;
						if (target && targetArr) {
							walkAngularRoutesArray(targetArr, target, appDir, srcRoot, fullUrl, guarded, cache, visitedArrays, outRoutes, outRedirects);
						}
					}
				}
			}
		}

		if (loadChildrenExpr) {
			const dyn = extractDynamicImport(loadChildrenExpr);
			if (dyn) {
				const targetFile = resolveTsModule(file.sf.fileName, dyn.specifier, srcRoot);
				if (targetFile) {
					const target = parseTsFile(targetFile, srcRoot, cache);
					const targetArr = target ? findRoutesArrayInFile(target, dyn.exportName) : null;
					if (target && targetArr) {
						walkAngularRoutesArray(targetArr, target, appDir, srcRoot, fullUrl, guarded, cache, visitedArrays, outRoutes, outRedirects);
					}
				}
			}
		}
	}
}

function findFilesRecursive(dir: string, predicate: (name: string) => boolean, out: string[] = []): string[] {
	if (!existsSync(dir)) return out;
	for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
		if (entry.name === 'node_modules' || entry.name === 'platforms' || entry.name.startsWith('.')) continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) findFilesRecursive(full, predicate, out);
		else if (predicate(entry.name)) out.push(full);
	}
	return out;
}

/**
 * Discovers all statically declared application routes/pages in `appDir`.
 * Supports Angular route trees (`app.routes.ts`, `app-routing.module.ts`, nested `children` & lazy `loadChildren`)
 * and falls back to NativeScript XML page discovery for non-Angular apps.
 */
export function discoverProjectRoutes(appDir: string): RouteManifest {
	const absAppDir = resolve(appDir);
	const srcRoot = detectAppRoot(absAppDir);
	const cache = new Map<string, ParsedFileCache>();

	// 1. Locate top-level Angular routing entry files.
	const preferredEntries = [
		join(srcRoot, 'app', 'app.routes.ts'),
		join(srcRoot, 'app', 'app-routing.module.ts'),
		join(srcRoot, 'app.routes.ts'),
		join(srcRoot, 'app-routing.module.ts'),
	].filter((f) => existsSync(f));

	const entryFiles = preferredEntries.length
		? preferredEntries
		: findFilesRecursive(srcRoot, (name) => /app(?:\.routes|-routing\.module)\.ts$/i.test(name));

	if (entryFiles.length) {
		const routes: DiscoveredRoute[] = [];
		const redirects: DiscoveredRedirect[] = [];
		const visitedArrays = new Set<string>();
		for (const ef of entryFiles) {
			const parsed = parseTsFile(ef, srcRoot, cache);
			const arr = parsed ? findRoutesArrayInFile(parsed) : null;
			if (parsed && arr) {
				walkAngularRoutesArray(arr, parsed, absAppDir, srcRoot, '', false, cache, visitedArrays, routes, redirects);
			}
		}
		// Deduplicate routes by URL while preserving declaration order.
		const deduped: DiscoveredRoute[] = [];
		const seenUrls = new Set<string>();
		for (const r of routes) {
			if (seenUrls.has(r.url)) continue;
			seenUrls.add(r.url);
			deduped.push(r);
		}
		return {
			framework: 'angular',
			appDir: absAppDir,
			entryFiles: entryFiles.map((f) => toPosix(relative(absAppDir, f))),
			routes: deduped,
			redirects,
		};
	}

	// 2. Fallback: NativeScript Core XML page files (excluding `app-root.xml`).
	const xmlFiles = findFilesRecursive(srcRoot, (name) => name.endsWith('.xml') && name !== 'app-root.xml');
	if (xmlFiles.length) {
		const routes: DiscoveredRoute[] = xmlFiles.map((f) => {
			const rel = toPosix(relative(srcRoot, f)).replace(/\.xml$/, '');
			const url = `/${rel}`;
			return {
				id: slugifyRoute(url),
				url,
				guarded: false,
				parameterized: false,
				params: [],
				sourceFile: toPosix(relative(absAppDir, f)),
			};
		});
		return {
			framework: 'nativescript-core',
			appDir: absAppDir,
			entryFiles: xmlFiles.map((f) => toPosix(relative(absAppDir, f))),
			routes,
			redirects: [],
		};
	}

	return {
		framework: 'unknown',
		appDir: absAppDir,
		entryFiles: [],
		routes: [],
		redirects: [],
	};
}

/** Resolves `:param` placeholders in a route URL using `routeParams`, or returns null if any required param is missing. */
export function resolveParameterizedRoute(route: DiscoveredRoute, routeParams: Record<string, string> = {}): string | null {
	if (!route.parameterized) return route.url;
	let resolved = route.url;
	for (const p of route.params) {
		const val = routeParams[p];
		if (!val) return null;
		resolved = resolved.replace(new RegExp(`:${p}\\b`, 'g'), encodeURIComponent(val));
	}
	return resolved;
}

/**
 * Synthesizes an in-session route sweep screen from a `RouteManifest`.
 * All selected routes execute inside a single app session via `['navigate', url]` steps (avoiding per-route cold relaunches).
 */
export function buildRouteSweepScreens(
	manifest: RouteManifest,
	opts: RouteSweepOptions = {},
): Array<{ name: string; steps: VerifyStep[] }> {
	const selection = opts.selection ?? 'unguarded';
	const waitSec = opts.waitSec ?? 1.5;
	const maxRoutes = opts.maxRoutes ?? 50;
	const routeParams = opts.routeParams ?? {};

	const selected = manifest.routes.filter((r) => {
		if (selection === 'all') return true;
		if (selection === 'unguarded') return !r.guarded;
		if (selection === 'guarded') return r.guarded;
		return selection.some((pattern) => {
			const norm = pattern.startsWith('/') ? pattern : `/${pattern}`;
			return r.url === norm || r.id === pattern || r.url.includes(pattern);
		});
	});

	const steps: VerifyStep[] = [];
	if (opts.setup?.length) {
		for (const st of opts.setup) steps.push([...st] as VerifyStep);
	}

	let added = 0;
	for (const route of selected) {
		if (added >= maxRoutes) break;
		const concreteUrl = resolveParameterizedRoute(route, routeParams);
		if (!concreteUrl) continue;
		steps.push(['navigate', concreteUrl]);
		steps.push(['wait', waitSec]);
		steps.push(['shot', route.id]);
		added++;
	}

	if (added === 0) return [];
	const suffix = Array.isArray(selection) ? 'custom' : selection;
	return [{ name: `routes_${suffix}`, steps }];
}

function normalizeRouteUrlForMatch(raw: string): string {
	const stripped = raw.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+/, '');
	const noQuery = stripped.split(/[?#]/)[0];
	const withSlash = noQuery.startsWith('/') ? noQuery : `/${noQuery}`;
	return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') : withSlash;
}

/** Matches a concrete visited URL against a route definition (supporting `:param` wildcards). */
function routeMatchesVisited(route: DiscoveredRoute, visitedUrl: string): boolean {
	const normVisited = normalizeRouteUrlForMatch(visitedUrl);
	const normRoute = normalizeRouteUrlForMatch(route.url);
	if (normVisited === normRoute) return true;
	if (!route.parameterized) return false;
	const reStr = '^' + normRoute.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[A-Za-z_][A-Za-z0-9_]*/g, '[^/)]+') + '$';
	return new RegExp(reStr).test(normVisited);
}

/** Evaluates route coverage by matching `RouteManifest` entries against executed verification steps and captured navigation trace events. */
export function evaluateRouteCoverage(
	manifest: RouteManifest,
	screens: readonly { name: string; steps: readonly VerifyStep[] }[],
	traces: readonly BehavioralTrace[] = [],
): RouteCoverageSummary {
	const visitedRaw = new Set<string>();

	for (const sc of screens) {
		for (const [op, ...args] of sc.steps) {
			if ((op === 'navigate' || op === 'openurl') && typeof args[0] === 'string') {
				visitedRaw.add(normalizeRouteUrlForMatch(args[0]));
			}
		}
	}
	for (const tr of traces) {
		for (const ev of tr.events) {
			if (ev.channel === 'navigation' && ev.target) {
				visitedRaw.add(normalizeRouteUrlForMatch(ev.target));
			}
		}
	}

	const visitedList = [...visitedRaw];
	const visitedMatched: string[] = [];
	const uncovered: RouteCoverageSummary['uncovered'] = [];
	let unguardedTotal = 0;
	let unguardedCovered = 0;
	let guardedTotal = 0;
	let guardedCovered = 0;
	let navigableRoutes = 0;

	for (const r of manifest.routes) {
		if (!r.parameterized) navigableRoutes++;
		if (r.guarded) guardedTotal++;
		else unguardedTotal++;

		const isHit = visitedList.some((v) => routeMatchesVisited(r, v)) || screens.some((s) => s.name === r.id);
		if (isHit) {
			visitedMatched.push(r.url);
			if (r.guarded) guardedCovered++;
			else unguardedCovered++;
		} else {
			uncovered.push({
				url: r.url,
				guarded: r.guarded,
				parameterized: r.parameterized,
				...(r.component ? { component: r.component } : {}),
			});
		}
	}

	const totalRoutes = manifest.routes.length;
	const coveredCount = visitedMatched.length;
	const coveragePct = totalRoutes > 0 ? Math.round((coveredCount / totalRoutes) * 1000) / 10 : 100;

	return {
		framework: manifest.framework,
		totalRoutes,
		navigableRoutes,
		coveredCount,
		coveragePct,
		unguardedTotal,
		unguardedCovered,
		guardedTotal,
		guardedCovered,
		visited: visitedMatched,
		uncovered,
	};
}
