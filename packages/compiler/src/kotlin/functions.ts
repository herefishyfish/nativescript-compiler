// Functions as Kotlin: parameters, return types, generics, bodies, closures.
import ts from 'typescript';
import { resultSlot, returnCell } from '../semantics/placement.ts';
import type { ResultSlot } from '../semantics/placement.ts';
import { assignsTo, branch, functionTypeParts, ident, isFunctionType, isNullable, isThisParameter, jsObjectCode, kotlinString, mentions, nullishType, numberLiteral, optionalElementsType, optionalType, refersTo, returnsNull, splitTopLevel, RT } from './syntax.ts';
import type { Translator } from './translator.ts';
import { boundNames, hasEnclosingTypeParameter, hasValueReturn, thisNodes, takesOwnThis, untypedArrayDestructuringParam, zeroCallbackArgs } from '../semantics/ast.ts';
import { isAsync, isStatic } from '../semantics/throws.ts';
import { methodValues, thisArgBound } from '../semantics/lang.ts';
import { isUntyped, spelledType } from '../semantics/types.ts';
import { literalCallback } from '../semantics/conversion.ts';
import { hasUntypedOverrideParam, programBase } from '../semantics/classes.ts';
import { getterReturnsUnsetField } from '../semantics/nullish.ts';

export const functionsMethods = {
	enumDecl(this: Translator, e: ts.EnumDeclaration, merged: string[] = []): string {
		const lines = [`object ${ident(this.topName(e, e.name.text))} {`];
		const entries: [string, string][] = [];
		for (const m of e.members) {
			const n = m.name.getText();
			const v = this.checker.getConstantValue(m);
			if (v !== undefined) {
				const lit = typeof v === 'string' ? kotlinString(v) : numberLiteral(String(v));
				lines.push(`    const val ${ident(n)}: ${typeof v === 'string' ? 'String' : 'Double'} = ${lit}`);
				entries.push([kotlinString(n), lit]);
				if (typeof v === 'number') entries.push([kotlinString(String(v)), kotlinString(n)]);
			} else if (m.initializer) {
				const isStr = this.typeOf(m.initializer) === 'String';
				const exprCode = isStr ? this.str(m.initializer) : this.toNumber(m.initializer);
				lines.push(`    val ${ident(n)}: ${isStr ? 'String' : 'Double'} = ${exprCode}`);
				entries.push([kotlinString(n), ident(n)]);
				if (!isStr) entries.push([`${RT.jsToString}(${ident(n)})`, kotlinString(n)]);
			} else {
				throw this.error(m, 'an enum member without a constant value', 'non-const-enum');
			}
		}
		// The object JavaScript makes of the enum: each name to its value, and each number back to its name.
		lines.push(`    val jsEnumObject: JSObject by kotlin.lazy { ${jsObjectCode(entries)} }`);
		lines.push(
			...merged.map((l) =>
				l
					.split('\n')
					.map((x) => (x ? '    ' + x : x))
					.join('\n'),
			),
		);
		lines.push('}');
		return lines.join('\n');
	},

	// ---- Functions -----------------------------------------------------------------------------

	/** `override`: an override's, which takes a constant default from the method it overrides. */
	params(this: Translator, fn: ts.SignatureDeclaration, closure: boolean, override = false): string {
		const implicit = this.implicitThis(fn) ? ['__this: Any?'] : [];
		const lenientThis = this.lenient || this.pluginFiles.has(fn.getSourceFile().fileName);
		if (this.readsArguments(fn)) {
			const explicitThis = !ts.isMethodDeclaration(fn) ? fn.parameters.find((p) => isThisParameter(p) && !this.voidThis(p)) : undefined;
			const selfType = explicitThis ? this.type(this.checker.getTypeAtLocation(explicitThis.name), explicitThis) : null;
			const selfParam = implicit.length ? implicit : selfType ? [`__this: ${lenientThis ? optionalType(selfType) : selfType}`] : [];
			return [...selfParam, '__arguments: JSArray<Any?>'].join(', ');
		}
		let hasDefault = false;
		return [
			...implicit,
			...fn.parameters.map((p, k) => {
				// `this: void` declares there is none; a `this` the function reads is its first parameter.
				if (isThisParameter(p)) {
					if (this.voidThis(p) || ts.isMethodDeclaration(fn) || (ts.isFunctionExpression(fn) && thisArgBound(fn, this.checker))) return '';
					const st = this.type(this.checker.getTypeAtLocation(p.name), p);
					return `__this: ${lenientThis ? optionalType(st) : st}`;
				}
				const name = this.baseParamNames.get(p) ?? (ts.isIdentifier(p.name) ? ident(p.name.text) : `__p${k}`);
				if (p.dotDotDotToken) return `${name}: ${this.typeOf(p.name)}`;
				const hadDefault = hasDefault;
				if (this.typeTested(p)) {
					if (!this.library && ts.isIdentifier(p.name)) {
						const sym = this.checker.getSymbolAtLocation(p.name);
						if (sym) this.untypedDecls.add(sym);
					}
					const given = !closure && !override && (p.questionToken || p.initializer || hadDefault) ? ' = null' : '';
					if (given) hasDefault = true;
					return `${name}: Any?${given}`;
				}
				if (!closure && !override && hasUntypedOverrideParam(p, this.library, this.extendedDecls, (c) => this.throwsInfo.descendants(c), (q) => isUntyped(spelledType(this.typeOf(q.name))))) {
					const given = p.questionToken || p.initializer || hadDefault ? ' = null' : '';
					if (given) hasDefault = true;
					return `__w${k}: Any?${given}`;
				}
				let t = this.typeOf(p.name);
				if (untypedArrayDestructuringParam(p, this.checker)) t = 'Any?';
				if (!this.library && isUntyped(spelledType(t)) && ts.isIdentifier(p.name)) {
					const sym = this.checker.getSymbolAtLocation(p.name);
					if (sym) this.untypedDecls.add(sym);
				}
				if (this.states.nullishHeld(p)) {
					const given = !closure && (p.questionToken || p.initializer) ? ' = JSNullish.Undefined' : '';
					if (given) hasDefault = true;
					return `${name}: ${nullishType(t)}${given}`;
				}
				// Library mode: a local function's object parameter it tests (`const addDrawable = (is) => { if (is) … }`) takes null, as script passes it.
				const localFunction = (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isVariableDeclaration(fn.parent);
				if (this.library && localFunction && ts.isIdentifier(p.name) && !t.endsWith('?') && this.isObjectType(t) && !isFunctionType(t) && this.truthTested(p.name)) {
					const sym = this.checker.getSymbolAtLocation(p.name);
					if (sym) this.nullableDecls.add(sym);
					t = optionalType(t);
				}
				if (this.states.mayBeNull(p)) {
					const sym = this.checker.getSymbolAtLocation(p.name);
					if (sym) this.nullableDecls.add(sym);
					t = optionalType(t);
				}
				let given = '';
				if (p.questionToken || (p.initializer && !this.templateParams)) {
					if (!closure && this.constantDefault(p)) {
						given = ` = ${this.stored(p.initializer!, p, t)}`;
						hasDefault = true;
					} else if (!(override && this.constantDefault(p) && !(ts.isMethodDeclaration(fn) && (() => { const r = this.rootMethod(fn); return !!r && r !== fn && !!r.parameters[k] && isNullable(this.paramType(r.parameters[k])); })()))) {
						t = optionalType(t);
						if (!closure) {
							given = ' = null';
							hasDefault = true;
						}
					}
				} else if (
					!closure &&
					!override &&
					(hadDefault ||
						(!p.type && /\.m?js$/.test(fn.getSourceFile().fileName)) ||
						((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) &&
							!!fn.name &&
							(this.checker.getSymbolAtLocation(fn.name)?.declarations ?? []).some((d) => {
								if (d === fn || !ts.isFunctionLike(d) || ('body' in d && d.body)) return false;
								const dp = d.parameters.filter((q) => !isThisParameter(q));
								return k >= dp.length || !!dp[k]?.questionToken;
							}))) &&
					(isNullable(t) || isUntyped(spelledType(t)))
				) {
					given = ' = null';
					hasDefault = true;
				}
				return `${name}: ${t}${given}`;
			}),
		]
			.filter(Boolean)
			.join(', ');
	},

	/** `this: void` or an untyped `this` parameter: no parameter. */
	voidThis(this: Translator, p: ts.ParameterDeclaration): boolean {
		return !p.type || p.type.kind === ts.SyntaxKind.VoidKeyword;
	},

	/** A `void` parameter, which app code takes untyped (`typeOf`). */
	voidParam(this: Translator, p: ts.ParameterDeclaration): boolean {
		if (this.library || !ts.isIdentifier(p.name) || p.dotDotDotToken || p.initializer || isThisParameter(p)) return false;
		const declared = this.type(this.checker.getTypeAtLocation(p.name), p.name);
		return declared === 'Unit' || declared === 'Unit?';
	},

	/**
	 * A parameter Kotlin gives its constant default itself. Not where another method of its override family declares the
	 * parameter otherwise: Kotlin overrides take the root's default, where JavaScript applies the default of the method that runs.
	 */
	/** Statements a function body starts with: computed defaults, destructured parameters. */
	paramPrelude(this: Translator, fn: ts.SignatureDeclaration): string[] {
		const i = this.indent;
		const lines: string[] = [];
		// A default's or a destructuring's lines name the parameter's source line, as either can throw.
		const marked = new Set<ts.ParameterDeclaration>();
		const push = (p: ts.ParameterDeclaration, line: string) => {
			const mark = line && (p.initializer || !ts.isIdentifier(p.name)) && !marked.has(p) ? (this.lines?.markLine(p) ?? '') : '';
			if (mark) marked.add(p);
			lines.push(mark + line);
		};
		if (this.readsArguments(fn)) {
			// The parameters read from the arguments the call passed, undefined where it passed none.
			fn.parameters
				.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === 'this'))
				.forEach((p, k) => {
					if (!ts.isIdentifier(p.name)) throw this.error(p, 'a destructured parameter of a function reading `arguments`', 'destructuring');
					const assigned = !!(fn as ts.FunctionLikeDeclaration).body && assignsTo((fn as ts.FunctionLikeDeclaration).body!, this.checker.getSymbolAtLocation(p.name), this.checker);
					const arg = this.marks.pureCode(`__arguments.storage.getOrNull(${k})`);
					const pt = this.typeOf(p.name);
					const declared = p.questionToken && !p.initializer ? optionalType(pt) : pt;
					const value = p.dotDotDotToken ? `JSArray(__arguments.storage.drop(${k}).map { ${this.fromAnyCode('it', pt.replace(/^JSArray<(.*)>$/, '$1'), true)} }.toMutableList())` : p.initializer ? `(if (${arg} == null) ${branch(this.stored(p.initializer, p, pt))} else ${this.fromAnyCode(arg, pt, true)})` : this.fromAnyCode(arg, declared, true);
					push(p, `${i}${assigned ? 'var' : 'val'} ${ident(p.name.text)}: ${declared} = ${value}`);
				});
			return lines;
		}
		fn.parameters.forEach((p, k) => {
			if (isThisParameter(p)) return;
			const name = ts.isIdentifier(p.name) ? ident(p.name.text) : `__p${k}`;
			// The parameter as the signature names it: the overridden method's name, where that differs.
			const given = this.baseParamNames.get(p) ?? name;
			const closure = ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || (ts.isMethodDeclaration(fn) && ts.isObjectLiteralExpression(fn.parent));
			// A parameter the body assigns is a variable of its own (Kotlin parameters are constants).
			const assigned = ts.isIdentifier(p.name) && !!(fn as ts.FunctionLikeDeclaration).body && assignsTo((fn as ts.FunctionLikeDeclaration).body!, this.checker.getSymbolAtLocation(p.name), this.checker, (e) => this.staticTruth(e));
			if (!closure && hasUntypedOverrideParam(p, this.library, this.extendedDecls, (c) => this.throwsInfo.descendants(c), (q) => isUntyped(spelledType(this.typeOf(q.name)))) && ts.isIdentifier(p.name)) {
				const rawT = this.typeOf(p.name);
				const targetT = p.initializer ? rawT : p.questionToken ? optionalType(rawT) : rawT;
				const w = `__w${k}`;
				const value = p.initializer ? `(if (${w} == null) ${this.stored(p.initializer, p, rawT)} else ${this.fromAnyCode(w, rawT, true)})` : this.fromAnyCode(w, targetT, true);
				push(p, `${i}${assigned ? 'var' : 'val'} ${name}: ${targetT} = ${value}`);
				return;
			}
			if (p.initializer && !this.templateParams && this.states.nullishHeld(p)) {
				// Only undefined takes the default: null stays.
				const nt = nullishType(this.typeOf(p.name));
				push(p, `${i}${assigned ? 'var' : 'val'} ${name}: ${nt} = if (${given}.jsAny == null) JSNullish.of(${this.stored(p.initializer, p, nt.slice('JSNullish<'.length, -1))}) else ${given}`);
			} else if (p.initializer && !this.templateParams && (closure || !this.constantDefault(p))) {
				const t = untypedArrayDestructuringParam(p, this.checker) ? 'Any?' : this.typeOf(p.name);
				const init = p.initializer;
				const untypedDefault =
					!isUntyped(spelledType(t)) &&
					!isNullable(t) &&
					this.states.untypedDefaultInit(p, (e) => this.isAny(e), (e) => /^JSRecord</.test(this.typeOf(e).replace(/\?$/, '')));
				if (untypedDefault) {
					const opt = optionalType(t);
					const sym = this.checker.getSymbolAtLocation(p.name);
					if (sym) {
						this.undefinedVars.set(sym, opt);
						this.nullableDecls.add(sym);
					}
					const read = this.isAny(init) ? this.fromAny(this.expr(init), opt) : this.stored(init, p, opt);
					push(p, `${i}${assigned ? 'var' : 'val'} ${name}: ${opt} = ${given} ?: ${read}`);
				} else {
					// Library mode: NaN is how a number slot carries undefined (`return index` of an unset `index?: number`), which the default fills in for.
					const value = this.library && t === 'Double' ? `${given}.let { if (it == null || it.isNaN()) ${this.stored(p.initializer, p, t)} else it }` : `${given} ?: ${this.patternDefault(p.initializer, p, t) ?? this.stored(p.initializer, p, t)}`;
					push(p, `${i}${assigned ? 'var' : 'val'} ${name}: ${t} = ${value}`);
				}
			} else if (this.voidParam(p) && (fn as ts.FunctionLikeDeclaration).body && refersTo((fn as ts.FunctionLikeDeclaration).body!, this.checker.getSymbolAtLocation(p.name), this.checker)) {
				// Typed Kotlin passes `Unit` for a void value (a `JSPromise<Unit>`'s callback), which untyped code reads as undefined.
				push(p, `${i}${assigned ? 'var' : 'val'} ${name}: Any? = ${RT.jsBox}(${given})`);
			} else if (assigned) {
				const sym = this.checker.getSymbolAtLocation(p.name);
				const pt = this.lenient ? this.paramType(p) : this.typeOf(p.name);
				const known = sym && this.nullableDecls.has(sym);
				// Read where its type says it is set, as the parameter it stands for is.
				if (sym && this.library && pt !== this.typeOf(p.name)) this.nullableDecls.add(sym);
				push(p, `${i}var ${name}${known ? '' : `: ${pt}`} = ${given}`);
			} else if (given !== name && ts.isIdentifier(p.name) && (fn as ts.FunctionLikeDeclaration).body && refersTo((fn as ts.FunctionLikeDeclaration).body!, this.checker.getSymbolAtLocation(p.name), this.checker)) push(p, `${i}val ${name} = ${given}`);
			// A destructured parameter the body assigns binds variables.
			const body = (fn as ts.FunctionLikeDeclaration).body;
			let whole = given;
			if (this.states.destructuresEmpty(p)) {
				const first = ts.isObjectBindingPattern(p.name) ? p.name.elements[0] : undefined;
				const key = first && !first.dotDotDotToken ? (first.propertyName ?? first.name) : undefined;
				const keyText = key && (ts.isIdentifier(key) || ts.isStringLiteral(key)) ? kotlinString(key.text) : 'null';
				if (/^\w+$/.test(given) && (ts.isArrayBindingPattern(p.name) || keyText !== 'null')) push(p, `${i}${RT.jsDestructurable}(${given}, ${ts.isArrayBindingPattern(p.name) ? 'null' : keyText})`);
				else whole = this.asserted(given);
			}
			if (!ts.isIdentifier(p.name)) push(p, this.bindTo(p.name, whole, isUntyped(spelledType(this.paramType(p))) ? 'Any?' : '', !!body && boundNames(p.name).some((b) => assignsTo(body, this.checker.getSymbolAtLocation(b), this.checker))));
		});
		return lines;
	},

	/** A call of an object `widenedResult` that may give undefined: missing where it gives nothing, as a string's is. One giving only null is `nullResult`'s. */
	widenedObjectCall(this: Translator, e: ts.CallExpression): boolean {
		const d = this.checker.getResolvedSignature(e)?.getDeclaration(),
			t = this.typeOf(e);
		return !!d && !ts.isJSDocSignature(d) && this.isObjectType(t) && !isFunctionType(t) && !isUntyped(spelledType(t)) && this.states.widenedResult(d) && !this.states.nullOnlyResult(d);
	},

	/** A function type's result as its group holds it (`widenedResult`). */
	widenedResultType(this: Translator, sd: ts.Declaration | undefined, t: string): string {
		if (sd && ts.isFunctionLike(sd) && !ts.isJSDocSignature(sd as ts.Node) && this.states.optionalElements(sd)) return optionalElementsType(t);
		return sd && ts.isFunctionLike(sd) && !ts.isJSDocSignature(sd as ts.Node) && !['Unit', 'Any?', 'Nothing'].includes(t) && !t.endsWith('?') && this.states.widenedResult(sd as ts.SignatureDeclaration) ? optionalType(t) : t;
	},

	returnTypeOf(this: Translator, fn: ts.SignatureDeclaration): string {
		// A getter returning a laundered field (`get view(): View { return this.view_; }`) returns what it holds.
		const laundered = ts.isGetAccessorDeclaration(fn) ? this.launderedType(fn) : null;
		if (laundered) return laundered;
		const context = this.states.widenedContext(fn);
		if (context) return this.returnTypeOf(context);
		if (this.states.nullish().held.has(fn) || this.states.fallbackResult(fn) || (methodValues(this, fn) && this.thisValues().returning.has(fn))) return 'Any?';
		if (this.states.nullishHeld(fn)) return nullishType(this.type(this.states.resultType(fn), fn));
		if (this.library && this.returnsNullApart(fn)) return 'Any?';
		const raw = this.heldElements(fn, this.type(this.checker.getSignatureFromDeclaration(fn)!.getReturnType(), fn));
		// An inferred `never` with value returns holds a value; one declared `never` (`unexpected(): never { return this.raise(…) }`) stays Kotlin's Nothing.
		let t = raw === 'Nothing' && fn.type?.kind !== ts.SyntaxKind.NeverKeyword && 'body' in fn && fn.body && ts.isBlock(fn.body) && hasValueReturn(fn.body) ? 'Any?' : raw;
		// An empty or stub `return undefined` plugin base method (`protected getLayoutManager() { return undefined; }`) overridden by subclasses returning values holds `Any?`, not `Unit`.
		const fnBody = 'body' in fn && fn.body && ts.isBlock(fn.body) ? fn.body : null;
		const isStubVoid = !!fnBody && (!fnBody.statements.length || (fnBody.statements.length === 1 && ts.isReturnStatement(fnBody.statements[0]) && (!fnBody.statements[0].expression || (ts.isIdentifier(fnBody.statements[0].expression) && fnBody.statements[0].expression.text === 'undefined'))));
		if (!this.library && t === 'Unit' && ts.isMethodDeclaration(fn) && !fn.type && isStubVoid && ts.isIdentifier(fn.name) && ts.isClassLike(fn.parent) && !fn.getSourceFile().isDeclarationFile && this.pluginFiles.has(fn.getSourceFile().fileName)) {
			const mName = fn.name.text;
			const baseCls = fn.parent;
			const hasValOverride = this.sourceFiles.some((sf) => {
				if (sf.isDeclarationFile) return false;
				let found = false;
				const scan = (n: ts.Node) => {
					if (found) return;
					if (ts.isClassLike(n) && n !== baseCls) {
						let b: ts.ClassLikeDeclaration | undefined = programBase(n, this.checker);
						while (b && b !== baseCls) b = programBase(b, this.checker);
						if (b === baseCls) {
							const ov = n.members.find((m): m is ts.MethodDeclaration => ts.isMethodDeclaration(m) && !!m.body && ts.isIdentifier(m.name) && m.name.text === mName);
							if (ov?.body && hasValueReturn(ov.body)) found = true;
						}
					}
					ts.forEachChild(n, scan);
				};
				scan(sf);
				return found;
			});
			if (hasValOverride) t = 'Any?';
		}
		if (this.library && this.nullablePrimitiveReturn(fn) && ['String', 'Double', 'Boolean'].includes(t)) return optionalType(t);
		if (!this.library && !isAsync(fn) && !isNullable(t) && !['Unit', 'Nothing'].includes(t) && (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn)) && !fn.getSourceFile().isDeclarationFile && fn.body && returnsNull(fn.body)) return optionalType(t);
		if (
			!this.library &&
			this.lenientApp &&
			ts.isGetAccessorDeclaration(fn) &&
			!isNullable(t) &&
			!['Unit', 'Nothing'].includes(t) &&
			this.isObjectType(t) &&
			!isFunctionType(t) &&
			!fn.getSourceFile().isDeclarationFile &&
			fn.body &&
			ts.isClassLike(fn.parent) &&
			!(fn.parent.name && this.extended.has(fn.parent.name.text)) &&
			!this.extendedDecls.has(fn.parent) &&
			(!fn.parent.heritageClauses?.length || !this.overridden(fn.parent).has(fn.name.getText())) &&
			getterReturnsUnsetField(fn, this.checker, (fd) => ts.isClassLike(fd.parent) && this.facts.definiteFields(fd.parent).has(fd))
		)
			return optionalType(t);
		if (this.states.looseDeclaration(fn) || this.widenedResultType(fn, t) !== t || ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && this.unset.returnsElement(fn))) return optionalType(t);
		if (this.states.lenientAsync(fn)) return t.replace(/^JSPromise<(String|Double|Boolean)>$/, 'JSPromise<$1?>');
		return fn.getSourceFile().isDeclarationFile || ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) ? t : this.lenientRef(t);
	},

	generics(this: Translator, fn: ts.SignatureDeclaration | ts.ClassLikeDeclaration): string {
		if (this.pluginFiles.has(fn.getSourceFile().fileName)) return '';
		// A bounded type parameter (`T extends View`) is held to its bound, which code reads it as; a function's only to a class's,
		// as an object type (`U extends { root: View }`) has no Kotlin class the arguments share (its members are read by name).
		const bound = (p: ts.TypeParameterDeclaration) => (!this.library && p.constraint && (ts.isClassLike(fn) || this.classConstraint(p)) ? this.type(this.checker.getTypeFromTypeNode(p.constraint), p).replace(/\?$/, '') : '');
		const kept = (fn.typeParameters ?? []).filter((p) => !this.erasesTypeParameter(p));
		return kept.length ? `<${kept.map((p) => (bound(p) && bound(p) !== 'Any' ? `${p.name.text} : ${bound(p)}` : p.name.text)).join(', ')}>` : '';
	},

	/** Library mode: the class bound of an explicit `this: T`, `T` a type parameter of the enclosing class bound to a core class. */
	classBoundThis(this: Translator, self: ts.ParameterDeclaration): string | null {
		if (!this.library || !self.type || !ts.isTypeReferenceNode(self.type)) return null;
		const t = this.checker.getTypeAtLocation(self.type);
		const decl = t.flags & ts.TypeFlags.TypeParameter ? t.symbol?.declarations?.[0] : undefined;
		if (!decl || !ts.isTypeParameterDeclaration(decl) || !ts.isClassLike(decl.parent) || !this.classConstraint(decl)) return null;
		const cls = this.checker.getTypeFromTypeNode(decl.constraint!).getSymbol()?.declarations?.[0];
		if (!cls || !ts.isClassDeclaration(cls) || cls.getSourceFile().isDeclarationFile || cls.typeParameters?.length) return null;
		const name = this.type(this.checker.getTypeFromTypeNode(decl.constraint!), self).replace(/\?$/, '');
		return /^[A-Za-z_][\w.]*$/.test(name) && name !== 'Any' ? name : null;
	},

	classConstraint(this: Translator, p: ts.TypeParameterDeclaration): boolean {
		const t = p.constraint && this.checker.getTypeFromTypeNode(p.constraint);
		return !!t && !t.isUnion() && !t.isIntersection() && !!((t.getSymbol()?.flags ?? 0) & ts.SymbolFlags.Class);
	},

	/** A value typed by a function's type parameter whose constraint is an object type (`ui: U`, `U extends { root: View }`). */
	structuralTypeParam(this: Translator, e: ts.Expression): boolean {
		if (this.library) return false;
		const raw = this.checker.getTypeAtLocation(e);
		const t = raw.flags & ts.TypeFlags.TypeParameter ? raw : raw.isUnion() ? raw.types.find((u) => !!(u.flags & ts.TypeFlags.TypeParameter)) : undefined;
		if (!t || (t as ts.TypeParameter & { isThisType?: boolean }).isThisType) return false;
		const decl = t.symbol?.declarations?.[0];
		if (!decl || !ts.isTypeParameterDeclaration(decl) || !decl.constraint || !ts.isFunctionLike(decl.parent) || ts.isClassLike(decl.parent)) return false;
		return !this.classConstraint(decl) && !!(this.checker.getTypeFromTypeNode(decl.constraint).flags & ts.TypeFlags.Object);
	},

	/** A function's body block (`{ … }`), lowered when the function is async. */
	functionBody(this: Translator, fn: ts.FunctionLikeDeclaration, ret: string, base: string, lambdaLabel: string | null = null): string {
		if (this.library?.counterpart && (ts.isMethodDeclaration(fn) || ts.isAccessor(fn)) && ts.isClassDeclaration(fn.parent) && fn.parent.name && !isStatic(fn)) {
			const cp = this.library.counterpart(fn.getSourceFile().fileName, `${fn.parent.name.text}.${fn.name.getText()}`);
			if (cp) {
				const callArgs = ['this', ...fn.parameters.filter((p) => !isThisParameter(p)).map((p, k) => this.baseParamNames.get(p) ?? (ts.isIdentifier(p.name) ? ident(p.name.text) : `__p${k}`))];
				return `{\n${base}    ${ret === 'Unit' ? `${cp}(${callArgs.join(', ')})` : `return ${cp}(${callArgs.join(', ')})`}\n${base}}`;
			}
		}
		const self = !(ts.isMethodDeclaration(fn) && ts.isClassLike(fn.parent)) ? fn.parameters.find((p) => isThisParameter(p) && !this.voidThis(p)) : undefined;
		if (self && !thisNodes(fn).every((n) => this.subst.has(n))) {
			// Library mode: `this: T` where the class's `T extends Style` (a property's setters): the receiver is held as the bound,
			// its members read directly. The setters run only on the prototype they are installed on, so another receiver is refused.
			const bound = this.classBoundThis(self);
			if (bound) {
				const nodes = thisNodes(fn);
				for (const n of nodes) this.thisTypes.set(n, bound);
				try {
					const code = this.withThis(fn, '__thisT', false, () => this.functionBody(fn, ret, base, lambdaLabel));
					if (code.startsWith('{\n')) return `{\n${base}    val __thisT: ${bound} = ${RT.jsCastPresent}(__this, ${bound}::class.java)\n${code.slice(2)}`;
				} finally {
					for (const n of nodes) this.thisTypes.delete(n);
				}
			}
			return this.withThis(fn, '__this', this.lenient || this.pluginFiles.has(fn.getSourceFile().fileName), () => this.functionBody(fn, ret, base, lambdaLabel));
		}
		if (this.implicitThis(fn) && !thisNodes(fn).every((n) => this.subst.has(n))) return this.withThis(fn, '__this', true, () => this.functionBody(fn, ret, base, lambdaLabel));
		return this.inFunction(
			ret,
			() => {
				const saved = this.indent;
				this.indent = base + '    ';
				try {
					let lines: string[];
					if (fn.asteriskToken) lines = this.lowering.generatorBody(fn, ret.replace(/^JS\w+<(.*)>\??$/, '$1'), isAsync(fn));
					else if (isAsync(fn) && ret === 'Unit') {
						// Where nothing is returned (an async Promise executor): run for its effects, its promise left alone.
						lines = this.lowering.body(fn, this.returnTypeOf(fn).replace(/^JSPromise<(.*)>\??$/, '$1'));
						lines.pop();
					} else if (isAsync(fn)) lines = this.lowering.body(fn, ret.replace(/^JSPromise<(.*)>\??$/, '$1'));
					else if (fn.body && ts.isBlock(fn.body)) {
						lines = [...this.paramPrelude(fn), ...this.statements([...fn.body.statements])];
						// JavaScript returns undefined at the end; Kotlin needs a return where the checker proved one is never reached.
						if (!['Unit', 'Nothing'].includes(ret) && !this.exits(fn.body)) {
							const fallbackRet = isNullable(ret) ? 'null' : ret === 'Double' ? 'Double.NaN' : ret === 'Boolean' ? 'false' : null;
							lines.push(fallbackRet !== null ? `${this.indent}${this.returnKeyword()} ${fallbackRet}` : `${this.indent}${RT.jsThrow}(JSTypeError("no value returned where the declared type needs one"))`);
						}
					} else {
						const e = fn.body as ts.Expression;
						const slot = this.resultSlot(e);
						const body = this.bodyReturned(returnCell(this.returns, e, slot, true), slot);
						lines = [...this.paramPrelude(fn), body && (this.lines?.markLine(e) ?? '') + body];
					}
					return `{\n${lines.filter(Boolean).join('\n')}\n${base}}`;
				} catch (e) {
					throw this.located(e, fn);
				} finally {
					this.indent = saved;
				}
			},
			lambdaLabel,
		);
	},

	func(this: Translator, fn: ts.FunctionDeclaration | ts.MethodDeclaration, name: string, modifiers = ''): string {
		return this.docOf(fn, this.indent) + this.suppressingDeprecations(() => this.funcCode(fn, name, modifiers));
	},

	/**
	 * A declaration's doc comment, as KDoc before its Kotlin declaration (`indent` before each line but the first), or ''.
	 * A `/*` inside it would open a nested comment in Kotlin: it is spaced apart.
	 */
	docOf(this: Translator, n: ts.Node, indent = ''): string {
		const sf = n.getSourceFile();
		const at = ts.isVariableDeclaration(n) && ts.isVariableDeclarationList(n.parent) && n.parent.declarations[0] === n ? n.parent.parent : n;
		const doc = (ts.getLeadingCommentRanges(sf.text, at.getFullStart()) ?? []).filter((r) => r.kind === ts.SyntaxKind.MultiLineCommentTrivia && sf.text.startsWith('/**', r.pos) && !sf.text.startsWith('/**/', r.pos)).at(-1);
		if (!doc) return '';
		const text = sf.text.slice(doc.pos + 3, doc.end - 2).replace(/\/\*/g, '/ *');
		const lines = text.split('\n').map((l) => l.trim().replace(/^\* ?/, ''));
		while (lines.length && !lines[0]) lines.shift();
		while (lines.length && !lines.at(-1)) lines.pop();
		if (!lines.length) return '';
		return lines.length === 1 ? `/** ${lines[0]} */\n${indent}` : `/**\n${lines.map((l) => `${indent} *${l ? ' ' + l : ''}`).join('\n')}\n${indent} */\n${indent}`;
	},

	funcCode(this: Translator, fn: ts.FunctionDeclaration | ts.MethodDeclaration, name: string, modifiers: string): string {
		const ret = this.returnTypeOf(fn);
		const params = modifiers.includes('override') ? this.params(fn, true, true) : this.params(fn, false);
		// A type parameter an untyped value is read as (`cached.data` of `T[]`) is reified: the value is converted to the class the call
		// instantiates it with, as Kotlin's erased generics cannot.
		const reifiable = !this.library && !/\b(override|open|abstract)\b/.test(modifiers) && !!fn.typeParameters?.length && !fn.asteriskToken && !isAsync(fn) && !this.isRecursive(fn);
		this.reifying.push(reifiable ? fn : null);
		let body: string;
		try {
			body = this.functionBody(fn, ret, this.indent);
		} finally {
			this.reifying.pop();
		}
		let generics = this.generics(fn);
		const reified = this.reified.get(fn);
		if (reified?.size) generics = generics.replace(/([<,]\s*)(\w+)/g, (m, sep, n) => (reified.has(n) ? `${sep}reified ${n}` : m));
		// An inline function's function parameters are values it keeps or passes on: not inlined.
		const kept = reified?.size
			? splitTopLevel(params)
					.map((p) => (/^[\w`$]+: \(/.test(p.trim()) ? `noinline ${p.trim()}` : p.trim()))
					.join(', ')
			: params;
		const hook = reified?.size ? null : this.patchHook(fn, ret, kept);
		if (hook && body.startsWith('{\n')) body = `{\n${this.indent}    ${hook}\n${body.slice(2)}`;
		return `${modifiers}${reified?.size ? 'inline ' : ''}fun ${generics}${generics ? ' ' : ''}${name}(${kept})${ret === 'Unit' ? '' : `: ${ret}`} ${body}`;
	},

	/**
	 * The kit's check, first in each instance method of a core class, for a replacement script put on the class's prototype
	 * (masonkit's `KeyframeAnimation.prototype.play = function (view) { … }`): called in the method's place where there is one
	 * (`JSPatches`). Null outside the kit, and for a method whose arguments are not one per parameter (a rest parameter, `arguments`).
	 */
	patchHook(this: Translator, fn: ts.FunctionDeclaration | ts.MethodDeclaration, ret: string, params: string): string | null {
		if (!this.library || !ts.isMethodDeclaration(fn) || !fn.body || isStatic(fn) || !ts.isIdentifier(fn.name) || !ts.isClassDeclaration(fn.parent) || !fn.parent.name) return null;
		const list = splitTopLevel(params)
			.map((p) => p.trim())
			.filter(Boolean);
		if (list.some((p) => p.startsWith('vararg ') || p.startsWith('__arguments') || p.startsWith('__this'))) return null;
		const args = list.map((p) => `, ${p.slice(0, p.indexOf(':')).trim()}`).join('');
		// The kit's classes erase their type parameters: the class is named bare.
		const cls = this.className(fn.parent).replace(/<.*$/, '').replace(/\?$/, '');
		const call = `JSPatches.call(__patch, this${args})`;
		const result = ret === 'Unit' ? `{ ${call}; return }` : `return ${this.fromAny(call, ret)}`;
		return `if (JSPatches.any) { val __patch = JSPatches.replacement(this, ${RT.jsPatchClass}<${cls}>(), ${kotlinString(fn.name.text)}); if (__patch != null) ${result} }`;
	},

	/** A function read untyped as one of its type parameters (`T`): `jsCastTo<T>`, the function then reified. */
	reifiedRead(this: Translator, code: string, type: string): string | null {
		const name = type.replace(/\?$/, '');
		for (let k = this.reifying.length - 1; k >= 0; k--) {
			const fn = this.reifying[k];
			if (!fn || !fn.typeParameters?.some((p) => p.name.text === name && !this.erasesTypeParameter(p))) continue;
			if (!this.reified.has(fn)) this.reified.set(fn, new Set());
			this.reified.get(fn)!.add(name);
			return `${RT.jsCastTo}<${type}>(${code})`;
		}
		return null;
	},

	isRecursive(this: Translator, fn: ts.FunctionDeclaration | ts.MethodDeclaration): boolean {
		const sym = fn.name && this.checker.getSymbolAtLocation(fn.name);
		return !!sym && !!fn.body && refersTo(fn.body, sym, this.checker);
	},

	/** `(r) => r.id` as a Kotlin anonymous function, where `return` means what it does in JavaScript. */
	closure(this: Translator, fn: ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration, slot?: string): string {
		// An object literal's function for a method its interface declares with `this` is held as a method's body is: it reads its holder.
		const literalMethod = ts.isFunctionExpression(fn) && ts.isPropertyAssignment(fn.parent) && ts.isObjectLiteralExpression(fn.parent.parent) && !!slot && !!functionTypeParts(slot.replace(/^\((.*)\)\?$/, '$1')) && this.checker.getContextualType(fn)?.getCallSignatures()[0]?.getDeclaration()?.kind === ts.SyntaxKind.MethodSignature;
		if (ts.isFunctionExpression(fn) && ((methodValues(this, fn) && this.thisValues().functions.has(fn)) || (!this.library && !literalMethod && !thisArgBound(fn, this.checker) && (takesOwnThis(fn) || this.givenThis(fn))))) return this.thisMethod(fn);
		const contextual = this.checker.getContextualType(fn as ts.Expression)?.getCallSignatures()[0];
		const slotParts = slot ? functionTypeParts(slot.replace(/^\((.*)\)\?$/, '$1')) : undefined;
		const slotRet = slotParts?.ret;
		// An async function where a void callback is taken (`onTap: async () => …`): called for its effects, its promise left alone.
		if (slotRet === 'Unit' && isAsync(fn) && fn.parameters.every((p) => ts.isIdentifier(p.name))) {
			const names = fn.parameters.map((p) => ident((p.name as ts.Identifier).text));
			const extra = (slotParts?.params ?? []).slice(fn.parameters.length).map((t, k) => `__u${fn.parameters.length + k}: ${t}`);
			return `fun(${[this.params(fn, true), ...extra].filter(Boolean).join(', ')}) { (${this.closure(fn)})(${names.join(', ')}) }`;
		}
		if (ts.isFunctionExpression(fn) && this.readsArguments(fn) && slotParts && !(slotParts.params.length === 1 && slotParts.params[0] === 'JSArray<Any?>')) {
			const names = slotParts.params.map((_, k) => `__a${k}`);
			const inner = this.closure(fn);
			const call = `__f(${RT.jsArrayOf}<Any?>(${names.join(', ')}))`;
			const fnRet = this.returnTypeOf(fn);
			const retExpr = slotParts.ret === 'Unit' ? call : fnRet !== slotParts.ret ? this.convert(call, fnRet, slotParts.ret) : call;
			return `kotlin.run { val __f = ${inner}; fun(${names.map((n, k) => `${n}: ${slotParts.params[k]}`).join(', ')})${slotParts.ret === 'Unit' ? ` { ${call} }` : `: ${slotParts.ret} = ${retExpr}`} }`;
		}
		// A slot taking the arguments as a rest (`callback: (...args: any[]) => void`) given a function of separate parameters: each read from the rest.
		const restAt = contextual?.getParameters().findIndex((p) => !!p.valueDeclaration && ts.isParameter(p.valueDeclaration) && !!p.valueDeclaration.dotDotDotToken) ?? -1;
		if (slotParts && restAt >= 0 && restAt === slotParts.params.length - 1 && /^JSArray<.*>$/.test(slotParts.params[restAt]) && fn.parameters.length > restAt && !fn.parameters.some((p) => p.dotDotDotToken) && !ts.isMethodDeclaration(fn)) {
			const own = fn.parameters.map((p) => this.paramType(p));
			const args = own.map((t, k) => (k < restAt ? (isUntyped(spelledType(slotParts.params[k])) && !isUntyped(spelledType(t)) ? this.fromAnyCode(`__p${k}`, t, true) : `__p${k}`) : this.fromAnyCode(`__rest.element(${k - restAt}.0)`, t, true)));
			const params = [...slotParts.params.slice(0, restAt).map((t, k) => `__p${k}: ${t}`), `__rest: ${slotParts.params[restAt]}`];
			const call = `__f(${args.join(', ')})`;
			const fnRet = this.returnTypeOf(fn);
			const retExpr = slotParts.ret === 'Unit' ? call : fnRet !== slotParts.ret && this.isTypeParameterName(slotParts.ret) && hasEnclosingTypeParameter(fn, slotParts.ret) ? this.unchecked(slotParts.ret, call) : this.convert(call, fnRet, slotParts.ret);
			return `kotlin.run { val __f = ${this.closure(fn)}; fun(${params.join(', ')})${slotParts.ret === 'Unit' ? ` { ${call} }` : `: ${slotParts.ret} = ${retExpr}`} }`;
		}
		// A slot taking an untyped or widened parameter type (`then((result: File) => …)`, `then(([a, b]: any[]) => …)`, a shape method whose slot widened `T` to `T?`): adapt each argument.
		if (slotParts && fn.parameters.length <= slotParts.params.length && fn.parameters.every((p) => !p.dotDotDotToken)) {
			const own = fn.parameters.map((p) => this.paramType(p));
			const untypedAdapt =
				!ts.isMethodDeclaration(fn) &&
				literalCallback(
					slotParts.params.map((t) => spelledType(t)),
					own.map((t) => spelledType(t)),
				) === 'adapt';
			const arrayWidened = (from: string, to: string) => /^JSArray<.+>\??$/.test(from) && to.replace(/\?$/, '') === 'JSArray<Any?>' && from !== to;
			const widenedAdapt = (ts.isMethodDeclaration(fn) || !this.library) && own.some((t, k) => !fn.parameters[k].initializer && !fn.parameters[k].questionToken && ((slotParts.params[k] === optionalType(t) && t !== slotParts.params[k]) || arrayWidened(slotParts.params[k], t)));
			if (untypedAdapt || widenedAdapt) {
				const args = own.map((t, k) => {
					const from = slotParts.params[k];
					if (isUntyped(spelledType(from)) && !isUntyped(spelledType(t))) return this.fromAnyCode(`__p${k}`, t, true);
					if (from === optionalType(t) && t !== from) return this.undefinedAs(`__p${k}`, t);
					if (arrayWidened(from, t)) return this.convert(`__p${k}`, from, t);
					return `__p${k}`;
				});
				const call = `__f(${args.join(', ')})`;
				const params = slotParts.params.map((t, k) => `__p${k}: ${t}`);
				return `kotlin.run { val __f = ${this.closure(fn, `(${own.join(', ')}) -> ${slotParts.ret}`)}; fun(${params.join(', ')})${slotParts.ret === 'Unit' ? ` { ${call} }` : `: ${slotParts.ret} = ${call}`} }`;
			}
		}
		const ret = this.closureResult(fn, slotRet).target;
		let params = this.params(fn, true);
		// A slot's function type may take more parameters than the literal declares (JavaScript ignores extras).
		const slotParams = slotParts?.params ?? [];
		const given = this.readsArguments(fn) ? 1 : ts.isFunctionExpression(fn) && thisArgBound(fn, this.checker) ? fn.parameters.filter((q) => !isThisParameter(q)).length : fn.parameters.length;
		for (let k = given; k < slotParams.length; k++) params += `${params ? ', ' : ''}__u${k}: ${slotParams[k]}`;
		if (!ts.isMethodDeclaration(fn) && fn.name && fn.body && refersTo(fn.body, this.checker.getSymbolAtLocation(fn.name), this.checker)) {
			this.refuseNamedGenerator(fn);
			const fnName = ident(fn.name.text);
			const pTypes = splitTopLevel(params)
				.map((p) => p.trim())
				.filter(Boolean)
				.map((p) => p.slice(p.indexOf(':') + 1).trim());
			return `kotlin.run { lateinit var ${fnName}: (${pTypes.join(', ')}) -> ${ret}; ${fnName} = fun(${params})${ret === 'Unit' ? '' : `: ${ret}`} ${this.functionBody(fn, ret, this.indent)}; ${fnName} }`;
		}
		return this.asLambda(fn, params, ret) ?? `fun(${params})${ret === 'Unit' ? '' : `: ${ret}`} ${this.functionBody(fn, ret, this.indent)}`;
	},

	/** A function literal's result slot, where `slotRet` is the result of the function type it is given as: nothing where that returns void, else its own type. */
	closureResult(this: Translator, fn: ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration, slotRet: string | undefined): ResultSlot {
		const contextual = this.checker.getContextualType(fn as ts.Expression)?.getCallSignatures()[0];
		const voidSlot = slotRet ? slotRet === 'Unit' : !!contextual && !!(contextual.getReturnType().flags & ts.TypeFlags.Void) && !isAsync(fn);
		let ret = voidSlot ? 'Unit' : (slotRet ?? this.returnTypeOf(fn));
		if (ret === 'Nothing' && fn.type?.kind !== ts.SyntaxKind.NeverKeyword && (!slotRet || slotRet === 'Any?')) ret = 'Unit';
		// A function giving nothing where a value or nothing is taken (`init: () => (() => void) | void`): of the slot's type,
		// so the lambda's last statement is not taken for its value; ending without a `return`, it gives null.
		const taken = !voidSlot && !slotRet && ret === 'Unit' && !isAsync(fn) ? contextual?.getReturnType() : undefined;
		if (taken?.isUnion() && taken.types.some((u) => u.flags & ts.TypeFlags.Void) && taken.types.some((u) => !(u.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined | ts.TypeFlags.Null)))) ret = this.type(taken, fn);
		// Library mode: a function returning null where TypeScript (unchecked for null) infers an object: nullable.
		if (this.library && !slotRet && !voidSlot && this.isObjectType(ret) && !isNullable(ret) && fn.body && returnsNull(fn.body)) ret = optionalType(ret);
		return resultSlot(ret, fn);
	},

	/**
	 * A function literal as a Kotlin lambda: its last `return` is the lambda's value, an earlier one returns to its label
	 * (`return@fn1`). Null where only an anonymous function will do: an async function or a generator, which suspend through
	 * `return`s of their own, or one with a result whose body does not end in a `return`, which Kotlin would type by it.
	 */
	asLambda(this: Translator, fn: ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration, params: string, ret: string): string | null {
		if (isAsync(fn) || fn.asteriskToken || !fn.body || this.readsArguments(fn)) return null;
		// A lambda's result is inferred: a function it returns (a teardown) would take its last expression's type for `Unit`.
		if (/^\(/.test(ret) && functionTypeParts(ret.replace(/^\((.*)\)\?$/, '$1'))?.ret === 'Unit') return null;
		// A lambda checks its non-null parameters, which an anonymous function does not: script may pass undefined (null) to one
		// it uses, so such a function stays anonymous; an unused one takes the nullable type, which fits the same slot.
		const declared = splitTopLevel(params)
			.map((p) => p.trim())
			.filter(Boolean)
			.map((p) => {
				const [name, type] = p.split(/:\s*(.*)/s);
				return { name: name.trim(), type: type.trim() };
			});
		const checked = (t: string) => !t.endsWith('?') && !['Double', 'Boolean'].includes(t);
		const read = (p: ts.ParameterDeclaration) => !ts.isIdentifier(p.name) || refersTo(fn.body!, this.checker.getSymbolAtLocation(p.name), this.checker);
		if (fn.parameters.some((p) => read(p) && checked(declared.find((d) => ts.isIdentifier(p.name) && d.name === ident(p.name.text))?.type ?? ''))) return null;
		const last = ts.isBlock(fn.body) ? fn.body.statements.at(-1) : undefined;
		if (ret !== 'Unit' && ts.isBlock(fn.body) && !(last && ts.isReturnStatement(last) && last.expression)) return null;
		const label = this.fresh('fn');
		const body = this.functionBody(fn, ret, this.indent, label);
		const inner = this.indent + '    ';
		let lines = body.slice(2, body.lastIndexOf('\n')).split('\n');
		// The last statement's `return` is the lambda's value; a `return` alone there is its end.
		const end = lines
			.map((l, k) => [l, k] as const)
			.filter(([l]) => l.replace(/^(\/\*@ns:[^*]*\*\/)/, '').startsWith(`${inner}return@${label}`))
			.at(-1);
		if (end && !lines.slice(end[1] + 1).some((l) => l.startsWith(inner) && !l.startsWith(inner + ' ') && !/^\s*[})\]]/.test(l))) {
			const [l, k] = end;
			lines[k] = l.replace(`return@${label} `, '').replace(new RegExp(`return@${label}$`), '');
			// A lambda value on a line of its own after a call would be that call's trailing lambda.
			let prev = k - 1;
			while (prev >= 0 && !lines[prev].trim()) prev--;
			if (prev >= 0 && /[\w)\]]$/.test(lines[prev].trimEnd())) {
				if (/^(?:\s*\/\*@ns:[^*]*\*\/)*\s*\w+@\{/.test(lines[k])) {
					lines[k] = lines[k].replace(/^((?:\s*\/\*@ns:[^*]*\*\/)*\s*)(\w+@\{)/, '$1run { $2');
					lines[lines.length - 1] += ' }';
				} else if (/^(?:\s*\/\*@ns:[^*]*\*\/)*\s*\{/.test(lines[k])) lines[prev] += ';';
			}
			if (!lines[k].trim() || /^\/\*@ns:[^*]*\*\/\s*$/.test(lines[k].trim())) lines.splice(k, 1);
		} else if (ret !== 'Unit') return null;
		lines = lines.filter((l, k) => !(k === lines.length - 1 && l.trim() === ''));
		const text = lines.join('\n');
		const head = declared.length ? ` ${declared.map((p) => (mentions(text, p.name) ? `${p.name}: ${p.type}` : `_: ${checked(p.type) ? optionalType(p.type) : p.type}`)).join(', ')} ->` : '';
		return `${mentions(text, `return@${label}`) || text.includes(`return@${label}`) ? `${label}@` : ''}{${head}\n${text}\n${this.indent}}`;
	},

	/** A callback for a timer or microtask: a closure, a function value called with nothing, or a Promise's resolve. */
	callback(this: Translator, e: ts.Expression): string {
		// An async function: called for its effects, the promise it gives left alone.
		if ((ts.isArrowFunction(e) || ts.isFunctionExpression(e)) && isAsync(e)) return `kotlin.run { val __f = ${this.closure(e)}; { __f(); Unit } }`;
		if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return this.closure(e, '() -> Unit');
		const resolvers = ts.isIdentifier(e) ? this.resolvers.get(this.resolve(e)!) : undefined;
		if (resolvers) return `{ ${resolvers.name}.resolve(${resolvers.type === 'Unit' ? 'Unit' : (this.zero(resolvers.type) ?? 'null')}) }`;
		const pads = zeroCallbackArgs(
			e,
			this.checker,
			(t) => this.type(t, e),
			(pt) => (/^JSArray</.test(pt) ? `${pt}()` : 'JSArray<Any?>()'),
			(pt) => (pt === 'Unit' ? 'Unit' : isNullable(pt) || isUntyped(spelledType(pt)) ? 'null' : (this.zero(pt) ?? 'null')),
		);
		const fn = this.functionValue(e);
		return `{ ${fn.includes('::') ? `(${fn})` : fn}(${pads.join(', ')}) }`;
	},
};
