// A call's arguments as Kotlin: the slot each parameter takes, spreads, rest and packed arguments, and function values passed.
import ts from 'typescript';
import { branch, functionTypeParts, isCompared, isFunctionType, isNullable, isThisParameter, kotlinString, nullishType, optionalType, scriptPrimitive, splitTopLevel, RT, adaptOf } from './syntax.ts';
import type { CallParams, Translator } from './translator.ts';
import { argumentSlot, place, type ParamSlot, type StoreSlot } from '../semantics/placement.ts';
import { firstOverloadedInterfaceParam, isErasedGenericInterfaceProperty, isLibDeclaration } from '../semantics/ast.ts';
import { keepsIdentity } from '../semantics/conversion.ts';
import { constructorOf, hasUntypedOverrideParam, overloadInstantiatedParam, resolvedCallImplementation, rootMethod } from '../semantics/classes.ts';
import { isStatic } from '../semantics/throws.ts';
import { untypedGeneric } from '../semantics/spelled.ts';
import { boundRestParameter } from '../semantics/shapes.ts';
import { literalFunctionMeta, takesReceiver, untypedRuntimeParam } from '../semantics/lang.ts';
import { isKit, isUntyped, spelledType } from '../semantics/types.ts';

export const argumentsMethods = {
	/** The slot the `k`th parameter of `call` is at call `e`: Kotlin's type of it there; `a` is the argument given there, absent for an element a spread gives. */
	paramSlot(this: Translator, e: ts.CallExpression | ts.NewExpression, call: CallParams, k: number, a?: ts.Expression): ParamSlot {
		const { sig, impl, params, appDeclared } = call;
		const p = params[Math.min(k, params.length - 1)];
		const decl = p?.valueDeclaration;
		const at = { call: e, k, a };
		if (!this.library && decl && ts.isParameter(decl) && untypedRuntimeParam(decl, this.checker)) return argumentSlot(this.placement, 'Any?', decl, at);
		if (decl && this.states.nullishHeld(decl)) return argumentSlot(this.placement, nullishType(this.type(this.checker.getTypeOfSymbolAtLocation(p, e), e)), decl, at, { nullish: true });
		let pt = decl && this.states.nullish().held.has(decl) ? 'Any?' : this.heldElements(decl && ts.isParameter(decl) ? decl : e, this.type(this.checker.getTypeOfSymbolAtLocation(p, e), e));
		// A parameter given other classes' instances through an unchecked assertion takes what it holds (`launderedType`).
		const laundered = decl && ts.isParameter(decl) ? this.launderedType(decl) : null;
		if (laundered) return argumentSlot(this.placement, laundered, decl, at);
		const firstP = !this.library ? firstOverloadedInterfaceParam(e, decl, k, this.checker) : null;
		if (firstP) return argumentSlot(this.placement, this.requirementParamType(firstP), firstP, at);
		const shapeFnType = !this.library && ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) ? this.shapes.named(this.typeOf(e.expression.expression).replace(/\?$/, ''))?.fields.find((f) => f.name === (e.expression as ts.PropertyAccessExpression).name.text)?.type : undefined;
		const shapeParam = shapeFnType ? functionTypeParts(shapeFnType.replace(/^\((.*)\)\?$/, '$1'))?.params[k] : undefined;
		if (shapeParam && (shapeParam !== pt || shapeParam.includes('Any?') || !isNullable(shapeParam))) return argumentSlot(this.placement, shapeParam, decl, at);
		// An overloaded or held function value (`cancelAnimationFrame`, `invalidates?.(args)`, `this[setVal](x)`) takes its Kotlin function type's parameter.
		const heldFnType = ts.isCallExpression(e) && (!appDeclared || this.isHeldFunctionValue(e.expression) || ts.isElementAccessExpression(e.expression)) ? (this.declaredTypeOf(e.expression) ?? this.typeOf(e.expression)).replace(/^\((.*)\)\?$/, '$1') : '';
		const calleeParam = heldFnType ? functionTypeParts(heldFnType)?.params[k] : undefined;
		// A generic lambda's parameter is its type parameters' constraints, whatever this call instantiates them to.
		const target = sig?.getDeclaration();
		const genericLambda = !!target && (ts.isArrowFunction(target) || ts.isFunctionExpression(target)) && !!target.typeParameters?.length;
		const pinnedByCallee = !!calleeParam && (genericLambda || (!calleeParam.startsWith('JSArray<') && (!appDeclared || isUntyped(spelledType(pt)) || isFunctionType(heldFnType))));
		if (pinnedByCallee) pt = calleeParam!;
		// A generic implementation's parameter is not instantiated by an overload's call: the overload's, as this call instantiates it.
		const resolved = !pinnedByCallee ? overloadInstantiatedParam(sig, impl, k, pt) : undefined;
		if (resolved) pt = this.type(this.checker.getTypeOfSymbolAtLocation(resolved, e), e);
		// Library mode: a generic function's parameter is its declaration's Kotlin type, the type parameters erased.
		// So is any parameter whose type reads otherwise here (an alias of a union resolving apart at the call).
		const generic = this.library && appDeclared && decl && ts.isParameter(decl) && (!!(decl.parent as ts.SignatureDeclaration).typeParameters?.length || (ts.isClassLike(decl.parent.parent) && !!decl.parent.parent.typeParameters?.length) || isUntyped(spelledType(pt)));
		// So is a parameter of a package's source called from outside it (`new FormArray(controls)`), its class's type parameters erased.
		const packageParam = !this.library && !!decl && ts.isParameter(decl) && this.pluginFiles.has(decl.getSourceFile().fileName) && !this.pluginFiles.has(e.getSourceFile().fileName);
		// So is a generic parameter of a package's source called from it, which Kotlin declares with the type parameters erased.
		const packageGeneric = !this.library && appDeclared && !!decl && ts.isParameter(decl) && this.pluginFiles.has(decl.getSourceFile().fileName) && (!!(decl.parent as ts.SignatureDeclaration).typeParameters?.length || (ts.isClassLike(decl.parent.parent) && !!decl.parent.parent.typeParameters?.length));
		// So is a function whose own type parameters Kotlin erased (e.g. `consumeReadable<T>(..., reducer: IReducer<T>)`).
		const erasedFnGeneric = !this.library && appDeclared && !!decl && ts.isParameter(decl) && !!(decl.parent as ts.SignatureDeclaration).typeParameters?.some((tp) => this.erasesTypeParameter(tp));
		if (!pinnedByCallee && (generic || packageParam || packageGeneric || erasedFnGeneric)) pt = this.typeOf((decl as ts.ParameterDeclaration).name);
		// A parameter typed from type parameters (`handler: Delegate[K]`, core's too) is untyped in Kotlin, whatever this call instantiates.
		else if (!pinnedByCallee && decl && ts.isParameter(decl) && decl.type && !isUntyped(spelledType(pt)) && untypedGeneric(this, decl.type)) pt = 'Any?';
		// A plugin/app method overriding a kit-android method uses the kit's Kotlin signature (`kitOverride`).
		let pinnedByKit = false;
		if (!this.library && !pinnedByCallee && decl && ts.isParameter(decl) && ts.isMethodDeclaration(decl.parent) && ts.isClassLike(decl.parent.parent) && ts.isIdentifier(decl.parent.name)) {
			const kitRoot = this.kitRootOf(decl.parent.parent);
			const km = kitRoot ? this.core?.kitMember(kitRoot, decl.parent.name.text) : null;
			if (km && km.kind === 'func' && !km.static && km.params?.trim()) {
				const kp = splitTopLevel(km.params)[k];
				const kt = kp ? kp.slice(kp.indexOf(':') + 1).replace(/\s*=[\s\S]*$/, '').trim() : '';
				if (kt) {
					pt = kt;
					pinnedByKit = true;
				}
			}
		}
		// An override's parameter is the topmost declaration's, which Kotlin's signature has (`appOverride`).
		// Static methods on companion objects do not override in Kotlin.
		const root = !pinnedByCallee && !pinnedByKit && decl && ts.isParameter(decl) && ts.isMethodDeclaration(decl.parent) && !isStatic(decl.parent) ? this.rootMethod(decl.parent) : null;
		if (root && root.parameters[k] && !root.parameters[k].dotDotDotToken && (root !== decl!.parent || hasUntypedOverrideParam(root.parameters[k], this.library, this.extendedDecls, (c) => this.throwsInfo.descendants(c), (q) => isUntyped(spelledType(this.typeOf(q.name)))))) pt = this.paramType(root.parameters[k]);
		// A plugin's object parameter is nullable in Kotlin: what is passed needs no unwrap.
		if (!pinnedByCallee && !pinnedByKit && decl && ts.isParameter(decl) && appDeclared && ((!!(decl.parent as ts.FunctionLikeDeclaration).body && this.states.mayBeNull(decl)) || this.states.widened(decl))) pt = optionalType(pt);
		// Library mode: a parameter the method declares nullable in Kotlin takes what may be missing as it is.
		else if (this.library && !isNullable(pt) && !isUntyped(spelledType(pt)) && !!a && this.nullableArgument(a)) pt = optionalType(pt);
		// So does a local function's parameter its body tests (`params`).
		else if (this.library && !isNullable(pt) && decl && ts.isParameter(decl) && ts.isVariableDeclaration(decl.parent.parent) && ts.isIdentifier(decl.name) && (this.nullableDecls.has(p) || (isNullable(this.typeOf(decl.name)) && this.truthTested(decl.name)))) pt = optionalType(pt);
		// So does one the compiled function declares nullable (`toString(settings: …[] | null)`), whatever the checker strips.
		else if (this.library && appDeclared && !isNullable(pt) && this.isObjectType(pt) && !['String', 'Double', 'Boolean'].includes(pt) && decl && ts.isParameter(decl) && ts.isIdentifier(decl.name) && !decl.questionToken && !decl.initializer && ts.isFunctionDeclaration(decl.parent) && !decl.getSourceFile().isDeclarationFile && isNullable(this.paramType(decl)) && ts.isCallExpression(e) && (ts.isIdentifier(e.expression) || (ts.isPropertyAccessExpression(e.expression) && !!this.namespaceMember(e.expression)))) pt = optionalType(pt);
		const constantDefault = !!decl && ts.isParameter(decl) && this.constantDefault(decl) && appDeclared && !this.templateParams;
		if (!pinnedByCallee && !pinnedByKit && decl && ts.isParameter(decl) && ['String', 'Double', 'Boolean'].includes(pt) && (this.states.undefinedParameter(decl) || (this.lenient && appDeclared && this.states.declaredUndefined(decl)))) pt = optionalType(pt);
		if (!pinnedByCallee && !pinnedByKit && decl && ts.isParameter(decl) && (decl.questionToken || decl.initializer) && appDeclared && !constantDefault) pt = optionalType(pt);
		if (pt === 'Nothing') pt = 'Any?';
		return argumentSlot(this.placement, pt, decl, at, { constantDefault, packaged: packageParam });
	},

	/** The slot of the `k`th parameter, `p`, that call `e` leaves out (`ParamSlot.missing`); null where none is given. */
	missingSlot(this: Translator, e: ts.CallExpression | ts.NewExpression, p: ts.Symbol, k: number, missing: 'empty' | 'undefined'): ParamSlot | null {
		const pd = p.valueDeclaration;
		if (missing === 'undefined' && pd && ts.isParameter(pd) && (pd.questionToken || pd.initializer)) return null;
		const pt = this.type(this.checker.getTypeOfSymbolAtLocation(p, e), e);
		// Undefined only where Kotlin's parameter can hold it.
		if (missing === 'undefined' && !isNullable(pt) && !isUntyped(spelledType(pt))) return null;
		return argumentSlot(this.placement, pt, pd, { call: e, k }, { missing });
	},

	/** Kotlin's own cells of an argument, before the shared front; null where it is placed in the slot's type. */
	argumentCell(this: Translator, a: ts.Expression, slot: ParamSlot): string | null {
		const pt = slot.target,
			decl = slot.decl;
		const native = slot.native;
		if (native) return this.native!.toJava(a, pt, native.nullable, native.nonNull, native.signature, native.typeVar);
		if (slot.rest) return null;
		if (slot.nullish) return this.coerce(a, pt);
		// An argument that may be undefined where Kotlin's parameter has the constant default JavaScript would use.
		if (slot.constantDefault && this.typeOf(a) === optionalType(pt)) return `(${this.coerce(a, optionalType(pt))} ?: ${this.coerce((decl as ts.ParameterDeclaration).initializer!, pt)})`;
		// Library mode: a value a library collection holds (`cache.set(key, result)` with a null result), as script stores it.
		if (this.library && decl && isLibDeclaration(decl) && this.isObjectType(pt) && !isNullable(pt) && !['String', 'Double', 'Boolean'].includes(pt) && !isFunctionType(pt) && (isNullable(this.declaredTypeOf(a) ?? this.typeOf(a)) || this.maybeUndefined(a))) return this.unchecked(pt, this.coerce(a, optionalType(pt)));
		// An object or a record of other values where a parameter takes a record of any: as script passes it.
		const record = /^JSRecord<(.*)>(\??)$/.exec(pt);
		const aSym = ts.isIdentifier(a) ? this.resolve(a) : undefined;
		const aParam = aSym?.valueDeclaration && ts.isParameter(aSym.valueDeclaration) ? aSym.valueDeclaration : undefined;
		const aParamNullable = !!aSym && (this.nullableDecls.has(aSym) || (!!aParam && (this.states.mayBeNull(aParam) || this.states.widened(aParam) || !!aParam.questionToken || !!aParam.initializer)));
		const actualArg = (aParam ? (aParamNullable ? optionalType(this.paramType(aParam)) : this.paramType(aParam)) : undefined) ?? this.declaredTypeOf(a) ?? this.typeOf(a);
		if (record && (slot.packaged || isUntyped(spelledType(actualArg))) && actualArg.replace(/\?$/, '') !== pt.replace(/\?$/, '')) return `${record[2] ? RT.jsRecordOrNull : RT.jsRecord}<${record[1]}>(${this.expr(a)})`;
		// A lenient/plugin parameter or local held nullable in Kotlin (`date: JSDate?`, `token: String?`) passed to a non-null slot (`(JSDate, String) -> String`).
		if (!isNullable(pt) && !isUntyped(spelledType(pt)) && pt !== 'Unit' && isNullable(actualArg) && actualArg.replace(/\?$/, '') === pt) {
			return this.undefinedAs(this.expr(a), pt);
		}
		return (isUntyped(spelledType(pt)) && this.untypedArrow(a)) || null;
	},

	/** A function held in a variable, parameter or field (an overloaded method's implementation bound): a Kotlin function type, which has no defaults. */
	isHeldFunctionValue(this: Translator, callee: ts.Expression): boolean {
		const name = ts.isPropertyAccessExpression(callee) ? callee.name : ts.isIdentifier(callee) ? callee : null;
		const d = name && this.checker.getSymbolAtLocation(name)?.valueDeclaration;
		return !!d && !d.getSourceFile().isDeclarationFile && (ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isPropertyDeclaration(d) || ts.isBindingElement(d));
	},

	args(this: Translator, e: ts.CallExpression | ts.NewExpression, count?: number): string[] {
		const all = e.arguments ?? ts.factory.createNodeArray();
		const list = count === undefined ? all : all.slice(0, count);
		const sig = this.checker.getResolvedSignature(e);
		// An overload's call is the implementation's in Kotlin: its parameters take the arguments.
		let impl = resolvedCallImplementation(sig);
		// Library mode: `new Font(…)` the checker resolves no constructor for (a base's protected one): the compiled class's.
		if (!impl && this.library && ts.isNewExpression(e) && !sig?.getDeclaration() && e.arguments?.length) {
			const made = this.checker.getTypeAtLocation(e.expression).getSymbol()?.valueDeclaration;
			const ctor = made && ts.isClassLike(made) && !made.getSourceFile().isDeclarationFile ? constructorOf(made, this.checker) : undefined;
			if (ctor) impl = ctor;
		}
		const params = impl ? impl.parameters.map((p) => this.checker.getSymbolAtLocation(p.name)!).filter(Boolean) : (sig?.getParameters() ?? []);
		const target = impl ?? sig?.getDeclaration();
		if (target && !ts.isJSDocSignature(target) && this.readsArguments(target)) return [this.packed(all, 'JSArray<Any?>', this.restSlot(e, 'Any?'))];
		const out: string[] = [];
		const restAt = params.findIndex((p) => p.valueDeclaration && ts.isParameter(p.valueDeclaration) && p.valueDeclaration.dotDotDotToken);
		// A function type's rest parameter too (`bind`'s `(...args: A) => R`): Kotlin's function type takes it as one array.
		const appDeclared = (!!sig?.getDeclaration() && !sig!.getDeclaration().getSourceFile().isDeclarationFile) || (!!impl && !impl.getSourceFile().isDeclarationFile) || (!this.library && !!sig?.getDeclaration() && ts.isFunctionTypeNode(sig!.getDeclaration()));
		const call: CallParams = { sig, impl, params, appDeclared };
		const slot = (k: number, a?: ts.Expression) => this.paramSlot(e, call, k, a);
		// The rest array of the type this call binds, where a kept type parameter types the rest (`boundRestParameter`).
		const boundAt = restAt >= 0 && !this.library ? boundRestParameter(sig, restAt, params[restAt].valueDeclaration, (tp) => !this.erasesTypeParameter(tp), this.checker) : undefined;
		const restArray = boundAt && !this.pluginFiles.has(boundAt.valueDeclaration!.getSourceFile().fileName) ? this.type(this.checker.getTypeOfSymbolAtLocation(boundAt, e), e) : undefined;
		let covered = list.length;
		for (let k = 0; k < list.length; k++) {
			const a = list[k];
			if (restAt >= 0 && k >= restAt && appDeclared) {
				const restDecl = params[restAt].valueDeclaration;
				const erasedRest = this.library && !!restDecl && ts.isParameter(restDecl) && (!!(restDecl.parent as ts.SignatureDeclaration).typeParameters?.length || (ts.isClassLike(restDecl.parent.parent) && !!restDecl.parent.parent.typeParameters?.length));
				const overloadedRest = !!impl && impl !== sig?.getDeclaration();
				const calleeParam = ts.isCallExpression(e) && !erasedRest && !overloadedRest ? functionTypeParts(this.typeOf(e.expression).replace(/^\((.*)\)\?$/, '$1'))?.params[restAt] : undefined;
				const rest = restArray ?? (calleeParam?.startsWith('JSArray<') && calleeParam.endsWith('>') ? calleeParam : this.restType(params[restAt]));
				const tupleRest = calleeParam && /^(Pair|Triple)<(.*)>$/.test(calleeParam) ? calleeParam : /^(Pair|Triple)<(.*)>$/.test(rest) ? rest : null;
				if (tupleRest && !list.slice(k).some(ts.isSpreadElement)) {
					const kinds = splitTopLevel(tupleRest.replace(/^(Pair|Triple)<(.*)>$/, '$2'));
					const ctor = tupleRest.startsWith('Triple<') ? 'Triple' : 'Pair';
					const items = list.slice(k);
					out.push(`${ctor}(${kinds.map((kt, idx) => (idx < items.length ? this.coerce(items[idx], kt) : 'null')).join(', ')})`);
					break;
				}
				out.push(this.packed(list.slice(k), rest, this.restSlot(e, rest.replace(/^JSArray<(.*)>$/, '$1'), restDecl)));
				break;
			}
			if (ts.isSpreadElement(a)) {
				if (restAt >= 0 && k >= restAt && !appDeclared) {
					out.push(`*${this.packed(list.slice(k), 'JSArray<Any?>', this.restSlot(e, 'Any?'))}.storage.toTypedArray()`);
					covered = list.length;
					break;
				}
				const spread = k === list.length - 1 ? this.spreadArgs(a, k, params, restAt, appDeclared, slot, restArray) : null;
				if (!spread) throw this.error(a, 'a spread argument', 'spread-argument');
				out.push(...spread);
				covered = k + spread.length;
				break;
			}
			const p = params[Math.min(k, params.length - 1)];
			const decl = p?.valueDeclaration;
			if (!p || (decl && ts.isParameter(decl) && decl.dotDotDotToken)) {
				const pt = decl && ts.isParameter(decl) ? this.typeOf(decl.name).replace(/^JSArray<(.*)>$/, '$1') : 'Any?';
				out.push(place(this.placement, a, this.restSlot(e, pt, decl)(a)));
				continue;
			}
			out.push(place(this.placement, a, slot(k, a)));
		}
		if (restAt >= 0 && appDeclared && covered <= restAt) {
			for (let k = covered; k < restAt; k++) out.push('null');
			out.push(`${restArray ?? this.restType(params[restAt])}()`);
		}
		// A function declaring `this`, called plainly: its `this` is undefined; called as a namespace's member, the namespace.
		const own = sig?.getDeclaration();
		if (own && ts.isFunctionDeclaration(own) && own.parameters[0] && isThisParameter(own.parameters[0]) && !this.voidThis(own.parameters[0]) && ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
			out.unshift('null');
		}
		const decl = sig?.getDeclaration();
		// A function value takes every parameter; a plugin's call (its code unchecked) may leave out one the callee requires.
		const missing = count !== undefined || restAt >= 0 || !decl || ts.isJSDocSignature(decl) ? undefined : ts.isFunctionTypeNode(decl) || ts.isCallSignatureDeclaration(decl) || ts.isArrowFunction(decl) || ts.isFunctionExpression(decl) || (ts.isCallExpression(e) && this.isHeldFunctionValue(e.expression)) ? 'empty' : !this.library && this.inPluginFile(e) ? 'undefined' : undefined;
		for (let k = covered; missing && k < params.length; k++) {
			const s = this.missingSlot(e, params[k], k, missing);
			if (!s) break;
			const pd = params[k].valueDeclaration;
			const optionalParam = !!pd && ts.isParameter(pd) && (!!pd.questionToken || !!pd.initializer);
			out.push(
				s.missing === 'empty' && s.target === 'Unit'
					? 'Unit'
					: pd && this.states.nullishHeld(pd)
						? 'JSNullish.Undefined'
						: !optionalParam && !isNullable(s.target) && !isUntyped(spelledType(s.target))
							? (this.zero(s.target) ?? `${RT.jsUncheckedNull}<${s.target}>()`)
							: 'null',
			);
		}
		// A required parameter the call's types make `void` (`next()` of a `Subject<void>`), which TypeScript lets it leave out.
		if (!missing && restAt < 0 && list.length === all.length && sig && out.length === list.length) {
			// A declared class's parameter of its own type parameter takes the receiver's Kotlin type argument (`RxSubject<Unit>`),
			// whatever the method's value type erases it to.
			const receiverUnit = (d: ts.ParameterDeclaration) => {
				const tp = d.type && ts.isTypeReferenceNode(d.type) && !d.type.typeArguments ? this.checker.getSymbolAtLocation(d.type.typeName)?.declarations?.find(ts.isTypeParameterDeclaration) : undefined;
				const cls = tp?.parent;
				if (!tp || !cls || !ts.isClassDeclaration(cls) || cls !== d.parent.parent || !d.getSourceFile().isDeclarationFile || !ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression)) return false;
				const receiver = spelledType(this.typeOf(e.expression.expression));
				const arg = receiver.args.length === cls.typeParameters!.length ? receiver.args[cls.typeParameters!.indexOf(tp)] : undefined;
				return !!arg && arg.head === 'Unit' && !arg.optional;
			};
			for (let k = list.length; k < params.length; k++) {
				const d = params[k].valueDeclaration;
				const given = sig.getParameters()[k];
				if (!d || !ts.isParameter(d) || d.questionToken || d.initializer || !given || !(this.checker.getTypeOfSymbol(given).flags & ts.TypeFlags.Void)) break;
				out.push(slot(k).target === 'Unit' || receiverUnit(d) ? 'Unit' : 'null');
			}
		}
		// A subclass method overriding a base method with fewer parameters (`sub.foo()` over `base.foo(x)`) is padded in Kotlin
		// with the base's trailing parameters (which cannot have defaults on an override): pass `null`/zero only for trailing
		// parameters that `decl` itself omits and `root` does not give a Kotlin default value to.
		if (!missing && restAt < 0 && decl && ts.isMethodDeclaration(decl) && !isStatic(decl) && !decl.getSourceFile().isDeclarationFile) {
			const root = rootMethod(decl, this.checker);
			if (root !== decl && root.parameters.length > decl.parameters.length && root.parameters.length > out.length) {
				for (let k = out.length; k < root.parameters.length; k++) {
					const rp = root.parameters[k];
					if (rp.dotDotDotToken || k < decl.parameters.length || rp.initializer || rp.questionToken) break;
					const rt = this.paramType(rp);
					out.push(this.states.nullishHeld(rp) ? 'JSNullish.Undefined' : isNullable(rt) || this.states.mayBeNull(rp) ? 'null' : (this.zero(rt) ?? 'null'));
				}
			}
		}
		return out;
	},

	/**
	 * App code: a function literal given to an untyped parameter, taking what untyped callers give it (null, an object
	 * literal) as its parameters' types have it; null when it needs no reading. Only for an argument: a slot Kotlin types
	 * as a function (`worker.onmessage`) needs the literal itself.
	 */
	untypedArrow(this: Translator, e: ts.Expression): string | null {
		let bare = e;
		while (ts.isParenthesizedExpression(bare)) bare = bare.expression;
		// A destructured parameter (`([a, b]) => …`) takes its tuple as script makes it, an array or a pair.
		if (this.library || !ts.isArrowFunction(bare) || bare.parameters.length > 4 || this.readsArguments(bare) || bare.parameters.some((q) => q.dotDotDotToken || isThisParameter(q) || ts.isObjectBindingPattern(q.name))) return null;
		const types = bare.parameters.map((q) => (ts.isIdentifier(q.name) ? this.paramType(q) : this.typeOf(q.name)));
		if (!types.some((t) => !scriptPrimitive(t) || (t.endsWith('?') && !isUntyped(spelledType(t))))) return null;
		const ret = this.returnTypeOf(bare);
		return `kotlin.run<Any?> { val __f = ${this.closure(bare, `(${types.join(', ')}) -> ${ret}`)}; ${this.scriptArguments(types, ret)} }`;
	},

	/** `__f`, a function of `types`, as one taking script's arguments as it holds them: equal to `__f`. */
	scriptArguments(this: Translator, types: string[], ret: string): string {
		// A string, number or boolean arrives as the type it has, but null as script's.
		const read = (t: string, x: string) => (isUntyped(spelledType(t)) ? x : !scriptPrimitive(t) ? this.fromAny(x, t) : t.endsWith('?') ? `(if (${RT.jsIsNullish}(${x})) null else ${RT.jsUnchecked}<${t}>(${x}))` : this.unchecked(t, x));
		if (types.length > 4) {
			const call = `__f(${types.map((t, k) => read(t, this.marks.pureCode(`__a.getOrNull(${k})`))).join(', ')})`;
			return `${RT.jsFunction}(${types.length}, __f, true) { __a -> ${ret === 'Unit' ? `${call}; null` : call} }`;
		}
		const names = types.map((_, k) => this.marks.pureCode(`__u${k}`));
		const call = `__f(${types.map((t, k) => read(t, names[k])).join(', ')})`;
		return `${adaptOf(types.length)}<${[...types.map(() => 'Any?'), ret].join(', ')}>(__f) { ${names.map((n) => `${n}: Any?`).join(', ')} -> ${call} }`;
	},

	/**
	 * App code: a function value placed untyped, its Kotlin parameters typed: script calls it with what it holds (its
	 * null and undefined included), read as the parameters' types; null when it needs no reading.
	 */
	untypedFunctionValue(this: Translator, e: ts.Expression): string | null {
		if (ts.isIdentifier(e) && this.resolvers.has(this.resolve(e)!)) return null;
		// Compared, the function is itself already (an adapter is equal to it); packaged code keeps its own signatures
		// except when a parameter is `JSRecord<...>`, which cannot accept a plain `JSObject` on the JVM without `jsRecord`.
		if (this.library || isCompared(e)) return null;
		const packaged = this.states.packaged(e);
		let bare = e;
		while (ts.isParenthesizedExpression(bare)) bare = bare.expression;
		// Each branch placed untyped by itself: Kotlin types the two branches' functions apart.
		if (!packaged && ts.isConditionalExpression(bare)) {
			if (![bare.whenTrue, bare.whenFalse].some((x) => this.typedFunctionValue(x))) return null;
			return `(if (${this.cond(bare.condition)}) ${branch(this.coerce(bare.whenTrue, 'Any?'))} else ${branch(this.coerce(bare.whenFalse, 'Any?'))})`;
		}
		if (!packaged) {
			const rest = this.restFunctionValue(bare);
			if (rest) return rest;
		}
		const boxNamedLiteral = (fn: ts.ArrowFunction | ts.FunctionExpression, source: string, parts: { params: string[]; ret: string }): string | null => {
			const meta = !packaged ? literalFunctionMeta(fn) : null;
			if (!meta) return null;
			const read = (t: string, x: string) => (isUntyped(spelledType(t)) ? x : !scriptPrimitive(t) ? this.fromAny(x, t) : t.endsWith('?') ? `(if (${RT.jsIsNullish}(${x})) null else ${RT.jsUnchecked}<${t}>(${x}))` : this.unchecked(t, x));
			const call = `__f(${parts.params.map((t, k) => read(t, this.marks.pureCode(`__args.getOrNull(${k})`))).join(', ')})`;
			return `kotlin.run<Any?> { val __f = ${this.closure(fn, source)}; ${RT.jsFunction}(${kotlinString(meta.name)}, ${meta.length}) { __args -> ${parts.ret === 'Unit' ? `${call}; null` : call} } }`;
		};
		const value = this.typedFunctionValue(e);
		if (!value) {
			if (!packaged && (ts.isArrowFunction(bare) || ts.isFunctionExpression(bare)) && !this.readsArguments(bare) && !(ts.isFunctionExpression(bare) && takesReceiver(bare)) && bare.parameters.every((q) => ts.isIdentifier(q.name) && !q.dotDotDotToken && !isThisParameter(q))) {
				const source = this.typeOf(e);
				const parts = functionTypeParts(/^\(.*\)\?$/.test(source) ? source.slice(1, -2) : source);
				if (parts && !parts.params.some((t) => t.includes('JSNullish<') || this.isTypeParameterName(t.replace(/\?$/, '')))) return boxNamedLiteral(bare, source, parts);
			}
			return null;
		}
		if (packaged && !value.parts.params.some((t) => isKit(spelledType(t.replace(/\?$/, '')), 'JSRecord'))) return null;
		const { literal, source, parts } = value;
		if (literal && !keepsIdentity('function', literal)) {
			return boxNamedLiteral(literal, source, parts) ?? `kotlin.run<Any?> { val __f = ${this.closure(literal, source)}; ${this.scriptArguments(parts.params, parts.ret)} }`;
		}
		const fn = this.expr(e);
		const held = this.declaredTypeOf(bare);
		return `${fn.includes('::') ? `(${fn})` : fn}${source.endsWith('?') || held?.endsWith('?') ? '?' : ''}.let { __f -> ${this.scriptArguments(parts.params, parts.ret)} }`;
	},

	/** A function literal taking a rest parameter, placed untyped: script's arguments from the rest's position on are its array. */
	restFunctionValue(this: Translator, e: ts.Expression): string | null {
		if (!(ts.isArrowFunction(e) || ts.isFunctionExpression(e)) || !e.parameters.some((q) => q.dotDotDotToken)) return null;
		if (this.readsArguments(e) || e.parameters.some((q) => isThisParameter(q) || !ts.isIdentifier(q.name))) return null;
		const args = e.parameters.map((q, k) => (q.dotDotDotToken ? `JSArray(__a.drop(${k}).map { ${this.fromAnyCode('it', this.typeOf(q.name).replace(/^JSArray<(.*)>$/, '$1'), true)} }.toMutableList())` : this.fromAnyCode(this.marks.pureCode(`__a.getOrNull(${k})`), this.paramType(q), true)));
		const arity = e.parameters.findIndex((q) => !!q.questionToken || !!q.initializer || !!q.dotDotDotToken);
		const call = `__f(${args.join(', ')})`;
		return `kotlin.run<Any?> { val __f = ${this.closure(e, this.typeOf(e))}; ${RT.jsFunction}(${arity}, __f, true) { __a -> ${this.returnTypeOf(e) === 'Unit' ? `${call}; null` : call} } }`;
	},

	/**
	 * A function literal, or a function read by name, whose Kotlin parameters `untypedFunctionValue` reads script's
	 * arguments into. Any other expression (an assertion through `any`, a call's result) holds what script gave it,
	 * which its type need not describe.
	 */
	typedFunctionValue(this: Translator, e: ts.Expression): { literal?: ts.ArrowFunction | ts.FunctionExpression; source: string; parts: { params: string[]; ret: string } } | null {
		let bare = e;
		while (ts.isParenthesizedExpression(bare)) bare = bare.expression;
		const literal = ts.isArrowFunction(bare) || ts.isFunctionExpression(bare) ? bare : undefined;
		if (!literal && !ts.isIdentifier(bare) && !ts.isPropertyAccessExpression(bare)) return null;
		// A built-in's method is the kit's function, whose parameters are not the ones TypeScript's library declares.
		const named = literal ? undefined : this.resolve(ts.isPropertyAccessExpression(bare) ? bare.name : bare)?.declarations;
		if (named?.length && named.every((d) => isLibDeclaration(d))) return null;
		if (literal && (this.readsArguments(literal) || (ts.isFunctionExpression(literal) && takesReceiver(literal)) || literal.parameters.some((q) => q.dotDotDotToken || isThisParameter(q) || (!ts.isIdentifier(q.name) && !(ts.isArrayBindingPattern(q.name) && /^(Pair|Triple)</.test(this.paramType(q))))))) return null;
		const sigs = this.checker.getTypeAtLocation(e).getNonNullableType().getCallSignatures();
		const decl = sigs.length === 1 ? sigs[0].getDeclaration() : undefined;
		if (sigs.length !== 1 || sigs[0].typeParameters?.length || decl?.parameters.some((q) => q.dotDotDotToken || isThisParameter(q)) || (decl && ts.isFunctionDeclaration(decl) && this.implicitThis(decl))) return null;
		const source = this.typeOf(e);
		const parts = this.scriptReadParts(source);
		return parts ? { literal, source, parts } : null;
	},

	/** The parameters and result of a function type `scriptArguments` reads for, or null where script's values need no reading. */
	scriptReadParts(this: Translator, type: string): { params: string[]; ret: string } | null {
		const parts = functionTypeParts(/^\(.*\)\?$/.test(type) ? type.slice(1, -2) : type);
		if (!parts || parts.params.length > 7 || [...parts.params, parts.ret].some((t) => t.includes('JSNullish<') || this.isTypeParameterName(t.replace(/\?$/, '')))) return null;
		return parts.params.some((t) => !scriptPrimitive(t) || (t.endsWith('?') && !isUntyped(spelledType(t)))) ? parts : null;
	},

	/**
	 * App code: a function field's `code` of `type` read by name, as script calls it (`untypedFunctionValue`); `code` itself
	 * where that needs no reading. A rest parameter's function has an array parameter here, which script's arguments are not.
	 */
	scriptFunctionRead(this: Translator, code: string, type: string): string {
		const parts = this.library ? null : this.scriptReadParts(type);
		if (parts?.params.some((t) => isKit(spelledType(t), 'JSArray'))) return code;
		return parts ? `${code}${type.endsWith('?') ? '?' : ''}.let { __f -> ${this.scriptArguments(parts.params, parts.ret)} }` : code;
	},

	restType(this: Translator, p: ts.Symbol): string {
		const d = p.valueDeclaration as ts.ParameterDeclaration;
		const bare = !!d.type && ts.isTypeReferenceNode(d.type) && !d.type.typeArguments && !!(this.checker.getTypeFromTypeNode(d.type).flags & ts.TypeFlags.TypeParameter);
		return bare ? 'JSArray<Any?>' : this.typeOf(d.name);
	},

	/**
	 * The arguments a name spread last gives the parameters from `k` on, each element read in place: a tuple's into fixed
	 * parameters, or (an app function) the leading elements into fixed parameters and the others as the rest parameter's
	 * array (`restArray` where the call binds its type); null for any other spread.
	 */
	spreadArgs(this: Translator, a: ts.SpreadElement, k: number, params: ts.Symbol[], restAt: number, appDeclared: boolean, slot: (k: number) => ParamSlot, restArray?: string): string[] | null {
		const x = a.expression;
		const st = this.checker.getTypeAtLocation(x);
		const isIdent = ts.isIdentifier(x);
		// A rest parameter of a tuple type is an array in Kotlin where its reads are typed as a Pair or Triple.
		const d = isIdent ? this.resolve(x)?.valueDeclaration : undefined;
		const restTupleParam = !!(d && ts.isParameter(d) && d.dotDotDotToken && /^(Pair|Triple)</.test(this.typeOf(x)));
		const tuple = this.checker.isTupleType(st) ? ((st as ts.TypeReference).target as ts.TupleType) : null;
		// An array of no known length spread over fixed parameters (`cubicBezier(...named)`): each takes its element, undefined past the end, as JavaScript gives them.
		const length = tuple && !tuple.hasRestElement ? this.checker.getTypeArguments(st as ts.TypeReference).length : !tuple && restAt < 0 && k < params.length ? params.length - k : null;
		const canBind = !isIdent && this.spreadBindings !== null && length !== null && restAt < 0;
		if (!isIdent && !canBind) return null;
		const present = restTupleParam ? 0 : tuple ? tuple.minLength : 0;
		if (restAt >= 0 ? !appDeclared || k >= restAt : length === null || k + length > params.length) return null;
		const held = restTupleParam ? 'JSArray<Any?>' : this.typeOf(x);
		const pair = /^(Pair|Triple)<(.*)>$/.exec(held),
			array = /^JSArray<(.*)>$/.exec(held);
		// An untyped value (script's `NAMED_CURVES[curve]`) spread over fixed parameters: each reads its element by key, as JavaScript iterates it.
		const untypedSpread = !pair && !array && isUntyped(spelledType(held)) && !tuple && restAt < 0;
		if (!pair && !array && !untypedSpread) return null;
		let code: string;
		if (canBind) {
			const tmp = this.fresh('__sp');
			this.spreadBindings!.push({ name: tmp, code: this.expr(x) });
			code = tmp;
		} else {
			code = this.expr(x);
		}
		const fields = pair ? splitTopLevel(pair[2]) : [];
		const read = (i: number): { code: string; type: string } | null => untypedSpread ? { code: `${RT.jsGet}(${code}, \"${i}\")`, type: 'Any?' } : (pair ? (i < fields.length ? { code: `${code}.${['first', 'second', 'third'][i]}`, type: fields[i] } : null) : i < present ? { code: `${code}[${i}]`, type: array![1] } : { code: `${code}.element(${i}.0)`, type: optionalType(array![1]) });
		const out: string[] = [];
		for (let i = 0; k + i < (restAt >= 0 ? restAt : k + length!); i++) {
			const s = slot(k + i);
			const el = read(i);
			if (s.nullish) return null;
			if (!el) {
				if (!isNullable(s.target) && !isUntyped(spelledType(s.target))) return null;
				out.push('null');
				continue;
			}
			const decl = params[k + i].valueDeclaration as ts.ParameterDeclaration;
			if (s.constantDefault && isNullable(el.type)) out.push(`(${this.convert(el.code, el.type, optionalType(s.target))} ?: ${this.coerce(decl.initializer!, s.target)})`);
			else if (el.type === optionalType(s.target) && ['Double', 'String', 'Boolean'].includes(s.target)) out.push(`(${el.code} ?: ${s.target === 'Double' ? 'Double.NaN' : s.target === 'String' ? '"undefined"' : 'false'})`);
			else if (isNullable(el.type) && !isNullable(s.target) && !isUntyped(spelledType(s.target)) && !isUntyped(spelledType(el.type))) return null;
			else out.push(this.convert(el.code, el.type, s.target));
		}
		if (restAt < 0) return out;
		const rest = restArray ?? this.restType(params[restAt]),
			element = rest.replace(/^JSArray<(.*)>$/, '$1');
		const from = restAt - k;
		if (pair)
			out.push(
				fields.length > from
					? `${RT.jsArrayOf}<${element}>(${fields
							.slice(from)
							.map((t, j) => this.convert(`${code}.${['first', 'second', 'third'][from + j]}`, t, element))
							.join(', ')})`
					: `${rest}()`,
			);
		else out.push(this.convert(`${code}.slice(${from}.0)`, held, rest));
		return out;
	},

	/** The arguments of a call on an untyped value from its `from`th: each, or with spreads, all spread from one list. */
	untypedArgs(this: Translator, e: ts.CallExpression | ts.NewExpression, from = 0): string {
		const args = (e.arguments ?? []).slice(from);
		const slot = this.restSlot(e, 'Any?');
		if (args.some(ts.isSpreadElement)) return `, *${this.packed(args, 'JSArray<Any?>', slot)}.storage.toTypedArray()`;
		return args.map((a) => `, ${place(this.placement, a, slot(a))}`).join('');
	},

	/** Arguments (spreads included) as one `JSArray` of `arrayType`; `slot` places each element where they are a call's. */
	packed(this: Translator, items: readonly ts.Expression[], arrayType: string, slot?: (a: ts.Expression) => ParamSlot | StoreSlot): string {
		const el = arrayType.replace(/^JSArray<(.*)>$/, '$1');
		const placed = (x: ts.Expression) => (slot ? place(this.placement, x, slot(x)) : this.coerce(x, el));
		const parts: string[] = [];
		let run: string[] = [];
		for (const x of items) {
			if (ts.isSpreadElement(x) && ts.isArrayLiteralExpression(x.expression) && !x.expression.elements.some(ts.isSpreadElement)) run.push(...x.expression.elements.map(placed));
			else if (ts.isSpreadElement(x)) {
				if (run.length) {
					parts.push(`arrayListOf<${el}>(${run.join(', ')})`);
					run = [];
				}
				const list = `(${this.iterable(x.expression)}).toList()`;
				const erasedSpread = isErasedGenericInterfaceProperty(x.expression, this.checker);
				// A tuple's elements (or an erased generic interface's array field) are untyped in Kotlin.
				parts.push(/^(Pair|Triple)</.test(this.typeOf(x.expression)) || erasedSpread ? `(${list} as List<${el}>)` : list);
			} else run.push(placed(x));
		}
		if (run.length) parts.push(`arrayListOf<${el}>(${run.join(', ')})`);
		return parts.length ? `${arrayType}(${parts.join(' + ')})` : `${arrayType}()`;
	},
};
