// Slots TypeScript types as one class that the program fills, through an unchecked assertion, with an instance of another.
//
// `Style.fromView(this as never, …)` in masonkit's `Text` passes a `Text` where `fromView(view: View)` declares a `View`,
// and `ret.view_ = view` keeps it. JavaScript never checks; a Kotlin or Swift slot of `View` cannot hold a `Text`, and the
// checked cast at the call throws a TypeError where the script went on. Such a slot is held as the nearest class every
// value given it is (`ViewBase`, which both extend) where every member its reads use is that class's; untyped where its reads
// only read members (masonkit's `view_[isMasonView_]`, `view_.parent`), which any value answers by key; any other stays as declared.
import ts from 'typescript';

/** What a laundered slot is held as: the program class every value it is given extends, or untyped. */
export type LaunderedHold = { kind: 'class'; type: ts.Type } | { kind: 'untyped' };

/** `x as never`, `x as any`, `<any>x`, `x as unknown as T`: the asserted expression, its own type not checked against the slot. */
export function launderedOperand(e: ts.Expression): ts.Expression | null {
	let inner: ts.Expression = e;
	let laundered = false;
	for (;;) {
		while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
		if (ts.isAsExpression(inner) || ts.isTypeAssertionExpression(inner)) {
			const k = inner.type.kind;
			if (k === ts.SyntaxKind.NeverKeyword || k === ts.SyntaxKind.AnyKeyword || k === ts.SyntaxKind.UnknownKeyword) laundered = true;
			inner = inner.expression;
			continue;
		}
		break;
	}
	return laundered && inner !== e ? inner : null;
}

/** A class declared in the program's own source (not a declaration file): its declaration. */
function sourceClass(t: ts.Type): ts.ClassLikeDeclaration | null {
	const d = t.getSymbol()?.valueDeclaration;
	return d && ts.isClassLike(d) && !d.getSourceFile().isDeclarationFile ? d : null;
}

/** The class `t` is and every class it extends, nearest first. */
function classChain(checker: ts.TypeChecker, t: ts.Type): ts.Type[] {
	const out: ts.Type[] = [];
	let cur: ts.Type | undefined = t;
	while (cur && out.length < 64) {
		out.push(cur);
		const sym: ts.Symbol | undefined = cur.getSymbol();
		const declared: ts.InterfaceType | undefined = sym && sym.flags & ts.SymbolFlags.Class ? (checker.getDeclaredTypeOfSymbol(sym) as ts.InterfaceType) : undefined;
		cur = declared && declared.isClassOrInterface() ? checker.getBaseTypes(declared)[0] : undefined;
	}
	return out;
}

const assignable = (checker: ts.TypeChecker, a: ts.Type, b: ts.Type): boolean => (checker as ts.TypeChecker & { isTypeAssignableTo(a: ts.Type, b: ts.Type): boolean }).isTypeAssignableTo(a, b);

/** `t`'s member of escaped name `name`; `getProperty` escapes again, missing symbol-keyed (`__@…`) members. */
const propertyNamed = (t: ts.Type, name: ts.__String): ts.Symbol | undefined => t.getProperties().find((p) => p.escapedName === name);

/** The member a read of `holder.name` / `holder[key]` reaches, or null where it is not one a class declares. */
function memberRead(checker: ts.TypeChecker, read: ts.Expression): ts.Symbol | null | 'element' {
	const parent = read.parent;
	if (ts.isPropertyAccessExpression(parent) && parent.expression === read) return checker.getSymbolAtLocation(parent.name) ?? null;
	if (ts.isElementAccessExpression(parent) && parent.expression === read) {
		const key = parent.argumentExpression;
		if (ts.isStringLiteralLike(key)) return checker.getNonNullableType(checker.getTypeAtLocation(read)).getProperty(key.text) ?? null;
		// A unique-symbol key (`view[isMasonView_]`) names its member by the symbol's escaped name.
		const kt = checker.getTypeAtLocation(key);
		const prop = kt.flags & ts.TypeFlags.UniqueESSymbol ? propertyNamed(checker.getNonNullableType(checker.getTypeAtLocation(read)), (kt as ts.UniqueESSymbolType).escapedName) : undefined;
		return prop ?? 'element';
	}
	return null;
}

/** Whether `base` declares (or inherits) the member `m`. */
function declares(base: ts.Type, m: ts.Symbol): boolean {
	const own = propertyNamed(base, m.escapedName);
	if (!own) return false;
	const target = (s: ts.Symbol) => (s.flags & ts.SymbolFlags.Transient ? ((s as ts.Symbol & { target?: ts.Symbol }).target ?? s) : s);
	return target(own) === target(m) || !!own.declarations?.some((d) => m.declarations?.includes(d));
}

/**
 * The program's laundered slots: each parameter given, through an unchecked assertion, an instance of a program class
 * its declared class is not, and each field assigned such a parameter; each held as the nearest class every value given it
 * extends, where every member its reads use is that class's (and so for every field the parameter is stored in).
 */
export function launderedSlots(checker: ts.TypeChecker, files: readonly ts.SourceFile[]): Map<ts.Declaration, LaunderedHold> {
	// Every value class a slot is given, beyond its declared one.
	const given = new Map<ts.ParameterDeclaration, ts.Type[]>();
	const visit = (n: ts.Node): void => {
		if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && n.arguments?.some((a) => launderedOperand(a))) {
			const decl = checker.getResolvedSignature(n)?.getDeclaration();
			if (decl && !ts.isJSDocSignature(decl) && !decl.getSourceFile().isDeclarationFile && 'body' in decl && decl.body) {
				n.arguments!.forEach((a, k) => {
					const inner = launderedOperand(a);
					const p = decl.parameters[k];
					if (!inner || !p || p.dotDotDotToken || !ts.isIdentifier(p.name)) return;
					const declared = checker.getNonNullableType(checker.getTypeAtLocation(p.name));
					const value = checker.getNonNullableType(checker.getTypeAtLocation(inner));
					// Only a program class's instance for a class slot: other launderings (`x as any` of a string) stay as they are.
					if (!sourceClass(value) || !(declared.getSymbol()?.flags! & ts.SymbolFlags.Class) || assignable(checker, value, declared)) return;
					const list = given.get(p) ?? [];
					if (!list.includes(value)) list.push(value);
					given.set(p, list);
				});
			}
		}
		ts.forEachChild(n, visit);
	};
	for (const f of files) if (!f.isDeclarationFile) visit(f);
	const out = new Map<ts.Declaration, LaunderedHold>();
	if (!given.size) return out;

	// The reads of a parameter in its function, of a field anywhere.
	const readsOf = (decl: ts.Declaration): ts.Expression[] => {
		const sym = checker.getSymbolAtLocation((decl as ts.NamedDeclaration).name!);
		const reads: ts.Expression[] = [];
		const scope = ts.isParameter(decl) ? [decl.parent] : files;
		const find = (n: ts.Node): void => {
			if (ts.isIdentifier(n) && n !== (decl as ts.NamedDeclaration).name && checker.getSymbolAtLocation(n) === sym) reads.push(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n ? n.parent : n);
			ts.forEachChild(n, find);
		};
		for (const s of scope) find(s);
		return reads;
	};
	// The nearest class that the declared class and every value given extend, where every member read is its own.
	// Untyped where no read calls a member: a method a compiled class declares is not one a key reads.
	const untyped = (decl: ts.Declaration): LaunderedHold | null => (readsOf(decl).some((r) => ts.isCallExpression(r.parent.parent) && r.parent.parent.expression === r.parent) ? null : { kind: 'untyped' });
	const hold = (decl: ts.Declaration, declared: ts.Type, values: ts.Type[], asParam?: LaunderedHold): LaunderedHold | null => {
		if (asParam?.kind === 'untyped') return untyped(decl);
		// Nominally: an empty subclass (`class Plain extends ViewBase {}`) takes every `ViewBase` structurally, though it is not one.
		const extendsClass = (t: ts.Type, b: ts.Type) => classChain(checker, t).some((x) => x.getSymbol() === b.getSymbol());
		const base = classChain(checker, values[0]).find((b) => !!sourceClass(b) && extendsClass(declared, b) && values.every((v) => extendsClass(v, b)));
		if (!base) return untyped(decl);
		for (const r of readsOf(decl)) {
			const m = memberRead(checker, r);
			if (m === 'element' || (m && !declares(base, m))) return untyped(decl);
		}
		return { kind: 'class', type: base };
	};
	for (const [p, values] of given) {
		const declared = checker.getNonNullableType(checker.getTypeAtLocation(p.name));
		const h = hold(p, declared, values);
		if (!h) continue;
		const fields = new Map<ts.Declaration, LaunderedHold>();
		let held = true;
		// A field the parameter is stored in (`ret.view_ = view`, `this.view = view`) holds what it does.
		const pSym = checker.getSymbolAtLocation(p.name);
		const fn = p.parent;
		const store = (n: ts.Node): void => {
			if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.right) && checker.getSymbolAtLocation(n.right) === pSym && ts.isPropertyAccessExpression(n.left)) {
				const field = checker.getSymbolAtLocation(n.left.name)?.valueDeclaration;
				if (field && ts.isPropertyDeclaration(field) && !field.getSourceFile().isDeclarationFile && !out.has(field) && !fields.has(field)) {
					const fh = hold(field, checker.getNonNullableType(checker.getTypeAtLocation(field.name)), values, h);
					if (fh) fields.set(field, fh);
					else held = false;
				}
			}
			ts.forEachChild(n, store);
		};
		store(fn);
		// A field that cannot hold every value keeps the parameter as declared too: the store would cast it back.
		if (!held) continue;
		out.set(p, h);
		for (const [f, fh] of fields) {
			out.set(f, fh);
			// A getter only returning the field (`get view(): View { return this.view_; }`) returns what it holds, its reads as the field's.
			for (const m of (f.parent as ts.ClassLikeDeclaration).members) {
				if (!ts.isGetAccessorDeclaration(m)) continue;
				const only = m.body?.statements.length === 1 ? m.body.statements[0] : undefined;
				const ret = only && ts.isReturnStatement(only) && only.expression ? ts.skipOuterExpressions(only.expression) : undefined;
				if (!ret || !ts.isPropertyAccessExpression(ret) || ret.expression.kind !== ts.SyntaxKind.ThisKeyword || checker.getSymbolAtLocation(ret.name)?.valueDeclaration !== f) continue;
				const gh = hold(m, checker.getNonNullableType(checker.getTypeAtLocation(m.name)), values, fh);
				if (gh) out.set(m, gh);
			}
		}
	}
	return out;
}
