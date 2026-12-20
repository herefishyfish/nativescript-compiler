// Conversions between Kotlin representations: object classes, casts, boxing.
import { heldLoss } from '../semantics/losses.ts';
import ts from 'typescript';
import { accessorKey, cast, EMPTY_READ, functionTypeParts, ident, isFunctionType, isNullable, kotlinString, lambda, optionalType, safeCast, splitTopLevel, RT } from './syntax.ts';
import type { DynamicMembers, ShapeField, Translator } from './translator.ts';
import { WELL_KNOWN_SYMBOL_KEYS, symbolFieldsOf, fastJsonPlan, holdsNil, inPlanOrder, madeBitIn, memberKeysOf, memberOf, renderFastJsonSteps, shapePlanOfShape, resultShapeNamed } from '../semantics/shapes.ts';
import type { ShapePlan } from '../semantics/shapes.ts';
import { codeStoreSlot, placeCode } from '../semantics/placement.ts';
import { needsDeepRecordRead } from '../semantics/conversion.ts';
import { heldOf, isKit, isUntyped, parseNativeType, spelledType } from '../semantics/types.ts';
import { observers } from '../semantics/observers.ts';
import { abstractField, overAbstractOnly, programBase } from '../semantics/classes.ts';
import { isStatic } from '../semantics/throws.ts';

export const conversionMethods = {
	/** A plain JavaScript object of a known shape: a class with named fields, readable as a dynamic object. */
	objectClass(this: Translator, name: string, allFields: ShapeField[], className: string | null, implementing?: string, overrides?: Set<string>): string {
		allFields = allFields.map((f) => (f.type === 'Nothing' || f.type === 'Nothing?' ? { ...f, type: 'Any?' } : f));
		if (allFields.some((f) => f.accessor)) return this.accessorClass(name, allFields);
		const fields = allFields.filter((f) => !f.symbol);
		const protocols = this.shapeProtocols(allFields);
		if (protocols.some((x) => x.conformance === 'JSToStringTag')) overrides = new Set([...(overrides ?? []), 'jsToStringTag']);
		// Keys apart only in their first letter's case (`vert`, `Vert`) have one JVM accessor name: fields, without accessors.
		const firsts = new Map<string, number>();
		for (const f of fields) {
			const k = f.name[0].toLowerCase() + f.name.slice(1);
			firsts.set(k, (firsts.get(k) ?? 0) + 1);
		}
		const jvmField = (f: ShapeField) => !overrides?.has(f.name) && (firsts.get(f.name[0].toLowerCase() + f.name.slice(1)) ?? 0) > 1;
		const optional = fields.filter((f) => holdsNil(heldOf(spelledType(f.type))));
		// An optional member set after the object is made becomes its last key, as a property JavaScript adds does.
		const symbolic = allFields.some((f) => f.symbol && !f.key);
		const symbols = symbolFieldsOf(allFields);
		// A view keeps no fields: each reads and writes its root's key. A result interface's class in the kit has one for an
		// app's untyped object of it.
		const view = !symbolic && !symbols.length && !this.unviewable.has(name) && (this.library ? resultShapeNamed(this, name) : this.viewed.has(name)) && !fields.some(jvmField);
		this.shapesWritten.add(name);
		const tracked = new Set(symbolic ? [] : optional.filter((f) => (!overrides?.has(f.name) || !this.library) && !jvmField(f)).map((f) => f.name));
		const protoMethodNames = new Set(fields.filter((x) => x.member === `_${x.name}`).map((x) => x.name));
		const setterJvm = (f: ShapeField) => (!jvmField(f) && protoMethodNames.has(`set${f.name[0]?.toUpperCase()}${f.name.slice(1)}`) ? `@set:JvmName("__set_${f.name}") ` : '');
		const modifiers = (f: ShapeField) => `${setterJvm(f)}${overrides?.has(f.name) ? 'override ' : jvmField(f) ? '@JvmField ' : ''}`;
		// A literal stores what it is given, undefined included (`{ …, view } as ItemEventData` before the view exists). Kotlin
		// checks a non-null constructor parameter at the call, so such a field is set from a nullable one inside the class.
		const loose = (f: ShapeField) => !this.library && !tracked.has(f.name) && !holdsNil(heldOf(spelledType(f.type))) && (this.zero(f.type) === null || /^JSArray</.test(f.type)) && f.type !== 'Unit' && !this.isTypeParameterName(f.type);
		// A field the program writes, on an object read from another (an event's data), writes that object too.
		const through = new Set(this.library || symbolic ? [] : fields.filter((f) => !jvmField(f) && this.membersSetLater().has(f.name)).map((f) => f.name));
		const own = (f: ShapeField) => tracked.has(f.name) || through.has(f.name);
		const fastJSON = !symbolic && !view && fields.length > 0 && !fields.some((f) => f.name === 'toJSON') && !fields.some((f) => f.accessor);
		const params = [...fields, ...allFields.filter((f) => f.symbol)].map((f) => (view ? `${ident(memberOf(f))}: ${optionalType(f.type)} = null` : loose(f) ? `${ident(memberOf(f))}: ${optionalType(f.type)} = null` : `${own(f) ? '' : `${modifiers(f)}var `}${ident(memberOf(f))}: ${f.type}${holdsNil(heldOf(spelledType(f.type))) ? ' = null' : ''}`));
		const lines = [`class ${name}(${[...params, `${tracked.size ? '' : 'private val '}jsOrder: List<String>? = null`].join(', ')}) : ${[implementing ?? 'JSDynamic', ...protocols.map((x) => x.conformance), ...(fastJSON ? ['JSJSONFastSerializable'] : []), ...(view ? ['JSViewing'] : []), ...(optional.length && !symbolic ? ['JSDeletable'] : []), ...(symbols.length ? ['JSSymbolKeyed'] : [])].join(', ')} {`];
		const writes = (f: ShapeField) => (through.has(f.name) ? `; jsWriteThrough(${kotlinString(f.name)})` : '');
		// Library mode: a class-typed field a caller fills with another class's object (core's application as an event's `object`): none.
		// A string, number or boolean the object lacks (parsed JSON missing a field) reads as its zero, as on iOS.
		const zero: Record<string, string> = { String: '""', Double: 'Double.NaN', Boolean: 'false', JSSymbol: `${RT.jsSymbol}("")` };
		const field = (f: ShapeField, o = 'o', opt = false) => {
			const k = f.key ?? WELL_KNOWN_SYMBOL_KEYS[f.name] ?? kotlinString(f.name);
			const ft = opt && !zero[f.type] ? optionalType(f.type) : f.type;
			// Do not fabricate an empty JSArray for a missing or non-array property (`Array.isArray((v as T).arr)`).
			const arrayField = !this.library ? /^JSArray<(.+)>(\??)$/.exec(ft) : null;
			if (arrayField) {
				return `${RT.jsField}(${o}, ${k}).let { __v -> if (__v is JSArray<*> || (__v != null && __v.javaClass.isArray)) ${RT.jsArrayFrom}(__v) { ${this.fromAny('it', arrayField[1])} } else ${arrayField[2] ? 'null' : `${RT.jsUnchecked}<${ft}>(null)`} }`;
			}
			const reader = isFunctionType(f.type.replace(/^\((.*)\)\?$/, '$1')) ? RT.jsMethodField : RT.jsField;
			return this.library && /^[A-Z]\w*\?$/.test(ft) && !ft.startsWith('JS') && this.isObjectType(ft) ? `(${RT.jsField}(${o}, ${k}) as? ${ft.slice(0, -1)})` : !this.library && zero[ft] ? (heldLoss('shapeFieldRead', zero[ft]), this.fromAny(`(${RT.jsField}(${o}, ${k}) ?: ${zero[ft]})`, ft, f.name)) : this.fromAny(`${reader}(${o}, ${k})`, ft, f.name);
		};
		if (view) {
			lines.push('    private var jsRoot: JSDynamic? = null', '    override val jsViewRoot: JSDynamic? get() = jsRoot');
			for (const f of fields) {
				const set = tracked.has(f.name) ? `jsKeySet(field, value, ${kotlinString(f.name)})` : 'value';
				// A view is made with no fields given: a number or boolean field's backing value unboxes.
				const unboxed: Record<string, string> = { Double: '0.0', Boolean: 'false', Int: '0', Long: '0L', Float: '0f' };
				const viewRead = field(f, '__r');
				lines.push(`    ${overrides?.has(f.name) ? 'override ' : ''}var ${ident(memberOf(f))}: ${f.type} = ${unboxed[f.type] ? `${ident(memberOf(f))} ?: ${unboxed[f.type]}` : `${RT.jsUnchecked}(${ident(memberOf(f))})`}`, `        get() { val __r = jsRoot ?: return field; return ${viewRead} }`, `        set(value) { val __r = jsRoot; if (__r != null) { __r.jsSet(${kotlinString(f.name)}, ${RT.jsBox}(${this.scriptFunctionRead('value', f.type)})); return }; field = ${set}${writes(f)} }`);
			}
		} else for (const f of [...fields, ...allFields.filter((f) => f.symbol)]) if (loose(f)) lines.push(`    ${modifiers(f)}var ${ident(memberOf(f))}: ${f.type} = ${RT.jsUnchecked}(${ident(memberOf(f))})`, ...(through.has(f.name) ? [`        set(value) { field = value${writes(f)} }`] : []));
		for (const x of protocols) lines.push(...x.lines);
		if (symbolic) {
			lines.push('    private var jsExtra: Any? = null');
			lines.push('    companion object {');
			lines.push(`        fun fromJS(o: Any?): ${name} = if (o is ${name}) o else ${name}(${[...[...fields, ...allFields.filter((f) => f.symbol)].map((f) => `${ident(memberOf(f))} = ${field(f, 'o', view || loose(f))}`), 'jsOrder = (o as? JSDynamic)?.jsKeys'].join(', ')}).also { it.jsExtra = if (o is JSDynamic || o is JSFunction || o is Function<*> || o is Class<*>) o else null }`);
			if (this.viewed.has(name)) lines.push(`        fun jsView(o: Any?): ${name} = fromJS(o)`);
			lines.push('    }');
			const symMembers = this.dynamicMembers(shapePlanOfShape([], true), { fields, className, symbols });
			if (symMembers[0]?.startsWith('    override val jsKeys: List<String> get() = ')) {
				const baseKeys = symMembers[0].slice('    override val jsKeys: List<String> get() = '.length);
				symMembers[0] = `    override val jsKeys: List<String> get() = run { val base: List<String> = ${baseKeys}; base + ((jsExtra as? JSDynamic)?.jsKeys ?: listOf()).filter { it !in base } }`;
			}
			lines.push(...symMembers, '}');
			return lines.join('\n');
		}
		const declared = `arrayListOf(${fields.map((f) => kotlinString(f.name)).join(', ')})`;
		if (tracked.size) {
			lines.push('    private var jsOrder: List<String>? = jsOrder');
			for (const f of fields) {
				if (!tracked.has(f.name) || view) continue;
				lines.push(`    ${modifiers(f)}var ${ident(memberOf(f))}: ${f.type} = ${ident(memberOf(f))}`, `        set(value) { field = jsKeySet(field, value, ${kotlinString(f.name)})${writes(f)} }`);
			}
			lines.push(`    private fun <T> jsKeySet(old: T?, value: T?, key: String): T? = value.also {`, '        val was = old != null || jsNulls?.contains(key) == true || jsUnset?.contains(key) == true', '        if (it == null) { jsNulls?.remove(key); jsUnset = (jsUnset ?: mutableSetOf()).also { s -> s.add(key) } } else jsUnset?.remove(key)', `        if (!was) jsOrder = (jsOrder ?: ${declared}).filter { k -> k != key && jsHas(k) } + key`, '    }');
		}
		if (!view) for (const f of fields) if (through.has(f.name) && !tracked.has(f.name) && !loose(f)) lines.push(`    ${modifiers(f)}var ${ident(memberOf(f))}: ${f.type} = ${ident(memberOf(f))}`, `        set(value) { field = value${writes(f)} }`);
		// The optional fields holding undefined as an own key (`o.a = undefined`), which a missing one doesn't.
		if (optional.length) lines.push('    var jsUnset: MutableSet<String>? = null');
		// Read from an untyped object (a cast of JSON.parse): the keys it has beyond the type's stay readable, in its order.
		lines.push('    private var jsExtra: Any? = null');
		if (through.size) lines.push('    private var jsSourced = false', `    private fun jsWriteThrough(key: String) { if (jsSourced) jsExtra?.let { ${RT.jsSet}(it, key, ${RT.jsGet}(key)) } }`);
		// Kotlin's null is undefined: the optional fields holding JavaScript's null are noted by key.
		if (optional.length) lines.push('    var jsNulls: MutableSet<String>? = null');
		lines.push('    companion object {');
		lines.push(`        fun fromJS(o: Any?): ${name} = if (o is ${name}) o else ${name}(${[...[...fields, ...allFields.filter((f) => f.key)].map((f) => `${ident(memberOf(f))} = ${field(f, 'o', view || loose(f))}`), 'jsOrder = (o as? JSDynamic)?.jsKeys'].join(', ')}).also { it.jsExtra = if (o is JSDynamic || o is JSFunction || o is Function<*> || o is Class<*>) o else null${through.size ? '; it.jsSourced = it.jsExtra != null' : ''}${optional.length ? `; it.jsNulls = ${RT.jsNullKeys}(o, listOf(${optional.map((f) => kotlinString(f.name)).join(', ')})); it.jsUnset = ${RT.jsUnsetKeys}(o, listOf(${optional.map((f) => kotlinString(f.name)).join(', ')}))` : ''} }`);
		if (view) lines.push(`        fun jsView(o: Any?): ${name} { val root = ${RT.jsViewRootOf}(o) ?: return fromJS(o); return ${RT.jsViewOf}(root, ${name}::class.java) { r -> ${name}().also { it.jsRoot = r } } }`);
		else if (this.viewed.has(name)) lines.push(`        fun jsView(o: Any?): ${name} = fromJS(o)`);
		lines.push('    }');
		if (optional.length) {
			lines.push(`    private fun jsHas(key: String): Boolean = when (key) { ${optional.map((f) => `${kotlinString(f.name)} -> this.${ident(memberOf(f))} != null || jsNulls?.contains(${kotlinString(f.name)}) == true || jsUnset?.contains(${kotlinString(f.name)}) == true`).join('; ')}; else -> true }`);
			const delCases = optional.map((f) => `${kotlinString(f.name)} -> { this.${ident(memberOf(f))} = null; jsNulls?.remove(${kotlinString(f.name)}); jsUnset?.remove(${kotlinString(f.name)}); true }`).join('; ');
			lines.push(`    override fun jsDelete(key: String): Boolean = ${view ? `jsRoot?.let { ${RT.jsDelete}(it, key) } ?: ` : ''}when (key) { ${delCases}; else -> jsExtra?.let { ${RT.jsDelete}(it, key) } ?: true }`);
		}
		lines.push(`    override val jsKeys: List<String>`);
		lines.push(`        get() = ${view ? 'jsRoot?.jsKeys ?: ' : ''}(jsOrder ?: ${declared}).let { order -> order + ((jsExtra as? JSDynamic)?.jsKeys ?: listOf()).filter { it !in order } }${optional.length ? '.filter(::jsHas)' : ''}`);
		// Keys set beyond the type's (`Object.assign(shape, more)`) are kept with the extra ones.
		const members = this.dynamicMembers(
			shapePlanOfShape(
				fields.map((f) => ({ name: f.name, noted: optional.includes(f), rewritten: through.has(f.name) })),
				true,
			),
			{ fields, className, symbols },
		).slice(1);
		if (view) {
			const at = (head: string) => members.findIndex((m) => m.startsWith(head));
			const cn = at('    override val jsClassName: String? get() = ');
			members[cn] = members[cn].replace(/get\(\) = (.*)$/, 'get() = jsRoot.let { root -> if (root != null) root.jsClassName else $1 }');
			const head = '    override fun jsGet(key: String): Any? = ';
			const get = at(head);
			members[get] = `${head}jsRoot.let { root -> if (root != null) root.jsGet(key) else ${members[get].slice(head.length)}`;
			const end = at(`    override fun jsSet(key: String, value: Any?) {`) - 1;
			members[end] += ' }';
			members.splice(at(`    override fun jsSet(key: String, value: Any?) {`) + 1, 0, '        jsRoot?.let { it.jsSet(key, value); return }');
		}
		lines.push(...members);
		if (fastJSON) {
			const canFast = ['jsOrder == null', 'jsExtra == null', ...(optional.length ? ['jsNulls == null', 'jsUnset == null'] : [])].join(' && ');
			const steps = renderFastJsonSteps(fastJsonPlan(fields, (f) => f.type, 'Boolean'), {
				open: ['        val __out = writer.out'],
				openDynamic: [`        __out.append('{')`, '        var __first = true'],
				markInit: '        var __m = 0',
				close: `        __out.append('}')`,
				staticPrefix: (item, idx) => kotlinString(idx === 0 ? `{${item.keyLit}:` : `,${item.keyLit}:`),
				dynamicPrefix: (item) => `if (__first) ${kotlinString(`${item.keyLit}:`)} else ${kotlinString(`,${item.keyLit}:`)}`,
				emitItem: (item, p, dyn, done) => {
					const ref = `this.${ident(item.member)}`;
					switch (item.kind) {
						case 'number': return `        __out.append(${p}); writer.appendNumber(${ref})${done}`;
						case 'string': return `        __out.append(${p}); writer.appendString(${ref})${done}`;
						case 'bool': return `        __out.append(${p}); writer.appendBool(${ref})${done}`;
						case 'opt-number': return `        ${ref}?.let { __out.append(${p}); writer.appendNumber(it)${done} }`;
						case 'opt-string': return `        ${ref}?.let { __out.append(${p}); writer.appendString(it)${done} }`;
						case 'opt-bool': return `        ${ref}?.let { __out.append(${p}); writer.appendBool(it)${done} }`;
						case 'num-array': return dyn ? `        __m = __out.length; if (!writer.appendNumbersIfPlain(${p}, ${ref})) writer.writeField(${p}, ${kotlinString(item.name)}, ${ref}); if (__out.length != __m) __first = false` : `        if (!writer.appendNumbersIfPlain(${p}, ${ref})) writer.writeField(${p}, ${kotlinString(item.name)}, ${ref})`;
						case 'str-array': return dyn ? `        __m = __out.length; if (!writer.appendStringsIfPlain(${p}, ${ref})) writer.writeField(${p}, ${kotlinString(item.name)}, ${ref}); if (__out.length != __m) __first = false` : `        if (!writer.appendStringsIfPlain(${p}, ${ref})) writer.writeField(${p}, ${kotlinString(item.name)}, ${ref})`;
						default: return dyn ? `        __m = __out.length; writer.writeField(${p}, ${kotlinString(item.name)}, ${ref}); if (__out.length != __m) __first = false` : `        writer.writeField(${p}, ${kotlinString(item.name)}, ${ref})`;
					}
				},
			});
			lines.push(`    override val jsCanFastJSON: Boolean get() = ${canFast}`, '    override fun jsWriteJSONFast(writer: JSJSONFastWriter): Boolean {', '        if (!jsCanFastJSON) return false', ...steps, '        return true', '    }');
		}
		lines.push('}');
		return lines.join('\n');
	},

	/**
	 * `get value()` beside a method `getValue()` (a package's BehaviorSubject): both are `getValue` on the JVM, so the property's
	 * accessors take other names. Only a final property may be renamed.
	 */
	accessorJvmNames(this: Translator, cls: ts.ClassLikeDeclaration, n: string, settable: boolean, mod: string): string {
		if (/\b(open|override|abstract)\b/.test(mod) || !/^[A-Za-z_$][\w$]*$/.test(n)) return '';
		const cap = n[0].toUpperCase() + n.slice(1);
		const methods = new Set(cls.members.filter((m) => ts.isMethodDeclaration(m) && m.name && ts.isIdentifier(m.name)).map((m) => (m.name as ts.Identifier).text));
		const getter = /^is[A-Z]/.test(n) ? n : `get${cap}`;
		return (methods.has(getter) ? `@get:JvmName("__get_${n}") ` : '') + (settable && methods.has(`set${cap}`) ? `@set:JvmName("__set_${n}") ` : '');
	},

	/** Resolves `@get:JvmName` / `@set:JvmName` for an accessor, dropping `open ` when no subclass overrides it so `@JvmName` is legal. */
	accessorJvmMod(this: Translator, cls: ts.ClassLikeDeclaration, n: string, settable: boolean, mod: string): { mod: string; jvm: string } {
		let nextMod = mod;
		if (nextMod === 'open ' && !this.library && ts.isClassDeclaration(cls) && cls.name && this.accessorJvmNames(cls, n, settable, '') && ![...this.sourceClasses().entries()].some(([sub, d]) => d !== cls && this.extendsClass(sub, this.className(cls as ts.ClassDeclaration)) && d.members.some((m) => m.name?.getText() === n))) {
			nextMod = '';
		}
		return { mod: nextMod, jvm: this.accessorJvmNames(cls, n, settable, nextMod) };
	},

	/**
	 * A method (`getScaleX()`, `setItems(items)`) whose JVM signature clashes with an inherited property (`View.scaleX`, `TabNavigationBase.items`):
	 * drops `open ` and adds `@JvmName("__fn_<n>")` when no subclass overrides the method.
	 */
	methodJvmClash(this: Translator, cls: ts.ClassLikeDeclaration, m: ts.MethodDeclaration, n: string, overridden: boolean, kitRoot: string | null | undefined, baseMod: string): { mod: string; jvm: string } {
		if (this.library || overridden || baseMod.includes('override') || baseMod.includes('abstract')) return { mod: baseMod, jvm: '' };
		const accessorProp = /^get[A-Z]/.test(n) && !m.parameters.length ? n[3].toLowerCase() + n.slice(4) : /^set[A-Z]/.test(n) && m.parameters.length === 1 ? n[3].toLowerCase() + n.slice(4) : /^is[A-Z]/.test(n) && !m.parameters.length ? n : null;
		if (!accessorProp) return { mod: baseMod, jvm: '' };
		let hasInheritedProp = !!(kitRoot && this.core?.kitMember(kitRoot, accessorProp)?.kind === 'var');
		if (!hasInheritedProp) {
			for (let b = programBase(cls, this.checker); b && !hasInheritedProp; b = programBase(b, this.checker)) {
				hasInheritedProp = b.members.some((bm) => !isStatic(bm) && (ts.isPropertyDeclaration(bm) || ts.isGetAccessorDeclaration(bm) || ts.isSetAccessorDeclaration(bm)) && bm.name?.getText() === accessorProp);
			}
		}
		if (!hasInheritedProp) return { mod: baseMod, jvm: '' };
		const hasSubOverride = ts.isClassDeclaration(cls) && cls.name && [...this.sourceClasses().entries()].some(([sub, d]) => d !== cls && this.extendsClass(sub, this.className(cls as ts.ClassDeclaration)) && d.members.some((dm) => ts.isMethodDeclaration(dm) && !isStatic(dm) && dm.name?.getText() === n));
		if (hasSubOverride) return { mod: baseMod, jvm: '' };
		return { mod: baseMod.replace(/\bopen /, ''), jvm: `@JvmName("__fn_${n}") ` };
	},

	/**
	 * An object literal's class when it has accessors: each accessor runs a
	 * function the literal gives, with the object as `this`.
	 */
	accessorClass(this: Translator, name: string, fields: ShapeField[]): string {
		const params: string[] = [];
		const body: string[] = [];
		const viewArgs: string[] = [];
		for (const f of fields) {
			const n = ident(f.name);
			const a = f.accessor;
			if (!a) {
				params.push(`var ${n}: ${f.type}${holdsNil(heldOf(spelledType(f.type))) ? ' = null' : ''}`);
				viewArgs.push(`${n} = ${this.fromAny(`${RT.jsField}(o, ${kotlinString(f.name)})`, f.type, f.name)}`);
				continue;
			}
			const ak = n.replace(/`/g, '');
			if (a.get) {
				params.push(`private val __get_${ak}: (${name}) -> ${f.type}`);
				viewArgs.push(`__get_${ak} = { ${this.fromAny(`${RT.jsGet}(o, ${kotlinString(f.name)})`, f.type, f.name)} }`);
			}
			if (a.set) {
				params.push(`private val __set_${ak}: (${name}, ${a.value}) -> Unit`);
				viewArgs.push(`__set_${ak} = { _, __v -> ${RT.jsSet}(o, ${kotlinString(f.name)}, ${RT.jsBox}(__v)) }`);
			}
			body.push(`    ${a.set ? 'var' : 'val'} ${n}: ${f.type}`, `        get() = ${a.get ? `__get_${ak}(this)` : 'null'}`);
			if (a.set) body.push(`        set(v) { __set_${ak}(this, v${a.get ? '' : '!!'}) }`);
		}
		const lines = [`class ${name}(${[...params, 'private val jsOrder: List<String>? = null', 'private val jsRoot: JSDynamic? = null'].join(', ')}) : JSDynamic, JSAccessorKeyed, JSViewing {`, ...body];
		lines.push('    override val jsViewRoot: JSDynamic? get() = jsRoot');
		lines.push('    companion object {', `        fun jsView(o: Any?): ${name} = (o as? ${name}) ?: ${name}(${[...viewArgs, `jsRoot = ${RT.jsViewRootOf}(o)`].join(', ')})`, '    }');
		lines.push(`    override val jsKeys: List<String> get() = jsRoot?.jsKeys ?: jsOrder ?: listOf(${fields.map((f) => kotlinString(f.name)).join(', ')})`);
		lines.push('    override val jsClassName: String? get() = null');
		lines.push(`    override fun jsGet(key: String): Any? {`, `        if (jsRoot != null) return ${RT.jsGet}(jsRoot, key)`, '        return when (key) {', ...fields.map((f) => `            ${kotlinString(f.name)} -> this.${ident(f.name)}`), '            else -> null', '        }', '    }');
		lines.push(`    override fun jsSet(key: String, value: Any?) {`, `        if (jsRoot != null) { ${RT.jsSet}(jsRoot, key, value); return }`, '        when (key) {');
		for (const f of fields) if (!f.accessor || f.accessor.set) lines.push(`            ${kotlinString(f.name)} -> this.${ident(f.name)} = ${this.fromAny(this.marks.pureCode('value'), f.type, f.name)}`);
		lines.push('            else -> {}', '        }', '    }');
		lines.push('    override fun jsAccessorKind(key: String): String? = when (key) {');
		for (const f of fields) if (f.accessor) lines.push(`        ${kotlinString(f.name)} -> ${kotlinString(f.accessor.get && f.accessor.set ? 'Getter/Setter' : f.accessor.get ? 'Getter' : 'Setter')}`);
		lines.push('        else -> null', '    }', '}');
		return lines.join('\n');
	},

	/** What an object literal's class implements by its members: an iterator (`next`), an iterable (`[Symbol.iterator]`). */
	shapeProtocols(this: Translator, fields: ShapeField[]): { conformance: string; lines: string[] }[] {
		const out: { conformance: string; lines: string[] }[] = [];
		const fn = (n: string) => {
			const f = fields.find((x) => x.name === n && !x.accessor);
			const parts = f && functionTypeParts(f.type);
			return f && parts ? { name: n, member: memberOf(f), params: parts.params.length, ret: parts.ret, param: parts.params[0] } : undefined;
		};
		const methods = ['next', 'return', 'throw'].map(fn).filter((m): m is NonNullable<typeof m> => !!m);
		const protocol = this.iteratorProtocol(methods);
		if (protocol) out.push(protocol);
		// Its own `toString()`/`valueOf()`, which string and number conversion call (the field holds the function).
		const toStr = fn('toString'),
			valueOf = fn('valueOf');
		if (toStr && !toStr.params) out.push({ conformance: 'JSStringConvertible', lines: [`    override fun toString(): String = ${RT.jsToString}(this.${toStr.member}.invoke())`] });
		if (valueOf && !valueOf.params) out.push({ conformance: 'JSValueOf', lines: [`    override fun jsValueOf(): Any? = this.${valueOf.member}.invoke()`] });
		const toPrimitive = fn('jsToPrimitive');
		if (toPrimitive && toPrimitive.params <= 1) {
			const call = `this.jsToPrimitive.invoke(${toPrimitive.params ? 'hint' : ''})`;
			out.push({ conformance: 'JSToPrimitive', lines: [`    override fun jsToPrimitive(hint: String): Any? = ${toPrimitive.ret === 'Unit' ? `kotlin.run { ${call}; null }` : call}`] });
		} else if ((toStr && !toStr.params) || (valueOf && !valueOf.params)) {
			const own = (m: typeof toStr) => (m && !m.params ? `{ this.${m.member}.invoke() }` : 'null');
			out.push({ conformance: 'JSToPrimitive', lines: [`    override fun jsToPrimitive(hint: String): Any? = ${RT.jsOrdinaryToPrimitive}(hint, ${own(valueOf)}, ${own(toStr)})`] });
		}
		if (fields.some((f) => f.symbol && f.name === 'jsToStringTag' && !f.accessor && f.type === 'String')) out.push({ conformance: 'JSToStringTag', lines: [] });
		const symbolIter = fields.find((x) => x.name === 'jsSymbolIterator' && !x.accessor);
		const symbolIterParts = symbolIter && !holdsNil(heldOf(spelledType(symbolIter.type))) ? functionTypeParts(symbolIter.type) : null;
		if (symbolIter && symbolIterParts && symbolIterParts.params.length === 0) {
			const ret = symbolIterParts.ret;
			const rawExpr = ret === 'Unit' ? 'kotlin.run { jsSymbolIterator(); null }' : 'jsSymbolIterator()';
			const anyExpr = /^JS(?:Iterator|Generator)<.*>$/.test(ret) || ret === 'JSIteratorProtocol' ? 'jsSymbolIterator()' : `${RT.jsIteratorResult}(${rawExpr})`;
			out.push({
				conformance: 'JSIterableValue',
				lines: [`    override fun jsAnyIterator(): JSIteratorProtocol = ${anyExpr}`, `    override fun jsRawIterator(): Any? = ${rawExpr}`],
			});
		}
		const symbolAsyncIter = fields.find((x) => x.name === 'jsSymbolAsyncIterator' && !x.accessor);
		const symbolAsyncParts = symbolAsyncIter && !holdsNil(heldOf(spelledType(symbolAsyncIter.type))) ? functionTypeParts(symbolAsyncIter.type) : null;
		if (symbolAsyncIter && symbolAsyncParts && symbolAsyncParts.params.length === 0) {
			const ret = symbolAsyncParts.ret;
			const rawExpr = ret === 'Unit' ? 'kotlin.run { jsSymbolAsyncIterator(); null }' : 'jsSymbolAsyncIterator()';
			const anyExpr = /^JS(?:AsyncIterator|AsyncGenerator)<.*>$/.test(ret) || ret === 'JSAsyncIteratorProtocol' ? 'jsSymbolAsyncIterator()' : `${RT.jsAsyncIteratorResult}(${rawExpr})`;
			out.push({ conformance: 'JSAsyncIterableValue', lines: [`    override fun jsAnyAsyncIterator(): JSAsyncIteratorProtocol = ${anyExpr}`] });
		}
		return out;
	},

	/** `JSDynamic`: the object's keys (`plan`, its plan's state) and members by name, for printing, JSON and untyped access. */
	dynamicMembers(this: Translator, plan: ShapePlan, members: DynamicMembers): string[] {
		const { fields, className, inherits = false, superKeysLast = false, symbols = [], methods = [], superclass, receiver, keyIndex = false, symbolBase } = members;
		const { keyed, appBase, expando, expandoAbove, extra, defined, rewritten, noted, nilNull, made } = memberKeysOf(plan);
		const fallbackGet = expando ? `${RT.jsExpandoGet}(this, key)` : extra ? `jsExtra?.let { ${RT.jsField}(it, key) }` : 'null';
		// A class's noted string, number or boolean field stores its zero; the notes tell null and undefined.
		const zeroNoted = (f: { name: string; type: string }) => plan.kind === 'class' && noted(f.name) && ['Double', 'String', 'Boolean'].includes(f.type);
		const fallbackSet = expando ? `${RT.jsExpandoSet}(this, key, value)` : extra ? `${RT.jsSet}((jsExtra ?: JSObject().also { jsExtra = it }), key, value)` : '';
		const accessors = (members.accessors ?? []).filter((a) => !fields.some((f) => f.name === a.name) && !methods.some((m) => m.name === a.name));
		// A made field the prototype gives a value is in the object (`key in o`) before it is a key of its own.
		const hasMembers = [...new Set([...accessors.map((a) => accessorKey(a.name)), ...methods.filter((m) => !m.key).map((m) => m.name), ...fields.filter((f) => f.made === 'inherited').map((f) => f.name)])];
		const at = (n: string) => {
			const k = keyed?.keys.findIndex((x) => x.name === n) ?? -1;
			return k < 0 ? Infinity : k;
		};
		const madePresent = (n: string) => {
			const at = madeBitIn(made!, n);
			return `(jsMadeBits${at.word} and (1L shl ${at.bit})) != 0L`;
		};
		// A field a source base declares too is one key, which the base's keys list; an abstract field is none, and a field over
		// abstract declarations only is the class's own. Prototype-registered `@nsProperty` accessors (`expando: true`) live on
		// the prototype chain (or `jsExpando` if written directly) and are never own declared fields.
		const own = fields.filter((f) => !(f as { expando?: boolean }).expando && !abstractField(f.at) && (!inherits || !f.at || !this.redeclaredField(f.at) || overAbstractOnly(f.at, this.checker)));
		const sorted = keyed ? [...own].sort((a, b) => at(a.name) - at(b.name)) : inPlanOrder(plan, own);
		type KeyStep = { kind: 'literal'; name: string } | { kind: 'cond'; cond: string; name: string } | { kind: 'all'; expr: string };
		const fieldSteps: KeyStep[] = sorted.map((f): KeyStep => {
			if (defined(f.name)) {
				const raw = f.made
					? `(if (${madePresent(f.name)}) listOf(${kotlinString(f.name)}) else listOf())`
					: !keyed
						? holdsNil(heldOf(spelledType(f.type))) && !nilNull(f.name)
							? `(if (${ident(memberOf(f))} == null${noted(f.name) ? ` && jsNulls?.contains(${kotlinString(f.name)}) != true` : ''}) listOf() else listOf(${kotlinString(f.name)}))`
							: `listOf(${kotlinString(f.name)})`
						: (() => {
								const present = this.keyPresent(keyed, f.name);
								return present ? `(if (${present}) listOf(${kotlinString(f.name)}) else listOf())` : `listOf(${kotlinString(f.name)})`;
							})();
				return { kind: 'all', expr: `${RT.jsDefinedKeys}(this, ${kotlinString(f.name)}, ${raw})` };
			}
			if (f.made) return { kind: 'cond', cond: madePresent(f.name), name: f.name };
			if (!keyed) {
				if (holdsNil(heldOf(spelledType(f.type))) && !nilNull(f.name)) {
					const cond = `${ident(memberOf(f))} != null${noted(f.name) ? ` || jsNulls?.contains(${kotlinString(f.name)}) == true` : ''}`;
					return { kind: 'cond', cond, name: f.name };
				}
				return { kind: 'literal', name: f.name };
			}
			const present = this.keyPresent(keyed, f.name);
			return present ? { kind: 'cond', cond: present, name: f.name } : { kind: 'literal', name: f.name };
		});
		// An accessor's key is the object's own once `Object.defineProperty` gives it one.
		fieldSteps.push(...accessors.filter((a) => a.defined).map((a): KeyStep => ({ kind: 'all', expr: `${RT.jsDefinedKeys}(this, ${kotlinString(accessorKey(a.name))}, listOf())` })));
		const buildKeyList = (baseExpr: string | null, steps: KeyStep[], includeExpando: boolean, baseLast = false): string => {
			if (!baseExpr && !includeExpando) {
				if (!steps.length) return 'listOf()';
				if (steps.every((s) => s.kind === 'literal')) return `listOf(${steps.map((s) => kotlinString(s.name)).join(', ')})`;
				if (steps.length === 1) {
					const s = steps[0];
					if (s.kind === 'cond') return `(if (${s.cond}) listOf(${kotlinString(s.name)}) else listOf())`;
					if (s.kind === 'all') return s.expr;
				}
			}
			if (!steps.length && !includeExpando) return baseExpr ?? 'listOf()';
			if (!steps.length && !baseExpr && includeExpando) return '(jsExpando?.jsKeys ?: listOf())';
			const stmts: string[] = [];
			if (baseExpr && !baseLast) stmts.push(`__k.addAll(${baseExpr})`);
			for (const s of steps) {
				if (s.kind === 'literal') stmts.push(`__k.add(${kotlinString(s.name)})`);
				else if (s.kind === 'cond') stmts.push(`if (${s.cond}) __k.add(${kotlinString(s.name)})`);
				else stmts.push(`__k.addAll(${s.expr})`);
			}
			if (baseExpr && baseLast) stmts.push(`__k.addAll(${baseExpr})`);
			if (includeExpando) stmts.push('jsExpando?.let { __k.addAll(it.jsKeys) }');
			const cap = Math.max(4, steps.length + (baseExpr ? 4 : 0) + (includeExpando ? 4 : 0));
			return `ArrayList<String>(${cap}).also { __k -> ${stmts.join('; ')} }`;
		};
		const expandoKeys = expando ? ['(jsExpando?.jsKeys ?: listOf())'] : [];
		const keyLines = made
			? !made.declares && !fieldSteps.length
				? []
				: [
						`    override val jsDeclaredKeys: List<String> get() = ${buildKeyList(made.declares ? (inherits ? 'super.jsKeys' : null) : 'super.jsDeclaredKeys', fieldSteps, false)}`,
						...(made.declares ? [`    override val jsKeys: List<String> get() = ${RT.jsMadeKeys}(jsMade, ${['jsDeclaredKeys', ...expandoKeys].join(' + ')})`] : []),
					]
			: !keyed?.ordered
				? // A subclass adding no keys has its superclass's.
					inherits && !fieldSteps.length && !expando
					? []
					: [
							`    override val jsKeys: List<String> get() = ${expandoAbove && inherits ? `${RT.jsKeysBeforeExpando}(super.jsKeys, ${buildKeyList(null, fieldSteps, expando)}, jsExpando)` : buildKeyList(inherits ? 'super.jsKeys' : null, fieldSteps, expando, superKeysLast)}`,
						]
				: appBase
					? fieldSteps.length
						? [`    override val jsFieldKeys: List<String> get() = ${buildKeyList('super.jsFieldKeys', fieldSteps, false)}`]
						: []
					: [`    override val jsFieldKeys: List<String> get() = ${buildKeyList(inherits ? 'super.jsKeys' : null, fieldSteps, false)}`, `    override val jsKeys: List<String> get() = ${RT.jsOrderedKeys}(jsOrder, jsFieldKeys${expandoKeys.length ? ' + jsAddedKeys' : ''})`];
		const definedGet = (f: { name: string; defined?: boolean }, read: string) => (f.defined || defined(f.name) ? `${RT.jsDefinedGet}(this, ${kotlinString(f.name)}).let { if (it != null) it.value else ${read} }` : read);
		const definedSet = (f: { name: string; defined?: boolean }, write: string) => (f.defined || defined(f.name) ? `{ if (!${RT.jsDefinedSet}(this, ${kotlinString(f.name)}, value)) ${write.startsWith('{') ? write : `{ ${write} }`} }` : write);
		const withDefined = (f: { name: string; defined?: boolean }, line: string, wrap: (f: { name: string; defined?: boolean }, code: string) => string) => {
			const at = line.indexOf(' -> ');
			return line.slice(0, at + 4) + wrap(f, line.slice(at + 4));
		};
		// A field whose key is not made yet reads undefined, whatever zero its storage holds.
		const absentUndefined = (f: { name: string; made?: 'unset' | 'inherited' }, line: string) => {
			const present = f.made === 'unset' ? madePresent(f.name) : keyed && this.keyPresent(keyed, f.name);
			if (!present) return line;
			const at = line.indexOf(' -> ');
			return `${line.slice(0, at + 4)}if (${present}) ${line.slice(at + 4)} else null`;
		};
		const ownNames = new Set([...this.instanceKeys()].map((d) => d.name.getText()));
		// What `jsInvoke` / `jsInvoke1` call for a method (`obj[key](…)`): the method on this object, with no function made to hold it.
		const invokeCalls = new Map<object, string>();
		const invoke1Calls = new Map<object, string>();
		// A method read by name is a script function calling it with the arguments it is given.
		const method = (m: { name: string; key?: string; params: string[]; rest?: boolean; readsArguments?: boolean; defaults?: (string | undefined)[]; unread?: boolean[]; ret: string }) => {
			const args = m.readsArguments
				? ['JSArray(__a.toMutableList())']
				: m.params.map((t, k) => {
						if (m.rest && k === m.params.length - 1) {
							const el = t.replace(/^JSArray<(.*)>\??$/, '$1');
							return isUntyped(spelledType(el)) ? `JSArray(__a.drop(${k}).toMutableList())` : `JSArray(__a.drop(${k}).map { ${this.fromAnyCode('it', el, true)} }.toMutableList())`;
						}
						if (m.unread?.[k] && this.zero(t)) return this.zero(t)!;
						const read = this.fromAnyCode(this.marks.pureCode(`__a.getOrNull(${k})`), t, true);
						return m.defaults?.[k] ? `(if (__a.getOrNull(${k}) == null) ${m.defaults[k]} else ${read})` : read;
					});
			// An app class's method sees the object it is called on as `this` when that is one of the class's (`obj[k].call(other)`).
			const call = `${receiver && !m.key ? `${RT.jsMethodReceiver}(__s, this, ${receiver}::class.java)` : 'this'}.${this.methodIdent(m.name)}(${args.join(', ')})`;
			invokeCalls.set(m, `this.${this.methodIdent(m.name)}(${args.join(', ')})`);
			if (!m.readsArguments && !m.rest) {
				const args1 = m.params.map((t, k) => {
					if (m.unread?.[k] && this.zero(t)) return this.zero(t)!;
					if (k === 0) {
						const read = this.fromAnyCode(this.marks.pureCode('__a0'), t, true);
						return m.defaults?.[0] ? `(if (__a0 == null) ${m.defaults[0]} else ${read})` : read;
					}
					return m.defaults?.[k] ?? this.fromAnyCode('null', t, true);
				});
				invoke1Calls.set(m, `this.${this.methodIdent(m.name)}(${args1.join(', ')})`);
			}
			const fn =
				receiver && !m.key
					? !m.readsArguments && !m.rest && m.params.length === 0
						? `JSMethod.nullary { __s -> ${m.ret === 'Unit' ? `${call}; null` : call} }`
						: !m.readsArguments && !m.rest && m.params.length === 1
							? (() => {
									const unread0 = !!(m.unread?.[0] && this.zero(m.params[0]));
									const arg0 = unread0
										? this.zero(m.params[0])!
										: (() => {
												const read = this.fromAnyCode(this.marks.pureCode('__a0'), m.params[0], true);
												return m.defaults?.[0] ? `(if (__a0 == null) ${m.defaults[0]} else ${read})` : read;
											})();
									const call1 = `${RT.jsMethodReceiver}(__s, this, ${receiver}::class.java).${this.methodIdent(m.name)}(${arg0})`;
									return `JSMethod.unary(1) { __s, ${unread0 ? '_' : '__a0'} -> ${m.ret === 'Unit' ? `${call1}; null` : call1} }`;
								})()
							: `JSMethod(${m.params.length}) ${lambda(['__s', '__a'], m.ret === 'Unit' ? `${call}; null` : call)}`
					: `${RT.jsFunction} ${lambda(['__a'], m.ret === 'Unit' ? `${call}; null` : call)}`;
			return `        ${m.key ?? kotlinString(m.name)} -> ${!m.key && ownNames.has(m.name) ? `(${RT.jsOwnProperty}(this, ${kotlinString(m.name)}) ?: JSFound(${fn})).value` : fn}`;
		};
		const symbolCollectLines = !symbols.length
			? []
			: (() => {
					const stmts = [
						...symbols.filter((f) => !f.optional).map((f) => `out.add(${f.key})`),
						...symbols.filter((f) => f.optional).map((f) => `if (this.${f.member} != null) out.add(${f.key})`),
						...(extra ? ['(jsExtra as? JSSymbolKeyed)?.jsCollectSymbolKeys(out)'] : []),
					];
					if (expando || symbolBase?.expando) {
						const body = [...(symbolBase?.expando ? ['super.jsCollectDeclaredSymbolKeys(out)'] : []), ...stmts].join('; ');
						return [`    override fun jsCollectDeclaredSymbolKeys(out: MutableList<String>) { ${body} }`];
					}
					const body = [...(symbolBase?.keyed ? ['super.jsCollectSymbolKeys(out)'] : []), ...stmts].join('; ');
					return [
						`    override fun jsCollectSymbolKeys(out: MutableList<String>) { ${body} }`,
						`    override val jsSymbolKeys: List<String> get() = ArrayList<String>(${Math.max(4, symbols.length)}).also { jsCollectSymbolKeys(it) }`,
					];
				})();
		const getEntries = [
			// A field Kotlin declares `lateinit` (an object type, unset): undefined until set.
			...fields.map((f) => ({
				name: f.name,
				line: withDefined(
					f,
					absentUndefined(
						f,
						zeroNoted(f)
							? `        ${kotlinString(f.name)} -> ${RT.jsNotedNullish}(this.${ident(memberOf(f))}, jsNulls, jsUnset, ${kotlinString(f.name)})`
							: noted(f.name)
								? `        ${kotlinString(f.name)} -> ${RT.jsNullable}(${RT.jsUnsetIsUndefined} { this.${ident(memberOf(f))} }, jsNulls, ${kotlinString(f.name)})`
								: !this.library && !holdsNil(heldOf(spelledType(f.type))) && this.zero(f.type) === null && f.type !== 'Unit' && !this.isTypeParameterName(f.type)
									? `        ${kotlinString(f.name)} -> ${RT.jsUnsetIsUndefined} { ${f.own ? this.scriptFunctionRead(`this.${ident(memberOf(f))}`, f.type) : `this.${ident(memberOf(f))}`} }`
									: `        ${kotlinString(f.name)} -> ${nilNull(f.name) ? `${RT.jsNulled}(this.${ident(memberOf(f))})` : f.own ? this.scriptFunctionRead(`this.${ident(memberOf(f))}`, f.type) : `this.${ident(memberOf(f))}`}`,
					),
					definedGet,
				),
			})),
			...accessors.filter((a) => a.readable || a.defined).map((a) => ({ name: accessorKey(a.name), line: withDefined({ name: accessorKey(a.name), defined: a.defined }, `        ${kotlinString(accessorKey(a.name))} -> ${a.readable ? `this.${ident(a.name)}` : 'null'}`, definedGet) })),
			...symbols.map((f) => ({ key: f.key, fixed: !!f.fixed, either: !!f.either, maybeUndefined: !!f.maybeUndefined, optionalMember: f.optional ? f.member : undefined, isMethod: false, line: `        ${f.key} -> this.${f.member}` })),
			...methods.filter((m) => !fields.some((f) => f.name === m.name)).map((m) => (m.key ? { key: m.key, fixed: !!m.fixed, either: !!m.either, maybeUndefined: !!m.maybeUndefined, isMethod: true, line: method(m) } : { name: m.name, line: method(m) })),
		];
		const superHasSymbol = inherits ? (superclass ? `super<${superclass}>.jsHasDeclaredSymbol(key)` : 'super.jsHasDeclaredSymbol(key)') : extra ? `(jsExtra?.let { ${RT.jsHasKey}(it, key) } == true)` : 'false';
		const superHasSymbolMethod = inherits ? (superclass ? `super<${superclass}>.jsHasSymbolMethod(key)` : 'super.jsHasSymbolMethod(key)') : 'false';
		const { lines: getLines, hasSymbolLine, hasSymbolMethodLine } = this.byNameGet(getEntries, inherits ? 'super.jsGet(key)' : fallbackGet, keyIndex, superHasSymbol, extra, { superHasSymbolMethod });
		// `obj[key](…)` of a method this class declares, called directly; a key it holds otherwise (a field, an accessor, a
		// method an instance may own) is no method of its, so a superclass's of that name is not called in its place.
		// A value, not a function: the runtime's sentinel for a key that names no method of the class.
		const noMethod = 'jsNoMethod';
		const invokeEntries = [
			...fields.map((f) => ({ name: f.name, line: `        ${kotlinString(f.name)} -> ${noMethod}` })),
			...accessors.filter((a) => a.readable || a.defined).map((a) => ({ name: accessorKey(a.name), line: `        ${kotlinString(accessorKey(a.name))} -> ${noMethod}` })),
			...symbols.map((f) => ({ key: f.key, fixed: !!f.fixed, either: !!f.either, maybeUndefined: !!f.maybeUndefined, line: `        ${f.key} -> ${noMethod}` })),
			...methods
				.filter((m) => !fields.some((f) => f.name === m.name))
				.map((m) => {
					const c = invokeCalls.get(m);
					const body = !c || (!m.key && ownNames.has(m.name)) ? noMethod : m.ret === 'Unit' ? `{ ${c}; null }` : c;
					return m.key ? { key: m.key, fixed: !!m.fixed, either: !!m.either, maybeUndefined: !!m.maybeUndefined, line: `        ${m.key} -> ${body}` } : { name: m.name, line: `        ${kotlinString(m.name)} -> ${body}` };
				}),
		];
		const invoke1Entries = [
			...fields.map((f) => ({ name: f.name, line: `        ${kotlinString(f.name)} -> ${noMethod}` })),
			...accessors.filter((a) => a.readable || a.defined).map((a) => ({ name: accessorKey(a.name), line: `        ${kotlinString(accessorKey(a.name))} -> ${noMethod}` })),
			...symbols.map((f) => ({ key: f.key, fixed: !!f.fixed, either: !!f.either, maybeUndefined: !!f.maybeUndefined, line: `        ${f.key} -> ${noMethod}` })),
			...methods
				.filter((m) => !fields.some((f) => f.name === m.name))
				.map((m) => {
					const c = invokeCalls.get(m);
					if (!c || (!m.key && ownNames.has(m.name))) {
						return m.key ? { key: m.key, fixed: !!m.fixed, either: !!m.either, maybeUndefined: !!m.maybeUndefined, line: `        ${m.key} -> ${noMethod}` } : { name: m.name, line: `        ${kotlinString(m.name)} -> ${noMethod}` };
					}
					const c1 = invoke1Calls.get(m);
					const body = c1 ? (m.ret === 'Unit' ? `{ ${c1}; null }` : c1) : 'this.jsInvoke(key, arrayOf(__a0))';
					return m.key ? { key: m.key, fixed: !!m.fixed, either: !!m.either, maybeUndefined: !!m.maybeUndefined, line: `        ${m.key} -> ${body}` } : { name: m.name, line: `        ${kotlinString(m.name)} -> ${body}` };
				}),
		];
		const invokeLines = methods.length
			? [
					...this.byNameGet(invokeEntries, inherits ? 'super.jsInvoke(key, __a)' : noMethod, keyIndex, 'false', false, { head: '    override fun jsInvoke(key: String, __a: Array<out Any?>): Any? = ', indexName: 'JSInvokeKeys' }).lines,
					...this.byNameGet(invoke1Entries, inherits ? 'super.jsInvoke1(key, __a0)' : noMethod, keyIndex, 'false', false, { head: '    override fun jsInvoke1(key: String, __a0: Any?): Any? = ', indexName: 'JSInvokeKeys', skipIndex: true }).lines,
				]
			: [];
		return [
			...keyLines,
			...symbolCollectLines,
			`    override val jsClassName: String? get() = ${className ? kotlinString(className) : 'null'}`,
			...getLines,
			...invokeLines,
			`    override fun jsSet(key: String, value: Any?) {`,
			'        when (key) {',
			// A registered property's accessor is the prototype's, which converts what script sets (`col = "1"`): the value as it is.
			// A null is noted after the store, whose setter reads the key's state from before it; a field written through to its
			// source (`rewritten`) is written again once the null is noted.
			...fields.map((f) =>
				withDefined(
					f,
					`            ${kotlinString(f.name)} -> ${(f as { expando?: boolean }).expando ? `${RT.jsExpandoSet}(this, ${kotlinString(f.name)}, value)` : zeroNoted(f) ? `{ this.${ident(memberOf(f))} = if (${RT.jsIsNullish}(value)) ${f.type === 'Double' ? '(if (value == null) Double.NaN else 0.0)' : this.zero(f.type)} else ${this.storeFromAny(f)}; jsNulls = ${RT.jsNoteNull}(jsNulls, ${kotlinString(f.name)}, value); jsUnset = ${RT.jsNoteUnset}(jsUnset, ${kotlinString(f.name)}, value)${rewritten(f.name) ? `; jsWriteThrough(${kotlinString(f.name)})` : ''} }` : noted(f.name) ? `{ this.${ident(memberOf(f))} = ${holdsNil(heldOf(spelledType(f.type))) ? this.storeFromAny(f) : `if (${RT.jsIsNullish}(value)) ${RT.jsUncheckedNull}<${f.type}>() else ${this.storeFromAny(f)}`}; jsNulls = ${RT.jsNoteNull}(jsNulls, ${kotlinString(f.name)}, value)${rewritten(f.name) ? `; jsWriteThrough(${kotlinString(f.name)})` : ''} }` : `this.${ident(memberOf(f))} = ${this.storeFromAny(f)}`}`,
					definedSet,
				),
			),
			// A setter takes what script gives it (`textWrap = "true"`): as JavaScript reads it as the setter's type.
			...accessors.filter((a) => a.settable || a.defined).map((a) => withDefined({ name: accessorKey(a.name), defined: a.defined }, `            ${kotlinString(accessorKey(a.name))} -> ${!a.settable ? '{}' : (a.set ?? `this.${ident(a.name)} = ${a.type === 'Boolean' ? `${RT.jsTruthy}(value)` : a.type === 'Double' ? `${RT.jsToNumber}(value)` : this.fromAnyCode('value', a.type, true)}`)}`, definedSet)),
			...symbols.map((f) => `            ${f.key} -> this.${f.member} = ${this.fromAny('value', f.type)}`),
			`            else -> ${inherits ? 'super.jsSet(key, value)' : fallbackSet || '{}'}`,
			'        }',
			'    }',
			...(hasSymbolLine ? [hasSymbolLine] : []),
			...(hasSymbolMethodLine ? [hasSymbolMethodLine] : []),
			// `key in object` of a member its class declares (an accessor, a method), or an inherited key on `jsExtra`'s prototype.
			...(hasMembers.length || extra
				? [
						`    override fun jsHasMember(key: String): Boolean = ${
							hasMembers.length
								? `when (key) { ${hasMembers.map(kotlinString).join(', ')} -> true; else -> ${inherits && superclass ? `super<${superclass}>.jsHasMember(key)` : extra ? `(jsExtra?.let { ${RT.jsHasKey}(it, key) } == true)` : 'false'} }`
								: `(jsExtra?.let { ${RT.jsHasKey}(it, key) } == true)`
						}`,
					]
				: []),
		];
	},

	/**
	 * `jsGet` over a class's members by name, `entries` in their order: each a constant key (`name`) or a key a symbol gives
	 * (`key`), which a `jsPropertyKey` spelling may make any string. Kotlin dispatches a `when` over constant strings by
	 * hash, and one with any other condition by comparing each in turn; so where no constant key can be a symbol's key or
	 * "undefined" (a missing symbol's), the constants are a `when` of their own and only such a key goes on to the others.
	 * Those, where every one is `fixed` and the class may keep one (`keyIndex`), are found by their place in a `JSKeyIndex`.
	 */
	byNameGet(
		this: Translator,
		entries: ({ name: string; line: string } | { key: string; fixed: boolean; either?: boolean; maybeUndefined?: boolean; optionalMember?: string; isMethod?: boolean; line: string })[],
		fallback: string,
		keyIndex: boolean,
		superHasSymbol: string,
		extra: boolean,
		opts: { head?: string; indexName?: string; superHasSymbolMethod?: string; skipIndex?: boolean } = {},
	): { lines: string[]; hasSymbolLine: string | null; hasSymbolMethodLine: string | null } {
		const head = opts.head ?? '    override fun jsGet(key: String): Any? = ';
		const indexName = opts.indexName ?? 'JSSymbolKeys';
		const superHasMethod = opts.superHasSymbolMethod;
		const computed = entries.flatMap((e) => ('key' in e ? [e] : []));
		const computedMethods = computed.filter((e) => e.isMethod);
		const constant = entries.flatMap((e) => ('name' in e ? [e] : []));
		const split = computed.length > 0 && computed.every((e) => !e.either && !e.key.startsWith(`${RT.jsPropertyKey}(`)) && constant.every((e) => !e.name.startsWith('\u0000') && e.name !== 'undefined');
		const hasSymbolCheck = (e: { key: string; optionalMember?: string }) => (e.optionalMember ? `this.${e.optionalMember} != null` : 'true');
		if (!split) {
			const hasSymbolLine =
				computed.length || extra
					? computed.length
						? `    override fun jsHasDeclaredSymbol(key: String): Boolean = when (key) { ${computed.map((e) => `${e.key} -> ${hasSymbolCheck(e)}`).join('; ')}; else -> ${superHasSymbol} }`
						: `    override fun jsHasDeclaredSymbol(key: String): Boolean = ${superHasSymbol}`
					: null;
			const hasSymbolMethodLine =
				superHasMethod && computedMethods.length
					? `    override fun jsHasSymbolMethod(key: String): Boolean = when (key) { ${computedMethods.map((e) => `${e.key} -> true`).join('; ')}; else -> ${superHasMethod} }`
					: null;
			return { lines: [`${head}when (key) {`, ...entries.map((e) => e.line), `        else -> ${fallback}`, '    }'], hasSymbolLine, hasSymbolMethodLine };
		}
		const undefinedKey = computed.some((e) => e.maybeUndefined || e.key.includes('?: "undefined"')) ? ' && key != "undefined"' : '';
		const fixedEntries = computed.filter((e) => e.fixed);
		const dynamicEntries = computed.filter((e) => !e.fixed);
		const indexed = keyIndex && fixedEntries.length > 2;
		const index = indexed && !opts.skipIndex ? [`    private object ${indexName} { val index = JSKeyIndex(${fixedEntries.length}) { when (it) { ${fixedEntries.map((e, i) => `${i} -> ${e.key}`).join('; ')}; else -> "" } } }`] : [];
		const branchBody = (e: { key: string; line: string }) => {
			const at = `        ${e.key} -> `;
			if (!e.line.startsWith(at)) throw new Error(`byNameGet: a branch not keyed by ${e.key}`);
			return e.line.slice(at.length);
		};
		const symbolic = (indent: string) => {
			if (indexed) {
				const elseBranch = dynamicEntries.length
					? [
							`${indent}    else -> when (key) {`,
							...dynamicEntries.map((e) => `${indent}        ${e.key} -> ${branchBody(e)}`),
							`${indent}        else -> ${fallback}`,
							`${indent}    }`,
						]
					: [`${indent}    else -> ${fallback}`];
				return [
					`if (!${RT.jsIsSymbolKey}(key)${undefinedKey}) ${fallback} else when (${indexName}.index.of(key)) {`,
					...fixedEntries.map((e, i) => `${indent}    ${i} -> ${branchBody(e)}`),
					...elseBranch,
					`${indent}}`,
				];
			}
			return [
				`if (!${RT.jsIsSymbolKey}(key)${undefinedKey}) ${fallback} else when (key) {`,
				...computed.map((e) => `${indent}    ${e.key} -> ${branchBody(e)}`),
				`${indent}    else -> ${fallback}`,
				`${indent}}`,
			];
		};
		const hasSymbolLine = (() => {
			if (indexed) {
				const optFixed = fixedEntries.map((e, i) => ({ i, m: e.optionalMember })).filter((x): x is { i: number; m: string } => !!x.m);
				const dynTail = dynamicEntries.length ? `when (key) { ${dynamicEntries.map((e) => `${e.key} -> ${hasSymbolCheck(e)}`).join('; ')}; else -> ${superHasSymbol} }` : superHasSymbol;
				if (!optFixed.length) {
					return `    override fun jsHasDeclaredSymbol(key: String): Boolean = JSSymbolKeys.index.of(key) >= 0 || ${dynTail}`;
				}
				return `    override fun jsHasDeclaredSymbol(key: String): Boolean = when (val __i = JSSymbolKeys.index.of(key)) { ${optFixed.map((x) => `${x.i} -> this.${x.m} != null`).join('; ')}; else -> __i >= 0 || ${dynTail} }`;
			}
			return `    override fun jsHasDeclaredSymbol(key: String): Boolean = when (key) { ${computed.map((e) => `${e.key} -> ${hasSymbolCheck(e)}`).join('; ')}; else -> ${superHasSymbol} }`;
		})();
		const hasSymbolMethodLine = (() => {
			if (!superHasMethod || !computedMethods.length) return null;
			if (indexed) {
				const nonMethodFixed = fixedEntries.map((e, i) => ({ i, isMethod: !!e.isMethod })).filter((x) => !x.isMethod);
				const dynMethods = dynamicEntries.filter((e) => e.isMethod);
				const dynTail = dynMethods.length ? `when (key) { ${dynMethods.map((e) => `${e.key} -> true`).join('; ')}; else -> ${superHasMethod} }` : superHasMethod;
				if (!nonMethodFixed.length) {
					return `    override fun jsHasSymbolMethod(key: String): Boolean = ${indexName}.index.of(key) >= 0 || ${dynTail}`;
				}
				return `    override fun jsHasSymbolMethod(key: String): Boolean = when (val __i = ${indexName}.index.of(key)) { ${nonMethodFixed.map((x) => `${x.i} -> false`).join('; ')}; else -> __i >= 0 || ${dynTail} }`;
			}
			return `    override fun jsHasSymbolMethod(key: String): Boolean = when (key) { ${computedMethods.map((e) => `${e.key} -> true`).join('; ')}; else -> ${superHasMethod} }`;
		})();
		const lines = !constant.length
			? [...index, ...symbolic('    ').map((l, i) => (i ? l : head + l))]
			: [...index, `${head}when (key) {`, ...constant.map((e) => e.line), ...symbolic('        ').map((l, i) => (i ? l : `        else -> ${l}`)), '    }'];
		return { lines, hasSymbolLine, hasSymbolMethodLine };
	},

	/** A dynamic setter's `value` (`obj[key] = v`, a binding's write) where Kotlin holds the field `f`. */
	storeFromAny(this: Translator, f: { name: string; type: string; at?: ts.PropertyDeclaration }): string {
		return placeCode(this.placement, this.marks.pureCode('value'), codeStoreSlot(this.placement, f.type, f.at)) ?? this.fromAny(this.marks.pureCode('value'), f.type, f.name);
	},

	fromAnyCode(this: Translator, code: string, type: string, orZero = false): string {
		const zero = this.zero(type);
		// Library mode: another primitive converts, as JavaScript reads it where it is used, and an object is a TypeError.
		if (orZero && type === 'Double') return `${this.library ? RT.jsConvertedNumberOrZero : RT.jsNumberOrZero}(${code})`;
		if (orZero && this.library && type === 'String') return `${RT.jsConvertedStringOrEmpty}(${code})`;
		if (orZero && this.library && type === 'Boolean') return `${RT.jsConvertedBooleanOrFalse}(${code})`;
		// App code: an untyped string or boolean is converted as JavaScript converts it where it is used, never refused.
		if (orZero && (type === 'String' || type === 'Boolean')) return this.fromAny(code, type);
		if (orZero && zero && zero !== 'null' && !type.endsWith('?') && (isKit(spelledType(type), 'JSRecord') || isKit(spelledType(type), 'JSArray'))) return `(${this.fromAny(code, `${type}?`)} ?: ${zero})`;
		if (orZero && zero && zero !== 'null' && !type.endsWith('?') && !isKit(spelledType(type), 'JSNullish')) return `(${safeCast(code, type)} ?: ${zero})`;
		return this.fromAny(code, type);
	},

	/** Kotlin code reading an untyped value (`Any?`) as `type`; `name` is the field or variable it goes to, for the TypeError. */
	fromAny(this: Translator, code: string, type: string, name?: string): string {
		if (isUntyped(spelledType(type)) || this.constructs(code, type)) return code;
		const nullish = /^JSNullish<(.*)>$/.exec(type);
		if (nullish) return this.nullishOfAny(code, nullish[1]);
		// An Error held untyped (a caught or rejected value): the error, or a view of what was thrown instead.
		if (type === 'JSError' && !this.lenient) return `${RT.jsErrorOf}(${code})`;
		// A call's value read as nothing: the call still runs.
		if (type === 'Unit') return this.marks.isPure(code) ? this.marks.pureCode('Unit') : this.marks.marked(`kotlin.run { ${code}; Unit }`, { op: 'discarded', of: this.marks.valueOf(code) });
		if (code === 'null' && type.endsWith('?')) return 'null';
		const unbox = this.unboxStep(type);
		const unlessNull = (x: string, body: string) => this.marks.nullableCode(this.marks.marked(`${RT.jsUnlessNullish}(${x}) { ${body} }`, { op: 'unlessNullish' }));
		const pureOrNull = (x: string, body: string) => (this.marks.isPure(x) ? this.marks.nullableCode(`(if (${RT.jsIsNullish}(${x})) null else ${body})`) : unlessNull(x, body.replaceAll(x, 'it')));
		const m = unbox.composite === 'array' ? /^JSArray<(.*)>(\??)$/.exec(type) : null;
		if (m) {
			observers.keep?.('kotlin', 'untyped-read', 'Any?', type, this.currentFile, !!this.library);
			const read = (x: string) => `${RT.jsArrayFrom}(${x}) { ${this.fromAny('it', m[1])} }`;
			if (!m[2]) return read(code);
			return this.marks.isPure(code) ? this.marks.nullableCode(`(if (${RT.jsIsNullish}(${code})) null else ${read(code)})`) : unlessNull(code, read('it'));
		}
		const iter = /^JSIterable<(.*)>(\??)$/.exec(type);
		if (iter) {
			const read = (x: string) => `${RT.jsIterable}<${iter[1]}>(${x}, "value is not iterable")`;
			if (!iter[2]) return read(code);
			return this.marks.isPure(code) ? this.marks.nullableCode(`(if (${RT.jsIsNullish}(${code})) null else ${read(code)})`) : unlessNull(code, read('it'));
		}
		const record = unbox.composite === 'record' ? /^JSRecord<(.*)>(\??)$/.exec(type) : null;
		// App code: of values whose typed representation transforms raw JSON/JS objects (shapes, nested containers, tuples, nullish, dates, functions).
		if (record && !this.library && needsDeepRecordRead(parseNativeType(record[1]), (n) => this.isShapeType(n))) {
			const read = (x: string) => `${RT.jsRecordOf}(${x}) { ${this.fromAny('it', record[1])} }`;
			if (!record[2]) return read(code);
			return this.marks.isPure(code) ? this.marks.nullableCode(`(if (${RT.jsIsNullish}(${code})) null else ${read(code)})`) : unlessNull(code, read('it'));
		}
		if (record) return `${record[2] ? RT.jsRecordOrNull : RT.jsRecord}<${record[1]}>(${code})`;
		const pair = /^(Pair|Triple)<(.*)>(\??)$/.exec(type);
		if (pair) {
			const parts = splitTopLevel(pair[2]);
			const read = (x: string) => `kotlin.run { val __a = ${x}; ${pair[1]}(${parts.map((t, k) => this.fromAny(`${RT.jsField}(__a, "${k}")`, t)).join(', ')}) }`;
			if (!pair[3]) return read(code);
			return this.marks.isPure(code) ? this.marks.nullableCode(`(if (${RT.jsIsNullish}(${code})) null else ${read(code)})`) : unlessNull(code, read('it'));
		}
		const base = type.replace(/\?$/, '');
		if (this.isShapeType(base)) {
			this.used.add(base);
			// An object of a class implementing the interface is itself; anything else is read into the interface's class.
			const read = (x: string) => (this.protocols.has(base) ? `${x}.let { it as? ${base} ?: ${this.viewOf(`${base}Object`, 'it')} }` : this.viewOf(base, x));
			if (!type.endsWith('?')) return read(code);
			return this.marks.isPure(code) ? this.marks.nullableCode(`(if (${RT.jsIsNullish}(${code})) null else ${read(code)})`) : unlessNull(code, read('it'));
		}
		if (!this.library && (type === 'JSWorker' || type === 'JSWorker?')) {
			return type.endsWith('?') ? unlessNull(code, 'JSWorker.fromAny(it)') : `JSWorker.fromAny(${code})`;
		}
		if (!this.library && /^[A-Z]\w*\??$/.test(type)) {
			const reified = this.reifiedRead(code, type);
			if (reified) return reified;
		}
		// A function held untyped (a script function, a method read by name): callable as the typed function.
		const fn = unbox.composite === 'function' ? functionTypeParts(type.replace(/^\((.*)\)\?$/, '$1')) : null;
		if (fn && fn.params.length <= 7) {
			// Where the signatures do not settle it, a wrapper is read back as its own function (`, false`).
			const kind = /^JSArray</.test(fn.params.at(-1) ?? '') && fn.params.length <= 3 ? (this.restFunctionTypes.get(type.replace(/^\((.*)\)\?$/, '$1')) ?? 'both') : 'array';
			const needsConversion = (ret: string): boolean => {
				const promiseRet = !this.library ? /^JSPromise<(.+)>$/.exec(ret) : null;
				const retBase = ret.replace(/\?$/, '');
				return (
					!this.library &&
					!isUntyped(spelledType(ret)) &&
					ret !== 'Unit' &&
					((!!promiseRet && !isUntyped(spelledType(promiseRet[1]))) ||
						isFunctionType(retBase.replace(/^\((.*)\)$/, '$1')) ||
						isKit(spelledType(retBase), 'JSRecord') ||
						isKit(spelledType(retBase), 'JSArray') ||
						isKit(spelledType(retBase), 'JSNullish') ||
						this.isShapeType(retBase) ||
						this.appInterfaceList().some((i) => i.name === retBase) ||
						this.protocols.has(retBase))
				);
			};
			const convertsParam = (p: string): boolean => {
				const inner = p.replace(/^\((.*)\)\?$/, '$1');
				const pf = !this.library && isFunctionType(inner) ? functionTypeParts(inner) : null;
				return !!pf && pf.params.length <= 7 && (needsConversion(pf.ret) || pf.params.some(convertsParam));
			};
			const convertsRet = needsConversion(fn.ret);
			if (convertsRet || fn.params.some(convertsParam)) {
				const rawTyped = `${kind === 'array' ? 'jsFunction' : 'jsRestFunction'}${fn.params.length}<${[...fn.params, convertsRet ? 'Any?' : fn.ret].join(', ')}>`;
				const names = fn.params.map((_, k) => this.marks.pureCode(`__p${k}`));
				const passed = names.map((n, k) => (convertsParam(fn.params[k]) ? this.fromAny(n, fn.params[k]) : n));
				const invoke = `${rawTyped}(__f${kind === 'both' ? ', false' : ''})(${passed.join(', ')})`;
				const body = convertsRet ? this.fromAny(invoke, fn.ret) : invoke;
				const wrap = (x: string) => `kotlin.run<(${fn.params.join(', ')}) -> ${fn.ret}> { val __f = ${x}; { ${fn.params.map((p, k) => `${names[k]}: ${p}`).join(', ')}${fn.params.length ? ' -> ' : ''}${body} } }`;
				return /\)\?$/.test(type) ? unlessNull(code, wrap('it')) : wrap(code);
			}
			const typed = `${kind === 'array' ? 'jsFunction' : 'jsRestFunction'}${fn.params.length}<${[...fn.params, fn.ret].join(', ')}>`;
			const call = (x: string) => `${typed}(${x}${kind === 'both' ? ', false' : ''})`;
			return /\)\?$/.test(type) ? unlessNull(code, call('it')) : call(code);
		}
		// A promise its type promises may be any thenable: adopted, as awaiting it or `Promise.resolve` would.
		const promised = unbox.composite === 'promise' ? /^JSPromise<(.*)>$/.exec(base) : null;
		if (promised) {
			// Kotlin cannot tell a promise's element type: convert resolved values as each arrives (including Unit and shapes).
			const inner = promised[1];
			const innerBase = inner.replace(/\?$/, '');
			const converted =
				inner === 'Unit'
					? 'Unit'
					: this.readsIntoClass(inner) || (!this.library && !isUntyped(spelledType(inner)) && !this.isTypeParameterName(innerBase))
						? this.fromAny(this.marks.pureCode('it'), inner)
						: 'it';
			const read = converted !== 'it' ? ` { ${converted} }` : '';
			const of = (x: string) => `${RT.jsPromiseOf}<${inner}>(${x})${read}`;
			return type.endsWith('?') ? unlessNull(code, of('it')) : of(code);
		}
		// Library mode: JavaScript's null where an object goes (`cond ? entry.fragment : null`) is Kotlin's.
		// A string, number or boolean slot given another primitive converts it (a binding's 5 for a string is "5"); an empty
		// marker (`unsetValue`) holds none, and any object is a TypeError.
		if (this.library && /^(String|Double|Boolean)\?$/.test(type)) return `${({ 'String?': RT.jsConvertedStringOrNil, 'Double?': RT.jsConvertedNumberOrNil, 'Boolean?': RT.jsConvertedBoolOrNil } as Record<string, string>)[type]}(${code}${name ? `, ${kotlinString(name)}` : ''})`;
		// App code: an untyped string, number or boolean is converted as JavaScript converts it where it is used; undefined and null stay null.
		if (/^(String|Double|Boolean)\?$/.test(type)) return `${({ 'String?': RT.jsAssertedStringOrNull, 'Double?': RT.jsAssertedNumberOrNull, 'Boolean?': RT.jsAssertedBooleanOrNull } as Record<string, string>)[type]}(${code})`;
		// A Date its type promises that JSON gave as text (`createdAt: Date` of a parsed payload): the date the text names, as `new Date(text)` reads it.
		const textual = !this.library ? ({ JSDate: RT.jsDateOf, JSRegExp: RT.jsRegExpFrom } as Record<string, string>)[base] : undefined;
		if (textual && type === base) return `${textual}(${code})`;
		if (textual) return pureOrNull(code, `${textual}(${code})`);
		// JavaScript's null (JSNull in an untyped object) where a nullable slot goes is Kotlin's.
		if (isNullable(type)) return this.checkedCast(code, type);
		// An object slot its declarations call non-null may still get null (`getAncestor` finding none), which JavaScript passes on.
		// Core's own code: null is carried so, and an instance of another class is a TypeError.
		if (this.isObjectType(type) && !/^(String|Double|Boolean)$/.test(type)) {
			const cls = this.library && !['JSError', 'JSDate'].includes(type) ? this.castClass(type) : null;
			if (cls) return this.marks.marked(`${RT.jsCastCarried}(${code}, ${cls})`, { op: 'cast', to: parseNativeType(type), optional: false, implicit: false, of: this.marks.valueOf(code), unchecked: true });
			return this.unchecked(type, `${RT.jsJavaArgument}(${code})`);
		}
		const converted = this.library ? ({ String: RT.jsConvertedString, Double: RT.jsConvertedNumber, Boolean: RT.jsConvertedBool } as Record<string, string>)[type] : undefined;
		if (converted) heldLoss('convertedRead', EMPTY_READ[type]);
		if (converted) return `${converted}(${code}${name ? `, ${kotlinString(name)}` : ''})`;
		return this.checkedCast(code, type, name);
	},

	/**
	 * `code as type` checked by the runtime: a string, number, boolean or class instance of another type is a TypeError
	 * naming `name` where given. A nullable class takes JavaScript's null and undefined as null.
	 */
	checkedCast(this: Translator, code: string, type: string, name?: string): string {
		// A string, number or boolean is converted as JavaScript converts it where it is used, never refused.
		const primitive = this.library ? ({ String: RT.jsAsString, Double: RT.jsAsNumber, Boolean: RT.jsAsBoolean } as Record<string, string>)[type] : ({ String: RT.jsAssertedString, Double: RT.jsAssertedNumber, Boolean: RT.jsAssertedBoolean } as Record<string, string>)[type];
		if (primitive && !this.library) heldLoss('assertedRead', EMPTY_READ[type]);
		if (primitive) return this.library ? `${primitive}(${code}${name ? `, ${kotlinString(name)}` : ''})` : `${primitive}(${code})`;
		const cls = this.castClass(type);
		if (!cls) return cast(isNullable(type) ? `${RT.jsJavaArgument}(${code})` : code, type);
		return `${isNullable(type) ? RT.jsCast : RT.jsCastPresent}(${code}, ${cls})`;
	},

	/** Whether an untyped value of `type` is read into an interface's or object shape's class, directly or as elements. */
	readsIntoClass(this: Translator, type: string): boolean {
		const base = type.replace(/\?$/, '');
		const inner = /^JS(?:Array|Record)<(.*)>$/.exec(base);
		return inner ? this.readsIntoClass(inner[1]) : base !== 'Unit' && this.isShapeType(base);
	},

	/** The class `jsCast` tests a value of `type` against, or null where Kotlin has none to test (generics, `Any`). */
	castClass(this: Translator, type: string): string | null {
		const base = type.replace(/\?$/, '');
		if (!/^[A-Za-z_][\w.]*$/.test(base) || this.isTypeParameterName(base) || ['Any', 'Unit', 'Nothing'].includes(base)) return null;
		return ['Double', 'Boolean', 'Int', 'Long', 'Float', 'Short', 'Byte', 'Char'].includes(base) ? `${base}::class.javaObjectType` : `${this.native?.expressionName?.(base, this.translating) ?? base}::class.java`;
	},
};
