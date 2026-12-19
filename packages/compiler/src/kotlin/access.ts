// Member and element reads as Kotlin: properties, receivers, element access and asserted reads.
import { heldLoss } from '../semantics/losses.ts';
import ts from 'typescript';
import { propSignal } from '../semantics/signals.ts';
import { KIT_NAMES_ANDROID, LIB_CONSTANTS, MATH } from './library.ts';
import { prototypeClassSymbol, superReadByKey } from '../semantics/classes.ts';
import { isCoreDeclaration } from '../program/core-facts.ts';
import { mathFunctionValue } from '../semantics/apis/math.ts';
import { CONSOLE } from '../semantics/apis/console.ts';
import { libFunctionValueKind } from '../semantics/apis/statics.ts';
import { ERRORS, isLibGlobal } from '../semantics/globals.ts';
import { functionTypeParts, ident, isCompared, isFunctionType, isNullable, isThisParameter, kotlinString, numberLiteral, optionalType, testsMissing, scriptPrimitive, RT, assertedReader } from './syntax.ts';
import type { Translator } from './translator.ts';
import { elementReceiverCell, keyName, receiverCell, receiverSlot, isEnumObject, nullishField, type ReceiverCell } from '../semantics/placement.ts';
import { accessedDeclaration, augmentedPropertyRead, functionProperty, signatureLength, wellKnownMember, isSelf, literalKey, literalMethod, uncheckedMatch } from '../semantics/lang.ts';
import { convertedRead, onlyNull } from '../semantics/states/predicates.ts';
import { isLibDeclaration, isWriteTarget, notIterable } from '../semantics/ast.ts';
import { isStatic } from '../semantics/throws.ts';
import { constClassExpr, declaredCallableName, declaredClassName } from '../semantics/classes.ts';
import { isIndexableTypeParameter, isKit, isNamed, isUntyped, iterableAssertion, spelledType } from '../semantics/types.ts';
import { planDestructuredProperty } from '../semantics/destructuring.ts';
import { definedField } from '../semantics/shapes.ts';
import { erasedField } from '../semantics/conversion.ts';
import { programSymbolKey } from '../program/stable-names.ts';
import { byKey, symbolField } from '../semantics/spelled.ts';

export const accessMethods = {
	/** A symbol's property key; a symbol Kotlin holds nullable keys as undefined does when it is missing. */
	symbolKey(this: Translator, code: string): string {
		return this.isAsserted(code) ? `(${this.unasserted(code)}?.key ?: "undefined")` : `${code}.key`;
	},

	/**
	 * `jsGet`/`jsSet`/`jsHasKey`/`jsDelete` of a computed key; of a symbol (`this[sourceKey]`), the JSSymbol itself
	 * (`jsGetSym`), whose key the runtime may know an object keeps as plain own data.
	 */
	keyed(this: Translator, op: 'get' | 'set' | 'has' | 'delete', target: string, key: ts.Expression, value?: string): string {
		const code = this.propertyKey(key);
		// A symbol type without undefined in it: its key reads `${symbol}.key`, the symbol a postfix-safe expression.
		const sym = this.checker.getTypeAtLocation(key).flags & ts.TypeFlags.ESSymbolLike ? /^(.+)\.key$/s.exec(code) : null;
		if (sym) return `${RT[({ get: 'jsGetSym', set: 'jsSetSym', has: 'jsHasSym', delete: 'jsDeleteSym' } as const)[op]]}(${target}, ${sym[1]}${op === 'set' ? `, ${value}` : ''})`;
		if (op === 'delete') return `${RT.jsDelete}(${target}, ${code})`;
		return op === 'set' ? `${RT.jsSet}(${target}, ${code}, ${value})` : `${op === 'get' ? RT.jsGet : RT.jsHasKey}(${target}, ${code})`;
	},

	/** `this.x` in a static method, of a static field the class declares: the companion's. */
	staticOwnRead(this: Translator, e: ts.PropertyAccessExpression): boolean {
		return e.expression.kind === ts.SyntaxKind.ThisKeyword && !!this.resolve(e.name)?.declarations?.some((d) => ts.isPropertyDeclaration(d) && isStatic(d));
	},

	/** `property`'s `erased` arm's read of a field its type parameter types, before it converts (`PlacementBackend.erasedFieldRead`); null for any other. */
	rawErasedField(this: Translator, e: ts.PropertyAccessExpression): string | null {
		if (this.library || this.erasedReads.has(e) || !erasedField(accessedDeclaration(this.checker.getSymbolAtLocation(e.name), false), this)) return null;
		this.erasedReads.add(e);
		try {
			return this.expr(e);
		} finally {
			this.erasedReads.delete(e);
		}
	},

	property(this: Translator, e: ts.PropertyAccessExpression): string {
		const name = e.name.text;
		const target = e.expression;
		this.refuseProto(e);
		this.refuseIntlMember(e);
		if (!e.questionDotToken && !isWriteTarget(e)) {
			const continued = this.continuedChain(e, target, () => this.property(e));
			if (continued) return continued;
		}
		const arm = this.convertingMember(e, this.erasedReads.has(e));
		// A field of an erased type parameter (`Cached<T>.data`) or erased generic class holds any value: read as this instantiation types it.
		if (arm === 'erased') {
			const want = this.typeOf(e);
			this.erasedReads.add(e);
			try {
				const read = this.expr(e);
				return isUntyped(spelledType(want)) ? read : e.questionDotToken || isNullable(want) ? this.fromAny(read, optionalType(want)) : /^JSArray</.test(want) ? this.fromAny(read, want) : this.fromAnyCode(read, want, true);
			} finally {
				this.erasedReads.delete(e);
			}
		}
		// A name of the global object (`global.X`, which a binding installs): read by name, as script reads it.
		if (arm === 'global') {
			// A Java package's root (`global.android`): the runtime's package object, as NativeScript's global has it.
			if (this.isJavaPackage(this.resolve(e.name))) return `JSJavaPackage(${kotlinString(name)})`;
			const t = this.typeOf(e);
			return isUntyped(spelledType(t)) ? `${RT.jsGet}(jsGlobalThis, ${kotlinString(name)})` : this.fromAnyCode(`${RT.jsGet}(jsGlobalThis, ${kotlinString(name)})`, t, true);
		}
		// A dynamic object (an allSettled result, an enum's object): its field read by name, as its type says.
		if (arm === 'dynamic') {
			const t = this.typeOf(e);
			const read = `${RT.jsField}(${this.expr(target)}, ${kotlinString(name)})`;
			return isUntyped(spelledType(t)) ? read : this.fromAnyCode(read, t, true);
		}
		if (isSelf(target, this.subst) && this.props.has(name)) return propSignal(e, this.checker, this.framework) ? `this.${ident(name)}` : `this.${ident(name)}.value`;
		// Skipped template alias field (`readonly Math = Math`) on a component: refer directly to `Math`.
		if (isSelf(target, this.subst) && name === 'Math') {
			const fd = this.checker.getSymbolAtLocation(e.name)?.valueDeclaration;
			if (fd && ts.isPropertyDeclaration(fd) && fd.initializer && ts.isIdentifier(fd.initializer) && fd.initializer.text === 'Math' && isLibGlobal(this, fd.initializer)) return 'Math';
		}
		// A value this platform's code never has (the iOS half of `__APPLE__ ? x : null`, narrowed to never): read by name.
		if (!this.library && this.typeOf(target) === 'Nothing' && !isWriteTarget(e)) return `${RT.jsGet}(${ts.isIdentifier(target) ? ident(target.text) : this.coerce(target, 'Any?')}, ${kotlinString(name)})`;
		if (name === 'raw' && this.symbolName(target) === 'TemplateStringsArray') return `${RT.jsTemplateRaw}(${this.expr(target)})`;
		if (name === 'description' && this.typeOf(target) === 'JSSymbol') return `${this.expr(target)}.jsDescription`;
		if (this.isAmbient(e)) return `${RT.jsGetIfPresent}(${this.expr(target)}, ${kotlinString(name)})`;
		// A Java package used as a value (`const graphics = androidx.core.graphics`, `android.support.v7` fallback), or read on through `?.`.
		if (this.isJavaPackage(this.resolve(e.name)) && (this.library ? !ts.isPropertyAccessExpression(e.parent) || !!e.parent.questionDotToken : (ts.isPropertyAccessExpression(e.parent) && (!!e.parent.questionDotToken || (e.getText().replace(/\s+/g, '') === 'android.support'))) || !ts.isPropertyAccessExpression(e.parent))) return `JSJavaPackage(${kotlinString(e.getText().replace(/\s+|\?/g, ''))})`;
		if (e.questionDotToken && !isWriteTarget(e) && !this.library) {
			const clsVal = this.native?.classValue?.(e);
			if (clsVal) return clsVal;
		}
		if (name === 'prototype') this.refuseClassPrototype(e);
		// `Function.prototype`: a function doing nothing.
		if (name === 'prototype' && ts.isIdentifier(target) && target.text === 'Function' && this.resolve(target)?.declarations?.every((d) => d.getSourceFile().isDeclarationFile)) return 'JSFunction { null }';
		if (name === 'prototype' && ts.isIdentifier(target) && ERRORS[target.text] && isLibDeclaration(this.resolve(target)?.declarations?.[0])) return `JSPrototypes.of(${ERRORS[target.text]}::class.java)`;
		if (name === 'prototype' && ts.isIdentifier(target) && !isWriteTarget(e)) {
			const fnDecl = this.resolve(target)?.valueDeclaration;
			if (fnDecl && ts.isFunctionDeclaration(fnDecl) && !fnDecl.getSourceFile().isDeclarationFile) return `${RT.jsGet}(${this.functionValue(target)}, "prototype")`;
		}
		// A class's prototype, the registry's object for it.
		const protoSym = prototypeClassSymbol(target, name, this);
		if (protoSym) {
			const declOnly = protoSym.declarations?.every((d) => d.getSourceFile().isDeclarationFile);
			const clsName = declOnly ? (isCoreDeclaration(protoSym.declarations?.[0]) ? (KIT_NAMES_ANDROID[protoSym.name] ?? protoSym.name) : null) : this.expr(target);
			if (clsName) return `JSPrototypes.of(${clsName}::class.java)`;
		}
		if (ts.isPropertyAccessExpression(target) && prototypeClassSymbol(target.expression, target.name.text, this)) {
			return `${RT.jsGet}(${this.expr(target)}, ${kotlinString(name)})`;
		}
		if (ts.isIdentifier(target) && isLibGlobal(this, target)) {
			const constant = LIB_CONSTANTS[`${target.text}.${name}`];
			if (constant) return constant;
			if (`${target.text}.${name}` === 'Date.now') return '{ JSDate.now() }';
			// `const round = Math.round`: the function as a value.
			const mathValue = target.text === 'Math' ? mathFunctionValue(name) : null;
			if (mathValue) return `{ __x: Double -> ${MATH[mathValue]}(__x) }`;
			const libFn = libFunctionValueKind(target.text, name);
			if (libFn === 'console') {
				const fn = RT[CONSOLE[name].op];
				return this.convert(`{ __args: JSArray<Any?> -> ${fn}(*__args.storage.toTypedArray()) }`, '(JSArray<Any?>) -> Unit', this.typeOf(e));
			}
			if (libFn === 'fromCharCode') return this.convert(`{ __args: JSArray<Double> -> ${RT.jsFromCharCode}(*__args.storage.toDoubleArray()) }`, '(JSArray<Double>) -> String', this.typeOf(e));
			if (libFn === 'fromCodePoint') return this.convert(`{ __args: JSArray<Double> -> ${RT.jsFromCodePoint}(*__args.storage.toDoubleArray()) }`, '(JSArray<Double>) -> String', this.typeOf(e));
			if (libFn === 'mathRandom') return this.convert('{ Math.random() }', '() -> Double', this.typeOf(e));
			if (libFn === 'mathVariadic') return this.convert(`{ __args: JSArray<Double> -> ${name === 'min' ? RT.jsMathMin : RT.jsMathMax}(*__args.storage.toDoubleArray()) }`, '(JSArray<Double>) -> Double', this.typeOf(e));
			if (libFn === 'typedArrayFrom') return this.convert(`{ _: Any? -> throw JSException(JSTypeError("${target.text}.from requires a constructor receiver")) }`, `(Any?) -> JS${target.text}`, this.typeOf(e));
			if (libFn === 'isArray') return this.convert(`{ __v: Any? -> JSArray.isArray(__v) }`, '(Any?) -> Boolean', this.typeOf(e));
			if (libFn === 'numberCheck') {
				const test = name === 'isInteger' ? `${RT.jsIsInteger}(it)` : name === 'isSafeInteger' ? `${RT.jsIsSafeInteger}(it)` : name === 'isFinite' ? `${RT.jsIsFinite}(it)` : 'it.isNaN()';
				return this.convert(`{ __v: Any? -> ((__v as? Double)?.let { ${test} } ?: false) }`, '(Any?) -> Boolean', this.typeOf(e));
			}
			if (libFn === 'objectFromEntries') return this.convert(`{ __v: Any? -> ${RT.jsObjectFromEntries}(${RT.jsMapEntries}(__v).map { Pair(${RT.jsPropertyKey}(it.first), it.second) }) }`, '(Any?) -> Any?', this.typeOf(e));
			if (libFn === 'objectFreeze') return this.convert(`{ __v: Any? -> ${RT.jsFreeze}(__v) }`, '(Any?) -> Any?', this.typeOf(e));
			if (this.isAugmentedLibMember(e)) return '(null as Any?)';
			if (name === 'prototype' && this.inPluginFile(e) && ['String', 'Number', 'Boolean'].includes(target.text)) {
				const cls = target.text === 'String' ? 'String::class.java' : target.text === 'Number' ? 'Double::class.java' : 'Boolean::class.java';
				return `JSPrototypes.of(${cls})`;
			}
			throw this.error(e, `${target.text}.${name}`, name === 'prototype' ? 'builtin-prototype' : this.checker.getSymbolAtLocation(e.name)?.flags! & ts.SymbolFlags.Method ? 'function-value' : 'library-member');
		}
		const enumMember = this.checker.getSymbolAtLocation(e.name)?.valueDeclaration;
		const constant = enumMember && ts.isEnumMember(enumMember) ? this.checker.getConstantValue(enumMember) : undefined;
		if (constant !== undefined && enumMember!.getSourceFile().isDeclarationFile && !this.native?.isNativeDeclaration(enumMember!)) {
			return typeof constant === 'string' ? kotlinString(constant) : numberLiteral(String(constant));
		}
		const fnMeta = functionProperty(e, this.checker);
		if (fnMeta) return fnMeta.kind === 'length' ? `${fnMeta.value}.0` : kotlinString(fnMeta.value);
		if (name === 'length' && !isWriteTarget(e)) {
			if (ts.isIdentifier(target) && this.createdArrays.has(this.resolve(target)!)) return `${this.expr(target)}.size.toDouble()`;
			const ft = this.typeOf(target);
			const inner = /^\(.*\)\?$/.test(ft) && isFunctionType(ft.slice(1, -2)) ? ft.slice(1, -2) : ft;
			const fnParts = isFunctionType(inner) ? functionTypeParts(inner) : null;
			if (fnParts) return `${signatureLength(target, this.checker) ?? fnParts.params.length}.0`;
		}
		// `object.constructor`, the class of the instance.
		if (name === 'constructor' && !this.isAny(target) && this.checker.getSymbolAtLocation(e.name)?.declarations?.every((d) => d.getSourceFile().isDeclarationFile)) {
			const baseT = this.typeOf(target).replace(/\?$/, '');
			const primCtor = ({ String: 'jsStringConstructor', Double: 'jsNumberConstructor', Boolean: 'jsBooleanConstructor' } as Record<string, string>)[baseT];
			if (primCtor) return e.questionDotToken ? `(${this.expr(target)})?.let { ${primCtor} }` : primCtor;
			const code = this.expr(target);
			if (baseT.startsWith('JSArray<') || baseT.startsWith('JSRecord<') || baseT === 'JSObject' || !!this.shapes.named(baseT)) {
				const rawTarget = ts.skipOuterExpressions(target, ts.OuterExpressionKinds.Parentheses);
				const unwrapped = ts.isAsExpression(rawTarget) || ts.isTypeAssertionExpression(rawTarget) ? rawTarget.expression : target;
				const rawCode = this.expr(unwrapped);
				return e.questionDotToken ? `(${rawCode})?.let { ${RT.jsConstructorOf}(it) }` : `${RT.jsConstructorOf}(${rawCode})`;
			}
			if (e.questionDotToken) return `${code}?.javaClass`;
			return `${this.typeOf(target).endsWith('?') || this.isAsserted(code) ? this.present(code, name, target) : code}.javaClass`;
		}
		// A constructor's name: the library's error classes by their JavaScript names, a class held as a value by its own.
		if (name === 'name' && !isWriteTarget(e)) {
			const declared = declaredClassName(e, this.checker);
			if (declared !== null) return kotlinString(declared);
			const callable = declaredCallableName(e, this.checker);
			if (callable !== null) return kotlinString(callable);
			if (ts.isIdentifier(target) && ERRORS[target.text] && isLibDeclaration(this.resolve(target)?.declarations?.[0])) return kotlinString(target.text);
			const ctor = ts.isPropertyAccessExpression(target) && target.name.text === 'constructor' && !this.isAny(target.expression) && !!this.checker.getSymbolAtLocation(target.name)?.declarations?.every((d) => d.getSourceFile().isDeclarationFile);
			if (ctor || this.typeOf(target).replace(/\?$/, '').startsWith('Class<')) {
				const targetCode = this.expr(target);
				if (ts.isOptionalChain(e)) return `(${targetCode})?.let { ${RT.jsConstructorName}(it) }`;
				return `${RT.jsConstructorName}(${targetCode})`;
			}
			const targetT = this.typeOf(target).replace(/^\((.*)\)\?$/, '$1');
			if (!e.questionDotToken && isFunctionType(targetT)) return '""';
		}
		// A match's `groups` is the runtime's plain object: read as the dictionary its type says.
		if (name === 'groups' && !isWriteTarget(e) && isNamed(spelledType(this.typeOf(target)), 'JSMatch', false) && /^JSRecord<.*>\??$/.test(this.typeOf(e))) {
			const value = this.typeOf(e)
				.replace(/\?$/, '')
				.replace(/^JSRecord<(.*)>$/, '$1');
			return `${RT.jsRecordOrNull}<${value}>(${this.expr(target)}${e.questionDotToken || this.typeOf(target).endsWith('?') ? '?' : ''}.groups)`;
		}
		const isCoreTarget = ts.isIdentifier(target) && isCoreDeclaration(this.resolve(target)?.declarations?.[0]);
		const targetDeclaredUntyped = !this.library && !isCoreTarget && !this.narrowing(target) && (['Any?', 'Unit', 'Unit?'].includes(this.declaredTypeOf(target) ?? '') || (ts.isPropertyAccessExpression(target) && this.shapeOrInterfaceFieldType(target.expression, target.name.text) === 'Any?'));
		// A package's JavaScript reading a member a declared-only class (core's `ViewBase`) lacks (`parent._children`, which
		// masonkit's own views add): read by key, undefined where the object lacks it, as JavaScript reads it.
		const declaredOnly = (t: ts.Type) => !!t.getSymbol()?.declarations?.length && t.getSymbol()!.declarations!.every((d) => d.getSourceFile().isDeclarationFile);
		if (!this.library && !isWriteTarget(e) && /\.m?js$/.test(e.getSourceFile().fileName) && !this.checker.getSymbolAtLocation(e.name) && declaredOnly(this.checker.getNonNullableType(this.checker.getTypeAtLocation(target)))) {
			const code = `${e.questionDotToken ? RT.jsGetIfPresent : RT.jsGet}(${this.expr(target)}, ${kotlinString(name)})`;
			const t = this.typeOf(e);
			return isUntyped(spelledType(t)) ? code : this.fromAnyCode(code, t, true);
		}
		const method = e.questionDotToken && !isWriteTarget(e) && !targetDeclaredUntyped ? this.native?.methodValue?.(e) : null;
		if (method) return method;
		const coreEarly = e.questionDotToken && !this.untypedThis.has(target) && !targetDeclaredUntyped ? this.core?.property(e) : null;
		if (coreEarly) return coreEarly;
		const maybeChain = e.questionDotToken && !targetDeclaredUntyped ? this.maybeUndefined(e) : null;
		// An array the chain reads an element of (`group?.items[i]`): the element read goes on with the chain.
		const intoElement = ts.isElementAccessExpression(e.parent) && e.parent.expression === e && !!(e.parent.flags & ts.NodeFlags.OptionalChain) && !isWriteTarget(e.parent) && isKit(spelledType(this.typeOf(e)), 'JSArray');
		if (maybeChain) return intoElement ? maybeChain : this.undefinedAs(maybeChain, this.typeOf(e));
		const kit = isWriteTarget(e) || targetDeclaredUntyped ? null : (this.core?.augmentedRead(e) ?? null);
		if (kit !== null) {
			const t = this.typeOf(e);
			if (['String', 'Double', 'Boolean'].includes(t) && convertedRead(e)) return this.undefinedAs(this.fromAny(kit, optionalType(t)), t);
			return this.fromAnyCode(kit, t, true);
		}
		const core = this.untypedThis.has(target) || targetDeclaredUntyped ? null : this.core?.property(e);
		if (core) return core;
		const ce = constClassExpr(target, this.checker);
		if (ce) return `${this.emitClassExprCode(ce)}.${ident(name)}`;
		if (this.isExpando(e) && !this.native?.untypedClass?.(e) && !this.native?.untypedClass?.(target)) {
			const t = this.typeOf(e);
			const code = `${e.questionDotToken ? RT.jsGetIfPresent : RT.jsGet}(${this.expr(target)}, ${kotlinString(name)})`;
			if (!isWriteTarget(e) && ['String', 'Double', 'Boolean'].includes(t) && convertedRead(e) && augmentedPropertyRead(e, this.checker)) return this.undefinedAs(this.fromAny(code, optionalType(t)), t);
			return isUntyped(spelledType(t)) || isWriteTarget(e) ? code : this.fromAnyCode(code, t, true);
		}
		const native = targetDeclaredUntyped ? null : this.native?.property(e);
		if (native) return native;
		// Library mode: a Java class used as a value (`const compat = androidx.core.view.ViewCompat`).
		const p = e.parent;
		const rawCls = this.library ? this.resolve(e.name) : undefined;
		const cls = rawCls ? (this.native?.unwrapNativeClassSymbol?.(rawCls) ?? rawCls) : undefined;
		if (cls && cls.flags & ts.SymbolFlags.Class && cls.declarations?.some((d) => this.native?.isNativeDeclaration(d)) && !((ts.isPropertyAccessExpression(p) || ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === e) && !(ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) && !ts.isExpressionWithTypeArguments(p)) return `${e.getText().replace(/\s+/g, '')}::class.java`;
		// A field the app's class only types again: the kit class's property, read as the app declares it.
		const retyped = this.checker.getSymbolAtLocation(e.name)?.valueDeclaration;
		if (!isWriteTarget(e) && !targetDeclaredUntyped && this.kitRedeclared(retyped)) {
			const kitType = this.core!.kitMember(this.kitRootOf(retyped!.parent as ts.ClassLikeDeclaration)!, name)!.type;
			const own = this.typeOf(e);
			const read = `${e.questionDotToken ? `${this.expr(target)}?` : this.typeOf(target).endsWith('?') || (!this.library && this.declaredTypeOf(target)?.endsWith('?')) ? this.present(this.expr(target), name, target) : this.expr(target)}.${ident(name)}`;
			return kitType === own ? read : kitType.replace(/\?$/, '') === own.replace(/\?$/, '') ? this.convert(read, kitType, own) : this.unchecked(own, read);
		}
		if (this.structuralTypeParam(target)) {
			const t = this.typeOf(e);
			const code = `${e.questionDotToken ? RT.jsGetIfPresent : RT.jsGet}(${this.expr(target)}, ${kotlinString(name)})`;
			return isUntyped(spelledType(t)) || isWriteTarget(e) ? code : this.fromAnyCode(code, t, true);
		}
		const base = this.typeOf(target);
		// An event's data beyond its name, object and value (a drawer's `side`): read by key.
		if (isNamed(spelledType(base), 'EventData', false) && !(this.core ? !!this.core.kitMember('EventData', name) : (this.library ? ['eventName', 'object'] : ['value', 'item', 'eventName', 'object', 'index', 'view', 'type', 'state', 'deltaX', 'deltaY', 'scale', 'rotation', 'direction', 'action', 'newValue']).includes(name))) {
			if (this.library) {
				const t = this.typeOf(e);
				const code = `${RT.jsGet}(${this.expr(target)}, ${kotlinString(name)})`;
				return isUntyped(spelledType(t)) || isWriteTarget(e) ? code : this.fromAnyCode(code, t, true);
			}
			const t = this.typeOf(e);
			const code = `${this.expr(target)}.jsGet(${kotlinString(name)})`;
			return isUntyped(spelledType(t)) ? code : this.fromAnyCode(code, t, true);
		}
		// An event's object typed as the view that raises it (`args: { object: Chart }`): the generated kit's EventData holds an Observable.
		if (this.generatedKit && name === 'object' && isNamed(spelledType(base), 'EventData', false) && !isWriteTarget(e)) {
			const t = this.typeOf(e);
			if (!isUntyped(spelledType(t)) && !/^Observable\??$/.test(t)) {
				if (e.questionDotToken) return `(${this.expr(target)}?.\`object\` as? ${t.replace(/\?$/, '')})`;
				return `(${base.endsWith('?') ? this.present(this.expr(target), 'object', target) : this.expr(target)}.\`object\` as ${t})`;
			}
		}
		// The generated kit's EventData holds its object nullable: a member read through it (`args.object.get(…)`) reads it present.
		if (this.generatedKit && name === 'object' && isNamed(spelledType(base), 'EventData', false) && !e.questionDotToken && !isWriteTarget(e) && ts.isPropertyAccessExpression(e.parent) && e.parent.expression === e && !e.parent.questionDotToken) {
			return this.asserted(`${base.endsWith('?') ? this.present(this.expr(target), 'object', target) : this.expr(target)}.\`object\``);
		}
		// Inside an optional chain (`a?.b.c`) an undefined link ends the chain.
		const inChain = !!(e.flags & ts.NodeFlags.OptionalChain) && base.endsWith('?');
		const dot = e.questionDotToken || inChain ? '?.' : '.';
		const recv = () => {
			const checked = this.receiver(target, name);
			if (checked) return checked;
			const code = this.expr(target);
			// A non-strict app's name Kotlin declares nullable though its type says present (an object-typed parameter).
			const held = this.lenientApp && !this.library && ts.isIdentifier(target) && code === ident(target.text) && this.states.heldOptional(target);
			const declNullable = !this.library && (this.declaredTypeOf(target)?.endsWith('?') ?? false);
			const targetOptChain = !this.library && ts.isOptionalChain(target) && !base.endsWith('?');
			const proven = (base.endsWith('?') || held || declNullable) && ts.isIdentifier(target) && code === ident(target.text) && this.smartCast(target);
			return ((base.endsWith('?') || held || declNullable || targetOptChain) && !proven && !e.questionDotToken && !inChain && !isSelf(target, this.subst)) || this.isAsserted(code) ? this.present(code, name, target, isWriteTarget(e)) : code;
		};
		if (name === 'length' && this.isString(target)) {
			if (!e.questionDotToken && !inChain && ts.isIdentifier(target) && this.stringBuilders.has(this.resolve(target)!)) return `${ident(target.text)}.length.toDouble()`;
			if (!this.library && this.declaredTypeOf(target) === 'Any?') return e.questionDotToken || inChain ? `${this.fromAny(this.expr(target), 'String?')}?.length?.toDouble()` : `${this.fromAny(this.expr(target), 'String')}.length.toDouble()`;
			return e.questionDotToken || inChain ? `${this.expr(target)}?.length?.toDouble()` : `${recv()}.length.toDouble()`;
		}
		if (name === 'length' && (base.startsWith('Pair<') || base.startsWith('Triple<'))) return base.startsWith('Pair<') ? '2.0' : '3.0';
		const staticOwn = this.staticOwnRead(e);
		const targetUntyped = this.isAny(target) || (!this.library && !isCoreTarget && !this.narrowing(target) && (isUntyped(spelledType(this.typeOf(target))) || ['Any?', 'Unit', 'Unit?'].includes(this.declaredTypeOf(target) ?? '') || (ts.isPropertyAccessExpression(target) && this.shapeOrInterfaceFieldType(target.expression, target.name.text) === 'Any?')));
		if (targetUntyped && !staticOwn) {
			const t = this.typeOf(e);
			const code = `${e.questionDotToken || inChain ? RT.jsGetIfPresent : RT.jsGet}(${this.expr(target)}, ${kotlinString(name)})`;
			// Library mode: a member an untyped object may lack, as script reads it (its type's undefined).
			return isUntyped(spelledType(t)) || isWriteTarget(e) ? code : this.nullOk.has(e) || isCompared(e) || (!this.library && this.nullTolerant(e) && /^JSRecord</.test(t)) || (!this.library && (e.questionDotToken || inChain) && testsMissing(e)) || (this.library && (e.questionDotToken || inChain) && this.isObjectType(t) && !((ts.isPropertyAccessExpression(e.parent) || ts.isElementAccessExpression(e.parent)) && e.parent.expression === e && !e.parent.questionDotToken)) ? this.fromAny(code, optionalType(t)) : this.library || t === 'Double' ? this.fromAnyCode(code, t, true) : this.fromAny(code, t);
		}
		if (byKey(this, e)) {
			const read = e.questionDotToken || inChain || base.endsWith('?') ? `${this.expr(target)}?.get(${kotlinString(name)})` : `${recv()}[${kotlinString(name)}]`;
			const t = this.typeOf(e);
			if (!this.library && !isWriteTarget(e) && /^JSRecord<Any\?>\??$/.test(base) && !isUntyped(spelledType(t)) && t !== 'Unit') return this.fromAny(read, t);
			if (isWriteTarget(e) || t.endsWith('?')) return read;
			const z = this.zero(t);
			if (z && z !== 'null') heldLoss('keyedRead', z);
			return z && z !== 'null' ? `(${read} ?: ${z})` : this.asserted(read);
		}
		// An iterator's optional `return`/`throw` read as a value: the function, or undefined where it has none.
		if (/^JS(Iterator|Generator)</.test(base) && (name === 'return' || name === 'throw') && !isWriteTarget(e)) {
			const [has, fn] = name === 'return' ? ['jsHasReturn', 'jsReturnResult'] : ['jsHasThrow', 'jsThrowResult'];
			return `${this.expr(target)}?.let { __it -> if (__it.${has}) { __v: Any? -> __it.${fn}(__v) } else null }`;
		}
		if (base === 'EventData' && (name === 'value' || name === 'item')) {
			const t = this.typeOf(e);
			return isUntyped(spelledType(t)) ? `${this.expr(target)}.${name}` : this.fromAny(`${this.expr(target)}.${name}`, t);
		}
		// A method used as a value is a bound reference.
		const symbol = this.checker.getSymbolAtLocation(e.name);
		const called = ts.isCallExpression(e.parent) && e.parent.expression === e;
		// Library mode: a promise's method, its Kotlin overloads generic: the method as script reads it.
		if (this.library && symbol && symbol.flags & ts.SymbolFlags.Method && !called && isLibDeclaration(symbol.declarations?.[0]) && /^JSPromise</.test(base)) return this.fromAnyCode(`${RT.jsGet}(${this.coerce(target, 'Any?')}, ${kotlinString(name)})`, this.typeOf(e), true);
		if (symbol && symbol.flags & ts.SymbolFlags.Method && !called && !this.isFunctionField(symbol)) {
			// A static method of a class the program declares: its companion's, not the instance method of that name (`ColorBase.equals`).
			const decl = symbol.valueDeclaration;
			const method = this.isCompiledMethod(symbol) ? this.compiledMethodIdent(symbol, name) : ident(name);
			if (this.library && decl && ts.isMethodDeclaration(decl) && isStatic(decl) && ts.isClassDeclaration(decl.parent) && !decl.getSourceFile().isDeclarationFile && !decl.parameters.some((q) => q.dotDotDotToken || isThisParameter(q))) {
				const params = decl.parameters.map((q, k) => `__s${k}: ${this.paramType(q)}`);
				return `{ ${params.join(', ')} -> ${this.className(decl.parent)}.${method}(${decl.parameters.map((_, k) => `__s${k}`).join(', ')}) }`;
			}
			// The base's method as a value: Kotlin has no `super::m`, but a lambda in the class may call `super.m`.
			if (target.kind === ts.SyntaxKind.SuperKeyword && decl && ts.isMethodDeclaration(decl) && !decl.parameters.some((q) => q.dotDotDotToken || isThisParameter(q))) {
				const params = decl.parameters.map((q, k) => `__s${k}: ${this.paramType(q)}`);
				return `{ ${params.join(', ')}${params.length ? ' ' : ''}-> super.${method}(${decl.parameters.map((_, k) => `__s${k}`).join(', ')}) }`;
			}
			const r = recv();
			if (target.kind !== ts.SyntaxKind.SuperKeyword && !isWriteTarget(e) && this.isInstanceKey(e.name)) {
				const o = this.fresh('__o'),
					own = this.fresh('__own');
				const read = `val ${own} = ${RT.jsOwnProperty}(${o}, ${kotlinString(name)}); if (${own} != null) ${this.fromAnyCode(`${own}.value`, this.typeOf(e).replace(/\?$/, ''), true)} else ${o}::${method}`;
				return r.endsWith('?') ? `${r.slice(0, -1)}?.let { ${o} -> ${read} }` : `${r}.let { ${o} -> ${read} }`;
			}
			// Read through `?.` (`child?.getChildAt`): undefined where the receiver is.
			return r.endsWith('?') ? `${r.slice(0, -1)}?.let { __r -> __r::${method} }` : `${r}::${method}`;
		}
		// Library mode: a member core's declarations type otherwise than its compiled class (`parent: View` of `index.d.ts`, `ViewBase` compiled): cast.
		const described = this.library && symbol?.valueDeclaration?.getSourceFile().isDeclarationFile && !isLibDeclaration(symbol.valueDeclaration) && !this.native?.isNativeDeclaration(symbol.valueDeclaration) && !isWriteTarget(e) ? (this.fieldIn(this.checker.getNonNullableType(this.checker.getTypeAtLocation(target)), name) ?? this.compiledField(this.checker.getNonNullableType(this.checker.getTypeAtLocation(target)), name)) : undefined;
		// Library mode: a field of a generic class (`Property<T, U>.defaultValue`), its type parameters erased: read as this use's type.
		// So is any field compiled untyped that this read types (`Style.fontStyle`, a union of strings and an enum's).
		// So is a field or getter of a package's source (`FormGroup.controls`) read outside it, its class's type parameters erased.
		const vd = accessedDeclaration(symbol);
		const packageMember = !this.library && !!vd && (ts.isPropertyDeclaration(vd) || ts.isGetAccessorDeclaration(vd)) && this.pluginFiles.has(vd.getSourceFile().fileName) && !this.pluginFiles.has(e.getSourceFile().fileName);
		const erased = (this.library || packageMember) && vd && (ts.isPropertyDeclaration(vd) || (packageMember && ts.isGetAccessorDeclaration(vd))) && !vd.getSourceFile().isDeclarationFile && ts.isClassLike(vd.parent) && !isWriteTarget(e) && !this.erasedReads.has(e) && this.isAny(vd.name) && !this.isAny(e);
		// A package's record or array is read as script reads it, a plain object shared rather than refused.
		if (erased) return packageMember && /^JS(Record|Array)</.test(this.typeOf(e)) ? this.fromAny(`${recv()}${dot}${ident(name)}`, this.typeOf(e)) : this.fromAnyCode(`${recv()}${dot}${ident(name)}`, this.typeOf(e), true);
		// Library mode: a member core's declarations give a class whose compiled code has none (`Transition.androidFragmentTransactionCallback`,
		// its subclasses'): read by name.
		const describedClass = this.library && symbol?.valueDeclaration?.getSourceFile().isDeclarationFile && !isLibDeclaration(symbol.valueDeclaration) && !this.native?.isNativeDeclaration(symbol.valueDeclaration) ? this.compiledClasses().get(this.checker.getNonNullableType(this.checker.getTypeAtLocation(target)).getSymbol()?.name ?? '') : undefined;
		// A member TypeScript does not find on the type (lenient/`@ts-ignore` code or `in`-narrowed synthetic symbol),
		// or a property read via `this.prop` inside an object-literal method whose `this` was bound to `__self` (which only holds the literal's own keys): read by name.
		const ownerFn = target.kind === ts.SyntaxKind.ThisKeyword && this.subst.has(target) && !this.thisTypes.has(target) ? ts.findAncestor(e, (n) => ts.isMethodDeclaration(n) || ts.isFunctionExpression(n)) : undefined;
		const selfLiteral = ownerFn && ts.isObjectLiteralExpression(ownerFn.parent) ? ownerFn.parent : ownerFn && ts.isPropertyAssignment(ownerFn.parent) && ts.isObjectLiteralExpression(ownerFn.parent.parent) ? ownerFn.parent.parent : undefined;
		const missingOnSelfLiteral = !!selfLiteral && !selfLiteral.properties.some((p) => p.name && (literalKey(p.name, this.checker) ?? p.name.getText()) === name);
		const unknown = (!(symbol?.declarations?.length) || missingOnSelfLiteral) && !e.name.text.startsWith('#') && this.isObjectRef(target);
		if (((describedClass && !this.declaresCompiledMember(describedClass, name)) || unknown) && !(ts.isCallExpression(e.parent) && e.parent.expression === e && !e.parent.questionDotToken)) {
			const t = this.typeOf(e);
			const code = `${e.questionDotToken || inChain ? RT.jsGetIfPresent : RT.jsGet}(${this.expr(target)}, ${kotlinString(name)})`;
			// Called (`x.callback?.(…)`): the function as script holds it, which the call reads.
			return isUntyped(spelledType(t)) || isWriteTarget(e) || (ts.isCallExpression(e.parent) && e.parent.expression === e) ? code : this.fromAnyCode(code, t, true);
		}
		if (described) {
			const t = this.typeOf(e);
			const own = this.typeOf(described.name);
			// Compiled untyped (a union of strings and an enum's): as this read's type, the type's zero where it is missing.
			if (isUntyped(spelledType(own)) && !isUntyped(spelledType(t)) && !isWriteTarget(e)) return this.fromAnyCode(`${recv()}${dot}${ident(name)}`, t, true);
			if (!isUntyped(spelledType(t)) && own.replace(/\?$/, '') !== t.replace(/\?$/, '') && this.isObjectType(t)) return this.narrowed(e, `(${recv()}${dot}${ident(name)} as ${optionalType(t)})`);
		}
		// Library mode: a field a subclass redeclares more narrowly is its base's, cast to the subclass's type.
		const held = symbol?.valueDeclaration;
		const redeclared = held && (this.library || this.pluginFiles.has(held.getSourceFile().fileName)) && (ts.isPropertyDeclaration(held) || ts.isParameter(held)) && this.redeclaredField(held);
		if (redeclared && !isWriteTarget(e)) {
			const t = this.typeOf(e);
			const base = this.typeOf(redeclared.name);
			// Over an untyped base field, which may hold JavaScript's null.
			if (!isUntyped(spelledType(t)) && t !== base) return this.narrowed(e, isUntyped(spelledType(base)) ? this.fromAny(`${recv()}${dot}${ident(name)}`, optionalType(t)) : `(${recv()}${dot}${ident(name)} as ${optionalType(t)})`);
		}
		const receiver = recv();
		const plain = `${receiver}${dot}${ident(name)}`;
		const read = dot === '.' ? this.marks.marked(plain, { op: 'member', of: this.marks.valueOf(receiver), name }) : plain;
		// A non-strict app's optional member is held optional though its type says present: a value read reads its undefined.
		if ((this.isLenientOptionalMember(e) || (!e.questionDotToken && !(e.flags & ts.NodeFlags.OptionalChain) && !!symbol && this.states.shapeFieldOptional(symbol))) && !isWriteTarget(e) && !this.nullOk.has(e) && ['String', 'Double', 'Boolean'].includes(this.typeOf(e))) return this.undefinedAs(read, this.typeOf(e));
		return this.narrowed(e, read);
	},

	/** A method an object type declares, which its class for object literals holds as a function-typed field. */
	isFunctionField(this: Translator, symbol: ts.Symbol): boolean {
		return (
			!!symbol.declarations?.length &&
			symbol.declarations.every((d) => {
				if (literalMethod(d)) return true;
				if (!ts.isMethodSignature(d)) return false;
				const owner = ts.isInterfaceDeclaration(d.parent) ? this.topName(d.parent, d.parent.name.text) : ts.isTypeLiteralNode(d.parent) && ts.isTypeAliasDeclaration(d.parent.parent) ? this.topName(d.parent.parent, d.parent.parent.name.text) : null;
				return !!owner && this.facts.hasInterface(this, this.interfaces, (d, s) => this.topName(d, s), owner) && !this.protocols.has(owner);
			})
		);
	},

	/** A key as its message names it. */
	keyText(this: Translator, key: ts.Expression): string {
		return ts.isNumericLiteral(key) || ts.isStringLiteral(key) ? kotlinString(key.text) : this.str(key);
	},

	/** A receiver that can be missing though its type says not (`x!`, `items[i]`): JavaScript's TypeError when it is. */
	receiver(this: Translator, target: ts.Expression, key: string): string | null {
		const x = ts.skipOuterExpressions(target, ts.OuterExpressionKinds.Parentheses);
		// A call's receiver it already substituted checked reads as that substitute; `x!` reads its operand, never substituted.
		if (!ts.isNonNullExpression(x) && (this.checkedSubst.has(target) || this.checkedSubst.has(x))) return null;
		if (nullishField(this, x) && !this.subst.has(x) && !receiverSlot(target, key).chained) return `${this.nullishCode(x)}.${this.states.nullishMemberKey(x).set ? 'presentToSet' : 'present'}(${kotlinString(key)})`;
		const slot = receiverSlot(target, key);
		const cell = receiverCell(this.receivers, slot);
		// A local Kotlin itself proves present here never takes the TypeError branch.
		if (cell.cell === 'present' && ts.isIdentifier(x) && this.smartCast(x)) return null;
		// A chain's link `continuedChain` holds by a local, which it has checked.
		if (cell.cell === 'chained' && this.subst.has(x)) return null;
		// A read converting undefined to its text, NaN or false: a member of undefined is JavaScript's TypeError.
		const converted = cell.cell === 'asIs' && !slot.chained && !this.subst.has(x) && !this.lenient && this.states.appCode(target) ? this.undefinedConverted(this.expr(target)) : null;
		return this.receiverCode(converted ? { cell: 'present', code: converted, isNull: false } : cell, key);
	},

	/** A receiver cell as Kotlin writes it: null where the access reads it as it is. */
	receiverCode(this: Translator, c: ReceiverCell, key: string): string | null {
		if (c.cell === 'chained') {
			// Undefined where the chain stops: the link is read with its guard held by a local, present there.
			const v = this.fresh('__g');
			const guard = this.unasserted(this.expr(c.guard));
			this.subst.set(c.guard, v);
			try {
				const receiver = this.maybeUndefined(c.receiver) ?? this.unasserted(this.expr(c.receiver));
				return `${guard}?.let { ${v} -> ${receiver} ?: ${c.isNull ? RT.jsCannotReadNull : RT.jsCannotRead}(${kotlinString(key)}) }`;
			} finally {
				this.subst.delete(c.guard);
			}
		}
		return c.cell === 'asIs' ? null : `(${c.code} ?: ${c.isNull ? RT.jsCannotReadNull : RT.jsCannotRead}(${kotlinString(key)}))`;
	},

	/** A call whose result Kotlin holds nullable though its type says present, read as it is held. */
	heldResult(this: Translator, x: ts.Expression): string | null {
		if (!ts.isCallExpression(x) || !this.unwrapsResult(x)) return null;
		this.rawResults.add(x);
		try {
			return this.expr(x);
		} finally {
			this.rawResults.delete(x);
		}
	},

	/** A parameter or member Kotlin declares optional, read as it is held. */
	optionalRead(this: Translator, x: ts.Expression): string | null {
		// Library code reads its own interfaces' members by key (`jsGet`): they have no Kotlin field to read as held.
		if (ts.isPropertyAccessExpression(x) && this.library && this.resolve(x.name)?.declarations?.some((d) => ts.isPropertySignature(d) && !isLibDeclaration(d))) return null;
		if (ts.isPropertyAccessExpression(x)) {
			if (!(this.isLenientOptionalMember(x) || (!this.typeOf(x).endsWith('?') && !!this.declaredTypeOf(x)?.endsWith('?')))) return null;
			return this.isExpando(x) ? this.fromAny(`${RT.jsGet}(${this.expr(x.expression)}, ${kotlinString(x.name.text)})`, optionalType(this.typeOf(x))) : `${this.expr(x.expression)}.${ident(x.name.text)}`;
		}
		const d = ts.isIdentifier(x) ? this.resolve(x)?.valueDeclaration : undefined;
		if (!d || !(ts.isParameter(d) || ts.isVariableDeclaration(d)) || !this.declaredTypeOf(x)?.endsWith('?')) return null;
		this.rawNames.add(x);
		try {
			const t = this.typeOf(x);
			// A variable held untyped that its type narrows to an object here (`var m; m = re.exec(s)`): its members are read
			// as that type's, null kept. A string, number or boolean's members are the runtime's, read untyped.
			return isUntyped(spelledType(this.declaredTypeOf(x))) && !scriptPrimitive(t) ? this.fromAny(this.expr(x), optionalType(t)) : this.expr(x);
		} finally {
			this.rawNames.delete(x);
		}
	},

	/**
	 * Non-strict code's read of a string, number or boolean member declared optional (`width?: number`) that Kotlin holds
	 * nullable though its type says present.
	 */
	lenientMissingMember(this: Translator, x: ts.Expression): x is ts.PropertyAccessExpression {
		if (!(this.lenient || this.lenientApp) || this.library || !ts.isPropertyAccessExpression(x) || ts.isOptionalChain(x) || isWriteTarget(x)) return false;
		const t = this.typeOf(x);
		if (!['String', 'Double', 'Boolean'].includes(t) || this.isAny(x.expression)) return false;
		const d = this.resolve(x.name)?.valueDeclaration;
		return !!d && (ts.isPropertySignature(d) || ts.isPropertyDeclaration(d)) && !!d.questionToken && !d.getSourceFile().isDeclarationFile && this.declaredTypeOf(x) === optionalType(t);
	},

	/** Non-strict code's string, number, boolean or function member of an object Kotlin holds untyped: the nullable it is, undefined where missing. */
	untypedMemberRead(this: Translator, x: ts.Expression): string | null {
		if (!(this.lenient || this.lenientApp) || this.library || !ts.isPropertyAccessExpression(x) || ts.isOptionalChain(x) || isWriteTarget(x) || !this.isAny(x.expression)) return null;
		const t = this.typeOf(x);
		const declaredFunction = isFunctionType(t) && !(this.resolve(x.name)?.declarations ?? []).some(isLibDeclaration) && !(ts.isIdentifier(x.expression) && isLibGlobal(this, x.expression));
		return ['String', 'Double', 'Boolean'].includes(t) || declaredFunction ? this.fromAny(`${RT.jsGet}(${this.expr(x.expression)}, ${kotlinString(x.name.text)})`, optionalType(t)) : null;
	},

	/** A non-strict app's read of an object type's optional member (`o.a`, `a?: string`), which Kotlin holds optional. */
	isLenientOptionalMember(this: Translator, x: ts.PropertyAccessExpression): boolean {
		if (!this.lenientApp || this.library || x.questionDotToken || x.flags & ts.NodeFlags.OptionalChain || this.typeOf(x).endsWith('?')) return false;
		const d = this.resolve(x.name)?.valueDeclaration;
		return !!d && ts.isPropertySignature(d) && !!d.questionToken && !d.getSourceFile().isDeclarationFile;
	},

	/**
	 * A receiver Kotlin holds nullable, where JavaScript reads `key` of it: the value, or V8's TypeError when it is
	 * missing. An assertion the code carries (`x!!`) is taken over.
	 */
	present(this: Translator, code: string, key: string | ts.Expression, target?: ts.Expression, write = false): string {
		const value = this.unasserted(code);
		const missing = write ? RT.jsCannotSet : target && onlyNull(this.checker.getTypeAtLocation(target)) ? RT.jsCannotReadNull : RT.jsCannotRead;
		// A key read through the receiver itself (`a[a.length - 1]`) is named as written: past the `?:`, Kotlin knows the receiver null.
		const keyCode = typeof key === 'string' ? kotlinString(key) : this.keyText(key);
		const named = typeof key !== 'string' && keyCode.includes(value) ? kotlinString(key.getText()) : keyCode;
		const field = target && ts.skipOuterExpressions(target, ts.OuterExpressionKinds.Parentheses);
		if (!write && field && nullishField(this, field) && value.endsWith('.optional')) return `${value.slice(0, -'.optional'.length)}.present(${named})`;
		return `(${value} ?: ${missing}(${named}))`;
	},

	elementAccess(this: Translator, e: ts.ElementAccessExpression): string {
		this.refuseProto(e);
		this.refuseIntlMember(e);
		const key = e.argumentExpression;
		// `super[prop.setNative]`: each class's `jsGet` holds its own keyed members, so the base's answers for the base.
		if (superReadByKey(e, this.checker)) {
			const rt = this.typeOf(e);
			const code = `super.jsGet(${this.propertyKey(key)})`;
			return isUntyped(spelledType(rt)) ? code : this.fromAny(code, rt);
		}
		const javaEnum = this.native?.enumConstantByName?.(e);
		if (javaEnum) return javaEnum;
		// `Enum[name]`, `Enum[value]`: the object JavaScript makes of the enum, by key.
		const enumDecl = ts.isIdentifier(e.expression) ? this.resolve(e.expression)?.valueDeclaration : undefined;
		if (((enumDecl && ts.isEnumDeclaration(enumDecl) && !enumDecl.getSourceFile().isDeclarationFile) || isEnumObject(this.placement, e.expression)) && !ts.isStringLiteral(key) && !isWriteTarget(e)) {
			const rt = this.typeOf(e);
			const code = `${this.expr(e.expression)}.jsEnumObject.jsGet(${this.propertyKey(key)})`;
			return isUntyped(spelledType(rt)) ? code : this.fromAny(code, rt);
		}
		// Library mode: an untyped variable narrowed by `key in owner` to a shape, read by key as it is.
		const raw = this.library && ts.isIdentifier(e.expression) && isUntyped(spelledType(this.declaredTypeOf(e.expression))) && this.isObjectRef(e.expression) && !this.typeOf(e.expression).startsWith('JS');
		const read = raw ? ident((e.expression as ts.Identifier).text) : this.expr(e.expression);
		const target = this.isAsserted(read) ? this.present(read, key, e.expression, isWriteTarget(e)) : read;
		const t = raw ? 'Any?' : this.typeOf(e.expression).replace(/\?$/, '');
		const q = e.questionDotToken ? '?' : '';
		if (raw) {
			const code = this.keyed('get', target, key);
			const rt = this.typeOf(e);
			if (!isWriteTarget(e)) return isUntyped(spelledType(rt)) ? code : this.fromAnyCode(code, rt, true);
		}
		if (t === 'String' && !isWriteTarget(e) && !ts.isStringLiteral(key)) {
			// A string Kotlin holds nullable (a pattern's unset group) though its type says not: JavaScript's TypeError where it is missing.
			const present = this.typeOf(e.expression) === 'String?' && !q && !(e.flags & ts.NodeFlags.OptionalChain) && ts.isIdentifier(e.expression) && this.unset.element(e.expression);
			const checked = !present && !q ? this.receiver(e.expression, ts.isNumericLiteral(key) || ts.isStringLiteral(key) ? key.text : key.getText()) : null;
			return this.undefinedAs(`${RT.jsCharAtOrUndefined}(${present ? this.present(target, key, e.expression) : (checked ?? target)}, ${this.toNumber(key)})`, this.typeOf(e));
		}
		if (t === 'String') return `${RT.jsCharAt}(${target}, ${this.toNumber(key)})`;
		// A Java array created via `Array.create(…) as androidNative.Array<T>` is held as a mutable Kotlin/Java array.
		const heldArr = ts.isIdentifier(e.expression) ? this.createdArrays.get(this.resolve(e.expression)!) : undefined;
		if (heldArr && !ts.isStringLiteral(key)) {
			const idx = `(${this.toNumber(key)}).toInt()`;
			if (isWriteTarget(e)) return `${target}[${idx}]`;
			return this.native!.fromJava(`${target}[${idx}]`, heldArr.desc.slice(1));
		}
		// A typed array's element by index: a number, read and written in place.
		if (/^JS(Int8|Uint8|Uint8Clamped|Int16|Uint16|Int32|Uint32|Float32|Float64)Array$/.test(t) && !ts.isStringLiteral(key)) return `${this.elementReceiver(e, read, target)}${q}[${this.toNumber(key)}]`;
		if (isKit(spelledType(t), 'JSArray')) {
			if (isWriteTarget(e)) return `${this.elementReceiver(e, read, target)}${q}[${this.toNumber(key)}]`;
			// An untyped element the checker narrows (`Array.isArray(xs[0])`): read as the narrowed type.
			const rt = this.typeOf(e);
			const heldArrT = this.emittedTypeOf(e.expression);
			if ((t === 'JSArray<Any?>' || heldArrT?.replace(/\?$/, '') === 'JSArray<Any?>') && !isUntyped(spelledType(rt))) return this.fromAny(this.maybeUndefined(e)!, rt);
			if (t === 'JSArray<Double>' && rt === 'Double' && !q && !(e.flags & ts.NodeFlags.OptionalChain) && (!this.typeOf(e.expression).endsWith('?') || !this.library)) {
				const cell = elementReceiverCell(this.receivers, e);
				const missing = !this.library && this.typeOf(e.expression).endsWith('?');
				const recv = cell.cell === 'present' ? this.receiverCode(cell, keyName(key))! : missing ? this.present(target, key, e.expression) : target;
				return `${recv}.numberAt(${this.toNumber(key)})`;
			}
			return this.undefinedAs(this.maybeUndefined(e)!, rt);
		}
		if (t === 'JSMatch') {
			const nullable = this.typeOf(e.expression).endsWith('?') || !!this.declaredTypeOf(e.expression)?.endsWith('?') || this.marks.isNullableCode(target);
			const recv = !q && (uncheckedMatch(e.expression, this.checker) || nullable) ? `(${target} ?: ${RT.jsCannotReadNull}(${this.keyText(key)}))` : target;
			const read = `${recv}${q}.get(${this.toNumber(key)})`;
			return this.typeOf(e).endsWith('?') ? read : this.undefinedAs(read, this.typeOf(e));
		}
		if ((t.startsWith('Pair<') || t.startsWith('Triple<')) && ts.isNumericLiteral(key)) {
			const prop = ['first', 'second', 'third'][Number(key.text)];
			const optTuple = q === '?' || this.typeOf(e.expression).endsWith('?') || /^jsAs<(?:Pair|Triple)<.*>\?>\(/.test(target);
			return `${target}${optTuple ? '?.' : '.'}${prop}`;
		}
		if (isKit(spelledType(t), 'JSRecord')) {
			if (isWriteTarget(e)) return `${target}[${this.str(key)}]`;
			const vt = this.typeOf(e);
			const z = this.zero(vt);
			const optional = q || (e.flags & ts.NodeFlags.OptionalChain && this.typeOf(e.expression).endsWith('?'));
			const read = optional ? `${target}?.get(${this.str(key)})` : `${target}[${this.str(key)}]`;
			// An untyped record value narrowed where it is read (`Array.isArray(headers[key])`, `typeof event.button === 'number'`),
			// or a shape/interface field whose Kotlin record element type was erased to `Any?` (`EntityState<T>.entities`).
			const heldRecT = (ts.isPropertyAccessExpression(e.expression) ? this.shapeOrInterfaceFieldType(e.expression.expression, e.expression.name.text) : undefined) ?? this.emittedTypeOf(e.expression);
			if ((/^JSRecord<Any\?>\??$/.test(t) || /^JSRecord<Any\?>\??$/.test(heldRecT ?? '')) && !isUntyped(spelledType(vt))) return this.fromAnyCode(read, optional ? optionalType(vt) : vt, true);
			if (!this.library && !this.lenient && ['String', 'Double', 'Boolean'].includes(vt) && !optional && convertedRead(e)) return this.undefinedAs(read, vt);
			return vt.endsWith('?') || optional ? read : z && z !== 'null' ? `(${read} ?: ${z})` : this.asserted(read);
		}
		if (this.isAny(e.expression)) {
			const code = this.keyed('get', target, key);
			const rt = this.typeOf(e);
			return isUntyped(spelledType(rt)) || isWriteTarget(e) ? code : this.fromAny(code, isCompared(e) ? optionalType(rt) : rt);
		}
		// A key the type does not declare (`activity['_callbacks']` on a Java object, `button['testAttr']`), the object's by name.
		if (ts.isStringLiteral(key) && !this.checker.getNonNullableType(this.checker.getTypeAtLocation(e.expression)).getProperty(key.text)) {
			const code = `${RT.jsGet}(${target}, ${kotlinString(key.text)})`;
			const rt = this.typeOf(e);
			return isUntyped(spelledType(rt)) || isWriteTarget(e) ? code : this.fromAnyCode(code, rt, true);
		}
		if (ts.isStringLiteral(key) && definedField(this.states, () => this.shapeFacts(), e.expression, key.text)) {
			if (isWriteTarget(e)) throw this.error(e, `a write of a field Object.defineProperty may restrict by an element access (write \`.${key.text}\`)`);
			if (!q) return this.fromAnyCode(`${RT.jsGet}(${target}, ${kotlinString(key.text)})`, this.typeOf(e), true);
		}
		if (ts.isStringLiteral(key)) {
			const prop = this.checker.getNonNullableType(this.checker.getTypeAtLocation(e.expression)).getProperty(key.text);
			const called = ts.isCallExpression(e.parent) && e.parent.expression === e;
			if (prop && prop.flags & ts.SymbolFlags.Method && !called && !this.isFunctionField(prop)) {
				const method = this.isCompiledMethod(prop) ? this.compiledMethodIdent(prop, key.text) : ident(key.text);
				return q === '?' ? `${target}?.let { __r -> __r::${method} }` : `${target}::${method}`;
			}
			return `${target}${q}.${ident(key.text)}`;
		}
		const keyed = symbolField(this, e);
		if (keyed) {
			// A receiver Kotlin holds nullable that the script's flow knows present (`!!this.view_ && !this.view_[isMason_]`): checked, as JavaScript reads it.
			const recv = !q && !isWriteTarget(e) && target === read && !this.library && this.declaredTypeOf(e.expression)?.endsWith('?') ? this.present(read, key, e.expression) : target;
			const ref = `${recv}${q}.${programSymbolKey(keyed, this.checker)?.member ?? `__symbol_${(key as ts.Identifier).text}`}`;
			const decl = keyed.valueDeclaration ?? keyed.declarations?.[0];
			const declT = decl ? this.typeOf(decl) : null;
			const readT = this.typeOf(e);
			if (!isWriteTarget(e) && !q && !isNullable(readT) && ((declT && isNullable(declT)) || this.nullableDecls.has(keyed))) {
				return this.undefinedAs(ref, readT);
			}
			return ref;
		}
		// `x[Symbol.toStringTag]` on a class declaring it (a field or a getter).
		const tag = ts.isPropertyAccessExpression(key) && key.name.text === 'toStringTag' && ts.isIdentifier(key.expression) && key.expression.text === 'Symbol' && isLibGlobal(this, key.expression);
		if (
			tag &&
			!isWriteTarget(e) &&
			this.checker
				.getNonNullableType(this.checker.getTypeAtLocation(e.expression))
				.getProperties()
				.some((p) => wellKnownMember(p.escapedName.toString()) === 'jsToStringTag')
		)
			return `${target}${q}.jsToStringTag`;
		// A computed key on an object (`this[side + 'Drawer']`): its members by name.
		if (this.isObjectRef(e.expression)) {
			// Library mode: the object as it is, whatever shape its type gives it (a generic `owner: T`).
			const code = this.keyed('get', this.library && !isWriteTarget(e) ? this.coerce(e.expression, 'Any?') : target, key);
			const rt = this.typeOf(e);
			return isUntyped(spelledType(rt)) || isWriteTarget(e) ? code : this.fromAnyCode(code, rt, true);
		}
		if (this.typeOf(e.expression) === 'Nothing' || isIndexableTypeParameter(e.expression, this.checker)) {
			const code = this.keyed('get', this.coerce(e.expression, 'Any?'), key);
			const rt = this.typeOf(e);
			return isUntyped(spelledType(rt)) || isWriteTarget(e) ? code : this.fromAnyCode(code, rt, true);
		}
		throw this.error(e, 'indexing this type', 'index-type');
	},

	/** An `assertedUntyped` assertion read as the nullable it may be: null where the value is undefined or null. */
	/** `x as Iterable<T>` of a value not held as one: whatever x holds iterated, as GetIterator does where it is iterated. */
	iterableCast(this: Translator, e: ts.AsExpression | ts.TypeAssertion | ts.SatisfiesExpression): string | null {
		const to = iterableAssertion(this.typeOf(e.expression), this.typeOf(e));
		if (!to) return null;
		return to.mayFail ? `${RT.jsIterable}<${to.element}>(${this.coerce(e.expression, 'Any?')}, ${kotlinString(notIterable(e))})` : `${RT.jsIterable}(${this.expr(e.expression)})`;
	},

	assertedOptional(this: Translator, e: ts.AsExpression | ts.TypeAssertion): string {
		const cast = this.iterableCast(e);
		if (cast) return cast;
		const t = this.typeOf(e),
			code = this.expr(e.expression);
		const entry = !this.library && !this.lenient ? this.states.foreignEntry(e) : null;
		const checked = entry && this.type(entry.type, e) === t ? this.checkedConvert(code, entry, e, true) : null;
		if (checked) return checked;
		if (['String', 'Double', 'Boolean'].includes(t)) return `${assertedReader(t, true)}(${code})`;
		const target = this.widenedAssertion(e) ?? t;
		if (!this.library && (this.lenientApp || this.inPluginFile(e)) && this.native?.type(this.checker.getNonNullableType(this.checker.getTypeAtLocation(e)))) {
			return `(${code} as? ${target.replace(/\?$/, '')})`;
		}
		return this.fromAny(code, optionalType(target));
	},

	/**
	 * The class above the asserted one that the variable `e` initializes is held as (`view.android as
	 * android.widget.ScrollView` kept as a View, a NestedScrollView at run time): what the value is checked as, since
	 * script never checks the assertion.
	 */
	widenedAssertion(this: Translator, e: ts.AsExpression | ts.TypeAssertion | ts.SatisfiesExpression): string | null {
		if (this.library) return null;
		const holder = ts.findAncestor(e.parent, (p) => !ts.isParenthesizedExpression(p));
		return holder && ts.isVariableDeclaration(holder) ? this.widerAsserted(holder) : null;
	},

	/**
	 * A read `observedAsIs` (an identity operand, `instanceof`'s left): the nullable it may be, never asserted present.
	 * Library mode reads an untyped value as it is held: `maybeUndefined` would cast it to the declared type.
	 */
	observed(this: Translator, e: ts.Expression): string {
		return (this.library ? null : this.maybeUndefined(e)) ?? this.unasserted(this.expr(e));
	},

	/** An indexed receiver Kotlin holds nullable, where JavaScript reads or writes its element: JavaScript's TypeError when it is missing. */
	elementReceiver(this: Translator, e: ts.ElementAccessExpression, read: string, target: string): string {
		if (e.questionDotToken || e.flags & ts.NodeFlags.OptionalChain || this.isAsserted(read) || isSelf(e.expression, this.subst)) return target;
		const held = this.lenientApp && !this.library && ts.isIdentifier(e.expression) && read === ident(e.expression.text) && this.states.heldOptional(e.expression);
		// A compound assignment or update reads the element first.
		const set = ts.isBinaryExpression(e.parent) && e.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && e.parent.left === e;
		return this.typeOf(e.expression).endsWith('?') || held ? this.present(read, e.argumentExpression, e.expression, set) : target;
	},

	/** Renders a destructured object property read on Kotlin from the shared `planDestructuredProperty` decision. */
	kotlinDestructuredProperty(this: Translator, name: ts.ObjectBindingPattern, el: ts.BindingElement, value: string, source: ts.Type, type: string): { read: string; directField: boolean } {
		const plan = planDestructuredProperty(
			{
				checker: this.checker,
				states: this.states,
				shapeFacts: () => this.shapeFacts(),
				isAny: (n) => this.isAny(n),
				typeOf: (n) => this.typeOf(n),
				hasEventMember: (k) => (this.core ? !!this.core.kitMember('EventData', k) : (this.library ? ['eventName', 'object'] : ['value', 'item', 'eventName', 'object', 'index', 'view', 'type', 'state', 'deltaX', 'deltaY', 'scale', 'rotation', 'direction', 'action', 'newValue']).includes(k)),
				eventValueKeys: ['value', 'item'],
				allowEventObjectCast: !!this.generatedKit,
			},
			name,
			el,
			source,
			type,
		);
		const t = this.typeOf(el.name);
		const target = ts.isIdentifier(el.name) ? t : 'Any?';
		const readTarget = plan.kind === 'typed' && plan.hasDefault && !isNullable(target) && !isUntyped(spelledType(target)) ? optionalType(target) : target;
		switch (plan.kind) {
			case 'nullish':
				return { read: this.fromAny(`${RT.jsGet}(${value}, ${kotlinString(plan.key)})`, t), directField: false };
			case 'keyed':
				return { read: `${RT.jsField}(${value}, ${kotlinString(plan.key)})`, directField: false };
			case 'untyped': {
				const raw = `${RT.jsGet}(${value}, ${kotlinString(plan.key)})`;
				if (plan.convert && !isUntyped(spelledType(readTarget))) {
					const ktWant = el.initializer && this.states.bindingDefault(el) !== 'never' && !isNullable(readTarget) ? optionalType(readTarget) : readTarget;
					return { read: this.checkedBinding(el, raw, ktWant) ?? this.fromAny(raw, ktWant), directField: false };
				}
				return { read: raw, directField: false };
			}
			case 'defined':
				return { read: this.fromAnyCode(`${RT.jsGet}(${value}, ${kotlinString(plan.key)})`, this.typeOf(plan.node), true), directField: false };
			case 'record': {
				const sub = `${value}[${kotlinString(plan.key)}]`;
				return { read: plan.keepOptional ? sub : this.undefinedAs(sub, ts.isIdentifier(el.name) ? t : plan.valueType), directField: false };
			}
			case 'stringLength':
				return { read: `${value}.length.toDouble()`, directField: false };
			case 'tupleLength':
				return { read: `${plan.length}.0`, directField: false };
			case 'arrayIndex': {
				const ktElem = `${value}.element(${plan.index}.0)`;
				const ktWant = ((el.initializer && this.states.bindingDefault(el) !== 'never') || this.states.optionalObjectPiece(el)) && !isNullable(target) && !isUntyped(spelledType(target)) ? optionalType(target) : target;
				if (isUntyped(spelledType(plan.elemType)) && !isUntyped(spelledType(ktWant))) return { read: this.fromAny(ktElem, ktWant), directField: false };
				return { read: !isNullable(ktWant) && !isUntyped(spelledType(ktWant)) ? this.undefinedAs(ktElem, ktWant) : ktElem, directField: false };
			}
			case 'interopValue':
				return { read: `${value}.value`, directField: true };
			case 'eventObject': {
				if (!isUntyped(spelledType(readTarget)) && !/^Observable\??$/.test(readTarget)) {
					return { read: isNullable(readTarget) ? `(${value}.\`object\` as? ${readTarget.replace(/\?$/, '')})` : `(${value}.\`object\` as ${readTarget})`, directField: false };
				}
				return { read: `${value}.\`object\``, directField: true };
			}
			case 'eventDynamic': {
				const dynTarget = el.initializer && this.states.bindingDefault(el) !== 'never' && !isNullable(target) && !isUntyped(spelledType(target)) ? optionalType(target) : target;
				const code = this.library ? `${RT.jsGet}(${value}, ${kotlinString(plan.key)})` : `${value}.jsGet(${kotlinString(plan.key)})`;
				return { read: isUntyped(spelledType(dynTarget)) ? code : this.fromAnyCode(code, dynTarget, true), directField: false };
			}
			case 'eventValue':
				return { read: isUntyped(spelledType(readTarget)) ? `${value}.${plan.key}` : this.fromAny(`${value}.${plan.key}`, readTarget), directField: false };
			case 'typed': {
				const bridged = this.core?.kotlinDestructuredCore?.(source, plan.key, value, readTarget, el) ?? this.native?.kotlinDestructuredNative?.(source, plan.key, value, readTarget) ?? null;
				return bridged !== null ? { read: bridged, directField: false } : { read: `${value}.${ident(plan.key)}`, directField: true };
			}
		}
	},
};
