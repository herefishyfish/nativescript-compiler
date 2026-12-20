import ts from 'typescript';
import { heldOf, isPrimitive, isUntyped, presentOf, spelledType } from './types.ts';
import type { Form } from './forms/forms.ts';
import { admitsUndefined, alwaysThrows, containsThis, hasStatic, intersectionAliasMembers, jsKeyOrder, literalKey, onlyUndefined, protocolMethodName } from './lang.ts';
import type { ValueStates } from './states/value-states.ts';
import { programBase } from './classes.ts';
import { assignsClassFields } from './class-plan.ts';
import { definedNamesOf } from './shape-defined-keys.ts';
import { implementedOptionalMembers } from './shape-instance-keys.ts';
import { programSymbolKey } from '../program/stable-names.ts';
export { accessorDefinable, declaredFieldOf, definedKeysOf, restrictsField, definedFieldOf, readByKey, definedKeysIn, definedNamesOf, definedFieldNames, definesDuringConstruction, assignsArrayIntoObject, literalOverArray, isDefinedObjectLiteral } from './shape-defined-keys.ts';
export type { DefinedKeys } from './shape-defined-keys.ts';
export { implementedOptionalMembers, instanceKeysOf, replaceableMethod, expandoRootsOf, definesRunTimeKey, classesGivenUndeclaredMembers, membersOverTypeParameter } from './shape-instance-keys.ts';
export { holdsGenericResult, bindsByResult, namesKeptTypeParameter, boundRestParameter, classOverHeldResult, classOverHeldResultMessage, resultShapesOf, definedField, untypedResultField, untypedResultBinding, resultShapeNamed } from './result-shapes.ts';
export type { ResultFields } from './result-shapes.ts';
export { ShapeMap } from './shape-map.ts';

/** Emits code for all used interfaces declared in files outside `files` (e.g. tree-shaken modules). */
export function emitInterfacesOutside(interfaces: ReadonlyMap<string, { file: string; code: () => string }>, used: ReadonlySet<string>, files: ReadonlySet<string>): string {
	let out = '';
	const emitted = new Set<string>();
	for (let more = true; more;) {
		more = false;
		for (const [name, decl] of interfaces) {
			if (files.has(decl.file) || emitted.has(name) || !used.has(name)) continue;
			out = decl.code() + '\n\n' + out;
			emitted.add(name);
			more = true;
		}
	}
	return out;
}

/** Registers interface/type-literal/intersection-alias declarations from files outside `files`, then emits the used ones. */
export function emitExternalInterfaces(
	decls: readonly (ts.InterfaceDeclaration | ts.TypeAliasDeclaration)[] | (() => readonly (ts.InterfaceDeclaration | ts.TypeAliasDeclaration)[]),
	files: ReadonlySet<string>,
	interfaces: ReadonlyMap<string, { file: string; code: () => string }>,
	used: ReadonlySet<string>,
	topName: (d: ts.InterfaceDeclaration | ts.TypeAliasDeclaration, name: string) => string,
	checker: ts.TypeChecker,
	register: (name: string, file: string, decl: ts.InterfaceDeclaration | ts.TypeAliasDeclaration, members: readonly ts.TypeElement[]) => void,
	alreadyEmitted?: ReadonlySet<string> | null,
): string {
	const registerAll = () => {
		for (const d of typeof decls === 'function' ? decls() : decls) {
			const file = d.getSourceFile().fileName;
			const name = topName(d, d.name.text);
			if (files.has(file) || interfaces.has(name)) continue;
			if (ts.isInterfaceDeclaration(d)) register(name, file, d, d.members);
			else if (ts.isTypeAliasDeclaration(d) && ts.isTypeLiteralNode(d.type)) register(name, file, d, d.type.members);
			else if (ts.isTypeAliasDeclaration(d)) {
				const inter = intersectionAliasMembers(d, checker);
				if (inter) register(name, file, d, inter);
			}
		}
	};
	let out = '';
	const emitted = new Set<string>();
	for (let more = true; more;) {
		registerAll();
		more = false;
		for (const [name, decl] of interfaces) {
			if ((alreadyEmitted ? alreadyEmitted.has(name) : files.has(decl.file)) || emitted.has(name) || !used.has(name)) continue;
			out = decl.code() + '\n\n' + out;
			emitted.add(name);
			more = true;
		}
	}
	return out;
}

/** Emits used interfaces declared in `file` to a fixpoint, recording emitted names in `emitted`. */
export function emitInterfacesOf(interfaces: ReadonlyMap<string, { file: string; code: () => string }>, used: ReadonlySet<string>, file: string, emitted = new Set<string>()): string {
	let out = '';
	const norm = file.replace(/\\/g, '/');
	for (let more = true; more;) {
		more = false;
		for (const [name, decl] of interfaces) {
			if (decl.file.replace(/\\/g, '/') !== norm || emitted.has(name) || !used.has(name)) continue;
			out = decl.code() + '\n\n' + out;
			emitted.add(name);
			more = true;
		}
	}
	return out;
}

/** Emits used interfaces into their declaring modules to a fixpoint and records the emitted set on `translator`. */
export function addModuleInterfaces(translator: { interfacesOf(file: string, emitted?: Set<string>): string; emittedInterfaces: Set<string> | null }, modules: { file: string; code: string }[]): void {
	const emitted = new Set<string>();
	for (let more = true; more;) {
		more = false;
		for (const m of modules) {
			const added = translator.interfacesOf(m.file, emitted);
			if (added) {
				m.code = (added + m.code).trim() + '\n';
				more = true;
			}
		}
	}
	translator.emittedInterfaces = emitted;
}

/** Erases a method signature's own type parameters to `Any?` in a spelled parameter or return type. */
export function eraseMethodTypeParams(m: ts.MethodSignature, type: string): string {
	if (!m.typeParameters?.length) return type;
	const names = new Set(m.typeParameters.map((tp) => tp.name.text));
	return type.replace(/\b[A-Za-z_]\w*\b/g, (id) => (names.has(id) ? 'Any?' : id));
}

/** Translates an object literal typed as `JSIterable<T>` / `JSAsyncIterable<T>` via its `[Symbol.(async)iterator]` member. */
export function scriptIterableLiteral(
	e: ts.ObjectLiteralExpression,
	name: string,
	symbolMember: (propName: ts.PropertyName) => { member: string } | null,
	closure: (fn: ts.FunctionExpression) => string,
	expr: (node: ts.Expression) => string,
	dynamicObject: (lit: ts.ObjectLiteralExpression) => string,
): string | null {
	if (!/^JS(Iterable|AsyncIterable)</.test(name)) return null;
	const target = name.startsWith('JSAsyncIterable<') ? 'jsSymbolAsyncIterator' : 'jsSymbolIterator';
	const symProp = e.properties.find((p): p is ts.MethodDeclaration | ts.PropertyAssignment => (ts.isMethodDeclaration(p) || ts.isPropertyAssignment(p)) && !!p.name && symbolMember(p.name)?.member === target);
	if (!symProp) return dynamicObject(e);
	const fn = ts.isMethodDeclaration(symProp) ? closure(symProp as unknown as ts.FunctionExpression) : expr(symProp.initializer);
	return `${name}(${fn})`;
}

/** Identifier or string-literal property signatures of a protocol/interface declaration. */
export function protocolPropertySignatures(members: readonly ts.TypeElement[]): ts.PropertySignature[] {
	return members.filter((m): m is ts.PropertySignature => ts.isPropertySignature(m) && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)));
}

/** Named or well-known-iterator method signatures of a protocol/interface declaration (first overload of each name). */
export function protocolMethodSignatures(members: readonly ts.TypeElement[], checker: ts.TypeChecker, escape: (raw: string) => string): ts.MethodSignature[] {
	const seen = new Set<string>();
	const out: ts.MethodSignature[] = [];
	for (const m of members) {
		if (!ts.isMethodSignature(m)) continue;
		if (!(ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) || (ts.isComputedPropertyName(m.name) && ['jsSymbolIterator', 'jsSymbolAsyncIterator'].includes(protocolMethodName(m.name, checker, escape))))) continue;
		const key = protocolMethodName(m.name, checker, escape);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(m);
	}
	return out;
}

/** Whether `m` is a method signature overloaded with more than one arity among `members`. */
export function isMultiArityMethodMember(m: ts.TypeElement, mName: string, members: readonly ts.TypeElement[]): boolean {
	return ts.isMethodSignature(m) && members.some((x) => ts.isMethodSignature(x) && x.name && (ts.isIdentifier(x.name) || ts.isStringLiteral(x.name)) && (x.name as ts.Identifier | ts.StringLiteral).text === mName && x.parameters.length !== m.parameters.length);
}

/** Whether object literal `e` is returned directly from a function with a concrete (typed) return type. */
export function isConcreteObjectReturn(e: ts.ObjectLiteralExpression, returnType: string | null): boolean {
	const upParen = ts.walkUpParenthesizedExpressions(e.parent);
	return (ts.isReturnStatement(upParen) || (ts.isArrowFunction(upParen) && ts.skipParentheses(upParen.body as ts.Expression) === e)) && !!returnType && !isUntyped(spelledType(returnType));
}

/** Effective TS type for an object literal: contextual when concrete, otherwise its own inferred type. */
export function objectLiteralType(e: ts.ObjectLiteralExpression, contextual: ts.Type | undefined, checker: ts.TypeChecker): ts.Type {
	return contextual && !(contextual.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) ? contextual : checker.getTypeAtLocation(e);
}

const contextualLiterals = new WeakMap<ts.TypeChecker, Map<ts.ObjectLiteralExpression, ts.Type | null>>();

/** The object literal whose own type `t` is. */
export function literalOfType(t: ts.Type): ts.ObjectLiteralExpression | undefined {
	return (t.getSymbol()?.flags ?? 0) & ts.SymbolFlags.ObjectLiteral ? t.getSymbol()?.declarations?.find(ts.isObjectLiteralExpression) : undefined;
}

/**
 * The object type a generic construction's or call's context wants for object literal `e`, where the checker infers a
 * type argument from the literal's own type (`const h: Holder<Entry> = new Holder({ … })` infers `Holder<{ key; value }>`).
 * Native generics are invariant: the construction is the wanted instantiation only if the literal is made as the wanted
 * type. The literal may sit in arrays and in nested constructions or calls. Several literals inferring one type argument
 * share the first one's type, which the checker names that argument by. The wanted type is an interface or a type
 * literal with a field for every key of the literal; null for any other.
 */
export function contextualLiteralType(e: ts.ObjectLiteralExpression, checker: ts.TypeChecker): ts.Type | null {
	const known = contextualLiterals.get(checker) ?? new Map<ts.ObjectLiteralExpression, ts.Type | null>();
	contextualLiterals.set(checker, known);
	if (known.has(e)) return known.get(e)!;
	known.set(e, null);
	const wanted = (t: ts.Type) => {
		const decls = t.getSymbol()?.declarations;
		return !!decls?.length && decls.every((d) => ts.isInterfaceDeclaration(d) || ts.isTypeLiteralNode(d)) && !t.getCallSignatures().length && !t.getConstructSignatures().length;
	};
	const within = (have: ts.Type, want: ts.Type | undefined): ts.Type | null => {
		if (!want) return null;
		want = checker.getNonNullableType(want);
		if (have === want) return null;
		if (literalOfType(have) === e) return wanted(want) && checker.isTypeAssignableTo(have, want) ? want : null;
		const ref = (t: ts.Type) => (ts.getObjectFlags(t) & ts.ObjectFlags.Reference ? (t as ts.TypeReference) : null);
		const h = ref(have),
			w = ref(want);
		if (!h || !w || h.target !== w.target) return null;
		const wantArgs = checker.getTypeArguments(w);
		for (const [k, a] of checker.getTypeArguments(h).entries()) {
			const found = within(a, wantArgs[k]);
			if (found) return found;
		}
		return null;
	};
	const inferred = checker.getContextualType(e);
	const first = inferred && literalOfType(inferred);
	let found: ts.Type | null = null;
	if (first && first !== e) found = contextualLiteralType(first, checker);
	else {
		for (let n: ts.Node = e; !found; n = n.parent) {
			const p = n.parent;
			if (ts.isParenthesizedExpression(p) || (ts.isArrayLiteralExpression(p) && p.elements.includes(n as ts.Expression))) continue;
			if (!(ts.isCallExpression(p) || ts.isNewExpression(p)) || !p.arguments?.includes(n as ts.Expression)) break;
			if (!p.typeArguments) found = within(checker.getTypeAtLocation(p), checker.getContextualType(p));
		}
	}
	if (found && !checker.getTypeAtLocation(e).getProperties().every((p) => !!found!.getProperty(p.name))) found = null;
	known.set(e, found);
	return found;
}

/**
 * The contextual type an array literal may adopt: non-any/unknown/type-parameter, and compatible with its own
 * elements when it sits on the fallback RHS of `??` or `||` (so an un-checked LHS hint like `string[]` on
 * `names[0] ?? [Symbol()]` does not overwrite `symbol[]`, while explicit annotations like `const xs: T[] = [null]`
 * keep their declared target type).
 */
export function contextualArrayType(e: ts.ArrayLiteralExpression, context: ts.Type | undefined, checker: ts.TypeChecker): ts.Type | undefined {
	if (!context || context.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) return undefined;
	let up: ts.Node = e;
	while (ts.isParenthesizedExpression(up.parent)) up = up.parent;
	const fallbackRhs =
		ts.isBinaryExpression(up.parent) &&
		up.parent.right === up &&
		(up.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || up.parent.operatorToken.kind === ts.SyntaxKind.BarBarToken);
	return !fallbackRhs || !e.elements.length || checker.isTypeAssignableTo(checker.getTypeAtLocation(e), context) ? context : undefined;
}

/**
 * Keys that are no identifiers (a lookup table or branded prototype like `~run` / `~@effect/ui/...`) cannot be
 * represented as a fixed shape class: an object literal becomes a dynamic `JSObject`, while non-literal or callable
 * types (branded functions, class instances, interfaces) stay untyped `Any?`.
 */
function getterReturnsDynamicMethod(d: ts.GetAccessorDeclaration): boolean {
	if (!d.body) return false;
	let found = false;
	const checkFn = (fn: ts.FunctionExpression): boolean => {
		let dynamic = false;
		const walk = (n: ts.Node): void => {
			if (dynamic) return;
			if (n.kind === ts.SyntaxKind.ThisKeyword || (ts.isIdentifier(n) && n.text === 'arguments' && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n))) {
				dynamic = true;
				return;
			}
			if (n !== fn && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n) || ts.isClassLike(n))) return;
			ts.forEachChild(n, walk);
		};
		if (fn.body) walk(fn.body);
		return dynamic;
	};
	const visit = (n: ts.Node): void => {
		if (found) return;
		if (ts.isReturnStatement(n) && n.expression) {
			const expr = ts.skipParentheses(n.expression);
			if (ts.isFunctionExpression(expr) && checkFn(expr)) {
				found = true;
				return;
			}
		}
		if (n !== d && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isClassLike(n))) return;
		ts.forEachChild(n, visit);
	};
	visit(d.body);
	return found;
}

export function nonIdentifierShapeType(t: ts.Type, where?: ts.Node): 'Any?' | 'JSObject' | null {
	const hasComputedAccessor = t.getProperties().some((p) => p.declarations?.some((d) => ((ts.isGetAccessorDeclaration(d) || ts.isSetAccessorDeclaration(d)) && ts.isComputedPropertyName(d.name)) || (ts.isGetAccessorDeclaration(d) && getterReturnsDynamicMethod(d))));
	if (!hasComputedAccessor && !t.getProperties().some((p) => !p.name.startsWith('__@') && !/^[A-Za-z$][\w$]*$|^_[\w$]+$/.test(p.name))) return null;
	return t.getCallSignatures().length || !where || !ts.isObjectLiteralExpression(where) ? 'Any?' : 'JSObject';
}

/** Runtime symbol key expressions for well-known symbol shape members shared by Swift and Kotlin kits. */
export const WELL_KNOWN_SYMBOL_KEYS: Readonly<Record<string, string>> = Object.assign(Object.create(null), {
	jsSymbolIterator: 'JSSymbol.iterator.key',
	jsSymbolAsyncIterator: 'JSSymbol.asyncIterator.key',
	jsToPrimitive: 'JSSymbol.toPrimitive.key',
	jsToStringTag: 'JSSymbol.toStringTag.key',
});

/** Runtime symbol key expression for a shape field: its computed key or its well-known symbol key. */
export function symbolFieldKey(f: { name: string; key?: string; symbol?: boolean }): string | undefined {
	return f.key ?? (f.symbol ? WELL_KNOWN_SYMBOL_KEYS[f.name] : undefined);
}

/** Symbol-keyed fields of a shape ready for `dynamicMembers`. */
export function symbolFieldsOf(allFields: readonly { name: string; key?: string; symbol?: boolean; type: string }[]): { key: string; member: string; type: string; optional: boolean }[] {
	return allFields.flatMap((f) => {
		const key = symbolFieldKey(f);
		return key ? [{ key, member: f.name, type: f.type, optional: holdsNil(heldOf(spelledType(f.type))) }] : [];
	});
}

// One key plan per object shape: which keys an object of a class or an object
// literal has, in the order JavaScript makes them, and in which state each is. Backends spell a plan; they decide none
// of it.

/** One key of a shape. */
export interface KeyState {
	/** The JavaScript key. */
	name: string;
	/** What its value may hold. Null for a method, an accessor, or a spread key no slot of the program declares. */
	form: Form | null;
	/**
	 * When it is a key: `always` from its class's level of the constructor on (or as the literal is made); `sure` once
	 * the constructor's walk has written it, or a field core holds (`ShapeFacts.kitHeld`); `written` at its first write;
	 * `maybe` a key only if a spread object has it.
	 */
	presence: 'always' | 'sure' | 'written' | 'maybe';
	/** Some code deletes it (`delete o.f`), which may end the key whatever its presence. */
	deleted: boolean;
	/**
	 * `noted`: its nil may be null, which the shape notes beside it (`jsNulls`). `nil`: its nil is null (strict code's
	 * `T | null` field that starts with a value). `noted+nil`: both, where each renderer keeps its own order of the two.
	 * `nullish` is unused.
	 */
	nulls: Nulls;
	/** A descriptor `Object.defineProperty` may give it. */
	defined?: 'accessor' | 'readonly' | 'hidden' | 'fixed' | 'any';
	accessor?: { get: boolean; set: boolean };
	/** A shape's field written through to the object it was read from once a null is noted (`jsWriteThrough`). */
	rewritten?: boolean;
}

export type Nulls = 'none' | 'noted' | 'nil' | 'noted+nil' | 'nullish';

/** The shape notes the key's null beside it (`jsNulls`). */
export const notesNull = (n: Nulls | undefined): boolean => n === 'noted' || n === 'noted+nil';
/** The key's nil reads as null. */
export const nilIsNull = (n: Nulls | undefined): boolean => n === 'nil' || n === 'noted+nil';

export interface ShapePlan {
	kind: 'class' | 'literal' | 'interface';
	/**
	 * A class's keys are rendered from the plan. An unkeyed class's plan holds its declared fields for their null state
	 * only: its presence, order and flags mean nothing, and no key reader may see it.
	 */
	keyed: boolean;
	/** In the order JavaScript makes them: the constructor's walk for a class; spreads' keys, then new ones, for a literal. */
	keys: KeyState[];
	/** A class's program bases. */
	depth: number;
	/** The plan of the class's program root, when it isn't the class. */
	root?: ShapePlan;
	/**
	 * Its hierarchy's keys may be made out of the plans' order (a flagged key, or a subclass's keys beside the root's
	 * expando): the root keeps the order once that happens.
	 */
	ordered: boolean;
	/** A subclass level's keys wait for its base's constructor (`jsLevel`). */
	gated: boolean;
	/** What tells that a key made now must be noted: an order or expando keys (`keys`), or an order alone (`order`). */
	noted: 'keys' | 'order' | null;
	/** Keeps keys script adds (its program root's expando). */
	expando: boolean;
	/**
	 * Where the object's expando is declared: by the class (`JSExpando`), or by a program base, whose keys come after
	 * every class's fields, as JavaScript defines fields before script adds keys.
	 */
	expandoAt: 'own' | 'base' | null;
	/** A shape's keys beyond its fields are kept in `jsExtra`. */
	extra: boolean;
	/** A literal's spread object holds its keys in an order known only as it runs. */
	spread: boolean;
	/** The constructor's writes the walk predicts. */
	walked: Map<ts.Node, { field: string; first: boolean }>;
	/**
	 * The keys an object tracks with a flag of its own (`__has_`): made at their first write, or deleted. Written fields
	 * first, then deleted ones, each in declared order, which is the order the flags are declared in.
	 */
	flagged: ReadonlySet<string>;
	/** Every declared field's null state by name, keys or not: a static or `declare` field is no key but may be noted. */
	fieldNulls: ReadonlyMap<string, Nulls>;
	/** The class declares its objects' `jsNulls`: it notes a field and no program base does (one `jsNulls` per object). */
	declaresNulls: boolean;
	/** Library mode's record of keys made by first writes (`MadeKeys`), where its class's hierarchy has one. */
	made?: MadeKeys;
}

/**
 * Library mode (core's classes, fields assigned): a field declared without a value that the constructor's walk doesn't
 * assign (`ClassKeyPlan.written`) is a key from its first write. Each object tells which such fields it has made by one
 * bit each in words its hierarchy's root declares (`jsMadeBits<k>`), and keeps one record (`jsMade`), nil until such a field
 * is first written: from then on, every key made (such a field at its first write, a later constructor level's keys, a
 * key script adds) in the order it was made. The object's keys are those made before the record began, in their static
 * order, then the record's.
 */
export interface MadeKeys {
	/** The fields made at their first write (the plan's `written` keys), each with its bit's place along its class's chain. */
	fields: ReadonlyMap<string, number>;
	/** The class declares the bits and the record (its hierarchy's program root), or a base does. */
	declares: boolean;
	/** The bit words the root declares: enough for the longest chain of its hierarchy. */
	words: number;
	/**
	 * The keys the class's level of the constructor makes as it starts, in order, which go into a record a base level began;
	 * a key a base's constructor surely made keeps its place and is left out. `at`: a base's made field, the bit that tells
	 * whether the base's constructor made it (then it keeps its place) or the level makes it now.
	 */
	level: readonly { name: string; at?: number }[];
}

/** A made field's bit: its word (`jsMadeBits<word>`) and its place in the word. */
export const madeBit = (at: number): { word: number; bit: number } => ({ word: at >> 6, bit: at & 63 });

/** A level's keys (`MadeKeys.level`) as its backends spell them: runs of keys it makes, each base's made field alone. */
export function madeLevelRuns(level: MadeKeys['level']): { names: string[]; at?: number }[] {
	const runs: { names: string[]; at?: number }[] = [];
	for (const k of level) {
		const last = runs[runs.length - 1];
		if (k.at === undefined && last && last.at === undefined) last.names.push(k.name);
		else runs.push(k.at === undefined ? { names: [k.name] } : { names: [k.name], at: k.at });
	}
	return runs;
}

/** The bit of a field `made` notes. */
export const madeBitIn = (made: MadeKeys, name: string): { word: number; bit: number } => madeBit(made.fields.get(name)!);

/** An unkeyed plan's fields in its order (a library class's: the order its constructor makes them), any it lacks after. */
export function inPlanOrder<F extends { name: string }>(plan: ShapePlan, fields: readonly F[]): F[] {
	const at = (n: string) => {
		const k = plan.keys.findIndex((x) => x.name === n);
		return k < 0 ? Infinity : k;
	};
	return [...fields].sort((a, b) => at(a.name) - at(b.name));
}

/**
 * How a backend holds a value of a type it spells: `optional` (`T?`) and `any` (`Any?`) hold nil, `unwrapped` (Swift's
 * `T!`) holds it implicitly unwrapped, and a function type is `function`, or `optional-result` where its spelling ends
 * in its result's `?`.
 */
export type Held = 'present' | 'optional' | 'unwrapped' | 'any' | 'function' | 'optional-result';

/** The type holds nil as its value: `T?`, `Any?`. */
export const holdsNil = (h: Held): boolean => h === 'optional' || h === 'any';

/** A literal of >96 fields (e.g. icon tables) exceeds JVM constructor limits and slows Swift type-checking: hold it as a JSRecord. */
export function largeLiteralRecordType(t: ts.Type, where: ts.Node | undefined, checker: ts.TypeChecker, spellType: (type: ts.Type, at?: ts.Node) => string, voidName: string): string | null {
	const props = t.getProperties();
	if (props.length <= 96 || !((t.getSymbol()?.flags ?? 0) & (ts.SymbolFlags.ObjectLiteral | ts.SymbolFlags.TypeLiteral))) return null;
	const first = spellType(checker.getTypeOfSymbolAtLocation(props[0], where ?? props[0].valueDeclaration!), where);
	const same = first && first !== voidName && !isUntyped(spelledType(first)) && props.every((p) => spellType(checker.getTypeOfSymbolAtLocation(p, where ?? p.valueDeclaration!), where) === first);
	return `JSRecord<${same ? first : 'Any?'}>`;
}

/** An interface or object-shape type alias declared in program source (collected upfront for order-independent checks). */
export const isShapeInterfaceDecl = (n: ts.Node): n is ts.InterfaceDeclaration | ts.TypeAliasDeclaration =>
	!n.getSourceFile().isDeclarationFile && (ts.isInterfaceDeclaration(n) || (ts.isTypeAliasDeclaration(n) && (ts.isTypeLiteralNode(n.type) || ts.isIntersectionTypeNode(n.type))));

/** Property access inside `Array.isArray(x)` when `x` reads a property off an object shape / interface view. */
export function shapeArrayGuardAccess(arg: ts.Expression | undefined, isShape: (type: string) => boolean, typeOf: (e: ts.Expression) => string): { prop: ts.PropertyAccessExpression; optional: boolean } | null {
	const a0 = arg ? ts.skipParentheses(arg) : undefined;
	if (!a0 || !ts.isPropertyAccessExpression(a0)) return null;
	const recvType = typeOf(a0.expression);
	if (!isShape(recvType.replace(/[?!]$/, ''))) return null;
	return { prop: a0, optional: !!a0.questionDotToken || recvType.endsWith('?') };
}
/** The spelling ends in `?`, a function's result's included. */
export const spelledOptional = (h: Held): boolean => holdsNil(h) || h === 'optional-result';
/** The type holds nil, implicitly unwrapped or not. */
export const holdsNilOrUnwrapped = (h: Held): boolean => holdsNil(h) || h === 'unwrapped';
export const isFunctionHeld = (h: Held): boolean => h === 'function' || h === 'optional-result';

/** What a class's plan asks its backend: how it writes a class, which its own tables know. */
export interface ShapeFacts {
	/** Fields are defined as the class starts (`useDefineForClassFields`), not assigned. */
	readonly defines: boolean;
	/** The class is written with its members by name: no component, mixin target or service only the injector makes. */
	byName(cls: ts.ClassDeclaration): boolean;
	/** The class's base, outside the program, is a class of core's kit and no error. */
	kitBased(cls: ts.ClassDeclaration): boolean;
	/** A field core's property or the kit's class holds. */
	kitHeld(cls: ts.ClassLikeDeclaration, m: ts.PropertyDeclaration): boolean;
	/** The class keeps what script adds to its objects (`JSExpando`). */
	expando(cls: ts.ClassLikeDeclaration): boolean;
	/** `Object.defineProperty` may give the class's fields a descriptor: it is no error class. */
	descriptors(cls: ts.ClassLikeDeclaration): boolean;
	/** The type the backend spells for a value. */
	typeOf(e: ts.Expression): string;
}

/** How an object literal's key tells apart the null or undefined its shape's field holds as nil. */
export interface KeyNoting {
	/** Its value is null: the literal notes it as made (`jsNulls`). */
	null: boolean;
	/**
	 * Its value may be undefined: `given` by its type (`jsUnset`); `run` as it runs (`JSLiteralKeys`), where the shape
	 * notes its keys; `untyped` as it runs from an untyped value, beside the literal's nulls, where it notes nulls only.
	 */
	unset: 'given' | 'run' | 'untyped' | null;
}

/** The shape an object literal makes, as `literalNotes` asks it. */
export interface LiteralTarget {
	/** Each field's type, and the type its class holds it as. */
	fields: readonly { name: string; type: string; holds: string }[];
	/** The shape notes its fields' nulls. */
	tracks: boolean;
	/** The shape notes its keys given undefined too. */
	notes: boolean;
	/** A nested object or array literal is converted whole: none of its keys' undefined is told. */
	wholeLiterals: boolean;
}

/** Each key of an object literal (a property or shorthand assignment), and how it notes its value's nil. */
export function literalNotes(e: ts.ObjectLiteralExpression, states: ValueStates, facts: ShapeFacts, target: LiteralTarget): Map<ts.ObjectLiteralElementLike, KeyNoting> {
	const checker = states.backend.checker,
		plan = shapePlanOfLiteral(e, states);
	const field = (k: string) => target.fields.find((f) => f.name === k);
	const optional = (k: string) => {
		const f = field(k);
		return !!f && heldOf(spelledType(f.type)) === 'optional';
	};
	const isNull = (v: ts.Expression) => ts.skipOuterExpressions(v).kind === ts.SyntaxKind.NullKeyword;
	const values = e.properties.flatMap((p): { p: ts.ObjectLiteralElementLike; key: string; value: ts.Expression }[] => (ts.isPropertyAssignment(p) ? [{ p, key: literalKey(p.name, checker) ?? p.name.getText(), value: p.initializer }] : ts.isShorthandPropertyAssignment(p) ? [{ p, key: p.name.text, value: p.name as ts.Expression }] : []));
	const nulls = new Set(target.tracks ? values.filter(({ p, key, value }) => (ts.isPropertyAssignment(p) ? isNull(value) || states.nilIsNull(value) : states.nilIsNull(value)) && optional(key)).map(({ p }) => p) : []);
	const nullKeys = new Set(values.filter(({ p }) => nulls.has(p)).map(({ key }) => key));
	const unset = (key: string, value: ts.Expression): KeyNoting['unset'] => {
		const untyped = () => heldOf(spelledType(facts.typeOf(value))) === 'any';
		if (!target.notes) {
			const f = field(key);
			const bare = ts.skipOuterExpressions(value);
			const isUndef = !isNull(value) && (onlyUndefined(checker.getTypeAtLocation(value)) || (ts.isIdentifier(bare) && bare.text === 'undefined') || ts.isVoidExpression(bare));
			if (f && isUndef && heldOf(spelledType(f.type)) === 'optional' && isPrimitive(presentOf(spelledType(f.type)))) return 'given';
			return target.tracks && !nullKeys.has(key) && ts.isIdentifier(value) && untyped() && optional(key) ? 'untyped' : null;
		}
		const f = field(key);
		if (!f || !(spelledOptional(heldOf(spelledType(f.type))) && holdsNilOrUnwrapped(heldOf(spelledType(f.holds)))) || isNull(value)) return null;
		if (states.nullBranches(value)) return 'run';
		const t = checker.getTypeAtLocation(value);
		if (onlyUndefined(t)) return 'given';
		const bare = ts.skipOuterExpressions(value);
		if (target.wholeLiterals && (ts.isObjectLiteralExpression(bare) || ts.isArrayLiteralExpression(bare))) return null;
		// A missing value its type doesn't say (`NAMES[i]`) leaves the key undefined; where the form may hold null too,
		// a typed nil can't tell which, so only the type's undefined is noted.
		const form = keyOf(plan, key)?.form;
		return untyped() || admitsUndefined(t) || (!!form?.undefined && !form.null) ? 'run' : null;
	};
	return new Map(values.map(({ p, key, value }) => [p, { null: nulls.has(p), unset: unset(key, value) }]));
}

interface ClassKeysOf {
	keys: KeyState[];
	depth: number;
	walked: ShapePlan['walked'];
	flagged: ShapePlan['flagged'];
}

const plans = new WeakMap<ValueStates, Map<ts.ClassLikeDeclaration, ShapePlan | null>>();
const ownKeys = new WeakMap<ValueStates, Map<ts.ClassLikeDeclaration, ClassKeysOf | null>>();
const hierarchies = new WeakMap<ValueStates, Map<ts.ClassLikeDeclaration, Pick<ShapePlan, 'ordered' | 'gated' | 'noted' | 'expando'>>>();
const deletions = new WeakMap<ValueStates, Set<ts.Declaration>>();
const classLists = new WeakMap<ValueStates, ts.ClassLikeDeclaration[]>();
const literalPlans = new WeakMap<ValueStates, Map<ts.ObjectLiteralExpression, ShapePlan>>();

/**
 * An app class's plan, or null for library, lenient or plugin code and declarations. A class not written by name gets
 * an unkeyed plan (`keyed: false`): its keys are its declared fields, as the backend lists them.
 */
export function shapePlanOfClass(cls: ts.ClassLikeDeclaration, states: ValueStates, facts: ShapeFacts): ShapePlan | null {
	let cache = plans.get(states);
	if (!cache) plans.set(states, (cache = new Map()));
	if (cache.has(cls)) return cache.get(cls)!;
	const b = states.backend,
		file = cls.getSourceFile();
	if (b.lenient || b.library || file.isDeclarationFile || b.pluginFiles.has(file.fileName)) {
		cache.set(cls, null);
		return null;
	}
	const own = classKeysOf(cls, states, facts);
	const root = rootOf(cls, states);
	const nulls = { fieldNulls: classNulls(cls, states), declaresNulls: declaresNulls(cls, states) };
	const defined = definedKeyStates(cls, states, facts),
		at = { expandoAt: expandoAtOf(cls, states, facts), extra: false };
	const plan: ShapePlan = own ? { kind: 'class', keyed: true, ...own, keys: defined(own.keys), ...shapeHierarchy(root, states, facts), ...at, spread: false, ...nulls, ...(root !== cls ? { root: shapePlanOfClass(root, states, facts) ?? undefined } : {}) } : { kind: 'class', keyed: false, keys: defined(unkeyedFields(cls, states, nulls.fieldNulls)), depth: 0, ordered: false, gated: false, noted: null, expando: false, ...at, spread: false, walked: new Map(), flagged: new Set(), ...nulls };
	cache.set(cls, plan);
	return plan;
}

const memberPlans = new WeakMap<ValueStates, Map<ts.ClassLikeDeclaration, ShapePlan>>();

/**
 * The plan a class's members by name (`JSDynamic`) are written from: its `shapePlanOfClass`, or for a class with none
 * (library, lenient or plugin code) its declared fields with their descriptors and its expando only, no form or null state.
 */
export function memberPlanOf(cls: ts.ClassLikeDeclaration, states: ValueStates, facts: ShapeFacts): ShapePlan {
	const plan = shapePlanOfClass(cls, states, facts);
	if (plan) return plan;
	let cache = memberPlans.get(states);
	if (!cache) memberPlans.set(states, (cache = new Map()));
	let made = cache.get(cls);
	if (!made) {
		const record = madeKeysOf(cls, states);
		const keys = libraryClass(cls, states) ? libraryKeys(cls) : declaredFields(cls).map((d): KeyState => ({ name: (d.name as ts.Identifier).text, form: null, presence: 'always', deleted: false, nulls: 'none' }));
		cache.set(cls, (made = { ...unplanned('class', definedKeyStates(cls, states, facts)(keys)), expandoAt: expandoAtOf(cls, states, facts), ...(record ? { made: record } : {}), ...(libraryClass(cls, states) ? { fieldNulls: classNulls(cls, states) } : {}) }));
	}
	return made;
}

const madeRoots = new WeakMap<ValueStates, Map<ts.ClassLikeDeclaration, number>>();

/** A library class's own made fields (`ClassKeyPlan.written`), in declared order. */
const writtenNames = (cls: ts.ClassLikeDeclaration) => classKeyPlan(cls, false).written.map((m) => (m.name as ts.Identifier).text);

/** The made fields of a class's program bases: where its own bits start. */
function madeOffset(cls: ts.ClassLikeDeclaration, states: ValueStates): number {
	let n = 0;
	for (let b = programBase(cls, states.backend.checker); b; b = programBase(b, states.backend.checker)) n += writtenNames(b).length;
	return n;
}

/** A class of core compiled into the kit, whose fields are assigned in the constructor. */
function libraryClass(cls: ts.ClassLikeDeclaration, states: ValueStates): boolean {
	const b = states.backend;
	return !!b.library && assignsClassFields(b) && !cls.getSourceFile().isDeclarationFile;
}

/** A library class's record of keys made by first writes (`MadeKeys`): null outside library mode, or where no class of its hierarchy needs one. */
function madeKeysOf(cls: ts.ClassLikeDeclaration, states: ValueStates): MadeKeys | null {
	if (!libraryClass(cls, states)) return null;
	const root = rootOf(cls, states);
	// A hierarchy below a class outside the program (a native class, an error) lists its keys as its base does.
	if (extendsAny(root)) return null;
	let roots = madeRoots.get(states);
	if (!roots) madeRoots.set(states, (roots = new Map()));
	let longest = roots.get(root);
	if (longest === undefined) roots.set(root, (longest = Math.max(...[root, ...classesOf(states).filter((c) => c !== root && rootOf(c, states) === root)].map((c) => madeOffset(c, states) + writtenNames(c).length))));
	if (!longest) return null;
	const plan = classKeyPlan(cls, false);
	const start = madeOffset(cls, states);
	const level: { name: string; at?: number }[] = [];
	if (root !== cls)
		for (const n of plan.order) {
			if (!plan.always.has(n) && !plan.sure.has(n)) continue;
			const base = baseKey(cls, n, states);
			if (base === 'made') continue;
			level.push(base === null ? { name: n } : { name: n, at: base });
		}
	return { fields: new Map(writtenNames(cls).map((n, k) => [n, start + k])), declares: root === cls, words: Math.ceil(longest / 64), level };
}

/**
 * How the nearest program base declaring field `n` makes its key: `made` by its level of the constructor (a field with a
 * value, a parameter property, a write the constructor surely makes), or at its first write (its made field's bit place);
 * null where no base declares it as a key.
 */
function baseKey(cls: ts.ClassLikeDeclaration, n: string, states: ValueStates): 'made' | number | null {
	for (let b = programBase(cls, states.backend.checker); b; b = programBase(b, states.backend.checker)) {
		const plan = classKeyPlan(b, false);
		if (plan.always.has(n) || plan.sure.has(n)) return 'made';
		const k = writtenNames(b).indexOf(n);
		if (k >= 0) return madeOffset(b, states) + k;
	}
	return null;
}

/**
 * A library class's declared fields in the order its level of the constructor makes them (`classKeyPlan`), each `written`
 * where its first write makes it; a `declare` or abstract field, which makes no key, after them as declared.
 */
function libraryKeys(cls: ts.ClassLikeDeclaration): KeyState[] {
	const plan = classKeyPlan(cls, false);
	const key = (name: string, presence: KeyState['presence']): KeyState => ({ name, form: null, presence, deleted: false, nulls: 'none' });
	const keys = plan.order.map((n) => key(n, plan.always.has(n) ? 'always' : plan.sure.has(n) ? 'sure' : 'written'));
	for (const d of declaredFields(cls)) if (!plan.order.includes((d.name as ts.Identifier).text)) keys.push(key((d.name as ts.Identifier).text, 'always'));
	return keys;
}

/**
 * The plan of a class an object literal's type is written as (or a type's members by name): its fields in declared
 * order, `noted` their null may be null, `rewritten` written through; `extra` keeps keys beyond them in `jsExtra`.
 */
export function shapePlanOfShape(fields: readonly { name: string; noted?: boolean; rewritten?: boolean }[], extra: boolean): ShapePlan {
	const keys = fields.map((f): KeyState => ({ name: f.name, form: null, presence: 'always', deleted: false, nulls: f.noted ? 'noted' : 'none', ...(f.rewritten ? { rewritten: true } : {}) }));
	return { ...unplanned('interface', keys), fieldNulls: new Map(keys.filter((k) => k.nulls !== 'none').map((k) => [k.name, k.nulls])), extra };
}

/** A field under a private name (`#count`) is no property: no key, and no member by name. */
export const isPropertyField = (f: { readonly name: string }): boolean => !f.name.startsWith('#');

/** A plan's key state as a class's members by name (`JSDynamic`) read it. */
export function memberKeysOf(plan: ShapePlan) {
	return {
		keyed: plan.keyed ? plan : null,
		/** A keyed class is below a program base, which declares the key state. */
		appBase: plan.depth > 0,
		expando: plan.expandoAt === 'own',
		expandoAbove: plan.expandoAt === 'base',
		extra: plan.extra,
		defined: (n: string) => !!keyOf(plan, n)?.defined,
		made: plan.made ?? null,
		rewritten: (n: string) => !!keyOf(plan, n)?.rewritten,
		noted: (n: string) => notesNull(plan.fieldNulls.get(n)),
		nilNull: (n: string) => nilIsNull(plan.fieldNulls.get(n)),
	};
}

const unplanned = (kind: ShapePlan['kind'], keys: KeyState[]): ShapePlan => ({ kind, keyed: false, keys, depth: 0, ordered: false, gated: false, noted: null, expando: false, expandoAt: null, extra: false, spread: false, walked: new Map(), flagged: new Set(), fieldNulls: new Map(), declaresNulls: false });

/**
 * The member an interface's object class holds a method signature's function in (`run(): string` is held in `_run`), apart
 * from the method `run` that calls it; the object's key stays `run`.
 */
export const methodSlot = (key: string): string => `_${key}`;

/** A method signature as a field of its interface's object class: keyed by the method's name, held in its `methodSlot`. */
export const signatureField = (key: string, type: string): { name: string; type: string; member: string } => ({ name: key, type, member: methodSlot(key) });

/** The member a shape's field is held in: its key's name unless held apart (`signatureField`). */
export const memberOf = (f: { name: string; member?: string }): string => f.member ?? f.name;

/** No key state: a shape whose fields are listed as declared. */
export const UNKEYED: ShapePlan = shapePlanOfShape([], false);

/** Where the class's objects keep what script adds (`ShapePlan.expandoAt`). */
function expandoAtOf(cls: ts.ClassLikeDeclaration, states: ValueStates, facts: ShapeFacts): ShapePlan['expandoAt'] {
	if (!extendsAny(cls)) return states.backend.library || facts.expando(cls) ? 'own' : null;
	return rootKeepsExpando(cls, states, facts) ? 'base' : null;
}

/** The keys given `defined` where `Object.defineProperty` may give the class's field of that name a descriptor. */
function definedKeyStates(cls: ts.ClassLikeDeclaration, states: ValueStates, facts: ShapeFacts): (keys: KeyState[]) => KeyState[] {
	const names = new Set(definedNamesOf(cls, states, facts));
	return (keys) => (names.size ? keys.map((k) => (names.has(k.name) ? { ...k, defined: 'any' as const } : k)) : keys);
}

/** A class's parameter properties, then its instance fields, in declared order, each named by an identifier. */
function declaredFields(cls: ts.ClassLikeDeclaration): (ts.PropertyDeclaration | ts.ParameterDeclaration)[] {
	const ctor = cls.members.find(ts.isConstructorDeclaration);
	const decls = [...(ctor?.parameters.filter((p) => ts.isParameterPropertyDeclaration(p, ctor)) ?? []), ...cls.members.filter((m): m is ts.PropertyDeclaration => ts.isPropertyDeclaration(m) && !hasStatic(m))];
	return decls.filter((d) => ts.isIdentifier(d.name));
}

/** An unkeyed class's declared fields: parameter properties, then instance fields, in declared order. */
function unkeyedFields(cls: ts.ClassLikeDeclaration, states: ValueStates, nulls: ReadonlyMap<string, Nulls>): KeyState[] {
	const forms = states.forms();
	return declaredFields(cls).map((d): KeyState => ({ name: (d.name as ts.Identifier).text, form: forms.formOfSlot(d), presence: 'always', deleted: false, nulls: nulls.get((d.name as ts.Identifier).text) ?? 'none' }));
}

const nullTables = new WeakMap<ValueStates, Map<ts.ClassLikeDeclaration, ReadonlyMap<string, Nulls>>>();

/** A class's fields' null states: `ValueStates.nullFields` noted, `nullFieldsTyped` nil. */
function classNulls(cls: ts.ClassLikeDeclaration, states: ValueStates): ReadonlyMap<string, Nulls> {
	let cache = nullTables.get(states);
	if (!cache) nullTables.set(states, (cache = new Map()));
	const known = cache.get(cls);
	if (known) return known;
	const out = new Map<string, Nulls>();
	const noted = states.nullFields(cls),
		nil = states.nullFieldsTyped(cls);
	for (const n of noted) out.set(n, nil.has(n) ? 'noted+nil' : 'noted');
	for (const n of nil) if (!noted.has(n)) out.set(n, 'nil');
	cache.set(cls, out);
	return out;
}

function declaresNulls(cls: ts.ClassLikeDeclaration, states: ValueStates): boolean {
	const b = states.backend;
	if (!states.nullFields(cls).size) return false;
	for (let base = programBase(cls, b.checker); base; base = programBase(base, b.checker)) if (states.nullFields(base).size) return false;
	return true;
}

/**
 * A read or write of a field its class's plan notes the null of. It reads the table the plan takes its null states
 * from, without making the plan: a read site may come before the backend tables a key plan asks (`ShapeFacts`) are full.
 */
export function notedField(states: ValueStates, e: ts.Expression, chained = false): boolean {
	if (!ts.isPropertyAccessExpression(e) || (e.questionDotToken && !chained) || e.expression.kind === ts.SyntaxKind.SuperKeyword) return false;
	const d = states.backend.checker.getSymbolAtLocation(e.name)?.valueDeclaration;
	const cls = d && (ts.isPropertyDeclaration(d) ? d.parent : ts.isParameter(d) && ts.isParameterPropertyDeclaration(d, d.parent) ? d.parent.parent : null);
	return !!cls && ts.isClassLike(cls) && notesNull(classNulls(cls, states).get(e.name.text));
}

/** The names of a plan's fields whose null state passes `test`. */
export function nullNames(plan: ShapePlan | null, test: (n: Nulls) => boolean): Set<string> {
	return new Set(plan ? [...plan.fieldNulls].filter(([, n]) => test(n)).map(([name]) => name) : []);
}

/** A key of a plan, by name. */
export function keyOf(plan: ShapePlan, name: string): KeyState | undefined {
	return plan.keys.find((k) => k.name === name);
}

/** A class the class path writes with its members by name, its hierarchy rooted in none but core's: no error, component, service, mixin or native subclass. */
export function keyedClass(cls: ts.ClassLikeDeclaration, states: ValueStates, facts: ShapeFacts): boolean {
	const b = states.backend;
	for (let c: ts.ClassLikeDeclaration | undefined = cls; c; c = programBase(c, b.checker)) {
		if (!ts.isClassDeclaration(c) || !c.name || !facts.byName(c)) return false;
		if (extendsAny(c) && !programBase(c, b.checker) && !facts.kitBased(c)) return false;
	}
	return true;
}

/** Whether the program class at the root of the class's program hierarchy keeps what script adds to its objects. */
export function rootKeepsExpando(cls: ts.ClassLikeDeclaration, states: ValueStates, facts: ShapeFacts): boolean {
	if (states.backend.library) return false;
	const root = rootOf(cls, states);
	return !extendsAny(root) && facts.expando(root);
}

const extendsAny = (c: ts.ClassLikeDeclaration) => !!c.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword);

function classKeysOf(cls: ts.ClassLikeDeclaration, states: ValueStates, facts: ShapeFacts): ClassKeysOf | null {
	let cache = ownKeys.get(states);
	if (!cache) ownKeys.set(states, (cache = new Map()));
	if (cache.has(cls)) return cache.get(cls)!;
	cache.set(cls, null);
	const b = states.backend,
		file = cls.getSourceFile();
	if (b.lenient || b.library || file.isDeclarationFile || b.pluginFiles.has(file.fileName) || !keyedClass(cls, states, facts)) return null;
	const plan = classKeyPlan(cls, facts.defines);
	const ctor = cls.members.find(ts.isConstructorDeclaration);
	const decls = new Map<string, ts.PropertyDeclaration | ts.ParameterDeclaration | ts.PropertySignature>();
	for (const p of ctor?.parameters ?? []) if (ts.isParameterPropertyDeclaration(p, ctor!) && ts.isIdentifier(p.name)) decls.set(p.name.text, p);
	for (const m of cls.members) if (ts.isPropertyDeclaration(m) && ts.isIdentifier(m.name) && !hasStatic(m) && !decls.has(m.name.text)) decls.set(m.name.text, m);
	const nulls = classNulls(cls, states);
	const deleted = deletedFields(states);
	const forms = states.forms();
	// `kitHeld` spells field types on the way: it is asked only of the fields that may be flagged.
	const held = new Map(plan.written.map((m) => [m, facts.kitHeld(cls, m)]));
	const kitHeld = (d: ts.PropertyDeclaration) => held.get(d) ?? facts.kitHeld(cls, d);
	const implemented = implementedOptionalMembers(cls, b.checker).map((m) => m.name.text);
	for (const m of implementedOptionalMembers(cls, b.checker)) decls.set(m.name.text, m);
	const keys = [...plan.order, ...implemented].map((name): KeyState => {
		const d = decls.get(name)!;
		const form = forms.formOfSlot(d);
		// A field core holds is listed where the walk would have it written, never flagged.
		const presence = plan.always.has(name) ? 'always' : plan.sure.has(name) || (ts.isPropertyDeclaration(d) && held.get(d)) ? 'sure' : 'written';
		const deletes = ts.isPropertyDeclaration(d) && deleted.has(d) && form.undefined && !kitHeld(d);
		return { name, form, presence, deleted: deletes, nulls: nulls.get(name) ?? 'none' };
	});
	const flags = (n: string) => keys.some((k) => k.name === n && (k.presence === 'written' || k.deleted));
	const flagged = new Set([...plan.written.map((m) => m.name.getText()), ...cls.members.flatMap((m) => (ts.isPropertyDeclaration(m) && ts.isIdentifier(m.name) ? [m.name.text] : [])), ...implemented].filter(flags));
	let depth = 0;
	for (let x = programBase(cls, b.checker); x; x = programBase(x, b.checker)) depth++;
	const own = { keys, depth, walked: plan.walked, flagged };
	cache.set(cls, own);
	return own;
}

/** The key state a class hierarchy shares, kept by its program root: from the plans of its classes that have one. */
function shapeHierarchy(root: ts.ClassLikeDeclaration, states: ValueStates, facts: ShapeFacts): Pick<ShapePlan, 'ordered' | 'gated' | 'noted' | 'expando'> {
	let cache = hierarchies.get(states);
	if (!cache) hierarchies.set(states, (cache = new Map()));
	const known = cache.get(root);
	if (known) return known;
	const members = [root, ...classesOf(states).filter((c) => c !== root && rootOf(c, states) === root)].flatMap((c) => classKeysOf(c, states, facts) ?? []);
	const expando = !!classKeysOf(root, states, facts) && rootKeepsExpando(root, states, facts);
	const ordered = members.some((m) => m.flagged.size > 0 || (expando && m.depth > 0 && m.keys.length > 0));
	const gated = ordered && members.some((m) => m.depth > 0 && m.keys.some((k) => k.presence !== 'written'));
	const h = { ordered, gated, expando: ordered && expando, noted: ordered ? (expando ? ('keys' as const) : ('order' as const)) : null };
	cache.set(root, h);
	return h;
}

function rootOf(cls: ts.ClassLikeDeclaration, states: ValueStates): ts.ClassLikeDeclaration {
	let r = cls;
	for (let b = programBase(r, states.backend.checker); b; b = programBase(b, states.backend.checker)) r = b;
	return r;
}

function classesOf(states: ValueStates): ts.ClassLikeDeclaration[] {
	let list = classLists.get(states);
	if (list) return list;
	classLists.set(states, (list = []));
	const visit = (n: ts.Node) => {
		if (ts.isClassLike(n)) list!.push(n);
		ts.forEachChild(n, visit);
	};
	for (const f of states.backend.sourceFiles) if (!f.isDeclarationFile) visit(f);
	return list;
}

/** The fields some code deletes (`delete o.field`). */
function deletedFields(states: ValueStates): Set<ts.Declaration> {
	let out = deletions.get(states);
	if (out) return out;
	deletions.set(states, (out = new Set()));
	const checker = states.backend.checker;
	const visit = (n: ts.Node): void => {
		if (ts.isDeleteExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
			const d = checker.getSymbolAtLocation(n.expression.name)?.valueDeclaration;
			if (d) out!.add(d);
		}
		ts.forEachChild(n, visit);
	};
	for (const f of states.backend.sourceFiles) if (!f.isDeclarationFile) visit(f);
	return out;
}

/**
 * An object literal's key plan: its keys in the order JavaScript makes them (a spread's keys, then new ones; an
 * overwritten key keeps its place and takes the later value), each in the state its value's form gives.
 */
export function shapePlanOfLiteral(e: ts.ObjectLiteralExpression, states: ValueStates): ShapePlan {
	let byLiteral = literalPlans.get(states);
	if (!byLiteral) literalPlans.set(states, (byLiteral = new Map()));
	let plan = byLiteral.get(e);
	if (!plan) byLiteral.set(e, (plan = literalPlan(e, states)));
	return plan;
}

function literalPlan(e: ts.ObjectLiteralExpression, states: ValueStates): ShapePlan {
	const checker = states.backend.checker,
		forms = states.forms();
	const keys = new Map<string, KeyState>();
	const nulls = (form: Form | null): Nulls => (form && (form.null || form.foreign) ? 'noted' : 'none');
	const put = (k: KeyState) => {
		const before = keys.get(k.name);
		// A spread object may lack an optional key, which leaves the earlier value.
		keys.set(k.name, before && k.presence === 'maybe' ? { ...k, presence: before.presence } : k);
	};
	let spread = false;
	for (const p of e.properties) {
		if (ts.isSpreadAssignment(p)) {
			spread = true;
			for (const s of checker.getTypeAtLocation(p.expression).getProperties()) {
				const form = s.valueDeclaration ? forms.formOfSlot(s.valueDeclaration) : null;
				put({ name: s.name, form, presence: s.flags & ts.SymbolFlags.Optional ? 'maybe' : 'always', deleted: false, nulls: nulls(form) });
			}
			continue;
		}
		if (!p.name) continue;
		const name = literalKey(p.name, checker) ?? p.name.getText();
		const form = ts.isPropertyAssignment(p) ? forms.formOf(p.initializer) : ts.isShorthandPropertyAssignment(p) ? forms.formOf(p.name) : null;
		const accessor = ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) ? { get: ts.isGetAccessorDeclaration(p) || !!keys.get(name)?.accessor?.get, set: ts.isSetAccessorDeclaration(p) || !!keys.get(name)?.accessor?.set } : undefined;
		put({ name, form, presence: 'always', deleted: false, nulls: nulls(form), ...(accessor ? { accessor } : {}) });
	}
	const order = jsKeyOrder([...keys.keys()]);
	return { kind: 'literal', keyed: true, keys: order.map((n) => keys.get(n)!), depth: 0, ordered: false, gated: false, noted: null, expando: false, expandoAt: null, extra: false, spread, walked: new Map(), flagged: new Set(), fieldNulls: new Map(), declaresNulls: false };
}

/**
 * A class's own instance keys and the order its constructor makes them (Node's, for one level of a hierarchy: a subclass's
 * keys follow everything its base's constructor made).
 * - `always`: keys once the class's level of the constructor starts: parameter properties and initialized fields, or every
 *   declared field where the app's configuration defines class fields (`useDefineForClassFields`).
 * - `sure`: fields without an initializer the constructor assigns on every path before anything else can run (`walked`).
 * - `written`: the others, each a key at its first write, undefined too.
 * - `order`: `always` (parameter properties first), then the fields in the order the walk first writes them, then the rest
 *   as declared. A key made out of this order (a `written` field's first write anywhere but `walked`) is noted as it runs.
 * - `walked`: the constructor's `this.f = v` writes up to the first statement that could run other code with `this` (a base
 *   class's constructor may have let `this` out, so there any call ends the walk too); `first`: the path's first write of `f`.
 */
export interface ClassKeyPlan {
	order: string[];
	always: Set<string>;
	sure: Set<string>;
	written: ts.PropertyDeclaration[];
	walked: Map<ts.Node, { field: string; first: boolean }>;
}

export function classKeyPlan(cls: ts.ClassLikeDeclaration, defines: boolean): ClassKeyPlan {
	const always = new Set<string>(),
		written: ts.PropertyDeclaration[] = [],
		order: string[] = [];
	const sure = new Set<string>(),
		walked = new Map<ts.Node, { field: string; first: boolean }>();
	const ctor = cls.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body);
	for (const p of ctor?.parameters ?? [])
		if (ts.isParameterPropertyDeclaration(p, ctor!) && ts.isIdentifier(p.name)) {
			always.add(p.name.text);
			order.push(p.name.text);
		}
	const fields = new Map<string, ts.PropertyDeclaration>();
	for (const m of cls.members) {
		if (!ts.isPropertyDeclaration(m) || hasStatic(m) || !ts.isIdentifier(m.name)) continue;
		if (ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.DeclareKeyword || x.kind === ts.SyntaxKind.AbstractKeyword)) continue;
		if (always.has(m.name.text)) continue;
		if (defines || m.initializer) {
			always.add(m.name.text);
			order.push(m.name.text);
		} else fields.set(m.name.text, m);
	}
	const based = !!cls.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
	const stmts = ctor ? [...ctor.body!.statements] : [];
	const superAt = stmts.findIndex((s) => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) && s.expression.expression.kind === ts.SyntaxKind.SuperKeyword);
	// A field holding a function that uses `this` (`onTap = () => this.x = 1`) lets it out when read; any other initializer
	// using it lets it out at once.
	const holdsThis = new Set<string>();
	let initializerEscapes = false;
	for (const m of cls.members) {
		if (!ts.isPropertyDeclaration(m) || hasStatic(m) || !m.initializer) continue;
		const init = ts.skipOuterExpressions(m.initializer);
		if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && ts.isIdentifier(m.name) && !(based && runsCode(init))) {
			if (containsThis(init) || ts.isFunctionExpression(init)) holdsThis.add(m.name.text);
		} else if (containsThis(m.initializer) || (based && runsCode(m.initializer))) initializerEscapes = true;
	}
	if (fields.size && ctor && (!based || superAt >= 0) && !initializerEscapes) {
		const plain = new Set<string>();
		for (const m of cls.members) if (ts.isPropertyDeclaration(m) && !hasStatic(m) && ts.isIdentifier(m.name)) plain.add(m.name.text);
		for (const p of ctor.parameters) if (ts.isIdentifier(p.name) && ts.getModifiers(p)?.length) plain.add(p.name.text);
		const isThis = (n: ts.Node) => n.kind === ts.SyntaxKind.ThisKeyword;
		// Whether `n` may make a key: `this` used other than to read a field or write one that is a key already, or (below a
		// base) any call.
		const escapes = (n: ts.Node): boolean => {
			let escaped = false;
			const visit = (x: ts.Node) => {
				if (escaped) return;
				if (ts.isFunctionLike(x) || ts.isClassLike(x)) {
					if (containsThis(x)) escaped = true;
					return;
				}
				if (based && runsCode(x, false)) {
					escaped = true;
					return;
				}
				if (ts.isPropertyAccessExpression(x) && isThis(x.expression)) {
					const p = ts.walkUpParenthesizedExpressions(x.parent);
					const written = (ts.isBinaryExpression(p) && p.left === ts.skipOuterExpressions(x) && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) || ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p) || ts.isDeleteExpression(p);
					if (!ts.isIdentifier(x.name) || !plain.has(x.name.text) || holdsThis.has(x.name.text) || (ts.isCallExpression(p) && p.expression === x) || (written && fields.has(x.name.text))) escaped = true;
					return;
				}
				if (isThis(x) || x.kind === ts.SyntaxKind.SuperKeyword) {
					escaped = true;
					return;
				}
				ts.forEachChild(x, visit);
			};
			visit(n);
			return escaped;
		};
		type State = { assigned: Set<string>; firsts: string[]; done: boolean };
		const all = () => new Set(fields.keys());
		// Each path's first writes must run in `order`: a branch that writes them otherwise ends the walk before its `if`.
		const inOrder = (firsts: string[]) => firsts.every((f, k) => k === 0 || order.indexOf(firsts[k - 1]) < order.indexOf(f));
		const walk = (list: readonly ts.Statement[], s: State): State => {
			for (const st of list) {
				if (s.done) return s;
				if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
					const left = ts.skipOuterExpressions(st.expression.left);
					const f = ts.isPropertyAccessExpression(left) && isThis(left.expression) && ts.isIdentifier(left.name) && fields.has(left.name.text) ? left.name.text : null;
					if (f !== null) {
						if (escapes(st.expression.right)) return { ...s, done: true };
						const first = !s.assigned.has(f) && !s.firsts.includes(f);
						walked.set(st.expression, { field: f, first });
						if (!order.includes(f)) order.push(f);
						s = { assigned: new Set([...s.assigned, f]), firsts: first ? [...s.firsts, f] : s.firsts, done: false };
						continue;
					}
				}
				if (ts.isIfStatement(st)) {
					if (escapes(st.expression)) return { ...s, done: true };
					const before = { order: order.length, walked: new Map(walked) };
					const branch = (b: ts.Statement | undefined) => (b ? walk(ts.isBlock(b) ? b.statements : [b], { assigned: new Set(s.assigned), firsts: [...s.firsts], done: false }) : { assigned: new Set(s.assigned), firsts: [...s.firsts], done: false });
					const a = branch(st.thenStatement),
						b = branch(st.elseStatement);
					if (!inOrder(a.firsts) || !inOrder(b.firsts)) {
						order.length = before.order;
						walked.clear();
						for (const [n, w] of before.walked) walked.set(n, w);
						return { ...s, done: true };
					}
					const ends = (x: State, br: ts.Statement | undefined) => !!br && !x.done && alwaysThrows(br);
					const left = ends(a, st.thenStatement) ? all() : a.assigned,
						right = ends(b, st.elseStatement) ? all() : b.assigned;
					s = { assigned: new Set([...left].filter((f) => right.has(f))), firsts: [...a.firsts, ...b.firsts.filter((f) => !a.firsts.includes(f))].sort((x, y) => order.indexOf(x) - order.indexOf(y)), done: a.done || b.done };
					continue;
				}
				if (ts.isBlock(st)) {
					s = walk(st.statements, s);
					continue;
				}
				if (ts.isThrowStatement(st)) return { ...s, assigned: all(), done: true };
				// Any other statement that can't make a key or leave the constructor (a loop filling an array field) changes nothing.
				if (!escapes(st) && !mayLeave(st)) continue;
				return { ...s, done: true };
			}
			return s;
		};
		const end = walk(stmts.slice(superAt + 1), { assigned: new Set(), firsts: [], done: false });
		for (const f of end.assigned) if (fields.has(f)) sure.add(f);
	}
	for (const [name, m] of fields) {
		if (!order.includes(name)) order.push(name);
		if (!sure.has(name)) written.push(m);
	}
	return { order, always, sure, written, walked };
}

/** Whether a statement may end its function early (`return`, `throw`), outside the functions it declares. */
function mayLeave(st: ts.Statement): boolean {
	let found = false;
	const visit = (x: ts.Node) => {
		if (found || ts.isFunctionLike(x) || ts.isClassLike(x)) return;
		if (ts.isReturnStatement(x) || ts.isThrowStatement(x)) {
			found = true;
			return;
		}
		ts.forEachChild(x, visit);
	};
	visit(st);
	return found;
}

/** Whether evaluating `n` may run code beyond reading values: a call, `new`, a tagged template, `await`, `yield` or iteration. */
function runsCode(n: ts.Node, deep = true): boolean {
	const at = (x: ts.Node) => ts.isCallExpression(x) || ts.isNewExpression(x) || ts.isTaggedTemplateExpression(x) || ts.isAwaitExpression(x) || ts.isYieldExpression(x) || ts.isForOfStatement(x) || ts.isSpreadElement(x) || ts.isArrayBindingPattern(x);
	if (!deep) return at(n);
	let found = false;
	const visit = (x: ts.Node) => {
		if (found || ts.isFunctionLike(x) || ts.isClassLike(x)) return;
		if (at(x)) {
			found = true;
			return;
		}
		ts.forEachChild(x, visit);
	};
	visit(n);
	return found;
}

/** Whether spreading elements of `from` into an array of `to` requires elementwise mapping (untyped source or distinct structural shapes). */
export function spreadElementNeedsMap(from: string, to: string, isShape: (name: string) => boolean, mapUntyped: boolean): boolean {
	if (from === to) return false;
	if ((mapUntyped || !isUntyped(spelledType(to))) && isUntyped(spelledType(from))) return true;
	return !isUntyped(spelledType(to)) && isShape(to.replace(/\?$/, '')) && isShape(from.replace(/\?$/, ''));
}

/** Own properties of a spread expression's non-nullable type, keyed by emitted member name. */
export function spreadProperties(spread: ts.Type, checker: ts.TypeChecker): Map<string, ts.Symbol> {
	return new Map(
		checker
			.getNonNullableType(spread)
			.getProperties()
			.map((x) => [programSymbolKey(x, checker)?.member ?? x.name, x]),
	);
}

export type FastJsonFieldKind = 'number' | 'string' | 'bool' | 'opt-number' | 'opt-string' | 'opt-bool' | 'num-array' | 'str-array' | 'any';

export interface FastJsonFieldPlan {
	name: string;
	member: string;
	keyLit: string;
	kind: FastJsonFieldKind;
}

/** Shared plan for direct `JSJSONFastSerializable` field emission on Swift and Kotlin object shapes. */
export function fastJsonPlan<F extends { name: string; member?: string }>(fields: readonly F[], heldTypeOf: (f: F) => string, boolType: 'Bool' | 'Boolean'): { guaranteedFirst: boolean; needsMark: boolean; items: FastJsonFieldPlan[] } {
	const classify = (held: string): FastJsonFieldKind => {
		const opt = held.endsWith('?');
		const base = held.replace(/[?!]$/, '');
		if (!opt && held === 'Double') return 'number';
		if (!opt && held === 'String') return 'string';
		if (!opt && held === boolType) return 'bool';
		if (opt && base === 'Double') return 'opt-number';
		if (opt && base === 'String') return 'opt-string';
		if (opt && base === boolType) return 'opt-bool';
		if (base === 'JSArray<Double>') return 'num-array';
		if (base === 'JSArray<String>') return 'str-array';
		return 'any';
	};
	const items: FastJsonFieldPlan[] = fields.map((f) => ({
		name: f.name,
		member: memberOf(f),
		keyLit: JSON.stringify(f.name),
		kind: classify(heldTypeOf(f)),
	}));
	const guaranteedFirst = items.length > 0 && (items[0].kind === 'number' || items[0].kind === 'string' || items[0].kind === 'bool');
	const needsMark = items.some((it) => it.kind === 'num-array' || it.kind === 'str-array' || it.kind === 'any');
	return { guaranteedFirst, needsMark, items };
}

/** Renders the ordered statements of `jsWriteJSONFast` from a `fastJsonPlan`, keeping control flow shared across Swift and Kotlin. */
export function renderFastJsonSteps(
	plan: ReturnType<typeof fastJsonPlan>,
	ops: {
		open: string[];
		openDynamic: string[];
		markInit: string;
		close: string;
		staticPrefix: (item: FastJsonFieldPlan, idx: number) => string;
		dynamicPrefix: (item: FastJsonFieldPlan) => string;
		emitItem: (item: FastJsonFieldPlan, prefix: string, dynamic: boolean, markDone: string) => string;
	},
): string[] {
	if (plan.guaranteedFirst) {
		return [...ops.open, ...plan.items.map((item, idx) => ops.emitItem(item, ops.staticPrefix(item, idx), false, '')), ops.close];
	}
	return [...ops.open, ...ops.openDynamic, ...(plan.needsMark ? [ops.markInit] : []), ...plan.items.map((item) => ops.emitItem(item, ops.dynamicPrefix(item), true, '; __first = false')), ops.close];
}
