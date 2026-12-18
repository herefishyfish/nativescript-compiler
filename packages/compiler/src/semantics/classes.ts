// A class's place in its hierarchy, as the checker gives it: its program base, the constructor it runs, what it inherits.
import ts from 'typescript';
import { ERRORS, errorClassName, isLibGlobal } from './globals.ts';
import { isAsync, isStatic } from './throws.ts';
import { hasModifier, implementationOf, isLibDeclaration, isWriteTarget, shorthandOrLocalSymbol } from './ast.ts';
import { literalKey, optionalBodilessMethod } from './lang.ts';
import type { StateBackend } from './states/value-states.ts';

/** Whether `m`'s property name is already declared by `inherited` or any program base class starting from `appBase`. */
export function inheritsPropertyDecl(m: ts.PropertyDeclaration, propName: string, inherited: ReadonlySet<string>, appBase: ts.ClassLikeDeclaration | undefined, checker: ts.TypeChecker): boolean {
	if (inherited.has(propName) || inherited.has(m.name.getText())) return true;
	for (let b = appBase; b; b = programBase(b, checker)) {
		if (b.members.some((bm) => ts.isPropertyDeclaration(bm) && (literalKey(bm.name, checker) ?? bm.name.getText()) === propName)) return true;
	}
	return false;
}

/** Resolves the implementation declaration of a call signature, falling back to the signature's own method/function when union signatures synthesize parameters without `valueDeclaration`. */
export function resolvedCallImplementation(sig: ts.Signature | undefined): ts.FunctionLikeDeclaration | undefined {
	const sigDecl = sig?.getDeclaration();
	let impl: ts.FunctionLikeDeclaration | undefined = (sigDecl && implementationOf(sigDecl)) || undefined;
	if (!impl && sigDecl && (ts.isMethodDeclaration(sigDecl) || ts.isFunctionDeclaration(sigDecl)) && sig?.getParameters().some((p) => !p.valueDeclaration)) impl = sigDecl;
	return impl;
}

/** The program class declaring `static [Symbol.hasInstance]`, if `e` names one. */
export function hasInstanceClass(e: ts.Expression, checker: ts.TypeChecker): ts.ClassDeclaration | null {
	if (!ts.isIdentifier(e) && !ts.isPropertyAccessExpression(e)) return null;
	let sym = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e);
	if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
	const decl = sym?.valueDeclaration;
	if (!decl || !ts.isClassDeclaration(decl) || decl.getSourceFile().isDeclarationFile) return null;
	for (let c: ts.ClassLikeDeclaration | undefined = decl; c; c = programBase(c, checker)) {
		if (
			c.members.some(
				(m) =>
					ts.isMethodDeclaration(m) &&
					!!m.body &&
					isStatic(m) &&
					ts.isComputedPropertyName(m.name) &&
					ts.isPropertyAccessExpression(m.name.expression) &&
					ts.isIdentifier(m.name.expression.expression) &&
					m.name.expression.expression.text === 'Symbol' &&
					m.name.expression.name.text === 'hasInstance',
			)
		)
			return decl;
	}
	return null;
}

/** A member declared on a class applied as a mixin: the extension it becomes has it by name. */
export function isMixinOwnMember(name: ts.MemberName, checker: ts.TypeChecker, mixinOf: (sym: ts.Symbol | undefined) => unknown): boolean {
	const decl = checker.getSymbolAtLocation(name)?.valueDeclaration;
	return !!decl && ts.isClassDeclaration(decl.parent) && !!mixinOf(checker.getSymbolAtLocation(decl.parent.name!));
}

/** The class symbol whose `.prototype` is read (`Cls.prototype`), excluding ES lib globals. */
export function prototypeClassSymbol(target: ts.Expression, name: string, b: Pick<StateBackend, 'resolve'>): ts.Symbol | null {
	if (name !== 'prototype' || (ts.isIdentifier(target) && isLibGlobal(b, target))) return null;
	const sym = b.resolve(target);
	return sym && sym.flags & ts.SymbolFlags.Class ? sym : null;
}

/** The class `cls` extends where the program's own source declares it; undefined for a library's class or none. */
/**
 * `super[key]` read by a key only known when the program runs (`super[prop.setNative]`, a symbol or an untyped value):
 * the base class's member under it, which a backend finds by key on the base, not through the receiver's own class.
 */
export function superReadByKey(e: ts.ElementAccessExpression, checker: ts.TypeChecker): boolean {
	const key = ts.skipParentheses(e.argumentExpression);
	if (e.expression.kind !== ts.SyntaxKind.SuperKeyword || isWriteTarget(e) || ts.isStringLiteralLike(key) || ts.isNumericLiteral(key)) return false;
	const t = checker.getTypeAtLocation(key);
	return !(t.flags & ts.TypeFlags.UniqueESSymbol) && !!(t.flags & (ts.TypeFlags.ESSymbol | ts.TypeFlags.Any | ts.TypeFlags.Unknown));
}

export function programBase(cls: ts.ClassLikeDeclaration, checker: ts.TypeChecker): ts.ClassLikeDeclaration | undefined {
	const h = cls.heritageClauses?.find((x) => x.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
	const d = h && checker.getTypeAtLocation(h.expression).getSymbol()?.valueDeclaration;
	return d && ts.isClassLike(d) && !d.getSourceFile().isDeclarationFile ? d : undefined;
}

/** The nearest method of the same name a program base class declares: an overloaded method's implementation, or an abstract one. */
export function baseMethod(m: ts.MethodDeclaration, checker: ts.TypeChecker): ts.MethodDeclaration | null {
	const name = m.name.getText();
	for (let c = programBase(m.parent as ts.ClassLikeDeclaration, checker); c; c = programBase(c, checker)) {
		const named = c.members.filter((x): x is ts.MethodDeclaration => ts.isMethodDeclaration(x) && x.name.getText() === name && !isStatic(x));
		const b = named.find((x) => !!x.body) ?? named.find((x) => hasModifier(x, ts.SyntaxKind.AbstractKeyword));
		if (b) return b;
	}
	return null;
}

/** The method of this name a class's program base classes declare: an overloaded one's implementation, not an optional bodiless one. */
export function inheritedMethod(cls: ts.ClassLikeDeclaration, name: string, checker: ts.TypeChecker): ts.MethodDeclaration | undefined {
	for (let b = programBase(cls, checker); b; b = programBase(b, checker)) {
		const all = b.members.filter((x): x is ts.MethodDeclaration => ts.isMethodDeclaration(x) && x.name.getText() === name && !optionalBodilessMethod(x));
		const m = all.find((x) => !!x.body) ?? all[0];
		if (m) return m;
	}
	return undefined;
}

/** The topmost declaration a method overrides in the program's base classes (`inheritedMethod`), or the method itself. */
export function rootMethod(m: ts.MethodDeclaration, checker: ts.TypeChecker): ts.MethodDeclaration {
	if (!ts.isClassLike(m.parent)) return m;
	let root = m;
	for (let up = inheritedMethod(m.parent, m.name.getText(), checker); up; up = inheritedMethod(up.parent as ts.ClassLikeDeclaration, m.name.getText(), checker)) root = up;
	return root;
}

/** The Error runtime base name (e.g. `'JSError'`) that `cls`'s hierarchy extends through program base classes, or null. */
export function rootErrorBase(cls: ts.ClassLikeDeclaration, checker: ts.TypeChecker): string | null {
	let root = cls;
	for (let b = programBase(root, checker); b; b = programBase(b, checker)) root = b;
	const h = root.heritageClauses?.find((x) => x.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
	return h ? (errorClassName(h.expression.getText()) ?? null) : null;
}

/** The non-static member or constructor parameter property of `name` declared on `cls` or a program base class. */
export function ownClassMember(cls: ts.ClassLikeDeclaration, name: string, checker: ts.TypeChecker): ts.ClassElement | ts.ParameterDeclaration | undefined {
	for (let c: ts.ClassLikeDeclaration | undefined = cls; c; c = programBase(c, checker)) {
		const m = c.members.find((x) => !isStatic(x) && x.name?.getText() === name);
		if (m) return m;
		const param = c.members.find(ts.isConstructorDeclaration)?.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === name && ts.canHaveModifiers(p) && !!ts.getModifiers(p)?.length);
		if (param) return param;
	}
	return undefined;
}

/** If `m` is a property or parameter property redeclaring a program base class's field/accessor, that base member; else null. */
export function redeclaredMember(m: ts.ClassElement | ts.ParameterDeclaration, checker: ts.TypeChecker): ts.PropertyDeclaration | ts.AccessorDeclaration | ts.ParameterDeclaration | null {
	return ts.isPropertyDeclaration(m) || ts.isParameter(m) ? redeclaredField(m, checker) : null;
}

/** The field, accessor or parameter property a program base class declares under a field's name, which the field redeclares. */
export function redeclaredField(m: ts.PropertyDeclaration | ts.ParameterDeclaration, checker: ts.TypeChecker): ts.PropertyDeclaration | ts.AccessorDeclaration | ts.ParameterDeclaration | null {
	const cls = ts.isParameter(m) ? (ts.isParameterPropertyDeclaration(m, m.parent) ? m.parent.parent : undefined) : m.parent;
	if (!cls || !ts.isClassLike(cls) || (!ts.isParameter(m) && isStatic(m))) return null;
	const name = m.name.getText();
	let found: ts.PropertyDeclaration | ts.AccessorDeclaration | ts.ParameterDeclaration | null = null;
	for (let b = programBase(cls, checker); b; b = programBase(b, checker)) {
		const own = b.members.find((x): x is ts.PropertyDeclaration | ts.AccessorDeclaration => (ts.isPropertyDeclaration(x) || ts.isAccessor(x)) && !isStatic(x) && x.name.getText() === name) ?? b.members.find((x): x is ts.ConstructorDeclaration => ts.isConstructorDeclaration(x) && !!x.body)?.parameters.find((q) => ts.isParameterPropertyDeclaration(q, q.parent) && q.name.getText() === name);
		if (own) found = own;
	}
	return found;
}

/**
 * A field over what program base classes declare only abstract (`abstract get label(): string`, `abstract label:
 * string`): no member when the program runs, so the field is the class's own, a key its level of the constructor makes,
 * undefined to a base's code reading it before then.
 */
export function overAbstractOnly(m: ts.PropertyDeclaration | ts.ParameterDeclaration, checker: ts.TypeChecker): boolean {
	const cls = ts.isParameter(m) ? m.parent.parent : m.parent;
	if (!ts.isClassLike(cls) || (!ts.isParameter(m) && isStatic(m))) return false;
	const name = m.name.getText();
	let declared = false;
	for (let b = programBase(cls, checker); b; b = programBase(b, checker)) {
		const own = b.members.filter((x) => (ts.isPropertyDeclaration(x) || ts.isAccessor(x)) && !isStatic(x) && x.name.getText() === name);
		const param = b.members.find((x): x is ts.ConstructorDeclaration => ts.isConstructorDeclaration(x) && !!x.body)?.parameters.some((q) => ts.isParameterPropertyDeclaration(q, q.parent) && q.name.getText() === name);
		if (param || own.some((x) => !hasModifier(x, ts.SyntaxKind.AbstractKeyword))) return false;
		declared ||= own.length > 0;
	}
	return declared;
}

/** An abstract field: no property when the program runs, so no key (a subclass's field of its name makes one). */
export function abstractField(m: ts.Declaration | undefined): boolean {
	return !!m && ts.isPropertyDeclaration(m) && hasModifier(m, ts.SyntaxKind.AbstractKeyword);
}

/**
 * An app class's own field with an initializer that code of a base class may read before the field is set: the base's
 * constructor or a field initializer calls a method or getter the class declares (`this.kind()`), or the field
 * implements only abstract declarations. JavaScript defines the field after the base constructor returns, so such a
 * read sees undefined.
 */
export function readEarly(m: ts.PropertyDeclaration, b: Pick<StateBackend, 'checker' | 'library' | 'pluginFiles'>): boolean {
	const cls = m.parent;
	return !b.library && ts.isClassLike(cls) && !isStatic(m) && !!m.initializer && !hasModifier(m, ts.SyntaxKind.DeclareKeyword) && ts.isIdentifier(m.name) && !b.pluginFiles.has(m.getSourceFile().fileName) && !ts.getDecorators(m)?.length && (readsFieldsEarly(cls, b.checker) || overAbstractOnly(m, b.checker));
}

/** A class some base of which calls, from its constructor or a field initializer, a method or getter the class declares. */
function readsFieldsEarly(cls: ts.ClassLikeDeclaration, checker: ts.TypeChecker): boolean {
	const own = new Set(cls.members.filter((m) => (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m)) && !isStatic(m) && m.name && ts.isIdentifier(m.name)).map((m) => (m.name as ts.Identifier).text));
	if (!own.size) return false;
	let found = false;
	const visit = (n: ts.Node): void => {
		if (found || (ts.isFunctionLike(n) && !ts.isArrowFunction(n)) || ts.isClassLike(n)) return;
		if (ts.isPropertyAccessExpression(n) && n.expression.kind === ts.SyntaxKind.ThisKeyword && own.has(n.name.text)) found = true;
		ts.forEachChild(n, visit);
	};
	for (let up = programBase(cls, checker); up && !found; up = programBase(up, checker)) {
		for (const m of up.members) {
			if (ts.isConstructorDeclaration(m) && m.body) ts.forEachChild(m.body, visit);
			else if (ts.isPropertyDeclaration(m) && !isStatic(m) && m.initializer) visit(m.initializer);
		}
	}
	return found;
}

/**
 * A `[Symbol.iterator]()` method whose declared result is no iterator (`unknown`, `any`, an object without `next`):
 * iterating its instance checks what it gives, as GetIterator does.
 */
export function uncheckedIteratorResult(m: ts.MethodDeclaration, checker: ts.TypeChecker): boolean {
	const sig = checker.getSignatureFromDeclaration(m);
	const t = sig && checker.getReturnTypeOfSignature(sig);
	return !t || !!(t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) || !checker.getPropertyOfType(t, 'next');
}

/** The method with a body `X.prototype.name` is: X's own, or the nearest base's of the program's. */
export function declaringMethod(cls: ts.ClassLikeDeclaration, name: string, checker: ts.TypeChecker): ts.MethodDeclaration | undefined {
	for (let c: ts.ClassLikeDeclaration | undefined = cls; c; c = programBase(c, checker)) {
		const m = c.members.find((x): x is ts.MethodDeclaration => ts.isMethodDeclaration(x) && !isStatic(x) && !!x.body && x.name.getText() === name);
		if (m) return m;
		if (c.members.some((x) => !isStatic(x) && x.name?.getText() === name)) return undefined;
	}
	return undefined;
}

/** The constructor with a body `new` of `cls` runs: its own, else the nearest program base's. */
export function constructorOf(cls: ts.ClassLikeDeclaration, checker: ts.TypeChecker): ts.ConstructorDeclaration | undefined {
	for (let b: ts.ClassLikeDeclaration | undefined = cls; b;) {
		const ctor = b.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body);
		if (ctor) return ctor;
		const h: ts.ExpressionWithTypeArguments | undefined = b.heritageClauses?.find((x) => x.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
		const d: ts.Declaration | undefined = h && checker.getTypeAtLocation(h.expression).getSymbol()?.valueDeclaration;
		b = d && ts.isClassLike(d) && !d.getSourceFile().isDeclarationFile ? d : undefined;
	}
	return undefined;
}

/** A base of `cls` declares `toString`, or it extends one of the library's error classes. */
export function inheritsToString(cls: ts.ClassLikeDeclaration, checker: ts.TypeChecker): boolean {
	const h = cls.heritageClauses?.find((x) => x.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
	const d = h && checker.getTypeAtLocation(h.expression).getSymbol()?.valueDeclaration;
	if (!d || !ts.isClassLike(d)) return !!h && !!ERRORS[h.expression.getText()];
	return d.members.some((m) => ts.isMethodDeclaration(m) && m.name.getText() === 'toString') || inheritsToString(d, checker);
}

/**
 * Whether the `toString()` method `m` (of a class, or of the topmost base class declaring one) may give no string: string
 * conversion then goes on to valueOf, and both backends hold the method apart from the platform's own toString.
 */
export function toStringGivesNonString(m: ts.MethodDeclaration, checker: ts.TypeChecker): boolean {
	if (m.name.getText() !== 'toString' || m.parameters.length || !ts.isClassLike(m.parent)) return false;
	let root = m;
	for (let cls: ts.ClassLikeDeclaration | undefined = m.parent; cls;) {
		const h: ts.ExpressionWithTypeArguments | undefined = cls.heritageClauses?.find((x) => x.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
		const d: ts.Declaration | undefined = h && checker.getTypeAtLocation(h.expression).getSymbol()?.valueDeclaration;
		cls = d && ts.isClassLike(d) && !d.getSourceFile().isDeclarationFile ? d : undefined;
		const own = cls?.members.find((x): x is ts.MethodDeclaration => ts.isMethodDeclaration(x) && x.name.getText() === 'toString' && !x.parameters.length);
		if (own) root = own;
	}
	const sig = checker.getSignatureFromDeclaration(root);
	const t = sig && checker.getReturnTypeOfSignature(sig);
	return !!t && (t.isUnion() ? t.types : [t]).some((x) => !(x.flags & ts.TypeFlags.StringLike));
}

/** The one base of a class or interface type, where it has exactly one and that base is a class. */
export function extendedClass(t: ts.Type, checker: ts.TypeChecker): ts.Type | null {
	if (!t.isClassOrInterface()) return null;
	const bases = checker.getBaseTypes(t as ts.InterfaceType);
	if (bases.length !== 1) return null;
	const base = bases[0];
	if (base.getSymbol()?.flags! & ts.SymbolFlags.Class) return base;
	// A mutable/narrowed alias interface (`interface NodeImpl extends Node` with the exact same members, differing only
	// by `readonly` or self-references `Node`→`NodeImpl` / `Node[]`→`NodeImpl[]`): hold both as the base interface's class
	// so arrays and recursive fields never split across two distinct wrapper types.
	if (
		!(base.getSymbol()?.flags! & ts.SymbolFlags.Interface) ||
		(t as ts.InterfaceType).typeParameters?.length ||
		(base as ts.InterfaceType).typeParameters?.length ||
		t.getSymbol()?.declarations?.some((d) => d.getSourceFile().isDeclarationFile) ||
		base.getSymbol()?.declarations?.some((d) => d.getSourceFile().isDeclarationFile) ||
		t.getCallSignatures().length ||
		t.getConstructSignatures().length ||
		base.getCallSignatures().length ||
		base.getConstructSignatures().length ||
		checker.getIndexInfosOfType(t).length ||
		checker.getIndexInfosOfType(base).length
	)
		return null;
	const subProps = t.getProperties();
	const baseProps = base.getProperties();
	if (!subProps.length || subProps.length !== baseProps.length) return null;
	for (const sp of subProps) {
		const bp = base.getProperty(sp.name);
		if (!bp || !!(sp.flags & ts.SymbolFlags.Optional) !== !!(bp.flags & ts.SymbolFlags.Optional)) return null;
		const st = checker.getNonNullableType(checker.getTypeOfSymbol(sp));
		const bt = checker.getNonNullableType(checker.getTypeOfSymbol(bp));
		if (st === bt || (st === t && bt === base)) continue;
		if (checker.isArrayType(st) && checker.isArrayType(bt)) {
			const se: ts.Type | undefined = checker.getTypeArguments(st as ts.TypeReference)[0];
			const be: ts.Type | undefined = checker.getTypeArguments(bt as ts.TypeReference)[0];
			if (se === t && be === base) continue;
		}
		return null;
	}
	return base;
}

/**
 * An instance field whose decorators are functions of the program's own source (a plugin's `@cssProperty`), not
 * gesturehandler's native-property shape: JavaScript calls each with the class's prototype and the key when the class
 * is defined, and the field is read and written through whatever accessor they put on the prototype chain.
 */
export function prototypeDecorated(b: Pick<StateBackend, 'resolve'>, m: ts.ClassElement): boolean {
	if (!ts.isPropertyDeclaration(m) || isStatic(m) || !ts.isIdentifier(m.name)) return false;
	const ds = ts.getDecorators(m) ?? [];
	return (
		ds.length > 0 &&
		ds.every((d) => {
			const callee = ts.isCallExpression(d.expression) ? d.expression.expression : d.expression;
			const decl = b.resolve(callee)?.declarations?.[0];
			return !!decl && !decl.getSourceFile().isDeclarationFile;
		})
	);
}

/** A framework's event type (`ListViewItemTapEvent`) is an `EventData` with typed members. */
export function isEventData(t: ts.Type, checker: ts.TypeChecker): boolean {
	const target = (t as ts.TypeReference).target ?? t;
	if (!(target.flags & ts.TypeFlags.Object) || !target.isClassOrInterface()) return false;
	// Core declares some event types as classes of their own (`TouchGestureEventData`): an event names itself.
	const declared = target.getSymbol()?.declarations?.every((d) => d.getSourceFile().isDeclarationFile);
	if (declared && target.getProperty('eventName') && target.getProperty('object')) return true;
	return checker.getBaseTypes(target).some((b) => b.getSymbol()?.getName() === 'EventData' || isEventData(b, checker));
}

/** `EventData` itself, or a class or interface `isEventData` holds. */
export function isEventDataSymbol(sym: ts.Symbol, checker: ts.TypeChecker): boolean {
	const t = checker.getDeclaredTypeOfSymbol(sym);
	return sym.name === 'EventData' || (t.isClassOrInterface() && isEventData(t, checker));
}

/** The program's class a type names (`SelectorsMatch`, `Readonly<SelectorsMatch>`), if any. */
export function classOfType(type: ts.Type, checker: ts.TypeChecker): ts.ClassDeclaration | undefined {
	const t = checker.getNonNullableType(type);
	const inner = t.aliasSymbol?.name === 'Readonly' && t.aliasTypeArguments?.length === 1 ? t.aliasTypeArguments[0] : t;
	return inner.getSymbol()?.declarations?.find((x): x is ts.ClassDeclaration => ts.isClassDeclaration(x) && !x.getSourceFile().isDeclarationFile);
}

/** What `literalClassOf` reads of a translator. */
export interface LiteralClassBackend {
	readonly checker: ts.TypeChecker;
	readonly library: { moduleName?(file: string): string | null } | null;
}

/** Library mode: the program's class an array of object literals' shape goes where an array of it is taken (`keys.map((k) => ({ ... }))` returned as `KeyframeDeclaration[]`). */
export function shapesClassOf(b: LiteralClassBackend, e: ts.Expression): ts.ClassDeclaration | null {
	const want = b.checker.getContextualType(e);
	const have = b.checker.getTypeAtLocation(e);
	if (!want || !b.checker.isArrayType(want) || !b.checker.isArrayType(have)) return null;
	const element = b.checker.getTypeArguments(have as ts.TypeReference)[0];
	if (!((element?.getSymbol()?.flags ?? 0) & ts.SymbolFlags.ObjectLiteral)) return null;
	const decl = b.checker
		.getTypeArguments(want as ts.TypeReference)[0]
		?.getSymbol()
		?.declarations?.find(ts.isClassDeclaration);
	return decl && !decl.getSourceFile().isDeclarationFile && b.library?.moduleName?.(decl.getSourceFile().fileName) ? decl : null;
}

/** Library mode: the program's class of a compiled module an object literal is typed as, which the literal makes an instance of. */
export function literalClassOf(b: LiteralClassBackend, e: ts.ObjectLiteralExpression): ts.ClassDeclaration | null {
	if (!b.library?.moduleName) return null;
	const t = b.checker.getContextualType(e) ?? b.checker.getTypeAtLocation(e);
	return t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown) ? null : compiledClassOf(b, t);
}

/** Library mode: the class an object literal's own type (where a value of it is held) is spelled as: its objects are the class's (`literalClassOf`). */
export function literalTypeClassOf(b: LiteralClassBackend, t: ts.Type): ts.ClassDeclaration | null {
	const literal = (t.getSymbol()?.flags ?? 0) & ts.SymbolFlags.ObjectLiteral ? t.getSymbol()?.declarations?.find(ts.isObjectLiteralExpression) : undefined;
	return literal ? literalClassOf(b, literal) : null;
}

/** The program's class of a compiled module a type names; for an object literal's own type, the class its literal is held as (`heldClassOf`). */
function compiledClassOf(b: LiteralClassBackend, t: ts.Type): ts.ClassDeclaration | null {
	t = b.checker.getNonNullableType(t);
	if (t.aliasSymbol?.name === 'Readonly' && t.aliasTypeArguments?.length === 1) t = t.aliasTypeArguments[0];
	const decl = t.getSymbol()?.declarations?.find(ts.isClassDeclaration);
	if (decl) return !decl.getSourceFile().isDeclarationFile && b.library?.moduleName?.(decl.getSourceFile().fileName) ? decl : null;
	const literal = (t.getSymbol()?.flags ?? 0) & ts.SymbolFlags.ObjectLiteral ? t.getSymbol()?.declarations?.find(ts.isObjectLiteralExpression) : undefined;
	return literal ? heldClassOf(b, literal) : null;
}

/** Per program: the classes found, the literals being followed, and whether a cycle cut a result short. */
interface HeldClasses {
	known: Map<ts.Node, ts.ClassDeclaration | null>;
	holding: Set<ts.Node>;
	cut: boolean;
}
const heldClasses = new WeakMap<ts.TypeChecker, HeldClasses>();

/**
 * An object literal with no class typing it, held where one class is taken: an unannotated `const` every typed use of
 * which takes that class, a `map` callback's result where an array of it is taken (directly or through such a const),
 * or a field of another literal of a class declaring the field so. Its keys are all fields of the class, so every read
 * of it is a read of the class's object, which the literal makes as JavaScript keeps one object wherever it goes.
 */
function heldClassOf(b: LiteralClassBackend, e: ts.ObjectLiteralExpression): ts.ClassDeclaration | null {
	let state = heldClasses.get(b.checker);
	if (!state) heldClasses.set(b.checker, (state = { known: new Map(), holding: new Set(), cut: false }));
	const { known, holding } = state;
	if (known.has(e)) return known.get(e)!;
	if (holding.has(e)) {
		state.cut = true;
		return null;
	}
	const outer = !holding.size;
	if (outer) state.cut = false;
	holding.add(e);
	let cls: ts.ClassDeclaration | null;
	try {
		let x: ts.Node = e;
		while (ts.isParenthesizedExpression(x.parent)) x = x.parent;
		const call = ts.isArrowFunction(x.parent) && x.parent.body === x ? mapCallOf(b, x.parent) : undefined;
		cls = call ? slotClassOf(b, call, true) : slotClassOf(b, x as ts.Expression, false);
		if (cls && !literalFits(b, e, cls)) cls = null;
	} finally {
		holding.delete(e);
	}
	if (!state.cut || outer) known.set(e, cls);
	return cls;
}

/** The `array.map(f)` call `f` is the callback of. */
function mapCallOf(b: LiteralClassBackend, f: ts.ArrowFunction): ts.CallExpression | undefined {
	const call = f.parent;
	if (!ts.isCallExpression(call) || call.arguments[0] !== f || !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== 'map') return undefined;
	const receiver = b.checker.getNonNullableType(b.checker.getTypeAtLocation(call.expression.expression));
	return b.checker.isArrayType(receiver) ? call : undefined;
}

/** The class a value (or with `element`, each element of an array value) is held as where it is written: see `heldClassOf`. */
function slotClassOf(b: LiteralClassBackend, x: ts.Expression, element: boolean): ts.ClassDeclaration | null {
	while (ts.isParenthesizedExpression(x.parent)) x = x.parent;
	const p = x.parent;
	if (ts.isVariableDeclaration(p) && p.initializer === x && !p.type) return constUsesClassOf(b, p, element);
	if (ts.isPropertyAssignment(p) && p.initializer === x && ts.isObjectLiteralExpression(p.parent)) {
		const outer = literalClassOf(b, p.parent);
		const key = outer && literalKey(p.name, b.checker);
		const field = key ? declaredType(b.checker, outer).getProperty(key)?.valueDeclaration : undefined;
		return field && ts.isPropertyDeclaration(field) && !isStatic(field) ? (takenClassOf(b, b.checker.getTypeAtLocation(field), element) ?? null) : null;
	}
	return takenClassOf(b, b.checker.getContextualType(x), element) ?? null;
}

/** The class an unannotated `const` is held as: the one class its every use with a type takes. */
function constUsesClassOf(b: LiteralClassBackend, d: ts.VariableDeclaration, element: boolean): ts.ClassDeclaration | null {
	if (!ts.isIdentifier(d.name) || !(ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const) || (ts.isVariableStatement(d.parent.parent) && hasModifier(d.parent.parent, ts.SyntaxKind.ExportKeyword))) return null;
	const sym = b.checker.getSymbolAtLocation(d.name);
	const scope = ts.findAncestor(d.parent, (n) => ts.isFunctionLike(n) || ts.isSourceFile(n) || ts.isClassStaticBlockDeclaration(n));
	if (!sym || !scope) return null;
	const name = d.name.text;
	let found: ts.ClassDeclaration | null | undefined;
	const visit = (n: ts.Node): void => {
		if (found === null) return;
		if (ts.isIdentifier(n) && n.text === name && n !== d.name) {
			if ((ts.isShorthandPropertyAssignment(n.parent) && b.checker.getShorthandAssignmentValueSymbol(n.parent) === sym) || (ts.isExportSpecifier(n.parent) && b.checker.getExportSpecifierLocalTargetSymbol(n.parent) === sym)) found = null;
			else if (b.checker.getSymbolAtLocation(n) === sym) {
				const taken = takenClassOf(b, b.checker.getContextualType(n), element);
				if (taken !== undefined) found = found === undefined || found === taken ? taken : null;
			}
		}
		ts.forEachChild(n, visit);
	};
	visit(scope);
	return found ?? null;
}

/** The class a slot of type `t` takes (with `element`, an array of it): undefined where any value goes, null where no class's object does. */
function takenClassOf(b: LiteralClassBackend, t: ts.Type | undefined, element: boolean): ts.ClassDeclaration | null | undefined {
	if (!t || t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return undefined;
	if (element) {
		const array = b.checker.getNonNullableType(t);
		if (!b.checker.isArrayType(array)) return null;
		const of = b.checker.getTypeArguments(array as ts.TypeReference)[0];
		if (!of || of.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return undefined;
		return compiledClassOf(b, of);
	}
	return compiledClassOf(b, t);
}

/** Whether every key of a literal is one of a class's fields, which the class's object (of no base class) holds as the literal does. */
function literalFits(b: LiteralClassBackend, e: ts.ObjectLiteralExpression, cls: ts.ClassDeclaration): boolean {
	if (cls.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword)) return false;
	const type = declaredType(b.checker, cls);
	return e.properties.every((p) => {
		if (!(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p))) return false;
		const key = literalKey(p.name, b.checker);
		const d = key ? type.getProperty(key)?.valueDeclaration : undefined;
		return !!d && ts.isPropertyDeclaration(d) && !isStatic(d);
	});
}

function declaredType(checker: ts.TypeChecker, cls: ts.ClassDeclaration): ts.Type {
	return checker.getDeclaredTypeOfSymbol(checker.getSymbolAtLocation(cls.name!)!);
}

/**
 * `fn.name` / `Cls.name` read of a function, arrow, generator, or class expression declared in the program,
 * following ES SetFunctionName for named declarations and anonymous functions/classes bound to an identifier.
 */
export function declaredCallableName(e: ts.PropertyAccessExpression, checker: ts.TypeChecker): string | null {
	if (e.name.text !== 'name' || isWriteTarget(e)) return null;
	const target = ts.skipOuterExpressions(e.expression);
	if (ts.isFunctionExpression(target) || ts.isClassExpression(target)) {
		if (ts.isClassExpression(target) && staticName(target, checker)) return null;
		return target.name?.text ?? '';
	}
	if (ts.isArrowFunction(target)) return '';
	const memberName = (prop: ts.PropertyAccessExpression): string | null => {
		const member = checker.getSymbolAtLocation(prop.name)?.valueDeclaration;
		if (!member || member.getSourceFile().isDeclarationFile || !ts.isClassLike(member.parent)) return null;
		if (ts.isMethodDeclaration(member) && (ts.isPrivateIdentifier(member.name) || ts.isIdentifier(member.name) || ts.isStringLiteralLike(member.name))) return member.name.text;
		if (ts.isPropertyDeclaration(member) && ts.isPrivateIdentifier(member.name) && member.initializer) {
			const init = ts.skipOuterExpressions(member.initializer);
			if (ts.isFunctionExpression(init)) return init.name?.text || member.name.text;
			if (ts.isArrowFunction(init)) return member.name.text;
			if (ts.isClassExpression(init)) return staticName(init, checker) ? null : init.name?.text || member.name.text;
		}
		return null;
	};
	if (ts.isPropertyAccessExpression(target)) return ts.isPrivateIdentifier(target.name) ? memberName(target) : null;
	if (ts.isCallExpression(target)) {
		const decl = checker.getResolvedSignature(target)?.getDeclaration();
		if (decl && (ts.isMethodDeclaration(decl) || ts.isFunctionDeclaration(decl) || ts.isFunctionExpression(decl) || ts.isArrowFunction(decl)) && decl.body && !decl.getSourceFile().isDeclarationFile) {
			const retExpr = ts.isBlock(decl.body) ? (decl.body.statements.length === 1 && ts.isReturnStatement(decl.body.statements[0]) ? decl.body.statements[0].expression : undefined) : decl.body;
			const ret = retExpr ? ts.skipOuterExpressions(retExpr) : undefined;
			if (ret && ts.isPropertyAccessExpression(ret)) return memberName(ret);
		}
		return null;
	}
	if (!ts.isIdentifier(target)) return null;
	let sym = checker.getSymbolAtLocation(target);
	if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
	const v = sym?.valueDeclaration;
	if (!v || v.getSourceFile().isDeclarationFile) return null;
	if (ts.isFunctionDeclaration(v)) return v.name?.text ?? 'default';
	if ((ts.isVariableDeclaration(v) || ts.isBindingElement(v) || ts.isParameter(v)) && v.initializer && ts.isIdentifier(v.name)) {
		const init = ts.skipOuterExpressions(v.initializer);
		if (ts.isFunctionExpression(init)) return init.name?.text || v.name.text;
		if (ts.isArrowFunction(init)) return v.name.text;
		if (ts.isClassExpression(init)) {
			if (staticName(init, checker)) return null;
			return init.name?.text || v.name.text;
		}
	}
	return null;
}

/**
 * `Cls.name` read of a class the program declares, named by itself or by a `const` holding it: the name it is declared
 * with, which JavaScript gives every function; an anonymous default-exported class's is `default`.
 */
export function declaredClassName(e: ts.PropertyAccessExpression, checker: ts.TypeChecker): string | null {
	if (e.name.text !== 'name' || !ts.isIdentifier(e.expression) || isWriteTarget(e)) return null;
	let x: ts.Expression = e.expression;
	for (let depth = 0; depth < 8; depth++) {
		let sym = ts.isIdentifier(x) ? checker.getSymbolAtLocation(x) : undefined;
		if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
		const v = sym?.valueDeclaration;
		if (v && ts.isVariableDeclaration(v) && v.initializer && ts.getCombinedNodeFlags(v) & ts.NodeFlags.Const && !v.getSourceFile().isDeclarationFile) {
			x = ts.skipOuterExpressions(v.initializer);
			continue;
		}
		const d = sym && sym.flags & ts.SymbolFlags.Class ? v : undefined;
		if (!d || !ts.isClassDeclaration(d) || d.getSourceFile().isDeclarationFile || staticName(d, checker)) return null;
		return d.name?.text ?? 'default';
	}
	return null;
}

/**
 * `x.name` read of a value holding one of the program's classes, other than `declaredClassName`'s: the name of the class
 * it holds when read, a subclass's included. Not for a hierarchy that declares a static `name`.
 */
export function heldClassName(e: ts.PropertyAccessExpression, checker: ts.TypeChecker): boolean {
	if (e.name.text !== 'name' || isWriteTarget(e) || declaredClassName(e, checker) !== null) return false;
	const t = checker.getNonNullableType(checker.getTypeAtLocation(e.expression));
	if (t.isUnion() || !t.getConstructSignatures().length) return false;
	const d = t.getSymbol()?.valueDeclaration;
	if (!d || !ts.isClassDeclaration(d) || d.getSourceFile().isDeclarationFile) return false;
	// A library base's statics are the platform's: its classes' names are not the program's to give.
	for (let b: ts.ClassLikeDeclaration | undefined = d; b; b = programBase(b, checker)) {
		if (staticName(b, checker) || (b.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword) && !programBase(b, checker))) return false;
	}
	return true;
}

function staticName(cls: ts.ClassLikeDeclaration, checker: ts.TypeChecker): boolean {
	return cls.members.some((m) => isStatic(m) && !!m.name && !ts.isComputedPropertyName(m.name) && literalKey(m.name, checker) === 'name');
}

/** Collection base methods that runtime `JSMap`/`JSSet` declare `open` so subclasses may override them. */
export const COLLECTION_OVERRIDE_METHODS: Readonly<Record<'Map' | 'Set' | 'Array', readonly string[]>> = {
	Map: ['get', 'set', 'has', 'delete', 'clear'],
	Set: ['add', 'has', 'delete', 'clear'],
	Array: [],
};

/** Built-in collection (`Map`, `Set`, `Array`) a class extends directly or through another program class; null otherwise. */
export function collectionBaseInfo(cls: ts.ClassLikeDeclaration, checker: ts.TypeChecker): { kind: 'Map' | 'Set' | 'Array'; typeArgs: readonly ts.TypeNode[] } | null {
	const heritage = cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
	if (!heritage) return null;
	const sym = checker.getSymbolAtLocation(heritage.expression);
	if (ts.isIdentifier(heritage.expression) && (heritage.expression.text === 'Map' || heritage.expression.text === 'Set' || heritage.expression.text === 'Array') && isLibDeclaration(sym?.declarations?.[0])) {
		return { kind: heritage.expression.text, typeArgs: heritage.typeArguments ?? [] };
	}
	const decl = checker.getTypeAtLocation(heritage.expression).getSymbol()?.valueDeclaration;
	return decl && ts.isClassLike(decl) && !decl.getSourceFile().isDeclarationFile ? collectionBaseInfo(decl, checker) : null;
}

/** Instantiated collection base (`Map<K, V>`, `Set<T>`, `Array<T>`) of a type whose class extends a built-in collection. */
export function instantiatedCollectionBase(type: ts.Type, checker: ts.TypeChecker): { kind: 'Map' | 'Set' | 'Array'; typeArgs: ts.Type[] } | null {
	const t = checker.getNonNullableType(type);
	const decl = t.getSymbol()?.valueDeclaration;
	if (!decl || !ts.isClassLike(decl) || decl.getSourceFile().isDeclarationFile) return null;
	const info = collectionBaseInfo(decl, checker);
	if (!info) return null;
	const iterElem = (prop: string): ts.Type | undefined => {
		const sym = checker.getPropertyOfType(t, prop);
		const ret = sym && checker.getTypeOfSymbol(sym).getCallSignatures()[0]?.getReturnType();
		return ret ? checker.getTypeArguments(ret as ts.TypeReference)[0] : undefined;
	};
	if (info.kind === 'Map') {
		const k = iterElem('keys'),
			v = iterElem('values');
		return { kind: 'Map', typeArgs: [k, v].filter((x): x is ts.Type => !!x) };
	}
	if (info.kind === 'Set') {
		const v = iterElem('values');
		return { kind: 'Set', typeArgs: v ? [v] : [] };
	}
	const el = checker.getIndexTypeOfType(t, ts.IndexKind.Number);
	return { kind: 'Array', typeArgs: el ? [el] : [] };
}

/** Whether `type` is a program class extending `Map`/`Set`/`Array` that inherits the collection's `[Symbol.iterator]` without overriding it. */
export function inheritsCollectionIterator(type: ts.Type, checker: ts.TypeChecker): boolean {
	const t = checker.getNonNullableType(type);
	const decl = t.getSymbol()?.valueDeclaration;
	if (!decl || !ts.isClassLike(decl) || decl.getSourceFile().isDeclarationFile || !collectionBaseInfo(decl, checker)) return false;
	for (let b: ts.ClassLikeDeclaration | undefined = decl; b; b = programBase(b, checker)) {
		if (b.members.some((m) => ts.isMethodDeclaration(m) && !isStatic(m) && ts.isComputedPropertyName(m.name) && m.name.expression.getText() === 'Symbol.iterator')) return false;
	}
	return true;
}

export interface ClassExprCapture {
	readonly sym: ts.Symbol;
	readonly decl: ts.NamedDeclaration & { readonly name: ts.Identifier };
	readonly name: string;
	readonly refs: ts.Identifier[];
}

/**
 * Outer function locals referenced by a class expression: `[]` if none, the read-only captured locals if `cls` is an
 * immediately constructed `new class` with no writes to captures, no captures used in constructors/field initializers,
 * and no references to enclosing function type parameters; otherwise `'unsupported'`.
 */
export function classExprCapturedLocals(cls: ts.ClassExpression, checker: ts.TypeChecker): ClassExprCapture[] | 'unsupported' {
	const fn = ts.findAncestor(cls.parent, ts.isFunctionLike) ?? ts.findAncestor(cls.parent, ts.isBlock);
	if (!fn) return [];
	const fnTypeParams = new Set<ts.TypeParameterDeclaration>();
	for (let cur: ts.Node | undefined = fn; cur; cur = cur.parent) {
		if (ts.isFunctionLike(cur) && cur.typeParameters) for (const tp of cur.typeParameters) fnTypeParams.add(tp);
	}
	const bySym = new Map<ts.Symbol, ClassExprCapture>();
	let unsupported = false;
	const immediateNew = ts.isNewExpression(cls.parent) && cls.parent.expression === cls;
	const visit = (n: ts.Node, inInit: boolean): void => {
		if (unsupported) return;
		if (fnTypeParams.size && ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName)) {
			const td = checker.getSymbolAtLocation(n.typeName)?.declarations?.[0];
			if (td && ts.isTypeParameterDeclaration(td) && fnTypeParams.has(td)) {
				unsupported = true;
				return;
			}
		}
		if (ts.isIdentifier(n)) {
			const p = n.parent;
			if ((ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n) || (ts.isPropertyDeclaration(p) && p.name === n) || (ts.isMethodDeclaration(p) && p.name === n) || (ts.isGetAccessorDeclaration(p) && p.name === n) || (ts.isSetAccessorDeclaration(p) && p.name === n)) return;
			const sym = checker.getSymbolAtLocation(n);
			const d = sym?.declarations?.[0];
			const local = !!d && (ts.isParameter(d) || ts.isFunctionDeclaration(d) || ts.isBindingElement(d) || ts.isVariableDeclaration(d) || ts.isClassDeclaration(d));
			if (local && d.getSourceFile() === cls.getSourceFile() && d.pos >= fn.pos && d.end <= fn.end && !(d.pos >= cls.pos && d.end <= cls.end)) {
				if (!immediateNew || inInit || isWriteTarget(n) || !ts.isIdentifier((d as ts.NamedDeclaration).name!)) {
					unsupported = true;
					return;
				}
				const existing = bySym.get(sym!);
				if (existing) existing.refs.push(n);
				else bySym.set(sym!, { sym: sym!, decl: d as ts.NamedDeclaration & { readonly name: ts.Identifier }, name: (d as ts.NamedDeclaration & { readonly name: ts.Identifier }).name.text, refs: [n] });
				return;
			}
		}
		const nextInit = inInit || ts.isConstructorDeclaration(n) || (ts.isPropertyDeclaration(n) && n.parent === cls);
		ts.forEachChild(n, (c) => visit(c, nextInit));
	};
	ts.forEachChild(cls, (c) => visit(c, false));
	if (unsupported) return 'unsupported';
	return [...bySym.values()];
}

/** Whether a class expression inside a function references locals of that enclosing function (cannot be hoisted to module scope). */
export function classExprCaptures(cls: ts.ClassExpression, checker: ts.TypeChecker): boolean {
	const r = classExprCapturedLocals(cls, checker);
	return r === 'unsupported' || r.length > 0;
}

/** Resolves `cls`'s captures (or `'unsupported'` when disallowed), marks `cls` in `emitted`, runs `emit` with capture refs substituted in `subst`, and appends `renderField` lines before the class's closing `}`. */
export function withClassExprCaptures(cls: ts.ClassExpression, allowCapture: boolean, checker: ts.TypeChecker, emitted: Set<ts.ClassExpression>, subst: Map<ts.Node, string>, refExpr: (index: number) => string, renderField: (cap: ClassExprCapture, index: number) => string, emit: () => string): string | null {
	const captured = allowCapture ? classExprCapturedLocals(cls, checker) : classExprCaptures(cls, checker) ? 'unsupported' : [];
	if (captured === 'unsupported') return null;
	emitted.add(cls);
	for (let k = 0; k < captured.length; k++) for (const ref of captured[k].refs) subst.set(ref, refExpr(k));
	try {
		const code = emit();
		return captured.length ? code.replace(/\n\}$/, `\n${captured.map(renderField).join('\n')}\n}`) : code;
	} finally {
		for (const c of captured) for (const ref of c.refs) subst.delete(ref);
	}
}

/** Captures for an immediately constructed `new class` expression, or `[]` when not a capturing class expression. */
export function newClassExprCaptures(callee: ts.Expression, cls: ts.ClassExpression, checker: ts.TypeChecker): ClassExprCapture[] {
	if (!ts.isClassExpression(callee)) return [];
	const caps = classExprCapturedLocals(cls, checker);
	return caps === 'unsupported' ? [] : caps;
}

/** The `ClassExpression` an expression is directly or via a `const` binding (`const C = class { … }`); null otherwise. */
export function constClassExpr(e: ts.Expression, checker: ts.TypeChecker): ts.ClassExpression | null {
	const inner = ts.skipOuterExpressions(e, ts.OuterExpressionKinds.Parentheses);
	if (ts.isClassExpression(inner)) return inner;
	if (!ts.isIdentifier(inner)) return null;
	let sym = checker.getSymbolAtLocation(inner);
	if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
	const d = sym?.valueDeclaration;
	if (d && ts.isVariableDeclaration(d) && d.initializer && ts.getCombinedNodeFlags(d) & ts.NodeFlags.Const && !d.getSourceFile().isDeclarationFile) {
		const init = ts.skipOuterExpressions(d.initializer, ts.OuterExpressionKinds.Parentheses);
		if (ts.isClassExpression(init)) return init;
	}
	return null;
}

/** Script-visible class name of a class expression: its own name, else its `const` binding's name, else `""`. */
export function classExprScriptName(cls: ts.ClassExpression): string {
	if (cls.name) return cls.name.text;
	if (ts.isVariableDeclaration(cls.parent) && ts.isIdentifier(cls.parent.name)) return cls.parent.name.text;
	return '';
}

/** Registry of generated names and emission state for class expressions in a translation pass. */
export class ClassExprRegistry {
	private readonly names = new Map<ts.ClassExpression, string>();
	readonly emitted = new Set<ts.ClassExpression>();

	name(cls: ts.ClassExpression): string {
		let n = this.names.get(cls);
		if (!n) {
			n = `${cls.name ? cls.name.text : '__ClassExpr'}_${this.names.size}`;
			this.names.set(cls, n);
		}
		return n;
	}
}

/** Whether `t`/`e` is a built-in iterable (`JSArray`/`JSSet`/`JSMap`/`String` or a collection subclass inheriting its iterator). */
export function isBuiltinIterable(t: string, e: ts.Expression, checker: ts.TypeChecker): boolean {
	return /^JS(Array|Set|Map)</.test(t) || t === 'String' || inheritsCollectionIterator(checker.getTypeAtLocation(e), checker);
}

/** Kit collection supertype (`JSMap<K, V>`, `JSSet<T>`, `JSArray<T>`) for a class extending a built-in collection. */
export function spellCollectionBase(cls: ts.ClassLikeDeclaration, checker: ts.TypeChecker, render: (t: ts.Type, n: ts.TypeNode) => string): string | null {
	const info = collectionBaseInfo(cls, checker);
	if (!info) return null;
	const args = info.typeArgs.map((a) => render(checker.getTypeFromTypeNode(a), a));
	return info.kind === 'Map' ? `JSMap<${args[0] ?? 'Any?'}, ${args[1] ?? 'Any?'}>` : `JS${info.kind}<${args[0] ?? 'Any?'}>`;
}

/** Instantiated kit collection type (`JSMap<K, V>`, `JSSet<T>`, `JSArray<T>`) for an expression of a collection subclass. */
export function spellInstantiatedCollection(type: ts.Type, checker: ts.TypeChecker, render: (t: ts.Type) => string): string | null {
	const info = instantiatedCollectionBase(type, checker);
	if (!info) return null;
	const args = info.typeArgs.map(render);
	return info.kind === 'Map' ? `JSMap<${args[0] ?? 'Any?'}, ${args[1] ?? 'Any?'}>` : `JS${info.kind}<${args[0] ?? 'Any?'}>`;
}

/** Own instance methods of `cls` eligible for non-enumerable registration on `JSPrototypes.of(...)`. */
export function prototypeMethodList(cls: ts.ClassDeclaration, options: { skip: (m: ts.MethodDeclaration, key: string) => boolean }): { method: ts.MethodDeclaration; key: string }[] {
	const seen = new Set<string>();
	const out: { method: ts.MethodDeclaration; key: string }[] = [];
	for (const m of cls.members) {
		if (!ts.isMethodDeclaration(m) || !m.body || isStatic(m) || ts.isPrivateIdentifier(m.name) || ts.isComputedPropertyName(m.name) || m.typeParameters?.length || m.asteriskToken) continue;
		const key =
			ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) || ts.isNoSubstitutionTemplateLiteral(m.name)
				? m.name.text
				: ts.isNumericLiteral(m.name)
					? String(Number(m.name.text.replace(/_/g, '')))
					: m.name.getText().replace(/^['"]|['"]$/g, '');
		if (seen.has(key) || options.skip(m, key)) continue;
		seen.add(key);
		out.push({ method: m, key });
	}
	return out;
}

/** Whether `m` can run on a non-instance receiver (e.g. `Cls.prototype.m(...)`) because it is sync, non-generator, and uses neither `this` nor `super`. */
export function isUnboundPrototypeMethod(m: ts.MethodDeclaration): boolean {
	return !!m.body && !m.asteriskToken && !isAsync(m) && !usesThisOrSuper(m.body);
}

/** The nearest enclosing non-arrow function-like declaration of `e` (which binds `this`). */
export function enclosingThisFunction(e: ts.Node): ts.FunctionLikeDeclaration | undefined {
	return ts.findAncestor(e.parent, (n): n is ts.FunctionLikeDeclaration => ts.isFunctionLike(n) && !ts.isArrowFunction(n));
}

/** Whether `owner` is a `function () { … }` assigned directly to an instance property of a class (`f = function () { return this.x; }`). */
export function isInstanceFieldFunctionExpr(owner: ts.Node | undefined): boolean {
	return !!owner && ts.isFunctionExpression(owner) && ts.isPropertyDeclaration(owner.parent) && ts.isClassLike(owner.parent.parent) && !isStatic(owner.parent);
}

/** Whether `node` references its own lexical `this` or `super` (ignoring nested functions/classes with their own binding). */
export function usesThisOrSuper(node: ts.Node): boolean {
	let found = false;
	const visit = (n: ts.Node): void => {
		if (found) return;
		if (n.kind === ts.SyntaxKind.ThisKeyword || n.kind === ts.SyntaxKind.SuperKeyword) {
			found = true;
			return;
		}
		if (n !== node && (ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isClassLike(n))) return;
		ts.forEachChild(n, visit);
	};
	visit(node);
	return found;
}

export { isMemoizeDecorator, isMemoizeDecoratorFn } from '../program/patterns.ts';

/**
 * A local empty class extending a runtime expression (`class Definition extends Parent {}`):
 * neither a static class declaration nor a native class, so it lowers to a runtime constructor `jsSubclass(parent, name)`.
 */
export function dynamicEmptySubclass(s: ts.ClassDeclaration, checker: ts.TypeChecker): ts.Expression | null {
	if (!s.name || s.members.length > 0 || !s.heritageClauses?.length) return null;
	if (s.getSourceFile().isDeclarationFile || ts.isSourceFile(s.parent) || ts.isModuleBlock(s.parent)) return null;
	const ext = s.heritageClauses.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
	if (!ext || ext.types.length !== 1) return null;
	const base = ext.types[0].expression;
	const sym = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(base) ? base.name : base);
	if (sym && (sym.flags & ts.SymbolFlags.Class || (sym.valueDeclaration && ts.isClassLike(sym.valueDeclaration)))) return null;
	return base;
}

/** Program-source constructor parameter decorators (`constructor(@IService a: IService)`), in TS execution order. */
export function sourceParamDecorators(cls: ts.ClassLikeDeclaration, checker: ts.TypeChecker): { index: number; decorator: ts.Decorator }[] {
	const ctor = cls.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body);
	if (!ctor) return [];
	const out: { index: number; decorator: ts.Decorator }[] = [];
	for (let index = ctor.parameters.length - 1; index >= 0; index--) {
		const ds = (ts.getDecorators(ctor.parameters[index]) ?? []).filter((d) => {
			const callee = ts.isCallExpression(d.expression) ? d.expression.expression : d.expression;
			const sym = checker.getSymbolAtLocation(callee);
			const resolved = sym && sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
			return !!resolved?.declarations?.some((decl) => !decl.getSourceFile().isDeclarationFile);
		});
		for (let i = ds.length - 1; i >= 0; i--) out.push({ index, decorator: ds[i] });
	}
	return out;
}

/**
 * Whether `target` in `delete target` is an optional property of a program interface or object type literal
 * (`delete options.overflowWidgetsDomNode`): returns `{ prop, readonly, receiver }` when deletable via `JSDeletable`, else null.
 */
export function optionalInterfaceDelete(checker: ts.TypeChecker, target: ts.Expression): { prop: string; readonly: boolean; receiver: ts.Expression } | null {
	if (!ts.isPropertyAccessExpression(target)) return null;
	const sym = checker.getSymbolAtLocation(target.name);
	if (!sym || !(sym.flags & ts.SymbolFlags.Optional)) return null;
	const decl = sym.valueDeclaration ?? sym.declarations?.[0];
	if (!decl || !ts.isPropertySignature(decl) || decl.getSourceFile().isDeclarationFile) return null;
	const readonly = !!(ts.getCombinedModifierFlags(decl) & ts.ModifierFlags.Readonly);
	return { prop: target.name.text, readonly, receiver: target.expression };
}

/**
 * Whether instance field `d` (`next: Node<E>`) is assigned a `static` field of its own class whose initializer
 * constructs that class (`static readonly Undefined = new Node(undefined)`): while that static initializer runs,
 * the static field is still `undefined`, so `d` holds `undefined` on the sentinel instance.
 */
export function selfStaticSentinelField(d: ts.Declaration, checker: ts.TypeChecker): boolean {
	if (!ts.isPropertyDeclaration(d) || isStatic(d) || !ts.isClassLike(d.parent) || !ts.isIdentifier(d.name)) return false;
	const cls = d.parent;
	const clsSym = cls.name ? checker.getSymbolAtLocation(cls.name) : undefined;
	if (!clsSym) return false;
	const selfStatics = new Set<ts.Symbol>();
	const constructsSelf = (n: ts.Node): boolean => {
		if (ts.isNewExpression(n) && checker.getTypeAtLocation(n).getSymbol() === clsSym) return true;
		return !!ts.forEachChild(n, constructsSelf);
	};
	for (const m of cls.members) {
		if (ts.isPropertyDeclaration(m) && isStatic(m) && m.initializer && ts.isIdentifier(m.name) && constructsSelf(m.initializer)) {
			const s = checker.getSymbolAtLocation(m.name);
			if (s) selfStatics.add(s);
		}
	}
	if (!selfStatics.size) return false;
	const readsSelfStatic = (e: ts.Expression): boolean => {
		const bare = ts.skipOuterExpressions(e);
		const s = ts.isPropertyAccessExpression(bare) ? checker.getSymbolAtLocation(bare.name) : undefined;
		return !!s && selfStatics.has(s);
	};
	if (d.initializer && readsSelfStatic(d.initializer)) return true;
	const ctor = cls.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body);
	if (!ctor?.body) return false;
	const propName = d.name.text;
	let found = false;
	const visit = (n: ts.Node): void => {
		if (found || (ts.isFunctionLike(n) && n !== ctor)) return;
		if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(n.left) && n.left.expression.kind === ts.SyntaxKind.ThisKeyword && n.left.name.text === propName && readsSelfStatic(n.right)) {
			found = true;
			return;
		}
		ts.forEachChild(n, visit);
	};
	visit(ctor.body);
	return found;
}

/**
 * When a call resolves to an overload whose generic implementation's parameter `pt` still names one of the
 * implementation's uninstantiated type parameters, returns the overload's instantiated parameter symbol; else undefined.
 */
export function overloadInstantiatedParam(sig: ts.Signature | undefined, impl: ts.SignatureDeclaration | null | undefined, k: number, pt: string): ts.Symbol | undefined {
	const implTypes = impl && impl !== sig?.getDeclaration() ? (impl.typeParameters?.map((t) => t.name.text) ?? []) : [];
	const resolved = sig?.getParameters()[k];
	return resolved && implTypes.some((t) => new RegExp(`\\b${t}\\b`).test(pt)) ? resolved : undefined;
}

/**
 * Own instance fields assigned via `this.prop = ...` in a JavaScript (`.js`/`.mjs`) class that have no explicit
 * PropertyDeclaration/Accessor/Method on `cls` and are not inherited from any base class's type.
 */
export function jsAssignedOwnFields(cls: ts.ClassLikeDeclaration, checker: ts.TypeChecker): string[] {
	const fn = cls.getSourceFile().fileName;
	if (!/\.m?js$/.test(fn)) return [];
	const ownDeclared = new Set<string>();
	for (const m of cls.members) {
		if (isStatic(m)) continue;
		if (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) ownDeclared.add(m.name.text);
		if (ts.isConstructorDeclaration(m)) {
			for (const p of m.parameters) {
				if (ts.isIdentifier(p.name) && ts.isParameterPropertyDeclaration(p, m)) ownDeclared.add(p.name.text);
			}
		}
	}
	const heritage = cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
	const baseType = heritage ? checker.getTypeAtLocation(heritage) : undefined;
	const hasBaseProp = (name: string): boolean => {
		if (!baseType) return false;
		if (checker.getPropertyOfType(baseType, name)) return true;
		for (let b = programBase(cls, checker); b; b = programBase(b, checker)) {
			if (b.members.some((m) => !isStatic(m) && m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) && m.name.text === name)) return true;
		}
		return false;
	};
	const found: string[] = [];
	const seen = new Set<string>();
	const addProp = (prop: string) => {
		if (!seen.has(prop) && !ownDeclared.has(prop) && !hasBaseProp(prop)) {
			seen.add(prop);
			found.push(prop);
		}
	};
	const instanceReadProps = new Set<string>();
	const thisAliases = new Set<string>();
	const isThisOrAlias = (expr: ts.Expression): boolean => expr.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(expr) && thisAliases.has(expr.text));
	const visit = (n: ts.Node): void => {
		if (n !== cls && ts.isClassLike(n)) return;
		if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer?.kind === ts.SyntaxKind.ThisKeyword) {
			thisAliases.add(n.name.text);
		}
		if (n !== cls && (ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n))) {
			// Inside a nested function closure, `this` is rebound, but captured `const _this = this` aliases still refer to the outer class instance.
			const visitNested = (c: ts.Node): void => {
				if (ts.isClassLike(c)) return;
				if (ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(c.left) && ts.isIdentifier(c.left.expression) && thisAliases.has(c.left.expression.text)) {
					addProp(c.left.name.text);
				}
				ts.forEachChild(c, visitNested);
			};
			if (thisAliases.size) ts.forEachChild(n, visitNested);
			return;
		}
		if (
			ts.isBinaryExpression(n) &&
			n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			ts.isPropertyAccessExpression(n.left) &&
			isThisOrAlias(n.left.expression)
		) {
			addProp(n.left.name.text);
		} else if (
			ts.isPropertyAccessExpression(n) &&
			isThisOrAlias(n.expression) &&
			!(ts.isCallExpression(n.parent) && n.parent.expression === n)
		) {
			instanceReadProps.add(n.name.text);
		}
		ts.forEachChild(n, visit);
	};
	for (const m of cls.members) {
		if (isStatic(m)) continue;
		thisAliases.clear();
		ts.forEachChild(m, visit);
	}
	// Static factory methods (e.g. `static initWithOwner(owner) { var d = Cls.new(); d._owner = owner; return d; }`)
	// may initialize JS instance fields on a freshly allocated instance before instance methods read `this._owner`.
	if (instanceReadProps.size) {
		const visitStatic = (n: ts.Node): void => {
			if (
				ts.isBinaryExpression(n) &&
				n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				ts.isPropertyAccessExpression(n.left) &&
				instanceReadProps.has(n.left.name.text)
			) {
				addProp(n.left.name.text);
			}
			ts.forEachChild(n, visitStatic);
		};
		for (const m of cls.members) {
			if (isStatic(m)) ts.forEachChild(m, visitStatic);
		}
	}
	return found;
}

/**
 * In untyped JS plugin classes, static fields lazily assigned inside static methods (`this._hasCamera = true`)
 * or via `Cls._cache = ...` have no static field declaration. Collects them so Kotlin/Swift declare static vars.
 */
export function jsAssignedStaticFields(cls: ts.ClassLikeDeclaration, _checker: ts.TypeChecker): string[] {
	const fn = cls.getSourceFile().fileName;
	if (!/\.m?js$/.test(fn)) return [];
	const ownStatic = new Set<string>();
	for (const m of cls.members) {
		if (!isStatic(m)) continue;
		if (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) ownStatic.add(m.name.text);
	}
	const clsName = cls.name?.text;
	const found: string[] = [];
	const seen = new Set<string>();
	const addProp = (prop: string) => {
		if (prop !== 'prototype' && !seen.has(prop) && !ownStatic.has(prop)) {
			seen.add(prop);
			found.push(prop);
		}
	};
	const visitStatic = (n: ts.Node): void => {
		if (n !== cls && (ts.isClassLike(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n))) return;
		if (
			ts.isBinaryExpression(n) &&
			n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			ts.isPropertyAccessExpression(n.left) &&
			(n.left.expression.kind === ts.SyntaxKind.ThisKeyword || (!!clsName && ts.isIdentifier(n.left.expression) && n.left.expression.text === clsName))
		) {
			addProp(n.left.name.text);
		}
		ts.forEachChild(n, visitStatic);
	};
	const visitByClassName = (n: ts.Node): void => {
		if (n !== cls && ts.isClassLike(n)) return;
		if (
			ts.isBinaryExpression(n) &&
			n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			ts.isPropertyAccessExpression(n.left) &&
			!!clsName &&
			ts.isIdentifier(n.left.expression) &&
			n.left.expression.text === clsName
		) {
			addProp(n.left.name.text);
		}
		ts.forEachChild(n, visitByClassName);
	};
	for (const m of cls.members) {
		if (isStatic(m)) ts.forEachChild(m, visitStatic);
		else if (clsName) ts.forEachChild(m, visitByClassName);
	}
	return found;
}

/** Whether a non-static base method parameter is overridden by a subclass whose parameter at the same position is untyped (`Any?`), requiring the base's parameter to widen to `Any?`. */
export function hasUntypedOverrideParam(
	p: ts.ParameterDeclaration,
	library: unknown,
	extendedDecls: ReadonlySet<ts.Node>,
	descendants: (cls: ts.ClassLikeDeclaration) => readonly ts.ClassLikeDeclaration[],
	isParamUntyped: (p: ts.ParameterDeclaration) => boolean,
): boolean {
	if (library || p.dotDotDotToken || (ts.isIdentifier(p.name) && p.name.text === 'this')) return false;
	const m = p.parent;
	if (!ts.isMethodDeclaration(m) || !m.body || isStatic(m) || !ts.isIdentifier(m.name) || !ts.isClassLike(m.parent) || m.getSourceFile().isDeclarationFile) return false;
	const cls = m.parent;
	if (!extendedDecls.has(cls)) return false;
	const k = m.parameters.indexOf(p);
	if (k < 0 || isParamUntyped(p)) return false;
	const mName = m.name.text;
	return descendants(cls).some((sub) => {
		const ov = sub.members.find((x): x is ts.MethodDeclaration => ts.isMethodDeclaration(x) && !!x.body && !isStatic(x) && ts.isIdentifier(x.name) && x.name.text === mName);
		const op = ov?.parameters[k];
		return !!op && !op.dotDotDotToken && isParamUntyped(op);
	});
}

/** Whether `e` accesses a `.js` class property synthesized by `jsAssignedOwnFields` / `jsAssignedStaticFields` (no `PropertyDeclaration`, emitted as `Any?`). */
export function isJsSynthesizedField(e: ts.Expression, decl: ts.Declaration, library: unknown): boolean {
	return !library && ts.isPropertyAccessExpression(e) && (ts.isBinaryExpression(decl) || ts.isPropertyAccessExpression(decl)) && /\.[cm]?js$/.test(decl.getSourceFile().fileName);
}

/** A view class's `@CSSType('...')` decorator call, if present, and its lowercased CSS type selector name. */
export function cssTypeOf(cls: ts.ClassLikeDeclaration, fallback: string): { decorated: boolean; name: string } {
	const cssType = (ts.getDecorators(cls) ?? []).map((d) => d.expression).find((e): e is ts.CallExpression => ts.isCallExpression(e) && e.expression.getText() === 'CSSType');
	const raw = cssType && ts.isStringLiteralLike(cssType.arguments[0]) ? cssType.arguments[0].text : fallback;
	return { decorated: !!cssType, name: raw.toLowerCase() };
}

/** Whether a local empty dynamic subclass `st` at index `k` is referenced by a hoisted or earlier function in `list`, so it must be forward-declared. */
export function isCapturedDynamicSubclass(st: ts.Statement, k: number, list: readonly ts.Statement[], checker: ts.TypeChecker): st is ts.ClassDeclaration {
	if (!ts.isClassDeclaration(st) || !st.name || !dynamicEmptySubclass(st, checker)) return false;
	const sym = checker.getSymbolAtLocation(st.name);
	let early = false;
	const visit = (n: ts.Node, inFn: boolean) => {
		if (early) return;
		if (inFn && ts.isIdentifier(n) && n !== st.name && shorthandOrLocalSymbol(n, checker) === sym) {
			early = true;
			return;
		}
		ts.forEachChild(n, (c) => visit(c, inFn || ts.isFunctionLike(c)));
	};
	list.forEach((other, j) => {
		if (j < k || ts.isFunctionDeclaration(other)) visit(other, ts.isFunctionLike(other));
	});
	return early;
}
