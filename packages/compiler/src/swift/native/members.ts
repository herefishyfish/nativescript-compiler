// Native members as Swift: protocol requirements, property reads, chains of optional reads and enum members.
import ts from 'typescript';
import { DEPLOYMENT, NUMBERS, base, bridge, onlyTested, optional, tested, unboxed } from './bridging.ts';
import { openSwiftChain, optionalType, RT } from '../syntax.ts';
import type { NativeAPI } from './api.ts';
import { enumModule, lookupClass, lookupEnum, lookupMember, lookupStruct, type NativeMethod, type NativeProperty, type SwiftType } from './sdk.ts';
import { isStatic } from '../../semantics/throws.ts';
import { rethrowUnlessRefused } from '../../semantics/refusals.ts';
import { isAppDeclaredProperty } from '../../semantics/destructuring.ts';
import { isWriteTarget, appMember } from '../../semantics/ast.ts';
import { symbolField } from '../../semantics/spelled.ts';
import { isNamed, isUntyped, spelledType } from '../../semantics/types.ts';

export const nativeMembersMethods = {
	/**
	 * An app class's method implementing a native protocol's (`collectionViewNumberOfItemsInSection` of a
	 * UICollectionViewDataSource), which Swift declares and calls by the protocol's name.
	 */
	protocolRequirement(this: NativeAPI, name: ts.MemberName): NativeMethod | NativeProperty | null {
		const decl = this.t.checker.getSymbolAtLocation(name)?.declarations?.[0];
		if (!decl || !ts.isMethodDeclaration(decl) || !ts.isClassLike(decl.parent) || isStatic(decl) || !this.classExtendsNative(decl.parent)) return null;
		for (const p of this.adoptedProtocols(decl.parent)) {
			const m = this.found(lookupMember(p.module, p.name, name.getText(), false));
			if (m) return m;
		}
		return null;
	},

	/** The Objective-C protocols a class adopts: `implements`, `@ObjCClass(…)` and `ObjCProtocols`. */
	adoptedProtocols(this: NativeAPI, cls: ts.ClassLikeDeclaration): { module: string; name: string; swift: string }[] {
		const t = this.t;
		const protocols: { module: string; name: string; swift: string }[] = [];
		const addProtocol = (e: ts.Expression) => {
			if (ts.isConditionalExpression(e)) {
				const m = /MajorVersion\s*(>=|>|<=|<)\s*(\d+(?:\.\d+)?)/.exec(e.condition.getText());
				if (m) {
					const ver = parseFloat(m[2]);
					const ok = m[1] === '>=' ? DEPLOYMENT >= ver : m[1] === '>' ? DEPLOYMENT > ver : m[1] === '<=' ? DEPLOYMENT <= ver : DEPLOYMENT < ver;
					addProtocol(ok ? e.whenTrue : e.whenFalse);
					return;
				}
			}
			const p = this.symbolModule(t.resolve(e));
			const pc = p && lookupClass(p.module, p.name);
			if (!p || !pc || pc.kind !== 'protocol') throw t.error(e, `${e.getText()} (not an Objective-C protocol)`, 'native');
			if (!protocols.some((x) => x.name === p.name)) protocols.push({ ...p, swift: pc.swift });
		};
		for (const i of cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ImplementsKeyword)?.types ?? []) addProtocol(i.expression);
		for (const d of ts.getDecorators(cls) ?? []) if (ts.isCallExpression(d.expression) && d.expression.expression.getText() === 'ObjCClass') d.expression.arguments.forEach(addProtocol);
		const listed = cls.members.find((m): m is ts.PropertyDeclaration => ts.isPropertyDeclaration(m) && m.name.getText() === 'ObjCProtocols' && ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword) === true);
		if (listed?.initializer && ts.isArrayLiteralExpression(listed.initializer)) for (const e of listed.initializer.elements) addProtocol(e);
		return protocols;
	},

	/** The property named `n` that a native base or an adopted protocol declares (`UIApplicationDelegate.window`), if any. */
	nativeProperty(this: NativeAPI, base: { module: string; name: string }, protocols: { module: string; name: string }[], n: string) {
		const fromBase = this.found(lookupMember(base.module, base.name, n, false));
		const native = fromBase?.kind === 'property' ? fromBase : (protocols.map((p) => lookupMember(p.module, p.name, n, false)).find((m) => m?.kind === 'property') ?? fromBase);
		return { native: native?.kind === 'property' ? native : null, viaProtocol: native !== fromBase };
	},

	/** Whether a getter of a class extending a native one is a native property's, which Swift types as the SDK does. */
	nativeGetter(this: NativeAPI, get: ts.GetAccessorDeclaration): boolean {
		return this.nativeGetterType(get) !== null;
	},

	/** The Swift type of the native property a getter of a class extending a native one is (`UIWindow?` of `window`), or null. */
	nativeGetterType(this: NativeAPI, get: ts.GetAccessorDeclaration): SwiftType | null {
		const cls = get.parent;
		const heritage = ts.isClassLike(cls) ? cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0] : undefined;
		const base = heritage && this.symbolModule(this.t.resolve(heritage.expression));
		return (base && this.nativeProperty(base, this.adoptedProtocols(cls as ts.ClassLikeDeclaration), get.name.getText()).native?.type) || null;
	},

	/** A call of an app class's override of its native base's method: Swift calls it by the native signature. */
	overrideCall(this: NativeAPI, e: ts.CallExpression): boolean {
		return ts.isPropertyAccessExpression(e.expression) && appMember(e.expression.name, this.t.checker) && this.nativeOverride(e.expression.name);
	},

	/** An app class's override of its native base's method (`setViewControllersAnimated` in a UINavigationController subclass): called by the native name. */
	nativeOverride(this: NativeAPI, name: ts.Node): boolean {
		const decl = this.t.checker.getSymbolAtLocation(name)?.declarations?.[0];
		if (!decl || !ts.isMethodDeclaration(decl) || !ts.isClassLike(decl.parent)) return false;
		const base = this.nativeBase(this.t.checker.getTypeAtLocation(decl.parent));
		return !!base && !!lookupMember(base.module, base.name, decl.name.getText(), false);
	},

	/** The Swift type of a native property or struct field a read reaches (null for anything else, or a property newer than the deployment target). */
	propertyType(this: NativeAPI, e: ts.PropertyAccessExpression): SwiftType | null {
		try {
			if (appMember(e.name, this.t.checker) || (ts.isIdentifier(e.expression) && this.t.untypedLetReceiver(e.expression))) return null;
			const r = this.receiver(e.expression);
			if (!r) return null;
			const struct = !r.isStatic && lookupStruct(r.module, r.name);
			if (struct) return struct.fields[e.name.text] ?? null;
			const m = lookupMember(r.module, r.name, e.name.text, r.isStatic);
			return m && m.kind === 'property' && !(m.introduced && parseFloat(m.introduced) > DEPLOYMENT) ? m.type : null;
		} catch (e) {
			rethrowUnlessRefused(e);
			return null;
		}
	},

	/** `x.prop` and `X.classProp` on native types; also enum members (`UIViewContentMode.Center`). */
	property(this: NativeAPI, e: ts.PropertyAccessExpression): string | null {
		const enumCase = this.enumMember(e);
		if (enumCase) return enumCase;
		if (appMember(e.name, this.t.checker)) return null;
		if (ts.isIdentifier(e.expression) && this.t.untypedLetReceiver(e.expression)) return null;
		const either = this.eitherRead(e);
		if (either) return either;
		const r = this.receiver(e.expression);
		if (!r) return null;
		const struct = !r.isStatic && lookupStruct(r.module, r.name);
		if (struct) {
			const field = struct.fields[e.name.text];
			if (!field) throw this.t.error(e, `${r.name}.${e.name.text} (not a field of ${struct.swift})`, 'native');
			if (e.questionDotToken || ts.isOptionalChain(e)) return this.chainEnd(e, `${this.chainHead(e.expression)}${e.name.text}`, field);
			return this.fromSwift(`${this.t.expr(e.expression)}.${e.name.text}`, field, e);
		}
		const collection = !r.isStatic ? this.collectionMember(e.expression, e.name.text, null, e) : null;
		if (collection) return collection;
		const propName = r.name === 'UIImagePickerController' && e.name.text === 'allowsImageEditing' ? 'allowsEditing' : e.name.text;
		const m = this.found(lookupMember(r.module, r.name, propName, r.isStatic));
		if (!m) {
			// A plugin's typings can reference a deprecated ObjC property removed in a newer pod SDK (e.g. Firebase iOS 11+):
			// when the class itself is present and `.d.ts` declared the property, read it as absent (nil / undefined).
			if (this.t.pluginFiles.has(e.getSourceFile()?.fileName ?? this.t.currentFile ?? '') && lookupClass(r.module, r.name) && this.t.resolve(e.name)?.declarations?.some((d) => d.getSourceFile().isDeclarationFile)) {
				return this.t.undefinedValue(this.t.typeOf(e));
			}
			throw this.t.error(e, `${r.name}.${e.name.text} (${this.noCounterpart(r.module)})`, 'native');
		}
		// A property newer than the deployment target, read (core's feature test `x.newProperty !== undefined`): undefined on an older OS, as script reads it there.
		const newer = m.kind === 'property' && m.introduced && parseFloat(m.introduced) > DEPLOYMENT && !this.t.availabilityChecked(parseFloat(m.introduced)) ? parseFloat(m.introduced) : 0;
		const absent = newer && !e.questionDotToken && !ts.isOptionalChain(e) && !isWriteTarget(e) ? this.t.undefinedValue(this.t.typeOf(e)) : null;
		if (!absent) this.checkAvailable(m, e, `${r.name}.${e.name.text}`);
		if ((e.questionDotToken || ts.isOptionalChain(e)) && !r.isStatic && m.kind === 'property') return this.chainEnd(e, `${this.chainHead(e.expression)}${m.swift}`, m.type);
		const target = r.isStatic ? this.className(lookupClass(r.module, r.name)!) : this.unwrapped(e.expression);
		if (absent && m.kind === 'property') {
			const read = this.fromSwift(`${target}.${m.swift}`, m.type, e);
			const throws = !r.isStatic && this.t.receiverThrows(e.expression);
			return `${throws ? '(try ' : ''}{ () ${throws ? 'throws ' : ''}-> ${this.t.typeOf(e)} in if #available(iOS ${newer}, *) { return ${read} } else { return ${absent} } }()${throws ? ')' : ''}`;
		}
		if (m.kind === 'property') return this.fromSwift(`${target}.${m.swift}`, m.type, e);
		// A no-argument method read as a property in the d.ts (`UIColor.redColor` is a class property there).
		if (m.kind === 'method' && !m.params.length) return this.fromSwift(`${target}.${m.swift}()`, m.returns, e);
		if (m.kind === 'init' && !m.params.length) return this.fromSwift(`${target}()`, m.returns, e);
		// A method tested for (`x.method && x.method(y)`): whether the object has it, as the runtime finds it on the object.
		if (m.kind === 'method' && tested(e)) return `${r.isStatic ? `(${target}.self as AnyObject)` : target}.responds(to: NSSelectorFromString(${JSON.stringify(m.selector)}))`;
		throw this.t.error(e, `${r.name}.${e.name.text} read as a value`, 'native');
	},

	/** A destructured property read (`const { x, y } = cgPoint`, `const { hidden } = uiView`) routed through the same SDK lookup & `fromSwift` bridging as `property()`. */
	swiftDestructuredNative(this: NativeAPI, source: ts.Type, key: string, value: string, targetType: string, el: ts.BindingElement): string | null {
		if (isAppDeclaredProperty(source, key)) return null;
		const r = this.receiverOfType(source);
		if (!r) return null;
		const struct = lookupStruct(r.module, r.name);
		if (struct) {
			const field = struct.fields[key];
			return field ? this.fromSwift(`${value}.${key}`, field, el, targetType) : null;
		}
		const propName = r.name === 'UIImagePickerController' && key === 'allowsImageEditing' ? 'allowsEditing' : key;
		const m = this.found(lookupMember(r.module, r.name, propName, false));
		if (!m) return null;
		const newer = m.kind === 'property' && m.introduced && parseFloat(m.introduced) > DEPLOYMENT && !this.t.availabilityChecked(parseFloat(m.introduced)) ? parseFloat(m.introduced) : 0;
		const absent = newer ? this.t.undefinedValue(targetType) : null;
		if (!absent) this.checkAvailable(m, el, `${r.name}.${key}`);
		if (absent && m.kind === 'property') {
			const read = this.fromSwift(`${value}.${m.swift}`, m.type, el, targetType);
			return `{ () -> ${targetType} in if #available(iOS ${newer}, *) { return ${read} } else { return ${absent} } }()`;
		}
		if (m.kind === 'property') return this.fromSwift(`${value}.${m.swift}`, m.type, el, targetType);
		if (m.kind === 'method' && !m.params.length) return this.fromSwift(`${value}.${m.swift}()`, m.returns, el, targetType);
		return null;
	},

	/** When a property access reads a 0-arg native method (which `property()` invokes directly), return its result type. */
	propertyReturnType(this: NativeAPI, e: ts.PropertyAccessExpression): string | null {
		const r = this.receiver(e.expression);
		if (!r) return null;
		const m = lookupMember(r.module, r.name, e.name.text, r.isStatic);
		if (!m || m.kind !== 'method' || m.params.length) return null;
		return m.returns;
	},

	/**
	 * A native receiver read without `?.` that TypeScript types as possibly
	 * null (an app checked without strictNullChecks): JavaScript would throw on
	 * null, so Swift unwraps. The cast makes the unwrap valid whether or not
	 * Swift has the value as optional.
	 */
	unwrapped(this: NativeAPI, x: ts.Expression): string {
		const checked = this.t.presentTypedReceiver(x);
		if (checked) return checked;
		const code = this.t.expr(x);
		const t = this.t.typeOf(x);
		const erased = isUntyped(spelledType(t)) || isUntyped(spelledType(this.t.declaredTypeOf(x) ?? '')) ? this.erasedReceiver(x, code) : null;
		if (erased) return erased;
		// `x?.objectForKey(k)`: the chain continues past a value Swift may hold as optional.
		const p = x.parent;
		if (ts.isPropertyAccessExpression(p) && p.expression === x && p.questionDotToken && !isUntyped(spelledType(t)) && !t.includes('->')) return `(${code} as ${t.replace(/\?$/, '')}?)?`;
		const held = this.t.marks.markOf(code);
		if (held?.op === 'helper' && held.name === 'jsUnwrap') return code;
		if (this.t.givesUndefined(x) && !isUntyped(spelledType(t)) && !t.includes('->')) return this.t.marks.unwrappedCode(`(${code} as ${optionalType(t.replace(/[?!]$/, ''))})`);
		if (!t.endsWith('?') || isUntyped(spelledType(t)) || t.includes('->')) return code;
		return this.t.marks.unwrappedCode(`(${code} as ${t})`);
	},

	/**
	 * A native object Swift holds untyped though TypeScript knows its class (`this.native` of a
	 * `Handler<T extends GestureHandler>`, a field of the generic base typed `T`): the object as that class.
	 */
	erasedReceiver(this: NativeAPI, x: ts.Expression, code: string): string | null {
		const c = this.t.checker;
		const t = c.getNonNullableType(c.getTypeAtLocation(x));
		const untypedHeld = isUntyped(spelledType(this.t.declaredTypeOf(x) ?? '')) || isUntyped(spelledType(this.t.typeOf(x)));
		if (!(t.flags & ts.TypeFlags.TypeParameter) && !untypedHeld) return null;
		const r = this.receiver(x);
		const cls = r && !r.isStatic ? lookupClass(r.module, r.name) : null;
		if (!cls || (['NSDictionary', 'NSArray', 'NSSet'].includes(cls.swift) && this.t.typeOf(x).startsWith('['))) return null;
		return `(${RT.jsFlat}(${code}) as! ${cls.kind === 'protocol' ? `any ${this.className(cls)}` : this.className(cls)})`;
	},

	/**
	 * The receiver of `x?.member` up to the member, as Swift continues an
	 * optional chain: `?.` past an optional link, `.` past a member Swift has
	 * as non-optional, and a value outside a chain cast to optional, which is
	 * valid whether Swift has it as optional, implicitly unwrapped or neither
	 * (a kit member TypeScript declares non-null may be optional in Swift).
	 */
	chainHead(this: NativeAPI, x: ts.Expression): string {
		let inner = x;
		while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
		if (ts.isCallExpression(inner) || (ts.isPropertyAccessExpression(inner) && ts.isOptionalChain(inner))) {
			const own = ts.isPropertyAccessExpression(inner) ? this.memberType(inner) : null;
			this.keepOptional.add(inner);
			try {
				const code = this.t.expr(x);
				// A field redeclared with a native type over its base's untyped one (`nativeViewProtected: UIView`).
				const t = this.t.typeOf(x).replace(/[?!]$/, '');
				if (ts.isPropertyAccessExpression(inner) && isUntyped(spelledType(this.t.declaredTypeOf(inner))) && /^[A-Z]\w*$/.test(t) && this.receiver(x)) return `(${code} as? ${t})?.`;
				if (ts.isCallExpression(inner) && !this.t.typeOf(x).endsWith('?') && !this.t.typeOf(x).endsWith('!') && /^[A-Z]\w*$/.test(t)) return `(${code} as ${t}?)?.`;
				return `${code}${this.chainDot(inner, code, own)}`;
			} finally {
				this.keepOptional.delete(inner);
			}
		}
		const t = this.t.typeOf(x);
		if (isUntyped(spelledType(t)) || isUntyped(spelledType(this.t.declaredTypeOf(inner) ?? ''))) {
			const r = this.receiver(x);
			const cls = r && !r.isStatic ? lookupClass(r.module, r.name) : null;
			if (cls) return `(${RT.jsFlat}(${this.t.expr(x)}) as? ${cls.kind === 'protocol' ? `any ${this.className(cls)}` : this.className(cls)})?.`;
			if (!isUntyped(spelledType(t))) return `(${RT.jsFlat}(${this.t.expr(x)}) as? ${t.replace(/[?!]$/, '')})?.`;
			return `${this.t.expr(x)}?.`;
		}
		if (t.endsWith('!')) return `${this.t.expr(x)}?.`;
		if (ts.isElementAccessExpression(inner) && !!symbolField(this.t, inner)) return `(${this.t.expr(x)} as? ${t.replace(/[?!]$/, '')})?.`;
		return `(${this.t.expr(x)} as ${optionalType(t)})?.`;
	},

	/**
	 * The Swift member-access operator (`.` or `?.`) to continue an optional chain past a native link `x` (`code`):
	 * `.` when `x` is a non-optional native method result or non-optional native property inside an open chain, `?.` otherwise.
	 */
	chainDot(this: NativeAPI, x: ts.Expression, code: string, resolvedOwn?: SwiftType | null): '.' | '?.' {
		const inner = ts.skipParentheses(x);
		if (!ts.isOptionalChain(inner)) return '?.';
		if (ts.isCallExpression(inner)) {
			const ret = this.methodReturns(inner);
			return ret !== null && !optional(ret) ? '.' : '?.';
		}
		if (ts.isPropertyAccessExpression(inner)) {
			const own = resolvedOwn !== undefined ? resolvedOwn : this.memberType(inner);
			return own !== null && !optional(own) && !this.foundationSetLink(inner, own) && (openSwiftChain(code) || this.receiver(inner.expression)?.isStatic) ? '.' : '?.';
		}
		return '?.';
	},

	/** `x?.prop` of a native property on a receiver Swift holds as optional (`receiver`): its Swift name, a number as script reads it; null for anything else. */
	chainedProperty(this: NativeAPI, e: ts.PropertyAccessExpression, receiver: string, dot = '?.'): string | null {
		const type = this.memberType(e);
		if (type === null || this.receiver(e.expression)?.isStatic) return null;
		const r = this.receiver(e.expression)!;
		const m = lookupMember(r.module, r.name, e.name.text, false);
		const chained = `${receiver}${dot}${m && m.kind === 'property' ? m.swift : e.name.text}`;
		const b = base(type);
		return NUMBERS.has(b) && b !== 'Double' && b !== 'TimeInterval' && isNamed(spelledType(this.t.typeOf(e)), 'Double', false) ? `(${chained}).map { Double($0) }` : chained;
	},

	/**
	 * A native property or method result Swift has optional where TypeScript declares it present
	 * (`player.currentItem.presentationSize`, `NSURL.URLWithString(s).absoluteString`), whose member is read without
	 * `?.`: a missing one throws JavaScript's TypeError (`jsUnwrap`) instead of trapping on a force-unwrap.
	 */
	optionalRead(this: NativeAPI, e: ts.Expression): boolean {
		if (ts.isOptionalChain(e)) return false;
		const p = ts.walkUpParenthesizedExpressions(e.parent);
		const receiver = (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && ts.skipOuterExpressions(p.expression, ts.OuterExpressionKinds.Parentheses) === e && !p.questionDotToken && !ts.isOptionalChain(p);
		if (!receiver && !(this.t.lenient && this.t.looseTolerated(e))) return false;
		const swift = ts.isPropertyAccessExpression(e) ? this.memberType(e) : ts.isCallExpression(e) ? this.methodReturns(e) : null;
		return !!swift && optional(swift);
	},

	/** A native call Swift declares to give a value it never lacks (`NSIndexPath.indexPathForRowInSection(…)`, an initializer that cannot fail). */
	presentResult(this: NativeAPI, call: ts.Expression): boolean {
		if (!ts.isCallExpression(call) || ts.isOptionalChain(call)) return false;
		const callee = call.expression;
		if (!ts.isPropertyAccessExpression(callee) || appMember(callee.name, this.t.checker)) return false;
		const r = this.receiver(callee.expression);
		if (!r) return false;
		const m = lookupMember(r.module, r.name, callee.name.text, r.isStatic);
		return !!m && (m.kind === 'method' || m.kind === 'init') && !!m.returns && m.returns !== 'Void' && !optional(m.returns);
	},

	/** The Swift type of a native property or struct field `x.name`, or null for anything else. */
	memberType(this: NativeAPI, e: ts.PropertyAccessExpression): SwiftType | null {
		if (appMember(e.name, this.t.checker)) return null;
		const r = this.receiver(e.expression);
		if (!r) return null;
		const struct = !r.isStatic && lookupStruct(r.module, r.name);
		if (struct) return struct.fields[e.name.text] ?? null;
		const m = lookupMember(r.module, r.name, e.name.text, r.isStatic);
		return m?.kind === 'property' ? m.type : null;
	},

	/** The Swift type a native instance method call `x.m()` returns, or null for anything else. */
	methodReturns(this: NativeAPI, call: ts.CallExpression): SwiftType | null {
		const callee = call.expression;
		if (!ts.isPropertyAccessExpression(callee) || appMember(callee.name, this.t.checker)) return null;
		const r = this.receiver(callee.expression);
		if (!r || r.isStatic) return null;
		const m = lookupMember(r.module, r.name, callee.name.text, false);
		return m?.kind === 'method' ? m.returns : null;
	},

	/** The value an optional chain ending in a native member of Swift type `type` reads, as TypeScript types it. */
	chainEnd(this: NativeAPI, e: ts.PropertyAccessExpression, chained: string, type: SwiftType): string {
		const b = base(type);
		// A Swift collection TypeScript reads as its Foundation class (`Set<NSUserActivity>` as `NSSet`), or a `Date` read as `JSDate`.
		const tsT = this.t.typeOf(e);
		const bridged = bridge(chained, optionalType(type), optionalType(tsT.replace(/[?!]$/, '')));
		const code = bridged ?? (b === 'Date' && base(tsT) === 'JSDate' ? `(${chained}).map { JSDate($0) }` : NUMBERS.has(b) && b !== 'Double' && b !== 'TimeInterval' && isNamed(spelledType(tsT), 'Double', false) ? `(${chained}).map { Double($0) }` : chained);
		// A link the chain continues past stays Swift's, apart from a Swift set read as `NSSet`, whose members the chain reads
		// are the class's (`allObjects`); the chain's value is a number as script reads it, still optional.
		if (this.keepOptional.has(e)) return ts.isPropertyAccessExpression(e.parent) && e.parent.expression === e ? (this.foundationSetLink(e, type) ? bridged! : chained) : code;
		const coalesced = ts.isBinaryExpression(e.parent) && e.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && e.parent.left === e;
		const tsType = this.t.typeOf(e);
		if (coalesced || tsType.endsWith('?') || isUntyped(spelledType(tsType)) || onlyTested(e)) return code;
		if (this.t.lenient) {
			// Lenient code: where the chain stops, a string, number or boolean is what undefined converts to, and an object is
			// undefined, which an object declaration holds.
			if (['String', 'Double', 'Bool'].includes(tsType)) return this.t.undefinedAs(code, tsType);
			if (this.t.lenientRef(tsType) !== tsType) return this.t.marks.implicitOf(code);
			// An enum compared (`traits?.horizontalSizeClass === Compact`): Swift compares the optional, which nil equals no case of.
			if (this.isEnumType(b) && this.enumCompared(e)) return code;
		}
		return this.t.marks.unwrappedCode(`(${code})`);
	},

	/** A native member Swift has as a `Set<T>` that TypeScript reads as Foundation's `NSSet`. */
	foundationSetLink(this: NativeAPI, e: ts.PropertyAccessExpression, type: SwiftType): boolean {
		return /^Set<.+>$/.test(base(type)) && bridge('', optionalType(type), optionalType(this.t.typeOf(e).replace(/[?!]$/, ''))) !== null;
	},

	/** Whether `e` is compared for equality with a case of a native enum (`traits?.horizontalSizeClass === Compact`), not with a number. */
	enumCompared(this: NativeAPI, e: ts.Expression): boolean {
		let x: ts.Node = e;
		while (ts.isParenthesizedExpression(x.parent)) x = x.parent;
		const p = x.parent;
		if (!ts.isBinaryExpression(p) || ![ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(p.operatorToken.kind)) return false;
		const other = ts.skipOuterExpressions(p.left === x ? p.right : p.left, ts.OuterExpressionKinds.Parentheses);
		return ts.isPropertyAccessExpression(other) && !!this.enumMember(other);
	},

	/** What `read` translates `e` to, an optional chain's end read as the optional it is. */
	readOptional(this: NativeAPI, e: ts.Node, read: () => string): string {
		this.keepOptional.add(e);
		try {
			return read();
		} finally {
			this.keepOptional.delete(e);
		}
	},

	/**
	 * Foundation's collection methods on what Swift imports as its own
	 * collections (`NSArray` as `[T]`, `NSDictionary` as `[K: V]`).
	 */
	collectionMember(this: NativeAPI, target: ts.Expression, name: string, args: readonly ts.Expression[] | null, read: ts.Expression): string | null {
		const st = this.t.typeOf(target).replace(/\?$/, '');
		const isArray = /^\[[^:]*\]$/.test(st),
			isDict = /^\[.*:.*\]$/.test(st);
		if (!isArray && !isDict) return null;
		const recv = this.unwrapped(target);
		// An element of `NSArray<UIViewReservedRegion>`, which Swift has as `[Any]`: the native class the declaration names.
		const element = isArray ? this.type(this.t.checker.getNonNullableType(this.t.checker.getTypeAtLocation(read))) : null;
		const cls = element && /^[A-Za-z_][\w.]*$/.test(element) && !this.isEnumType(element) && !this.isStructType(element) ? element : null;
		const result = (code: string) => (cls ? this.t.marks.castCode(unboxed(this.t.marks, code), cls, 'as?') : code);
		// `xs?.count`: the chain's count, when there is one.
		const count = recv.endsWith('?') ? `(${recv}.count).map { Double($0) }` : `Double(${recv}.count)`;
		if (isArray) {
			// `xs?.count`: undefined, read as a number, where the array is missing.
			if (args === null && name === 'count') return recv.endsWith('?') ? `(${count} ?? .nan)` : count;
			if (args === null && name === 'firstObject') return result(this.t.marks.castCode(`${recv}.first`, 'Any', 'as'));
			if (args === null && name === 'lastObject') return result(this.t.marks.castCode(`${recv}.last`, 'Any', 'as'));
			if (args && name === 'objectAtIndex') return cls ? `(${recv}[Int(${this.t.expr(args[0])})] as! ${cls})` : this.t.marks.castCode(`${recv}[Int(${this.t.expr(args[0])})]`, 'Any', 'as');
			if (args && !args.length && name === 'mutableCopy') return `NSMutableArray(array: ${recv})`;
			// By Foundation's own lookup: isEqual:, and NSNotFound where the array lacks the object.
			if (args && name === 'indexOfObject' && args.length === 1 && !recv.endsWith('?')) return `Double((${recv} as NSArray).index(of: ${this.t.coerce(args[0], 'Any?')} as Any))`;
		}
		if (isDict) {
			if (args === null && name === 'count') return count;
			// Typed `[Any]`, as an element read from it (`allKeys.objectAtIndex(i) as Any?`) would otherwise make Swift infer the map's result optional.
			if (args === null && name === 'allKeys') return `(${recv}.keys.map { $0 as Any } as [Any])`;
			if (args === null && name === 'allValues') return `(${recv}.values.map { $0 as Any } as [Any])`;
			if (args && !args.length && name === 'mutableCopy') return `NSMutableDictionary(dictionary: ${recv})`;
			// An untyped key (one of `allKeys`) has no Swift key type: Foundation's own lookup by isEqual:, nil where the dictionary lacks it.
			if (args && name === 'objectForKey' && ['Any', 'Any?'].includes(this.t.typeOf(args[0]))) return `(${recv} as NSDictionary).object(forKey: ${this.t.coerce(args[0], 'Any?')} as Any)`;
			if (args && (name === 'objectForKey' || name === 'valueForKey')) return this.t.marks.castCode(`${recv}[${this.t.expr(args[0])}]`, 'Any', 'as');
		}
		return null;
	},

	enumMember(this: NativeAPI, e: ts.PropertyAccessExpression): string | null {
		const sym = this.t.resolve(e.expression);
		const ambientEnum = (!sym && ts.isIdentifier(e.expression) && this.t.pluginFiles.has(e.getSourceFile().fileName)) || (!!sym && !!(sym.flags & ts.SymbolFlags.Variable));
		if (!ambientEnum && (!sym || !(sym.flags & ts.SymbolFlags.Enum))) return null;
		const native = sym ? this.symbolModule(sym) : ts.isIdentifier(e.expression) ? this.globalNative(e.expression.text) : null;
		if (!native) return null;
		const en = lookupEnum(native.module, native.name);
		if (ambientEnum && !en) return null;
		const c = en?.cases[e.name.text] ?? (e.name.text.length ? en?.cases[e.name.text[0].toLowerCase() + e.name.text.slice(1)] : undefined);
		const enMod = enumModule(native.module, native.name) ?? native.module;
		this.uses(enMod);
		const enSwift = en?.swift ? this.qualifyNative(enMod, en.swift) : en?.swift;
		// An option set's zero member has no Swift case: it is the empty set.
		if (en && !c && en.kind === 'options' && this.t.checker.getConstantValue(e) === 0) return `${enSwift}([])`;
		// A C enum Swift imports as constants of no table (`qos_class_t.QOS_CLASS_DEFAULT`) where a number goes: its value, as the runtime gives it.
		const value = this.t.checker.getConstantValue(e);
		if (en && !c && typeof value === 'number') {
			this.typeAvailable(en);
			return en.kind === 'options' ? `${enSwift}(rawValue: ${value})` : `${RT.jsNativeEnum}(${enSwift}.self, ${value})`;
		}
		if (!en && typeof value === 'number' && (this.t.checker.getContextualType(e)?.flags ?? 0) & ts.TypeFlags.NumberLike) return `Double(${value})`;
		if (!en || !c) {
			if (ambientEnum) return null;
			throw this.t.error(e, `${native.name}.${e.name.text} (no Swift counterpart)`, 'native');
		}
		this.typeAvailable(en);
		const rawCase = !enSwift ? c.swift : `${enSwift}.${c.swift}`;
		if (ambientEnum && en.raw && enSwift) {
			const tsType = this.t.typeOf(e);
			if (tsType === 'Double' || isUntyped(spelledType(tsType))) return `Double(${rawCase}.rawValue)`;
		}
		return rawCase;
	},

	/** A native ObjC/Swift enum case read by runtime name (`AWSRegionType[region]`, `UIViewContentMode[mode]`). */
	enumCaseByName(this: NativeAPI, e: ts.ElementAccessExpression): string | null {
		const sym = this.t.resolve(e.expression);
		const ambientEnum = (!sym && ts.isIdentifier(e.expression) && this.t.pluginFiles.has(e.getSourceFile().fileName)) || (!!sym && !!(sym.flags & ts.SymbolFlags.Variable));
		if (!ambientEnum && (!sym || !(sym.flags & ts.SymbolFlags.Enum))) return null;
		const native = sym ? this.symbolModule(sym) : ts.isIdentifier(e.expression) ? this.globalNative(e.expression.text) : null;
		if (!native) return null;
		const en = lookupEnum(native.module, native.name);
		if (!en || !en.swift || !Object.keys(en.cases).length) return null;
		const enMod = enumModule(native.module, native.name) ?? native.module;
		this.uses(enMod);
		this.typeAvailable(en);
		const enSwift = this.qualifyNative(enMod, en.swift);
		const asRaw = !!en.raw && (ambientEnum || this.t.typeOf(e) === 'Double' || isUntyped(spelledType(this.t.typeOf(e))));
		const seen = new Set<string>();
		const arms: string[] = [];
		for (const [jsName, c] of Object.entries(en.cases)) {
			const keys = [...new Set([jsName, c.swift, ...(jsName.length ? [jsName[0].toUpperCase() + jsName.slice(1)] : [])])].filter((k) => !seen.has(k));
			if (!keys.length) continue;
			for (const k of keys) seen.add(k);
			const val = asRaw ? `Double(${enSwift}.${c.swift}.rawValue)` : `${enSwift}.${c.swift}`;
			arms.push(`case ${keys.map((k) => JSON.stringify(k)).join(', ')}: return ${val}`);
		}
		if (!arms.length) return null;
		const ret = asRaw ? 'Any?' : `${enSwift}?`;
		const lookup = `({ (__k: String) -> ${ret} in switch __k { ${arms.join('; ')}; default: return nil } }(${this.t.propertyKey(e.argumentExpression)}))`;
		const site = this.t.typeOf(e);
		return isUntyped(spelledType(site)) || site.endsWith('?') ? lookup : this.t.convert(lookup, ret, site);
	},

	/** Swift property name for a native receiver's JS property key (e.g. `WKWebView['inspectable']` -> `isInspectable`), or null. */
	swiftPropertyName(this: NativeAPI, target: ts.Expression, name: string): string | null {
		const r = this.receiver(target);
		if (!r) return null;
		const m = lookupMember(r.module, r.name, name, r.isStatic);
		return m?.kind === 'property' ? m.swift : null;
	},
};
