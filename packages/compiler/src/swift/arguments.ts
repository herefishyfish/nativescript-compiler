// A call's arguments as Swift: the slot each parameter takes, missing and spread arguments, rest and packed arguments.
import ts from 'typescript';
import { functionParts, heldType, isOptional, nullishType, numberLiteralBranch, optionalElementsType, optionalType, splitTopLevel, RT } from './syntax.ts';
import type { Translator } from './translator.ts';
import { argumentSlot, place, type ParamSlot, type StoreSlot } from '../semantics/placement.ts';
import { firstOverloadedInterfaceParam, isErasedGenericInterfaceProperty } from '../semantics/ast.ts';
import { isStatic } from '../semantics/throws.ts';
import { isUntyped, spelledType } from '../semantics/types.ts';
import { untypedGeneric } from '../semantics/spelled.ts';
import { baseMethod, overloadInstantiatedParam, resolvedCallImplementation } from '../semantics/classes.ts';
import { boundRestParameter, namesKeptTypeParameter } from '../semantics/shapes.ts';
import { untypedRuntimeParam } from '../semantics/lang.ts';
import { isCoreDeclaration } from '../program/core-facts.ts';

export const argumentsMethods = {
	/** Whether `decl` is a parameter whose declared type names a type parameter Swift erased. */
	erasedParam(this: Translator, decl: ts.Declaration | undefined): boolean {
		return (
			(!!decl && ts.isParameter(decl) && ts.isClassLike(decl.parent.parent) && !!decl.parent.parent.typeParameters?.length && this.erasesGenerics(decl.parent.parent)) ||
			(!!decl && ts.isParameter(decl) && ts.isMethodSignature(decl.parent) && this.erasingProtocol(decl.parent)) ||
			(!!decl && ts.isParameter(decl) && !!decl.type && !decl.getSourceFile().isDeclarationFile && !!(decl.parent as ts.SignatureDeclaration).typeParameters?.some((tp) => (this.erasesTypeParameter(tp) || this.erasesGenerics(decl.parent)) && new RegExp(`\\b${tp.name.text}\\b`).test(decl.type!.getText())))
		);
	},

	/** The slot the parameter `p`, the `k`th, is at call `e` given `a`: Swift's type of it there, and how it takes a missing value. */
	paramSlot(this: Translator, e: ts.CallExpression | ts.NewExpression, p: ts.Symbol, k: number, a: ts.Expression, sig?: ts.Signature, impl?: ts.SignatureDeclaration | null): ParamSlot {
		const decl = p.valueDeclaration;
		const slot = (target: string, facts?: Pick<ParamSlot, 'nullish' | 'asIs'>) => argumentSlot(this.placement, target, decl, { call: e, k, a }, facts);
		// A method or constructor of a generic class Swift has erased: the parameter's type as the method declares it.
		const erased = this.erasedParam(decl);
		// An array of the class or a subclass where the function takes `JSArray<some C>`: the array itself.
		if (decl && ts.isParameter(decl) && this.opaqueArrayParam(decl)) return slot(this.typeOf(a));
		// A function parameter whose body binds a receiver (`fn.bind(this)`): keep the function object, not a this-less closure.
		if (!this.library && decl && ts.isParameter(decl) && untypedRuntimeParam(decl, this.checker)) return slot('Any?');
		// In code the checker finds unreachable a parameter's type is never: its declared type.
		let at = decl && this.states.nullish().held.has(decl) ? 'Any?' : decl && this.states.nullishHeld(decl) ? nullishType(this.type(this.checker.getTypeOfSymbolAtLocation(p, e), e)) : this.heldElements(decl && ts.isParameter(decl) ? decl : e, this.type(this.checker.getTypeOfSymbolAtLocation(p, e), e));
		const overParam = overloadInstantiatedParam(sig, impl, k, at);
		if (overParam) at = this.type(this.checker.getTypeOfSymbolAtLocation(overParam, e), e);
		// A parameter property's parameter held `JSNullish` while its field is loose: the parameter's form, not the field's.
		if (decl && this.states.nullishHeld(decl)) {
			if (ts.isParameter(decl) && decl.type && !decl.getSourceFile().isDeclarationFile && (this.isBareTypeParameter(decl.type) || this.heldParameter(decl))) {
				return slot(nullishType('Any?'), { nullish: true });
			}
			return slot(at, { nullish: true });
		}
		// A function where the program's parameter is a bare type parameter: the function object, which Swift binds the parameter to (`heldRead`).
		if (decl && ts.isParameter(decl) && decl.type && !decl.getSourceFile().isDeclarationFile && !isUntyped(spelledType(at)) && isUntyped(spelledType(heldType(at))) && (this.isBareTypeParameter(decl.type) || this.heldParameter(decl))) return slot('Any?');
		// A function where the parameter's type is computed from type parameters (`handler: Delegate[K]`, core's too): Swift
		// declares it untyped, so the argument must be a function object script can call, not the instantiation's closure.
		if (decl && ts.isParameter(decl) && decl.type && !isUntyped(spelledType(at)) && isUntyped(spelledType(heldType(at))) && untypedGeneric(this, decl.type)) return slot('Any?');
		// A choice between functions, one giving an empty default, where the program's function infers the result (`f: (x: T) => R`):
		// given at its own type, as a function literal is, which Swift binds the result to.
		const choice = ts.skipOuterExpressions(a, ts.OuterExpressionKinds.Parentheses);
		if (
			!erased &&
			decl &&
			ts.isParameter(decl) &&
			decl.type &&
			ts.isFunctionTypeNode(decl.type) &&
			!decl.getSourceFile().isDeclarationFile &&
			this.isBareTypeParameter(decl.type.type) &&
			ts.isConditionalExpression(choice) &&
			[choice.whenTrue, choice.whenFalse].some((x) => {
				x = ts.skipOuterExpressions(x, ts.OuterExpressionKinds.Parentheses);
				return (ts.isArrowFunction(x) || ts.isFunctionExpression(x)) && this.states.givesEmptyDefault(x);
			})
		)
			return slot(this.typeOf(a));
		// An override emitted with its root's or kit base's signature: the parameter as Swift has it.
		const method = decl && ts.isParameter(decl) && ts.isMethodDeclaration(decl.parent) && !isStatic(decl.parent) && !decl.getSourceFile().isDeclarationFile ? decl.parent : null;
		const kitOverride = method && !this.library && ts.isClassLike(method.parent) && ts.isIdentifier(method.name) ? (() => { const kr = this.kitRootOf(method.parent); return kr ? this.core.kitMember(kr, method.name.text) : null; })() : null;
		const kitParam = kitOverride?.kind === 'func' && kitOverride.params ? splitTopLevel(kitOverride.params)[k]?.replace(/^[^:]*:\s*/, '').replace(/\s*=.*$/, '').replace(/^@escaping\s+/, '').replace(/!$/, '?').trim() : undefined;
		const emitted = kitParam ?? (method && baseMethod(method, this.checker) ? this.emittedSignature(method).params[k]?.type.replace(/!$/, '?') : undefined);
		// An optional parameter of the program's (`cssFileName?: string`, `namespace: string | undefined`) takes undefined as it is.
		const omissible = !emitted && !erased && decl && ts.isParameter(decl) && (!!decl.questionToken || this.declaredUndefined(decl) || this.states.looseDeclaration(decl) || this.familyDefaultsDiffer(decl)) && !decl.getSourceFile().isDeclarationFile && (['String', 'Double', 'Bool'].includes(at) || (this.states.looseDeclaration(decl) && this.looseObjectType(at)));
		const firstP = !this.library ? firstOverloadedInterfaceParam(e, decl, k, this.checker) : null;
		if (firstP) return slot(this.inFile(firstP.getSourceFile().fileName, () => this.requirementParamType(firstP)));
		const shapeFnType = !this.library && ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) ? this.shapes.named(this.typeOf(e.expression.expression).replace(/[?!]$/, ''))?.fields.find((f) => f.name === (e.expression as ts.PropertyAccessExpression).name.text)?.type : undefined;
		const shapeParam = shapeFnType ? functionParts(shapeFnType.replace(/^\((.*)\)[?!]$/, '$1'))?.params[k]?.replace(/^@escaping /, '') : undefined;
		if (shapeParam && shapeParam !== at && shapeParam.includes('Any?')) return slot(shapeParam);
		// A held closure variable (`let failCause: (Cause) throws -> Any?`) has fixed Swift parameter types: do not widen non-optional parameters to optional.
		const heldDecl = ts.isCallExpression(e) && ts.isIdentifier(e.expression) ? this.resolve(e.expression)?.valueDeclaration : undefined;
		const heldFn = heldDecl && (ts.isVariableDeclaration(heldDecl) || ts.isParameter(heldDecl) || ts.isPropertyDeclaration(heldDecl)) ? functionParts(this.typeOf(e.expression).replace(/^\((.*)\)[?!]$/, '$1')) : null;
		const heldParam = heldFn?.params[k]?.replace(/^@escaping /, '');
		if (!this.library && heldParam && (heldParam === 'Void?' || !isOptional(heldParam)) && !isUntyped(spelledType(heldParam)) && heldParam !== 'Never') {
			return slot(heldParam);
		}
		// An object parameter the program's code takes optional or implicitly unwrapped: a value Swift holds optional is given as it is (`argument`).
		const asIs = !emitted && !erased && decl && ts.isParameter(decl) && !decl.getSourceFile().isDeclarationFile && (this.states.mayBeNull(decl) || (!!decl.questionToken && !['String', 'Double', 'Bool'].includes(at))) ? { declared: at } : undefined;
		// A parameter its group's form widens takes undefined and null as they are, as every member of the group spells it.
		const widened = !emitted && !erased && !!decl && ts.isParameter(decl) && this.states.widened(decl) && !isOptional(at) && !isUntyped(spelledType(at));
		const baseTo = emitted ?? (omissible || widened || this.filledDefault(decl) ? optionalType(at) : erased ? this.inFile(decl!.getSourceFile().fileName, () => this.paramType(decl as ts.ParameterDeclaration)) : at === 'Never' ? this.type(this.checker.getTypeOfSymbol(p), e) : at);
		const optEls = !emitted && !!decl && ts.isParameter(decl) && !decl.dotDotDotToken && !decl.getSourceFile().isDeclarationFile && this.states.optionalElements(decl);
		const to = optEls ? optionalElementsType(baseTo) : baseTo;
		return slot(to, { asIs: optEls ? undefined : asIs });
	},

	/**
	 * `code`, argument `a` placed in `slot`, as a number where it is one made of literals alone and Swift infers one of the
	 * callee's own type parameters from it: from an integer literal Swift infers `Int`, which no number script holds is.
	 */
	inferredNumber(this: Translator, a: ts.Expression, slot: ParamSlot, code: string): string {
		const decl = slot.decl;
		if (!decl || !ts.isParameter(decl) || !decl.type || decl.getSourceFile().isDeclarationFile || !numberLiteralBranch(a)) return code;
		const fn = decl.parent;
		return !this.erasesGenerics(fn) && namesKeptTypeParameter(fn, decl.type, (p) => !this.erasesTypeParameter(p), this.checker) ? this.numberTyped(code, slot.target) : code;
	},

	/** `code`, of the Swift type `type`, as that type where it is a number (`(3 as Double)`); any other code as it is. */
	numberTyped(this: Translator, code: string, type: string): string {
		const target = type.replace(/!$/, '?');
		if (target.replace(/\?$/, '') !== 'Double') return code;
		const typed = `(${code} as ${target})`;
		return this.marks.isPure(code) ? this.marks.pureCode(typed) : this.marks.leading(typed, code);
	},

	/** The slot of the `k`th parameter, `p`, that call `e` leaves out (`ParamSlot.missing`); null where its own default applies. */
	missingSlot(this: Translator, e: ts.CallExpression | ts.NewExpression, p: ts.Symbol, k: number, missing: 'empty' | 'undefined'): ParamSlot | null {
		const pd = p.valueDeclaration;
		if (missing === 'empty') return argumentSlot(this.placement, this.type(this.checker.getTypeOfSymbolAtLocation(p, e), e), pd, { call: e, k }, { missing });
		if (!pd || !ts.isParameter(pd) || pd.questionToken || pd.initializer || pd.dotDotDotToken) return null;
		return argumentSlot(
			this.placement,
			this.inFile(pd.getSourceFile().fileName, () => this.paramType(pd)),
			pd,
			{ call: e, k },
			{ missing },
		);
	},

	/** The slot of the `k`th parameter, `p`, that an element of a spread tuple takes, Swift typing it `target`: the element is a value read out of the tuple, not an expression to place. */
	spreadSlot(this: Translator, e: ts.CallExpression | ts.NewExpression, p: ts.Symbol, k: number, target: string): ParamSlot {
		return argumentSlot(this.placement, target, p.valueDeclaration, { call: e, k });
	},

	/** A left-out argument in its slot. */
	missingArgument(this: Translator, slot: ParamSlot): string {
		if (slot.missing === 'empty') {
			const optionalParam = !!slot.decl && ts.isParameter(slot.decl) && (!!slot.decl.questionToken || !!slot.decl.initializer);
			return slot.target === 'Void' || slot.target === '()' ? '()' : optionalParam || isOptional(slot.target) || isUntyped(spelledType(slot.target)) ? 'nil' : (this.undefinedValue(slot.target) ?? 'nil');
		}
		return this.undefinedValue(slot.target) ?? 'nil';
	},

	/** An argument in a slot taking a missing value as it is (`ParamSlot.asIs`): a result Swift holds optional, read as that optional; null for any other value. */
	argumentRead(this: Translator, a: ts.Expression, slot: ParamSlot): string | null {
		if (!slot.asIs) return null;
		const fn = (slot.decl as ts.ParameterDeclaration).parent as ts.FunctionLikeDeclaration;
		return this.givesUndefined(a) || (this.lenientApp && !!fn.body && this.heldOptionalLocal(a, slot.asIs.declared)) ? this.maybeUndefined(a) || null : null;
	},

	args(this: Translator, e: ts.CallExpression | ts.NewExpression, count?: number): string[] {
		const all = e.arguments ?? ts.factory.createNodeArray();
		const list = count === undefined ? all : all.slice(0, count);
		const sig = this.checker.getResolvedSignature(e);
		// An overload's call is the implementation's in Swift: its parameters take the arguments.
		const impl = resolvedCallImplementation(sig);
		const params = impl ? impl.parameters.filter((p) => !(ts.isIdentifier(p.name) && p.name.text === 'this')).map((p) => this.checker.getSymbolAtLocation(p.name)!).filter(Boolean) : (sig?.getParameters() ?? []);
		const target = impl ?? sig?.getDeclaration();
		if (target && !ts.isJSDocSignature(target) && this.readsArguments(target)) {
			const packed = [this.packed(all, 'JSArray<Any?>', this.restSlot(e, 'Any?'))];
			if (ts.isFunctionDeclaration(target) && this.takesThis(target) && ts.isCallExpression(e)) {
				if (ts.isIdentifier(e.expression)) packed.unshift('nil');
				else if (ts.isPropertyAccessExpression(e.expression) && this.isNamespace(e.expression.expression)) packed.unshift(this.coerce(e.expression.expression, 'Any?'));
			}
			return packed;
		}
		const out: string[] = [];
		const calleeFn = ts.isCallExpression(e) ? functionParts(this.typeOf(e.expression).replace(/^\((.*)\)[?!]$/, '$1')) : null;
		const restAt = params.findIndex((p, k) => {
			if (!p.valueDeclaration || !ts.isParameter(p.valueDeclaration) || !p.valueDeclaration.dotDotDotToken) return false;
			if (calleeFn && k < calleeFn.params.length && /^JS(?:Array|Rest)</.test(calleeFn.params[k].replace(/^@escaping /, ''))) return true;
			// A fixed tuple rest parameter (`...args: [A, B, C]`) is expanded into individual Swift parameters by `types.ts`.
			// For a declared function/method, inspect the parameter's own type node (not the call-instantiated signature type, which turns `<S extends readonly [A, ...A[]]>(...s: S)` into a fixed tuple at a call site); for a function value (`const f: (...args: [A, B]) => R`), use its instantiated tuple type.
			const checkType = target && (ts.isFunctionDeclaration(target) || ts.isMethodDeclaration(target)) && (target === impl || !!target.body) ? (p.valueDeclaration.type ? this.checker.getTypeFromTypeNode(p.valueDeclaration.type) : null) : this.checker.getTypeOfSymbol(p);
			return !(checkType && this.checker.isTupleType(checkType) && !((checkType as ts.TypeReference).target as ts.TupleType).hasRestElement);
		});
		// A function type's rest parameter too (`mainThreadify(fn)` gives `(...args) => void`, or `String.fromCharCode.bind(String)`): Swift's function type takes it as `JSRest`.
		const calleeRest = !this.library && ts.isCallExpression(e) && restAt >= 0 && !isCoreDeclaration(sig?.getDeclaration()) && functionParts(this.typeOf(e.expression).replace(/^\((.*)\)[?!]$/, '$1'))?.rest === restAt;
		const appDeclared = (!!sig?.getDeclaration() && (!sig!.getDeclaration().getSourceFile().isDeclarationFile || (!this.library && ts.isFunctionTypeNode(sig!.getDeclaration())))) || (!!impl && !impl.getSourceFile().isDeclarationFile) || calleeRest;
		// A rest parameter typed by a kept type parameter (`boundRestParameter`): an array of the type this call binds.
		const bound = restAt >= 0 ? boundRestParameter(sig, restAt, params[restAt].valueDeclaration, (tp) => !this.erasesTypeParameter(tp), this.checker) : undefined;
		const boundRest = bound && !this.erasedParam(bound.valueDeclaration) && !this.erasesGenerics(bound.valueDeclaration!.parent) ? this.type(this.checker.getTypeOfSymbolAtLocation(bound, e), e) : undefined;
		let covered = list.length;
		for (let k = 0; k < list.length; k++) {
			const a = list[k];
			if (restAt >= 0 && k >= restAt && appDeclared) {
				// An app function's rest parameter is one array: the arguments packed, spreads included.
				let compiledMethod: ts.MethodDeclaration | undefined;
				if ((!impl || impl.getSourceFile().isDeclarationFile) && ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
					const propName = e.expression.name.text;
					const recvSym = this.checker.getNonNullableType(this.checker.getTypeAtLocation(e.expression.expression)).getSymbol();
					const cc = this.compiledCounterpart(recvSym);
					const clsDecl = cc?.declarations?.find((d): d is ts.ClassDeclaration => ts.isClassDeclaration(d) && !d.getSourceFile().isDeclarationFile);
					compiledMethod = clsDecl?.members.find((m): m is ts.MethodDeclaration => ts.isMethodDeclaration(m) && !!m.body && m.name.getText() === propName);
				}
				const restTarget = compiledMethod ?? impl;
				const implRestParam =
					restTarget && restAt < restTarget.parameters.length && restTarget.parameters[restAt].dotDotDotToken
						? this.inFile(restTarget.getSourceFile().fileName, () => (ts.isMethodDeclaration(restTarget) ? this.emittedSignature(restTarget).params[restAt]?.type : this.paramType(restTarget.parameters[restAt])))
						: undefined;
				const calleeParam = !this.erasedParam(params[restAt].valueDeclaration) && ts.isCallExpression(e) ? functionParts(this.typeOf(e.expression).replace(/^\((.*)\)[?!]$/, '$1'))?.params[restAt]?.replace(/^JSRest<(.*)>$/, 'JSArray<$1>') : undefined;
				const rest = implRestParam === 'JSArray<Any?>' ? implRestParam : (boundRest ?? (calleeParam && /^JSArray<.*>$/.test(calleeParam) ? calleeParam : this.restType(params[restAt])));
				out.push(this.packed(list.slice(k), rest, this.restSlot(e, rest.replace(/^JSArray<(.*)>$/, '$1'), params[restAt].valueDeclaration)));
				break;
			}
			if (ts.isSpreadElement(a)) {
				// The last argument spreading a tuple of fixed length (`fn(...args)` with `args: Parameters<typeof fn>`): its elements, in order.
				const st = this.checker.getTypeAtLocation(a.expression);
				const hasRest = this.checker.isTupleType(st) && ((st as ts.TypeReference).target as ts.TupleType).hasRestElement;
				// A rest parameter of a tuple type is an array in Swift where its reads are typed as a tuple.
				const restParam = ts.isIdentifier(a.expression) && this.resolve(a.expression)?.valueDeclaration;
				const restTupleParam = !!(restParam && ts.isParameter(restParam) && restParam.dotDotDotToken && this.typeOf(a.expression).startsWith('(') && !functionParts(this.typeOf(a.expression)));
				if (k === list.length - 1 && ts.isIdentifier(a.expression) && restAt >= 0 && appDeclared) {
					const arr = this.coerce(a.expression, 'JSArray<Any?>');
					for (let i = 0; k + i < restAt; i++) {
						const slot = this.spreadSlot(e, params[k + i], k + i, this.type(this.checker.getTypeOfSymbolAtLocation(params[k + i], e), e).replace(/^@escaping /, ''));
						out.push(this.presentFromAny(`${RT.jsArg}(${arr}.storage, ${i})`, slot.target, true));
					}
					out.push(this.presentFromAny(`JSArray<Any?>(Array(${arr}.storage.dropFirst(${restAt - k})))`, boundRest ?? this.restType(params[restAt])));
					covered = params.length;
					break;
				}
				const isTuple = this.checker.isTupleType(st) && !hasRest;
				const held = this.typeOf(a.expression);
				const heldArray = /^JSArray<(.*)>[?!]?$/.test(held);
				const untypedSpread = !isTuple && !heldArray && isUntyped(spelledType(held)) && restAt < 0;
				const fixedSpread = !isTuple && (heldArray || untypedSpread) && k === list.length - 1 && restAt < 0 && k < params.length;
				const tuple = k === list.length - 1 && isTuple ? this.checker.getTypeArguments(st as ts.TypeReference) : null;
				const length = tuple ? tuple.length : fixedSpread ? params.length - k : null;
				const canBind = (!ts.isIdentifier(a.expression) || untypedSpread) && this.spreadBindings !== null && length !== null && restAt < 0;
				if (length === null || (!ts.isIdentifier(a.expression) && !canBind) || k + length > params.length || restAt >= 0) throw this.error(a, 'a spread argument', 'spread-argument');
				let code: string;
				if (canBind) {
					const tmp = this.fresh('__sp');
					const raw = untypedSpread ? `${RT.jsIteratorOf}(${this.coerce(a.expression, 'Any?')}).jsCollect()` : held.startsWith('(') && !functionParts(held) ? this.expr(a.expression) : this.coerce(a.expression, 'JSArray<Any?>');
					this.spreadBindings!.push({ name: tmp, code: raw, throws: untypedSpread || this.throwsInfo.expr(a.expression) });
					code = tmp;
				} else {
					code = this.expr(a.expression);
				}
				const calleeParams = !appDeclared && ts.isCallExpression(e) ? functionParts(this.typeOf(e.expression).replace(/^\((.*)\)[?!]$/, '$1'))?.params : undefined;
				for (let i = 0; i < length; i++) {
					const cp = calleeParams?.[k + i];
					const given = cp && !cp.startsWith('JSRest<') ? cp.replace(/^@escaping /, '') : this.type(this.checker.getTypeOfSymbolAtLocation(params[k + i], e), e);
					const slot = this.spreadSlot(e, params[k + i], k + i, this.filledDefault(params[k + i].valueDeclaration) ? optionalType(given) : given);
					if (tuple && !restTupleParam && held.startsWith('(') && !functionParts(held)) {
						out.push(this.convert(`${code}.${i}`, this.type(tuple[i], e), slot.target));
					} else {
						const arrStorage = untypedSpread ? code : `${canBind || restTupleParam ? code : this.coerce(a.expression, 'JSArray<Any?>')}.storage`;
						out.push(this.presentFromAny(`${RT.jsArg}(${arrStorage}, ${i})`, slot.target, true));
					}
				}
				covered = k + length;
				break;
			}
			const p = params[Math.min(k, params.length - 1)];
			const decl = p?.valueDeclaration;
			if (!p || (decl && ts.isParameter(decl) && decl.dotDotDotToken)) {
				const pt = decl && ts.isParameter(decl) ? this.typeOf(decl.name).replace(/^JSArray<(.*)>$/, '$1') : 'Any?';
				out.push(place(this.placement, a, this.restSlot(e, pt, decl)(a)));
				continue;
			}
			if (ts.isIdentifier(a) && a.text === 'undefined' && decl && ts.isParameter(decl) && decl.initializer && this.constantDefault(decl) && !this.states.defaultPassesNull(decl)) {
				out.push(this.storedInit(decl.initializer, this.inFile(decl.getSourceFile().fileName, () => this.paramType(decl)), false, decl));
				continue;
			}
			const slot = this.paramSlot(e, p, k, a, sig, impl);
			out.push(this.inferredNumber(a, slot, place(this.placement, a, slot)));
		}
		if (restAt >= 0 && appDeclared && out.length <= restAt) {
			while (out.length < restAt) out.push('nil');
			out.push(`${boundRest ?? this.restType(params[restAt])}()`);
		}
		// A function declaring `this`, called plainly: its `this` is undefined; called as a namespace's member, the namespace.
		const own = sig?.getDeclaration();
		if (own && ts.isFunctionDeclaration(own) && this.takesThis(own) && ts.isCallExpression(e)) {
			if (ts.isIdentifier(e.expression)) out.unshift('nil');
			else if (ts.isPropertyAccessExpression(e.expression) && this.isNamespace(e.expression.expression)) out.unshift(this.coerce(e.expression.expression, 'Any?'));
		}
		// A function value takes every parameter: the ones JavaScript leaves out are undefined.
		const decl = sig?.getDeclaration();
		const held = ts.isCallExpression(e) && this.isClosureValue(e.expression);
		const missing = restAt >= 0 || !decl || ts.isJSDocSignature(decl) ? undefined : (count === undefined || held) && (held || ts.isFunctionTypeNode(decl) || ts.isCallSignatureDeclaration(decl) || ts.isArrowFunction(decl) || ts.isFunctionExpression(decl)) ? 'empty' : (ts.isMethodDeclaration(decl) || ts.isMethodSignature(decl) || ts.isFunctionDeclaration(decl) || ts.isConstructorDeclaration(decl)) && !decl.getSourceFile().isDeclarationFile && !this.readsArguments(decl) ? 'undefined' : undefined;
		for (let k = covered; missing && k < params.length; k++) {
			const pdecl = params[k].valueDeclaration;
			if (pdecl && ts.isParameter(pdecl) && pdecl.dotDotDotToken) {
				const pt = this.checker.getTypeOfSymbolAtLocation(params[k], e);
				if (this.checker.isTupleType(pt) && !((pt as ts.TypeReference).target as ts.TupleType).hasRestElement && !this.checker.getTypeArguments(pt as ts.TypeReference).length) continue;
			}
			const slot = this.missingSlot(e, params[k], k, missing);
			if (!slot) break;
			out.push(this.missingArgument(slot));
		}
		return out;
	},

	/** A rest parameter's array type; one typed `any` (`...args: any`) holds an array of anything. */
	restType(this: Translator, p: ts.Symbol): string {
		const d = p.valueDeclaration as ts.ParameterDeclaration;
		// A rest of a type parameter (`bind`'s `(...args: A) => R`): Swift's function type takes it as one untyped array.
		if (d.type && this.isBareTypeParameter(d.type)) return 'JSArray<Any?>';
		const t = this.inFile(d.getSourceFile().fileName, () => this.typeOf(d.name));
		return isUntyped(spelledType(t)) ? 'JSArray<Any?>' : t;
	},

	/** The arguments of a call on an untyped value from its `from`th: each, or with spreads, all as one list. */
	untypedArgs(this: Translator, e: ts.CallExpression | ts.NewExpression, from = 0): string {
		const args = (e.arguments ?? []).slice(from);
		const slot = this.restSlot(e, 'Any?');
		if (args.some(ts.isSpreadElement)) return `, spread: ${this.packed(args, 'JSArray<Any?>', slot)}.storage`;
		return args.map((a) => `, ${place(this.placement, a, slot(a))}`).join('');
	},

	/** Arguments (spreads included) as one `JSArray` of `arrayType`; `slot` places each element where they are a call's. */
	packed(this: Translator, items: readonly ts.Expression[], arrayType: string, slot?: (a: ts.Expression) => ParamSlot | StoreSlot): string {
		const el = arrayType.replace(/^JSArray<(.*)>$/, '$1');
		const placed = (x: ts.Expression) => (slot ? place(this.placement, x, slot(x)) : this.coerce(x, el));
		const parts: string[] = [];
		let run: string[] = [];
		for (const x of items) {
			// A literal spread in place (`f(...[a, b])`) is its elements.
			if (ts.isSpreadElement(x) && ts.isArrayLiteralExpression(x.expression) && !x.expression.elements.some((y) => ts.isSpreadElement(y) || ts.isOmittedExpression(y))) run.push(...x.expression.elements.map(placed));
			else if (ts.isSpreadElement(x)) {
				if (run.length) {
					parts.push(`[${run.join(', ')}]`);
					run = [];
				}
				const erasedSpread = isErasedGenericInterfaceProperty(x.expression, this.checker);
				parts.push(erasedSpread && !isUntyped(spelledType(el)) ? `Array(${this.iterable(x.expression)}).map { ${this.fromAny('$0', el)} }` : `Array(${this.iterable(x.expression)})`);
			} else run.push(placed(x));
		}
		if (run.length) parts.push(`[${run.join(', ')}]`);
		return `${arrayType}(${parts.join(' + ') || '[]'})`;
	},
};
