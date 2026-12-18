// Assignment as Swift: prefix and postfix updates, compound assignment and the reads and writes they make.
import ts from 'typescript';
import { ident, isFunctionType, isNullish, negation, splitTopLevel, swiftString, throwingSetter, RT } from './syntax.ts';
import type { Translator } from './translator.ts';
import { asOperation, assignmentOf, methodValues, type ReadWrite } from '../semantics/lang.ts';
import { assignedTo, negatedCell } from '../semantics/placement.ts';
import { notedField } from '../semantics/shapes.ts';
import { isArrayLengthWrite } from '../semantics/throws.ts';
import { byKey } from '../semantics/spelled.ts';
import { isIndexableTypeParameter, isKit, isNamed, isUntyped, spelledType } from '../semantics/types.ts';
import { untypedUnary } from '../semantics/apis/operators.ts';
import { planUnary } from '../semantics/lower.ts';

export const assignmentMethods = {
	prefix(this: Translator, e: ts.PrefixUnaryExpression): string {
		const K = ts.SyntaxKind;
		const thrown = untypedUnary(this, e);
		if (thrown) return thrown;
		const unary = planUnary(e.operator, this.typeOf(e.operand) === 'JSBigInt');
		if (unary) {
			switch (unary.kind) {
				case 'not': {
					const cell = negatedCell(this.conditions, e.operand);
					if (cell.step === 'bool') {
						const decl = ts.isPropertyAccessExpression(cell.e) ? this.checker.getSymbolAtLocation(cell.e.name)?.valueDeclaration : undefined;
						const optProp = !!decl && ts.isPropertyDeclaration(decl) && (ts.getDecorators(decl)?.length ?? 0) > 0;
						const code = this.expr(cell.e);
						if (!this.library && ts.isCallExpression(cell.e) && ts.isPropertyAccessExpression(cell.e.expression) && cell.e.expression.expression.kind === ts.SyntaxKind.ThisKeyword) {
							const cls = ts.findAncestor(cell.e, ts.isClassLike);
							const kr = cls ? this.kitRootOf(cls) : null;
							const km = kr ? this.core.kitMember(kr, cell.e.expression.name.text) : null;
							if (km?.kind === 'func' && km.type === 'Void') return `({ ${this.tryPrefix(cell.e)}${code}; return true }())`;
						}
						return negation(ts.isOptionalChain(cell.e) || this.declaredTypeOf(cell.e) === 'Bool?' || optProp ? `(${code} == true)` : code);
					}
					return negation(this.cond(e.operand, cell));
				}
				// `-0` is negative zero; Swift reads the literal `-0` as an integer zero.
				case 'negate':
					if (unary.bigInt) return `(-${this.expr(e.operand)})`;
					return ts.isNumericLiteral(e.operand) ? (Number(e.operand.text) === 0 ? '-0.0' : `-${this.expr(e.operand)}`) : `-${this.toNumber(e.operand)}`;
				case 'plus':
					return this.toNumber(e.operand);
				case 'bitNot':
					return unary.bigInt ? `(~${this.expr(e.operand)})` : `${RT.jsBitNot}(${this.toNumber(e.operand)})`;
			}
		}
		switch (e.operator) {
			case K.PlusPlusToken:
			case K.MinusMinusToken: {
				const member = this.untypedMember(e.operand);
				const step = e.operator === K.PlusPlusToken ? '+' : '-';
				if (member) return `${RT.jsToNumber}(${this.untypedUpdate(member, `${RT.jsToNumber}(__old) ${step} 1`, false)})`;
				if (ts.isIdentifier(e.operand)) {
					const top = this.resolve(e.operand)?.valueDeclaration;
					if (top && ts.isVariableDeclaration(top) && this.facts.tdzBindings().has(top) && !(top.parent.flags & ts.NodeFlags.Const)) {
						const raw = (this.globalAlias(e.operand) ?? this.refName(e.operand)).replace(/`/g, '');
						return this.marks.ownTried(`{ () throws -> Double in let __next = try __tdz_get_${raw}() ${step} 1; try __tdz_set_${raw}(__next); return __next }()`);
					}
				}
				return this.optionalNumberUpdate(e) ?? `${step === '+' ? RT.jsPreIncrement : RT.jsPreDecrement}(&${this.lvalue(e.operand)})`;
			}
		}
		throw this.error(e, 'prefix operator');
	},

	/** A member's compound, logical or update assignment (`readWrite`): its held parts evaluated once, its value the one computed. */
	readWriteCode(this: Translator, e: ts.Expression, rw: ReadWrite): string {
		const names = rw.held.map((h) => this.fresh(h === rw.target.expression ? '__o' : '__k'));
		// A loose receiver's unwrap throws though the receiver alone may not.
		const binds = rw.held.map((h, k) => {
			const code = this.expr(h);
			const m = this.marks.markOf(code);
			return `let ${names[k]} = ${this.tryPrefix(h) || (m?.op === 'helper' && m.name === 'jsUnwrap' ? 'try ' : '')}${code}`;
		});
		rw.held.forEach((h, k) => {
			this.subst.set(h, names[k]);
			this.heldParts.add(h);
		});
		try {
			const body = rw.value ? this.readWriteValue(e) : null;
			const code = body ? body.code : this.exprStatement(e);
			const lost = names.find((n) => !new RegExp(`\\b${n}\\b`).test(code));
			if (lost) throw this.error(e, `a compound assignment whose target the translation evaluates apart from its parts (${lost})`);
			if (!body) return this.marks.blockCode(`do { ${[...binds, this.marks.triedStatement(this.tryPrefix(e), code)].join('; ')} }`);
			const tp = this.tryPrefix(e);
			return `({ () ${tp ? 'throws ' : ''}-> ${body.type} in ${[...binds, code].join('; ')} }())`;
		} finally {
			rw.held.forEach((h) => {
				this.subst.delete(h);
				this.heldParts.delete(h);
			});
		}
	},

	/** A member's compound, logical or update assignment as a value: one read, the write, and the value computed or kept (statements ending in a return, and their type). */
	readWriteValue(this: Translator, e: ts.Expression): { code: string; type: string } {
		const K = ts.SyntaxKind;
		if (ts.isBinaryExpression(e) && [K.AmpersandAmpersandEqualsToken, K.BarBarEqualsToken, K.QuestionQuestionEqualsToken].includes(e.operatorToken.kind)) {
			const read = this.fresh('__read'),
				value = this.fresh('__value');
			const op = e.operatorToken.kind;
			const declared = this.declaredTypeOf(e.left) ?? this.typeOf(e.left);
			const t = isUntyped(spelledType(declared)) || op !== K.QuestionQuestionEqualsToken ? declared : declared.replace(/\?$/, '');
			const test = op === K.AmpersandAmpersandEqualsToken ? `${RT.jsTruthy}(${read})` : op === K.BarBarEqualsToken ? `!${RT.jsTruthy}(${read})` : `${RT.jsIsNullish}(${read})`;
			const kept = t !== declared || this.recordEntry(e.left) ? this.marks.unwrappedCode(read) : read;
			// Held as the right side's own type where the target is untyped: the write converts it as `=` does.
			const vt = isUntyped(spelledType(t)) && !['Void', 'Any?'].includes(this.typeOf(e.right)) ? this.typeOf(e.right) : t;
			const given = `${this.marks.tryBefore(this.tryPrefix(e.right), this.stored(e.right, e.left, vt))}`,
				current = `${this.marks.tryBefore(this.tryPrefix(e.left), this.expr(e.left))}`;
			this.subst.set(e.right, value);
			this.heldValues.set(e.right, vt);
			try {
				const assign = this.assignment(assignmentOf(e, e.left, e.right));
				return { type: t, code: `let ${read} = ${current}; if ${test} { let ${value}: ${vt} = ${given}; ${this.tryPrefix(e)}${assign}; return ${value} }; return ${kept}` };
			} finally {
				this.subst.delete(e.right);
				this.heldValues.delete(e.right);
			}
		}
		const value = this.fresh('__value');
		const left = ts.isBinaryExpression(e) ? e.left : (e as ts.PrefixUnaryExpression).operand;
		const t = this.typeOf(e);
		let computed: string,
			given = value,
			old = '';
		if (ts.isBinaryExpression(e)) computed = this.entryRead(left, () => this.binary(asOperation(e)));
		else {
			const u = e as ts.PrefixUnaryExpression | ts.PostfixUnaryExpression;
			const o = this.fresh('__old');
			computed = `${o} ${u.operator === K.PlusPlusToken ? '+' : '-'} 1`;
			old = `let ${o}: ${t} = ${this.tryPrefix(left)}${this.entryRead(left, () => (this.typeOf(left) === 'JSBigInt' ? this.expr(left) : this.toNumber(left)))}; `;
			if (ts.isPostfixUnaryExpression(e)) given = o;
		}
		this.subst.set(e, value);
		try {
			return { type: t, code: `${old}let ${value}: ${t} = ${this.tryPrefix(e)}${computed}; ${this.tryPrefix(e)}${this.assignment(assignmentOf(e, left, e))}; return ${given}` };
		} finally {
			this.subst.delete(e);
		}
	},

	entryRead(this: Translator, e: ts.Expression, f: () => string): string {
		const target = this.recordEntry(e);
		if (!target) return f();
		this.subst.set(target, this.marks.unwrappedCode(ts.isElementAccessExpression(target) ? this.expr(target) : this.lvalue(target)));
		try {
			return f();
		} finally {
			this.subst.delete(target);
		}
	},

	/** A member of an untyped object as an update's target: the object and the key, each evaluated once. */
	untypedMember(this: Translator, x: ts.Expression): { object: string; key: string } | null {
		while (ts.isParenthesizedExpression(x)) x = x.expression;
		if (ts.isPropertyAccessExpression(x) && (this.isAny(x.expression) || this.isExpando(x))) return { object: this.expr(x.expression), key: swiftString(x.name.text) };
		if (ts.isElementAccessExpression(x) && this.isAny(x.expression)) return { object: this.expr(x.expression), key: this.propertyKey(x.argumentExpression) };
		return null;
	},

	/** `o.k op= v` on an untyped object: `value` makes the new value of the old one (`__old`). */
	untypedUpdate(this: Translator, member: { object: string; key: string }, value: string, throws = true): string {
		return `${RT.jsUpdate}(${member.object}, ${member.key}) { (__old: Any?) throws -> Any? in ${throws ? 'try ' : ''}${value} }`;
	},

	/** A write of `value` to a setter with a throwing body (`throwingWrite`): a call of that body. */
	throwingWriteCode(this: Translator, left: ts.Expression, value: string): string | null {
		if (!ts.isPropertyAccessExpression(left) || !this.throwingWrite(left)) return null;
		const place = this.lvalue(left);
		const member = `.${this.memberName(left)}`;
		return place.endsWith(member) ? `${place.slice(0, -member.length)}.${throwingSetter(left.name.text)}(${value})` : null;
	},

	/** `left = right` (also the assignment `??=` and `||=` make). */
	assignment(this: Translator, e: ts.BinaryExpression): string {
		const left = e.left,
			right = e.right;
		// A right side the translation converted already (`subst`) is not given again.
		const checks = assignedTo(left, right) && !this.subst.has(right);
		const fnObject = ts.isPropertyAccessExpression(left) ? this.functionObjectOf(left) : null;
		if (fnObject && e.operatorToken.kind === ts.SyntaxKind.EqualsToken) return `${fnObject}[jsKey: ${swiftString((left as ts.PropertyAccessExpression).name.text)}] = ${this.stored(right, left, 'Any?', checks)}`;
		if (fnObject) throw this.error(e, `${ts.tokenToString(e.operatorToken.kind)} on a function's property`);
		if (ts.isIdentifier(left)) {
			const decl = this.resolve(left)?.valueDeclaration;
			if (decl && ts.isVariableDeclaration(decl) && this.facts.tdzBindings().has(decl) && !(decl.parent.flags & ts.NodeFlags.Const)) {
				const raw = this.refName(left).replace(/`/g, '');
				const lt = this.declaredTypeOf(left) ?? this.typeOf(left);
				if (e.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
					return `__tdz_set_${raw}(${this.stored(right, left, lt, checks)})`;
				}
				const op = ({ [ts.SyntaxKind.PlusEqualsToken]: '+', [ts.SyntaxKind.MinusEqualsToken]: '-', [ts.SyntaxKind.AsteriskEqualsToken]: '*', [ts.SyntaxKind.SlashEqualsToken]: '/' } as Partial<Record<ts.SyntaxKind, string>>)[e.operatorToken.kind];
				if (op) {
					const rhs = op === '+' && lt === 'String' ? this.str(right) : this.coerce(right, lt);
					return this.marks.ownTried(`{ () throws -> ${lt} in let __v = try __tdz_get_${raw}() ${op} (${this.tryPrefix(right)}${rhs}); try __tdz_set_${raw}(__v); return __v }()`);
				}
			}
		}
		const nullish = e.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(left) ? this.states.nullishRead(left) : null;
		if (nullish) return this.marks.assignedCode(this.refName(left as ts.Identifier), this.stored(right, left, this.nullishSlotType(nullish), checks));
		const field = ts.isPropertyAccessExpression(left) && left.expression.kind !== ts.SyntaxKind.SuperKeyword ? this.states.nullishRead(left) : this.states.nullishKeyedField(left);
		if (field) {
			if (e.operatorToken.kind !== ts.SyntaxKind.EqualsToken) throw this.error(e, 'a compound assignment to a slot that may be null or undefined both');
			if (this.throwingWrite(left)) {
				const call = this.throwingWriteCode(left, this.stored(right, left, this.nullishSlotType(field), checks));
				if (call) return call;
			}
			const place = this.place(left);
			return this.marks.assignedCode(place.code, this.stored(right, left, this.nullishSlotType(field), checks), place.throws);
		}
		// App mode: `Button.prototype.recycleNativeView = 'never'`: the class's prototype object's, which script reads through.
		if (!this.library && ts.isPropertyAccessExpression(left) && ts.isPropertyAccessExpression(left.expression) && left.expression.name.text === 'prototype') {
			const sym = this.resolve(left.expression.expression);
			if (sym && sym.flags & ts.SymbolFlags.Class) {
				const cls = this.type(this.checker.getDeclaredTypeOfSymbol(sym), e).replace(/<.*$/, '');
				return `JSPrototypes.of(${cls}.self)[${swiftString(left.name.text)}] = ${this.stored(right, left, 'Any?', checks)}`;
			}
		}
		if (ts.isPropertyAccessExpression(left) && this.framework.signalKind(this.symbolName(left.expression)) === 'ref' && left.name.text === 'value') {
			const place = this.place(left);
			return this.marks.assignedCode(place.code, this.signalWrite(left.expression, right, this.typeOf(left), checks, left), place.throws);
		}
		const takesAny = ts.isPropertyAccessExpression(left) && (this.checker.getSymbolAtLocation(left.name)?.declarations ?? []).some((d) => ts.isSetAccessorDeclaration(d) && !d.getSourceFile().isDeclarationFile && this.setterTakesAny(d));
		// `super.style = value` over the kit's `__set_style`: the kit's body, since its property calls this class's override.
		const enclosing = ts.findAncestor(left, ts.isClassLike);
		const overKitSetter = !takesAny && !this.library && !!enclosing && ts.isPropertyAccessExpression(left) && left.expression.kind === ts.SyntaxKind.SuperKeyword && (this.checker.getSymbolAtLocation(left.name)?.declarations ?? []).every((d) => d.getSourceFile().isDeclarationFile) && this.baseSetterMethod(enclosing, left.name.text);
		if (takesAny || overKitSetter) {
			const place = this.lvalue(left);
			const member = `.${ident(left.name.text)}`;
			if (place.endsWith(member)) return `${place.slice(0, -member.length)}.__set_${left.name.text.replace(/\W/g, '_')}(${this.stored(right, left, 'Any?', checks)})`;
		}
		const throwing = this.throwingWrite(left) && this.throwingWriteCode(left, this.stored(right, left, this.declaredTypeOf(left) ?? this.typeOf(left), checks));
		if (throwing) return throwing;
		if (e.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(left) && !(this.checker.getSymbolAtLocation(left.name)?.declarations?.length) && !left.name.text.startsWith('#') && !byKey(this, left) && this.isObjectRef(left.expression)) {
			const recvRaw = this.expr(left.expression);
			const recv = ts.isIdentifier(left.expression) && !!(this.resolve(left.expression)?.flags! & ts.SymbolFlags.Class) && !recvRaw.endsWith('.self') ? `${recvRaw}.self` : recvRaw;
			return this.marks.ownTried(`${RT.jsSet}(${recv}, ${swiftString(left.name.text)}, ${this.stored(right, left, 'Any?', checks)})`);
		}
		if (ts.isArrayLiteralExpression(left) || ts.isObjectLiteralExpression(left)) {
			// Its value is the value assigned from (`result = [a, b] = list`).
			let bare = right;
			while (ts.isParenthesizedExpression(bare)) bare = bare.expression;
			if (ts.isObjectLiteralExpression(bare)) throw this.error(left, 'a destructuring assignment of an object literal used as a value');
			return this.patternAssignment(left, right, true, this.throwsInfo.expr(e));
		}
		// Lenient code: null assigned to a local of a native struct declared without a value, which Swift holds implicitly unwrapped, is no struct.
		if (this.lenient && isNullish(right) && ts.isIdentifier(left) && this.native.isStructType(this.typeOf(left))) {
			const d = this.resolve(left)?.valueDeclaration;
			if (d && ts.isVariableDeclaration(d) && !d.initializer && !ts.isSourceFile(d.parent.parent.parent)) return this.marks.assignedCode(this.expr(left), 'nil');
		}
		if (ts.isPropertyAccessExpression(left) && this.isAddedMember(left)) {
			const target = this.checker.getNonNullableType(this.checker.getTypeAtLocation(left.expression));
			if (target.isIntersection() && target.types.some((t) => this.native.type(t))) {
				return `${RT.jsNativeSet}(${this.expr(left.expression)}, ${swiftString(left.name.text)}, ${this.stored(right, left, 'Any?', checks)})`;
			}
			return `(${this.expr(left.expression)} as JSDynamic)[jsKey: ${swiftString(left.name.text)}] = ${this.stored(right, left, 'Any?', checks)}`;
		}
		if (ts.isPropertyAccessExpression(left) && this.isNativeExpando(left)) return `${RT.jsSetNativeExpando}(${this.expr(left.expression)}, ${swiftString(left.name.text)}, ${this.stored(right, left, 'Any?', checks)})`;
		if (ts.isPropertyAccessExpression(left) && (this.isExpando(left) || this.core.isUntypedMember(left.expression))) {
			const recvRaw = this.expr(left.expression);
			const recv = ts.isIdentifier(left.expression) && !!(this.resolve(left.expression)?.flags! & ts.SymbolFlags.Class) && !recvRaw.endsWith('.self') ? `${recvRaw}.self` : recvRaw;
			return `${RT.jsSet}(${recv}, ${swiftString(left.name.text)}, ${this.stored(right, left, 'Any?', checks)})`;
		}
		if (ts.isPropertyAccessExpression(left)) {
			const special = this.untypedThis.has(left.expression) ? null : (this.core.assign(left, right) ?? this.native.assign(left, right));
			if (special) return special;
			if (left.expression.kind !== ts.SyntaxKind.SuperKeyword && this.isInstanceMethod(left.name)) return `${RT.jsExpandoSet}(${this.expr(left.expression)}, ${swiftString(left.name.text)}, ${this.stored(right, left, 'Any?', checks)})`;
		}
		if (ts.isPropertyAccessExpression(left) && !this.library && this.typeOf(left.expression).replace(/[?!]$/, '') === 'JSWorker' && (left.name.text === 'onmessage' || left.name.text === 'onerror')) {
			return `${RT.jsSet}(${this.expr(left.expression)}, ${swiftString(left.name.text)}, ${this.stored(right, left, 'Any?', checks)})`;
		}
		if (ts.isPropertyAccessExpression(left) && (this.isAny(left.expression) || isNamed(spelledType(this.typeOf(left.expression)), 'JSObject'))) {
			const recvRaw = this.expr(left.expression);
			const recv = ts.isIdentifier(left.expression) && !!(this.resolve(left.expression)?.flags! & ts.SymbolFlags.Class) && !recvRaw.endsWith('.self') ? `${recvRaw}.self` : recvRaw;
			return `${RT.jsSet}(${recv}, ${swiftString(left.name.text)}, ${this.stored(right, left, 'Any?', checks)})`;
		}
		// An array written at a key that may be no index (`frames[time]`, time untyped): as script writes it.
		if (ts.isElementAccessExpression(left) && isKit(spelledType(this.typeOf(left.expression).replace(/[?!]$/, '')), 'JSArray') && this.typeOf(left.argumentExpression).replace(/[?!]$/, '') !== 'Double') return `${RT.jsSet}(${this.expr(left.expression)}, ${this.propertyKey(left.argumentExpression)}, ${this.stored(right, left, 'Any?', checks)})`;
		// A homogeneous Swift tuple indexed dynamically (`next[startIndex] = start`): switch on the integer index.
		if (ts.isElementAccessExpression(left) && this.typeOf(left.expression).startsWith('(') && this.checker.isTupleType(this.checker.getNonNullableType(this.checker.getTypeAtLocation(left.expression)))) {
			const parts = splitTopLevel(this.typeOf(left.expression).slice(1, -1));
			if (parts.length && parts.every((x) => x === parts[0])) {
				const recv = this.expr(left.expression);
				const idx = this.toNumber(left.argumentExpression);
				const val = this.stored(right, left, parts[0], checks);
				const cases = parts.map((_, k) => `case ${k}: ${recv}.${k} = __v`).join('; ');
				return `{ (__i: Int, __v: ${parts[0]}) -> ${parts[0]} in switch __i { ${cases}; default: break }; return __v }(Int(${idx}), ${val})`;
			}
		}
		if (ts.isElementAccessExpression(left) && (this.isAny(left.expression) || isNamed(spelledType(this.typeOf(left.expression)), 'JSObject') || isIndexableTypeParameter(left.expression, this.checker))) return `${RT.jsSet}(${this.coerce(left.expression, 'Any?')}, ${this.propertyKey(left.argumentExpression)}, ${this.stored(right, left, 'Any?', checks)})`;
		if (methodValues(this, left) && this.holdsMethods(left) && this.carriesMethod(right)) {
			const place = this.place(left);
			return this.marks.assignedCode(place.code, this.expr(right), place.throws);
		}
		if (ts.isPropertyAccessExpression(left) && this.untypedWrite(left, right) && !(left.expression.kind === ts.SyntaxKind.ThisKeyword && ts.findAncestor(left, ts.isConstructorDeclaration))) return `${RT.jsSet}(${this.expr(left.expression)}, ${swiftString(left.name.text)}, ${notedField(this.states, left) ? this.stored(right, left, 'Any?', checks) : this.expr(right)})`;
		const keyed = ts.isPropertyAccessExpression(left) && !this.lenient && !this.library ? this.states.nullishShapeField(left, true) : null;
		if (keyed) return `${RT.jsSet}(${this.expr((left as ts.PropertyAccessExpression).expression)}, ${swiftString(keyed)}, ${this.stored(right, left, 'Any?', checks)})`;
		if (isArrayLengthWrite(left, right, this.checker)) return `${this.expr(left.expression)}.jsSetLength(checked: ${this.toNumber(right)})`;
		const element = ts.isElementAccessExpression(left) && this.states.nullishElements(left.expression) ? this.elementTypeOf(left.expression) : null;
		// `record.k = v` or `record[k] = v` writes the record's entry, of the type the record holds (a function held untyped, as `record['k']` holds it).
		const entry =
			(ts.isPropertyAccessExpression(left) && byKey(this, left)) || (ts.isElementAccessExpression(left) && isKit(spelledType(this.typeOf(left.expression).replace(/\?$/, '')), 'JSRecord'))
				? /^JSRecord<(.*)>\??$/.exec(this.typeOf(left.expression))?.[1]
				: undefined;
		const place = this.place(left);
		// A field held erased by its type parameter (`value: V | null`) holds any value, script's null as `jsNull`.
		const erasedField = ts.isPropertyAccessExpression(left) && this.convertingMember(left)?.arm === 'param' ? 'Any?' : undefined;
		let targetType = element ?? entry ?? erasedField ?? this.declaredTypeOf(left) ?? this.typeOf(left);
		if (!this.library && ts.isPropertyAccessExpression(left) && left.name.text === 'stack' && (this.typeOf(left.expression).replace(/[?!]$/, '') === 'JSError' || this.isErrorObject(left.expression))) targetType = 'String';
		// A lenient class's function field is held optional (`fieldType`): a function that may be missing is stored as it is.
		let fnField = ts.isPropertyAccessExpression(left) && isFunctionType(targetType.replace(/^\((.*)\)[?!]$/, '$1')) ? this.checker.getSymbolAtLocation(left.name)?.valueDeclaration : undefined;
		if (fnField && fnField.getSourceFile().isDeclarationFile && ts.isPropertyAccessExpression(left)) {
			const compiledCls = this.compiledCounterpart(this.checker.getNonNullableType(this.checker.getTypeAtLocation(left.expression)).getSymbol());
			const compiledProp = compiledCls ? this.checker.getDeclaredTypeOfSymbol(compiledCls).getProperty(left.name.text)?.valueDeclaration : undefined;
			if (compiledProp && !compiledProp.getSourceFile().isDeclarationFile) fnField = compiledProp;
		}
		if (fnField && ts.isPropertyDeclaration(fnField) && !fnField.getSourceFile().isDeclarationFile) targetType = this.inFile(fnField.getSourceFile().fileName, () => this.lenientRef(this.typeOf(fnField.name)));
		return this.marks.assignedCode(place.code, this.stored(right, left, targetType, checks), place.throws);
	},
};
