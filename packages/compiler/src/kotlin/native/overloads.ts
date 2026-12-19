// Which Java overload a call takes, chosen by its arguments' TypeScript types.
import ts from 'typescript';
import { ACC_INTERFACE, ACC_PROTECTED, ACC_VARARGS, javaTypeName, signatureTypes, type JavaMember } from './classfiles.ts';
import type { AndroidNativeAPI } from './api.ts';
import { BOXED_NUMBERS, FRACTION_RANK, NATIVE_BUFFER_TYPES, NUMBER_RANK, NUMERIC, atom, extensionClasses, numericLiteral, type Callable, type Kind } from './bridging.ts';
import { argumentSlot, place } from '../../semantics/placement.ts';
import { cast, ident, kotlinString, RT } from '../syntax.ts';
import { rethrowUnlessRefused } from '../../semantics/refusals.ts';
import { isKit, isUntyped, spelledType } from '../../semantics/types.ts';
import { Integrality } from './integral.ts';

export const nativeOverloadsMethods = {
	kind(this: AndroidNativeAPI, e: ts.Expression): Kind {
		while (ts.isParenthesizedExpression(e)) e = e.expression;
		const self = this.extensionOfThis(e);
		if (self) return { kind: 'object', classes: extensionClasses(self) };
		const own = this.ownMember(e);
		if (own && !own.fn) return this.kindOfType(this.t.checker.getTypeAtLocation(own.p.name!), e);
		const made = ts.isNewExpression(e) ? this.extensionNamed(e.expression) : null;
		if (made) return { kind: 'object', classes: extensionClasses(made) };
		if (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === 'undefined')) return { kind: 'null' };
		// `x as never` passes x as it is: the Java classes or primitive kind its operand has pick the overload.
		if (ts.isAsExpression(e) && this.t.checker.getTypeAtLocation(e).flags & ts.TypeFlags.Never) {
			if (this.isBuffer(e)) return { kind: 'object', classes: ['java/nio/ByteBuffer'] };
			const inner = this.t.checker.getNonNullableType(this.t.checker.getTypeAtLocation(e.expression));
			const classes = (inner.isUnion() ? inner.types : [inner]).flatMap((p) => this.classesOf(p) ?? []);
			if (classes.length) return { kind: 'object', classes };
			return this.kind(e.expression);
		}
		const forced = this.forced(e);
		if (forced) return { kind: 'number', forced: forced.desc };
		const literal = numericLiteral(e);
		if (literal !== null) return { kind: 'number', literal };
		if (ts.isStringLiteralLike(e)) return { kind: 'string', literal: e.text };
		const heldArr = ts.isIdentifier(e) ? this.t.createdArrays.get(this.t.resolve(e)!) : undefined;
		if (heldArr) return this.kindOfDescriptor(heldArr.desc);
		const type = this.t.checker.getTypeAtLocation(e);
		// A Java member read through an untyped package root: the type Java gives it.
		if (type.flags & ts.TypeFlags.Any) {
			const raw = this.raw(e) ?? this.createdArray(e);
			if (raw) return this.kindOfDescriptor(raw.desc);
		}
		const k = this.kindOfType(type, e);
		return k.kind === 'number' && this.wholeNumber(e) ? { ...k, integral: true } : k;
	},

	/** A number that is whole wherever it runs (integral.ts); any other may have a fraction, and takes a Java overload as a double. */
	wholeNumber(this: AndroidNativeAPI, e: ts.Expression): boolean {
		this.integrality ??= new Integrality(this.t.checker, this.t.sourceFiles, (x) => {
			if (!ts.isPropertyAccessExpression(x) && !(ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression))) return null;
			try {
				const raw = this.raw(x);
				return raw ? raw.desc.length === 1 && 'BSIJC'.includes(raw.desc) : null;
			} catch (err) {
				rethrowUnlessRefused(err);
				return null;
			}
		});
		return this.integrality.whole(e);
	},

	/** An ArrayBuffer or a typed array (through `as never`): its bytes are what a ByteBuffer parameter takes, as NativeScript passes them. */
	isBuffer(this: AndroidNativeAPI, e: ts.Expression): boolean {
		while (ts.isParenthesizedExpression(e)) e = e.expression;
		const c = this.t.checker;
		const type = c.getNonNullableType(c.getTypeAtLocation(ts.isAsExpression(e) && c.getTypeAtLocation(e).flags & ts.TypeFlags.Never ? e.expression : e));
		const parts = type.isUnion() ? type.types : [type];
		return parts.every((p) => NATIVE_BUFFER_TYPES.has(p.getSymbol()?.name ?? ''));
	},

	kindOfDescriptor(this: AndroidNativeAPI, desc: string): Kind {
		if (NUMERIC.has(desc)) return { kind: 'number', integral: desc !== 'F' && desc !== 'D' };
		if (desc === 'Z') return { kind: 'boolean' };
		if (desc === 'Ljava/lang/String;' || desc === 'Ljava/lang/CharSequence;' || desc === 'C') return { kind: 'string' };
		if (desc.startsWith('[')) return { kind: 'array', elem: this.kindOfDescriptor(desc.slice(1)) };
		if (desc.startsWith('L')) return desc === 'Ljava/lang/Object;' ? { kind: 'any' } : { kind: 'object', classes: [desc.slice(1, -1)] };
		return { kind: 'other' };
	},

	kindOfType(this: AndroidNativeAPI, type: ts.Type, where?: ts.Node): Kind {
		const c = this.t.checker;
		const nn = c.getNonNullableType(type);
		if (nn.flags & ts.TypeFlags.Never) return { kind: 'null' };
		let kt: string;
		try {
			kt = this.t.type(nn, where);
		} catch (e) {
			rethrowUnlessRefused(e);
			return { kind: 'other' };
		}
		if (kt === 'Double') return { kind: 'number' };
		if (kt === 'String') return { kind: 'string' };
		if (kt === 'Boolean') return { kind: 'boolean' };
		if (isUntyped(spelledType(kt)) || kt === 'Any') return { kind: 'any' };
		if (isKit(spelledType(kt), 'JSArray')) {
			const el = c.isArrayType(nn) || this.isJavaArray(nn) ? c.getTypeArguments(nn as ts.TypeReference)[0] : undefined;
			return { kind: 'array', elem: el ? this.kindOfType(el, where) : { kind: 'any' } };
		}
		const classes = this.classesOf(nn);
		return classes ? { kind: 'object', classes } : { kind: 'other' };
	},

	/** How well a value of `k` fits a parameter of Java type `desc`: lower is closer, null is not at all. */
	score(this: AndroidNativeAPI, k: Kind, desc: string): number | null {
		const ref = desc.startsWith('L') || desc.startsWith('[');
		const cls = desc.startsWith('L') ? desc.slice(1, -1) : '';
		switch (k.kind) {
			case 'null':
				return ref ? 1 : null;
			case 'any':
				return 20;
			case 'number':
				if (k.forced) return desc === k.forced ? 0 : null;
				if (NUMERIC.has(desc)) {
					if (k.literal !== undefined) return Number.isInteger(k.literal) ? NUMBER_RANK[desc] : desc === 'D' ? 0 : desc === 'F' ? 1 : null;
					return (k.integral ? NUMBER_RANK : FRACTION_RANK)[desc];
				}
				if (desc === 'C') return 8;
				if (BOXED_NUMBERS.has(cls)) return 9;
				return cls === 'java/lang/Object' ? 30 : null;
			case 'string':
				if (cls === 'java/lang/String') return 0;
				if (cls === 'java/lang/CharSequence') return 1;
				if (desc === 'C' && k.literal?.length === 1) return 3;
				return cls && this.classpath.distance('java/lang/String', cls) !== null ? 2 + this.classpath.distance('java/lang/String', cls)! : null;
			case 'boolean':
				if (desc === 'Z') return 0;
				if (cls === 'java/lang/Boolean') return 1;
				return cls === 'java/lang/Object' ? 30 : null;
			case 'array': {
				if (cls === 'java/lang/Object') return 40;
				if (!desc.startsWith('[')) return null;
				const inner = k.elem.kind === 'any' ? 5 : this.score(k.elem, desc.slice(1));
				return inner === null ? null : inner;
			}
			case 'object': {
				if (!ref || desc.startsWith('[')) return null;
				let best: number | null = null;
				for (const from of k.classes) {
					const d = this.classpath.distance(from, cls);
					if (d !== null && (best === null || d < best)) best = d;
				}
				return best;
			}
		}
		return null;
	},

	resolveOverload(this: AndroidNativeAPI, candidates: Callable[], args: ts.Expression[], node: ts.Node, owner: string, name: string): Callable {
		const chosen = this.chooseOverload(candidates, args, node, owner, name);
		this.used(chosen.m);
		return chosen;
	},

	/**
	 * What marks an override of a deprecated Java method: `@Deprecated`, as Android Studio marks one, or for an interface's
	 * method, which Kotlin 2.2 flags whatever marks the override, the warning suppressed.
	 */
	deprecatedOverride(this: AndroidNativeAPI, m: JavaMember, indent: string): string {
		if (!m.deprecated) return '';
		const iface = !!((this.classpath.get(m.owner)?.access ?? 0) & ACC_INTERFACE);
		return `${indent}${iface ? '@Suppress("OVERRIDE_DEPRECATION")' : '@Deprecated("Deprecated in Java")'}\n`;
	},

	/** A member translated code uses: its deprecation noted, for the declaration using it. */
	used<M extends JavaMember>(this: AndroidNativeAPI, m: M): M {
		if (m.deprecated) this.t.noteDeprecated(`${m.owner}#${m.name}`);
		this.t.noteThreadRestricted(`${m.owner}#${m.name}`);
		return m;
	},

	chooseOverload(this: AndroidNativeAPI, candidates: Callable[], args: ts.Expression[], node: ts.Node, owner: string, name: string): Callable {
		const what = name === '<init>' ? `new ${javaTypeName(`L${owner};`)}` : `${javaTypeName(`L${owner};`)}.${name}()`;
		if (args.some(ts.isSpreadElement)) throw this.t.error(node, `${what} with a spread argument`, 'native');
		if (!candidates.length) throw this.t.error(node, `${what} (no accessible Java constructor)`, 'native');
		const kinds = args.map((a) => this.kind(a));
		// A varargs method also takes its last parameter's elements one by one, ranked after every fixed-arity match as Java ranks it.
		const spread = candidates.flatMap((c): Callable[] => {
			const fixed = c.params.length - 1;
			if (!(c.m.access & ACC_VARARGS) || !c.params[fixed]?.startsWith('[') || args.length < fixed) return [];
			return [{ ...c, params: [...c.params.slice(0, fixed), ...Array(args.length - fixed).fill(c.params[fixed].slice(1))], fixed }];
		});
		const scored = [...candidates, ...spread]
			.filter((c) => c.params.length === args.length)
			.map((c) => {
				let total = c.fixed === undefined ? 0 : 100;
				for (let k = 0; k < args.length; k++) {
					const s = this.score(kinds[k], c.params[k]);
					if (s === null) return null;
					total += s;
				}
				return { c, total };
			})
			.filter((x): x is { c: Callable; total: number } => !!x);
		const list = () => candidates.map((c) => this.display(owner, name, c)).join('; ');
		if (!scored.length) throw this.t.error(node, `${what} (no Java overload takes these ${args.length} arguments; there are ${list()})`, 'native');
		const best = Math.min(...scored.map((x) => x.total));
		const top = scored.filter((x) => x.total === best).map((x) => x.c);
		if (top.length === 1) return top[0];
		const specific = top.filter((a) => top.every((b) => a === b || this.moreSpecific(a, b)));
		if (specific.length === 1) return specific[0];
		throw this.t.error(node, `${what} (ambiguous between ${top.map((c) => this.display(owner, name, c)).join(' and ')}; cast the argument to pick one)`, 'native');
	},

	/**
	 * A Java instance call its untyped (`any`, `x as never`) arguments leave between overloads, chosen at run time by a test of each
	 * argument's value instead of through reflection: `nativeView.addView(child.nativeViewProtected, index as never)` takes
	 * `addView(View, int)` for a number and `addView(View, LayoutParams)` for params, each a direct Kotlin call. Only where every
	 * two overloads differ at an untyped argument no one value can be both of (a number and a class that is not one, two unrelated
	 * classes), so the test picks what NativeScript's runtime picks; any other value (null, a value no overload takes) still takes
	 * the reflective call. Null where no such test tells the overloads apart.
	 */
	overloadSwitch(this: AndroidNativeAPI, e: ts.CallExpression, receiver: string, candidates: Callable[], owner: string, name: string): string | null {
		const args = [...e.arguments];
		if (args.some(ts.isSpreadElement) || ts.isOptionalChain(e)) return null;
		const raw = (a: ts.Expression): ts.Expression => (ts.isAsExpression(a) && a.type.kind === ts.SyntaxKind.NeverKeyword && !this.isBuffer(a) ? a.expression : a);
		const kinds = args.map((a) => this.kind(a));
		if (!kinds.some((k) => k.kind === 'any')) return null;
		if (kinds.some((k) => k.kind !== 'any' && k.kind !== 'number' && k.kind !== 'string' && k.kind !== 'boolean' && k.kind !== 'object')) return null;
		const fits = candidates.filter((c) => c.params.length === args.length && c.fixed === undefined && kinds.every((k, i) => k.kind === 'any' || this.score(k, c.params[i]) !== null));
		if (fits.length < 2 || fits.length > 4) return null;
		// Overloads Kotlin cannot name the same way (a protected, varargs or mapped member, a generic owner, a Kotlin property): left reflective.
		for (const c of fits) {
			const cls = this.classpath.get(c.m.owner);
			if (!cls || c.m.access & (ACC_PROTECTED | ACC_VARARGS) || this.typeParamCount(cls) || c.m.signature?.startsWith('<') || this.kotlinProperty(c) || this.mapped([owner], name, c.m.descriptor)) return null;
			// A typed number goes only where a Java number or Object goes (not a box class Kotlin would not convert it to).
			if (kinds.some((k, i) => k.kind === 'number' && !'BSIJFD'.includes(c.params[i]) && c.params[i] !== 'Ljava/lang/Object;')) return null;
			if (c.params.some((p) => p === 'C' || p.startsWith('[') || (p.startsWith('L') && (!this.classpath.get(p.slice(1, -1)) || this.typeParamCount(this.classpath.get(p.slice(1, -1))))))) return null;
		}
		const NUM = 'BSIJFD';
		const isInterface = (cls: string) => !!((this.classpath.get(cls)?.access ?? ACC_INTERFACE) & ACC_INTERFACE);
		const valueClass = (p: string): string | null => (NUM.includes(p) && p.length === 1 ? 'java/lang/Double' : p === 'Z' ? 'java/lang/Boolean' : null);
		// No one value passes both tests: the slots' classes are unrelated (interfaces aside, which one object may both implement).
		const disjoint = (p: string, q: string): boolean => {
			if (p === q) return false;
			const pv = valueClass(p), qv = valueClass(q);
			if (pv && qv) return pv !== qv;
			const pc = pv ?? p.slice(1, -1), qc = qv ?? q.slice(1, -1);
			if (!this.classpath.get(pc) || !this.classpath.get(qc)) return false;
			if (pv) return this.classpath.distance(pv, qc) === null && this.classpath.distance('java/lang/Number', qc) === null && this.classpath.distance('java/lang/Integer', qc) === null;
			if (qv) return this.classpath.distance(qv, pc) === null && this.classpath.distance('java/lang/Number', pc) === null && this.classpath.distance('java/lang/Integer', pc) === null;
			if (isInterface(pc) || isInterface(qc)) return false;
			return this.classpath.distance(pc, qc) === null && this.classpath.distance(qc, pc) === null;
		};
		for (let i = 0; i < fits.length; i++) for (let j = i + 1; j < fits.length; j++) if (!kinds.some((k, at) => k.kind === 'any' && disjoint(fits[i].params[at], fits[j].params[at]))) return null;
		// Each argument once, in order, into a temporary; the receiver first.
		const recv = this.t.fresh('__jr');
		const temps = args.map(() => this.t.fresh('__ja'));
		const lets = [`val ${recv}: Any? = ${receiver}`, ...args.map((a, i) => {
			const k = kinds[i];
			const value = raw(a);
			const code = k.kind === 'number' ? this.t.toNumber(value) : k.kind === 'any' ? this.t.coerce(value, 'Any?') : this.t.expr(value);
			return `val ${temps[i]} = ${code}`;
		})];
		const numberAs = (v: string, p: string) => ({ B: `${v}.toInt().toByte()`, S: `${v}.toInt().toShort()`, I: `${v}.toInt()`, J: `${v}.toLong()`, F: `${v}.toFloat()`, D: `${v}.toDouble()` })[p]!;
		const branches = fits.map((c) => {
			const ownerKt = this.kotlinTypeName(c.m.owner);
			const tests = [`${recv} is ${ownerKt}`];
			const passed = c.params.map((p, i) => {
				const v = temps[i];
				const ref = p.startsWith('L') ? this.kotlinTypeName(p.slice(1, -1)) : '';
				if (kinds[i].kind === 'any') {
					if (NUM.includes(p)) {
						tests.push(`${v} is Number`);
						return numberAs(v, p);
					}
					tests.push(`${v} is ${p === 'Z' ? 'Boolean' : ref}`);
					return v;
				}
				if (kinds[i].kind === 'number' && NUM.includes(p)) return numberAs(v, p);
				return ref && kinds[i].kind === 'object' ? `(${v} as ${ref})` : v;
			});
			// The tests smart-cast each temporary for its branch.
			const call = `${recv}.${ident(name)}(${passed.join(', ')})`;
			const result = c.ret === 'V' ? `{ ${call}; null }` : `fromJavaValue(${call})${c.m.owner.startsWith('org/nativescript/kit/') ? '' : ' ?: JSNull'}`;
			return `if (${tests.join(' && ')}) ${result}`;
		});
		const fallback = `${RT.jsCallMethod}(${[recv, kotlinString(name), ...temps].join(', ')})`;
		return `kotlin.run { ${lets.join('; ')}; ${branches.join(' else ')} else ${fallback} }`;
	},

	moreSpecific(this: AndroidNativeAPI, a: Callable, b: Callable): boolean {
		return a.params.every((p, k) => {
			const q = b.params[k];
			if (p === q) return true;
			if (NUMERIC.has(p) && NUMERIC.has(q)) return 'BSIJFD'.indexOf(p) < 'BSIJFD'.indexOf(q);
			if (p.startsWith('L') && q.startsWith('L')) return this.classpath.distance(p.slice(1, -1), q.slice(1, -1)) !== null;
			return false;
		});
	},

	argList(this: AndroidNativeAPI, call: ts.CallExpression | ts.NewExpression, args: readonly ts.Expression[], chosen: Callable, candidates: Callable[], typeVar?: (name: string) => string): string {
		const overloaded = candidates.filter((c) => c.params.length === chosen.params.length).length > 1;
		const last = chosen.fixed === undefined && chosen.m.access & ACC_VARARGS ? chosen.params.length - 1 : -1;
		return args
			.map((a, k) => {
				const desc = chosen.params[k];
				const ownerCls = this.classpath.get(chosen.m.owner);
				const inheritedNonNull = this.classpath.supertypes(chosen.m.owner).some((s) => s.methods.some((sm) => sm.name === chosen.m.name && sm.descriptor === chosen.m.descriptor && !!sm.nonNullParams?.[k]));
				const nonNull = !!chosen.m.nonNullParams?.[k] || inheritedNonNull || (!!ownerCls?.kotlin && !chosen.m.nullableParams?.[k]);
				const generic = chosen.m.signature ? signatureTypes(chosen.m.signature) : null;
				const at = call.arguments?.indexOf(a) ?? -1;
				const native = { nullable: !!chosen.m.nullableParams?.[k], nonNull, signature: generic && generic.params.length === chosen.params.length ? generic.params[k] : undefined, typeVar };
				const rawArg = ts.isAsExpression(a) && a.type.kind === ts.SyntaxKind.NeverKeyword && !this.isBuffer(a) ? a.expression : a;
				let code = place(this.t.placement, rawArg, argumentSlot(this.t.placement, desc, undefined, { call, k: at, a: at < 0 ? undefined : rawArg }, { native }));
				// Java's null, not script's: an untyped slot holds null as `jsNull`, which no Java reference type is.
				const bareRawArg = ts.skipOuterExpressions(rawArg);
				if ((code === 'jsNull' || bareRawArg.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(bareRawArg) && bareRawArg.text === 'undefined')) && (desc.startsWith('L') || desc.startsWith('['))) {
					if (!chosen.m.nonNullParams?.[k] && !inheritedNonNull) code = 'null';
					else if (code === 'jsNull' && desc !== 'Ljava/lang/Object;') code = `${RT.jsUncheckedNull}<${this.kotlinType(desc, 'Any?')}>()`;
				}
				// Kotlin resolves the overload again: a null or untyped argument names the parameter type it means.
				const loose = this.kind(a).kind;
				const castDesc = native.signature && !/\bT[A-Za-z0-9_]+;|<[A-Z];|[-\*]/.test(native.signature) ? native.signature : desc;
				if (overloaded && (desc.startsWith('L') || desc.startsWith('[')) && (loose === 'null' || loose === 'any')) code = cast(code, `${this.kotlinType(castDesc, 'Any?')}${nonNull && loose === 'any' ? '' : '?'}`);
				// An array where Kotlin declares `vararg`: spread, or Kotlin passes it as one element.
				const emptyVararg = ({ '[Z': 'booleanArrayOf()', '[B': 'byteArrayOf()', '[C': 'charArrayOf()', '[S': 'shortArrayOf()', '[I': 'intArrayOf()', '[J': 'longArrayOf()', '[F': 'floatArrayOf()', '[D': 'doubleArrayOf()' } as Record<string, string>)[desc] ?? 'arrayOf()';
				if (k === last && code !== 'null') {
					const bareArg = ts.skipOuterExpressions(rawArg);
					const heldCreated = ts.isIdentifier(bareArg) ? this.t.createdArrays.get(this.t.resolve(bareArg)!) : undefined;
					if (heldCreated && desc.startsWith('[L')) return `*(${code} as ${this.kotlinType(castDesc, 'Any?')})`;
					const nullableSpread = !heldCreated && (code.endsWith('?)') || /\?\.to\w*Array\(\)$/.test(code) || this.t.marks.isNullableCode(code) || this.t.typeOf(rawArg).endsWith('?') || (this.t.declaredTypeOf(rawArg)?.endsWith('?') ?? false));
					return `*${code.endsWith('?)') ? this.t.asserted(code) : nullableSpread ? `(${code} ?: ${emptyVararg})` : atom(code)}`;
				}
				// `getMethod(name, null)`: Java's null array is no arguments there.
				if (k === last && code === 'null' && args.length === chosen.params.length) return `*${emptyVararg}`;
				return code;
			})
			.join(', ');
	},
};
