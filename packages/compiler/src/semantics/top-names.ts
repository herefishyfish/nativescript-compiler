// Module-level names both backends share: Swift's app module and Kotlin's app package are each one namespace, so the
// program's declarations of one name in several modules take their modules' names apart.
import ts from 'typescript';
import { dollarIdent, intersectionAliasMembers } from './lang.ts';
import { boundNames, hasModifier } from './ast.ts';

/**
 * App mode: a module-level object type the backends declare as a type of its name (an interface, or an alias of a type
 * literal or of an intersection of object types), unless it merges with a class, which is that class.
 */
export function namedObjectType(st: ts.Statement, checker: ts.TypeChecker): st is ts.InterfaceDeclaration | ts.TypeAliasDeclaration {
	if (hasModifier(st, ts.SyntaxKind.DeclareKeyword) && !ts.isInterfaceDeclaration(st) && !ts.isTypeAliasDeclaration(st)) return false;
	const shape = ts.isInterfaceDeclaration(st) || (ts.isTypeAliasDeclaration(st) && (ts.isTypeLiteralNode(st.type) || !!intersectionAliasMembers(st, checker)));
	return shape && !((checker.getSymbolAtLocation(st.name)?.flags ?? 0) & ts.SymbolFlags.Class);
}

/** App mode: the object types (`namedObjectType`) a function's body declares, which the backends declare as the module's. */
export function functionObjectTypes(sf: ts.SourceFile, checker: ts.TypeChecker): (ts.InterfaceDeclaration | ts.TypeAliasDeclaration)[] {
	const out: (ts.InterfaceDeclaration | ts.TypeAliasDeclaration)[] = [];
	const visit = (n: ts.Node, inFunction: boolean): void => {
		if (inFunction && ts.isStatement(n) && namedObjectType(n, checker)) out.push(n);
		ts.forEachChild(n, (c) => visit(c, inFunction || ts.isFunctionLike(n)));
	};
	visit(sf, false);
	return out;
}

/**
 * App mode: whether `where`, in a function-declared object type (`functionObjectTypes`), names `p`, a type parameter of
 * a function or class enclosing that type. The module's type is one class for every call, as an object type of type
 * parameters of its own is one for every instantiation: such a parameter is erased in it.
 */
export function outerTypeParameterOfFunctionType(p: ts.TypeParameterDeclaration, where: ts.Node | undefined, checker: ts.TypeChecker): boolean {
	const owner = p.parent;
	if (!ts.isFunctionLike(owner) && !ts.isClassLike(owner)) return false;
	for (let n = where; n && n !== owner; n = n.parent) {
		if ((ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) && namedObjectType(n, checker)) return !!ts.findAncestor(n.parent, (a) => a === owner);
	}
	return false;
}

/**
 * App mode: the function-declared object types (`functionObjectTypes`) whose name another function's has, or one `taken`
 * says the app's namespace has already, grouped by symbol (declarations merge): each takes its module's name.
 */
export function clashingFunctionObjectTypes(files: readonly ts.SourceFile[], checker: ts.TypeChecker, taken: (name: string) => boolean): { name: string; decls: ts.Declaration[] }[] {
	const byName = new Map<string, Map<ts.Symbol, ts.Declaration[]>>();
	for (const sf of files) {
		if (sf.isDeclarationFile) continue;
		for (const d of functionObjectTypes(sf, checker)) {
			const sym = checker.getSymbolAtLocation(d.name);
			if (!sym) continue;
			const named = byName.get(d.name.text) ?? new Map<ts.Symbol, ts.Declaration[]>();
			named.set(sym, [...(named.get(sym) ?? []), d]);
			byName.set(d.name.text, named);
		}
	}
	return [...byName].flatMap(([name, bySym]) => (bySym.size > 1 || taken(name) ? [...bySym.values()].map((decls) => ({ name, decls })) : []));
}

/**
 * Of several module-level declarations of one name, the one that keeps it: a class over an object type (the class is the
 * public API), else the first of the app's own modules, else the first.
 */
export function keptDeclaration<T extends { decl: ts.Node; file: ts.SourceFile }>(list: readonly T[], pluginFiles: ReadonlySet<string>, classFirst: boolean): T {
	const cls = classFirst || list.some((x) => ts.isInterfaceDeclaration(x.decl) || ts.isTypeAliasDeclaration(x.decl)) ? list.find((x) => ts.isClassDeclaration(x.decl)) : undefined;
	return cls ?? list.find((x) => !pluginFiles.has(x.file.fileName)) ?? list[0];
}

/** What a renamed module-level declaration names together in its module: every overload of a function, every `var` of one variable. */
export function declarationsNamedWith(decl: ts.Node, file: ts.SourceFile, name: string, checker: ts.TypeChecker): readonly ts.Node[] {
	if (ts.isFunctionDeclaration(decl)) return file.statements.filter((st) => (ts.isFunctionDeclaration(st) || ts.isModuleDeclaration(st)) && st.name?.text === name);
	if (ts.isClassDeclaration(decl) || ts.isEnumDeclaration(decl) || ts.isModuleDeclaration(decl)) return file.statements.filter((st) => (ts.isClassDeclaration(st) || ts.isEnumDeclaration(st) || ts.isModuleDeclaration(st)) && st.name?.text === name);
	if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) return checker.getSymbolAtLocation(decl.name)?.declarations?.filter((d) => ts.isVariableDeclaration(d) && d.getSourceFile() === file) ?? [decl];
	return [decl];
}

/** The declaration a symbol's type-position name comes from: a class if merged with one, else its interface/type-alias, else its valueDeclaration. */
export function typeDeclOf(sym: ts.Symbol | undefined): ts.Declaration | undefined {
	if (!sym) return undefined;
	if (sym.flags & ts.SymbolFlags.Class) return sym.declarations?.find(ts.isClassDeclaration) ?? sym.valueDeclaration;
	const named = sym.declarations?.find((d) => ts.isInterfaceDeclaration(d) || ts.isTypeAliasDeclaration(d) || ts.isEnumDeclaration(d) || ts.isModuleDeclaration(d));
	if (named) return named;
	const fallback = sym.valueDeclaration ?? sym.declarations?.[0];
	// An object-rest binding's anonymous type (`let { ...x } = obj`) carries the value binding's symbol, never a type declaration.
	if (fallback && (ts.isBindingElement(fallback) || ts.isVariableDeclaration(fallback) || ts.isParameter(fallback))) return undefined;
	return fallback;
}

/** The renamed top-level type name of `sym` if its type declaration was renamed, else undefined. */
export function renamedTypeOf(sym: ts.Symbol | undefined, topNames: ReadonlyMap<ts.Node, string>): { decl: ts.Declaration; name: string } | undefined {
	const decl = typeDeclOf(sym);
	const name = decl && topNames.get(decl);
	return decl && name ? { decl, name } : undefined;
}

/** Whether a callable object type has multiple call overloads of different arities with no single implementation (e.g. `Function.dual`). */
export function isMultiArityCallable(calls: readonly ts.Signature[], impl: ts.Declaration | null | undefined, library: boolean): boolean {
	return !library && calls.length > 1 && !impl && calls.some((s) => s.getParameters().length !== calls[0].getParameters().length);
}

/** Records a top-level declaration in `byName`, separating a same-file type/value pair into `sameFileTypes` so neither hides the other. */
export function recordTopDecl(
	byName: Map<string, { decl: ts.Node; file: ts.SourceFile; rawName?: string }[]>,
	sameFileTypes: { name: string; decl: ts.Node; file: ts.SourceFile }[],
	name: string,
	decl: ts.Node,
	sf: ts.SourceFile,
): void {
	const key = dollarIdent(name) ?? name.replace(/\$/g, '_');
	const list = byName.get(key) ?? [];
	const same = list.find((x) => x.file === sf && (x.rawName ?? key) === name && !(ts.isClassDeclaration(decl) && ts.isClassDeclaration(x.decl) && decl !== x.decl));
	const isType = (d: ts.Node) => ts.isInterfaceDeclaration(d) || ts.isTypeAliasDeclaration(d);
	if (same && isType(same.decl) !== isType(decl)) {
		sameFileTypes.push({ name: key, decl: isType(decl) ? decl : same.decl, file: sf });
		if (isType(same.decl)) same.decl = decl;
		byName.set(key, list);
		return;
	}
	if (!same) list.push(key === name ? { decl, file: sf } : { decl, file: sf, rawName: name });
	else if (ts.isFunctionDeclaration(decl)) same.decl = decl.body ? decl : same.decl;
	byName.set(key, list);
}

/** Collects module-level declarations across `sourceFiles`, grouped by sanitized native name, separating same-file type/value pairs. */
export function collectTopDecls(
	sourceFiles: readonly ts.SourceFile[],
	checker: ts.TypeChecker,
	isLibraryFile: (sf: ts.SourceFile) => boolean,
	extra?: (sf: ts.SourceFile, add: (name: string, decl: ts.Node) => void) => void,
): { byName: Map<string, { decl: ts.Node; file: ts.SourceFile; rawName?: string }[]>; sameFileTypes: { name: string; decl: ts.Node; file: ts.SourceFile }[] } {
	const byName = new Map<string, { decl: ts.Node; file: ts.SourceFile; rawName?: string }[]>();
	const sameFileTypes: { name: string; decl: ts.Node; file: ts.SourceFile }[] = [];
	for (const sf of sourceFiles) {
		if (sf.isDeclarationFile) continue;
		const add = (name: string, decl: ts.Node) => recordTopDecl(byName, sameFileTypes, name, decl, sf);
		const lib = isLibraryFile(sf);
		for (const st of sf.statements) {
			if (ts.isClassDeclaration(st) && st.name) add(st.name.text, st);
			if (ts.isEnumDeclaration(st) && !hasModifier(st, ts.SyntaxKind.DeclareKeyword)) add(st.name.text, st);
			if (ts.isModuleDeclaration(st) && ts.isIdentifier(st.name) && !hasModifier(st, ts.SyntaxKind.DeclareKeyword)) add(st.name.text, st);
			if (lib ? ts.isInterfaceDeclaration(st) || (ts.isTypeAliasDeclaration(st) && ts.isTypeLiteralNode(st.type)) : namedObjectType(st, checker)) add((st as ts.InterfaceDeclaration | ts.TypeAliasDeclaration).name.text, st);
			if (lib) continue;
			if (ts.isFunctionDeclaration(st) && st.name) add(st.name.text, st);
			if (ts.isFunctionDeclaration(st) && !st.name && st.body && hasModifier(st, ts.SyntaxKind.DefaultKeyword)) add('__default', st);
			if (ts.isVariableStatement(st) && !hasModifier(st, ts.SyntaxKind.DeclareKeyword)) {
				for (const d of st.declarationList.declarations) {
					if (ts.isIdentifier(d.name)) add(d.name.text, d);
					else for (const n of boundNames(d.name)) add(n.text, n.parent);
				}
			}
		}
		extra?.(sf, add);
	}
	return { byName, sameFileTypes };
}

/** Records nested classes declared inside namespaces into `renamedTop` as `<namespacePath>.<ClassName>`. */
export function recordNamespaceClasses(sourceFiles: readonly ts.SourceFile[], namespacePath: (md: ts.ModuleDeclaration) => string | null | undefined, renamedTop: Map<ts.Node, string>): void {
	const nested = (md: ts.ModuleDeclaration) => {
		if (!md.body || !ts.isModuleBlock(md.body)) return;
		for (const st of md.body.statements) {
			if (ts.isClassDeclaration(st) && st.name) renamedTop.set(st, `${namespacePath(md)}.${st.name.text}`);
			if (ts.isModuleDeclaration(st)) nested(st);
		}
	};
	for (const sf of sourceFiles) if (!sf.isDeclarationFile) for (const st of sf.statements) if (ts.isModuleDeclaration(st)) nested(st);
}

/** Collects interfaces and type-literal aliases declared inside non-ambient namespaces across `sourceFiles`. */
export function collectNamespaceTypes(sourceFiles: readonly ts.SourceFile[]): Map<string, { decl: ts.Node; ns: ts.ModuleDeclaration }[]> {
	const hoisted = new Map<string, { decl: ts.Node; ns: ts.ModuleDeclaration }[]>();
	const collect = (md: ts.ModuleDeclaration) => {
		if (!md.body || !ts.isModuleBlock(md.body) || hasModifier(md, ts.SyntaxKind.DeclareKeyword)) return;
		for (const st of md.body.statements) {
			if (ts.isInterfaceDeclaration(st) || (ts.isTypeAliasDeclaration(st) && ts.isTypeLiteralNode(st.type))) hoisted.set(st.name.text, [...(hoisted.get(st.name.text) ?? []), { decl: st, ns: md }]);
			if (ts.isModuleDeclaration(st)) collect(st);
		}
	};
	for (const sf of sourceFiles) if (!sf.isDeclarationFile) for (const st of sf.statements) if (ts.isModuleDeclaration(st)) collect(st);
	return hoisted;
}

/** A declaration's name with its module's: the shortest end of the module's path no name in `taken` has (`label__index`, else `label__two_index`). */
export function moduleSuffixedName(name: string, fileName: string, taken: Set<string>, caseInsensitive = false): string {
	const keyOf = (s: string) => (caseInsensitive ? s.toLowerCase() : s);
	const segs = fileName
		.replace(/\.[^./\\]+$/, '')
		.split(/[\\/]/)
		.filter(Boolean);
	for (let k = 1; k <= segs.length; k++) {
		const candidate = `${name}__${segs.slice(-k).join('_').replace(/\W/g, '_')}`;
		if (!taken.has(keyOf(candidate))) {
			taken.add(keyOf(candidate));
			return candidate;
		}
	}
	let n = 2;
	while (taken.has(keyOf(`${name}__${n}`))) n++;
	taken.add(keyOf(`${name}__${n}`));
	return `${name}__${n}`;
}

export interface ElementClassTarget {
	name: string;
	from: string;
	root?: string;
}

/** Matches a class declaration to the module specifier or file path `from` (and optional plugin `root`) it was imported from. */
function matchClassFrom(classes: readonly ts.ClassDeclaration[], target: ElementClassTarget): ts.ClassDeclaration | undefined {
	const norm = (p: string) => p.replace(/\\/g, '/');
	const from = norm(target.from);
	if (target.root) {
		const rootPrefix = norm(target.root).replace(/\/+$/, '') + '/';
		const inRoot = classes.filter((c) => norm(c.getSourceFile().fileName).startsWith(rootPrefix));
		if (inRoot.length === 1) return inRoot[0];
		if (inRoot.length > 1) {
			const rest = from.replace(/^(@[^/]+\/[^/]+|[^/]+)\/?/, '');
			if (rest) {
				const sub = inRoot.find((c) => norm(c.getSourceFile().fileName).includes(`/${rest}`));
				if (sub) return sub;
			}
			return inRoot[0];
		}
	}
	const stem = from.replace(/\.(?:ios|android)?\.tsx?$/, '');
	const direct = classes.find((c) => {
		const fn = norm(c.getSourceFile().fileName);
		return fn === from || fn.startsWith(`${stem}.`) || fn.endsWith(`/${from.replace(/^\.\//, '')}`);
	});
	if (direct) return direct;
	const pkgMatch = /^(@[^/]+\/[^/]+|[^/.][^/]*)(?:\/(.+))?$/.exec(from);
	if (pkgMatch) {
		const pkg = pkgMatch[1];
		const sub = pkgMatch[2];
		const pkgPlus = pkg.replace(/\//g, '+');
		const pkgShort = pkg.includes('/') ? pkg.split('/')[1] : pkg;
		const byPkg = classes.filter((c) => {
			const fn = norm(c.getSourceFile().fileName);
			return fn.includes(`/${pkg}/`) || fn.includes(`/${pkgPlus}@`) || fn.includes(`/${pkgPlus}/`);
		});
		if (byPkg.length === 1) return byPkg[0];
		if (byPkg.length > 1 && sub) {
			const hit = byPkg.find((c) => norm(c.getSourceFile().fileName).includes(`/${sub}`));
			if (hit) return hit;
		}
		if (byPkg.length) return byPkg[0];
		const byShort = classes.filter((c) => norm(c.getSourceFile().fileName).includes(`/${pkgShort}/`));
		if (byShort.length === 1) return byShort[0];
		if (byShort.length > 1 && sub) {
			const hit = byShort.find((c) => norm(c.getSourceFile().fileName).includes(`/${sub}`));
			if (hit) return hit;
		}
		if (byShort.length) return byShort[0];
	}
	return undefined;
}

/**
 * The native name of the program's one class named `name`: a component or registered element, which templates, the
 * entry, navigation and modals name by its TypeScript name. It is the class declaration's module-level name, so it
 * takes the rename the declaration takes. When `target` is given, disambiguates same-named classes across plugins.
 */
export function programClassName(t: { readonly sourceFiles: readonly ts.SourceFile[]; topName(decl: ts.Node, name: string): string }, name: string, target?: ElementClassTarget): string {
	const className = target?.name ?? name;
	const classes = t.sourceFiles.flatMap((sf) => (sf.isDeclarationFile ? [] : sf.statements.filter((st): st is ts.ClassDeclaration => ts.isClassDeclaration(st) && st.name?.text === className)));
	if (classes.length === 1) return t.topName(classes[0], className);
	if (target && classes.length > 1) {
		const match = matchClassFrom(classes, target);
		if (match) return t.topName(match, className);
	}
	return className;
}
