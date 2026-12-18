// The type questions both translators answer alike, installed on each prototype as `frontMethods` are: the entry of the
// type mapping (`type`: `nativeTypeOf`, spelled, with the cycles a recursive type meets), the type a node is held as
// (`typeOf`: the backend's own type of it, `plainTypeOf`, as the value states hold it), and the questions over that
// type. Not traced: they read the backend's own spellings (the decision trace records `StateBackend.typeOf`).
import ts from 'typescript';
import { declaresThis, destructuringSource } from './ast.ts';
import { intersectionAliasMembers, iteratedType } from './lang.ts';
import { literalTypeClassOf, type LiteralClassBackend } from './classes.ts';
import { contextualLiteralType, isDefinedObjectLiteral, literalOfType } from './shapes.ts';
import { erasesTypeParameter } from './conversion.ts';
import type { Ledger } from './ledger.ts';
import { nullishField } from './placement.ts';
import type { ValueStates } from './states/value-states.ts';
import { arrayUnionArms, isKit, isUntyped, nativeType, nativeTypeOf, parseNativeType, primitiveBoundRead, spelledType, untyped, type NativeType, type TypeView } from './types.ts';

interface TypeHost {
	readonly checker: ts.TypeChecker;
	readonly states: ValueStates;
	readonly ledger: Ledger;
	readonly sourceFiles: readonly ts.SourceFile[];
	readonly pluginFiles: ReadonlySet<string>;
	readonly typeView: TypeView;
	/** The types `type()` is spelling, outermost first, each with whether it is on a cycle. */
	readonly spelling: { type: ts.Type; cycle: boolean }[];
	readonly shaping: ReadonlySet<ts.Type>;
	readonly untypedThis?: ReadonlySet<ts.Node>;
	appInterfaces: { name: string; type: ts.Type }[] | null;
	appInterfaceList(): { name: string; type: ts.Type }[];
	typeOf(n: ts.Node): string;
	plainTypeOf(n: ts.Node): string;
	untypedArithmetic(n: ts.Node): boolean;
	narrowedHeld(n: ts.Node): { type: ts.Type } | null;
	plainDeclaredTypeOf(e: ts.Expression): string | null;
	heldElements(n: ts.Node, t: string): string;
	topName(d: ts.Node, name: string): string;
	type(t: ts.Type, where?: ts.Node): string;
	returnTypeOf(d: ts.SignatureDeclaration): string;
}

/** The kit's iterable classes whose one type argument is the type of what iterating them gives. */
const ITERATED = new Set(['JSArray', 'JSSet', 'JSIterator', 'JSGenerator', 'JSIterable', 'JSAsyncIterator', 'JSAsyncGenerator', 'JSAsyncIterable']);

const interfaceLists = new WeakMap<object, { name: string; type: ts.Type }[]>();

export const typeMethods = {
	/**
	 * A type met again while it is being spelled (a recursive alias, `type Markup = [string, ...Markup[]]`) is spelled
	 * there as a value of unknown shape of its kind; a tuple on that cycle is an untyped array, whichever type the
	 * spelling started from.
	 */
	type(this: TypeHost, t: ts.Type, where?: ts.Node): string {
		const s = this.typeView.spelling;
		const untypedArray = () => s.spell(nativeType(s, 'array', 'JSArray', [untyped(s)]));
		const at = this.spelling.findIndex((x) => x.type === t);
		if (at >= 0 || this.shaping.has(t)) {
			if (at >= 0) for (const x of this.spelling.slice(at)) x.cycle = true;
			return this.checker.isTupleType(t) || this.checker.isArrayType(t) ? untypedArray() : s.spell(untyped(s));
		}
		const entry = { type: t, cycle: false };
		this.spelling.push(entry);
		try {
			const spelled = s.spell(nativeTypeOf(t, where, this.typeView));
			return entry.cycle && this.checker.isTupleType(t) ? untypedArray() : spelled;
		} finally {
			this.spelling.pop();
		}
	},

	/**
	 * The type the backend holds `n`'s value as: a narrowing's, else its own with what the value states hold of it (its
	 * elements, an optional element read, a nullish field's use, a variable held as `JSNullish<T>`).
	 */
	typeOf(this: TypeHost, n: ts.Node): string {
		const s = this.typeView.spelling;
		if (this.untypedThis?.has(n)) return s.spell(untyped(s));
		const narrowed = this.narrowedHeld(n);
		if (narrowed) return this.type(narrowed.type, n);
		if (this.untypedArithmetic(n)) return s.spell(untyped(s));
		// A tuple literal where an array is held (a rest tuple, one on a recursive alias's cycle) is built as that array by `array`.
		let tupleArray: string | null = null;
		if (ts.isArrayLiteralExpression(n) && this.checker.isTupleType(this.checker.getTypeAtLocation(n))) {
			const destructured = (ts.isVariableDeclaration(n.parent) && n.parent.initializer === n && ts.isArrayBindingPattern(n.parent.name)) || destructuringSource(n);
			const context = destructured ? undefined : this.checker.getContextualType(n);
			if (context && !(context.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) && !(this.checker.isTupleType(context) && n.elements.some(ts.isSpreadElement))) {
				const full = this.heldElements(n, this.type(context, n));
				let held = full.replace(/\?$/, '');
				if (isUntyped(spelledType(full))) {
					const arrays = arrayUnionArms(context, this.checker);
					if (arrays.length === 1) held = this.heldElements(n, this.type(arrays[0], n)).replace(/\?$/, '');
				}
				if (isKit(spelledType(held), 'JSArray')) tupleArray = held;
			}
		}
		const t = tupleArray ?? this.heldElements(n, this.plainTypeOf(n));
		if (this.states.optionalElementRead(n)) return s.optional(t);
		if (nullishField(this, n)) {
			const use = this.states.nullishFieldUse(n);
			return use === 'member' ? t : use === 'converted' ? s.spell(untyped(s)) : s.optional(t);
		}
		return ts.isIdentifier(n) && n.parent && (ts.isVariableDeclaration(n.parent) || ts.isBindingElement(n.parent)) && n.parent.name === n && this.states.nullishHeld(n.parent) ? s.nullish(t) : t;
	},

	/**
	 * The checker's type of `n`, where a type parameter the backend keeps that is bound to a primitive is read as the
	 * primitive (`primitiveBoundRead`): the read converts from the type parameter as a narrowed read does.
	 */
	readType(this: TypeHost, n: ts.Node): ts.Type {
		const sym = ts.isIdentifier(n) && n.parent && ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? this.checker.getShorthandAssignmentValueSymbol(n.parent) : undefined;
		const t = sym ? this.checker.getTypeOfSymbolAtLocation(sym, n) : this.checker.getTypeAtLocation(n);
		return primitiveBoundRead(n, t, this.checker, (p) => this.type(p, n) === p.symbol.name) ?? t;
	},

	/** `t`, the type of `n`, with the elements `ValueStates.nullishElements` holds as `JSNullish<T>` so, and those `optionalElements` holds optional. */
	heldElements(this: TypeHost, n: ts.Node, t: string): string {
		const s = this.typeView.spelling;
		if (this.states.nullishElements(n)) return s.nullishElements(t);
		if (this.states.optionalElements(n)) return s.optionalElements(t);
		if (this.states.optionalNestedElements(n)) {
			const m = /^JSArray<(.*)>([?!]?)$/.exec(t);
			if (m) return `JSArray<${s.optionalElements(m[1])}>${m[2]}`;
		}
		return t;
	},

	/** A memo call's value type (`computed<T>(fn)`): the type argument it is given, else what `fn` returns. */
	computedType(this: TypeHost, e: ts.CallExpression): string {
		const given = e.typeArguments?.[0];
		return given ? this.type(this.checker.getTypeFromTypeNode(given), given) : this.returnTypeOf(e.arguments[0] as ts.ArrowFunction);
	},

	/** An interface method's parameter as its requirement declares it: optional where it is, or where its group's form widens it. */
	requirementParamType(this: TypeHost, p: ts.ParameterDeclaration): string {
		const s = this.typeView.spelling;
		if (this.states.nullishHeld(p)) return s.nullish(this.typeOf(p.name));
		return p.questionToken || this.states.widened(p) ? s.optional(this.typeOf(p.name)) : this.typeOf(p.name);
	},

	/** The native type the backend holds `n`'s value as. */
	nativeOf(this: TypeHost, n: ts.Node): NativeType {
		return parseNativeType(this.typeOf(n));
	},

	/** The native type the backend holds a value of type `t` read at `at` as. */
	nativeOfType(this: TypeHost & { type(t: ts.Type, where?: ts.Node): string }, t: ts.Type, at: ts.Node): NativeType {
		return parseNativeType(this.type(t, at));
	},

	/** `erasesTypeParameter` under this translator's ledger. */
	erasesTypeParameter(this: { readonly ledger: Ledger; readonly checker: ts.TypeChecker }, p: ts.TypeParameterDeclaration): boolean {
		return erasesTypeParameter(p, this.ledger, this.checker);
	},

	isAny(this: TypeHost, n: ts.Node): boolean {
		return isUntyped(spelledType(this.typeOf(n)));
	},

	isArray(this: TypeHost, n: ts.Node): boolean {
		const t = spelledType(this.typeOf(n));
		return t.head === 'JSArray' && t.args.length > 0;
	},

	isString(this: TypeHost, n: ts.Node): boolean {
		const t = spelledType(this.typeOf(n));
		return t.kind === 'string' && !t.implicit;
	},

	/** The type a read or write of `e` declares, with its elements held as the program's own facts hold them; null where it declares none. */
	declaredTypeOf(this: TypeHost, e: ts.Expression): string | null {
		const t = this.plainDeclaredTypeOf(e);
		if (t && this.untypedArithmetic(e)) return this.typeView.spelling.spell(untyped(this.typeView.spelling));
		return t && this.heldElements(e, t);
	},

	/**
	 * The program's own non-generic top-level interfaces, plugins' left out. Kept apart from `appInterfaces`: Kotlin's
	 * object literals read that one once a conformance question has filled it, so filling it here changes their classes.
	 */
	appInterfaceList(this: TypeHost): { name: string; type: ts.Type }[] {
		let list = interfaceLists.get(this);
		if (!list) {
			const c = this.checker;
			list = this.sourceFiles
				.filter((f) => !this.pluginFiles.has(f.fileName))
				.flatMap((f) =>
					f.statements.flatMap((d) => {
						if (ts.isInterfaceDeclaration(d) && !d.typeParameters?.length) {
							return [{ name: this.topName(d, d.name.text), type: c.getDeclaredTypeOfSymbol(c.getSymbolAtLocation(d.name)!) }];
						}
						if (ts.isTypeAliasDeclaration(d) && !d.typeParameters?.length && intersectionAliasMembers(d, c)) {
							return [{ name: this.topName(d, d.name.text), type: c.getDeclaredTypeOfSymbol(c.getSymbolAtLocation(d.name)!) }];
						}
						return [];
					}),
				);
			interfaceLists.set(this, list);
		}
		return list;
	},

	/**
	 * The one app interface an object literal's type conforms to (every key of the literal is one of its fields, of an
	 * assignable type, and every field the literal lacks is optional): what the literal is, where it flows into that
	 * interface through an inferred type (`.map(e => ({ … }))`).
	 */
	conformingInterface(this: TypeHost, t: ts.Type): string | null {
		const c = this.checker;
		// `{ … } satisfies T` checks the literal against `T` without widening its own narrower type to an interface.
		const lit = t.getSymbol()?.declarations?.[0];
		if (lit && ts.isObjectLiteralExpression(lit)) {
			let up: ts.Node = lit;
			while ((ts.isPropertyAssignment(up.parent) && ts.isObjectLiteralExpression(up.parent.parent)) || ts.isArrayLiteralExpression(up.parent) || ts.isParenthesizedExpression(up.parent)) {
				up = ts.isPropertyAssignment(up.parent) ? up.parent.parent : up.parent;
			}
			if (ts.isSatisfiesExpression(up.parent) && up.parent.expression === up) return null;
		}
		this.appInterfaces ??= this.appInterfaceList();
		const own = t.getProperties();
		if (!own.length) return null;
		const matches = this.appInterfaces.filter(({ type }) => {
			const fields = type.getProperties();
			if (!own.every((p) => fields.some((f) => f.name === p.name))) return false;
			if (!fields.every((f) => own.some((p) => p.name === f.name) || f.flags & ts.SymbolFlags.Optional)) return false;
			return (c as ts.TypeChecker & { isTypeAssignableTo?(a: ts.Type, b: ts.Type): boolean }).isTypeAssignableTo?.(t, type) ?? false;
		});
		return matches.length === 1 ? matches[0].name : null;
	},

	/**
	 * An object literal's own type, spelled as the class its literal is held as in library mode (`literalTypeClassOf`), or
	 * as the type a generic construction's context gives it (`contextualLiteralType`); null for any other type.
	 */
	heldAs(this: TypeHost & LiteralClassBackend, t: ts.Type, where?: ts.Node): string | null {
		const cls = literalTypeClassOf(this, t);
		if (cls) return this.type(this.checker.getDeclaredTypeOfSymbol(this.checker.getSymbolAtLocation(cls.name!)!), where);
		const literal = literalOfType(t);
		const given = literal && contextualLiteralType(literal, this.checker);
		if (given) return this.type(given, where);
		// An object literal declaring an explicit `this:` parameter on a method (`{ toJSON(this: any) { ... } }`) or spreading a dynamic `JSObject` prototype (`{ ...PipeInspectableProto, ... }`) is a dynamic `JSObject` whose methods bind `this` at call time.
		const lit = t.getSymbol()?.declarations?.[0];
		if (
			lit &&
			ts.isObjectLiteralExpression(lit) &&
			(isDefinedObjectLiteral(lit, this.checker) ||
				lit.properties.some(
					(p) =>
						(ts.isMethodDeclaration(p) && declaresThis(p)) ||
						(ts.isPropertyAssignment(p) && ts.isFunctionExpression(p.initializer) && declaresThis(p.initializer)) ||
						(ts.isSpreadAssignment(p) && this.type(this.checker.getTypeAtLocation(p.expression), p.expression).replace(/[?!]$/, '') === 'JSObject'),
				))
		)
			return 'JSObject';
		return null;
	},

	/** The type of what iterating `e` gives (`for…of`, a spread). */
	elementTypeOf(this: TypeHost & { type(t: ts.Type, where?: ts.Node): string }, e: ts.Expression): string {
		const t = typeMethods.nativeOf.call(this, e);
		if (t.head !== undefined && ITERATED.has(t.head) && t.args.length === 1 && !t.implicit) return this.typeView.spelling.spell(t.args[0]);
		const async = ts.isForOfStatement(e.parent) && !!e.parent.awaitModifier;
		const el = iteratedType(this.checker.getTypeAtLocation(e), this.checker, e, async);
		return el ? this.type(el, e) : this.typeView.spelling.spell(untyped(this.typeView.spelling));
	},
};

export type TypeMethods = typeof typeMethods;
