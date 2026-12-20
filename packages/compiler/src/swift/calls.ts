// Calls as Swift: functions, methods, prototype calls, JavaScript globals and statics, native dispatch.
import ts from 'typescript';
import { LIB_FUNCTION_VALUES, LIST_APPLIED, isTypedArrayType } from './library.ts';
import { isLibGlobal, libGlobalName } from '../semantics/globals.ts';
import { comparedToNullish, functionParts, hasTopLevelArrow, ident, isOptional, isSymbolAsyncIterator, openSwiftChain, optionalType, swiftString, unwrapFunction, RT } from './syntax.ts';
import type { Translator } from './translator.ts';
import { assertedReceiverCell, nullishField } from '../semantics/placement.ts';
import { hookedDynamicImport, intlConstructor, isDomGlobalDeclaration, isObjectToStringCall, mergedInterfaceMemberOf, statementLevel, isArguments, isSelf } from '../semantics/lang.ts';
import { implementationOf, isLibDeclaration, isLibPromiseMethodCall, isSymbolIterator } from '../semantics/ast.ts';
import { digitsLiteral, isStatic } from '../semantics/throws.ts';
import { callableSignal, mayBeUnset } from '../semantics/signals.ts';
import { baseMethod } from '../semantics/classes.ts';
import { isKit, isUntyped, spelledType } from '../semantics/types.ts';
import { isKitInstanceMethod } from '../program/core-facts.ts';
import { appModuleRegistrations, dynamicImportModule } from '../program/module-order.ts';
import { DATE_SETTER_KINDS } from '../semantics/apis/date.ts';
import { bigIntToStringCall } from '../semantics/apis/bigint.ts';

export const callsMethods = {
	/** How many parameters the called function declares (JavaScript ignores extra arguments). */
	arity(this: Translator, e: ts.CallExpression): number | undefined {
		const sig = this.checker.getResolvedSignature(e);
		const decl = sig?.getDeclaration();
		if (!decl || ts.isJSDocSignature(decl)) return undefined;
		if (decl.parameters.some((p) => p.dotDotDotToken)) return undefined;
		return decl.parameters.length;
	},

	/** `global`, as a declaration file declares it (`declare var global: typeof globalThis`): the global object, untyped. */
	isAmbientGlobal(this: Translator, e: ts.Node): boolean {
		if (!ts.isIdentifier(e) || e.text !== 'global') return this.isDomGlobal(e);
		const decl = this.resolve(e)?.declarations?.[0];
		return !!decl && decl.getSourceFile().isDeclarationFile;
	},

	/** A browser global only TypeScript's DOM library declares, or nothing does (`window`, `navigator`, `Blob`): the global object's property of that name, untyped. */
	isDomGlobal(this: Translator, e: ts.Node): boolean {
		if (this.library || !ts.isIdentifier(e) || (ts.isPropertyAccessExpression(e.parent) && e.parent.name === e) || ts.isTypeNode(e.parent)) return false;
		if (Object.hasOwn(LIB_FUNCTION_VALUES, e.text)) return false;
		const decls = this.resolve(e)?.declarations ?? [];
		// A plugin's name nothing declares here (`window` where its own build had the DOM's typings): the global object's, undefined.
		if (!decls.length) return this.pluginFiles.has(e.getSourceFile().fileName) && !isArguments(e, this.checker) && !['undefined', 'NaN', 'Infinity'].includes(e.text) && !this.native.globalNative(e.text);
		return isDomGlobalDeclaration(e.text, decls);
	},

	isGlobalThis(this: Translator, e: ts.Node): boolean {
		const sym = this.checker.getSymbolAtLocation(e);
		return !!sym && sym.name === 'globalThis' && !!(sym.flags & ts.SymbolFlags.ValueModule) && (sym.declarations ?? []).every((d) => d.getSourceFile().isDeclarationFile);
	},

	/** Reading the callable signal `callee` holds (`callee()`); `plain` wraps a read of its value that can't throw. */
	signalRead(this: Translator, callee: ts.Expression, plain = (code: string) => code): string {
		const own = ts.isPropertyAccessExpression(callee) && isSelf(callee.expression, this.subst) ? callee.name.text : undefined;
		if (own !== undefined && this.computed.has(own)) return `self.${ident(own)}`;
		// A signal its parent may not have set yet: the read throws the framework's error until it has. A linked one
		// rethrows what its computation threw.
		if (mayBeUnset(callee, this.checker, this.framework) || this.throwsInfo.linkedThrows(callee)) return this.marks.ownTried(`${own !== undefined && this.props.has(own) ? `self.${ident(own)}` : this.expr(callee)}.requiredValue()`);
		if (own !== undefined && (this.props.has(own) || this.signalFields.has(own))) return `self.${ident(own)}.value`;
		if (this.framework.signalKind(this.symbolName(callee)) === 'computed' && this.isSwiftComputedProperty(callee)) return this.expr(callee);
		return plain(`${this.expr(callee)}.value`);
	},

	call(this: Translator, e: ts.CallExpression): string {
		if (e.arguments.some(ts.isSpreadElement) && this.spreadBindings === null) {
			const bindings: { name: string; code: string; throws: boolean }[] = [];
			this.spreadBindings = bindings;
			let result: string;
			try {
				result = this.call(e);
			} finally {
				this.spreadBindings = null;
			}
			if (!bindings.length) return result;
			const ret = statementLevel(e) ? 'Void' : this.typeOf(e);
			const callThrows = this.throwsInfo.expr(e);
			const anyThrows = callThrows || bindings.some((b) => b.throws);
			const lets = bindings.map((b) => `let ${b.name} = ${b.throws ? 'try ' : ''}${b.code}`).join('; ');
			const body = ret === 'Void' ? `${callThrows ? 'try ' : ''}${result}` : `return ${callThrows ? 'try ' : ''}${result}`;
			const iife = anyThrows ? `({ () throws -> ${ret} in ${lets}; ${body} }())` : `({ ${lets}; ${body} }())`;
			return anyThrows ? this.marks.ownTried(iife) : iife;
		}
		if (ts.isPropertyAccessExpression(e.expression) && ['indexOf', 'lastIndexOf', 'includes', 'has', 'get', 'set', 'add', 'delete'].includes(e.expression.name.text) && e.arguments[0]) this.refuseUnheldIdentity(e.arguments[0]);
		const extended = this.extendCall(e);
		if (extended) return extended;
		const callee = e.expression;
		if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'interop' && callee.name.text === 'bufferFromData' && e.arguments.length >= 1) {
			return `interop.bufferFromData(${this.coerce(e.arguments[0], 'NSData?')})`;
		}
		if (ts.isElementAccessExpression(callee) && !e.arguments.length && ts.isPropertyAccessExpression(callee.argumentExpression) && callee.argumentExpression.expression.getText() === 'Symbol' && callee.argumentExpression.name.text === 'iterator' && /^JS(Array|Map|Set)</.test(this.typeOf(callee.expression).replace(/[?!]$/, ''))) {
			return `${RT.jsIterator}(${this.expr(callee.expression)})`;
		}
		// A method of an event's own object (`args.getX()` of a gesture's data), by name.
		if (ts.isPropertyAccessExpression(callee) && !this.library && this.core.eventMember(callee)) {
			const code = `${RT.jsCallMethod}(${this.expr(callee.expression)}, ${swiftString(callee.name.text)}${e.arguments.map((a) => `, ${this.coerce(a, 'Any?')}`).join('')})`;
			const t = this.typeOf(e);
			return t === 'Void' || isUntyped(spelledType(t)) ? code : this.fromAnyCode(code, t, true);
		}
		// `Cls.class()` of a class extending a native one: the class itself, which Swift names `Cls.self`.
		if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'class' && !e.arguments.length && (this.resolve(callee.expression)?.flags ?? 0) & ts.SymbolFlags.Class && this.native.extendsNative(this.checker.getDeclaredTypeOfSymbol(this.resolve(callee.expression)!))) {
			const cls = this.native.type(this.checker.getDeclaredTypeOfSymbol(this.resolve(callee.expression)!)) ?? this.expr(callee.expression);
			return cls.endsWith('.self') ? cls : `${cls}.self`;
		}
		// `o.hasOwnProperty(key)`, Object.prototype's: whether o has the key itself, whatever Swift type o is.
		if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'hasOwnProperty' && e.arguments.length === 1 && !this.isAny(callee.expression) && this.resolve(callee.name)?.declarations?.some((d) => /[\\/]lib\.[\w.]*\.d\.ts$/.test(d.getSourceFile().fileName))) {
			return `${RT.jsHasOwn}(${this.coerce(callee.expression, 'Any?')}, ${this.propertyKey(e.arguments[0])})`;
		}
		// Reading a callable signal (`count()`, an input, a computed field), including optional-chained `sig?.()`.
		const sigName = this.symbolName(callee) || (e.questionDotToken ? (this.checker.getNonNullableType(this.checker.getTypeAtLocation(callee)).getSymbol()?.name ?? '') : '');
		if (!e.arguments.length && callableSignal(this.framework.signalKind(sigName))) {
			if (e.questionDotToken) {
				const sigT = this.typeOf(callee).replace(/[?!]$/, '');
				return `(${this.expr(callee)} as ${optionalType(sigT)})?.value`;
			}
			return this.signalRead(callee, (code) => (this.nullSignalRead(e) ? this.marks.implicitOf(code) : code));
		}
		if (callee.kind === ts.SyntaxKind.SuperKeyword) throw this.error(e, 'super() outside the start of a constructor');
		// `super[prop.setNative]?.(value)`: the base's member under the key, called with this object as `this`.
		if (ts.isElementAccessExpression(callee) && (e.questionDotToken || !(this.setNativeOf(callee.argumentExpression) && this.keyedSetNative(callee.expression))) && this.superKeyedBase(callee)) {
			const read = this.superGet(callee, this.superKeyedBase(callee)!);
			const args = e.arguments.some(ts.isSpreadElement) ? `${this.packed(e.arguments, 'JSArray<Any?>', this.restSlot(e, 'Any?'))}.storage` : `[${e.arguments.map((a) => this.restArgument(e, a, 'Any?')).join(', ')}]`;
			const call = this.marks.tryCode(`${RT.jsCallValue}(${read}, this: self, optional: ${!!e.questionDotToken}, ${args})`);
			const t = this.typeOf(e);
			return t === 'Void' || isUntyped(spelledType(t)) ? call : this.fromAnyCode(call, t, true);
		}
		const dynImport = hookedDynamicImport(e, this.framework.hooks);
		if (dynImport) return dynImport;
		// `getWindow<UIWindow>?.()`: the type arguments are only TypeScript's, and a function declaration is always there.
		const declaredFunction = (x: ts.Expression) => ts.isIdentifier(x) && !!this.resolve(x)?.declarations?.some(ts.isFunctionDeclaration);
		if (ts.isExpressionWithTypeArguments(callee) && (!e.questionDotToken || declaredFunction(callee.expression))) return this.call(ts.factory.updateCallExpression(e, callee.expression, callee.typeArguments, e.arguments));
		// `obj.method?.(args)` / `obj[key]?.(args)` on an untyped, dynamic, or symbol-keyed receiver: preserve `this = obj` and return undefined when the member is absent.
		if (!this.library && e.questionDotToken && (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) && callee.expression.kind !== ts.SyntaxKind.SuperKeyword && !(ts.isPropertyAccessExpression(callee) && this.namespaceMember(callee)) && (this.isAny(callee.expression) || this.typeOf(callee.expression).replace(/[?!]$/, '') === 'JSObject' || /^JSRecord</.test(this.typeOf(callee.expression)) || (ts.isElementAccessExpression(callee) && this.typeOf(callee.argumentExpression).replace(/[?!]$/, '') === 'JSSymbol'))) {
			const o = this.fresh('__o');
			const key = ts.isPropertyAccessExpression(callee) ? swiftString(callee.name.text) : this.propertyKey(callee.argumentExpression);
			const recv = this.coerce(callee.expression, 'Any?');
			const args = e.arguments.some(ts.isSpreadElement) ? `${this.packed(e.arguments, 'JSArray<Any?>', this.restSlot(e, 'Any?'))}.storage` : `[${e.arguments.map((a) => this.restArgument(e, a, 'Any?')).join(', ')}]`;
			const optRecv = !!callee.questionDotToken || ts.isOptionalChain(callee);
			const get = optRecv ? `(${RT.jsIsNullish}(${o}) ? nil : try ${RT.jsGet}(${o}, ${key}))` : `try ${RT.jsGet}(${o}, ${key})`;
			const call = `${RT.jsCallValue}(${get}, this: ${o}, optional: true, ${args})`;
			const rawT = this.typeOf(e);
			const t = rawT === 'Void' ? 'Void' : ts.isOptionalChain(e) ? optionalType(rawT) : rawT;
			const body = `let ${o}: Any? = ${this.receiverThrows(callee.expression) ? 'try ' : ''}${recv}; `;
			if (t === 'Void' || statementLevel(e)) return `({ () throws -> Void in ${body}_ = try ${call} }())`;
			const value = `({ () throws -> Any? in ${body}return try ${call} }())`;
			return isUntyped(spelledType(t)) ? value : this.fromAnyCode(value, t, true);
		}
		if (e.questionDotToken && this.isAny(callee)) return `${RT.jsCallOptional}(${this.expr(callee)}${this.untypedArgs(e)})`;
		if (!e.questionDotToken && this.heldRead(callee) && this.isAny(callee)) {
			const t = this.typeOf(e),
				value = this.marks.tryCode(`${RT.jsCall}(${this.expr(callee)}${this.untypedArgs(e)})`);
			return t === 'Void' || isUntyped(spelledType(t)) || statementLevel(e) ? value : this.fromAnyCode(value, t, true);
		}
		if (ts.isPropertyAccessExpression(callee) && (this.declaredOnly(callee) || mergedInterfaceMemberOf(callee, this.checker))) {
			const o = this.fresh('__o'),
				key = swiftString(callee.name.text);
			const call = this.marks.tryCode(`${RT.jsCallMethod}(${[o, key, ...e.arguments.map((a) => this.restArgument(e, a, 'Any?'))].join(', ')})`);
			const receiver = this.coerce(callee.expression, 'Any?');
			const absent = [...(callee.questionDotToken ? [`${RT.jsIsNullish}(${o})`] : []), ...(e.questionDotToken ? [`${RT.jsIsNullish}(${RT.jsGet}(${o}, ${key}))`] : [])];
			const value = `({ () throws -> Any? in let ${o}: Any? = ${this.receiverThrows(callee.expression) ? 'try ' : ''}${receiver}; return ${absent.length ? `try ${absent.join(' || ')} ? nil : ` : ''}${call} }())`;
			const t = ts.isOptionalChain(e) ? optionalType(this.typeOf(e)) : this.typeOf(e);
			return t === 'Void' || isUntyped(spelledType(t)) || statementLevel(e) ? value : this.fromAnyCode(value, t, true);
		}
		// `obj.method?.(…)` on a method a declaration file or a class declares: the method is always there, so the call is a plain one.
		const declaredMethod = ts.isPropertyAccessExpression(callee) && this.resolve(callee.name)?.declarations?.some((d) => ((ts.isMethodDeclaration(d) || ts.isMethodSignature(d)) && d.getSourceFile().isDeclarationFile) || (ts.isMethodDeclaration(d) && ts.isClassLike(d.parent) && !d.questionToken));
		// A method an instance may be given a property in place of (`Object.defineProperty(this, 'm', …)`): the instance's, when it has one.
		if (ts.isPropertyAccessExpression(callee) && callee.expression.kind !== ts.SyntaxKind.SuperKeyword && !this.ownCalls.has(e) && this.isInstanceMethod(callee.name)) {
			// The receiver is read twice: anything but a variable, `this` or its fields (a call, a getter) is bound first.
			const fieldRead = (x: ts.Expression): boolean => x.kind === ts.SyntaxKind.ThisKeyword || (ts.isPropertyAccessExpression(x) && !x.questionDotToken && fieldRead(x.expression) && !this.isAny(x.expression) && this.looseReceiverKey(x.expression) === null && !!this.resolve(x.name)?.declarations?.length && !this.resolve(x.name)!.declarations!.some(ts.isAccessor));
			const recv = callee.expression;
			let bound = '';
			if (!ts.isIdentifier(recv) && !fieldRead(recv)) {
				const o = this.fresh('__o');
				bound = `let ${o}: ${this.optionalResult(recv) ? optionalType(this.typeOf(recv)) : this.typeOf(recv)} = ${this.marks.tryBefore(this.tryPrefix(recv), this.expr(recv))}; `;
				this.subst.set(recv, o);
			}
			const t = this.typeOf(e);
			const ret = t !== 'Void' && !isUntyped(spelledType(t)) && !isOptional(t) && this.givesUndefined(e) ? optionalType(t) : t;
			this.ownCalls.add(e);
			try {
				const own = this.fresh('__own');
				const args = e.arguments.some(ts.isSpreadElement) ? `${this.packed(e.arguments, 'JSArray<Any?>', this.restSlot(e, 'Any?'))}.storage` : `[${e.arguments.map((a) => this.restArgument(e, a, 'Any?')).join(', ')}]`;
				const ownCall = this.marks.tryCode(`${RT.jsCallValue}(${own}, this: ${this.coerce(callee.expression, 'Any?')}, optional: ${!!e.questionDotToken || !!callee.questionDotToken}, ${args})`);
				const holder = this.coerce(callee.expression, 'Any?');
				const read = this.marks.tryIf(this.receiverThrows(callee.expression), `${RT.jsOwnProperty}(${holder}, ${swiftString(callee.name.text)})`);
				const cond = `if let ${own} = ${read}${this.library ? '' : `, ${own} != nil`}`;
				if (t === 'Void') return `({ () throws -> Void in ${bound}${cond} { ${ownCall} } else { ${this.tryPrefix(e)}${this.call(e)} } }())`;
				return `({ () throws -> ${ret} in ${bound}${cond} { return ${isUntyped(spelledType(ret)) ? ownCall : this.fromAnyCode({ code: this.marks.leading(`(${ownCall})`, ownCall), throws: true, pure: false }, ret, true)} }; return ${this.tryPrefix(e)}${this.call(e)} }())`;
			} finally {
				this.ownCalls.delete(e);
				this.subst.delete(recv);
			}
		}
		// Optional method on a Swift protocol (`media.postPresets?.(post)`): the protocol declares a non-optional `func`
		// with a throwing default, so guard on `jsIsNullish(__o[jsKey: "m"])` and return an optional result.
		if (e.questionDotToken && ts.isPropertyAccessExpression(callee) && this.protocols.has(this.typeOf(callee.expression).replace(/[?!]$/, '')) && this.resolve(callee.name)?.declarations?.some((d) => ts.isMethodSignature(d) && !!d.questionToken)) {
			const o = this.fresh('__o');
			const recvType = this.typeOf(callee.expression);
			const recvBase = recvType.replace(/[?!]$/, '');
			const recvOpt = !!callee.questionDotToken || isOptional(recvType) || recvType.endsWith('!') || ts.isOptionalChain(callee.expression);
			const recvChecked = !recvOpt ? this.receiver(callee.expression, callee.name.text) : null;
			const recvExpr = recvChecked ? this.marks.tryBefore('try ', recvChecked) : this.marks.tryBefore(this.tryPrefix(callee.expression), this.expr(callee.expression));
			const rt = this.typeOf(e);
			const call = `${this.tryPrefix(e)}${o}.${ident(callee.name.text)}(${this.args(e, this.arity(e)).join(', ')})`;
			const check = `${RT.jsIsNullish}(${o}[jsKey: ${swiftString(callee.name.text)}])`;
			const throwsArrow = this.throwsInfo.expr(e) || !!recvChecked ? 'throws ' : '';
			if (rt === 'Void') {
				return recvOpt
					? `({ () ${throwsArrow}-> Void in guard let ${o} = ${recvExpr} else { return }; if !${check} { ${call} } }())`
					: `({ () ${throwsArrow}-> Void in let ${o}: ${recvBase} = ${recvExpr}; if !${check} { ${call} } }())`;
			}
			const optRet = isUntyped(spelledType(rt)) ? 'Any?' : optionalType(rt);
			const body = recvOpt
				? `guard let ${o} = ${recvExpr} else { return nil }; return ${check} ? nil : ${call}`
				: `let ${o}: ${recvBase} = ${recvExpr}; return ${check} ? nil : ${call}`;
			const code = `({ () ${throwsArrow}-> ${optRet} in ${body} }())`;
			return !rt.endsWith('?') && !isUntyped(spelledType(rt)) && !ts.isExpressionStatement(e.parent) && !this.rawOptional.has(e) ? this.undefinedAs(code, rt) : code;
		}
		// `callback?.(x)` of a parameter or property declared present: Swift has it as non-optional, and the call is a plain one.
		if (e.questionDotToken && !this.isPresentCallable(callee) && !isKitInstanceMethod(this.core, callee) && !declaredMethod && !declaredFunction(callee)) {
			// A field narrowed to a function already reads unwrapped. When the callee is an open optional chain (`a?.fn`),
			// parenthesize it before `?(...)` so Swift lifts a non-optional member closure to Optional rather than applying
			// optional chaining directly to the non-optional member.
			const fn = this.expr(callee);
			const optFn = openSwiftChain(fn) ? this.marks.parens(fn) : fn;
			const code = fn.endsWith('!') ? `${fn}(${this.args(e).join(', ')})` : `${optFn}?(${this.args(e).join(', ')})`;
			const rt = this.typeOf(e);
			return !fn.endsWith('!') && !rt.endsWith('?') && !isUntyped(spelledType(rt)) && rt !== 'Void' && !ts.isExpressionStatement(e.parent) && !this.rawOptional.has(e) ? this.undefinedAs(this.marks.parens(code), rt) : code;
		}
		// The module registry, where modules only `await import(…)` reaches run when imported: each module's exports read when
		// they are first loaded, the module run first.
		const registered = this.moduleKey ? appModuleRegistrations(callee, e.arguments[0], this.checker) : null;
		if (registered) {
			return `({ ${registered.map(({ prop, key, file }) => `AppModules.register(file: ${swiftString(key)}) { ${file ? `AppModules.runImport(${swiftString(this.moduleKey!(file))}); ` : ''}return ${ts.isObjectLiteralExpression(prop.initializer) ? this.dynamicObject(prop.initializer) : this.stored(prop.initializer, prop, 'Any?')} }`).join('; ')} }())`;
		}
		if (ts.isIdentifier(callee)) return this.globalCall(callee, e);
		const nsMember = ts.isPropertyAccessExpression(callee) ? this.namespaceMember(callee) : null;
		if (nsMember) {
			if (this.isAny(callee) || isUntyped(spelledType(this.typeOf(callee)))) {
				const code = `${RT.jsCall}(${this.narrowed(callee, nsMember)}${this.untypedArgs(e)})`;
				const t = this.typeOf(e);
				return isUntyped(spelledType(t)) || t === 'Void' ? code : this.fromAnyCode(code, t, true);
			}
			const declared = this.checker.getResolvedSignature(e)?.getDeclaration();
			const isFunctionValue = !declared || ts.isJSDocSignature(declared) || !('body' in declared && declared.body) || ts.isArrowFunction(declared) || ts.isFunctionExpression(declared);
			const value = this.narrowed(callee, nsMember);
			const resolvedDecl = this.resolve((callee as ts.PropertyAccessExpression).name)?.valueDeclaration;
			const pluginOptFn = !!resolvedDecl && ts.isVariableDeclaration(resolvedDecl) && this.pluginFiles.has(resolvedDecl.getSourceFile().fileName) && !!functionParts(this.typeOf(callee).replace(/^\((.*)\)[?!]$/, '$1'));
			const call = `${this.heldFunctionCall(e) || pluginOptFn ? `${RT.jsCallable}(${value}, ${swiftString(callee.getText().replace(/\s+/g, ' '))})` : value}(${this.args(e, isFunctionValue ? undefined : this.arity(e)).join(', ')})`;
			const impl = declared && ts.isFunctionDeclaration(declared) ? implementationOf(declared) : null;
			const rt = this.typeOf(e);
			const calleeRet = functionParts(this.typeOf(callee).replace(/^\((.*)\)[?!]$/, '$1'))?.result;
			if (((impl && isUntyped(spelledType(this.returnTypeOf(impl)))) || (calleeRet && isUntyped(spelledType(calleeRet)))) && rt !== 'Void' && !isUntyped(spelledType(rt))) return this.fromAnyCode(call, rt, true);
			return call;
		}
		const intl = intlConstructor(callee, this.checker);
		if (intl) return `JS${intl}(${e.arguments.map((a) => this.restArgument(e, a, 'Any?')).join(', ')})`;
		this.refuseIntlMember(callee);
		if (isObjectToStringCall(callee, this.checker)) return `${RT.jsObjectToString}(${e.arguments[0] ? this.coerce(e.arguments[0], 'Any?') : 'nil'})`;
		// A callback passed as a prop (`onTap: () => void`).
		if (ts.isPropertyAccessExpression(callee) && isSelf(callee.expression, this.subst) && this.props.has(callee.name.text)) {
			const unwrap = this.declaredTypeOf(callee)?.endsWith('?') ? '!' : '';
			return `self.${ident(callee.name.text)}.value${unwrap}(${this.args(e, this.arity(e)).join(', ')})`;
		}
		if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'then' && ts.isCallExpression(callee.expression) && ts.isIdentifier(callee.expression.expression) && callee.expression.expression.text === '$showModal') {
			return this.showModal(callee.expression, e.arguments[0]);
		}
		if (ts.isPropertyAccessExpression(callee)) {
			const method = callee.name.text;
			const target = callee.expression;
			const owner = this.symbolName(target);
			const kind = this.framework.signalKind(owner);
			const signalValue = () => this.typeOf(target).replace(/^Signal<(.*)>$/, '$1');
			const throwingWrite = kind === 'writable' && this.throwsInfo.signalWriteThrows(e);
			if (throwingWrite && method === 'set') return this.marks.tryIf(true, `${this.expr(target)}.setThrowing(${this.signalWrite(target, e.arguments[0], signalValue(), true, e)})`);
			if ((throwingWrite || ((kind === 'model' || kind === 'input') && mayBeUnset(target, this.checker, this.framework)) || (kind === 'writable' && this.throwsInfo.linkedThrows(target))) && method === 'update') return this.marks.tryIf(true, `${this.expr(target)}.updateThrowing(${this.closure(e.arguments[0] as ts.ArrowFunction)})`);
			if ((kind === 'store' || kind === 'writable') && method === 'set') return this.marks.assignedCode(`${this.expr(target)}.value`, this.signalWrite(target, e.arguments[0], signalValue(), true, e), this.receiverThrows(target));
			// A prop (`this.x`) reads as its value: the signal itself is the field.
			if (kind === 'input' && method === '$assign') return this.marks.assignedCode(`${ts.isPropertyAccessExpression(target) && isSelf(target.expression, this.subst) && this.props.has(target.name.text) ? `self.${ident(target.name.text)}` : this.expr(target)}.value`, this.signalWrite(target, e.arguments[0], signalValue(), true, e), this.receiverThrows(target));
			if ((kind === 'store' || kind === 'writable') && method === 'update') return `${this.expr(target)}.update(${this.closure(e.arguments[0] as ts.ArrowFunction)})`;
			if (kind === 'writable' && method === '$write') {
				// A setter: a function updates, anything else is the new value.
				const a = e.arguments[0];
				if (ts.isArrowFunction(a) || ts.isFunctionExpression(a)) return `${this.expr(target)}.update(${this.closure(a)})`;
				return this.marks.assignedCode(`${this.expr(target)}.value`, this.coerce(a, signalValue()), this.receiverThrows(target));
			}
			const hooked = this.framework.hooks.methodCall?.(this, owner, method, e);
			if (hooked !== undefined) return hooked;
			if ((kind === 'writable' || kind === 'computed') && method === 'asReadonly') return this.expr(target);
			const libGlobal = libGlobalName(this, target) ?? (['Math', 'JSON'].includes(this.symbolName(target)) && this.checker.getTypeAtLocation(target).getSymbol()?.declarations?.every(isLibDeclaration) ? this.symbolName(target) : null);
			// `await import('./x')`, which the build reads as `Promise.resolve({ a: __import0_a })`: the module runs first, if it has not.
			const imported = this.moduleKey && libGlobal === 'Promise' && method === 'resolve' ? dynamicImportModule(e.arguments[0], this.checker) : null;
			if (imported) {
				const resolved = this.staticCall(libGlobal!, method, e);
				return `AppModules.runImport(${swiftString(this.moduleKey!(imported))}) { ${resolved} }`;
			}
			if (libGlobal) return this.staticCall(libGlobal, method, e);
			// `Cls.class()`: the class itself.
			if (method === 'class' && !e.arguments.length && this.resolve(target)?.flags! & ts.SymbolFlags.Class && this.resolve(callee.name)?.declarations?.every((d) => d.getSourceFile().isDeclarationFile)) {
				const cls = this.native.type(this.checker.getDeclaredTypeOfSymbol(this.resolve(target)!)) ?? this.expr(target);
				return `${cls.replace(/\.self$/, '')}.self`;
			}
			// A native enum's value is a number to script: its raw value's digits.
			if (method === 'toString' && !e.arguments.length && this.native.isEnumType(this.typeOf(target).replace(/[?!]$/, ''))) return `String(${this.expr(target)}${/[?!]$/.test(this.typeOf(target)) ? '!' : ''}.rawValue)`;
			// `String.fromCharCode.apply(_, codes)`, `Math.max.apply(_, xs)`: the library function of the list's elements.
			if (method === 'apply' && e.arguments.length === 2 && this.pure(e.arguments[0]) && ts.isPropertyAccessExpression(target) && ts.isIdentifier(target.expression) && isLibGlobal(this, target.expression)) {
				const listed = LIST_APPLIED[`${target.expression.text}.${target.name.text}`];
				if (listed) return `${listed}(${this.coerce(e.arguments[1], 'Any?')})`;
			}
			const prototypeCall = method === 'call' ? this.native.prototypeCall(e) : null;
			if (prototypeCall) return prototypeCall;
			this.refuseCallReceiver(e);
			const builtin = method === 'call' || method === 'apply' ? this.builtinPrototypeCall(method, target, e) : null;
			if (builtin) return builtin;
			if (['call', 'apply', 'bind'].includes(method) && isLibDeclaration(this.checker.getResolvedSignature(e)?.getDeclaration()) && (functionParts(unwrapFunction(this.typeOf(target))) || (ts.isPropertyAccessExpression(target) && target.expression.getText() === 'Function.prototype' && ['call', 'apply', 'bind'].includes(target.name.text)))) return this.functionMethod(method, target, e);
			if ((method === 'call' || method === 'apply') && this.programPrototypeMethod(target) && isLibDeclaration(this.checker.getResolvedSignature(e)?.getDeclaration())) return this.functionMethod(method, target, e);
			const required = this.library ? null : this.core.requiredModuleCall(e);
			if (required) return required;
			// `handler.toString()` of a typed function value: the text script gives a function the runtime holds.
			if (method === 'toString' && !e.arguments.length && functionParts(this.typeOf(target).replace(/^\((.*)\)[?!]$/, '$1'))) return `${RT.jsToString}(${this.coerce(target, 'Any?')})`;
			// `error.toString()` of an error the program doesn't declare a toString for: Error.prototype.toString, "name: message".
			if (method === 'toString' && !e.arguments.length && !e.questionDotToken && this.isErrorObject(target)) return `${RT.jsToString}(${this.coerce(target, 'Any?')})`;
			if (method === 'toString' && !e.arguments.length && !e.questionDotToken && this.protocols.has(this.typeOf(target).replace(/[?!]$/, '')) && isLibDeclaration(this.checker.getResolvedSignature(e)?.getDeclaration())) return `${RT.jsToString}(${this.coerce(target, 'Any?')})`;
			if (method === 'toString' && !e.arguments.length && !e.questionDotToken && this.typeOf(target) === 'String') return this.expr(target);
			const core = this.untypedThis.has(target) ? null : (this.core.call(e) ?? this.native.call(e));
			if (core) return core;
			// A member holding an untyped value (`closedCallback: Function`) or monkey-patched prototype method in a plugin, called with the object as `this`.
			if ((this.library || this.pluginFiles.has(e.getSourceFile()?.fileName ?? this.currentFile ?? '')) && !e.questionDotToken && !this.isAny(target) && this.isAny(callee) && !this.resolve(callee.name)?.declarations?.some((d) => ts.isMethodDeclaration(d) || ts.isMethodSignature(d))) {
				const recvRaw = this.coerce(target, 'Any?');
				const recv = ts.isIdentifier(target) && !!(this.resolve(target)?.flags! & ts.SymbolFlags.Class) && !recvRaw.endsWith('.self') ? `${recvRaw}.self` : recvRaw;
				const call = `${callee.questionDotToken ? RT.jsCallMethodIfPresent : RT.jsCallMethod}(${recv}, ${swiftString(method)}${this.untypedArgs(e)})`;
				const rt = this.typeOf(e);
				return isUntyped(spelledType(rt)) || rt === 'Void' ? call : this.fromAny(call, rt);
			}
			if (this.isAny(target)) {
				const opt = !!callee.questionDotToken || ts.isOptionalChain(callee);
				const recvRaw = this.expr(target);
				const recv = ts.isIdentifier(target) && !!(this.resolve(target)?.flags! & ts.SymbolFlags.Class) && !recvRaw.endsWith('.self') ? `${recvRaw}.self` : recvRaw;
				const code = `${opt ? RT.jsCallMethodIfPresent : RT.jsCallMethod}(${recv}, ${swiftString(method)}${this.untypedArgs(e)})`;
				// An untyped receiver of a typed interface (`value: IColor` with no protocol): the result as the interface types it.
				const t = this.typeOf(e);
				if (isUntyped(spelledType(t)) || t === 'Void' || this.rawOptional.has(e)) return code;
				return opt ? this.undefinedAs(this.fromAny(code, optionalType(t)), t) : this.untypedResult(e, code, t);
			}
			// A field holding a function untyped (`private _resolve;`): called with the object as `this`.
			const field = this.resolve(callee.name)?.valueDeclaration;
			if (this.isAny(callee) && field && (ts.isPropertyDeclaration(field) || ts.isPropertySignature(field) || (ts.isMethodSignature(field) && !isLibDeclaration(field)) || ts.isParameter(field))) {
				const args = e.arguments.some(ts.isSpreadElement) ? `${this.packed(e.arguments, 'JSArray<Any?>', this.restSlot(e, 'Any?'))}.storage` : `[${e.arguments.map((a) => this.restArgument(e, a, 'Any?')).join(', ')}]`;
				const code = `${RT.jsCallValue}(${this.expr(callee)}, this: ${this.coerce(target, 'Any?')}, optional: ${!!e.questionDotToken}, ${args})`;
				const t = this.typeOf(e);
				return isUntyped(spelledType(t)) || t === 'Void' ? code : this.fromAnyCode(code, t, true);
			}
			// A namespace's const holding a function untyped, reached through an alias of the namespace.
			if (this.isAny(callee) && field && ts.isVariableDeclaration(field) && ts.isModuleBlock(field.parent.parent.parent)) {
				const code = `${RT.jsCall}(${this.expr(callee)}${this.untypedArgs(e)})`;
				const t = this.typeOf(e);
				return isUntyped(spelledType(t)) || t === 'Void' ? code : this.fromAnyCode(code, t, true);
			}
			const t = this.typeOf(target).replace(/\?$/, '');
			if (t === 'Never') {
				const code = `${callee.questionDotToken ? RT.jsCallMethodIfPresent : RT.jsCallMethod}(${this.coerce(target, 'Any?')}, ${swiftString(method)}${this.untypedArgs(e)})`;
				const rt = this.typeOf(e);
				return isUntyped(spelledType(rt)) || rt === 'Void' ? code : this.fromAnyCode(code, rt, true);
			}
			// `xs?.find(…)` on a value Swift holds as present (a lenient array that starts empty): a plain call.
			const receiverType = this.typeOf(target);
			// A call continuing an optional chain (`xs?.map(f).join(',')`) is part of the chain: within Swift's own chain it
			// continues it, and after a chain the translation wrapped (`jsSplit(s?.…)`) it chains on the optional made.
			const openChain = ts.isOptionalChain(target) && openSwiftChain(this.expr(target));
			const continued = !callee.questionDotToken && ts.isOptionalChain(target) && (receiverType.endsWith('?') || this.implicitChain(target) || openChain) ? (openChain && !(ts.isPropertyAccessExpression(target) && this.continuesOptional(target)) ? '' : '?') : null;
			// A receiver the translation already unwrapped where it reads the member (`jsUnwrap(m.get(k), "bind")`) needs no other.
			const unwrapped = this.looseReceiverKey(target) !== null;
			const openChainCall = openChain && ts.isCallExpression(target) && ts.isOptionalChain(target) && !(this.calledType(target) ?? '').endsWith('?');
			const q = continued ?? (callee.questionDotToken ? ((openChain && !receiverType.endsWith('?')) || openChainCall ? '' : this.optionalCallHead(target) || (ts.isCallExpression(target) && !this.presentChainCall(target) && !!this.maybeUndefined(target)) ? '?' : '') : !unwrapped && (receiverType.endsWith('?') || (ts.isCallExpression(target) && !ts.isOptionalChain(target) && !this.looseObjectRead(target) && this.maybeUndefined(target))) ? '!' : '');
			if (method === 'fill' && this.isArrayConstruction(target) && target.arguments?.length === 1 && e.arguments.length === 1) {
				// `new Array(n).fill(v)` or `Array(n).fill(v)`: n copies of v, typed as the array is declared (`const widths: number[] = …`).
				const context = this.checker.getContextualType(e);
				const declared = context ? this.type(context, e).replace(/[?!]$/, '') : null;
				const at = (t === 'JSArray<Any?>' && declared?.startsWith('JSArray<') ? declared : t).replace(/[?!]$/, '');
				const fillEl = at.replace(/^JSArray<(.*)>$/, '$1');
				const fillVal = fillEl === 'Double' ? this.toNumber(e.arguments[0]) : this.coerce(e.arguments[0], fillEl);
				return `${at}(Array(repeating: ${fillVal}, count: ${this.arrayLength(target.arguments[0])}))`;
			}
			if (method === 'join' && isTypedArrayType(t) && !q && e.arguments.length === 1 && !ts.isSpreadElement(e.arguments[0])) return `${this.expr(target)}.join(${this.joinSeparator(e.arguments[0])})`;
			const typedThisArg = isTypedArrayType(t) ? this.typedArrayThisArgCall(e) : null;
			if (typedThisArg) return this.ignoringThisArg(e, target, () => this.call(typedThisArg));
			if (isTypedArrayType(t) && (method === 'reduce' || method === 'reduceRight') && e.arguments.length >= 1) {
				const callback = e.arguments[0];
				const init = e.arguments[1];
				if (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) {
					const el = t.startsWith('JSBig') ? 'JSBigInt' : 'Double';
					const acc = init ? this.typeOf(e) : el;
					const hasReturnExpr = (node: ts.Node): boolean => {
						if (ts.isReturnStatement(node)) return !!node.expression;
						if (ts.isFunctionLike(node) && node !== callback) return false;
						return !!ts.forEachChild(node, hasReturnExpr);
					};
					const voidLiteral = !isUntyped(spelledType(acc)) && (this.returnTypeOf(callback) === 'Void' || (ts.isBlock(callback.body) && !hasReturnExpr(callback.body)));
					const shortLiteral = callback.parameters.length < 2;
					if (voidLiteral || shortLiteral) {
						const throwing = this.throwsInfo.fn(callback);
						const slotTypes = [acc, el, 'Double', t];
						const argNames = ['__a', '__e', '__i', '__r'];
						const paramCount = Math.max(2, callback.parameters.length);
						const declParams = slotTypes.slice(0, paramCount).map((st, idx) => `${argNames[idx]}: ${st}`).join(', ');
						const callArgs = callback.parameters.map((p, idx) => this.convert(argNames[idx], slotTypes[idx], this.paramType(p).replace(/!$/, ''))).join(', ');
						const closureCode = this.closure(callback);
						const call = this.marks.tryIf(throwing, `(${closureCode})(${callArgs})`);
						const retType = /\)\s*(?:throws\s*)?->\s*([^\s{]+)\s+in\b/.exec(closureCode)?.[1] ?? this.returnTypeOf(callback);
						const voidRet = isOptional(acc) ? 'return nil' : acc === 'Double' ? 'return Double.nan' : acc === 'String' ? 'return "undefined"' : acc === 'Bool' ? 'return false' : `throw JSException(JSTypeError("Cannot convert undefined to ${acc}"))`;
						const body = voidLiteral
							? `${call}; ${voidRet}`
							: retType === acc
								? `return ${call}`
								: retType === optionalType(acc)
									? `return ${this.undefinedAs(call, acc)}`
									: `return ${this.convert(call, retType, acc)}`;
						const bodyThrows = throwing || /\b(try|throw)\b/.test(body);
						const fnCode = `{ (${declParams}) ${bodyThrows ? 'throws ' : ''}-> ${acc} in ${body} }`;
						return init ? `${this.expr(target)}${q}.${method}(${fnCode}, ${this.coerce(init, acc)})` : `${this.expr(target)}${q}.${method}(${fnCode})`;
					}
				}
			}
			if (isKit(spelledType(t), 'JSArray')) {
				// `observers?.find(…)` on an array TypeScript types as present, which lenient code may hold as undefined: cast to optional, valid either way.
				const checked = !callee.questionDotToken && !ts.isOptionalChain(callee) ? this.receiver(target, method) : null;
				if (checked) return this.arrayMethod(method, target, e, '', this.marks.ownTried(checked));
				const asserted = callee.questionDotToken ? null : assertedReceiverCell(this.receivers, target, method);
				if (asserted?.cell === 'present') return this.arrayMethod(method, target, e, q, this.marks.ownTried(this.receiverCode(asserted, method)!));
				if (!callee.questionDotToken || q || !this.lenient) return this.arrayMethod(method, target, e, q);
				const x = this.expr(target);
				const code = this.arrayMethod(method, target, e, '', this.marks.leading(`(${x} as ${optionalType(receiverType)})?`, x));
				const rt = this.typeOf(e);
				return rt.endsWith('?') || isUntyped(spelledType(rt)) || rt === 'Void' || ts.isExpressionStatement(e.parent) || comparedToNullish(e) || this.rawOptional.has(e) ? code : this.undefinedAs(this.marks.parens(code), rt);
			}
			if (t === 'JSMatch' && method !== 'toString') {
				this.subst.set(target, `${this.expr(target)}${q}.${this.matchElement(target, method) === 'String' ? 'jsStrings' : 'values'}`);
				try {
					return this.arrayMethod(method, target, e, '');
				} finally {
					this.subst.delete(target);
				}
			}
			if (t.startsWith('(') && this.checker.isTupleType(this.checker.getTypeAtLocation(target))) {
				// A tuple used as an array: its elements as one.
				const n = this.checker.getTypeArguments(this.checker.getTypeAtLocation(target) as ts.TypeReference).length;
				const el = this.typeOf(target).slice(1, -1).split(', ');
				const element = el.every((x) => x === el[0]) ? el[0] : 'Any?';
				const tmp = this.fresh('__tuple');
				const value = this.expr(target),
					valueTry = this.tryPrefix(target);
				this.subst.set(target, `JSArray<${element}>([${Array.from({ length: n }, (_, k) => `${tmp}.${k}`).join(', ')}])`);
				try {
					const tr = this.tryPrefix(e);
					return `{ () ${tr || valueTry ? 'throws ' : ''}-> ${this.typeOf(e)} in let ${tmp}: ${t} = ${valueTry}${value}; return ${tr}${this.arrayMethod(method, target, e, '')} }()`;
				} finally {
					this.subst.delete(target);
				}
			}
			if (t === 'Bool' && method === 'toString' && !e.arguments.length) return `(${this.expr(target)}${q || this.typeOf(target).endsWith('?') ? ' == true' : ''} ? "true" : "false")`;
			// `n?.toString()`, `s?.trim().split(',')`: the method on the value when there is one.
			if ((t === 'String' || t === 'Double') && (callee.questionDotToken || continued !== null || ts.isOptionalChain(target)) && (this.typeOf(target).endsWith('?') || !!this.declaredTypeOf(target)?.endsWith('?') || ts.isOptionalChain(target))) {
				const recv = this.expr(target);
				const v = this.fresh('__v');
				this.subst.set(target, v);
				try {
					const body = t === 'String' ? this.stringMethod(method, target, e) : this.numberMethod(method, target, e);
					const bodyThrows = e.arguments.some((a) => this.throwsInfo.expr(a)) || /\btry\s/.test(body);
					return `${bodyThrows ? 'try ' : ''}(${recv} as ${t}?).map { (${v}: ${t}) ${bodyThrows ? 'throws ' : ''}in ${bodyThrows && !/^\s*try\s/.test(body) ? `try ${body}` : body} }`;
				} finally {
					this.subst.delete(target);
				}
			}
			const missing = (t === 'String' || t === 'Double') && !callee.questionDotToken && !this.subst.has(target) ? this.receiver(target, method) : null;
			if (missing) {
				this.subst.set(target, missing);
				try {
					return t === 'String' ? this.stringMethod(method, target, e) : this.numberMethod(method, target, e);
				} finally {
					this.subst.delete(target);
				}
			}
			// `s.slice(…)` of null or undefined throws, as unwrapping traps; only a chain reads undefined.
			if ((t === 'String' || t === 'Double') && (this.typeOf(target).endsWith('?') || this.optionalResult(target)) && !ts.isOptionalChain(e)) {
				this.subst.set(target, this.unsetGroupReceiver(target) ? this.expr(target) : this.marks.unwrappedCode(this.expr(target)));
				try {
					return t === 'String' ? this.stringMethod(method, target, e) : this.numberMethod(method, target, e);
				} finally {
					this.subst.delete(target);
				}
			}
			if (t === 'String') return this.stringMethod(method, target, e);
			if (t === 'Double') return this.numberMethod(method, target, e);
			if (t === 'JSBigInt' && method === 'toString') return bigIntToStringCall(this, `${this.expr(target)}${q}`, e.arguments[0], { literalBase: digitsLiteral(e.arguments[0], 2, 36, null), nullVal: '0', undefVal: 'nil', coalesce: '??', radixLabel: 'radix: ' });
			if (t === 'JSBigInt' && method === 'toLocaleString') return `${RT.jsBigIntToLocaleString}(${[this.expr(target), ...e.arguments.map((x) => this.restArgument(e, x, 'Any?'))].join(', ')})`;
			if (isKit(spelledType(t), 'JSPromise')) return this.promiseMethod(method, target, e);
			if (!this.library && isLibPromiseMethodCall(e, method, this.checker)) {
				return this.marks.tryCode(`${this.expr(target)}${q}.${ident(method)}(${this.args(e, this.arity(e)).join(', ')})`);
			}
			if (/^JS(Iterator|Generator)</.test(t) && ['next', 'return', 'throw'].includes(method)) {
				return `${this.expr(target)}${q}.js${method[0].toUpperCase()}${method.slice(1)}Result(${e.arguments[0] ? this.coerce(e.arguments[0], 'Any?') : method === 'throw' ? 'nil' : ''})`;
			}
			if (/^JS(AsyncIterator|AsyncGenerator)</.test(t) && ['next', 'return', 'throw'].includes(method)) {
				return `${this.expr(target)}${q}.${ident(method)}(${e.arguments[0] ? this.coerce(e.arguments[0], 'Any?') : method === 'throw' ? 'nil' : ''})`;
			}
			if (isKit(spelledType(t), 'JSMap') || isKit(spelledType(t), 'JSSet')) {
				// `seen?.has(x)` on a value TypeScript types as present: cast to optional, valid whether Swift holds it as present or implicitly unwrapped.
				if (!callee.questionDotToken || q) return this.collectionMethod(method, target, e, q);
				const code = this.collectionMethod(method, target, e, '', `(${this.expr(target)} as ${optionalType(receiverType)})?`);
				const rt = this.typeOf(e);
				return rt.endsWith('?') || isUntyped(spelledType(rt)) || rt === 'Void' || ts.isExpressionStatement(e.parent) || comparedToNullish(e) || this.rawOptional.has(e) ? code : this.undefinedAs(this.marks.parens(code), rt);
			}
			const dateSetter = t === 'JSDate' ? DATE_SETTER_KINDS.get(method) : undefined;
			if (dateSetter && e.arguments.some((a) => this.typeOf(a) !== 'Double')) {
				const [utc, kind] = dateSetter;
				const maxArgs = kind === 3 ? 4 : kind === 0 || kind === 4 ? 3 : kind === 1 || kind === 5 ? 2 : 1;
				if (e.arguments.length > 0 && e.arguments.length <= maxArgs && e.arguments.every((a) => /^Double[?!]?$/.test(this.typeOf(a)))) {
					const nums = e.arguments.map((a) => (this.typeOf(a) === 'Double' ? this.expr(a) : `(${this.expr(a)} ?? .nan)`));
					return `${this.expr(target)}${q}.${ident(method)}(${nums.join(', ')})`;
				}
				return this.marks.tryCode(`${this.expr(target)}${q}.setFieldsAny(utc: ${utc}, kind: ${kind}, [${e.arguments.map((a) => this.coerce(a, 'Any?')).join(', ')}])`);
			}
			if (t === 'JSObject') {
				const code = `${RT.jsCallMethod}(${this.expr(target)}, ${swiftString(method)}${this.untypedArgs(e)})`;
				const rt = this.typeOf(e);
				return isUntyped(spelledType(rt)) || rt === 'Void' ? code : this.fromAnyCode(code, rt, true);
			}
			// `this.method.bind(this)`: the method, which Swift binds to its object already.
			if (method === 'bind' && e.arguments.length === 1 && e.arguments[0].kind === ts.SyntaxKind.ThisKeyword && ts.isPropertyAccessExpression(target) && target.expression.kind === ts.SyntaxKind.ThisKeyword) {
				return this.expr(target);
			}
			// A property holding an optional function, called (`this.onDone(x)` after a check TypeScript does not keep).
			const held = this.checker.getSymbolAtLocation(callee.name)?.valueDeclaration;
			const declaredCallee = this.declaredTypeOf(callee) ?? this.typeOf(callee);
			const declaredOptFn = isOptional(declaredCallee) || (this.lenient && this.lenientRef(declaredCallee) !== declaredCallee);
			const optionalFn = (!!held && (ts.isPropertyDeclaration(held) || ts.isPropertySignature(held) || ts.isPropertyAssignment(held) || ts.isShorthandPropertyAssignment(held) || ts.isGetAccessorDeclaration(held) || (ts.isParameter(held) && !!ts.getModifiers(held)?.length)) && declaredOptFn && hasTopLevelArrow(declaredCallee.replace(/^\((.*)\)\?$/, '$1'))) || (isOptional(this.typeOf(callee)) && hasTopLevelArrow(this.typeOf(callee).replace(/^\((.*)\)\?$/, '$1')));
			const checked = !callee.questionDotToken ? this.receiver(target, method) : null;
			// `x?.method()` on a value Swift has as non-optional: cast to optional, valid for an implicitly unwrapped one too.
			const tt = this.typeOf(target);
			if (callee.questionDotToken && !tt.endsWith('?') && !tt.endsWith('!') && !hasTopLevelArrow(tt) && !ts.isOptionalChain(target) && !(ts.isCallExpression(target) && this.maybeUndefined(target))) {
				const asserted = this.assertedUntyped(target);
				const x = asserted ? '' : this.expr(target);
				const recv = asserted ? this.assertedOptional(asserted) : this.marks.leading(`(${x} as ${optionalType(tt)})`, x);
				const code = this.marks.leading(`${recv}?.${ident(method)}${optionalFn ? '!' : ''}(${this.args(e, this.arity(e)).join(', ')})`, recv);
				const rt = this.typeOf(e);
				return rt.endsWith('?') || isUntyped(spelledType(rt)) || rt === 'Void' || ts.isExpressionStatement(e.parent) || this.rawOptional.has(e) ? code : this.undefinedAs(this.marks.parens(code), rt);
			}
			if (nullishField(this, callee) && !callee.questionDotToken) {
				const fn = e.questionDotToken ? `${this.nullishCode(callee)}.optional?` : this.marks.ownTried(`${this.nullishCode(callee)}.present(${swiftString(method)})`);
				return `${fn}(${this.args(e, this.arity(e)).join(', ')})`;
			}
			// A method Optional also declares (`series.map(f)`), on a value held implicitly unwrapped: the class's, not Optional's.
			const own = !this.library && !checked && !q && ['map', 'flatMap'].includes(method) && /^[\w.]+(<.*>)?$/.test(tt) ? `(${this.expr(target)} as ${tt})` : null;
			const targetBase = tt.replace(/[?!]$/, '');
			const untypedRecv = this.emitUntypedReceiverCast(target, targetBase, method, {
				optional: !!callee.questionDotToken,
				checked: !!checked,
				trailingQuestion: true,
			});
			const recv = untypedRecv ?? checked ?? own ?? this.expr(target);
			const member = `${recv}${(untypedRecv ?? checked ?? own) ? '' : q}.${ident(method)}`;
			const decl = this.checker.getResolvedSignature(e)?.getDeclaration();
			// In Swift, `Cls.m(self)` on a class that also has an instance method `m()` resolves to the curried instance method `(Cls) -> () -> Void` instead of `class func m(_:)`.
			const staticCollidesInstance =
				!!decl &&
				ts.isMethodDeclaration(decl) &&
				isStatic(decl) &&
				ts.isClassLike(decl.parent) &&
				e.arguments.length === 1 &&
				decl.parent.members.some((m) => !isStatic(m) && ts.isMethodDeclaration(m) && m.name?.getText() === method);
			const callTarget = staticCollidesInstance
				? (() => {
						const sig = this.emittedSignature(decl as ts.MethodDeclaration);
						const fnT = `(${sig.params.map((p) => p.type).join(', ')}) ${this.throwsInfo.fn(decl as ts.MethodDeclaration) ? 'throws ' : ''}-> ${sig.ret}`;
						return `(${member} as ${fnT})`;
					})()
				: this.heldFunctionCall(e) || (!q && optionalFn)
					? `${RT.jsCallable}(${member}, ${swiftString(callee.getText().replace(/\s+/g, ' '))})`
					: member;
			const plain = this.marks.leading(`${callTarget}(${this.args(e, this.arity(e)).join(', ')})`, recv);
			// An override or overloaded method emitted with a wider return type (`Any?` or base type) than the call's TypeScript type: convert to the call's type.
			const implDecl = decl ? (implementationOf(decl) ?? decl) : undefined;
			if (implDecl && ts.isMethodDeclaration(implDecl) && implDecl.body && !implDecl.getSourceFile().isDeclarationFile) {
				const emitted = this.inFile(implDecl.getSourceFile().fileName, () => this.emittedSignature(implDecl).ret),
					own = this.typeOf(e);
				const eb = emitted.replace(/[?!]$/, ''),
					ob = own.replace(/[?!]$/, '');
				if (isUntyped(spelledType(emitted)) && !isUntyped(spelledType(own)) && own !== 'Void' && !q) {
					return this.fromAnyCode(plain, own, true);
				}
				if (!isStatic(implDecl) && !this.erasedGeneric(e) && (baseMethod(implDecl, this.checker) || implDecl.type?.kind === ts.SyntaxKind.ThisType || (eb !== ob && this.sourceExtends(ob, eb))) && emitted !== 'Void' && emitted.replace(/!$/, '') !== own.replace(/!$/, '') && !q) {
					// A plugin's result is held optional, whatever its root declares — except non-optional promises (`keepPromise`).
					const held = this.loose(e) && !emitted.endsWith('?') && !/^JSPromise<.+>$/.test(emitted) ? optionalType(emitted.replace(/!$/, '')) : emitted.replace(/!$/, '?');
					return this.convert(plain, held, own);
				}
			}
			// The chain ends at a call through a link Swift holds optional: TypeScript types its result present.
			const rt = this.typeOf(e),
				p = e.parent;
			const ends = !!p && !((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || ts.isCallExpression(p)) && p.expression === e && ts.isOptionalChain(p));
			if (openChain && continued === '?' && ends && !isOptional(rt) && !isUntyped(spelledType(rt)) && rt !== 'Void' && !ts.isExpressionStatement(p) && !this.rawOptional.has(e)) return this.undefinedAs(this.marks.parens(plain), rt);
			return plain;
		}
		if (ts.isElementAccessExpression(callee) && isSymbolIterator(callee.argumentExpression, this.checker) && !e.arguments.length) return this.iteratorCode(callee.expression, true);
		if (ts.isElementAccessExpression(callee) && isSymbolAsyncIterator(callee.argumentExpression, this.checker) && !e.arguments.length) return this.asyncIteration(callee.expression);
		if (ts.isElementAccessExpression(callee) && this.setNativeOf(callee.argumentExpression) && this.keyedSetNative(callee.expression)) {
			// `super[prop.setNative](value)`: the base class's method under the symbol, with this object as `this`.
			const args = `[${e.arguments.map((a) => this.restArgument(e, a, 'Any?')).join(', ')}]`;
			if (callee.expression.kind === ts.SyntaxKind.SuperKeyword) return `${RT.jsCallFound}(super.jsSymbolMethod(${this.propertyKey(callee.argumentExpression)}), self, ${args})`;
			return `${RT.jsCallMethod}(${this.coerce(callee.expression, 'Any?')}, ${this.propertyKey(callee.argumentExpression)}${this.untypedArgs(e)})`;
		}
		if (ts.isElementAccessExpression(callee)) {
			if (!e.arguments.length && ts.isPropertyAccessExpression(callee.argumentExpression) && callee.argumentExpression.expression.getText() === 'Symbol' && callee.argumentExpression.name.text === 'iterator' && /^JS(Array|Map|Set)</.test(this.typeOf(callee.expression).replace(/[?!]$/, ''))) {
				return `${RT.jsIterator}(${this.expr(callee.expression)})`;
			}
			const property = this.setNativeOf(callee.argumentExpression);
			if (property) return `${this.expr(callee.expression)}.__setNative_${property}(${e.arguments.map((a) => this.restArgument(e, a, 'Any?')).join(', ')})`;
			if (!this.library && !e.questionDotToken && callee.expression.kind !== ts.SyntaxKind.SuperKeyword && (this.isAny(callee.expression) || this.typeOf(callee.expression).replace(/[?!]$/, '') === 'JSObject' || /^JSRecord</.test(this.typeOf(callee.expression)) || this.typeOf(callee.argumentExpression).replace(/[?!]$/, '') === 'JSSymbol')) {
				const opt = !!callee.questionDotToken || ts.isOptionalChain(callee);
				const call = `${opt ? RT.jsCallMethodIfPresent : RT.jsCallMethod}(${this.coerce(callee.expression, 'Any?')}, ${this.propertyKey(callee.argumentExpression)}${this.untypedArgs(e)})`;
				const rt = this.typeOf(e);
				return isUntyped(spelledType(rt)) || rt === 'Void' ? call : this.fromAnyCode(call, rt, true);
			}
		}
		let fn: ts.Expression = callee;
		while (ts.isParenthesizedExpression(fn)) fn = fn.expression;
		// `(function () { … })()`: the closure, called.
		if (ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) return `${this.closure(fn)}(${this.args(e).join(', ')})`;
		// A callee the factory would parenthesize again (`(f as F)(…)`) is called through its own translation.
		if (ts.isParenthesizedExpression(callee) && (ts.isIdentifier(callee.expression) || ts.isPropertyAccessExpression(callee.expression) || ts.isElementAccessExpression(callee.expression) || ts.isCallExpression(callee.expression) || ts.isParenthesizedExpression(callee.expression))) return this.call(ts.factory.updateCallExpression(e, callee.expression, e.typeArguments, e.arguments));
		// `(value as F)(…)` of an untyped value: called as script calls it, its result read as F gives it.
		if (ts.isParenthesizedExpression(callee) && (ts.isAsExpression(callee.expression) || ts.isTypeAssertionExpression(callee.expression)) && this.isAny(callee.expression.expression)) {
			const code = `${RT.jsCall}(${[this.expr(callee.expression.expression), ...e.arguments.map((a) => this.restArgument(e, a, 'Any?'))].join(', ')})`;
			const t = this.typeOf(e);
			return isUntyped(spelledType(t)) || t === 'Void' ? code : this.fromAnyCode(code, t, true);
		}
		if (ts.isParenthesizedExpression(callee) && this.isAny(callee)) {
			const code = `${RT.jsCall}(${this.expr(callee)}${this.untypedArgs(e)})`;
			const t = this.typeOf(e);
			return isUntyped(spelledType(t)) || t === 'Void' ? code : this.fromAnyCode(code, t, true);
		}
		// `(value as F)(…)`: the value read as the function type, called.
		if (ts.isParenthesizedExpression(callee)) return `${this.expr(callee)}(${this.args(e).join(', ')})`;
		// `view[setNative](value)` (library mode): the method under that key, called with the object as `this`.
		if (this.library && ts.isElementAccessExpression(callee) && (this.isAny(callee.expression) || this.isAny(callee))) {
			return `${RT.jsCallMethod}(${this.coerce(callee.expression, 'Any?')}, ${this.propertyKey(callee.argumentExpression)}${this.untypedArgs(e)})`;
		}
		// App mode: a function held untyped (`closeModalGetter(args)(result)` of a `Function`, `knownFolders.ios[name]()`): called as script calls it.
		if (!this.library && (ts.isElementAccessExpression(callee) || ts.isCallExpression(callee)) && this.isAny(callee)) {
			const code = ts.isElementAccessExpression(callee) ? `${RT.jsCallMethod}(${this.coerce(callee.expression, 'Any?')}, ${this.propertyKey(callee.argumentExpression)}${this.untypedArgs(e)})` : `${RT.jsCall}(${this.expr(callee)}${this.untypedArgs(e)})`;
			const t = this.typeOf(e);
			return isUntyped(spelledType(t)) || t === 'Void' ? code : this.fromAnyCode(code, t, true);
		}
		if (ts.isElementAccessExpression(callee) || ts.isCallExpression(callee)) {
			// A function that may be missing (`handlers.get(key)()`): undefined is not a function.
			const maybe = !isOptional(this.typeOf(callee)) ? this.maybeUndefined(callee) : null;
			const fnCode = maybe ? `${RT.jsCallee}(${maybe})` : isOptional(this.typeOf(callee)) ? `${RT.jsCallee}(${this.expr(callee)})` : this.expr(callee);
			return `${fnCode}(${this.args(e).join(', ')})`;
		}
		// `handler!(…)`: the function, where undefined is not a function.
		if (ts.isNonNullExpression(callee)) {
			if (!/[?!]$/.test(this.typeOf(callee.expression))) return this.call(ts.factory.updateCallExpression(e, callee.expression, e.typeArguments, e.arguments));
			const fn = this.expr(callee.expression);
			if (/^(?:try\s+)?FunctionCell_\w+\.present\(/.test(fn)) return `(${fn})(${this.args(e).join(', ')})`;
			const label = ts.isPropertyAccessExpression(callee.expression) || ts.isIdentifier(callee.expression) ? callee.expression.getText() : null;
			// An untyped function (a union of function types): called as script calls it.
			if (this.isAny(callee.expression)) {
				const code = `${RT.jsCall}(${label ? `${RT.jsCallable}(${fn}, ${swiftString(label)})` : fn}${this.untypedArgs(e)})`;
				const t = this.typeOf(e);
				return isUntyped(spelledType(t)) || t === 'Void' ? code : this.fromAnyCode(code, t, true);
			}
			const fnType = this.typeOf(callee.expression).replace(/^\((.*)\)[?!]$/, '$1').replace(/[?!]$/, '');
			return label ? `({ () throws -> ${fnType} in guard let __fn = ${this.tryPrefix(callee.expression)}${fn} else { throw JSException(JSTypeError(${swiftString(`${label} is not a function`)})) }; return __fn }())(${this.args(e).join(', ')})` : `${RT.jsCallee}(${fn})(${this.args(e).join(', ')})`;
		}
		throw this.error(e, 'call');
	},

	/** An Error (or a subclass the program declares without its own toString), which Swift holds as a JSError. */
	isErrorObject(this: Translator, e: ts.Expression): boolean {
		const t = this.checker.getNonNullableType(this.checker.getTypeAtLocation(e));
		const own = t.getProperty('toString')?.valueDeclaration;
		if (own && !isLibDeclaration(own)) return false;
		const message = t.getProperty('message')?.valueDeclaration;
		if (!message || !isLibDeclaration(message) || !ts.isInterfaceDeclaration(message.parent) || message.parent.name.text !== 'Error') return false;
		const swift = this.typeOf(e).replace(/[?!]$/, '');
		return /^JS\w*Error$/.test(swift) || !!this.classNamed(swift);
	},
};
