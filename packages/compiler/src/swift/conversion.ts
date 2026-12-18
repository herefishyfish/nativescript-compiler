// Conversions between Swift representations: object classes, casts, boxing, key plans.
import ts from 'typescript';
import { escapingFunction, escapingParam, functionParts, hasTopLevelArrow, ident, isOptional, optionalType, scriptLength, splitTopLevel, swiftString, unwrapFunction, RT, type FunctionParts } from './syntax.ts';
import type { Translator } from './translator.ts';
import { keyedClass, notedField } from '../semantics/shapes.ts';
import { plan, structural, type Value } from '../semantics/conversion.ts';
import { isKit, isNamed, isUntyped, parseNativeType, spelledType } from '../semantics/types.ts';
import { accessedDeclaration } from '../semantics/lang.ts';
import { hasModifier } from '../semantics/ast.ts';
import { isCoreDeclaration } from '../program/core-facts.ts';
import { isStatic } from '../semantics/throws.ts';
import { typedCollection } from './native/bridging.ts';
import { rethrowUnlessRefused } from '../semantics/refusals.ts';
import { observers } from '../semantics/observers.ts';

export const conversionMethods = {
	/**
	 * `obj.field = untyped` (app code) on an object of the program's or core's classes: written by name
	 * (`jsSet`), as JavaScript's write is, so a core property's setter converts what it takes (a color's
	 * string) and a typed field refuses a value of another type with a TypeError.
	 */
	untypedWrite(this: Translator, left: ts.Expression, right: ts.Expression): boolean {
		if (this.lenient || this.library || !ts.isPropertyAccessExpression(left) || left.questionDotToken) return false;
		if (notedField(this.states, left)) return true;
		if (this.checkedPlacementEntry(right)) return false;
		try {
			if (!this.isAny(right) || this.isAny(left) || this.isAny(left.expression)) return false;
		} catch (e) {
			rethrowUnlessRefused(e);
			return false;
		}
		const decl = accessedDeclaration(this.resolve(left.name), true);
		if (!decl || !(ts.isPropertyDeclaration(decl) || ts.isPropertySignature(decl) || ts.isSetAccessorDeclaration(decl) || ts.isGetAccessorDeclaration(decl))) return false;
		if (!ts.isClassLike(decl.parent) || isStatic(decl) || left.expression.kind === ts.SyntaxKind.SuperKeyword) return false;
		if (decl.getSourceFile().isDeclarationFile) return isCoreDeclaration(decl);
		// A component's class has no members by name: its fields are written typed.
		if (ts.isClassDeclaration(decl.parent) && this.isComponentClass(decl.parent)) return false;
		// Nor has a service's or a native subclass's: its fields are. An accessor typed without the null a non-strict app
		// gives it can't be written typed.
		return !ts.isPropertyDeclaration(decl) || keyedClass(decl.parent, this.states, this.shapeFacts());
	},

	isComponentClass(this: Translator, cls: ts.ClassDeclaration): boolean {
		return this.framework.componentClass(cls) || (!!cls.name && this.components.has(cls.name.text));
	},

	/** Lenient code: a setter without a getter given undefined runs with it, as the type's zero for a primitive. */
	setterOnlyValue(this: Translator, p: ts.Identifier, optional: string): string {
		const base = optional.replace(/\?$/, '');
		const zero = ['String', 'Double', 'Bool'].includes(base) ? this.zero(base) : null;
		return zero !== null ? `let ${ident(p.text)}: ${base} = newValue ?? ${zero}` : this.lenientRef(base) !== base ? `let ${ident(p.text)}: ${this.lenientRef(base)} = newValue` : `let ${ident(p.text)} = newValue!`;
	},

	/** A class the program declares that `new T()` makes, not a native subclass: whether making one throws; null for any other type. */
	plainClass(this: Translator, type: string): { throws: boolean } | null {
		if (!/^[A-Z]\w*$/.test(type)) return null;
		const cls = this.classNamed(type);
		// A class of data alone: no base, so making one has no effects.
		if (!cls || !ts.isClassDeclaration(cls) || cls.typeParameters?.length || hasModifier(cls, ts.SyntaxKind.AbstractKeyword) || cls.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword)) return null;
		for (let c: ts.ClassLikeDeclaration | undefined = cls; c; c = this.sourceBase(c)) {
			const ctor = c.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body);
			if (ctor) {
				if (ctor.parameters.some((p) => !p.questionToken && !p.initializer)) return null;
				break;
			}
		}
		return { throws: this.initThrows(type) || this.throwsInfo.initThrows(cls) };
	},

	/** A typed function value as an untyped JavaScript function, callable through `jsCall`, its `name` and `length` script's to read. */
	boxFunction(this: Translator, code: string, type: string, restAt = -1, name = '', length?: number, trailing?: { ref: string; from: number }, nullable?: boolean): string {
		if (nullable === undefined) nullable = this.lenient;
		// Already a script function (a built-in placed untyped, which counts its arguments).
		if (/^jsFunction\("\w+", \d+\) \{ a in [^{}]*\}$/.test(code)) return code;
		let fn = functionParts(isOptional(type) ? type.replace(/\?$/, '').replace(/^\((.*)\)$/, '$1') : type)!;
		if (fn.params.some((p) => !!functionParts(p.replace(/^@escaping /, '')) && !p.startsWith('@escaping '))) fn = functionParts(escapingFunction(fn))!;
		if (restAt < 0) restAt = fn.rest;
		// Lenient code: the function's own declaration may give undefined for an object.
		if (this.lenientRef(fn.result) !== fn.result) fn = functionParts(`(${fn.params.join(', ')}) throws -> ${optionalType(fn.result)}`)!;
		// Inside the `try` of the call: an argument of a type the parameter cannot hold is a TypeError.
		const args = fn.params.map((p, k) => (k === restAt ? `${p}(__a.dropFirst(${k}).map { ${this.fromAnyCode('$0', p.replace(/^JSArray<(.*)>$/, '$1'), true)} })` : this.throwingConverts(() => this.presentFromAny(`${RT.jsArg}(__a, ${k})`, p.replace(/^@escaping /, ''), true, true))));
		const result = (call: string) => (fn.result === 'Void' ? `${call}; return nil` : `return ${this.convert(call, fn.result, 'Any?')}`);
		// Called with fewer arguments, a function whose last parameters have defaults is called by name, which gives them.
		const fewer = trailing
			? Array.from({ length: fn.params.length - trailing.from }, (_, k) => trailing.from + k)
					.map((n) => `if __a.count <= ${n} { ${result(this.marks.tryCode(`${trailing.ref}(${args.slice(0, n).join(', ')})`))} }; `)
					.join('')
			: '';
		const body = fewer + result(this.marks.tryCode(`__f(${args.join(', ')})`));
		const arity = length ?? (restAt >= 0 ? restAt : fn.params.length);
		const cell = this.functionCell(fn.text);
		// One conversion per function type, written once on its cell; a call with defaults filled by name stays inline.
		// A function value that may be undefined (lenient code's, an optional) stays undefined.
		if (cell && !trailing) return `${cell}.${this.cellStatic(cell, 'script', `${RT.jsBoxedFunction}(Self(f: __f)) { ${RT.jsFunction}(name, length) { (__a: [Any?]) throws -> Any? in ${body} } }`)}${nullable ? 'OrNil' : ''}(${swiftString(name)}, ${arity}, ${code})`;
		const make = `${RT.jsFunction}(${swiftString(name)}, ${arity}) { (__a: [Any?]) throws -> Any? in ${body} }`;
		const box = `{ (__f: @escaping ${fn.text}) -> JSFunctionObject in ${cell ? `${RT.jsBoxedFunction}(${cell}(f: __f)) { ${make} }` : make} }`;
		// `if let`, not `Optional.map`: a closure passed through a generic is a new thunk, another function to `===`.
		return nullable ? `{ (__g: (${fn.text})?) -> JSFunctionObject? in if let __g { return ${box}(__g) } else { return nil } }(${code})` : `${box}(${code})`;
	},

	/** A function the program declares, held untyped: a function object of its name and `length`. */
	boxDeclared(this: Translator, ref: string, decl: ts.FunctionDeclaration): string {
		const t = this.boxedGeneric(decl, escapingFunction(functionParts(this.functionValueType(decl))!));
		const from = decl.parameters.findIndex((p) => p.initializer);
		const byName = from >= 0 && !decl.typeParameters?.length && decl.parameters.slice(from).every((p) => p.initializer && !p.dotDotDotToken) && splitTopLevel(this.params(decl, false)).every((p) => p.trim().startsWith('_ '));
		// Called by name with fewer arguments: the function itself, not its value (`declaredValue`).
		const rawNamed = /^FunctionCell_\w+\.(?:declared\w*\("[^"]*"|local\w*\(\w+), (.*)\)$/s.exec(ref)?.[1] ?? ref;
		const named = /^\{ (?:try )?([\w.`]+)\([^)]*\) \}$/.exec(rawNamed)?.[1] ?? rawNamed;
		const restAt = this.readsArguments(decl) ? 0 : decl.parameters.findIndex((p) => p.dotDotDotToken);
		return this.boxFunction(ref, t, restAt, decl.name?.text ?? '', scriptLength(decl), byName ? { ref: named, from } : undefined, false);
	},

	/** An untyped function value called as the typed function `fn`. */
	unboxFunction(this: Translator, code: string, fn: FunctionParts, orNil = false): string {
		const params = fn.params.map((p, k) => `__p${k}: ${p}`);
		const escapingIdx = fn.params.map((p, k) => (!p.startsWith('@escaping ') && functionParts(p) && !isOptional(p) ? k : -1)).filter((k) => k >= 0);
		const pname = (k: number) => (escapingIdx.includes(k) ? `__e${k}` : `__p${k}`);
		const arg = (p: string, k: number) => this.convert(pname(k), p.replace(/^@escaping /, ''), 'Any?');
		const call = fn.rest >= 0 ? this.marks.tryCode(`${RT.jsCall}(__f, spread: [${fn.params.slice(0, fn.rest).map(arg).join(', ')}] + __p${fn.rest}.storage.map { $0 as Any? })`) : this.marks.tryCode(`${RT.jsCall}(__f${fn.params.map((p, k) => `, ${arg(p, k)}`).join('')})`);
		const body = fn.result === 'Void' ? `_ = ${call}` : `return ${this.presentFromAny(call, fn.result, true, true)}`;
		const cell = this.functionCell(fn.text);
		let inner = cell ? this.keeping('__i', body, fn.result) : body;
		for (const k of [...escapingIdx].reverse()) {
			inner = `${fn.result === 'Void' ? '' : 'return '}try withoutActuallyEscaping(__p${k}) { __e${k} in ${inner} }`;
		}
		const made = `{ (${params.join(', ')}) throws -> ${fn.result} in ${inner} }`;
		// A closure of exactly this type passes through as it is.
		if (!cell) return `{ (__f: Any?) -> ${fn.text} in (${RT.jsFlat}(__f) as? ${fn.text}) ?? ${made} }(${code})`;
		const name = this.cellStatic(cell, 'fromScript', `if let __t = ${RT.jsFlat}(__f) as? ${fn.text} { return __t }; if let __box = ${RT.jsFlat}(__f) as? JSFunctionObject, let __cell = __box.typedCell as? Self { return __cell.f }; let __i = JSFunctionAlias(of: __f); return ${RT.jsIdentified}(Self(f: ${made}), __i).f`);
		return orNil ? this.marks.implicitOf(code, cell, `${name}OrNil`) : `${cell}.${name}(${code})`;
	},

	/** The function declaration `e` reads as a value (not called, not a receiver), when the read is one value (see `declaredValue`). */
	declaredFunctionRead(this: Translator, e: ts.Identifier): ts.FunctionDeclaration | null {
		if (this.namedCall) return null;
		const p = e.parent;
		if ((ts.isCallExpression(p) || ts.isNewExpression(p) || ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === e) return null;
		if (ts.isTypeOfExpression(p) || (ts.isTaggedTemplateExpression(p) && p.tag === e) || ts.isDecorator(p)) return null;
		const decl = this.resolve(e)?.declarations?.find((d): d is ts.FunctionDeclaration => ts.isFunctionDeclaration(d) && !!d.body);
		if (!decl?.name || decl.getSourceFile().isDeclarationFile || decl.typeParameters?.length || decl.asteriskToken || this.takesThis(decl)) return null;
		// Given to the language's or a platform's API (`list.map(f)`, which rethrows what `f` may throw), which never compares it: as it is.
		if ((ts.isCallExpression(p) || ts.isNewExpression(p)) && p.arguments?.includes(e)) {
			const sig = this.checker.getResolvedSignature(p);
			const callee = sig?.getDeclaration();
			const paramDecl = sig?.getParameters()[p.arguments.indexOf(e)]?.valueDeclaration;
			const paramType = paramDecl ? this.checker.getTypeAtLocation(paramDecl) : undefined;
			if (callee && callee.getSourceFile().isDeclarationFile && !isCoreDeclaration(callee) && paramType && this.checker.getNonNullableType(paramType).getCallSignatures().length > 0) return null;
		}
		return decl;
	},

	/** The locals `statements` declares before `fns`, for those read as values: one function per run of their scope, as JavaScript's. */
	localDeclarationsOf(this: Translator, fns: ts.FunctionDeclaration[]): string[] {
		return fns.flatMap((fn) => {
			if (!fn.name || !fn.body || ts.isSourceFile(fn.parent) || ts.isModuleBlock(fn.parent)) return [];
			let read = false;
			const visit = (n: ts.Node): void => {
				if (read) return;
				if (ts.isIdentifier(n) && n.text === fn.name!.text && n !== fn.name && this.declaredFunctionRead(n) === fn) {
					read = true;
					return;
				}
				ts.forEachChild(n, visit);
			};
			visit(fn.parent);
			if (!read || !this.functionCell(escapingFunction(functionParts(this.functionValueType(fn))!))) return [];
			const name = ident(`__${fn.name.text}Declaration`);
			this.localDeclarations.set(fn, name);
			return [`${this.indent}let ${name} = JSFunctionDeclaration()`];
		});
	},

	/**
	 * A function declaration read as a value: the same function at every read. Swift makes a new closure at each
	 * read of a function, so a module's function is its first closure, kept by name, and a nested one stands for the
	 * declaration's local of the current run of its scope.
	 */
	declaredValue(this: Translator, ref: string, decl: ts.FunctionDeclaration): string {
		const type = escapingFunction(functionParts(this.functionValueType(decl))!);
		const cell = this.functionCell(type);
		const topLevel = ts.isSourceFile(decl.parent) || ts.isModuleBlock(decl.parent);
		const fn = functionParts(type)!;
		const fwdArgs = fn.params.map((_, k) => `$${k}`).join(', ');
		const fwd = `{ ${this.throwsInfo.fn(decl) ? 'try ' : ''}${ref}(${fwdArgs}) }`;
		if (!cell) return topLevel ? fwd : ref;
		const local = this.localDeclarations.get(decl);
		if (local) {
			const params = fn.params.map((p, k) => `__p${k}: ${escapingParam(p)}`);
			const call = this.marks.tryCode(`__h(${fn.params.map((_, k) => `__p${k}`).join(', ')})`);
			const closure = `{ (${params.join(', ')}) throws -> ${fn.result} in ${this.keeping('__i', fn.result === 'Void' ? call : `return ${call}`, fn.result)} }`;
			return `${cell}.${this.cellStatic(cell, 'local', `let __i = JSFunctionAlias(declaration: __d); return ${RT.jsIdentified}(Self(f: ${closure}), __i).f`)}(${local}, ${fwd})`;
		}
		if (!topLevel) return ref;
		// Named by its Swift path, which is the program's one function of that name.
		const id = (this.appModule && ref.startsWith(`${this.appModule}.`) ? ref.slice(this.appModule.length + 1) : ref).replace(/`/g, '');
		if (!this.functionDepth) this.isolatedInit = true;
		// Wrap top-level `func` in a forwarding closure so Swift 6 `@MainActor @Sendable` function values convert cleanly to non-isolated closure types.
		return `${cell}.${this.cellStatic(cell, 'declared', `${RT.jsDeclaredFunction}(id, Self(f: __h)).f`)}(${swiftString(id)}, ${fwd})`;
	},

	/** A closure body that keeps `alias` alive with the closure: what makes the closure's key the alias's. */
	keeping(this: Translator, alias: string, body: string, result: string): string {
		return result === 'Void' ? this.marks.tryCode(`withExtendedLifetime(${alias}) { () throws -> Void in ${body} }`) : `return try withExtendedLifetime(${alias}) { () throws -> ${result} in ${body} }`;
	},

	/**
	 * `code`, a function of type `from`, adapted to `to` (`params` and `body` of the closure made, calling it as `__h`):
	 * the closure stands for `code`, to `===`. `orNil`: `code` may be missing, and the adapted function is then too.
	 */
	adapter(this: Translator, code: string, from: string, to: FunctionParts, params: string[], body: string, orNil: boolean): string {
		const gc = this.functionCell(to.text);
		// The adapter is a static of `to`'s cell, which can't name a type parameter `to` doesn't.
		const hc = this.typeParameters(from).every((g) => this.typeParameters(to.text).includes(g)) ? this.functionCell(from) : null;
		if (!hc || !gc) {
			const wrap = `{ (__h: @escaping ${from}) -> ${to.text} in { (${params.join(', ')}) throws -> ${to.result} in ${body} } }`;
			// `if let`, not `Optional.map`: a closure passed through a generic is a new thunk, another function to `===`.
			return orNil ? `{ (__g: (${from})?) -> (${to.text})? in if let __g { return ${wrap}(__g) } else { return nil } }(${code})` : `${wrap}(${code})`;
		}
		const closure = `{ (${params.join(', ')}) throws -> ${to.result} in ${this.keeping('__i', body, to.result)} }`;
		const name = this.cellStatic(gc, 'adapting', `let __i = JSFunctionAlias(cell: ${hc}(f: __h)); return ${RT.jsIdentified}(Self(f: ${closure}), __i).f`, from, orNil);
		return `${gc}.${name}${orNil ? 'OrNil' : ''}(${code})`;
	},

	/** Swift code of type `from` where Swift needs `to`: functions are adapted parameter by parameter. */
	convert(this: Translator, input: string | Value, from: string, to: string): string {
		const value = this.marks.valued(input),
			code = value.code;
		if (to.replace(/[?!]$/, '') === 'Double' && /^[A-Z]\w*\.[A-Za-z_]\w*$/.test(code) && this.native.isEnumType(code.split('.')[0])) return `Double(${code}.rawValue)`;
		if (from === to) return code;
		// Lenient string/bool/symbol-to-number and number-to-string coercion.
		if ((from === 'String' || from === 'String?') && (to === 'Double' || to === 'Double?')) {
			if (from === 'String?' && to === 'Double?') return `(${code}).map { ${RT.jsNumberFromString}($0) }`;
			if (from === 'String?') return `${RT.jsNumberFromString}(${code} ?? "")`;
			return `${RT.jsNumberFromString}(${code})`;
		}
		if ((from === 'Bool' || from === 'Bool?') && (to === 'Double' || to === 'Double?')) {
			if (from === 'Bool?' && to === 'Double?') return `(${code}).map { $0 ? 1.0 : 0.0 }`;
			if (from === 'Bool?') return `((${code}) == true ? 1.0 : 0.0)`;
			return `((${code}) ? 1.0 : 0.0)`;
		}
		if ((from === 'JSSymbol' || from === 'JSSymbol?') && (to === 'Double' || to === 'Double?')) {
			if (to === 'Double?') return this.marks.ownTried(`(${code} as JSSymbol?).map { try ${RT.jsToNumberThrowing}($0) }`);
			return this.marks.ownTried(`${RT.jsToNumberThrowing}(${code})`);
		}
		if ((from === 'JSSymbol' || from === 'JSSymbol?') && (to === 'String' || to === 'String?')) {
			if (to === 'String?') return this.marks.ownTried(`(${code} as JSSymbol?).map { try ${RT.jsStringThrowing}($0) }`);
			return this.marks.ownTried(`${RT.jsStringThrowing}(${code})`);
		}
		if ((from === 'Double' || from === 'Double?') && (to === 'String' || to === 'String?')) {
			if (from === 'Double?' && to === 'String?') return `(${code}).map { ${RT.jsToString}($0) }`;
			if (from === 'Double?') return `((${code}).map { ${RT.jsToString}($0) } ?? "")`;
			return `${RT.jsToString}(${code})`;
		}
		// A `JSNullish<T>` placed into an untyped slot preserves null vs undefined via `.jsAny`; into a plain `T` or `T?` slot it unwraps via `.optional`.
		const fromEmitted = this.swiftTypeShape(from);
		const toEmitted = this.swiftTypeShape(to);
		if ((fromEmitted.presence === 'nullish' || this.marks.shapeOf(code)?.presence === 'nullish') && toEmitted.presence !== 'nullish') {
			const optNullish = /[?!]$/.test(from);
			if (toEmitted.presence === 'any') {
				const anyCode = optNullish ? `(${this.marks.memberOf(code, '?.', 'jsAny')} ?? nil)` : this.marks.memberOf(code, '.', 'jsAny');
				return this.marks.shaped(anyCode, { presence: 'any', kind: 'value', baseType: 'Any' });
			}
			const innerBase = fromEmitted.baseType ?? this.marks.shapeOf(code)?.baseType;
			if (innerBase) {
				const opt = optNullish ? `${code}?.optional` : `${code}.optional`;
				return this.convert(opt, optionalType(innerBase), to);
			}
		}
		const widened = /^JSArray<([^?>]+)>(\??)$/.exec(from);
		const widenedTo = /^JSArray<([^?>]+)\?>(\??)$/.exec(to);
		if (widened && widenedTo && widened[1] === widenedTo[1]) {
			const el = widened[1];
			if (['String', 'Double', 'Bool'].includes(el)) {
				return widened[2] ? `${code}.map { JSArray<${el}?>($0.storage.map { $0 }) }` : `JSArray<${el}?>(${code}.storage.map { $0 })`;
			}
			if (!this.library) {
				return widened[2] || widenedTo[2] ? `(${code} as JSArray<${el}>?).map { $0.jsView(as: ${el}?.self) }` : `(${code}).jsView(as: ${el}?.self)`;
			}
		}
		const narrowedArr = /^JSArray<(.+)\?>([?!]?)$/.exec(from);
		if (narrowedArr && /^JSArray<(.+)>(\??)$/.exec(to)?.[1] === narrowedArr[1]) {
			const el = narrowedArr[1];
			const z = this.zero(el);
			const toOpt = to.endsWith('?');
			if (narrowedArr[2] && toOpt) return `(${code}).map { JSArray<${el}>($0.storage.${z ? `map { $0 ?? ${z} }` : 'compactMap { $0 }'}) }`;
			const storage = narrowedArr[2] ? `(${code}?.storage ?? [])` : `${code}.storage`;
			return z ? `JSArray<${el}>(${storage}.map { $0 ?? ${z} })` : `JSArray<${el}>(${storage}.compactMap { $0 })`;
		}
		// `JSRecord<T>` (or optional `JSRecord<T>?`) widened to `JSRecord<T?>` / `JSRecord<T?>?`.
		const recFrom = /^JSRecord<([^?>]+)>(\??)$/.exec(from);
		const recTo = /^JSRecord<([^?>]+)\?>(\??)$/.exec(to);
		if (recFrom && recTo && recFrom[1] === recTo[1]) {
			const make = (r: string) => `JSRecord<${recTo[1]}?>(object: (${r}).object)`;
			return recFrom[2] ? `${code}.map { ${make('$0')} }` : make(code);
		}
		// `JSWeakRef<Sub>` (or optional) widened to `JSWeakRef<AnyObject>` (or a base class): a weak ref to the same target.
		const weakFrom = /^JSWeakRef<(.+)>([?!]?)$/.exec(from);
		const weakTo = /^JSWeakRef<(.+)>([?!]?)$/.exec(to);
		if (weakFrom && weakTo && weakFrom[1] !== weakTo[1] && (weakTo[1] === 'AnyObject' || this.isSubclassOf(weakFrom[1], weakTo[1]))) {
			const toT = `JSWeakRef<${weakTo[1]}>`;
			const wrapped = `(${code} as JSWeakRef<${weakFrom[1]}>?).flatMap { $0.deref() }.map { ${toT}($0) }`;
			return weakTo[2] || this.lenient ? wrapped : this.marks.unwrappedCode(wrapped);
		}
		// A script class implementing `EventData` (not inheriting kit's `EventData` class): wrapped in `EventData(jsObject:)` sharing its dynamic backing.
		const fromBare = from.replace(/[?!]$/, '');
		const fromSimple = fromBare.replace(/^.*\./, '');
		if (!this.library && isNamed(spelledType(to.replace(/[?!]$/, '')), 'EventData') && !isNamed(spelledType(fromSimple), 'EventData') && !isUntyped(spelledType(from)) && !this.core.extendsKit(fromSimple, 'EventData') && !this.isSubclassOf(fromSimple, 'EventData') && !!(this.classNamed(fromBare) || this.classNamed(fromSimple))) {
			if (isOptional(to) || this.lenient) return `(${code} as ${fromBare}?).map { EventData(jsObject: $0) }`;
			return `EventData(jsObject: ${code})`;
		}
		// Kit's `EventData` placed into a gesture/event shape (`GestureEventData` -> `Object_...`): view it dynamically.
		if (!this.library && isNamed(spelledType(fromSimple), 'EventData') && this.isObjectShape(to.replace(/[?!]$/, ''))) {
			const toShape = to.replace(/[?!]$/, '');
			return isOptional(from) || from.endsWith('!') || isOptional(to) ? this.marks.unwrappedIf(`(${code} as EventData?).map { ${this.viewOf(toShape, '$0')} }`, !isOptional(to) && !to.endsWith('!')) : this.viewOf(toShape, code);
		}
		if (isNamed(spelledType(from), 'JSMatch') && to === 'JSArray<String?>') return `${code}${/[?!]$/.test(from) ? '!' : ''}.values`;
		const rxFrom = /^Rx(?:Observable|Subject|BehaviorSubject|ReplaySubject)<(.+)>[?!]?$/.exec(from)?.[1],
			rxTo = /^RxObservable<(.+)>[?!]?$/.exec(to)?.[1];
		if (rxFrom && rxTo && rxFrom !== rxTo) return `${code}.mapValues { (__v: ${rxFrom}) -> ${rxTo} in ${this.convert('__v', rxFrom, rxTo)} }`;
		const sigFrom = /^Signal<(.+)>[?!]?$/.exec(from)?.[1],
			sigTo = /^Signal<(.+)>[?!]?$/.exec(to)?.[1];
		if (sigFrom && sigTo && sigFrom !== sigTo) {
			const read = this.convert('__s.value', sigFrom, sigTo);
			return `{ (__s: Signal<${sigFrom}>) -> Signal<${sigTo}> in Signal<${sigTo}>(computing: { ${plan(this.typeSlot(sigFrom), this.typeSlot(sigTo), this.lenient ? 'lenient' : 'checked').throws && this.marks.markOf(read)?.op !== 'try' ? `try ${read}` : read} }) }(${code})`;
		}
		// A promise of a value where a promise of any value is wanted (`unzip(): Promise<any>` returning a `Promise<string>`): the same settlement.
		const settles = /^JSPromise<(.+)>([?!]?)$/.exec(from);
		if (settles && !isUntyped(spelledType(settles[1])) && /^JSPromise<Any\?>[?!]?$/.test(to)) {
			if (/^JSPromise<Any\?>\.(?:resolve|reject|race|any)\(/.test(code)) return code;
			const widened = `.then { (__v: ${settles[1]}) -> Any? in ${this.convert('__v', settles[1], 'Any?')} }`;
			return settles[2] ? this.marks.unwrappedIf(`(${code}).map { $0${widened} }`, !to.endsWith('?')) : `(${code})${widened}`;
		}
		// A match where an array of strings is wanted (`return s.match(/x/g)` declared `string[]`).
		if (isNamed(spelledType(from), 'JSMatch') && /^JSArray<String>[?!]?$/.test(to)) {
			const read = /[?!]$/.test(from) ? `(${code})?.jsStrings` : `(${code}).jsStrings`;
			return /[?!]$/.test(to) || !/[?!]$/.test(from) ? read : this.marks.implicitOf(read);
		}
		// A tuple (`['a', 'b'] as const`) where an array or untyped value is wanted: an array of its elements.
		const tupleMatch = /^\((.*)\)([?!]?)$/.exec(from);
		const tuple = tupleMatch?.[1];
		const element = /^JSArray<(.*)>[?!]?$/.exec(to)?.[1] ?? (isUntyped(spelledType(to)) ? 'Any?' : undefined);
		if (tuple && element && !functionParts(from.replace(/[?!]$/, ''))) {
			const items = splitTopLevel(tuple);
			if (items.length > 1) {
				const arr = `JSArray<${element}>([${items.map((it, k) => this.convert(`__t.${k}`, it, element)).join(', ')}])`;
				if (tupleMatch![2]) return `(${code}).map { (__t: (${tuple})) -> JSArray<${element}> in ${arr} }`;
				return `{ (__t: ${from}) -> JSArray<${element}> in ${arr} }(${code})`;
			}
		}
		// An array asserted or placed as a fixed-length tuple (`args.slice(0, 6).map(...) as Matrix2D`): tuple of its elements.
		const arrEl = /^JSArray<(.+)>[?!]?$/.exec(from)?.[1];
		const toTuple = /^\((.*)\)([?!]?)$/.exec(to);
		if (arrEl && toTuple && !functionParts(to.replace(/[?!]$/, ''))) {
			const items = splitTopLevel(toTuple[1]);
			if (items.length > 1) {
				const converted = items.map((it, k) => this.convert(arrEl === 'Any?' ? `${RT.jsArg}(__a.storage, ${k})` : `__a[${k}]`, arrEl, it));
				const throws = converted.some((c) => /\btry\s/.test(c));
				const tup = `(${converted.join(', ')})`;
				const opt = isOptional(from) || from.endsWith('!');
				const fn = `{ (__a: JSArray<${arrEl}>) ${throws ? 'throws ' : ''}-> (${toTuple[1]}) in ${tup} }`;
				return opt ? this.marks.unwrappedIf(`${throws ? 'try ' : ''}(${code} as JSArray<${arrEl}>?).map(${fn})`, !toTuple[2]) : `${throws ? 'try ' : ''}${fn}(${code})`;
			}
		}
		if (from.replace(/[?!]$/, '') === 'EventData' && to.replace(/[?!]$/, '') === 'JSRecord<Any?>') {
			return /[?!]$/.test(from) ? `(${code}).map { JSRecord<Any?>(object: ($0 as? JSObject) ?? JSObject()) }` : `JSRecord<Any?>(object: (${code} as? JSObject) ?? JSObject())`;
		}
		// One interface's object where another, structurally the same, is wanted (`DuoFold` for `StageFold`): an object of that one with its keys.
		const fromShape = from.replace(/[?!]$/, ''),
			toShape = to.replace(/[?!]$/, '');
		if (fromShape !== toShape && fromShape.startsWith('(') && toShape.startsWith('(') && !functionParts(fromShape) && !functionParts(toShape)) {
			const fi = splitTopLevel(fromShape.slice(1, -1)),
				ti = splitTopLevel(toShape.slice(1, -1));
			if (fi.length > 1 && fi.length === ti.length && fi.some((x, k) => x !== ti[k])) {
				const converted = fi.map((x, k) => this.convert(`__t.${k}`, x, ti[k]));
				const throws = converted.some((c) => /\btry\s|\bfromScript(?:OrNil)?\(/.test(c));
				const map = `{ (__t: ${fromShape}) ${throws ? 'throws ' : ''}-> ${toShape} in (${converted.map((c) => (/\bfromScript(?:OrNil)?\(/.test(c) && !/\btry\s/.test(c) ? `try ${c}` : c)).join(', ')}) }`;
				const out = isOptional(from) || from.endsWith('!') ? this.marks.unwrappedIf(`${throws ? 'try ' : ''}(${code}).map(${map})`, !(isOptional(to) || to.endsWith('!'))) : `${throws ? 'try ' : ''}${map}(${code})`;
				return out;
			}
		}
		if (fromShape !== toShape && fromShape.startsWith('JSIterable<') && toShape.startsWith('JSIterable<')) {
			const adapted = isOptional(from) || from.endsWith('!') ? `(${code}).map { ${RT.jsIterable}($0 as JSIterableValue) as ${toShape} }` : `(${RT.jsIterable}(${code} as JSIterableValue) as ${toShape})`;
			return isOptional(from) || from.endsWith('!') ? this.marks.unwrappedIf(adapted, !(isOptional(to) || to.endsWith('!'))) : adapted;
		}
		if (fromShape !== toShape && (fromShape.startsWith('JSIterator<') || fromShape.startsWith('JSGenerator<')) && toShape.startsWith('JSIterator<')) {
			const el = toShape.slice('JSIterator<'.length, -1);
			const adapted = isOptional(from) || from.endsWith('!') ? `(${code}).map { JSIteratorAdapter<${el}>($0) }` : `JSIteratorAdapter<${el}>(${code})`;
			return isOptional(from) || from.endsWith('!') ? this.marks.unwrappedIf(adapted, !(isOptional(to) || to.endsWith('!'))) : adapted;
		}
		if (fromShape !== toShape && this.sourceExtends(toShape, fromShape)) {
			const cast = isOptional(from) || from.endsWith('!') ? `(${code} as? ${toShape})` : `(${code} as! ${toShape})`;
			return isOptional(from) || from.endsWith('!') ? this.marks.unwrappedIf(cast, !(isOptional(to) || to.endsWith('!'))) : cast;
		}
		// An object of a known shape where a dictionary is wanted: a dictionary of its entries.
		if (this.isObjectShape(fromShape) && /^JSRecord<.+>$/.test(toShape)) return this.fromAny(code, to);
		if (fromShape === 'JSObject' && /^JSRecord<.+>$/.test(toShape)) {
			return isOptional(from) || from.endsWith('!') ? this.marks.unwrappedIf(`(${code}).map { ${toShape}(object: $0) }`, !(isOptional(to) || to.endsWith('!'))) : `${toShape}(object: ${code})`;
		}
		const fromClass = fromShape !== toShape && this.isObjectShape(toShape) ? this.classNamed(fromShape) : undefined;
		if (fromShape !== toShape && this.isObjectShape(toShape) && (this.isObjectShape(fromShape) || this.protocols.has(fromShape) || (!!fromClass && this.states.viewedClass(fromClass)))) {
			return isOptional(from) || from.endsWith('!') ? this.marks.unwrappedIf(`(${code}).map { ${this.viewOf(toShape, '$0')} }`, !(isOptional(to) || to.endsWith('!'))) : this.viewOf(toShape, code);
		}
		const fromGenericCls = /^(\w+)<.+>$/.exec(fromShape)?.[1];
		const fromGenericDecl = fromGenericCls ? this.classNamed(fromGenericCls) : undefined;
		if (!this.library && fromShape !== toShape && this.protocols.has(toShape) && (this.isObjectShape(fromShape) || (!!fromGenericCls && (!fromGenericDecl || !this.conformsToProtocol(fromGenericDecl, toShape))))) {
			return isOptional(from) || from.endsWith('!') ? this.marks.unwrappedIf(`(${code}).map { ${toShape}Object(jsObject: $0) }`, !(isOptional(to) || to.endsWith('!'))) : `${toShape}Object(jsObject: ${code})`;
		}
		if (from === 'Any?' && to === 'Any??') return `(${code}.map { $0 as Any? })`;
		if (isUntyped(spelledType(to))) {
			const box = this.boxStep(from);
			if (box.composite === 'void') return from === 'Void' ? `${RT.jsUndefined}(${code})` : code;
			if (box.composite === 'enum') return this.untypedEnum(code, from);
			if (box.composite !== 'function') return code;
			// Lenient code holds a function implicitly unwrapped (`_itemTemplateSelector` before it is set): nil as an optional one is.
			const opt = isOptional(from) || /^\(.*\)!$/.test(from);
			const fn = functionParts(opt ? from.replace(/^\((.*)\)[?!]$/, '$1') : from);
			if (fn && (opt || this.lenient)) {
				// As `boxFunction` takes it: lenient code's function may give undefined for an object.
				const held = this.lenientRef(fn.result) !== fn.result ? `(${fn.params.join(', ')}) throws -> ${optionalType(fn.result)}` : fn.text;
				// The cell's `scriptOrNil` takes the optional itself.
				if (this.functionCell(held)) return this.boxFunction(code, held, fn.rest, '', undefined, undefined, true);
				// `if let`, not `Optional.map`: a closure passed through a generic is a new thunk, another function to `===`.
				return `{ (__g: (${held})?) -> Any? in if let __g { return ${this.boxFunction('__g', held, fn.rest)} } else { return nil } }(${code})`;
			}
			if (fn) return this.boxFunction(code, fn.text);
			return code;
		}
		if (to.replace(/[?!]$/, '') === 'Double' && this.boxStep(from).composite === 'enum') return this.untypedEnum(code, from);
		if (isUntyped(spelledType(from))) return this.fromAny(code, to);
		// An event's data read as the object type a handler declares (`({ window }: { window: NativeWindow })`).
		if (from === 'EventData' && (this.facts.hasInterface(this, this.interfaces, (d, s) => this.topName(d, s), to.replace(/\?$/, '')) || !!this.shapes.named(to.replace(/\?$/, '')))) return this.fromAny(code, to);
		// A class or object implementing EventData passed where EventData is expected (`ListViewScrollEventData` -> `EventData`).
		if (to.replace(/[?!]$/, '') === 'EventData' && from.replace(/[?!]$/, '') !== 'EventData') {
			return isOptional(from) || from.endsWith('!') ? (isOptional(to) ? `${code}.map { EventData(jsObject: $0) }` : `EventData(jsObject: ${code})`) : `EventData(jsObject: ${code})`;
		}
		// A tuple cast or passed as an array (`(String, String) as readonly string[]`).
		if (from.startsWith('(') && !hasTopLevelArrow(from) && isKit(spelledType(to.replace(/[?!]$/, '')), 'JSArray')) {
			const items = splitTopLevel(from.slice(1, -1));
			const el = to.replace(/[?!]$/, '').replace(/^JSArray<(.*)>$/, '$1');
			const tmp = this.fresh('__t');
			return `{ let ${tmp} = ${code}; return JSArray<${el}>([${items.map((item, k) => this.convert(`${tmp}.${k}`, item.trim(), el)).join(', ')}]) }()`;
		}
		const f = functionParts(unwrapFunction(from, false));
		const g = functionParts(unwrapFunction(to, false));
		if (g && /^FunctionCell_\w+\.script(?:OrNil)?\(/.test(code)) return this.fromAny(code, to);
		if (g) {
			const gc = this.functionCell(g.text);
			if (gc && (code.startsWith(`${gc}.fromScript(`) || (isOptional(to) && code.startsWith(`${gc}.fromScriptOrNil(`)) || code.startsWith(`${gc}.adapting(`) || (isOptional(to) && code.startsWith(`${gc}.adaptingOrNil(`)))) return code;
			if (gc && /^FunctionCell_\w+_to_/.test(code) && code.includes(`_to_${gc.slice('FunctionCell_'.length)}.adapting(`)) return code;
		}
		if (f && g && f.text === g.text && (isOptional(to) || to.endsWith('!')) && !isOptional(from) && !from.endsWith('!')) return code;
		if (f && g && (f.params.length <= g.params.length || (this.pluginFiles.size > 0 && f.params.slice(g.params.length).every((p) => isOptional(p.replace(/^@escaping /, '')) || isUntyped(spelledType(p.replace(/^@escaping /, ''))) || /^JSArray<Any\?>$/.test(p.replace(/^@escaping /, '')))))) {
			const params = g.params.map((p, k) => `__q${k}: ${escapingParam(p)}`);
			// A function taking the arguments as a rest (`(...args) => void`) where one of fixed parameters is wanted: those from the rest's start, as its array.
			// Skip packing when `g` already passes that exact `JSArray<...>` parameter at `f.rest`.
			const sameRestArray = f.rest >= 0 && g.params.length === f.params.length && g.params[f.rest].replace(/^@escaping /, '') === f.params[f.rest].replace(/^@escaping /, '');
			const element = f.rest >= 0 && g.rest < 0 && !sameRestArray ? /^JSArray<(.*)>$/.exec(f.params[f.rest])?.[1] : undefined;
			// Each argument goes where the function's own parameter takes it, inside the call's `try`.
			const saved = [this.optionalSlot, this.underTry];
			this.optionalSlot = false;
			this.underTry = true;
			let args: string[];
			try {
				args = f.params.map((p, k) =>
					element !== undefined && k === f.rest
						? `JSArray<${element}>([${g.params
								.slice(k)
								.map((q, j) => this.convert(`__q${k + j}`, q.replace(/^@escaping /, ''), element))
								.join(', ')}])`
						: k >= g.params.length
							? /^JSArray<Any\?>$/.test(p.replace(/^@escaping /, ''))
								? 'JSArray<Any?>()'
								: 'nil'
							: (() => {
									const qt = g.params[k].replace(/^@escaping /, '');
									const pt = p.replace(/^@escaping /, '');
									if (isUntyped(spelledType(qt)) && !isOptional(pt) && !isUntyped(spelledType(pt))) {
										const v = this.presentFromAny(`__q${k}`, pt);
										return this.marks.afterTry(v) ?? v;
									}
									return this.convert(`__q${k}`, qt, pt);
								})(),
				);
			} finally {
				[this.optionalSlot, this.underTry] = saved;
			}
			const called = this.marks.tried(`__h(${args.join(', ')})`),
				call = called.code;
			const outer = [this.optionalSlot, this.underTry];
			this.optionalSlot = false;
			this.underTry = true;
			let body: string;
			try {
				const voidRet = isOptional(g.result) ? 'return nil' : g.result === 'Double' ? 'return Double.nan' : g.result === 'String' ? 'return "undefined"' : g.result === 'Bool' ? 'return false' : `throw JSException(JSTypeError("Cannot convert undefined to ${g.result}"))`;
				body = g.result === 'Void' ? `_ = ${call}` : f.result === 'Void' ? `${call}; ${voidRet}` : `return ${this.convert(called, f.result, g.result)}`;
			} finally {
				[this.optionalSlot, this.underTry] = outer;
			}
			// Lenient code's function held implicitly (`FunctionCell_X.implicit(callback)`) may be missing whatever its type says.
			const held = this.marks.implicitInner(code);
			const adapt = (orNil: boolean) => this.adapter(held ?? code, escapingFunction(f), g, params, body, orNil || held !== null);
			if (held === null && (this.isPresentFunction(code) || (!isOptional(from) && (!this.lenient || (!from.endsWith('!') && !isOptional(to) && !this.optionalSlot))))) return adapt(false);
			// A missing function passed where one must be is a TypeError when called, as JavaScript's.
			const mapped = adapt(true);
			if (isOptional(to) || to.endsWith('!')) return mapped;
			// Lenient code's missing function given where one must be, under a `try`: V8's TypeError.
			return this.lenient && this.underTry ? this.marks.ownTried(`${RT.jsCallable}(${mapped}, "callback")`) : this.marks.unwrappedCode(mapped);
		}
		// One promise where a promise of another type is wanted (`Promise.all(untyped)` returned as `Promise<void[]>`): its value converted.
		const pf = /^JSPromise<(.*)>[?!]?$/.exec(from)?.[1],
			pt = /^JSPromise<(.*)>[?!]?$/.exec(to)?.[1];
		if (pf && pt && pf !== pt) {
			if (/^JSPromise<.*>\.(?:resolve|reject|race|any)\(/.test(code) && code.startsWith(`JSPromise<${pt}>.`)) return code;
			observers.keep?.('swift', 'promise', from, to, this.currentFile, !!this.library);
			// An untyped promise is read as the same promise, its reactions in the ticks they would have in JavaScript.
			if (isUntyped(spelledType(pf)) && !this.lenient && !isOptional(from)) return `${RT.jsPromiseOf}(${code}) { ${pt === 'Void' ? '_ in ()' : this.presentFromAny('$0', pt)} }`;
			const value = pt === 'Void' ? '' : `return ${pf === 'Void' ? 'nil' : isUntyped(spelledType(pf)) ? this.presentFromAny('__v', pt) : this.convert('__v', pf, pt)}`;
			// Lenient code's promise (or a plugin's, held optional) may be missing: then nothing is chained unless a non-library target is non-optional.
			if (!this.library && !isOptional(to)) {
				const base = isOptional(from) ? `(${code}!)` : this.lenient ? `(${code} as JSPromise<${pf}>?)!` : code;
				return `${base}.then({ (__v: ${pf}) throws -> ${pt} in ${value} })`;
			}
			return `${this.lenient || isOptional(from) ? `(${code} as JSPromise<${pf}>?)?` : code}.then({ (__v: ${pf}) throws -> ${pt} in ${value} })`;
		}
		// An untyped array where an array of a type is wanted: its elements converted, in a new array.
		if (from === 'JSArray<Any?>' && /^JSArray<.+>[?!]?$/.test(to)) return this.arrayOf(code, to.replace(/[?!]$/, '').slice(8, -1));
		// An array of one object type where an array of another is wanted: a new array of its elements, each converted.
		const arrayFrom = /^JSArray<(.+)>[?!]?$/.exec(from)?.[1],
			arrayTo = /^JSArray<(.+)>[?!]?$/.exec(to)?.[1];
		const st = !this.library && arrayFrom && arrayTo ? structural(parseNativeType(from), parseNativeType(to), this.structuralFacts()) : null;
		const viewOptional = isOptional(from) || from.endsWith('!');
		const view = st?.step === 'view' ? this.arrayView(code, from, to, viewOptional) : null;
		if (view) return viewOptional ? this.marks.unwrappedIf(view, !(isOptional(to) || to.endsWith('!'))) : view;
		if (st?.step === 'elements' && st.element.step !== 'upcast') {
			observers.keep?.('swift', 'elements', from, to, this.currentFile, !!this.library);
			const elem = isUntyped(spelledType(arrayFrom!)) ? this.presentFromAny('__e', arrayTo!) : this.convert('__e', arrayFrom!, arrayTo!);
			const th = /\btry\b/.test(elem);
			const each = (x: string) => `${th ? 'try ' : ''}JSArray<${arrayTo}>(${th ? 'try ' : ''}${x}.storage.map { (__e: ${arrayFrom}) ${th ? 'throws ' : ''}-> ${arrayTo} in ${elem} })`;
			const out = isOptional(from) || from.endsWith('!') ? this.marks.unwrappedIf(`${th ? 'try ' : ''}(${code}).map { ${each('$0')} }`, !(isOptional(to) || to.endsWith('!'))) : each(`(${code})`);
			return th ? this.marks.tryCode(out.replace(/^try /, '')) : out;
		}
		// An object of a known shape where a dictionary is wanted (`Item` -> `JSRecord<Any?>`).
		if (!this.library && !arrayFrom && /^JSRecord<(.+)>[?!]?$/.test(to) && this.isObjectShape(from.replace(/[?!]$/, ''))) {
			const vt = /^JSRecord<(.+)>[?!]?$/.exec(to)![1];
			const fBare = from.replace(/[?!]$/, '');
			const elem = this.presentFromAny('__s[jsKey: __k]', vt);
			const th = /\btry\b/.test(elem);
			const build = (x: string) => `{ (__s: ${fBare}) ${th ? 'throws ' : ''}-> JSRecord<${vt}> in JSRecord<${vt}>(${th ? 'try ' : ''}__s.jsKeys.map { __k in (__k, ${elem}) }) }(${x})`;
			const optF = isOptional(from) || from.endsWith('!');
			const out = optF ? this.marks.unwrappedIf(`${th ? 'try ' : ''}(${code}).map { ${build('$0')} }`, !(isOptional(to) || to.endsWith('!'))) : `${th ? 'try ' : ''}${build(code)}`;
			return th ? this.marks.tryCode(out.replace(/^try /, '')) : out;
		}
		// Recursive structural conversion for records, maps, and JSNullish containers (`JSRecord<Any?>` -> `JSRecord<Item>`, `JSNullish<A>` -> `JSNullish<B>`, etc.).
		if (!this.library) {
			const stAll = structural(parseNativeType(from), parseNativeType(to), this.structuralFacts());
			if (stAll && ((stAll.step === 'elements' && (stAll.container === 'record' || stAll.container === 'map')) || stAll.step === 'nullish')) {
				const optF = isOptional(from) || from.endsWith('!');
				const optT = isOptional(to) || to.endsWith('!');
				const fBare = from.replace(/[?!]$/, ''),
					tBare = to.replace(/[?!]$/, '');
				if (stAll.step === 'elements' && stAll.container === 'record') {
					const ef = /^JSRecord<(.+)>$/.exec(fBare)?.[1],
						et = /^JSRecord<(.+)>$/.exec(tBare)?.[1];
					if (ef && et) {
						const rawVal = isUntyped(spelledType(ef)) ? '__r.object[__k]' : `(__r.object[__k] as! ${ef})`;
						const elem = isUntyped(spelledType(ef)) ? this.presentFromAny(rawVal, et) : this.convert(rawVal, ef, et);
						const th = /\btry\b/.test(elem);
						const build = (x: string) => `{ (__r: ${fBare}) ${th ? 'throws ' : ''}-> ${tBare} in JSRecord<${et}>(${th ? 'try ' : ''}__r.object.jsKeys.map { __k in (__k, ${elem}) }) }(${x})`;
						const out = optF ? this.marks.unwrappedIf(`${th ? 'try ' : ''}(${code}).map { ${build('$0')} }`, !optT) : `${th ? 'try ' : ''}${build(code)}`;
						return th ? this.marks.tryCode(out.replace(/^try /, '')) : out;
					}
				}
				if (stAll.step === 'elements' && stAll.container === 'map') {
					const fm = /^JSMap<(.+)>$/.exec(fBare)?.[1],
						tm = /^JSMap<(.+)>$/.exec(tBare)?.[1];
					const fp = fm ? splitTopLevel(fm) : [],
						tp = tm ? splitTopLevel(tm) : [];
					if (fp.length === 2 && tp.length === 2) {
						const elem = isUntyped(spelledType(fp[1])) ? this.presentFromAny('__v', tp[1]) : this.convert('__v', fp[1], tp[1]);
						const th = /\btry\b/.test(elem);
						const build = (x: string) => `{ (__m: ${fBare}) ${th ? 'throws ' : ''}-> ${tBare} in JSMap<${tp[0]}, ${tp[1]}>(${th ? 'try ' : ''}__m.map { (__k, __v) in (__k, ${elem}) }) }(${x})`;
						const out = optF ? this.marks.unwrappedIf(`${th ? 'try ' : ''}(${code}).map { ${build('$0')} }`, !optT) : `${th ? 'try ' : ''}${build(code)}`;
						return th ? this.marks.tryCode(out.replace(/^try /, '')) : out;
					}
				}
				if (stAll.step === 'nullish') {
					const ef = /^JSNullish<(.+)>$/.exec(fBare)?.[1],
						et = /^JSNullish<(.+)>$/.exec(tBare)?.[1];
					if (ef && et) {
						const elem = isUntyped(spelledType(ef)) ? this.presentFromAny('$0', et) : this.convert(`($0 as! ${ef})`, ef, et);
						const th = /\btry\b/.test(elem);
						const build = (x: string) => `${th ? 'try ' : ''}JSNullish<${et}>(any: ${x}.jsAny, { ${elem} })`;
						const out = optF ? this.marks.unwrappedIf(`${th ? 'try ' : ''}(${code}).map { ${build('$0')} }`, !optT) : build(code);
						return th ? this.marks.tryCode(out.replace(/^try /, '')) : out;
					}
				}
			}
		}
		// Tuple-to-tuple conversion (`(String, Any?)?` -> `(Any?, Double)`).
		const tupFrom = /^\((.+)\)([?!]?)$/.exec(from);
		const tupTo = /^\((.+)\)([?!]?)$/.exec(to);
		if (tupFrom && tupTo && !functionParts(from.replace(/[?!]$/, '')) && !functionParts(to.replace(/[?!]$/, ''))) {
			const fp = splitTopLevel(tupFrom[1]);
			const tp = splitTopLevel(tupTo[1]);
			if (fp.length === tp.length && fp.length > 1) {
				const optF = !!tupFrom[2];
				const optT = !!tupTo[2];
				const elems = fp.map((fPart, k) => this.convert(`__t.${k}`, fPart, tp[k]));
				if (optF && optT) return `(${code}).map { (__t: (${tupFrom[1]})) -> (${tupTo[1]}) in (${elems.join(', ')}) }`;
				if (optF) {
					const fallback = tp.map((tPart) => (isOptional(tPart) || isUntyped(spelledType(tPart)) ? 'nil' : (this.zero(tPart) ?? 'nil')));
					return `{ (__o: (${tupFrom[1]})?) -> (${tupTo[1]}) in guard let __t = __o else { return (${fallback.join(', ')}) }; return (${elems.join(', ')}) }(${code})`;
				}
				return `{ (__t: (${tupFrom[1]})) -> (${tupTo[1]}) in (${elems.join(', ')}) }(${code})`;
			}
		}
		// An array or set of an app class's objects where one of what it implements or extends is wanted: a new collection of them as that.
		const colFrom = /^JS(Array|Set)<(?:any )?(\w+)>[?!]?$/.exec(from),
			colTo = /^JS(Array|Set)<((?:any )?\w+)(\??)>[?!]?$/.exec(to);
		const fe = colFrom?.[2],
			teFull = colTo?.[2],
			teOpt = colTo?.[3] ?? '',
			te = teFull?.replace(/^any /, '');
		if (!this.library && colFrom && colTo && colFrom[1] === colTo[1] && fe && te && fe !== te && this.classNamed(fe) && (this.protocols.has(te) || this.classNamed(te)) && this.sourceExtends(fe, te)) {
			observers.keep?.('swift', 'upcast', from, to, this.currentFile, !!this.library);
			const kind = `JS${colFrom[1]}`;
			const targetEl = `${teFull}${teOpt}`;
			const mapped = colFrom[1] === 'Set' ? `${kind}<${targetEl}>(${code}.map { $0 as ${targetEl} })` : `${kind}<${targetEl}>(${code}.storage.map { $0 as ${targetEl} })`;
			const mappedOpt = colFrom[1] === 'Set' ? `(${code}).map { ${kind}<${targetEl}>($0.map { $0 as ${targetEl} }) }` : `(${code}).map { ${kind}<${targetEl}>($0.storage.map { $0 as ${targetEl} }) }`;
			return isOptional(from) || from.endsWith('!') ? this.marks.unwrappedIf(mappedOpt, !(isOptional(to) || to.endsWith('!'))) : mapped;
		}
		if (!this.library && colFrom && colTo && colFrom[1] === colTo[1] && fe && te && fe !== te && (this.protocols.has(te) || this.isObjectShape(te))) {
			const kind = `JS${colFrom[1]}`;
			const targetEl = `${teFull}${teOpt}`;
			const view = this.protocols.has(te) ? `($0 as? ${teFull}) ?? ${te}Object(jsObject: $0)` : this.viewOf(te, '$0');
			const mapped = colFrom[1] === 'Set' ? `${kind}<${targetEl}>(${code}.map { ${view} })` : `${kind}<${targetEl}>(${code}.storage.map { ${view} })`;
			const mappedOpt = colFrom[1] === 'Set' ? `(${code}).map { ${kind}<${targetEl}>($0.map { ${view} }) }` : `(${code}).map { ${kind}<${targetEl}>($0.storage.map { ${view} }) }`;
			return isOptional(from) || from.endsWith('!') ? this.marks.unwrappedIf(mappedOpt, !(isOptional(to) || to.endsWith('!'))) : mapped;
		}
		// A typed set where an untyped one is wanted (`JSSet<FiberImpl>` -> `JSSet<Any?>`).
		if (!this.library && /^JSSet<.+>[?!]?$/.test(from) && /^JSSet<Any\?>[?!]?$/.test(to) && !isNamed(spelledType(from), 'JSSet<Any?>')) {
			const optional = isOptional(from) || from.endsWith('!');
			return optional ? this.marks.unwrappedIf(`(${code}).map { JSSet<Any?>($0.map { $0 as Any? }) }`, !(isOptional(to) || to.endsWith('!'))) : `JSSet<Any?>(${code}.map { $0 as Any? })`;
		}
		// An untyped set where a typed one is wanted (`JSSet<Any?>` -> `JSSet<String>`).
		const setTo = !this.library && isNamed(spelledType(from), 'JSSet<Any?>') ? /^JSSet<(.+)>[?!]?$/.exec(to)?.[1] : undefined;
		if (setTo && !isUntyped(spelledType(setTo))) {
			const el = this.presentFromAnyValue('$0', setTo, true).code;
			const th = /\btry\b/.test(el);
			const optional = isOptional(from) || from.endsWith('!');
			const out = optional
				? this.marks.unwrappedIf(`${th ? 'try ' : ''}(${code}).map { JSSet<${setTo}>(${th ? 'try ' : ''}$0.map { ${el} }) }`, !(isOptional(to) || to.endsWith('!')))
				: `${th ? 'try ' : ''}JSSet<${setTo}>(${th ? 'try ' : ''}${code}.map { ${el} })`;
			return th ? this.marks.tryCode(out.replace(/^try /, '')) : out;
		}
		// A typed array where an untyped one is wanted (an erased generic's `T[]`): the one array.
		if (/^JSArray<.+>[?!]?$/.test(from) && /^JSArray<Any\?>[?!]?$/.test(to) && !isNamed(spelledType(from), 'JSArray<Any?>')) {
			observers.keep?.('swift', 'widen', from, to, this.currentFile, !!this.library);
			const optional = isOptional(from) || from.endsWith('!');
			const shared = this.untypedArray(code, from, to, optional);
			if (shared) return optional ? this.marks.unwrappedIf(shared, !(isOptional(to) || to.endsWith('!'))) : shared;
			return optional ? this.marks.unwrappedIf(`(${code}).map { JSArray<Any?>($0.storage.map { $0 as Any? }) }`, !(isOptional(to) || to.endsWith('!'))) : `JSArray<Any?>(${code}.storage.map { $0 as Any? })`;
		}
		// A map whose key or value types differ from the slot's (`JSMap<Any?, Any?>` <-> `JSMap<String, Child>`): its entries converted.
		const mapFrom = /^JSMap<(.+)>[?!]?$/.exec(from)?.[1],
			mapTo = /^JSMap<(.+)>[?!]?$/.exec(to)?.[1];
		if (!this.library && mapFrom && mapTo && mapFrom !== mapTo) {
			const [sk, sv] = splitTopLevel(mapFrom),
				[tk, tv] = splitTopLevel(mapTo);
			if (isUntyped(spelledType(sk)) || isUntyped(spelledType(sv)) || isUntyped(spelledType(tk)) || isUntyped(spelledType(tv))) {
				const mapKey = sk === tk ? '$0.0' : this.convert('$0.0', sk, tk);
				const mapVal = sv === tv ? '$0.1' : this.convert('$0.1', sv, tv);
				const optFrom = isOptional(from) || from.endsWith('!');
				const built = optFrom ? `(${code}).map { JSMap<${tk}, ${tv}>($0.map { (${mapKey}, ${mapVal}) }) }` : `JSMap<${tk}, ${tv}>(${code}.map { (${mapKey}, ${mapVal}) })`;
				return optFrom ? this.marks.unwrappedIf(built, !(isOptional(to) || to.endsWith('!'))) : built;
			}
		}
		if (/^JSRecord<.+>[?!]?$/.test(from) && /^JSRecord<Any\?>[?!]?$/.test(to) && !isNamed(spelledType(from), 'JSRecord<Any?>')) {
			observers.keep?.('swift', 'record-widen', from, to, this.currentFile, !!this.library);
			return isOptional(from) || from.endsWith('!') ? this.marks.unwrappedIf(`(${code}).map { JSRecord<Any?>(object: $0.object) }`, !(isOptional(to) || to.endsWith('!'))) : `JSRecord<Any?>(object: (${code}).object)`;
		}
		if (to === optionalType(from)) return code;
		if (from === optionalType(to)) {
			if (/\.fromScript\(/.test(code)) return code;
			// Inside a call's `try` (an adapter's arguments and result): V8's TypeError where it is missing.
			if (this.lenient && this.underTry && this.nullableRef(to) !== to) return value.mark?.op === 'try' ? this.marks.tryCode(this.marks.helper('jsObjectRequired', value.mark.of.code)) : this.marks.helper('jsObjectRequired', code);
			return this.marks.unwrappedCode(code);
		}
		// A Foundation array of objects where Swift has its element type (`[Any]` returned as `[UIViewController]`).
		const elementsTo = /^\[([\w.]+)\][?!]?$/.exec(to)?.[1];
		if (/^\[Any\][?!]?$/.test(from) && elementsTo && elementsTo !== 'Any') return isOptional(to) ? `(${code} as? [${elementsTo}])` : typedCollection(code, `[${elementsTo}]`)!;
		// Lenient code: one class where another is declared (a base class's value where a subclass is wanted): the value as it, undefined where it is not.
		const fb = from.replace(/[?!]$/, ''),
			tb = to.replace(/[?!]$/, '');
		if (fb !== tb && /^[A-Z]\w*$/.test(fb) && /^[A-Z]\w*$/.test(tb) && this.lenientRef(fb) !== fb && this.lenientRef(tb) !== tb && !['JSObject', 'EventData'].includes(fb)) {
			// A subclass's object where its base is wanted: an upcast, which cannot fail.
			return this.isSubclassOf(fb, tb) || this.core.extendsKit(fb, tb) ? this.marks.castCode(code, tb, 'as', true) : this.marks.castCode(code, tb, 'as?', true);
		}
		// A kit class's object, maybe missing, where a subclass is declared (`eachChildView` passing a `ViewCommon?` to a `(child: View) => …`).
		if (!this.library && /[?!]$/.test(from) && !/[?!]$/.test(to) && this.core.extendsKit(tb, fb)) return this.marks.castCode(code, tb, 'as!');
		if (!this.library && /[?!]$/.test(from) && isOptional(to) && fb !== tb && this.core.extendsKit(tb, fb)) return this.marks.castCode(code, tb, 'as?');
		return code;
	},
};
