// Declarations as Kotlin: declaration lists, variables and how they are held, and bindings of destructured values.
import ts from 'typescript';
import { awaitSlot, type AwaitSlot } from '../semantics/placement.ts';
import { assignsTo, functionTypeParts, ident, isFunctionType, isNullable, kotlinString, optionalType, refersTo, RT } from './syntax.ts';
import type { Translator } from './translator.ts';
import { redeclaredVar } from '../semantics/ast.ts';
import { givenBy, onlyNullOrPresent, reassigned } from '../semantics/nullish.ts';
import { classStaticsPattern, isConstant, prototypeAlias } from '../semantics/lang.ts';
import { isStatic } from '../semantics/throws.ts';
import { programBase } from '../semantics/classes.ts';
import { destructuredKey } from '../semantics/destructuring.ts';
import { isKit, isNamed, isUntyped, spelledType } from '../semantics/types.ts';

export const declarationsMethods = {
	/**
	 * Whether a function-local `let s = ...` of type `String` is only ever mutated via statement-level `s += ...`
	 * (at least once inside a loop) and never captured by a closure: safe to back with a `StringBuilder` to avoid O(N^2) copies.
	 */
	isStringBuilderLocal(this: Translator, d: ts.VariableDeclaration): boolean {
		if (!ts.isIdentifier(d.name) || !d.initializer) return false;
		const ownerFn = ts.findAncestor(d, (n): n is ts.FunctionLikeDeclaration => ts.isFunctionLike(n) && 'body' in n && !!(n as ts.FunctionLikeDeclaration).body);
		if (!ownerFn || !ownerFn.body || ts.isConstructorDeclaration(ownerFn) || ts.isSourceFile(d.parent.parent.parent)) return false;
		const sym = this.checker.getSymbolAtLocation(d.name);
		if (!sym || (sym.declarations?.length ?? 0) !== 1) return false;
		let appendedInLoop = false;
		let disqualified = false;
		const visit = (n: ts.Node, inNestedFn: boolean, inLoop: boolean): void => {
			if (disqualified) return;
			if (n !== ownerFn && (ts.isFunctionLike(n) || ts.isClassLike(n))) {
				ts.forEachChild(n, (c) => visit(c, true, inLoop));
				return;
			}
			if (ts.isIdentifier(n) && n !== d.name) {
				const p = n.parent;
				if ((ts.isPropertyAccessExpression(p) && p.name === n) || ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)) && p.name === n)) return;
				if (this.checker.getSymbolAtLocation(n) === sym) {
					if (inNestedFn || (ts.isShorthandPropertyAssignment(p) && p.name === n)) {
						disqualified = true;
						return;
					}
					if (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
						if (p.operatorToken.kind !== ts.SyntaxKind.PlusEqualsToken || !ts.isExpressionStatement(p.parent)) {
							disqualified = true;
							return;
						}
						// Reject `s += ...s...` self-append edge case.
						let readsSelf = false;
						const checkRhs = (x: ts.Node): void => {
							if (ts.isIdentifier(x) && this.checker.getSymbolAtLocation(x) === sym) readsSelf = true;
							if (!readsSelf) ts.forEachChild(x, checkRhs);
						};
						checkRhs(p.right);
						if (readsSelf) {
							disqualified = true;
							return;
						}
						if (inLoop) appendedInLoop = true;
						return;
					}
					if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) {
						if (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken) {
							disqualified = true;
							return;
						}
					}
					if ((ts.isForInStatement(p) || ts.isForOfStatement(p)) && p.initializer === n) {
						disqualified = true;
						return;
					}
					if (ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadAssignment(p) || ts.isSpreadElement(p)) {
						let up: ts.Node = p;
						while (ts.isArrayLiteralExpression(up) || ts.isObjectLiteralExpression(up) || ts.isPropertyAssignment(up) || ts.isSpreadAssignment(up) || ts.isSpreadElement(up)) up = up.parent;
						if (ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.EqualsToken && up.left.pos <= n.pos && n.end <= up.left.end) {
							disqualified = true;
							return;
						}
					}
				}
			}
			const nextLoop = inLoop || ts.isIterationStatement(n, false);
			ts.forEachChild(n, (c) => visit(c, inNestedFn, nextLoop));
		};
		visit(ownerFn.body, false, false);
		return appendedInLoop && !disqualified;
	},

	declarationList(this: Translator, list: ts.VariableDeclarationList, lowered: boolean): string {
		const constant = !!(list.flags & ts.NodeFlags.Const);
		// A `let` or `var` set once, where it is declared, is a constant too.
		const once = (d: ts.VariableDeclaration) =>
			(!lowered || ts.isForStatement(list.parent)) &&
			!!d.initializer &&
			ts.isIdentifier(d.name) &&
			!redeclaredVar(d, this.checker) &&
			(this.checker.getSymbolAtLocation(d.name)?.declarations?.length ?? 0) === 1 &&
			!assignsTo(
				ts.findAncestor(d, (n) => ts.isFunctionLike(n) || ts.isSourceFile(n))!,
				this.checker.getSymbolAtLocation(d.name),
				this.checker,
			);
		return list.declarations.map((d) => this.declaration(d, constant || once(d), lowered)).join('\n');
	},

	declaration(this: Translator, d: ts.VariableDeclaration, constant: boolean, lowered: boolean): string {
		const i = this.indent;
		const extension = this.native?.extensionClass(d);
		if (extension) return extension;
		if (this.patterns.requiredCore(d) || this.native?.isClassAlias(d) || prototypeAlias(this, d)) return '';
		if (ts.isIdentifier(d.name)) {
			// A variable only ever undefined (this platform's half of `__APPLE__ ? x : undefined`) holds any value; `const x = expr as never` takes the operand's type.
			const asNeverInit = d.initializer && ts.isAsExpression(d.initializer) && d.initializer.type.kind === ts.SyntaxKind.NeverKeyword ? d.initializer.expression : null;
			const rawType = this.typeOf(d.name);
			let t = rawType === 'Unit' ? 'Any?' : rawType === 'Nothing' && asNeverInit ? this.typeOf(asNeverInit) : rawType;
			if (!this.library && rawType !== 'Unit' && isUntyped(spelledType(t))) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.untypedDecls.add(sym);
			}
			const initExpr = rawType === 'Nothing' && asNeverInit ? asNeverInit : d.initializer;
			// Non-strict `a ?? b` where `a` (`Page`, `masonkit.View`) is a subclass/impl of `b` (`View`, `masonkit.Element`): widen to `b`.
			if (initExpr && ts.isBinaryExpression(initExpr) && initExpr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
				const rt = this.typeOf(initExpr.right).replace(/\?$/, '');
				const lt = t.replace(/\?$/, '');
				if (lt !== rt && (this.core?.kitExtends?.(lt, rt) || (lt.includes('.') && rt.includes('.') && this.native?.isSubtype?.(lt, rt)))) {
					t = isNullable(t) || isNullable(this.typeOf(initExpr.right)) ? optionalType(rt) : rt;
					const sym = this.resolve(d.name);
					if (sym) this.undefinedVars.set(sym, t);
				}
			}
			// A Java `List<T>` getter stored in a local typed `MutableList<T>?`: keep Kotlin's `List<T>?`.
			if (initExpr && /^MutableList<.*>\??$/.test(t) && ts.isCallExpression(initExpr) && this.native?.call(initExpr)) {
				t = t.replace(/^MutableList</, 'List<');
			}
			const parts = this.literalFunctionLocal(d) ? functionTypeParts(t) : null;
			if (parts) t = `(${parts.params.map((p) => (this.isObjectType(p) ? optionalType(p) : p)).join(', ')}) -> ${parts.ret}`;
			const name = ident(d.name.text);
			if (this.forwardDeclared.has(d) || this.scopedDeclared.has(d)) return initExpr ? `${i}${ident(this.topName(d, d.name.text))} = ${this.stored(initExpr, d, t)}` : '';
			// `var m` again in the same block, or a module's `var` again in a nested block: the same variable, assigned.
			if (redeclaredVar(d, this.checker)) return initExpr ? `${i}${this.lvalue(d.name)} = ${this.stored(initExpr, d, t)}` : '';
			if (this.states.nullishHeld(d)) return `${i}${constant && (!lowered || ts.isForStatement(d.parent.parent)) ? 'val' : 'var'} ${name}: ${t} = ${initExpr ? this.stored(initExpr, d, t) : 'JSNullish.Undefined'}`;
			// `weakRef.get()` / `weakRef.deref()` returns nullable `T?` in Kotlin even where lenient/plugin TypeScript types it non-null.
			const weakInit = !!initExpr && ts.isCallExpression(initExpr) && ts.isPropertyAccessExpression(initExpr.expression) && ['get', 'deref'].includes(initExpr.expression.name.text) && /^JSWeakRef</.test(this.typeOf(initExpr.expression.expression).replace(/\?$/, ''));
			if (weakInit && !lowered && !isNullable(t) && !isUntyped(spelledType(t))) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				return `${i}${constant ? 'val' : 'var'} ${name}: ${optionalType(t)} = ${this.stored(initExpr!, d, optionalType(t))}`;
			}
			const nullInit = !!initExpr && (initExpr.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(initExpr) && initExpr.text === 'undefined'));
			if ((nullInit || (!d.initializer && !lowered)) && (this.pluginFiles.has(d.getSourceFile().fileName) || isFunctionType(t)) && !isNullable(t) && (this.isObjectType(t) || isFunctionType(t))) {
				// Unset (or `null`) in code checked without strictNullChecks: nullable, unwrapped where it is read.
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				return `${i}var ${name}: ${optionalType(t)} = null`;
			}
			// Library mode: a string, number or boolean given a value whose nil is null (`libraryNull`): nullable.
			if (this.library && !lowered && ['String', 'Double', 'Boolean'].includes(t) && this.states.libraryNullVariable(d.name)?.only) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				return d.initializer ? `${i}${constant ? 'val' : 'var'} ${name}: ${optionalType(t)} = ${this.stored(d.initializer, d, optionalType(t))}` : `${i}var ${name}: ${optionalType(t)} = null`;
			}
			// Library mode: a string declared unset and set null somewhere (`let uri: string; ... uri = null`): null until set, as Java takes it.
			if (this.library && !d.initializer && !lowered && t === 'String' && this.assignedNull(d)) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				return `${i}var ${name}: String? = null`;
			}
			// Library mode (and lenient/plugin code): `a ?? null`, `a || null`: nullable, whatever the type (unchecked for null) says.
			const orNull = !!d.initializer && ts.isBinaryExpression(d.initializer) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(d.initializer.operatorToken.kind) && d.initializer.right.kind === ts.SyntaxKind.NullKeyword;
			if ((this.library || this.inPluginFile(d) || this.lenient || this.lenientApp) && orNull && !lowered && !t.endsWith('?') && t !== 'Any' && (this.isObjectType(t) || isFunctionType(t) || ['String', 'Double', 'Boolean'].includes(t))) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				return `${i}${constant ? 'val' : 'var'} ${name}: ${optionalType(t)} = ${this.stored(d.initializer!, d, optionalType(t))}`;
			}
			// Library mode: `const title = view['title'] as string`, `let result = this._cache[key]`: nullable, as the member may be missing.
			const recordRead = !!d.initializer && ts.isElementAccessExpression(d.initializer) && !d.initializer.questionDotToken && (/^JSRecord<.*>\??$/.test(this.typeOf(d.initializer.expression)) || (this.isAny(d.initializer.expression) && ['String', 'Double', 'Boolean'].includes(t))) && !isNullable(t) && t !== 'Any';
			// So is a function read from an untyped object (`const getItem = (<ItemsSource>src).getItem`), which it may lack.
			let read = d.initializer;
			while (read && (ts.isParenthesizedExpression(read) || ts.isAsExpression(read) || ts.isTypeAssertionExpression(read))) read = read.expression;
			const untypedRead = (x: ts.Expression): boolean => {
				while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isTypeAssertionExpression(x)) x = x.expression;
				if (ts.isPropertyAccessExpression(x)) return this.isAny(x.expression);
				if (ts.isBinaryExpression(x) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(x.operatorToken.kind)) return untypedRead(x.left) || untypedRead(x.right);
				if (ts.isConditionalExpression(x)) return untypedRead(x.whenTrue) || untypedRead(x.whenFalse);
				return false;
			};
			const untypedFunction = !!read && isFunctionType(t) && untypedRead(read);
			if (d.initializer && !lowered && ((this.library && (this.untypedAssertion(d.initializer) || untypedFunction)) || (recordRead && (this.library || this.pluginFiles.has(d.getSourceFile().fileName))))) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				return `${i}${constant ? 'val' : 'var'} ${name}: ${optionalType(t)} = ${this.stored(d.initializer, d, optionalType(t))}`;
			}
			// Library mode (and lenient/plugin code): a call's `string | null`, compared with null: nullable.
			const call = read && ts.isCallExpression(read) ? this.checker.getResolvedSignature(read)?.declaration : undefined;
			if (d.initializer && !lowered && ['String', 'Double', 'Boolean'].includes(t) && ((this.library && this.nullablePrimitiveReturn(call) && this.testedForUndefined(d)) || (!this.library && call && !ts.isJSDocSignature(call) && this.returnTypeOf(call as ts.SignatureDeclaration) === optionalType(t) && (this.testedForUndefined(d) || this.inPluginFile(d))))) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				return `${i}${constant ? 'val' : 'var'} ${name}: ${optionalType(t)} = ${this.stored(d.initializer, d, optionalType(t))}`;
			}
			// Library mode: a copy of a getter's `string | undefined` the code tests or unsets (`namespace = undefined`): nullable.
			if (this.library && read && ts.isPropertyAccessExpression(read) && !lowered && ['String', 'Double', 'Boolean'].includes(t) && isNullable(this.declaredTypeOf(read) ?? '') && (this.testedForUndefined(d) || this.assignedNull(d))) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				return `${i}${constant ? 'val' : 'var'} ${name}: ${optionalType(t)} = ${this.stored(d.initializer!, d, optionalType(t))}`;
			}
			// Library mode: `a && b`, compared with null: whatever `b`'s type, null where `a` is.
			if (this.library && read && ts.isBinaryExpression(read) && read.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && !lowered && ['String', 'Double', 'Boolean'].includes(t) && this.testedForUndefined(d)) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				return `${i}${constant ? 'val' : 'var'} ${name}: ${optionalType(t)} = ${this.stored(d.initializer!, d, optionalType(t))}`;
			}
			// Library mode: a registered property's string, number or boolean (`const title = this.title`), compared with undefined:
			// undefined while unset, which its accessor reads as the type's zero.
			const registered = read && ts.isPropertyAccessExpression(read) ? this.resolve(read.name)?.valueDeclaration : undefined;
			if (this.library && read && ts.isPropertyAccessExpression(read) && !lowered && ['String', 'Double', 'Boolean'].includes(t) && registered && ts.isPropertyDeclaration(registered) && ts.isClassLike(registered.parent) && (this.properties?.isRegistered(registered.parent, read.name.text) || this.properties?.isRegisteredAnywhere(read.name.text)) && this.testedForUndefined(d)) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				const value = `${RT.jsExpandoGet}(${this.expr(read.expression)}, ${kotlinString(read.name.text)})`;
				return `${i}${constant ? 'val' : 'var'} ${name}: ${optionalType(t)} = ${t === 'String' ? `${RT.jsStringOrNull}(${value})` : `(${value} as? ${t})`}`;
			}
			// A plugin's copy of a value declared nullable (`const side = this.mShowingSide`), a ternary/fallback with a nullable branch,
			// or a core/native value kept nullable for this binding (`const styleScope = currentPage._styleScope` or `currentPage['_styleScope']`): nullable as well.
			const isNullableInit = (x: ts.Expression): boolean => {
				const b = ts.skipParentheses(x);
				if (b.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(b) && b.text === 'undefined')) return true;
				if (ts.isConditionalExpression(b)) return isNullableInit(b.whenTrue) || isNullableInit(b.whenFalse);
				if (ts.isBinaryExpression(b) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(b.operatorToken.kind)) return isNullableInit(b.right);
				if (ts.isBinaryExpression(b) && b.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return isNullableInit(b.left) || isNullableInit(b.right);
				if (!this.library && (ts.isPropertyAccessExpression(b) || ts.isElementAccessExpression(b)) && !!this.core?.isNullableProperty?.(b)) return true;
				if (isNullable(this.declaredTypeOf(b) ?? '')) return true;
				if (ts.isCallExpression(b)) {
					const rd = this.checker.getResolvedSignature(b)?.getDeclaration();
					if (rd && !ts.isJSDocSignature(rd) && !rd.getSourceFile().isDeclarationFile && isNullable(this.returnTypeOf(rd as ts.SignatureDeclaration))) return true;
				}
				return false;
			};
			if (d.initializer && !lowered && !isNullable(t) && t !== 'Any' && !isUntyped(spelledType(t)) && (((this.pluginFiles.has(d.getSourceFile().fileName) || this.lenient || this.lenientApp) && isNullableInit(d.initializer)) || (!this.library && this.states.nilKept(d.initializer)))) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				this.noteNullVar(d);
				return `${i}${constant ? 'val' : 'var'} ${name}: ${optionalType(t)} = ${this.stored(d.initializer, d, optionalType(t))}`;
			}
			// A plugin's object variable that code assigns again (`parent = parent.parent` until there is none): nullable as well.
			if (d.initializer && !constant && !lowered && this.pluginFiles.has(d.getSourceFile().fileName) && !t.endsWith('?') && this.isObjectType(t) && !isFunctionType(t)) {
				const sym = this.checker.getSymbolAtLocation(d.name);
				if (sym) this.nullableDecls.add(sym);
				return `${i}var ${name}: ${optionalType(t)} = ${this.stored(d.initializer, d, optionalType(t))}`;
			}
			// A literal first value nothing reads (`let fps = 0` set again before any read) is left out.
			const deadLiteral = !!d.initializer && !constant && isConstant(d.initializer) && !this.pluginFiles.has(d.getSourceFile().fileName);
			const set = (!d.initializer || deadLiteral) && !lowered && !this.asyncCtx ? this.assignedBeforeUse(d) : null;
			if (set) return `${i}${set === 'once' ? 'val' : 'var'} ${name}: ${t}`;
			// Lenient code may read it before any assignment (`let found: boolean; … typeof found`): undefined until assigned.
			if (!d.initializer && (this.lenient || this.lenientApp) && !lowered && ['String', 'Double', 'Boolean'].includes(t) && !this.assignedBeforeUse(d, true)) {
				const sym = this.resolve(d.name);
				if (sym) this.undefinedVars.set(sym, optionalType(t));
				return `${i}var ${name}: ${optionalType(t)} = null`;
			}
			if (!d.initializer) {
				if (isFunctionType(t) && !isNullable(t)) {
					const sym = this.checker.getSymbolAtLocation(d.name);
					if (sym) this.nullableDecls.add(sym);
				}
				return `${i}${lowered || !isNullable(t) ? this.deferredDeclaration(name, t) : `var ${name}: ${t} = null`}`;
			}
			// A value whose functions name it (a function calling itself, a listener removing itself): declared first, so they can.
			if (refersTo(d.initializer, this.checker.getSymbolAtLocation(d.name), this.checker)) {
				return `${i}${isNullable(t) ? `var ${name}: ${t} = null` : this.deferredDeclaration(name, t)}\n${i}${name} = ${this.stored(d.initializer, d, t)}`;
			}
			const maybe = (!lowered || ts.isAwaitExpression(ts.skipOuterExpressions(d.initializer))) && !t.endsWith('?') ? (this.maybeUndefined(d.initializer) ?? (this.states.optionalElementRead(ts.skipOuterExpressions(d.initializer, ts.OuterExpressionKinds.Parentheses)) ? this.expr(d.initializer) : null) ?? (this.states.optionalVariable(d) ? this.heldStore(d, optionalType(t)) : null)) : !t.endsWith('?') && this.states.optionalVariable(d) ? this.heldStore(d, optionalType(t)) : null;
			this.noteNullVar(d);
			if (maybe) {
				const sym = this.resolve(d.name);
				if (sym) this.undefinedVars.set(sym, optionalType(t));
				// An untyped value (`args[1]` of `...args`, or a narrowed `Any?` variable) where the declaration names a type: as that type.
				const untypedInit = this.isAny(d.initializer) || this.untypedElement(d.initializer) || isUntyped(spelledType(this.declaredTypeOf(d.initializer)));
				const read = untypedInit && !isUntyped(spelledType(t)) ? (this.checkedPlacement(d.initializer, optionalType(t), maybe, this.storeSlot(d.initializer, optionalType(t), d)) ?? this.fromAny(maybe, optionalType(t))) : this.nullableArrayAs(maybe, this.typeOf(d.initializer), t);
				return `${i}${constant ? 'val' : 'var'} ${name}: ${optionalType(t)} = ${read}`;
			}
			if (!this.library && !constant && !lowered && !this.asyncCtx && t === 'String' && this.isStringBuilderLocal(d)) {
				const sym = this.checker.getSymbolAtLocation(d.name)!;
				this.stringBuilders.add(sym);
				const init = this.stored(d.initializer, d, 'String');
				return `${i}val ${name} = StringBuilder(${init === '""' ? '' : init})`;
			}
			// An untyped value asserted a Java class its uses need only a superclass of: held as that class, unchecked as script's assertion is.
			const wider = !this.library && ts.isIdentifier(d.name) ? this.widerAsserted(d) : null;
			if (wider) {
				const inner = (ts.skipOuterExpressions(d.initializer, ts.OuterExpressionKinds.Parentheses) as ts.AsExpression).expression;
				return `${i}${constant && (!lowered || ts.isForStatement(d.parent.parent)) ? 'val' : 'var'} ${name}: ${wider} = ${RT.jsUnchecked}<${wider}>(${RT.jsJavaArgument}(${this.coerce(inner, 'Any?')}))`;
			}
			// Library mode: a function value's own Kotlin type, its parameters as lenient as its calls pass them.
			if (this.library && constant && !lowered && (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer)) && d.initializer.parameters.some((p) => this.states.mayBeNull(p))) return `${i}val ${name} = ${this.stored(d.initializer, d, t)}`;
			if (parts && !lowered) {
				let literal = d.initializer;
				while (ts.isParenthesizedExpression(literal)) literal = literal.expression;
				return `${i}val ${name}: ${t} = ${this.closure(literal as ts.ArrowFunction | ts.FunctionExpression)}`;
			}
			const javaArr = !lowered ? this.native?.createdArrayVar?.(d) : null;
			if (javaArr) {
				const arrSym = this.resolve(d.name);
				if (arrSym) this.createdArrays.set(arrSym, { kt: javaArr.kt, desc: javaArr.desc });
				return `${i}${constant ? 'val' : 'var'} ${name}: ${javaArr.kt} = ${javaArr.code}`;
			}
			if (!this.library && t === 'JSArray<Any?>') {
				const sym = this.resolve(d.name);
				if (sym) this.undefinedVars.set(sym, 'JSArray<Any?>');
			}
			return `${i}${constant && (!lowered || ts.isForStatement(d.parent.parent)) ? 'val' : 'var'} ${name}: ${t} = ${this.stored(d.initializer, d, t)}`;
		}
		const statics = this.staticBindings(d, !constant);
		if (statics !== null) return statics;
		const tmp = this.fresh('__d');
		return `${i}val ${tmp}${this.destructured(d.name, d.initializer!)}\n${this.bindTo(d.name, tmp, this.destructuredType(d.name, d.initializer!), !constant)}`;
	},

	/**
	 * A pattern destructuring a class's statics (`classStaticsPattern`): each binding the static read it is
	 * (`Build.FINGERPRINT`). Null where the class is no Java or Kotlin class named by its name.
	 */
	staticBindings(this: Translator, d: ts.VariableDeclaration, mutable: boolean | 'assign'): string | null {
		const bindings = classStaticsPattern(d, this.checker);
		if (!bindings) return null;
		const init = ts.skipOuterExpressions(d.initializer!, ts.OuterExpressionKinds.Parentheses);
		const value = this.expr(init);
		const suffix = '::class.java';
		if (!value.endsWith(suffix) || !/^[\w.`]+$/.test(value.slice(0, -suffix.length))) return null;
		const receiver = value.slice(0, -suffix.length);
		const cls = this.resolve(ts.isPropertyAccessExpression(init) ? init.name : init)?.valueDeclaration;
		const i = this.indent;
		return bindings
			.map(({ name, key, member }) => {
				// Kotlin's companion members are not inherited: a base's static is read on the base.
				const owner = member.declarations![0].parent;
				const read = `${ts.isClassDeclaration(owner) && owner !== cls && !owner.getSourceFile().isDeclarationFile ? this.className(owner) : receiver}.${ident(key)}`;
				if (mutable === 'assign') return `${i}${ident(this.topName(name.parent, name.text))} = ${read}`;
				let t = this.typeOf(name);
				if (this.states.optionalBinding(name)) t = this.bindsOptional(name, t);
				// Library mode: an object a destructuring binds may be undefined: nullable, unwrapped where it is read.
				if (this.library && this.isObjectType(t) && !isNullable(t) && !isFunctionType(t)) {
					const sym = this.checker.getSymbolAtLocation(name);
					if (sym) this.nullableDecls.add(sym);
					t = optionalType(t);
				}
				return `${i}${mutable ? 'var' : 'val'} ${ident(name.text)}: ${t} = ${read}`;
			})
			.join('\n');
	},

	/**
	 * Declarations binding `name` (an identifier or a destructuring pattern) to the Kotlin value `value`.
	 * `type` is `Any?` where the value is untyped whatever the pattern's type says.
	 */
	bindTo(this: Translator, name: ts.BindingName, value: string, type: string, mutable: boolean | 'assign'): string {
		const i = this.indent;
		const kw = mutable === 'assign' ? '' : mutable ? 'var ' : 'val ';
		const declare = (n: ts.Identifier, t: string, v: string) => {
			if (mutable === 'assign') return `${i}${ident(this.topName(n.parent, n.text))} = ${v}`;
			if (this.states.optionalBinding(n)) t = this.bindsOptional(n, t);
			// Lenient code: an object a destructuring binds may be undefined (a field left unset): nullable, unwrapped where it is read.
			if (this.library && ((ts.isObjectBindingPattern(name) && this.isObjectType(t)) || (ts.isArrayBindingPattern(name) && ['String', 'Double', 'Boolean'].includes(t))) && !isNullable(t) && !isFunctionType(t)) {
				const sym = this.checker.getSymbolAtLocation(n);
				if (sym) this.nullableDecls.add(sym);
				return `${i}${kw}${ident(n.text)}: ${optionalType(t)} = ${v}`;
			}
			return `${i}${kw}${ident(n.text)}: ${t} = ${v}`;
		};
		if (ts.isIdentifier(name)) return declare(name, this.typeOf(name), isUntyped(spelledType(type)) && !this.isAny(name) ? this.fromAnyCode(value, this.typeOf(name), true) : value);
		const lines: string[] = [];
		const source = this.checker.getNonNullableType(this.checker.getTypeAtLocation(name));
		let held = (type || this.typeOf(name)).replace(/\?$/, '');
		const count = this.checker.isTupleType(source) ? this.checker.getTypeArguments(source as ts.TypeReference).length : held.startsWith('Pair<') ? 2 : held.startsWith('Triple<') ? 3 : 0;
		// A short tuple Kotlin holds as an array (one with a rest element, or on a recursive alias's cycle) is read as an array;
		// an untyped value (`Any?`) goes through `jsIteratorOf` so null/undefined/non-iterables throw TypeError.
		const tuple = isUntyped(spelledType(held)) || (count <= 3 && isKit(spelledType(held), 'JSArray')) ? 0 : count;
		// An array pattern over a non-array source (e.g. `null`/`undefined`/iterable) iterates through `jsIteratorOf`.
		let iteratedAny = false;
		if (ts.isArrayBindingPattern(name) && !tuple && !isKit(spelledType(held), 'JSArray') && held !== 'JSMatch') {
			const iterTmp = this.fresh('__arr');
			const hasRest = name.elements.some((el) => ts.isBindingElement(el) && !!el.dotDotDotToken);
			lines.push(`${i}val ${iterTmp} = JSArray(ArrayList(${RT.jsIteratorOf}(${value}).${hasRest ? 'jsCollect()' : `jsTake(${name.elements.length})`}))`);
			value = iterTmp;
			held = 'JSArray<Any?>';
			iteratedAny = true;
		}
		if (ts.isObjectBindingPattern(name) && !name.elements.length) return `${i}${RT.jsRequireObjectCoercible}(${value})`;
		// A tuple of more than three elements is an untyped array: each element read as the pattern types it.
		const elementType = (k: number) => this.typeOf((name.elements[k] as ts.BindingElement).name);
		const tupleField = (k: number) => (isUntyped(spelledType(type)) ? this.fromAnyCode(`${RT.jsField}(${value}, "${k}")`, elementType(k), true) : tuple === 2 || tuple === 3 ? `${value}.${['first', 'second', 'third'][k]}` : isUntyped(spelledType(elementType(k))) ? `${value}[${k}]` : this.fromAnyCode(`${value}[${k}]`, elementType(k), true));
		name.elements.forEach((el, k) => {
			if (ts.isOmittedExpression(el)) return;
			if (el.dotDotDotToken) {
				if (ts.isObjectBindingPattern(name)) {
					const taken = name.elements
						.filter((x) => x !== el)
						.map((x) => {
							const key = x.propertyName ?? x.name;
							if (ts.isComputedPropertyName(key)) return this.propertyKey(key.expression);
							if (!ts.isIdentifier(key) && !ts.isStringLiteral(key)) throw this.error(x, 'a computed key beside an object rest pattern');
							return kotlinString(key.text);
						});
					lines.push(this.bindTo(el.name, `${RT.jsObjectRest}(${value}, listOf(${taken.join(', ')}))`, 'Any?', mutable));
					return;
				}
				// A Pair or Triple's fields from here on, as the array the rest element makes.
				if ((tuple === 2 || tuple === 3) && !isUntyped(spelledType(type))) {
					const restType = this.typeOf(el.name).replace(/\?$/, '');
					const args = this.checker.getTypeArguments(source as ts.TypeReference);
					const field = (j: number) => `${value}.${['first', 'second', 'third'][j]}`;
					// What remains is a tuple again (a Pair) where two fields do, else an array.
					const pairLike = /^(Pair|Triple)</.test(restType);
					const element = restType.replace(/^JSArray<(.*)>$/, '$1');
					const fields = Array.from({ length: tuple - k }, (_, j) => (pairLike ? field(k + j) : this.convert(field(k + j), this.type(args[k + j], el), element)));
					lines.push(this.bindTo(el.name, pairLike ? `${restType}(${fields.join(', ')})` : `${RT.jsArrayOf}<${element}>(${fields.join(', ')})`, '', mutable));
					return;
				}
				const restType = ts.isIdentifier(el.name) ? this.typeOf(el.name) : held;
				const sliced = isKit(spelledType(held), 'JSArray') ? this.convert(`${value}.slice(${k}.0)`, held, restType) : this.convert(`JSArray(ArrayList(${RT.jsIteratorOf}(${value}).jsCollect())).slice(${k}.0)`, 'JSArray<Any?>', restType);
				if (ts.isIdentifier(el.name)) {
					lines.push(this.bindTo(el.name, sliced, '', mutable));
				} else {
					const tmp = this.fresh('__d');
					lines.push(`${i}val ${tmp} = ${sliced}`, this.bindTo(el.name, tmp, isKit(spelledType(restType), 'JSArray') ? restType : 'Any?', mutable));
				}
				return;
			}
			let read: string;
			let untypedField = false;
			const t = this.typeOf(el.name);
			const meets = this.states.bindingDefault(el);
			if (ts.isObjectBindingPattern(name)) {
				const key = destructuredKey(el);
				const { read: propRead, directField } = this.kotlinDestructuredProperty(name, el, value, source, type);
				read = propRead;
				if (directField) {
					// Lenient code: a field Kotlin declares nullable (optional, or left unset) binds as its type reads undefined.
					const field = this.checker.getTypeAtLocation(name).getProperty(key);
					const fd = field?.valueDeclaration;
					const lenientOptional = this.lenient && field && (this.nullableDecls.has(field) || (fd && (ts.isPropertySignature(fd) || ts.isPropertyDeclaration(fd)) && fd.questionToken));
					// A field the checker calls present that Kotlin holds nullable (one assigned `null!`): read as present, as script does.
					const heldOptional = !this.lenient && fd && (ts.isPropertyDeclaration(fd) || ts.isParameter(fd)) && isNullable(this.declaredTypeOf(fd.name as ts.Identifier) ?? '');
					const shapeFieldType = this.shapes.named((type || this.typeOf(name)).replace(/\?$/, ''))?.fields.find((f) => f.name === key)?.type ?? (!this.library ? this.shapeOrInterfaceFieldType(name, key) : undefined);
					if (shapeFieldType === 'Any?' || shapeFieldType === 'Unit' || shapeFieldType === 'Unit?' || shapeFieldType === 'Nothing?') untypedField = true;
					if (field && !el.initializer && !isNullable(t) && !isUntyped(spelledType(t)) && t !== 'Unit' && !untypedField && (lenientOptional || heldOptional)) read = this.undefinedAs(read, t);
					// A field emitted untyped (erased generic on a plugin interface/class) destructured as a typed binding: convert from Any?.
					if (field && fd && !el.initializer && !isUntyped(spelledType(t)) && (ts.isPropertySignature(fd) || ts.isPropertyDeclaration(fd)) && isUntyped(spelledType(this.typeOf(fd.name)))) {
						untypedField = true;
						if (ts.isIdentifier(el.name)) read = this.fromAny(read, t);
					}
					if (!el.initializer && shapeFieldType === 'Any?' && !isUntyped(spelledType(t)) && ts.isIdentifier(el.name)) read = this.isTypeParameterName(t.replace(/\?$/, '')) ? this.unchecked(t, read) : this.fromAny(read, t);
					else if (!el.initializer && !this.library && shapeFieldType && !isUntyped(spelledType(t)) && /^JS(?:Array|Record|Map|Set|Promise)</.test(shapeFieldType.replace(/\?$/, '')) && /^JS(?:Array|Record|Map|Set|Promise)</.test(t.replace(/\?$/, '')) && shapeFieldType.replace(/\?$/, '') !== t.replace(/\?$/, '')) {
						read = this.convert(read, shapeFieldType, t);
					}
					// Library mode: a literal the pattern gives untyped fields (`{ m: r, m: g } = { m: … }`) builds them as `Any?`.
					const literal = ts.isVariableDeclaration(name.parent) && name.parent.initializer && ts.isObjectLiteralExpression(name.parent.initializer) ? name.parent.initializer : undefined;
					const built = literal && this.checker.getContextualType(literal)?.getProperty(key);
					if (this.library && built && !isUntyped(spelledType(t)) && isUntyped(spelledType(this.type(this.checker.getTypeOfSymbolAtLocation(built, literal!), literal)))) read = this.fromAnyCode(read, t, true);
				}
			} else if (tuple && isUntyped(spelledType(type)) && !ts.isIdentifier(el.name) && !this.isAny(el.name)) read = `${RT.jsField}(${value}, "${k}")`;
			else if (tuple) read = (isUntyped(spelledType(type)) && ts.isIdentifier(el.name) && !el.initializer && this.checkedBinding(el, `${RT.jsField}(${value}, "${k}")`, elementType(k))) || tupleField(k);
			else if (isUntyped(spelledType(type))) read = `${RT.jsGet}(${value}, "${k}")`;
			else if (meets === 'element') read = `(if (${k}.0 < ${value}.length) ${value}[${k}] else ${this.coerce(el.initializer!, t)})`;
			else {
				// An array pattern past the array's end binds undefined.
				read = (count || !!el.initializer || iteratedAny) && held === 'JSArray<Any?>' && !isUntyped(spelledType(t)) ? this.fromAny(`${value}.element(${k}.0)`, optionalType(t)) : `${value}.element(${k}.0)`;
				if (this.matchGroupBinding(el) && ts.isIdentifier(el.name)) {
					const sym = this.resolve(el.name);
					if (sym) this.undefinedVars.set(sym, 'String?');
					lines.push(mutable === 'assign' ? `${i}${ident(this.topName(el, el.name.text))} = ${read}` : `${i}${kw}${ident(el.name.text)}: String? = ${read}`);
					return;
				}
				// A package's untyped element bound typed (`const [head, ...tail] = args` spread as an array later): read as it.
				if (/^JSArray<Any\?>\??$/.test(this.type(this.checker.getTypeAtLocation(name), name)) && !isUntyped(spelledType(t)) && !/^(String|Double|Boolean)$/.test(t) && !isNullable(t) && !el.initializer && ts.isIdentifier(el.name) && !this.library && this.pluginFiles.has(el.getSourceFile().fileName)) {
					lines.push(declare(el.name, t, this.fromAny(read, t)));
					return;
				}
				// Library mode: past the array's end binds undefined, which the binding holds as null.
				if (!el.initializer && !isNullable(t) && !(this.library && ['String', 'Double', 'Boolean'].includes(t) && mutable !== 'assign')) {
					// A string, number or boolean is held as null past the end, as JavaScript holds undefined there.
					if (!this.library && mutable !== 'assign' && ts.isIdentifier(el.name) && (this.states.arrayPiece(el) || (['String', 'Double', 'Boolean'].includes(t) && this.truthTested(el.name)) || this.states.storesOptional(el.name))) {
						const sym = this.checker.getSymbolAtLocation(el.name);
						if (sym) this.nullableDecls.add(sym);
						lines.push(`${i}${kw}${ident(el.name.text)}: ${optionalType(t)} = ${read}`);
						return;
					}
					const sym = mutable === 'assign' && ts.isIdentifier(el.name) ? this.resolve(el.name) : undefined;
					if (sym && ts.isIdentifier(el.name) && !count && this.undefinedVars.get(sym) === optionalType(t)) {
						lines.push(`${i}${ident(this.topName(el, el.name.text))} = ${read}`);
						return;
					}
					read = this.undefinedAs(read, t);
				}
			}
			if (el.initializer && meets !== 'never' && meets !== 'element') read = `(${read} ?: ${(meets !== 'keyed' && this.patternDefault(el.initializer, el, t)) || this.coerce(el.initializer, meets === 'keyed' || untypedField || t === 'Unit' ? 'Any?' : t)})`;
			if (ts.isIdentifier(el.name)) {
				const held = t === 'Unit' && el.initializer ? 'Any?' : this.states.optionalObjectPiece(el) ? (mutable === 'assign' ? optionalType(t) : this.bindsOptional(el.name, t)) : t;
				lines.push(declare(el.name, held, (this.isAny(name) || (isUntyped(spelledType(type)) && !tuple) || meets === 'keyed') && !isUntyped(spelledType(held)) ? (this.checkedBinding(el, read, held) ?? this.fromAny(read, held)) : read));
			} else {
				const tmp = this.fresh('__d');
				// A typed pattern's part of an untyped value is untyped too.
				const untypedPart = untypedField || ((this.isAny(name) || isUntyped(spelledType(type)) || meets === 'keyed' || iteratedAny) && !this.isAny(el.name));
				lines.push(`${i}val ${tmp} = ${read}`, this.bindTo(el.name, tmp, untypedPart ? 'Any?' : '', mutable));
			}
		});
		return lines.join('\n');
	},

	/** A groupBy callback's function type: the item and its index, as many as a literal declares (at least the item, as the runtime's overloads take). */
	groupKeySlot(this: Translator, items: ts.Expression, f: ts.Expression, key: string): string {
		const arity = ts.isArrowFunction(f) || ts.isFunctionExpression(f) ? Math.max(1, f.parameters.length) : this.functionArity(f);
		return `(${[this.elementTypeOf(items), 'Double'].slice(0, Math.min(2, arity)).join(', ')}) -> ${key}`;
	},

	/** An app's method whose Kotlin signature is its own: no base, interface or override shares it. */
	ownSignatureMethod(this: Translator, m: ts.Node): m is ts.MethodDeclaration {
		if (!ts.isMethodDeclaration(m) || isStatic(m) || !ts.isClassDeclaration(m.parent) || /^\$[be]\d+$/.test(m.name.getText()) || this.pluginFiles.has(m.getSourceFile().fileName)) return false;
		let known = this.ownSignatures.get(m);
		if (known !== undefined) return known;
		const name = m.name.getText(),
			cls = m.parent;
		const t = this.checker.getTypeAtLocation(cls);
		const inherited = (t.isClassOrInterface() ? this.checker.getBaseTypes(t) : []).some((b) => !!b.getProperty(name)) || (cls.heritageClauses ?? []).some((h) => h.token === ts.SyntaxKind.ImplementsKeyword && h.types.some((x) => !!this.checker.getTypeAtLocation(x).getProperty(name)));
		const overridden = this.sourceFiles.some(
			(sf) =>
				!sf.isDeclarationFile &&
				sf.statements.some(
					(st) =>
						ts.isClassDeclaration(st) &&
						st !== cls &&
						st.members.some((x) => x.name?.getText() === name) &&
						(() => {
							for (let b = programBase(st, this.checker); b; b = programBase(b, this.checker)) if (b === cls) return true;
							return false;
						})(),
				),
		);
		known = !inherited && !overridden;
		this.ownSignatures.set(m, known);
		return known;
	},

	heldAwait(this: Translator, a: ts.AwaitExpression, v: string): [string, string] | undefined {
		// Objects are held as their type says (an unchecked null): only strings, numbers and booleans are nullable.
		const slot = awaitSlot(this.placement, a, v, (t) => ['String', 'Double', 'Boolean'].includes(t));
		if (!slot) return undefined;
		this.awaitSlots.set(a, slot);
		return [slot.target, this.awaitedValue(slot)];
	},
	/** The await's value read from its slot (U → P by kind): a null-only body's nothing reads as null does. */
	awaitedValue(this: Translator, slot: AwaitSlot): string {
		const t = this.typeOf(slot.a);
		if (!slot.isNull) return this.undefinedAs(slot.raw, t);
		return `(${slot.raw} ?: ${t === 'Double' ? '0.0' : t === 'String' ? '"null"' : 'false'})`;
	},
	noteNullVar(this: Translator, d: ts.VariableDeclaration): void {
		const init = d.initializer && ts.skipOuterExpressions(d.initializer, ts.OuterExpressionKinds.Parentheses);
		const sym = ts.isIdentifier(d.name) ? this.resolve(d.name) : undefined;
		if (!init || !sym || !this.states.nullResult(init)) return;
		if (!reassigned(d, this.checker) || (!ts.isAwaitExpression(init) && onlyNullOrPresent(d, this.checker, (v) => !ts.isAwaitExpression(v) && this.states.nullResult(v)))) this.states.nullVars.add(sym);
		else if (ts.isAwaitExpression(init)) throw this.error(d, 'a variable holding the null a non-strict async function may give, assigned again');
	},

	/** A variable given a non-strict app's null-only result, by its initializer or a later `=`. */
	givenNullResult(this: Translator, d: ts.VariableDeclaration): boolean {
		return givenBy(d, this.checker, (v) => !ts.isAwaitExpression(v) && this.states.nullResult(v));
	},

	/** A group an array pattern binds from a match (`const [, key, value] = re.exec(s)`): undefined where the group took no part. */
	matchGroupBinding(this: Translator, el: ts.BindingElement): boolean {
		const pattern = el.parent;
		return !this.library && ts.isArrayBindingPattern(pattern) && pattern.elements.indexOf(el) > 0 && !el.initializer && !el.dotDotDotToken && ts.isIdentifier(el.name) && this.typeOf(el.name) === 'String' && isNamed(spelledType(this.typeOf(pattern)), 'JSMatch', false);
	},

	/** A pattern reading from a value held `Any?` (`destructured` keeps it so) whose own type is not untyped. */
	untypedPattern(this: Translator, name: ts.BindingName, init: ts.Expression): boolean {
		return !this.isAny(name) && !ts.isObjectLiteralExpression(init) && this.isAny(init) && !(ts.isArrayBindingPattern(name) && this.jsIteration(init));
	},

	/** The Kotlin type `destructured(name, init)` holds, so `bindTo` knows an iterated pattern is already a `JSArray`. */
	destructuredType(this: Translator, name: ts.BindingName, init: ts.Expression): string {
		if (this.untypedPattern(name, init)) return 'Any?';
		if (ts.isArrayBindingPattern(name) && !/^JSMatch\??$/.test(this.typeOf(init)) && this.patternIteration(init)) {
			return `JSArray<${this.isAny(init) ? 'Any?' : this.elementTypeOf(init)}>`;
		}
		return '';
	},

	/** The type and value a destructuring pattern reads from: an iterator yields only as many values as an array pattern names. */
	destructured(this: Translator, name: ts.BindingName, init: ts.Expression): string {
		// A match reads its values as an array does.
		const js = ts.isArrayBindingPattern(name) && !/^JSMatch\??$/.test(this.typeOf(init)) ? this.patternIteration(init) : null;
		// A literal builds a shape class of its own, which the pattern's contextual shape need not be.
		if (!js) {
			if (ts.isObjectLiteralExpression(init)) return ` = ${this.expr(init)}`;
			const t = this.typeOf(init);
			let target = isNullable(t) && !isUntyped(spelledType(t)) ? t.slice(0, -1) : t;
			// `next.splice(...)` on a `JSArray<T?>` returns `JSArray<T?>` even when TS types `splice` as `T[]`.
			if (/^JSArray<[^?]+>$/.test(target) && ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression) && ['splice', 'slice', 'filter', 'concat'].includes(init.expression.name.text)) {
				const recvT = (this.declaredTypeOf(init.expression.expression) ?? this.typeOf(init.expression.expression)).replace(/\?$/, '');
				if (/^JSArray<.*\?>$/.test(recvT)) target = recvT;
			}
			return `: ${target} = ${this.coerce(init, target)}`;
		}
		const rest = (name as ts.ArrayBindingPattern).elements.some((el) => ts.isBindingElement(el) && el.dotDotDotToken);
		return ` = JSArray(ArrayList(${js}.${rest ? 'jsCollect()' : `jsTake(${(name as ts.ArrayBindingPattern).elements.length})`}))`;
	},
};
