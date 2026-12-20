// Placement and coercion in Kotlin: a value put into a slot, nullish reads, conditions.
import { heldLoss } from '../semantics/losses.ts';
import ts from 'typescript';
import type { NulledRead } from '../semantics/states/value-states.ts';
import { anyArguments, branch, cast, functionTypeParts, ident, isDeclarationName, isFunctionType, isNullable, isThisParameter, kotlinString, lambda, negated, nullishType, optionalType, returnsNull, slotFunctionParts, wrapsWhole, RT, adaptOf } from './syntax.ts';
import { substitutedExpr } from '../semantics/lang.ts';
import type { Translator } from './translator.ts';
import { buildDefaultedBranches, conditionCell, formatLiteralParamDefault, nullishSlotTypeOf, planDefaultedCall } from '../semantics/placement.ts';
import type { ConditionCell } from '../semantics/placement.ts';
import { isFunctionHeld, notedField, spelledOptional } from '../semantics/shapes.ts';
import { keepsIdentity } from '../semantics/conversion.ts';
import { hasEnclosingTypeParameter, thisNodes, isWriteTarget, notIterable } from '../semantics/ast.ts';
import { isUntypedFunctionCoalesce, isUntypedFunctionElementRead, takesReceiver } from '../semantics/lang.ts';
import { observers } from '../semantics/observers.ts';
import { isLibGlobal } from '../semantics/globals.ts';
import { heldOf, isKit, isNamed, isUntyped, iterableSlotMatch, spelledType } from '../semantics/types.ts';
import { symbolPresenceDefault } from '../semantics/spelled.ts';

export const placementMethods = {
	/** An untyped value into `JSNullish<into>`: its present value converted as an untyped value into `into` is (a TypeError where it isn't one). */
	nullishOfAny(this: Translator, code: string, into: string): string {
		return `JSNullish.ofAny<${into}>(${code}) { ${this.fromAny('it', into)} }`;
	},

	/**
	 * A function value taking or giving `JSNullish` placed untyped: script calls it with values as it holds them and reads
	 * its result so, which the function's own Kotlin type can't take or give.
	 */
	nullishFunction(this: Translator, e: ts.Expression): string | null {
		const from = this.typeOf(e);
		const f = from.includes('JSNullish<') ? functionTypeParts(from.replace(/^\((.*)\)\?$/, '$1')) : null;
		const sig = this.checker.getTypeAtLocation(e).getNonNullableType().getCallSignatures()[0]?.getDeclaration();
		// A declared function named is held untyped by `untypedFunction`, whose results `jsCall` reads as script holds them.
		if (!f || !sig || ts.isJSDocSignature(sig) || ts.isFunctionDeclaration(sig) || ts.isMethodDeclaration(sig) || sig.parameters.some((p) => p.dotDotDotToken || isThisParameter(p))) return null;
		const names = f.params.map((_, k) => this.marks.pureCode(`__n${k}`));
		const call = `__f(${f.params.map((p, k) => this.fromAny(names[k], p)).join(', ')})`;
		const adapter = `{ ${names.map((n) => `${n}: Any?`).join(', ')}${names.length ? ' ' : ''}-> ${f.ret === 'Unit' ? `${call}; Unit` : `${RT.jsBox}(${call})`} }`;
		const code = this.expr(e);
		const nullable = /^\(.*\)\?$/.test(from) || this.marks.isNullableCode(code);
		return `${code}${nullable ? '?' : ''}.let { __f -> ${adapter} }`;
	},

	/** The inner Kotlin type of a `JSNullish<T>` property read (`T` as the class field declared it, before expression-level element widening). */
	// nullishFieldInner is installed from semantics/lowering-methods.ts

	/** A `nullishHeld` variable's, parameter's or function result's `JSNullish<T>`. */
	nullishSlotType(this: Translator, d: ts.Declaration): string {
		return nullishSlotTypeOf(d, (n) => this.typeOf(n), nullishType, (p) => this.paramType(p), (fn) => this.returnTypeOf(fn));
	},

	/* nullishCode is installed from semantics/lowering-methods.ts */

	/** `nullableEntry`'s read: `jsNulledEntry` of the Map value `code` reads, `jsNulledElement` of the element, the field by its key, or a static by its written flag. */
	nulledEntry(this: Translator, read: NulledRead, code: () => string): string | null {
		if (read.kind === 'static') {
			const cls = this.expr(read.read.expression);
			return `(if (${cls}.${read.flag}) ${RT.jsNulled}(${cls}.${ident(read.name)}) else null)`;
		}
		if (read.kind === 'field') {
			const base = read.read.expression;
			if (this.isAny(base) || (!ts.isOptionalChain(read.read) && (this.typeOf(base).endsWith('?') || this.states.heldOptional(base)))) return `${ts.isOptionalChain(read.read) ? RT.jsGetIfPresent : RT.jsGet}(${this.expr(base)}, ${kotlinString(read.name)})`;
			return `${this.expr(base)}${ts.isOptionalChain(read.read) ? '?.' : '.'}${RT.jsGet}(${kotlinString(read.name)})`;
		}
		if (read.kind === 'element') return `${RT.jsNulledElement}(${this.expr(read.read.expression)}, ${this.toNumber(read.read.argumentExpression)})`;
		const entry = this.marks.markOf(code());
		return entry?.op === 'entry' ? `${RT.jsNulledEntry}(${entry.of.code}, ${entry.key.code})` : null;
	},

	/** `nullishShapeField`'s field: one of a shape or interface object class whose Kotlin type is nullable and not a function. */
	optionalShapeField(this: Translator, e: ts.PropertyAccessExpression): string | null {
		const held = this.typeOf(e.expression).replace(/[?!]$/, '');
		const shape = this.shapes.named(held);
		if (!shape) {
			// An interface's object class, whose fields are its property signatures.
			const d = this.checker.getSymbolAtLocation(e.name)?.valueDeclaration;
			if (!d || !ts.isPropertySignature(d) || !ts.isInterfaceDeclaration(d.parent) || this.topName(d.parent, d.parent.name.text) !== held) return null;
			const t = this.typeOf(d);
			const h = heldOf(spelledType(t));
			return (d.questionToken || spelledOptional(h)) && h !== 'any' && !isFunctionHeld(h) ? e.name.text : null;
		}
		const f = shape.fields.find((x) => x.name === e.name.text);
		return f && heldOf(spelledType(f.type)) === 'optional' && !shape.fields.some((x) => x.symbol || x.accessor) ? f.name : null;
	},

	/**
	 * A default's object literal, which the checker types by its pattern (`{ a, b } = { a: 1, b: 2 }` as `{ a: any; b: any }`):
	 * made as the type of `holder` (the parameter or binding element), `t`; null for any other default.
	 */
	patternDefault(this: Translator, init: ts.Expression, holder: ts.ParameterDeclaration | ts.BindingElement, t: string): string | null {
		const literal = ts.skipOuterExpressions(init);
		const want = t.replace(/\?$/, '');
		const contextual = ts.isObjectLiteralExpression(literal) && !ts.isIdentifier(holder.name) ? this.checker.getContextualType(literal) : undefined;
		if (!contextual) return null;
		const declared = this.checker.getNonNullableType(this.checker.getTypeAtLocation(holder));
		const spelled = (t: ts.Type, at: ts.Node) => this.shapes.question(() => this.type(t, at).replace(/\?$/, ''));
		if (spelled(this.checker.getNonNullableType(contextual), literal) === want) return null;
		return spelled(declared, holder) === want ? this.object(literal as ts.ObjectLiteralExpression, declared) : null;
	},

	coerceTyped(this: Translator, e: ts.Expression, target: string): string {
		if (isUntyped(spelledType(target)) && ts.isPropertyAccessExpression(e) && (notedField(this.states, e) || this.absentKeyField(e)) && !isWriteTarget(e)) {
			if (this.isAny(e.expression) || this.typeOf(e.expression).endsWith('?') || this.states.heldOptional(e.expression)) return `${ts.isOptionalChain(e) ? RT.jsGetIfPresent : RT.jsGet}(${this.expr(e.expression)}, ${kotlinString(e.name.text)})`;
			return `${this.expr(e.expression)}.jsGet(${kotlinString(e.name.text)})`;
		}
		// An erased assertion where the place takes undefined: the value as it is, or the nullable it may be.
		const assertion = this.assertedUntyped(e);
		if (assertion && isUntyped(spelledType(target)) && this.isAny(assertion.expression)) return this.expr(assertion.expression);
		if (assertion && isNullable(target) && target === optionalType(this.typeOf(assertion))) return this.assertedOptional(assertion);
		// `view && view.describe()` where the place takes undefined and the object may be missing: undefined then.
		const bare = ts.skipOuterExpressions(e, ts.OuterExpressionKinds.Parentheses);
		// `x!` asserts nothing at run time: where the slot takes null or undefined (`this._next(value!)`, `ref = null!`), the value as it is.
		if (!this.library && ts.isNonNullExpression(bare) && isNullable(target) && !this.subst.has(e) && !this.subst.has(bare)) return this.coerce(bare.expression, target);
		if (!this.library && (isUntyped(spelledType(target)) || isNullable(target)) && ts.isBinaryExpression(bare) && bare.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && this.isObjectRef(bare.left) && !isNullable(this.typeOf(bare.left))) {
			const left = this.maybeUndefined(bare.left);
			if (left) return `(if (${RT.jsTruthy}(${left})) ${this.coerce(bare.right, target)} else null)`;
		}
		// A plugin's string, number or boolean where the kit's slot types an array (`valueConverter` returning what it was given):
		// as script passes it, unchecked.
		if (!this.library && this.inPluginFile(e) && /^JSArray<.*>\??$/.test(target) && ['String', 'String?', 'Double', 'Boolean', 'Nothing'].includes(this.typeOf(e))) return this.unchecked(target, this.expr(e));
		// App mode: a string, number or boolean asserted untyped (`<any>1`) where another of them goes: converted as script converts it.
		if (!this.library && ['String', 'Double', 'Boolean'].includes(target) && (ts.isAsExpression(e) || ts.isTypeAssertionExpression(e)) && this.isAny(e)) {
			const inner = this.typeOf(e.expression);
			if (['String', 'Double', 'Boolean'].includes(inner) && inner !== target) return target === 'String' ? this.str(e.expression) : target === 'Double' ? this.toNumber(e.expression) : this.cond(e.expression);
		}
		// `x as never` placed into a concrete target: coerce or convert the underlying value to that target (avoiding `as Nothing`, which throws at runtime).
		if (!this.library && ts.isAsExpression(bare) && bare.type.kind === ts.SyntaxKind.NeverKeyword && target !== 'Nothing') {
			const innerT = this.typeOf(bare.expression);
			if (innerT.replace(/\?$/, '') === target.replace(/\?$/, '') || isUntyped(spelledType(innerT)) || isUntyped(spelledType(target))) return this.coerce(bare.expression, target);
			return this.fromAny(this.coerce(bare.expression, 'Any?'), target);
		}
		// Control-flow narrowed `never` (`Nothing`): Kotlin still types the expression by its declared type, so convert to `target`.
		if (!this.library && this.typeOf(e) === 'Nothing' && target !== 'Nothing' && target !== 'Unit' && !isUntyped(spelledType(target)) && (ts.isIdentifier(bare) || ts.isPropertyAccessExpression(bare) || ts.isElementAccessExpression(bare))) {
			return this.fromAny(this.expr(e), target);
		}
		// App mode: a value of a type parameter Kotlin holds nullable (a field left null, a weak reference's target) where the
		// type parameter goes: as it is, as script passes it.
		const et = this.checker.getTypeAtLocation(e);
		const isTypeParamExpr = !!(et.flags & ts.TypeFlags.TypeParameter) || (et.isUnion() && et.types.some((u) => !!(u.flags & ts.TypeFlags.TypeParameter)));
		if (!this.library && /^[A-Z]\w*$/.test(target) && isTypeParamExpr) {
			const innerExpr = ts.isNonNullExpression(bare) ? bare.expression : bare;
			const weak = ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && ['get', 'deref'].includes(e.expression.name.text) && /^JSWeakRef</.test(this.typeOf(e.expression.expression));
			// A field of the type parameter declared without a value is Kotlin's nullable (`_testView: T`).
			const field = ts.isPropertyAccessExpression(e) ? this.checker.getSymbolAtLocation(e.name)?.valueDeclaration : undefined;
			const unset = !!field && ts.isPropertyDeclaration(field) && !field.initializer && !field.getSourceFile().isDeclarationFile;
			const vdecl = ts.isIdentifier(innerExpr) ? this.resolve(innerExpr)?.valueDeclaration : undefined;
			const unsetLocal = !!vdecl && ts.isVariableDeclaration(vdecl) && !vdecl.initializer && !vdecl.getSourceFile().isDeclarationFile;
			const erasedForOf = !!vdecl && ts.isVariableDeclaration(vdecl) && ts.isVariableDeclarationList(vdecl.parent) && ts.isForOfStatement(vdecl.parent.parent) && ts.isPropertyAccessExpression(vdecl.parent.parent.expression) && this.shapes.named(this.typeOf(vdecl.parent.parent.expression.expression).replace(/\?$/, ''))?.fields.find((f) => f.name === (vdecl.parent.parent as ts.ForOfStatement).expression.getText().split('.').pop())?.type?.includes('Any?');
			if (weak || unset || unsetLocal || erasedForOf || this.declaredTypeOf(innerExpr) === `${target}?` || this.typeOf(innerExpr) === `${target}?`) return this.unchecked(target, this.expr(e));
		}
		// Library mode: undefined as a number is NaN, as JavaScript reads it (`return undefined` of a number method).
		if (target === 'Unit' && (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === 'undefined'))) return 'Unit';
		if (this.library && target === 'Double' && ts.isIdentifier(e) && e.text === 'undefined') {
			heldLoss('nullishLiteral', 'Double.NaN', { node: e });
			return 'Double.NaN';
		}
		if ((this.lenient || this.lenientApp || this.inPluginFile(e)) && ['String', 'Double', 'Boolean'].includes(target) && (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === 'undefined'))) {
			heldLoss('nullishLiteral', this.zero(target)!, { node: e });
			return this.zero(target)!;
		}
		// Lenient code: null where an object type goes (`signal<Person>(null)`), which its checks let through.
		if ((this.lenient || this.lenientApp) && !this.library && !isNullable(target) && (this.isObjectType(target) || (this.lenientApp && isFunctionType(target))) && (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === 'undefined'))) return `${RT.jsUncheckedNull}<${target}>()`;
		if (ts.isNewExpression(e) && !this.subst.has(e) && ts.isIdentifier(e.expression) && ['Map', 'Set'].includes(e.expression.text) && !e.arguments?.length && /^JS(Map|Set)</.test(target.replace(/\?$/, ''))) return `${target.replace(/\?$/, '')}()`;
		if (ts.isArrayLiteralExpression(bare) && !this.subst.has(bare) && !this.subst.has(e) && !bare.elements.length && /^JSArray<.*>$/.test(target.replace(/\?$/, ''))) return `${target.replace(/\?$/, '')}()`;
		// A literal where the slot is an app interface or concrete shape: made as it, whatever the checker's contextual type (an untyped slot,
		// `(m ??= new Map()).set(k, { … })`).
		const literal = ts.skipOuterExpressions(e);
		const targetBase = target.replace(/\?$/, '');
		if (ts.isObjectLiteralExpression(bare) && !this.subst.has(bare) && /^JSRecord<.+>$/.test(targetBase)) {
			return this.object(bare, undefined, targetBase);
		}
		const iface = ts.isObjectLiteralExpression(literal) && !this.subst.has(literal) ? this.appInterfaceList().find((i) => i.name === targetBase) : undefined;
		if (iface && (this.checker.getContextualType(literal)?.flags ?? 0) & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return this.object(literal as ts.ObjectLiteralExpression, iface.type);
		const wantedShape = ts.isObjectLiteralExpression(literal) && !this.subst.has(literal) && /^Object_\w+$/.test(targetBase) ? this.shapes.named(targetBase) : undefined;
		if (wantedShape && (literal as ts.ObjectLiteralExpression).properties.every((p) => ts.isSpreadAssignment(p) || ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && wantedShape.fields.some((f) => f.name === (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : p.name.getText()))))) {
			return this.object(literal as ts.ObjectLiteralExpression, undefined, targetBase);
		}
		while (ts.isParenthesizedExpression(e) && (ts.isArrowFunction(e.expression) || ts.isFunctionExpression(e.expression) || ts.isParenthesizedExpression(e.expression))) e = e.expression;
		if (isNullable(target) || isUntyped(spelledType(target))) {
			let x = e;
			while (ts.isParenthesizedExpression(x)) x = x.expression;
			this.nullOk.add(x);
		}
		// An app function held untyped (a page module's export, which core's Builder calls by name): its arguments read as it types them.
		const fnId = ts.isIdentifier(e) ? e : ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.name) && this.namespaceMember(e) ? e.name : undefined;
		const overloaded = (x: ts.Identifier) => {
			const sym = this.resolve(x);
			return sym?.valueDeclaration && ts.isFunctionDeclaration(sym.valueDeclaration) && !sym.valueDeclaration.body ? sym.declarations?.find((d): d is ts.FunctionDeclaration => ts.isFunctionDeclaration(d) && !!d.body) : undefined;
		};
		if (!this.library && isUntyped(spelledType(target)) && fnId && !(ts.isCallExpression(e.parent) && e.parent.expression === e) && (this.boxStep(this.typeOf(e)).composite === 'function' || overloaded(fnId))) {
			const sym = this.resolve(fnId);
			// An overloaded function is its implementation, whose rest parameter collects the arguments.
			const impl = overloaded(fnId);
			const decl = impl ?? sym?.valueDeclaration;
			if (decl && ts.isFunctionDeclaration(decl) && decl.body && !decl.getSourceFile().isDeclarationFile && !decl.parameters.some((p, k) => (p.dotDotDotToken && !(impl && k === decl.parameters.length - 1)) || isThisParameter(p)) && !this.implicitThis(decl)) {
				const fn = ts.isIdentifier(e) ? this.functionValue(e) : this.namespaceMember(e as ts.PropertyAccessExpression)!;
				// Inside a class with a member of its name, `::f` is the member: the top-level function is called by its package.
				const shadowed = this.appModule && /^::[\w`]+$/.test(fn) && ts.isSourceFile(decl.parent) && this.enclosingMemberNamed(fnId, fn.slice(2));
				return this.untypedFunction(decl, shadowed ? `${this.appModule}.${fn.slice(2)}` : fn.includes('::') ? `(${fn})` : fn, !shadowed);
			}
		}
		if (isUntyped(spelledType(target)) && !isWriteTarget(e)) {
			const adapted = this.untypedFunctionValue(e);
			if (adapted) return adapted;
		}
		if (ts.isConditionalExpression(bare)) {
			const fixed = this.staticTruth(bare.condition);
			if (fixed !== undefined) return this.coerce(fixed ? bare.whenTrue : bare.whenFalse, target);
		}
		// A conditional's branches each placed in a shape slot: a class's object is read into the shape by itself, and
		// neither branch is held untyped on the way. Library mode: a literal of another shape is made as the slot's class,
		// the conditional's type, as Swift makes it.
		if (ts.isConditionalExpression(bare) && this.isShapeType(target.replace(/\?$/, '')) && [bare.whenTrue, bare.whenFalse].some((x) => this.typeOf(x).replace(/\?$/, '') !== target.replace(/\?$/, ''))) {
			const whole = this.checker.getNonNullableType(this.checker.getTypeAtLocation(bare));
			const part = (x: ts.Expression) => {
				const literal = ts.skipOuterExpressions(x);
				const madeAsWhole = (this.library || this.lenient) && ts.isObjectLiteralExpression(literal) && this.typeOf(x).replace(/\?$/, '') !== target.replace(/\?$/, '') && this.type(whole, bare).replace(/\?$/, '') === target.replace(/\?$/, '');
				return madeAsWhole ? this.object(literal, whole) : this.coerce(x, target);
			};
			return `(if (${this.cond(bare.condition)}) ${branch(part(bare.whenTrue))} else ${branch(part(bare.whenFalse))})`;
		}
		// A conditional's branches each placed where a dictionary goes: an object literal is made as the dictionary, not as
		// a class of its own keys, which Kotlin's `if` would give.
		if (ts.isConditionalExpression(bare) && isKit(spelledType(target.replace(/\?$/, '')), 'JSRecord') && [bare.whenTrue, bare.whenFalse].some((x) => this.typeOf(x).replace(/\?$/, '') !== target.replace(/\?$/, ''))) {
			return `(if (${this.cond(bare.condition)}) ${branch(this.coerce(bare.whenTrue, target))} else ${branch(this.coerce(bare.whenFalse, target))})`;
		}
		const resolver = ts.isIdentifier(e) ? this.resolvers.get(this.resolve(e)!) : undefined;
		const source = resolver ? `(${optionalType(resolver.type)}) -> Unit` : this.typeOf(e);
		const heldArr = ts.isIdentifier(bare) ? this.createdArrays.get(this.resolve(bare)!) : undefined;
		// A held array of objects is `Array<T?>`, as Array.create makes it: its elements as the target types them.
		if (heldArr && /^JSArray</.test(target.replace(/\?$/, ''))) return /^\[[L[]/.test(heldArr.desc) && !/\?>\??$/.test(target) ? cast(this.native!.fromJava(this.expr(bare), heldArr.desc), target) : this.native!.fromJava(this.expr(bare), heldArr.desc);
		const structural = this.structuralCopy(e, source, target);
		if (structural) return structural;
		// A tuple (a Kotlin Pair) where an array goes: an array of its elements; a conditional's branches each so.
		// So is one where an untyped value goes in a build compiling packages (a package's `combineLatest([a$, b$])` tests `Array.isArray`), as Swift's.
		const yielded = ts.isYieldExpression(e.parent) && e.parent.expression === e;
		const array = /^JSArray<(.*)>\??$/.exec(target) ?? (!yielded && isUntyped(spelledType(target)) && /^(Pair|Triple)</.test(source) ? [target, 'Any?'] : null);
		if (!this.library && array && ts.isConditionalExpression(e) && [e.whenTrue, e.whenFalse].some((x) => /^(Pair|Triple)</.test(this.typeOf(x)))) {
			return `(if (${this.cond(e.condition)}) ${branch(this.coerce(e.whenTrue, target))} else ${branch(this.coerce(e.whenFalse, target))})`;
		}
		if (!this.library && array && /^(Pair|Triple)</.test(source)) {
			const raw = this.expr(e);
			if (this.marks.markOf(raw)?.op === 'array' || /^jsArrayOf</.test(raw)) return raw;
			const parts = source.startsWith('Triple') ? ['first', 'second', 'third'] : ['first', 'second'];
			const nullable = isNullable(source) || isNullable(this.declaredTypeOf(e) ?? '');
			const converted = `(${raw})${nullable ? '?' : ''}.let { __t -> ${RT.jsArrayOf}<${array[1]}>(${parts.map((p) => `__t.${p}`).join(', ')}) }`;
			return nullable && !isNullable(target) ? this.asserted(converted) : converted;
		}
		// A branch giving nothing where a value or nothing goes (`c ? doInnerSub(v) : buffer.push(v)` as `number | void`): undefined.
		const gives = (x: ts.Expression) => {
			const b = ts.skipParentheses(x);
			return this.typeOf(x) === 'Unit' && !(ts.isIdentifier(b) && b.text === 'undefined') && !ts.isVoidExpression(b);
		};
		if (ts.isConditionalExpression(bare) && isNullable(target) && !isUntyped(spelledType(target)) && [bare.whenTrue, bare.whenFalse].some(gives)) {
			const part = (x: ts.Expression) => (gives(x) ? `kotlin.run { ${this.expr(x)}; null }` : this.coerce(x, target));
			return `(if (${this.cond(bare.condition)}) ${branch(part(bare.whenTrue))} else ${branch(part(bare.whenFalse))})`;
		}
		// Library mode and non-strict apps: each branch where the slot goes, as Kotlin types the `if` by its branches; a nullable
		// string, number or boolean slot (`scale(): number` returning `c ? 2 : null`) takes a missing branch as it is.
		if ((this.library || this.lenientApp) && ts.isConditionalExpression(e) && (isFunctionType(target.replace(/^\((.*)\)\?$/, '$1')) || ['String?', 'Double?', 'Boolean?'].includes(target))) {
			return `(if (${this.cond(e.condition)}) ${branch(this.coerce(e.whenTrue, target))} else ${branch(this.coerce(e.whenFalse, target))})`;
		}
		if (!this.library && ts.isConditionalExpression(bare) && isUntyped(spelledType(target)) && !this.states.nullishHeld(bare)) {
			const symDefault = symbolPresenceDefault(this.checker, bare, (k) => this.propertyKey(k));
			if (symDefault) return `${RT.jsGetSymOr}(${this.coerce(symDefault.target, 'Any?')}, ${symDefault.sym}) { ${this.coerce(symDefault.fallback, 'Any?')} }`;
			return `(if (${this.cond(bare.condition)}) ${branch(this.coerce(bare.whenTrue, target))} else ${branch(this.coerce(bare.whenFalse, target))})`;
		}
		// A choice stored as an optional element, or one with a branch asserting `x!` where the slot takes undefined: each
		// branch as the slot takes it, an assertion's value as it is.
		if (!this.library && ts.isConditionalExpression(bare) && isNullable(target) && ((!isUntyped(spelledType(target)) && [bare.whenTrue, bare.whenFalse].some((x) => ts.isNonNullExpression(ts.skipParentheses(x)))) || this.states.optionalElementValue(bare))) {
			return `(if (${this.cond(bare.condition)}) ${branch(this.coerce(bare.whenTrue, target))} else ${branch(this.coerce(bare.whenFalse, target))})`;
		}
		// App code: a function slot one branch's Kotlin type is not, or a generic function Kotlin holds erased (`c ? identity : op`).
		if (!this.library && ts.isConditionalExpression(bare) && slotFunctionParts(target) && [bare.whenTrue, bare.whenFalse].some((x) => this.typeOf(x) !== target || this.genericFunctionRef(x))) {
			return `(if (${this.cond(bare.condition)}) ${branch(this.coerce(bare.whenTrue, target))} else ${branch(this.coerce(bare.whenFalse, target))})`;
		}
		// Lenient code: `a ?? b` where `b` may be unset itself, read as the type says.
		if (this.lenient && ['String', 'Double', 'Boolean'].includes(target) && ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return this.library ? this.fromAnyCode(this.expr(e), target, true) : this.undefinedAs(this.expr(e), target);
		// Library mode, a package's generic function (`identity`), or a declared function whose Kotlin signature differs from the slot's
		// (`readsArguments`, `this`-parameter, optional/nullability mismatch): adapted.
		const fnDeclRefTarget = ts.isIdentifier(e) ? e : ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.name) && this.namespaceMember(e) ? e.name : undefined;
		const fnDeclRefDecls = fnDeclRefTarget ? this.resolve(fnDeclRefTarget)?.declarations?.filter(ts.isFunctionDeclaration) : undefined;
		const fnDeclRef = fnDeclRefDecls?.find((d) => !!d.body && !d.getSourceFile().isDeclarationFile);
		const overloadedFnRef = !!fnDeclRef && (fnDeclRefDecls?.length ?? 0) > 1;
		const fnRef = this.library || this.genericFunctionRef(e) || overloadedFnRef || (!!fnDeclRef && (this.readsArguments(fnDeclRef) || fnDeclRef.parameters.some(isThisParameter) || this.implicitThis(fnDeclRef) || fnDeclRef.parameters.some((p) => !!p.questionToken || !!p.initializer || !!p.dotDotDotToken || this.states.mayBeNull(p)))) ? this.functionRefAdapter(e, target) : null;
		if (fnRef) return fnRef;
		if (overloadedFnRef && !this.readsArguments(fnDeclRef) && !this.implicitThis(fnDeclRef) && !fnDeclRef.parameters.some(isThisParameter)) {
			const g = functionTypeParts(target.replace(/^\((.*)\)\?$/, '$1'));
			const implParams = fnDeclRef.parameters.map((p) => (p.dotDotDotToken ? this.typeOf(p.name) : this.paramType(p)));
			if (g && implParams.length === g.params.length && implParams.every((p, k) => p === g.params[k]) && this.returnTypeOf(fnDeclRef) === g.ret) return this.functionValue(e);
		}
		// Library mode: a string where core's code declares a number (`toString(eventNames)` of GestureTypes), as script's operators read it.
		if (this.library && target === 'Double' && /^String\??$/.test(this.declaredTypeOf(e) ?? source)) return `${RT.jsToNumber}(${this.expr(e)})`;
		if (!this.library && isNamed(spelledType(source), 'JSMatch', false) && /^JSArray<String\?>\??$/.test(target)) {
			if (ts.isBinaryExpression(bare) && (bare.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || bare.operatorToken.kind === ts.SyntaxKind.BarBarToken) && isNamed(spelledType(this.typeOf(bare.left)), 'JSMatch', false)) {
				return `(${this.expr(bare.left)}?.values ?: ${this.coerce(bare.right, target)})`;
			}
			return `${this.expr(e)}${source.endsWith('?') ? '?' : ''}.values`;
		}
		// Library mode: a match where its type is a list of strings (`RegExpMatchArray` as `string[]`): its values, null where none matched.
		if (this.library && isNamed(spelledType(source), 'JSMatch', false) && /^JSArray<String\??>\??$/.test(target)) {
			const values = cast(`${this.expr(e)}?.values`, optionalType(target));
			return isNullable(target) ? values : this.asserted(values);
		}
		// Lenient code: `a?.b` ends undefined where `a` is, whatever the type says.
		if ((this.lenient || !this.library) && ['String', 'Double', 'Boolean'].includes(target) && source === target && this.optionalChainEnd(e)) return this.undefinedAs(this.expr(e), target);
		// Library mode: `a && b`, `a || b` of operands Kotlin types apart (a nullable field, a string): the value, read as the type says.
		if (this.library && ['String', 'Double', 'Boolean'].includes(target) && ts.isBinaryExpression(e) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind) && source === target && [e.left, e.right].some((x) => (this.declaredTypeOf(x) ?? this.typeOf(x)) !== target)) return this.fromAnyCode(this.expr(e), target, true);
		// Library mode: an array literal of tuples, its elements typed apart from the slot's (`JSArray<Pair<CssProperty, Any?>>`).
		if (this.library && ts.isArrayLiteralExpression(e) && e.elements.length && e.elements.every(ts.isArrayLiteralExpression) && /^JSArray<(Pair|Triple)</.test(target)) {
			const code = this.expr(e);
			const m = this.marks.markOf(code);
			const made = m?.op === 'array' ? m.element : undefined;
			return made && `JSArray<${made}>` !== target.replace(/\?$/, '') ? cast(code, target) : code;
		}
		// Library mode: a call of a function declared `number` that returns undefined (as NaN), where a nullable number goes: null for it.
		if (this.library && target === 'Double?' && source === 'Double' && ts.isCallExpression(e)) {
			const fn = this.checker.getResolvedSignature(e)?.declaration;
			if (fn && (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.body && fn.type?.kind === ts.SyntaxKind.NumberKeyword && returnsNull(fn.body)) {
				// One Kotlin declares nullable gives null itself.
				if (isNullable(this.returnTypeOf(fn))) return this.maybeUndefined(e) ?? this.expr(e);
				return `(${this.expr(e)}).takeUnless { it.isNaN() }`;
			}
		}
		// Library mode: a Java enum's constant where core's code declares a number (its typings' enums are numbers): its ordinal.
		if (this.library && target === 'Double' && source !== 'Double' && this.checker.getTypeAtLocation(e).flags & ts.TypeFlags.EnumLike && this.native?.type(this.checker.getTypeAtLocation(e))) return `(${this.expr(e)}).ordinal.toDouble()`;
		// Library mode: a typed record or array where an untyped one goes (`Record<string, unknown>` set from a `Record<string, string>`).
		if (this.library && /^JS(Record|Array)<Any\?>\??$/.test(target) && /^JS(Record|Array)<.+>\??$/.test(source) && source.replace(/\?$/, '') !== target.replace(/\?$/, '') && source.slice(0, 8) === target.slice(0, 8)) return cast(this.expr(e), target);
		const missing = (this.library || this.inPluginFile(e) || this.lenientApp) && ['String', 'Double', 'Boolean'].includes(target) && source === target ? (this.maybeUndefined(e) ?? (this.declaredTypeOf(e) === `${target}?` ? this.expr(e) : null)) : null;
		if (missing) {
			const untypedArrElem = !this.library && ts.isElementAccessExpression(bare) && (this.declaredTypeOf(bare.expression)?.replace(/\?$/, '') === 'JSArray<Any?>' || this.typeOf(bare.expression).replace(/\?$/, '') === 'JSArray<Any?>');
			return untypedArrElem ? this.fromAny(missing, target) : this.undefinedAs(missing, target);
		}
		if (/^JSRecord<Nothing>\??$/.test(source) && /^JSRecord<(.+)>\??$/.test(target) && !/^JSRecord<Nothing>\??$/.test(target)) {
			return this.unchecked(target, this.expr(e));
		}
		// An iterable where the type names only its iteration: the kit's iterable of it.
		const iterableSlot = iterableSlotMatch(target);
		if (iterableSlot && !/^JS(Async)?(Iterable|Iterator|Generator)</.test(source)) {
			if (ts.isObjectLiteralExpression(bare)) return this.object(bare, undefined, target.replace(/\?$/, ''));
			const fn = iterableSlot[1] ? RT.jsAsyncIterable : RT.jsIterable;
			const toEl = iterableSlot[2];
			const extra = !iterableSlot[1] && isUntyped(spelledType(source)) ? `, ${kotlinString(notIterable(e))}` : '';
			const inner = (v: string) => (!iterableSlot[1] && !isUntyped(spelledType(source)) && ((/^JSArray<(.+)>\??$/.test(source) && source.replace(/^JSArray<(.*)>\??$/, '$1') !== toEl) || (/^JSMap<.+>\??$/.test(source) && toEl === 'Any?')) ? `${fn}<${toEl}>(${v}, ${kotlinString(notIterable(e))})` : `${fn}(${v}${extra})`);
			const code = this.expr(e);
			if ((isNullable(source) || isNullable(this.declaredTypeOf(e) ?? '')) && !isUntyped(spelledType(source))) {
				return isNullable(target) ? `${code}?.let { ${inner('it')} }` : inner(`(${code} ?: ${RT.jsObjectRequired}())`);
			}
			return inner(code);
		}
		if (target.endsWith('?') && !isUntyped(spelledType(target)) && (!source.endsWith('?') || (this.library && isNullable(target) && !isNullable(source)))) {
			if (ts.isConditionalExpression(bare) && target === optionalType(source)) {
				return `(if (${this.cond(bare.condition)}) ${branch(this.coerce(bare.whenTrue, target))} else ${branch(this.coerce(bare.whenFalse, target))})`;
			}
			const maybe = this.maybeUndefined(e);
			if (maybe) {
				const untypedRecRead = !this.library && (ts.isElementAccessExpression(bare) || ts.isPropertyAccessExpression(bare)) && /^JSRecord<Any\?>\??$/.test(this.typeOf(bare.expression));
				if (untypedRecRead) return this.fromAny(maybe, target);
				return source.replace(/\?$/, '') === target.replace(/\?$/, '') ? maybe : this.convert(maybe, optionalType(source), target);
			}
			if ((ts.isIdentifier(bare) || ts.isPropertyAccessExpression(bare)) && target === optionalType(source) && this.declaredTypeOf(bare) === target) {
				this.nullOk.add(bare);
				try {
					return this.expr(bare);
				} finally {
					this.nullOk.delete(bare);
				}
			}
		}
		if (isUntyped(spelledType(target))) {
			const box = this.boxStep(source);
			// Null kept as untyped values hold it, apart from undefined.
			let bare = e;
			while (ts.isParenthesizedExpression(bare)) bare = bare.expression;
			// An erased generic call already returns `Any?`: avoid a pointless `Any? -> T -> Any?` round-trip (e.g. `jsFunctionN` with `JSRecord` params).
			if (!this.library && ts.isCallExpression(bare) && !this.subst.has(bare) && !this.subst.has(e)) {
				const d = this.checker.getResolvedSignature(bare)?.getDeclaration();
				if (d && !ts.isJSDocSignature(d) && !d.getSourceFile().isDeclarationFile && this.pluginFiles.has(d.getSourceFile().fileName) && d.typeParameters?.length && isUntyped(spelledType(this.returnTypeOf(d as ts.SignatureDeclaration)))) {
					return this.call(bare);
				}
			}
			if (!this.library) {
				const rest = this.restCallable(bare);
				if (rest) return rest;
			}
			if (isUntypedFunctionCoalesce(box.composite, bare)) {
				return `${RT.jsNullishCoalesce}(${this.coerce(bare.left, 'Any?')}) { ${this.coerce(bare.right, 'Any?')} }`;
			}
			if (isUntypedFunctionElementRead(box.composite, bare, (x) => this.isAny(x))) {
				return `${bare.questionDotToken ? RT.jsGetIfPresent : RT.jsGet}(${this.expr(bare.expression)}, ${this.propertyKey(bare.argumentExpression)})`;
			}
			// Library mode: a member of an untyped object, kept as it is (whatever class this use's type says it has).
			if (this.library && ts.isPropertyAccessExpression(bare) && !isWriteTarget(bare) && this.isAny(bare.expression) && !this.staticOwnRead(bare) && bare.name.text !== 'prototype' && !(ts.isIdentifier(bare.expression) && (isLibGlobal(this, bare.expression) || this.namesClass(bare.expression))) && !this.isJavaPackage(this.resolve(ts.isPropertyAccessExpression(bare.expression) ? bare.expression.name : bare.expression))) {
				return `${bare.questionDotToken ? RT.jsGetIfPresent : RT.jsGet}(${this.expr(bare.expression)}, ${kotlinString(bare.name.text)})`;
			}
			// Library mode: `a || b` held untyped: either operand as it is.
			if (this.library && ts.isBinaryExpression(bare) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(bare.operatorToken.kind) && !this.isAny(bare)) {
				const v = this.fresh('__v');
				const [l, r] = [this.coerce(bare.left, 'Any?'), branch(this.coerce(bare.right, 'Any?'))];
				return bare.operatorToken.kind === ts.SyntaxKind.BarBarToken ? `kotlin.run { val ${v}: Any? = ${l}; if (${RT.jsTruthy}(${v})) ${v} else ${r} }` : `kotlin.run { val ${v}: Any? = ${l}; if (${RT.jsTruthy}(${v})) ${r} else ${v} }`;
			}
			// A function held untyped taking the receiver it is called with (a property descriptor's `get`, a callback
			// `Array.prototype.some.call` gives a thisArg): a JSMethod, given its receiver.
			if (ts.isFunctionExpression(bare) && takesReceiver(bare)) return this.thisMethod(bare);
			// A function reading `arguments`, held untyped: called as script calls it, with however many arguments.
			if ((ts.isArrowFunction(bare) || ts.isFunctionExpression(bare)) && this.readsArguments(bare)) {
				const ret = this.returnTypeOf(bare);
				const call = `__f(${RT.jsArrayOf}<Any?>(*__a))`;
				return `kotlin.run { val __f = ${this.expr(bare)}; JSMethod { _, __a -> ${ret === 'Unit' ? `${call}; null` : call} } }`;
			}
			// A function of a rest parameter held untyped (`(...args) => {}`): called with however many arguments, the rest packed.
			if ((ts.isArrowFunction(bare) || ts.isFunctionExpression(bare)) && bare.parameters.at(-1)?.dotDotDotToken && !bare.parameters.some((q) => isThisParameter(q) || !ts.isIdentifier(q.name))) {
				const types = bare.parameters.map((q) => this.paramType(q));
				const ret = this.returnTypeOf(bare);
				const n = types.length - 1;
				const lead = types.slice(0, n).map((t, k) => (isUntyped(spelledType(t)) ? this.marks.pureCode(`__a.getOrNull(${k})`) : this.fromAnyCode(this.marks.pureCode(`__a.getOrNull(${k})`), t, true)));
				const call = `__f(${[...lead, `(JSArray<Any?>(__a.drop(${n})) as ${types[n].replace(/\?$/, '')})`].join(', ')})`;
				return `kotlin.run { val __f = ${this.closure(bare, `(${types.join(', ')}) -> ${ret}`)}; JSMethod ${lambda(['_', '__a'], ret === 'Unit' ? `${call}; null` : call)} }`;
			}
			if (bare.kind === ts.SyntaxKind.NullKeyword) return 'jsNull';
			const takesThis = (x: ts.Expression) => ts.isFunctionExpression(x) && x.parameters.some((q) => isThisParameter(q) && !this.voidThis(q));
			// A function held untyped taking the receiver it is called with (a property descriptor's `get`, a callback
			// `Array.prototype.some.call` gives a thisArg): a JSMethod, given its receiver.
			if (ts.isFunctionExpression(bare) && takesReceiver(bare)) return this.thisMethod(bare);
			// App code: a function literal held untyped where a package's function type goes, taking objects the app types as
			// its own shapes: the package passes its own shape classes (ngrx `on`'s reducer gets the action as `Action`), so
			// each argument is read into the literal's.
			const packageSlot = () =>
				!!this.checker
					.getContextualType(bare)
					?.getNonNullableType()
					.getCallSignatures()
					.some((c) => {
						const d = c.getDeclaration();
						return !!d && this.pluginFiles.has(d.getSourceFile().fileName);
					});
			if (!this.library && !this.pluginFiles.has(bare.getSourceFile().fileName) && (ts.isArrowFunction(bare) || ts.isFunctionExpression(bare)) && bare.parameters.length <= 4 && !this.readsArguments(bare) && !bare.parameters.some((q) => q.dotDotDotToken || isThisParameter(q)) && packageSlot()) {
				const types = bare.parameters.map((q) => (ts.isIdentifier(q.name) ? this.paramType(q) : this.typeOf(q.name)));
				if (types.some((t) => this.isShapeType(t.replace(/\?$/, '')))) {
					const ret = this.returnTypeOf(bare);
					const names = types.map((_, k) => this.marks.pureCode(`__u${k}`));
					const call = `__f(${types.map((t, k) => (isUntyped(spelledType(t)) ? names[k] : this.fromAnyCode(names[k], t, true))).join(', ')})`;
					return `kotlin.run { val __f = ${this.closure(bare, `(${types.join(', ')}) -> ${ret}`)}; { ${names.map((n) => `${n}: Any?`).join(', ')} -> ${ret === 'Unit' ? `${call}; Unit` : call} } }`;
				}
			}
			// Library mode and plugins: a function of numbers, strings, booleans, iterables or callbacks held untyped (an options object's `valueChanged`, `dual`'s body), which untyped callers may call with raw JS values or undefined.
			if ((this.library || this.pluginFiles.has(bare.getSourceFile().fileName)) && (ts.isArrowFunction(bare) || (ts.isFunctionExpression(bare) && (this.library || !thisNodes(bare).length))) && !bare.parameters.some((q) => q.dotDotDotToken || isThisParameter(q) || !ts.isIdentifier(q.name))) {
				const types = bare.parameters.map((q) => this.paramType(q));
				if (types.some((t) => ['Double', 'Boolean', 'String'].includes(t) || (!this.library && (/^JSIterable</.test(t.replace(/\?$/, '')) || isFunctionType(t.replace(/^\((.*)\)\?$/, '$1')))))) {
					const ret = this.returnTypeOf(bare);
					const names = types.map((_, k) => this.marks.pureCode(`__u${k}`));
					const call = `__f(${types.map((t, k) => (isUntyped(spelledType(t)) ? names[k] : this.fromAnyCode(names[k], t, true))).join(', ')})`;
					return `kotlin.run { val __f = ${this.closure(bare, `(${types.join(', ')}) -> ${ret}`)}; { ${names.map((n) => `${n}: Any?`).join(', ')} -> ${ret === 'Unit' ? `${call}; Unit` : call} } }`;
				}
			}
			// A function value taking a structural shape or iterable parameter placed untyped (`pipe(fn)`): accept `Any?` and convert via `fromAnyCode`.
			const shapeFn = !this.library && box.composite === 'function' ? functionTypeParts(source.replace(/^\((.*)\)\?$/, '$1')) : null;
			if (shapeFn && shapeFn.params.length <= 5 && shapeFn.params.some((t) => this.isShapeType(t.replace(/\?$/, '')) || /^JSIterable</.test(t.replace(/\?$/, '')))) {
				const names = shapeFn.params.map((_, k) => this.marks.pureCode(`__u${k}`));
				const call = `__f(${shapeFn.params.map((t, k) => (isUntyped(spelledType(t)) ? names[k] : this.fromAnyCode(names[k], t, true))).join(', ')})`;
				const wrapped = `{ ${names.map((n) => `${n}: Any?`).join(', ')} -> ${shapeFn.ret === 'Unit' ? `${call}; null` : call} }`;
				const code = this.expr(e);
				return /^\(.*\)\?$/.test(source) || this.marks.isNullableCode(code) ? this.marks.nullableCode(`${code}?.let { __f -> ${wrapped} }`) : `kotlin.run { val __f = ${code}; ${wrapped} }`;
			}
			if (ts.isConditionalExpression(bare) && ([bare.whenTrue, bare.whenFalse].some((x) => x.kind === ts.SyntaxKind.NullKeyword) || this.states.nullBranches(bare) || (this.library && [bare.whenTrue, bare.whenFalse].some(takesThis)))) {
				return `(if (${this.cond(bare.condition)}) ${branch(this.coerce(bare.whenTrue, 'Any?'))} else ${branch(this.coerce(bare.whenFalse, 'Any?'))})`;
			}
			const maybe = this.maybeUndefined(e);
			if (maybe) return maybe;
			if (box.composite === 'void' && source === 'Unit' && !(ts.isIdentifier(e) && e.text === 'undefined')) return `${RT.jsBox}(${this.expr(e)})`;
			// Library mode: a Java method's object result held untyped (`line = reader.readLine()`): Java's null is script's null.
			if (this.library && ts.isCallExpression(bare) && this.javaObjectResult(bare)) return `(${this.expr(e)} ?: JSNull)`;
			return this.expr(e);
		}
		if (target !== 'Unit' && !isUntyped(spelledType(target)) && source === 'Unit' && ts.isBinaryExpression(bare) && bare.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && isUntyped(spelledType(this.typeOf(bare.left)))) {
			return this.fromAny(this.expr(e), target);
		}
		if (isNullable(target) && !isUntyped(spelledType(target)) && source === 'Unit' && !(bare.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(bare) && bare.text === 'undefined'))) {
			return `kotlin.run { ${this.expr(e)}; null }`;
		}
		if (isUntyped(spelledType(source)) && target !== 'Unit') {
			if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return this.closure(e, target);
			if (e.kind === ts.SyntaxKind.NullKeyword) return 'null';
			// Library mode: a function declaring the `this` it takes (`setFunc(…)`), its Kotlin type taking that first: a JSMethod's receiver.
			const parts = this.library ? functionTypeParts(target.replace(/^\((.*)\)\?$/, '$1')) : null;
			const thisTaking =
				parts &&
				parts.params.length >= 1 &&
				parts.params.length <= 5 &&
				(this.checker
					.getTypeAtLocation(e)
					.getCallSignatures()
					.some((sig) => !!sig.thisParameter) ||
					!!this.checker
						.getContextualType(e)
						?.getCallSignatures()
						.some((sig) => !!sig.thisParameter));
			if (thisTaking) {
				const code = cast(`${RT.jsThisFunction}(__f, ${parts!.params.length})`, target.replace(/^\((.*)\)\?$/, '$1'));
				return `kotlin.run { val __f = ${this.expr(e)}; ${/\)\?$/.test(target) ? `if (${RT.jsIsNullish}(__f)) null else ${code}` : code} }`;
			}
			// Library mode: an untyped value where a string, number or boolean goes is that type's undefined when missing.
			return this.library ? this.fromAnyCode(this.expr(e), target, true) : this.fromAny(this.expr(e), target);
		}
		if ((ts.isArrowFunction(e) || ts.isFunctionExpression(e)) && isFunctionType(target.replace(/^\((.*)\)\?$/, '$1'))) {
			const slot = target.replace(/^\((.*)\)\?$/, '$1');
			// Library mode: a slot of wider parameter types than the literal's (a generic function's, its type parameters erased): the literal, adapted.
			const want = functionTypeParts(slot);
			const declared = functionTypeParts(this.typeOf(e));
			// So is one declaring an array where the slot passes a tuple (`(views: View[])` for `[T, Page]`).
			const tupleAsArray = !!declared && !!want && declared.params.some((p, k) => /^JSArray</.test(p) && /^(Pair|Triple)</.test(want.params[k] ?? ''));
			// So is one passed where the generated kit's signature takes other parameter types (its generics erased) or more of them.
			const kitSlot = this.generatedKit && !!declared && !!want && (declared.params.length < want.params.length || declared.params.some((p, k) => p !== want.params[k]));
			// So is one given to a package's generic function (a package's `map(([a, b]) => …)`), whose Kotlin signature has its type parameters erased.
			const callee = ts.isCallExpression(e.parent) && e.parent.arguments.includes(e) ? this.checker.getResolvedSignature(e.parent)?.getDeclaration() : undefined;
			const packageSlot = !!callee && !ts.isJSDocSignature(callee) && this.pluginFiles.has(callee.getSourceFile().fileName) && !!callee.typeParameters?.length;
			// Its parameters as the closure declares them (`typeTested` ones untyped, a pattern's unset-group strings nullable, lenient `JSArray<Any?>?` params).
			const held = (p: string, q: ts.ParameterDeclaration | undefined) => (q && this.typeTested(q) ? 'Any?' : p === 'String' && q && ts.isIdentifier(q.name) && this.unset.element(q.name) ? 'String?' : !this.library && q && !q.dotDotDotToken && this.paramType(q).replace(/\?$/, '') === 'JSArray<Any?>' ? this.paramType(q) : p);
			const widenedSlot = !this.library && !!declared && !!want && declared.params.length === want.params.length && declared.params.some((p, k) => {
				const hp = held(p, e.parameters[k]);
				return want.params[k] === optionalType(hp) || (isUntyped(spelledType(want.params[k])) && !isUntyped(spelledType(hp))) || (want.params[k] === 'JSArray<Any?>' && /^JSArray<.+>$/.test(hp) && hp !== 'JSArray<Any?>') || (hp.replace(/\?$/, '') === 'JSArray<Any?>' && /^JSArray<.+>\??$/.test(want.params[k]) && want.params[k].replace(/\?$/, '') !== 'JSArray<Any?>') || (want.params[k] !== hp && want.params[k].includes('Any?') && /^(\w+)<.+>\??$/.test(want.params[k]) && want.params[k].split('<')[0] === hp.split('<')[0]);
			});
			const typed = this.library || tupleAsArray || kitSlot || packageSlot || widenedSlot ? declared : null;
			const own = typed && { ...typed, params: typed.params.map((p, k) => held(p, e.parameters[k])) };
			if (own && want && own.params.length <= want.params.length && ((kitSlot && own.params.length < want.params.length) || own.params.some((p, k) => p !== want.params[k] && this.convert('x', want.params[k], p) !== 'x'))) {
				const names = want.params.map((_, k) => this.marks.pureCode(`__a${k}`));
				const call = `__f(${own.params.map((p, k) => this.convert(names[k], want.params[k], p)).join(', ')})`;
				// A parameter the function ignores takes any value: Kotlin's function types take a supertype there.
				const params = want.params.map((p, k) => (k < own.params.length ? p : 'Any?'));
				// `run` typed explicitly: an inferred one leaves the argument's type open, and overloads of the callee that
				// differ only in their function parameter's arity (a package's `filter`, `map`) are then ambiguous.
				return `run<(${params.join(', ')}) -> ${want.ret}> { val __f = ${this.closure(e, `(${own.params.join(', ')}) -> ${want.ret}`)}; { ${params.map((p, k) => `${names[k]}: ${p}`).join(', ')} -> ${call} } }`;
			}
			return this.closure(e, slot);
		}
		{
			// A function value taking fewer parameters than the slot passes (JavaScript ignores the rest); `parseInt` as a value is made at the slot's.
			const resolver = ts.isIdentifier(e) ? this.resolvers.get(this.resolve(e)!) : undefined;
			const resolvedDecl = ts.isIdentifier(e) ? this.resolve(e)?.declarations?.find((d): d is ts.FunctionDeclaration => ts.isFunctionDeclaration(d) && !!d.body && !d.getSourceFile().isDeclarationFile) : undefined;
			const rawF = this.slotShapedParse(e) ? null : functionTypeParts((resolver ? `(${resolver.type === 'Unit' ? 'Unit?' : resolver.type}) -> Unit` : source).replace(/^\((.*)\)\?$/, '$1'));
			const f = rawF && resolvedDecl && !this.library ? { ...rawF, ret: this.returnTypeOf(resolvedDecl) } : rawF;
			const g = functionTypeParts(target.replace(/^\((.*)\)\?$/, '$1'));
			// A function asserted to take fewer parameters (`fn as () => R`) is still the function it was, which script calls
			// with every argument: placed as its operand.
			const assertion = ts.skipParentheses(e);
			if (f && g && f.params.length < g.params.length && (ts.isAsExpression(assertion) || ts.isTypeAssertionExpression(assertion))) {
				const own = functionTypeParts(this.typeOf(assertion.expression).replace(/^\((.*)\)\?$/, '$1'));
				if (own && own.params.length > f.params.length && own.params.length <= g.params.length) return this.coerce(assertion.expression, target);
			}
			// A function of a rest parameter (`throttle`'s result, `fn.bind(null, ...)`) where a fixed list is wanted: what the slot passes, packed.
			const sig0 = f && g ? this.checker.getTypeAtLocation(e).getCallSignatures()[0] : undefined;
			const sd = sig0?.getDeclaration();
			const isRestFn = (!!sd && !ts.isJSDocSignature(sd) && sd.parameters.length === 1 && !!sd.parameters[0].dotDotDotToken) || (!!f && f.params.length === 1 && f.params[0] === 'JSArray<Any?>' && !!g && !g.params[0]?.startsWith('JSArray<'));
			if (isRestFn && f && g && f.params.length === 1 && /^JSArray</.test(f.params[0]) && f.params[0] !== g.params[0]) {
				const names = g!.params.map((_, k) => this.marks.pureCode(`__a${k}`));
				const call = `__f(${RT.jsArrayOf}<Any?>(${names.map((n, k) => (g!.params[k] === 'Unit' ? `${RT.jsBox}(${n})` : n)).join(', ')}) as ${f!.params[0]})`;
				const value = this.functionValue(e);
				const fnNull = /^\(.*\)\?$/.test(source) || this.marks.isNullableCode(value);
				const fnType = `(${g!.params.join(', ')}) -> ${g!.ret}`;
				const body = `{ ${g!.params.map((p, k) => `${names[k]}: ${p}`).join(', ')} -> ${g!.ret === 'Unit' ? call : this.convert(call, f!.ret, g!.ret)} }`;
				const out = fnNull ? `${value.includes('::') ? `(${value})` : value}?.let { __f -> ${body} }` : `kotlin.run<${fnType}> { val __f = ${value}; ${body} }`;
				return fnNull && !/\)\?$/.test(target) ? this.asserted(out) : fnNull ? this.marks.nullableCode(out) : out;
			}
			// A declared function where one of fewer parameters is wanted: called by name, so the rest take their defaults.
			const decl = f && g && f.params.length > g.params.length && ts.isIdentifier(e) ? this.resolve(e)?.declarations?.find((d): d is ts.FunctionDeclaration => ts.isFunctionDeclaration(d) && !!d.body) : undefined;
			if (decl && ts.isFunctionDeclaration(decl) && decl.body && !decl.getSourceFile().isDeclarationFile && decl.parameters.slice(g!.params.length).every((p) => (p.questionToken || p.initializer) && !p.dotDotDotToken)) {
				const names = g!.params.map((_, k) => this.marks.pureCode(`__a${k}`));
				const call = `${this.refName(e as ts.Identifier)}(${names.map((n, k) => this.convert(n, g!.params[k], f!.params[k])).join(', ')})`;
				return `{ ${g!.params.map((p, k) => `${names[k]}: ${p}`).join(', ')} -> ${g!.ret === 'Unit' ? call : this.convert(call, f!.ret, g!.ret)} }`;
			}
			// A function value typed without `this` (`stylePropertyDescriptor.set`: `(v: any) => void`) placed where a `this`-taking function is wanted (`(this: T, value) => void`): preserve any underlying `JSMethod`'s receiver instead of dropping `value`.
			if (
				f &&
				g &&
				f.params.length < g.params.length &&
				g.params.length <= 5 &&
				!this.checker
					.getTypeAtLocation(e)
					.getCallSignatures()
					.some((sig) => !!sig.thisParameter) &&
				this.checker
					.getContextualType(e)
					?.getCallSignatures()
					.some((sig) => !!sig.thisParameter)
			) {
				const raw = ts.isPropertyAccessExpression(e) && !e.questionDotToken && this.isAny(e.expression) ? `${RT.jsGet}(${this.expr(e.expression)}, ${kotlinString(e.name.text)})` : this.expr(e);
				const code = cast(`${RT.jsThisFunction}(__f, ${g.params.length}, false)`, target.replace(/^\((.*)\)\?$/, '$1'));
				return `kotlin.run { val __f = ${raw}; ${/\)\?$/.test(target) ? `if (${RT.jsIsNullish}(__f)) null else ${code}` : code} }`;
			}
			const voidPromiseRet = !this.library && !!f && !!g && f.ret === 'JSPromise<Unit>' && /^JSPromise<.+>$/.test(g.ret) && g.ret !== f.ret;
			const extraTrailing = !!f && !!g && f.params.length > g.params.length && f.params.slice(g.params.length).every((p) => isNullable(p) || isUntyped(spelledType(p)) || p === 'Unit' || p === 'Unit?');
			// A function whose result may be undefined where one giving a value is wanted: its undefined read as the slot's.
			const looseRet = !this.library && !!f && !!g && g.ret !== 'Unit' && !isNullable(g.ret) && f.ret === optionalType(g.ret);
			const untypedRet = !this.library && !!f && !!g && isUntyped(spelledType(f.ret)) && g.ret !== 'Unit' && !isUntyped(spelledType(g.ret));
			if (f && g && (f.params.length <= g.params.length || extraTrailing) && (f.params.length !== g.params.length || voidPromiseRet || looseRet || untypedRet || f.params.some((p, k) => k < g.params.length && p !== g.params[k] && this.convert('x', g.params[k], p) !== 'x')) && (g.ret === 'Unit' || g.ret === f.ret || voidPromiseRet || looseRet || untypedRet || (isUntyped(spelledType(g.ret)) && (this.library || f.ret !== 'Unit' || extraTrailing)))) {
				const names = g.params.map((_, k) => this.marks.pureCode(`__a${k}`));
				const fn = this.functionValue(e);
				// A function field Kotlin declares nullable (one left unset): unwrapped where it is called.
				const unwrap = /^\(.*\)\?$/.test(this.declaredTypeOf(e) ?? '') && !/\)\?$/.test(source) ? '!!' : '';
				const passed = f.params.map((p, k) => (k < g.params.length ? this.convert(names[k], g.params[k], p) : p === 'Unit' || p === 'Unit?' ? 'Unit' : 'null'));
				const called = `${fn.includes('::') ? `(${fn})` : fn}${unwrap}(${passed.join(', ')})`;
				// An untyped result (or Promise<void> into Promise<T | void>) is read as the slot's.
				const call = looseRet ? (['String', 'Double', 'Boolean'].includes(g.ret) ? this.undefinedAs(called, g.ret) : this.asserted(called)) : voidPromiseRet || (isUntyped(spelledType(f.ret)) && g.ret !== 'Unit' && !isUntyped(spelledType(g.ret)) && !this.library) ? this.fromAny(called, g.ret) : f.ret === 'Unit' && g.ret !== 'Unit' ? `${called}; null` : called;
				const adapter = `{ ${g.params.map((p, k) => `${names[k]}: ${p}`).join(', ')}${g.params.length ? ' -> ' : ''}${call} }`;
				// An optional member (`closeCallback?: …`) given to an optional parameter (`cb?: …`): undefined stays undefined,
				// as the checker without strictNullChecks types neither as optional.
				const member = ts.isPropertyAccessExpression(e) ? this.resolve(e.name)?.valueDeclaration : undefined;
				const outer = ts.isCallExpression(e.parent) ? e.parent : undefined;
				const sig = outer ? this.checker.getResolvedSignature(outer)?.getDeclaration() : undefined;
				const param = sig && !ts.isJSDocSignature(sig) ? sig.parameters[outer!.arguments.indexOf(e)] : undefined;
				const optional = !!member && (ts.isPropertySignature(member) || ts.isPropertyDeclaration(member)) && !!member.questionToken && (/\)\?$/.test(target) || !!param?.questionToken || !!param?.initializer);
				// The function as it is now, equal to its other adaptations and to itself (a listener added and later removed).
				const fnNull = this.marks.isNullableCode(fn);
				if (g.params.length <= 4 && keepsIdentity('function', e)) {
					const held = adapter.replace(`${fn.includes('::') ? `(${fn})` : fn}${unwrap}(`, '__f(');
					const adapt = `${adaptOf(g.params.length)}<${[...g.params, g.ret].join(', ')}>(__f) ${held}`;
					if (/\)\?$/.test(source) || unwrap || optional || fnNull) {
						const value = fnNull ? fn : this.expr(e);
						if (/\)\?$/.test(target)) return this.marks.nullableCode(`${value}?.let { __f -> ${adapt} }`);
						return this.isAsserted(value) ? `${value}.let { __f -> ${adapt} }` : this.asserted(`${value}?.let { __f -> ${adapt} }`);
					}
					return `${fn.includes('::') ? `(${fn})` : fn}.let { __f -> ${adapt} }`;
				}
				if (/\)\?$/.test(source) || optional || fnNull) {
					const value = fnNull ? fn : this.expr(e);
					const out = `${value}?.let { __f -> ${adapter.replace(fn.includes('::') ? `(${fn})` : fn, '__f')} }`;
					return /\)\?$/.test(target) ? this.marks.nullableCode(out) : this.asserted(out);
				}
				return adapter;
			}
		}
		const shapeFieldT = !this.library && ts.isPropertyAccessExpression(bare) ? this.shapeOrInterfaceFieldType(bare.expression, bare.name.text) : undefined;
		const arrSrc = /^JSArray<Any\?>\??$/.test(source) ? source : /^JSArray<Any\?>\??$/.test(shapeFieldT ?? '') ? shapeFieldT! : (this.declaredTypeOf(bare) ?? '');
		if (/^JSArray<Any\?>\??$/.test(arrSrc) && /^JSArray<.*>\??$/.test(target) && arrSrc.replace(/\?$/, '') !== target.replace(/\?$/, '')) {
			// `[]` is made at its contextual element type already.
			const literal = ts.skipOuterExpressions(e);
			const code = this.expr(e);
			if (this.constructs(code, target)) return code;
			return ts.isArrayLiteralExpression(literal) && !literal.elements.length ? cast(code, target) : this.fromAny(code, target);
		}
		// Lenient code: undefined passed where a string is declared stays falsy, as the string's zero.
		if (this.lenient && target === 'String' && source === 'String?') return `(${this.expr(e)} ?: "")`;
		// A value whose Kotlin declaration is `Any?` or nullable while TS strict/non-strict types it narrower.
		const declT = this.emittedTypeOf(bare);
		if (((shapeFieldT && isUntyped(spelledType(shapeFieldT))) || (!this.library && ts.isPropertyAccessExpression(bare) && notedField(this.states, bare))) && !isUntyped(spelledType(target)) && target !== 'Unit') {
			return this.fromAny(this.expr(e), target);
		}
		if (!this.library && source.replace(/\?$/, '') === 'String' && target.replace(/\?$/, '') === 'Double') {
			return this.fromAny(this.expr(e), target);
		}
		const weakOrOptChain =
			!this.library &&
			!isNullable(target) &&
			!isUntyped(spelledType(target)) &&
			source.replace(/\?$/, '') === target &&
			(ts.isOptionalChain(bare) || (ts.isCallExpression(bare) && ts.isPropertyAccessExpression(bare.expression) && ['get', 'deref'].includes(bare.expression.name.text) && /^JSWeakRef</.test(this.typeOf(bare.expression.expression).replace(/\?$/, ''))));
		// A value TypeScript's strict typing calls possibly undefined where the code expects one (checked without strictNullChecks).
		if ((source === optionalType(target) || declT === optionalType(target) || shapeFieldT === optionalType(target) || weakOrOptChain) && !isUntyped(spelledType(target)) && !isNullable(target)) {
			if (isFunctionType(target)) return this.undefinedAs(this.expr(e), target);
			const field = this.states.placedField(e);
			return field ? `${RT.jsRequired}(${this.expr(e)}, ${kotlinString(field.name)})` : this.undefinedAs(this.expr(e), target);
		}
		{
			// A function value giving nothing where its slot's result is a value or nothing (a package's `operate(scanInternals(…))`): undefined.
			const f = ts.isArrowFunction(bare) || ts.isFunctionExpression(bare) ? null : functionTypeParts(source);
			const g = slotFunctionParts(target);
			if (!this.library && f && g && f.ret === 'Unit' && isNullable(g.ret) && f.params.length <= g.params.length && f.params.every((p, k) => this.convert('x', g.params[k], p) === 'x')) {
				const names = g.params.map((_, k) => this.marks.pureCode(`__a${k}`));
				const fn = this.functionValue(e);
				const fnNull = /^\(.*\)\?$/.test(source) || this.marks.isNullableCode(fn);
				const body = `${g.params.map((p, k) => `${names[k]}: ${p}`).join(', ')} -> __f(${names.slice(0, f.params.length).join(', ')}); null`;
				const held = g.params.length <= 4 && keepsIdentity('function', e) ? `${adaptOf(g.params.length)}<${[...g.params, g.ret].join(', ')}>(__f) { ${body} }` : `{ ${body} }`;
				const out = `${fn.includes('::') ? `(${fn})` : fn}${fnNull ? '?' : ''}.let { __f -> ${held} }`;
				return fnNull && !/\)\?$/.test(target) ? this.asserted(out) : fnNull ? this.marks.nullableCode(out) : out;
			}
		}
		if (isFunctionType(source) && isFunctionType(target.replace(/^\((.*)\)\?$/, '$1')) && / -> Unit$/.test(target.replace(/^\((.*)\)\?$/, '$1')) && !/ -> Unit$/.test(source)) {
			// A function value whose result a void slot ignores.
			const params = functionTypeParts(source)!.params;
			const names = params.map((_, k) => this.marks.pureCode(`__a${k}`));
			const fn = this.functionValue(e);
			const fnNull = /^\(.*\)\?$/.test(source) || this.marks.isNullableCode(fn);
			if (params.length <= 4 && keepsIdentity('function', e)) {
				const out = `${fn.includes('::') ? `(${fn})` : fn}${fnNull ? '?' : ''}.let { __f -> ${adaptOf(params.length)}<${[...params, 'Unit'].join(', ')}>(__f) { ${params.map((p, k) => `${names[k]}: ${p}`).join(', ')} -> __f(${names.join(', ')}) } }`;
				return fnNull && !/\)\?$/.test(target) ? this.asserted(out) : fnNull ? this.marks.nullableCode(out) : out;
			}
			if (fnNull) {
				const out = `${fn}?.let { __f -> { ${params.map((p, k) => `${names[k]}: ${p}`).join(', ')} -> __f(${names.join(', ')}) } }`;
				return /\)\?$/.test(target) ? this.marks.nullableCode(out) : this.asserted(out);
			}
			return `{ ${params.map((p, k) => `${names[k]}: ${p}`).join(', ')} -> ${fn}(${names.join(', ')}) }`;
		}
		if (target === 'Boolean' && source !== 'Boolean' && source !== 'Nothing') return `${RT.jsTruthy}(${this.expr(e)})`;
		// Core's common code typing a value by its platform's subclass (`picker: TimePicker` given a `TimePickerBase`): cast, as TypeScript checks it structurally.
		const [sb, tb] = [source.replace(/\?$/, ''), target.replace(/\?$/, '')];
		if ((declT === 'Any?' || shapeFieldT === 'Any?') && !isUntyped(spelledType(target)) && target !== 'Unit' && !this.isAny(e)) {
			return this.fromAny(this.expr(e), target);
		}
		// A value whose Kotlin declared/emitted container type differs in element nullability (`JSArray<T?>` <-> `JSArray<T>`, `JSRecord<Double>` <-> `JSRecord<Double?>`): convert.
		const containerFrom = shapeFieldT && /^JS(?:Array|Record|Map|Set|Promise)</.test(shapeFieldT.replace(/\?$/, '')) ? shapeFieldT : declT && /^JS(?:Array|Record|Map|Set|Promise)</.test(declT.replace(/\?$/, '')) ? declT : source;
		const containerBase = containerFrom.replace(/\?$/, '');
		if (!this.library && /^JS(?:Array|Record|Map|Set|Promise)</.test(containerBase) && /^JS(?:Array|Record|Map|Set|Promise)</.test(tb) && containerBase !== tb && containerBase.replace(/\?/g, '') === tb.replace(/\?/g, '')) {
			return this.convert(this.functionValue(e), containerFrom, target);
		}
		if (!this.library && ts.isBinaryExpression(bare) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(bare.operatorToken.kind) && /^JSArray<(.+)>\??$/.test(target)) {
			const lb = this.typeOf(bare.left).replace(/\?$/, '');
			const lf = ts.isPropertyAccessExpression(bare.left) ? this.shapeOrInterfaceFieldType(bare.left.expression, bare.left.name.text) : undefined;
			const lFrom = lf && /^JSArray</.test(lf.replace(/\?$/, '')) ? lf : lb;
			if (/^JSArray<(.+)>\??$/.test(lFrom) && lFrom.replace(/\?$/, '') !== tb) {
				const v = this.fresh('__v');
				const leftCode = this.expr(bare.left);
				const cond = bare.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ? `!${RT.jsIsNullish}(${v})` : `${RT.jsTruthy}(${v})`;
				return `kotlin.run { val ${v} = ${leftCode}; if (${cond}) ${this.convert(v, lFrom, target)} else ${this.coerce(bare.right, target)} }`;
			}
		}
		if (!this.library && (sb === 'JSObject' || declT?.replace(/\?$/, '') === 'JSObject') && /^JSRecord<.+>$/.test(tb)) {
			return isNullable(source) || isNullable(declT ?? '') ? `(${this.expr(e)})?.let { ${tb}(it) }` : `${tb}(${this.expr(e)})`;
		}
		// A concrete shape (`Object_todayTab`) placed into a `JSRecord<T>` slot: convert to `JSRecord`.
		if (!this.library && this.isShapeType(sb) && /^JSRecord<.+>$/.test(tb)) {
			return this.convert(this.expr(e), source, target);
		}
		if (!this.library && (tb === 'Double' || tb === 'String') && sb !== tb && (['Boolean', 'JSSymbol', 'String', 'Double', 'JSObject'].includes(sb) || this.isShapeType(sb))) {
			return this.convert(this.expr(e), source, target);
		}
		if ((this.lenient || this.lenientApp || this.inPluginFile(e)) && sb !== tb && this.sourceClassNames().has(sb) && this.sourceClassNames().has(tb)) return this.classCast(this.functionValue(e), source, target);
		if (sb !== tb && this.sourceClassNames().has(tb) && ['Double', 'String', 'Boolean'].includes(sb)) return isNullable(target) ? `((${this.functionValue(e)} as Any?) as? ${tb})` : this.fromAny(this.functionValue(e), target);
		// Library/plugin/app mode: one Java class where script declares another (`getActivity()`'s FragmentActivity for an AppCompatActivity, `Throwable` for `Exception`, `Exception` for `FacebookException`): cast, as script trusts it.
		if (sb !== tb && (/^[a-z]\w*(\.\w+)+$/.test(sb) || sb === 'Throwable' || sb === 'Exception') && (/^[a-z]\w*(\.\w+)+$/.test(tb) || tb === 'Throwable' || tb === 'Exception')) return cast(this.functionValue(e), target);
		// A Java collection where Java's wildcard (`Map<String, ?>`) or `List<T>` is declared mutable: the declared one, unchecked.
		if (/^Mutable(Map|List|Set|Collection|Iterator|Iterable)</.test(tb)) return cast(this.functionValue(e), target);
		// The generated kit: a base class's instance where script's type names a subclass (an ActionItem as a NavigationButton),
		// which script lets through: cast, failing where it is no such instance.
		if (this.generatedKit && sb !== tb && this.core?.has(sb) && this.core.has(tb) && this.core.kitExtends?.(tb, sb)) return cast(this.functionValue(e), target);
		const head = (t: string) => /^(JS(?:Promise|Array|Map|Set|Generator|Iterator|WeakRef))</.exec(t)?.[1];
		const structuralHead = (t: string) => /^(JS(?:Promise|Array|Record|Map|Nullish)|Pair|Triple)</.exec(t)?.[1];
		const elementSource = isNullable(this.declaredTypeOf(e) ?? '') ? optionalType(source) : source;
		const elements = !this.library && structuralHead(sb) && structuralHead(sb) === structuralHead(tb) ? this.elementwise(elementSource, target) : null;
		if (elements) {
			// An array literal is made of the slot's element type already.
			const code = this.functionValue(e),
				m = this.marks.markOf(code);
			if (!(m?.op === 'array' && `JSArray<${m.element}>` === tb)) {
				observers.keep?.('kotlin', /^JSPromise</.test(tb) ? 'promise' : 'elements', source, target, e.getSourceFile().fileName, !!this.library, e.getSourceFile().getLineAndCharacterOfPosition(e.getStart()).line + 1);
				return elements(code);
			}
		}
		if (!this.library && (sb === 'JSPromise<Any?>' || sb === 'JSPromise<Unit>') && /^JSPromise<(.+)>$/.test(tb) && tb !== sb) return this.fromAny(this.functionValue(e), target);
		if (sb.startsWith('JSIterable<') && tb.startsWith('JSIterable<') && sb !== tb) {
			const toEl = tb.slice('JSIterable<'.length, -1);
			const val = this.functionValue(e);
			return isNullable(source) ? `${val}?.let { ${RT.jsIterable}<${toEl}>(it, "value is not iterable") }` : `${RT.jsIterable}<${toEl}>(${val}, "value is not iterable")`;
		}
		if (!this.library && /^JS(Map|Set)<.+>\??$/.test(target) && this.sourceClassNames().has(sb.replace(/<.*>$/, '')) && !/^JS(Map|Set)</.test(sb)) return this.fromAny(this.expr(e), target);
		if (head(sb) && head(sb) === head(tb) && sb !== tb) return cast(this.functionValue(e), target);
		// `x ??= new Map()` where `x`'s declared container type (`JSMap<Any?, (Any?) -> Unit>`) differs from the slot's (`JSMap<Any?, Any?>`).
		if (ts.isBinaryExpression(bare) && [ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken].includes(bare.operatorToken.kind)) {
			const lb = this.typeOf(bare.left).replace(/\?$/, '');
			if (head(lb) && head(lb) === head(tb) && lb !== tb) return cast(this.functionValue(e), target);
		}
		const genericHead = (t: string) => /^(\w+)<.+>$/.exec(t)?.[1];
		const fnDecl = ts.isIdentifier(bare) ? this.resolve(bare)?.valueDeclaration : ts.isPropertyAccessExpression(bare) ? this.resolve(bare.name)?.valueDeclaration : undefined;
		const genericFnRef = !!fnDecl && (ts.isFunctionDeclaration(fnDecl) || ts.isMethodDeclaration(fnDecl)) && !!fnDecl.typeParameters?.length;
		if (sb !== tb && (anyArguments(sb, tb) || anyArguments(tb, sb) || (genericHead(sb) && genericHead(sb) === genericHead(tb) && !head(sb)) || (!genericFnRef && isFunctionType(sb) && isFunctionType(tb) && (sb.includes('Any?') || tb.includes('Any?'))))) return this.unchecked(target, this.functionValue(e));
		const shapeField = ts.isPropertyAccessExpression(bare) ? this.shapes.named(this.typeOf(bare.expression).replace(/\?$/, ''))?.fields.find((f) => f.name === bare.name.text) : undefined;
		if (shapeField && shapeField.type !== target && shapeField.type.includes('Any?') && isFunctionType(target.replace(/^\((.*)\)\?$/, '$1'))) return this.unchecked(target, this.expr(e));
		if (shapeField?.type === 'JSArray<Any?>' && /^JSArray<.+>$/.test(tb) && tb !== 'JSArray<Any?>') return this.unchecked(target, this.expr(e));
		const erasedField = shapeField?.type === 'Any?';
		const sigDecl = ts.isCallExpression(bare) ? this.checker.getResolvedSignature(bare)?.getDeclaration() : undefined;
		const erasedCall = !!sigDecl && ts.isMethodSignature(sigDecl) && ts.isInterfaceDeclaration(sigDecl.parent) && !!sigDecl.parent.typeParameters?.length;
		if ((sb !== tb || erasedField || erasedCall) && this.isTypeParameterName(tb) && hasEnclosingTypeParameter(e, tb)) return this.unchecked(target, this.functionValue(e));
		// An object given where an object type of the program's is declared, which it meets without naming it (`btn` as a `MeasuredView`): read through it by name.
		const wanted = this.checker.getContextualType(e)?.getSymbol();
		const programInterface = !!wanted && !!(wanted.flags & ts.SymbolFlags.Interface) && !(wanted.flags & ts.SymbolFlags.Class) && !!wanted.declarations?.every((d) => !d.getSourceFile().isDeclarationFile) && wanted.name === tb;
		const isTypeParamSource = this.isTypeParameterName(sb) && hasEnclosingTypeParameter(e, sb);
		if (!this.library && sb !== tb && tb !== 'Any' && !this.core?.has(tb) && (this.isObjectType(sb) || isTypeParamSource) && (programInterface || this.facts.hasInterface(this, this.interfaces, (d, s) => this.topName(d, s), tb) || !!this.shapes.named(tb)) && !this.declaresInterface(this.checker.getTypeAtLocation(e), tb)) {
			const reader = this.protocols.has(tb) ? `${tb}Object` : tb;
			const view = this.protocols.has(tb) ? `(it as? ${tb} ?: ${reader}.fromJS(it))` : this.viewOf(reader, 'it');
			return isNullable(target) ? (isTypeParamSource ? `${this.expr(e)}?.let { if (${RT.jsIsNullish}(it)) null else ${view} }` : `${this.expr(e)}?.let { ${view} }`) : this.protocols.has(tb) ? `${this.expr(e)}.let { ${view} }` : this.viewOf(reader, this.expr(e));
		}
		return this.functionValue(e);
	},

	functionRefAdapter(this: Translator, e: ts.Expression, target: string): string | null {
		// `xml2ui.PositionErrorFormat` or `Equal.equals`: a namespace's function, as a value.
		const nsCallee = ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.name) ? this.namespaceMember(e) : null;
		const member = (this.library || !!nsCallee) && ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.name) ? e.name : undefined;
		if ((!ts.isIdentifier(e) && !member) || (ts.isCallExpression(e.parent) && e.parent.expression === e)) return null;
		const g = functionTypeParts(target.replace(/^\((.*)\)\?$/, '$1'));
		const decl = this.resolve(member ?? e)?.declarations?.find((d): d is ts.FunctionDeclaration => ts.isFunctionDeclaration(d) && !!d.body && !d.getSourceFile().isDeclarationFile);
		const thisParam = decl?.parameters.find((p) => isThisParameter(p) && !this.voidThis(p));
		const takesThis = !!thisParam || (!!decl && this.implicitThis(decl));
		const ownParams = decl ? decl.parameters.filter((p) => !isThisParameter(p)) : [];
		const rest = ownParams.findIndex((p) => p.dotDotDotToken);
		// Library mode: a slot typed `(this: T, …) => R` takes the receiver as its first Kotlin parameter, ahead of the values.
		const slotSig = this.library && g ? this.checker.getContextualType(e)?.getCallSignatures().find((s) => !!(s as ts.Signature & { thisParameter?: ts.Symbol }).thisParameter) : undefined;
		const receiver = slotSig && slotSig.getParameters().length + 1 === g!.params.length ? 1 : 0;
		// Library mode and a package's code: a generic function's Kotlin signature has its type parameters erased.
		if (!g || !decl || (decl.typeParameters?.length && !this.library && !this.pluginFiles.has(decl.getSourceFile().fileName)) || ownParams.some((p, k) => p.dotDotDotToken && k !== ownParams.length - 1) || (!this.readsArguments(decl) && rest < 0 && ownParams.length > g.params.length - receiver)) return null;
		const ref = member && !nsCallee ? this.expr(e) : '';
		if (member && !nsCallee && !/^[\w.]+::\w+$/.test(ref)) return null;
		const callee = nsCallee ?? (member ? ref.replace('::', '.') : this.refName(e as ts.Identifier));
		const names = g.params.map((_, k) => this.marks.pureCode(`__r${k}`));
		const values = g.params.slice(receiver);
		const valueNames = names.slice(receiver);
		const selfType = thisParam ? this.type(this.checker.getTypeAtLocation(thisParam.name), thisParam) : 'Any?';
		const lenientThis = this.lenient || this.pluginFiles.has(decl.getSourceFile().fileName);
		const self = !takesThis ? [] : receiver ? [this.convert(names[0], g.params[0], thisParam && lenientThis ? optionalType(selfType) : selfType)] : ['null'];
		// A slot's `Unit` is undefined where the function takes it untyped.
		const pass = (n: string, from: string, to: string) => ((from === 'Unit' || from === 'Unit?') && isUntyped(spelledType(to)) ? `${RT.jsBox}(${n})` : this.convert(n, from, to));
		if (this.readsArguments(decl)) {
			const arr = `${RT.jsArrayOf}<Any?>(${valueNames.map((n, k) => pass(n, values[k], 'Any?')).join(', ')})`;
			const call = `${callee}(${[...self, arr].join(', ')})`;
			const ret = this.returnTypeOf(decl);
			const result = g.ret === 'Unit' ? `${call}; Unit` : this.convert(call, ret, g.ret);
			return `{ ${g.params.map((t, k) => `${names[k]}: ${t}`).join(', ')}${g.params.length ? ' -> ' : ''}${result} }`;
		}
		const params = ownParams.map((p) => (p.dotDotDotToken ? this.typeOf(p.name) : this.paramType(p)));
		const ret = this.returnTypeOf(decl);
		// A slot typed as the function itself (an object of a module's functions, no contextual type) passes a rest parameter's array packed.
		const slotDecl = this.checker.getContextualType(e)?.getCallSignatures()[0]?.getDeclaration();
		const packed = rest < 0 || !slotDecl || (!ts.isJSDocSignature(slotDecl) && !!slotDecl.parameters[rest]?.dotDotDotToken);
		if (!takesThis && !receiver && packed && params.every((p, k) => p === g.params[k]) && params.length === g.params.length && (ret === g.ret || g.ret === 'Unit')) return null;
		// A rest parameter takes what the slot passes from its position on.
		const el = rest >= 0 ? params[rest].replace(/^JSArray<(.*)>$/, '$1') : '';
		const plan = rest < 0 ? planDefaultedCall(ownParams, params.length, (k) => isNullable(values[k]), (k) => isNullable(params[k])) : { optDefault: [] as number[], trailingSuffix: false };
		const emitRet = (call: string) => (g.ret === 'Unit' ? call : this.convert(call, ret, g.ret));
		if (plan.optDefault.length > 0) {
			const defaultFallback = (k: number) =>
				formatLiteralParamDefault(ownParams[k], params[k], { boolType: 'Boolean', numberType: 'Double', stringType: 'String', formatNumber: (t) => (t.includes('.') ? t : `${t}.0`), quoteString: kotlinString, zero: (t) => this.zero(t), nil: 'null' });
			const body = buildDefaultedBranches(
				plan, params.length, (k) => valueNames[k], 'null',
				(k, guar) => (plan.optDefault.includes(k) ? (guar ? `${valueNames[k]}!!` : `(${valueNames[k]} ?: ${defaultFallback(k)})`) : pass(valueNames[k], values[k], params[k])),
				(args) => emitRet(`${callee}(${[...self, ...args].join(', ')})`),
				(firstOpt, prefix) => `if (${valueNames[firstOpt]} != null) ${emitRet(`${callee}(${[...self, ...prefix, valueNames[firstOpt]].join(', ')})`)} else ${emitRet(`${callee}(${[...self, ...prefix].join(', ')})`)}`,
			);
			return lambda(
				g.params.map((p, k) => `${names[k]}: ${p}`),
				body,
			);
		}
		const valueArgs =
			rest < 0
				? params.map((p, k) => pass(valueNames[k], values[k], p))
				: [
						...params.slice(0, rest).map((p, k) => pass(valueNames[k], values[k], p)),
						`${RT.jsArrayOf}<${el}>(${valueNames
							.slice(rest)
							.map((n, k) => pass(n, values[rest + k], el))
							.join(', ')})`,
					];
		const call = `${callee}(${[...self, ...valueArgs].join(', ')})`;
		return lambda(
			g.params.map((p, k) => `${names[k]}: ${p}`),
			emitRet(call),
		);
	},

	/** `Color` in `Color.equals(…)`: a class by its name, not a value holding one. */
	namesClass(this: Translator, e: ts.Node | undefined): boolean {
		if (!e || !(ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) || isDeclarationName(e)) return false;
		const raw = this.resolve(ts.isPropertyAccessExpression(e) ? e.name : e);
		const sym = raw ? (this.native?.unwrapNativeClassSymbol?.(raw) ?? raw) : undefined;
		return !!((sym?.flags ?? 0) & ts.SymbolFlags.Class);
	},
	/** The Kotlin names of the classes the program declares. */
	sourceClassNames(this: Translator): Set<string> {
		return (this.classNames ??= new Set(this.sourceClasses().keys()));
	},
	sourceClasses(this: Translator): Map<string, ts.ClassDeclaration> {
		if (this.classDeclarations) return this.classDeclarations;
		this.classDeclarations = new Map();
		const visit = (n: ts.Node): void => {
			if (ts.isClassDeclaration(n) && n.name) this.classDeclarations!.set(this.className(n), n);
			ts.forEachChild(n, visit);
		};
		for (const f of this.sourceFiles) if (!f.isDeclarationFile) visit(f);
		return this.classDeclarations;
	},

	/** Whether the program's class `sub` extends `base`, so Kotlin takes one where the other goes without a cast. */
	extendsClass(this: Translator, sub: string, base: string): boolean {
		const seen = new Set<ts.ClassDeclaration>();
		for (let d = this.sourceClasses().get(sub); d && !seen.has(d);) {
			seen.add(d);
			if (this.className(d) === base) return true;
			const ext = d.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
			d = ext && this.resolve(ext.expression)?.declarations?.find(ts.isClassDeclaration);
		}
		return false;
	},

	/** `code` of class `from` where class `to` goes: a cast only where it narrows, to a subclass or out of null. */
	classCast(this: Translator, code: string, from: string, to: string): string {
		if (this.extendsClass(from.replace(/\?$/, ''), to.replace(/\?$/, '')) && (isNullable(to) || !isNullable(from))) return code;
		return cast(code, to);
	},

	/**
	 * App code: a function value whose last parameter is a rest, held untyped, which jsCall calls with however many
	 * arguments: the rest packed from its position on. A conditional's branches are each held so.
	 */
	restCallable(this: Translator, e: ts.Expression): string | null {
		const hasRest = (x: ts.Expression): boolean => {
			const sig = this.checker.getTypeAtLocation(x).getNonNullableType().getCallSignatures();
			const d = sig.length === 1 ? sig[0].getDeclaration() : undefined;
			return !!d && !ts.isJSDocSignature(d) && !!d.parameters.at(-1)?.dotDotDotToken && !d.parameters.some((p) => isThisParameter(p)) && /^JSArray</.test(functionTypeParts(this.typeOf(x).replace(/^\((.*)\)\?$/, '$1'))?.params.at(-1) ?? '');
		};
		// Parentheses only: an assertion (`v as Replacer`) is held as the type it asserts.
		const held = (x: ts.Expression): boolean => {
			const b = ts.skipParentheses(x);
			return ts.isConditionalExpression(b) ? held(b.whenTrue) || held(b.whenFalse) : !ts.isArrowFunction(b) && !ts.isFunctionExpression(b) && hasRest(b);
		};
		const bare = ts.skipParentheses(e);
		if (!held(bare)) return null;
		if (ts.isConditionalExpression(bare)) return `(if (${this.cond(bare.condition)}) ${branch(this.coerce(bare.whenTrue, 'Any?'))} else ${branch(this.coerce(bare.whenFalse, 'Any?'))})`;
		const asserted = ts.isAsExpression(bare) || ts.isTypeAssertionExpression(bare) ? ts.skipOuterExpressions(bare) : null;
		if (asserted && this.isAny(asserted)) return this.expr(asserted);
		const type = this.typeOf(bare);
		const g = functionTypeParts(type.replace(/^\((.*)\)\?$/, '$1'))!;
		const n = g.params.length - 1;
		const lead = g.params.slice(0, n).map((t, k) => (isUntyped(spelledType(t)) ? this.marks.pureCode(`__a.getOrNull(${k})`) : this.fromAnyCode(this.marks.pureCode(`__a.getOrNull(${k})`), t, true)));
		const packed = `JSArray<Any?>(ArrayList(__a.drop(${n})))`;
		const call = `__f(${[...lead, g.params[n] === 'JSArray<Any?>' ? packed : this.fromAnyCode(packed, g.params[n], true)].join(', ')})`;
		const fn = `${RT.jsFunction}(${n}, __f, true) { __a -> ${g.ret === 'Unit' ? `${call}; null` : call} }`;
		// A variable narrowed to its function is still held nullable when declared so.
		const sym = ts.isIdentifier(bare) ? this.resolve(bare) : undefined;
		const declared = sym?.valueDeclaration ? this.checker.getTypeOfSymbol(sym) : undefined;
		const nullable = /\)\?$/.test(type) || (!!declared && declared.isUnion() && declared.types.some((t) => t.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)));
		return `kotlin.run { val __f = ${this.expr(bare)}; ${nullable ? `if (__f == null) null else ${fn}` : fn} }`;
	},

	/** An expression as a value: a declared function named by a reference. */
	functionValue(this: Translator, e: ts.Expression): string {
		const pkgFnLambda = (ref: string, decl: ts.FunctionDeclaration) => {
			const kinds = decl.parameters.map((p) => this.paramType(p));
			const names = kinds.map((_, k) => this.marks.pureCode(`__p${k}`));
			const params = names.map((n, k) => `${n}: ${kinds[k]}`).join(', ');
			return `{ ${params}${names.length ? ' -> ' : ''}${ref}(${names.join(', ')}) }`;
		};
		if (ts.isIdentifier(e)) {
			const decl = this.resolve(e)?.valueDeclaration;
			if (decl && ts.isFunctionDeclaration(decl) && !decl.getSourceFile().isDeclarationFile) {
				const localMethod = this.thisFunctionLocals.get(decl);
				if (localMethod) return localMethod;
				// By the name it is declared under: an import's alias (`runAll as __import0_runAll`) or a renamed top-level name is not it.
				const ref = this.refName(e);
				if (this.cyclicFunctions.has(decl)) return ref;
				if (this.appModule && ref.startsWith(`${this.appModule}.`)) return pkgFnLambda(ref, decl);
				const dot = ref.lastIndexOf('.');
				return dot < 0 ? `::${ref}` : `${ref.slice(0, dot)}::${ref.slice(dot + 1)}`;
			}
		}
		if (ts.isPropertyAccessExpression(e) && this.namespaceMember(e)) {
			const decl = this.resolve(e.name)?.valueDeclaration;
			if (decl && ts.isFunctionDeclaration(decl)) {
				const ref = this.namespaceMember(e)!;
				if (this.appModule && ref.startsWith(`${this.appModule}.`)) return pkgFnLambda(ref, decl);
				const dot = ref.lastIndexOf('.');
				return dot < 0 ? `::${ref}` : `${ref.slice(0, dot)}::${ref.slice(dot + 1)}`;
			}
		}
		return this.expr(e);
	},

	/** A condition: Kotlin needs a Boolean where JavaScript tests truthiness. */
	cond(this: Translator, e: ts.Expression, c?: ConditionCell): string {
		const code = this.condition(e, c);
		this.condCodes.set(e, code);
		return code;
	},

	condition(this: Translator, e: ts.Expression, c?: ConditionCell): string {
		const sub = substitutedExpr(this.subst, e);
		if (sub) return this.typeOf(sub.bare) === 'Boolean' ? sub.code : `${RT.jsTruthy}(${sub.code})`;
		if (c === undefined) c = conditionCell(this.conditions, e);
		switch (c.step) {
			case 'fixed':
				return String(c.value);
			case 'logical': {
				const l = this.cond(c.e.left),
					r = this.cond(c.e.right);
				return l === r ? l : `(${l} ${c.and ? '&&' : '||'} ${r})`;
			}
			case 'not':
				return negated(this.cond(c.e));
			case 'missing':
				return `${RT.jsTruthy}(${c.code})`;
			case 'bool':
				return this.declaredTypeOf(c.e) === 'Boolean?' ? `(${this.expr(c.e)} == true)` : this.expr(c.e);
		}
		const code = this.expr(c.e);
		// A missing string read as "undefined" (a match's unmatched group) is falsy as the value it stands for.
		const m = this.marks.markOf(code);
		const raw = m?.op === 'undefinedAs' && m.to.kind === 'string' ? m.of.code : undefined;
		if (raw && wrapsWhole(raw)) return `${RT.jsTruthy}(${raw})`;
		const typed = this.typedTruth(c.e, code);
		if (typed) return typed;
		if (ts.isElementAccessExpression(ts.skipOuterExpressions(c.e)) && code.startsWith(`${RT.jsGetSym}(`) && code.endsWith(')')) {
			return `${RT.jsTruthySym}${code.slice(RT.jsGetSym.length)}`;
		}
		return `${RT.jsTruthy}(${code})`;
	},
};
