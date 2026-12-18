// Parameters as Swift: their types, defaults and the prelude a function body starts with.
import ts from 'typescript';
import { assignsTo, ident, implicitType, isFunctionType, isOptional, nullishType, optionalElementsType, optionalType, swiftString, RT } from './syntax.ts';
import type { Translator } from './translator.ts';
import { boundNames, hasModifier, untypedArrayDestructuringParam } from '../semantics/ast.ts';
import { hasUntypedOverrideParam } from '../semantics/classes.ts';
import { isUntyped, spelledType } from '../semantics/types.ts';

export const parametersMethods = {
	/** Whether a constructor parameter is decorated with `@Optional()` and has no initializer, so DI may pass `nil`. */
	isOptionalDiParam(this: Translator, p: ts.ParameterDeclaration): boolean {
		return !this.library && ts.isConstructorDeclaration(p.parent) && !p.initializer && (ts.getDecorators(p) ?? []).some((d) => ts.isCallExpression(d.expression) && ts.isIdentifier(d.expression.expression) && d.expression.expression.text === 'Optional');
	},

	/** A parameter's Swift type as `params` declares it (an unwrapped optional written as optional, as a function type has it). */
	paramType(this: Translator, p: ts.ParameterDeclaration): string {
		if (hasUntypedOverrideParam(p, this.library, this.extendedDecls, (c) => this.throwsInfo.descendants(c), (q) => isUntyped(spelledType(this.typeOf(q.name)))) || untypedArrayDestructuringParam(p, this.checker)) return 'Any?';
		const t = this.typeOf(p.name);
		if (t.replace(/\?$/, '') === 'Void' && !p.type && p.initializer) return 'Any?';
		if (this.states.nullishHeld(p)) return nullishType(t);
		if (p.questionToken || (p.initializer && !this.templateParams)) return this.constantDefault(p) && !this.states.defaultPassesNull(p) ? t : optionalType(t);
		return this.isOptionalDiParam(p) || this.states.mayBeNull(p) ? optionalType(t) : t;
	},

	/**
	 * Lenient code's parameter of a program class (`chart: LineChartBase`) the program gives an object of a sibling class
	 * (`BarChart`), as TypeScript lets structurally: held as the classes' nearest common base, which Swift takes either as.
	 */
	siblingWidened(this: Translator, n: ts.Node): string | null {
		if (this.library) return null;
		const params = (this.siblingParams ??= this.siblingParameters());
		if (!params.size) return null;
		const p = ts.isParameter(n) ? n : ts.isIdentifier(n) ? (ts.isParameter(n.parent) && n.parent.name === n ? n.parent : this.resolve(n)?.valueDeclaration) : undefined;
		if (!p || !ts.isParameter(p)) return null;
		const base = params.get(p);
		return base?.name ? this.type(this.checker.getTypeAtLocation(base.name), p) : null;
	},

	siblingParameters(this: Translator): Map<ts.ParameterDeclaration, ts.ClassDeclaration> {
		const out = new Map<ts.ParameterDeclaration, ts.ClassDeclaration>();
		const c = this.checker;
		const classOf = (t: ts.Type | undefined) => {
			const d = t?.getSymbol()?.declarations?.find(ts.isClassDeclaration);
			return d && !d.getSourceFile().isDeclarationFile ? d : undefined;
		};
		const baseOf = (d: ts.ClassDeclaration) => {
			const h = d.heritageClauses?.find((x) => x.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
			return h ? classOf(c.getTypeAtLocation(h.expression).getConstructSignatures()[0]?.getReturnType() ?? c.getTypeAtLocation(h)) : undefined;
		};
		const chain = (d: ts.ClassDeclaration) => {
			const list: ts.ClassDeclaration[] = [];
			for (let x: ts.ClassDeclaration | undefined = d; x && !list.includes(x); x = baseOf(x)) list.push(x);
			return list;
		};
		const visit = (n: ts.Node): void => {
			if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && n.arguments?.length && !n.arguments.some(ts.isSpreadElement)) {
				const sig = c.getResolvedSignature(n)?.getDeclaration();
				const file = sig && !ts.isJSDocSignature(sig) ? sig.getSourceFile() : undefined;
				if (sig && !ts.isJSDocSignature(sig) && file && !file.isDeclarationFile && this.pluginFiles.has(file.fileName) && (this.lenientAll || this.lenientFiles.has(file.fileName))) {
					sig.parameters.forEach((p, k) => {
						const a = n.arguments![k];
						if (!a || p.dotDotDotToken || !p.type || !ts.isIdentifier(p.name) || ts.getModifiers(p)?.length) return;
						const declared = classOf(c.getTypeFromTypeNode(p.type));
						const given = classOf(c.getTypeAtLocation(a));
						if (!declared || !given) return;
						const held = out.get(p) ?? declared;
						const givenChain = chain(given);
						if (givenChain.includes(held)) return;
						const common = chain(held).find((x) => givenChain.includes(x));
						if (common) out.set(p, common);
					});
				}
			}
			ts.forEachChild(n, visit);
		};
		this.sourceFiles.filter((f) => !f.isDeclarationFile).forEach(visit);
		return out;
	},

	/**
	 * Strict code's parameter its group's form widens (`widened`): spelled optional, as the function type, protocol
	 * requirement or base method it shares a form with spells it (an implicitly unwrapped one witnesses no `T?`), and
	 * rebound implicitly unwrapped in the body (`paramPrelude`), which reads it as other such parameters are read.
	 */
	optionalWidened(this: Translator, p: ts.ParameterDeclaration): boolean {
		// A template method's loop item, whose default only types it, shares no signature: held implicitly unwrapped.
		if (p.initializer && this.templateParams) return false;
		return !this.lenient && !p.questionToken && ts.isIdentifier(p.name) && this.states.widened(p) && !this.states.nullishHeld(p) && !isOptional(this.typeOf(p.name)) && !this.isAny(p.name);
	},

	params(this: Translator, fn: ts.SignatureDeclaration, closure: boolean): string {
		const receiver = this.implicitThis(fn) ? [`${closure ? '' : '_ '}${ident('this')}: Any?`] : [];
		if (this.readsArguments(fn)) {
			const explicitThis = !closure && !ts.isMethodDeclaration(fn) && !ts.isMethodSignature(fn) ? fn.parameters.find((p) => ts.isIdentifier(p.name) && p.name.text === 'this' && p.type?.kind !== ts.SyntaxKind.VoidKeyword) : undefined;
			const selfParam = receiver.length ? receiver : explicitThis ? [`_ ${ident('this')}: ${this.typeOf(explicitThis.name)}`] : [];
			return [...selfParam, `${closure ? '' : '_ '}__arguments: JSArray<Any?>`].join(', ');
		}
		// `this: void` only says the function reads no `this`: no parameter.
		return [
			...receiver,
			...fn.parameters
				.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === 'this' && (closure || ts.isMethodDeclaration(fn) || ts.isMethodSignature(fn) || p.type?.kind === ts.SyntaxKind.VoidKeyword)))
				.map((p, k) => {
					const name = ts.isIdentifier(p.name) ? (p.name.text === 'self' && ts.findAncestor(fn, ts.isClassLike) ? '__param_self' : ident(p.name.text)) : `__p${k}`;
					if (p.dotDotDotToken) return `${closure ? '' : '_ '}${name}: ${this.typeOf(p.name)}`;
					if (!closure && hasUntypedOverrideParam(p, this.library, this.extendedDecls, (c) => this.throwsInfo.descendants(c), (q) => isUntyped(spelledType(this.typeOf(q.name))))) {
						const given = p.questionToken || (p.initializer && !this.templateParams) ? ' = nil' : '';
						return `_ __w_${name}: Any?${given}`;
					}
					let t = untypedArrayDestructuringParam(p, this.checker) ? 'Any?' : this.typeOf(p.name);
					// An object element's parameter stays as `mayBeNull` spells it (implicitly unwrapped, which takes the optional).
					if (closure && ts.isIdentifier(p.name) && !p.questionToken && ['Double', 'String', 'Bool'].includes(t) && this.states.optionalBinding(p.name)) return `${name}: ${this.bindsOptional(p.name, t)}`;
					if (this.states.nullishHeld(p)) return closure ? `${name}: ${nullishType(t)}` : `_ ${name}: ${nullishType(t)}${p.questionToken || p.initializer ? ' = nil' : ''}`;
					// `accessory: UITabAccessory | null`, checked without strictNullChecks: null still passes; the body reads it unwrapped.
					if (!closure && (this.optionalWidened(p) || this.isOptionalDiParam(p))) t = optionalType(t);
					else if (this.states.mayBeNull(p)) t = this.lenient || (closure && (this.protocols.has(t) || t.startsWith('any '))) ? optionalType(t) : implicitType(t);
					let given = '';
					if (p.questionToken || (p.initializer && !this.templateParams)) {
						if (!closure && this.constantDefault(p)) given = ` = ${this.storedInit(p.initializer!, t, false, p)}`;
						else {
							t = optionalType(t);
							if (!closure) given = ' = nil';
						}
					}
					if (isFunctionType(t)) t = '@escaping ' + t;
					if (!closure && this.opaqueArrayParam(p)) t = t.replace(/^JSArray<\w+>/, `JSArray<some ${this.opaqueArrayParam(p)}>`);
					return closure ? `${name}: ${t}` : `_ ${name}: ${t}${given}`;
				}),
		].join(', ');
	},

	/**
	 * The class of a module function's `C[]` parameter (`C` a program class) when the body only reads the array's
	 * elements and the function is only ever called: Swift takes it as `JSArray<some C>`, so an array of a subclass
	 * is passed as itself, not a copy (Swift's generic classes are invariant). Reads that give back an array of the
	 * element type or take an element (`filter`, `indexOf`) are left out: they would name the opaque type.
	 */
	opaqueArrayParam(this: Translator, p: ts.ParameterDeclaration): string | null {
		let found = this.opaqueArrays.get(p);
		if (found !== undefined) return found;
		found = null;
		const fn = p.parent;
		const el = p.type && ts.isArrayTypeNode(p.type) ? p.type.elementType : null;
		const cls = el && ts.isTypeReferenceNode(el) && !el.typeArguments ? this.checker.getTypeFromTypeNode(el).getSymbol()?.declarations?.find(ts.isClassDeclaration) : undefined;
		const name = /^JSArray<(\w+)>$/.exec(this.typeOf(p.name))?.[1];
		if (!this.library && ts.isFunctionDeclaration(fn) && fn.body && fn.name && !fn.typeParameters?.length && !hasModifier(fn, ts.SyntaxKind.ExportKeyword) && !hasModifier(fn, ts.SyntaxKind.DefaultKeyword) && ts.isIdentifier(p.name) && !p.questionToken && !p.initializer && !p.dotDotDotToken && cls && !cls.getSourceFile().isDeclarationFile && name && this.classNamed(name) === cls && !this.states.nullishHeld(p) && !this.states.widened(p)) {
			const param = this.checker.getSymbolAtLocation(p.name),
				self = this.checker.getSymbolAtLocation(fn.name);
			const reads = new Set(['length', 'forEach', 'map', 'some', 'every', 'find', 'findIndex']);
			let ok = true;
			const K = ts.SyntaxKind;
			const written = (n: ts.Node): boolean => (ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind >= K.FirstAssignment && n.parent.operatorToken.kind <= K.LastAssignment) || ((ts.isPrefixUnaryExpression(n.parent) || ts.isPostfixUnaryExpression(n.parent)) && (n.parent.operator === K.PlusPlusToken || n.parent.operator === K.MinusMinusToken)) || ts.isDeleteExpression(n.parent);
			const read = (id: ts.Identifier): boolean => {
				const at = id.parent;
				if (ts.isForOfStatement(at) && at.expression === id) return true;
				if (ts.isBinaryExpression(at) && [K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken].includes(at.operatorToken.kind)) return true;
				if (ts.isElementAccessExpression(at) && at.expression === id) return !written(at);
				if (!ts.isPropertyAccessExpression(at) || at.expression !== id || !reads.has(at.name.text)) return false;
				return at.name.text === 'length' ? !written(at) : ts.isCallExpression(at.parent) && at.parent.expression === at;
			};
			const visit = (n: ts.Node): void => {
				if (!ok) return;
				if (ts.isIdentifier(n) && n !== p.name && n !== fn.name) {
					const sym = this.checker.getSymbolAtLocation(n);
					if (sym === param && !read(n)) ok = false;
					// Swift infers the opaque element from each argument: an array of the class or a subclass, never nil.
					if (sym === self && !(ts.isCallExpression(n.parent) && n.parent.expression === n && this.subclassArray(n.parent.arguments[fn.parameters.indexOf(p)], name))) ok = false;
				}
				ts.forEachChild(n, visit);
			};
			visit(fn.getSourceFile());
			if (ok) found = name;
		}
		this.opaqueArrays.set(p, found);
		return found;
	},
	subclassArray(this: Translator, a: ts.Expression | undefined, cls: string): boolean {
		const given = a && !ts.isSpreadElement(a) ? /^JSArray<(\w+)>$/.exec(this.typeOf(a))?.[1] : undefined;
		return !!given && (given === cls || this.isSubclassOf(given, cls));
	},

	/**
	 * A parameter Swift gives its default value itself: a constant, unless the method it overrides takes the parameter as optional.
	 * An untyped one is given its default in the body, where an explicit undefined (nil) takes it too and null does not.
	 */
	/** An app parameter whose default its body applies (`paramPrelude`): an argument is given as the optional it may be. */
	filledDefault(this: Translator, d: ts.Declaration | undefined): boolean {
		return !this.library && !!d && ts.isParameter(d) && !!d.initializer && !d.dotDotDotToken && !this.templateParams && !d.getSourceFile().isDeclarationFile && !this.constantDefault(d);
	},

	/** Statements a function body starts with: rest arrays, computed defaults, destructured parameters. */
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
					const name = ident(p.name.text);
					const assigned = 'body' in fn && !!fn.body && this.needsVar(p.name, this.typeOf(p.name));
					const arg = `${RT.jsArg}(__arguments.storage, ${k})`;
					const pt = this.typeOf(p.name);
					let value: string;
					if (p.dotDotDotToken) value = `JSArray(__arguments.storage.dropFirst(${k}).map { ${this.fromAnyCode('$0', pt.replace(/^JSArray<(.*)>$/, '$1'), true)} })`;
					else if (p.initializer) value = `(${RT.jsFlat}(${arg}) == nil ? ${this.stored(p.initializer, p, pt)} : ${this.fromAnyCode(arg, pt, true)})`;
					else value = this.fromAnyCode(arg, p.questionToken ? optionalType(pt) : pt, true);
					push(p, `${i}${assigned ? 'var' : 'let'} ${name}: ${p.questionToken && !p.initializer ? optionalType(pt) : pt} = ${value}`);
				});
			return lines;
		}
		fn.parameters.forEach((p, k) => {
			if (this.skippedPreludeParams?.has(p)) return;
			const name = ts.isIdentifier(p.name) ? (p.name.text === 'self' && ts.findAncestor(fn, ts.isClassLike) ? '__param_self' : ident(p.name.text)) : `__p${k}`;
			// A parameter the body assigns is a variable of its own (Swift parameters are constants).
			const assigned = ts.isIdentifier(p.name) && 'body' in fn && !!fn.body && this.needsVar(p.name, this.typeOf(p.name));
			const pt = this.typeOf(p.name);
			const untyped = !!p.initializer && (this.isAny(p.initializer) || ((ts.isElementAccessExpression(p.initializer) || ts.isPropertyAccessExpression(p.initializer)) && this.isAny(p.initializer.expression)));
			if (hasUntypedOverrideParam(p, this.library, this.extendedDecls, (c) => this.throwsInfo.descendants(c), (q) => isUntyped(spelledType(this.typeOf(q.name)))) && ts.isIdentifier(p.name)) {
				const w = `__w_${name}`;
				const targetT = p.questionToken && !p.initializer ? optionalType(pt) : pt;
				const bindT = this.lenientRef(targetT);
				const val = p.initializer && !this.templateParams ? `(${RT.jsFlat}(${w}) == nil ? ${this.tryPrefix(p.initializer)}${this.stored(p.initializer, p, pt)} : ${this.fromAnyCode(w, pt, true)})` : this.fromAnyCode(w, targetT, true);
				push(p, `${i}${assigned ? 'var' : 'let'} ${name}: ${bindT} = ${val}`);
				return;
			}
			if (p.initializer && !this.templateParams && this.states.nullishHeld(p)) {
				// Only undefined takes the default: null stays.
				const nt = nullishType(pt);
				push(p, `${i}${assigned ? 'var' : 'let'} ${name}: ${nt} = ${name}.jsAny == nil ? ${nt}(${this.tryPrefix(p.initializer)}${this.stored(p.initializer, p, nt.slice('JSNullish<'.length, -1))}) : ${name}`);
			} else if (p.initializer && !this.templateParams && untyped && !isUntyped(spelledType(pt)) && !pt.endsWith('?') && ts.isIdentifier(p.name)) {
				// A default read from an untyped value (`mode = this.modes[side]`) may be undefined: the parameter is optional where Swift reads it.
				const sym = this.checker.getSymbolAtLocation(p.name);
				if (sym) this.undefinedVars.set(sym, optionalType(pt));
				const read = this.isAny(p.initializer) ? this.expr(p.initializer) : ts.isElementAccessExpression(p.initializer) ? `${RT.jsGet}(${this.expr(p.initializer.expression)}, ${this.propertyKey(p.initializer.argumentExpression)})` : `${RT.jsGet}(${this.expr((p.initializer as ts.PropertyAccessExpression).expression)}, ${swiftString((p.initializer as ts.PropertyAccessExpression).name.text)})`;
				push(p, `${i}${assigned ? 'var' : 'let'} ${name}: ${optionalType(pt)} = ${this.tryPrefix(p.initializer)}${name} ?? ${this.fromAny(read, optionalType(pt))}`);
			} else if (p.initializer && !this.templateParams && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || !this.constantDefault(p))) {
				const initType = untypedArrayDestructuringParam(p, this.checker) ? 'Any?' : this.typeOf(p.name);
				push(p, `${i}${assigned ? 'var' : 'let'} ${name}: ${initType} = ${this.tryPrefix(p.initializer)}${name} ?? ${this.stored(p.initializer, p, initType)}`);
			} else if (!p.initializer && ((this.optionalWidened(p) && !ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn)) || ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && !this.lenient && this.states.mayBeNull(p) && (this.protocols.has(pt) || pt.startsWith('any '))))) push(p, `${i}${assigned ? 'var' : 'let'} ${name}: ${implicitType(pt)} = ${name}`);
			else if (assigned) push(p, this.states.mayBeNull(p) ? `${i}var ${name}: ${this.lenient ? optionalType(pt) : implicitType(pt)} = ${name}` : `${i}var ${name} = ${name}`);
			if (this.states.destructuresEmpty(p)) {
				const first = ts.isObjectBindingPattern(p.name) ? p.name.elements[0] : undefined;
				const key = first && !first.dotDotDotToken ? (first.propertyName ?? first.name) : undefined;
				const keyText = key && (ts.isIdentifier(key) || ts.isStringLiteral(key)) ? swiftString(key.text) : null;
				push(p, `${i}let ${name} = try ${ts.isArrayBindingPattern(p.name) || keyText ? `${RT.jsDestructured}(${name}, ${keyText ?? 'nil'})` : `${RT.jsObjectRequired}(${name})`}`);
			}
			// A destructured parameter the body assigns binds variables.
			if (!ts.isIdentifier(p.name)) {
				const ptParam = this.paramType(p);
				const heldParam = isUntyped(spelledType(ptParam)) ? 'Any?' : /^JSArray<.*\?>[?!]?$/.test(ptParam) ? ptParam : this.states.optionalElements(p) ? optionalElementsType(ptParam) : '';
				push(p, this.bindTo(p.name, name, heldParam, 'body' in fn && !!fn.body && boundNames(p.name).some((b) => assignsTo(fn.body!, this.checker.getSymbolAtLocation(b), this.checker))));
			}
		});
		return lines;
	},
};
