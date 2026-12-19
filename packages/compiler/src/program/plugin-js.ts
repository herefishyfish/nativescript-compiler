import ts from 'typescript';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PluginSources } from '../plugins/source.ts';

const PROPERTY_CTORS = new Set([
	'Property',
	'CssProperty',
	'InheritedProperty',
	'InheritedCssProperty',
	'CoercibleProperty',
	'ShorthandProperty',
	'CssAnimationProperty',
]);

/**
 * Prepares a JS/ESM plugin file for TypeScript type-checking and native translation:
 * 1. Un-lowers TypeScript's ES5 `@NativeClass()` class IIFE (`var C = (function (_super) { __extends(C, _super); ... }(Base));`)
 *    back into an ES6 `class C extends Base { ... }` with `static interfaces = [...]` / `static ObjCProtocols = [...]`.
 * 2. Un-lowers TypeScript's ES2020 decorated class (`let C = (C_1 = )? class C ...; C = (C_1 = )? __decorate([CSSType(...)], C);`)
 *    into a `class C` declaration and drops unused `__decorate` / `__extends` / `__metadata` boilerplate.
 * 3. Rewrites `tsc`'s synthetic 0-param `constructor() { super(...arguments); ... }` into `super()`.
 * 4. Declares uninitialized class fields for NativeScript `Property` instances registered on a class in the same file
 *    (`fooProperty.register(Cls)`), and casts `new Property({ valueChanged/coerceValue })` options to `any` so JS callbacks
 *    do not narrow `target` to `ViewBase`.
 * 5. Appends JSDoc `@typedef` aliases for types/interfaces exported by sibling or package `.d.ts` files.
 */
/**
 * A build with emitDecoratorMetadata's `__metadata("design:type", Function)` entries, dropped from every `__decorate([...])`
 * (a member's as well as a class's): only `reflect-metadata` reads them, and the `Function` they name is no value a release has.
 */
export function stripDecoratorMetadata(code: string, file: string): string {
	if (!code.includes('__metadata(')) return code;
	const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	const named = (e: ts.Expression, name: string) => (ts.isIdentifier(e) && e.text === name) || (ts.isPropertyAccessExpression(e) && e.name.text === name);
	const cuts: { start: number; end: number; text: string }[] = [];
	const visit = (n: ts.Node): void => {
		if (ts.isCallExpression(n) && named(n.expression, '__decorate') && n.arguments[0] && ts.isArrayLiteralExpression(n.arguments[0])) {
			const els = n.arguments[0].elements;
			const keep = els.filter((el) => !(ts.isCallExpression(el) && named(el.expression, '__metadata')));
			if (keep.length !== els.length) cuts.push({ start: els.pos, end: els.end, text: keep.map((el) => el.getText(sf)).join(', ') });
		}
		ts.forEachChild(n, visit);
	};
	visit(sf);
	let out = code;
	for (const c of cuts.sort((x, y) => y.start - x.start)) out = out.slice(0, c.start) + c.text + out.slice(c.end);
	return out;
}

export function preparePluginJs(raw: string, file: string, plugins?: PluginSources): string {
	let out = unlowerPrivateFields(unlowerEs5Classes(stripDecoratorMetadata(raw, file), file), file);
	const sf = ts.createSourceFile(file, out, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	const edits: { start: number; end: number; text: string }[] = [];

	// 1. Collect `const propVar = new Property({ name: 'propName' })` and `propVar.register(Cls)` in this file.
	const propNames = new Map<string, string>();
	const registeredOn = new Map<string, Set<string>>();
	const scanProps = (n: ts.Node) => {
		if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isNewExpression(n.initializer)) {
			const ctor = n.initializer.expression;
			const opts = n.initializer.arguments?.[0];
			if (ts.isIdentifier(ctor) && PROPERTY_CTORS.has(ctor.text) && opts && ts.isObjectLiteralExpression(opts)) {
				const nameProp = opts.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === 'name');
				if (nameProp && ts.isStringLiteralLike(nameProp.initializer)) propNames.set(n.name.text, nameProp.initializer.text);
				// In untyped JS, `new Property({ valueChanged: (target, ...) => ... })` infers `target: ViewBase` instead of the subclass.
				const hasTargetCb = opts.properties.some((p) => {
					const k = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : '';
					return k === 'valueChanged' || k === 'coerceValue';
				});
				if (hasTargetCb) {
					edits.push({ start: opts.getStart(sf), end: opts.getStart(sf), text: '/** @type {any} */ (' });
					edits.push({ start: opts.getEnd(), end: opts.getEnd(), text: ')' });
				}
			}
		} else if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'register' && ts.isIdentifier(n.expression.expression) && n.arguments.length === 1 && ts.isIdentifier(n.arguments[0])) {
			const prop = propNames.get(n.expression.expression.text);
			if (prop) {
				const set = registeredOn.get(n.arguments[0].text) ?? new Set<string>();
				set.add(prop);
				registeredOn.set(n.arguments[0].text, set);
			}
		}
		ts.forEachChild(n, scanProps);
	};
	scanProps(sf);

	// 2. Identify `let Cls = (Cls_1 = )? class Cls ...;` paired with `Cls = (Cls_1 = )? __decorate([CSSType(...), __metadata(...)], Cls);`.
	const decoratedClasses = new Set<string>();
	const helperCallCount = { __decorate: 0, __extends: 0, __metadata: 0 };
	const countHelpers = (n: ts.Node) => {
		if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && Object.hasOwn(helperCallCount, n.expression.text)) {
			helperCallCount[n.expression.text as keyof typeof helperCallCount]++;
		}
		ts.forEachChild(n, countHelpers);
	};
	countHelpers(sf);

	const unwrapAssignChain = (expr: ts.Expression): { lhs: string[]; rhs: ts.Expression } => {
		const lhs: string[] = [];
		let cur = expr;
		while (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(cur.left)) {
			lhs.push(cur.left.text);
			cur = cur.right;
		}
		return { lhs, rhs: cur };
	};

	const isIgnorableClassDecorator = (el: ts.Expression): boolean =>
		ts.isCallExpression(el) && ts.isIdentifier(el.expression) && (el.expression.text === 'CSSType' || el.expression.text === 'NativeClass' || el.expression.text === '__metadata');

	for (const st of sf.statements) {
		if (!ts.isExpressionStatement(st)) continue;
		// Strip Angular Ivy partial-compilation boilerplate (`Cls.ɵfac = i0.ɵɵngDeclareFactory(...)`, `i0.ɵɵngDeclareClassMetadata(...)`)
		// emitted in pre-built APF JS packages; AOT compilation replaces Ivy metadata.
		const ex = st.expression;
		if (
			(ts.isCallExpression(ex) && ts.isPropertyAccessExpression(ex.expression) && /^ɵɵngDeclare/.test(ex.expression.name.text)) ||
			(ts.isBinaryExpression(ex) &&
				ex.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				ts.isPropertyAccessExpression(ex.left) &&
				/^ɵ(?:fac|dir|cmp|mod|inj|prov|pipe)$/.test(ex.left.name.text) &&
				ts.isCallExpression(ex.right) &&
				ts.isPropertyAccessExpression(ex.right.expression) &&
				/^ɵɵngDeclare/.test(ex.right.expression.name.text))
		) {
			edits.push({ start: st.getStart(sf), end: st.end, text: '' });
			continue;
		}
		const { lhs, rhs } = unwrapAssignChain(st.expression);
		if (!lhs.length || !ts.isCallExpression(rhs) || !ts.isIdentifier(rhs.expression) || rhs.expression.text !== '__decorate') continue;
		if (rhs.arguments.length !== 2 || !ts.isArrayLiteralExpression(rhs.arguments[0]) || !ts.isIdentifier(rhs.arguments[1]) || rhs.arguments[1].text !== lhs[0]) continue;
		if (!rhs.arguments[0].elements.every(isIgnorableClassDecorator)) continue;
		decoratedClasses.add(lhs[0]);
		helperCallCount.__decorate--;
		for (const el of rhs.arguments[0].elements) {
			if (ts.isCallExpression(el) && ts.isIdentifier(el.expression) && el.expression.text === '__metadata') helperCallCount.__metadata--;
		}
		edits.push({ start: st.getStart(sf), end: st.end, text: '' });
	}
	for (const st of sf.statements) {
		if (ts.isVariableStatement(st) && st.declarationList.declarations.length === 1 && ts.isIdentifier(st.declarationList.declarations[0].name)) {
			const name = st.declarationList.declarations[0].name.text;
			if (Object.hasOwn(helperCallCount, name) && helperCallCount[name as keyof typeof helperCallCount] === 0) {
				edits.push({ start: st.getStart(sf), end: st.end, text: '' });
			}
		}
	}

	const injectRegisteredFields = (clsName: string, clsNode: ts.ClassLikeDeclaration) => {
		const props = registeredOn.get(clsName);
		if (!props?.size) return;
		const existing = new Set(clsNode.members.map((m) => (m.name && ts.isIdentifier(m.name) ? m.name.text : null)).filter((x): x is string => !!x));
		const missing = [...props].filter((p) => !existing.has(p));
		if (!missing.length) return;
		const openBrace = out.indexOf('{', clsNode.getStart(sf));
		if (openBrace >= 0) {
			edits.push({ start: openBrace + 1, end: openBrace + 1, text: `\n${missing.map((p) => `    ${p};`).join('\n')}` });
		}
	};

	const normalizeClassMembers = (clsName: string, clsNode: ts.ClassLikeDeclaration) => {
		injectRegisteredFields(clsName, clsNode);
		// Rewrite `tsc`'s synthetic 0-param subclass constructor `constructor() { super(...arguments); ... }` to `super()`.
		for (const m of clsNode.members) {
			if (!ts.isConstructorDeclaration(m) || m.parameters.length || !m.body?.statements.length) continue;
			const first = m.body.statements[0];
			if (
				ts.isExpressionStatement(first) &&
				ts.isCallExpression(first.expression) &&
				first.expression.expression.kind === ts.SyntaxKind.SuperKeyword &&
				first.expression.arguments.length === 1 &&
				ts.isSpreadElement(first.expression.arguments[0]) &&
				ts.isIdentifier(first.expression.arguments[0].expression) &&
				first.expression.arguments[0].expression.text === 'arguments'
			) {
				edits.push({ start: first.expression.arguments[0].getStart(sf), end: first.expression.arguments[0].getEnd(), text: '' });
			}
		}
	};

	const aliasReplacements: { alias: string; target: string }[] = [];
	for (const st of sf.statements) {
		if (ts.isClassDeclaration(st) && st.name) {
			normalizeClassMembers(st.name.text, st);
		} else if (ts.isVariableStatement(st) && st.declarationList.declarations.length === 1) {
			const decl = st.declarationList.declarations[0];
			if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
			let initExpr = decl.initializer;
			const aliases: string[] = [];
			while (ts.isBinaryExpression(initExpr) && initExpr.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(initExpr.left)) {
				aliases.push(initExpr.left.text);
				initExpr = initExpr.right;
			}
			if (ts.isClassExpression(initExpr)) {
				const clsName = decl.name.text;
				if (decoratedClasses.has(clsName)) {
					const clsStart = initExpr.getStart(sf);
					const hasInnerName = !!initExpr.name;
					edits.push({ start: st.getStart(sf), end: clsStart, text: '' });
					if (!hasInnerName) edits.push({ start: clsStart + 'class'.length, end: clsStart + 'class'.length, text: ` ${clsName}` });
					for (const a of aliases) aliasReplacements.push({ alias: a, target: clsName });
				}
				normalizeClassMembers(clsName, initExpr);
			}
		}
	}

	if (aliasReplacements.length) {
		for (const st of sf.statements) {
			if (ts.isVariableStatement(st) && st.declarationList.declarations.length === 1) {
				const d = st.declarationList.declarations[0];
				if (ts.isIdentifier(d.name) && !d.initializer && aliasReplacements.some((r) => r.alias === d.name.getText(sf))) {
					edits.push({ start: st.getStart(sf), end: st.end, text: '' });
				}
			}
		}
	}

	for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
	for (const { alias, target } of aliasReplacements) {
		out = out.replace(new RegExp(`(?<![\\w$.])${alias}(?![\\w$])`, 'g'), target);
	}
	out = hoistStaticAssignments(out, file);
	const typedefs = pluginJsTypedefs(file, plugins);
	return typedefs ? `${out}\n${typedefs}\n` : out;
}

/**
 * Hoists top-level `Cls.prop = expr;` / `Cls.method = function (...) { ... };` static assignments emitted by TypeScript/JS
 * after `class Cls { ... }` into `static prop = expr;` inside `class Cls`, so Kotlin/Swift declare companion/static members.
 */
function hoistStaticAssignments(raw: string, file: string): string {
	const sf = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	const classes = new Map<string, { node: ts.ClassDeclaration; existing: Set<string>; closeBrace: number }>();
	for (const st of sf.statements) {
		if (ts.isClassDeclaration(st) && st.name) {
			const existing = new Set<string>();
			for (const m of st.members) {
				if (m.name && ts.isIdentifier(m.name) && ts.canHaveModifiers(m) && ts.getModifiers(m)?.some((x) => x.kind === ts.SyntaxKind.StaticKeyword)) {
					existing.add(m.name.text);
				}
			}
			const closeBrace = raw.lastIndexOf('}', st.end);
			if (closeBrace >= 0) classes.set(st.name.text, { node: st, existing, closeBrace });
		}
	}
	if (!classes.size) return raw;
	const inserts = new Map<string, string[]>();
	const edits: { start: number; end: number; text: string }[] = [];
	const declaredSoFar = new Set<string>();
	for (const st of sf.statements) {
		if (ts.isClassDeclaration(st) && st.name) {
			declaredSoFar.add(st.name.text);
			continue;
		}
		if (
			ts.isExpressionStatement(st) &&
			ts.isBinaryExpression(st.expression) &&
			st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			ts.isPropertyAccessExpression(st.expression.left) &&
			ts.isIdentifier(st.expression.left.expression)
		) {
			const clsName = st.expression.left.expression.text;
			const propName = st.expression.left.name.text;
			if (!declaredSoFar.has(clsName) || propName === 'prototype') continue;
			const info = classes.get(clsName);
			if (!info || info.existing.has(propName)) continue;
			// Only hoist simple literal/object/array/function/identifier initializers that don't reference top-level vars declared after the class.
			const rhs = st.expression.right;
			const isMethod = ts.isFunctionExpression(rhs) && !!rhs.body;
			const isSimpleInit =
				ts.isLiteralExpression(rhs) ||
				rhs.kind === ts.SyntaxKind.TrueKeyword ||
				rhs.kind === ts.SyntaxKind.FalseKeyword ||
				rhs.kind === ts.SyntaxKind.NullKeyword ||
				ts.isArrayLiteralExpression(rhs) ||
				ts.isObjectLiteralExpression(rhs) ||
				(ts.isPrefixUnaryExpression(rhs) && ts.isLiteralExpression(rhs.operand));
			if (isMethod) {
				info.existing.add(propName);
				const params = rhs.parameters.map((p) => p.getText(sf)).join(', ');
				const list = inserts.get(clsName) ?? [];
				list.push(`    static ${propName}(${params}) ${rhs.body.getText(sf)}`);
				inserts.set(clsName, list);
				edits.push({ start: st.getStart(sf), end: st.end, text: '' });
			} else if (isSimpleInit) {
				info.existing.add(propName);
				const list = inserts.get(clsName) ?? [];
				list.push(`    static ${propName} = ${rhs.getText(sf)};`);
				inserts.set(clsName, list);
				edits.push({ start: st.getStart(sf), end: st.end, text: '' });
			} else {
				// Non-trivial initializer (may depend on statements after the class): declare `static prop;` on the class
				// and keep the assignment in place so initialization order is preserved.
				info.existing.add(propName);
				const list = inserts.get(clsName) ?? [];
				list.push(`    static ${propName};`);
				inserts.set(clsName, list);
			}
		}
	}
	for (const [clsName, lines] of inserts) {
		const info = classes.get(clsName)!;
		edits.push({ start: info.closeBrace, end: info.closeBrace, text: `\n${lines.join('\n')}\n` });
	}
	if (!edits.length) return raw;
	let out = raw;
	for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
	return out;
}

/**
 * Un-lowers TypeScript's ES2020/ES5 `#private` field WeakMap helpers (`__classPrivateFieldGet` / `__classPrivateFieldSet`
 * and `_Cls_field = new WeakMap()` / `_Cls_field.set(this, init)`) into direct instance properties `recv.__priv_...`.
 */
function unlowerPrivateFields(raw: string, file: string): string {
	if (!raw.includes('__classPrivateFieldGet') && !raw.includes('__classPrivateFieldSet')) return raw;
	const sf = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	const weakMaps = new Set<string>();
	const newWeakMapStmts = new Set<ts.Statement>();

	const isNewWeakMapAssign = (e: ts.Expression): string | null => {
		if (
			ts.isBinaryExpression(e) &&
			e.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			ts.isIdentifier(e.left) &&
			ts.isNewExpression(e.right) &&
			ts.isIdentifier(e.right.expression) &&
			e.right.expression.text === 'WeakMap' &&
			(!e.right.arguments || e.right.arguments.length === 0)
		) {
			return e.left.text;
		}
		return null;
	};
	const collectCommaWeakMaps = (e: ts.Expression, out: string[]): boolean => {
		const single = isNewWeakMapAssign(e);
		if (single) {
			out.push(single);
			return true;
		}
		if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.CommaToken) {
			return collectCommaWeakMaps(e.left, out) && collectCommaWeakMaps(e.right, out);
		}
		return false;
	};

	const computedWeakMapExprs = new Map<ts.Node, ts.Expression>();
	const stripLeadingWeakMaps = (e: ts.Expression, out: string[]): ts.Expression | null => {
		const single = isNewWeakMapAssign(e);
		if (single) {
			out.push(single);
			return null;
		}
		if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.CommaToken) {
			const leftRem = stripLeadingWeakMaps(e.left, out);
			const rightRem = stripLeadingWeakMaps(e.right, out);
			if (!leftRem) return rightRem;
			return e;
		}
		return e;
	};

	const scanWeakMaps = (n: ts.Node) => {
		if (ts.isExpressionStatement(n)) {
			const names: string[] = [];
			if (collectCommaWeakMaps(n.expression, names) && names.length) {
				for (const name of names) weakMaps.add(name);
				newWeakMapStmts.add(n);
				return;
			}
		} else if (ts.isComputedPropertyName(n)) {
			let inner = n.expression;
			while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
			const names: string[] = [];
			const rem = stripLeadingWeakMaps(inner, names);
			if (names.length && rem) {
				for (const name of names) weakMaps.add(name);
				computedWeakMapExprs.set(n, rem);
				return;
			}
		}
		ts.forEachChild(n, scanWeakMaps);
	};
	scanWeakMaps(sf);
	if (!weakMaps.size) return raw;

	// Verify each WeakMap is only used as a TypeScript private-field WeakMap ("f" kind), not an arbitrary user WeakMap.
	const privFields = new Set<string>();
	const scanHelperUses = (n: ts.Node) => {
		if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
			const fn = n.expression.text;
			if (fn === '__classPrivateFieldGet' && n.arguments.length >= 3 && ts.isIdentifier(n.arguments[1]) && weakMaps.has(n.arguments[1].text) && ts.isStringLiteral(n.arguments[2]) && n.arguments[2].text === 'f') {
				privFields.add(n.arguments[1].text);
			} else if (fn === '__classPrivateFieldSet' && n.arguments.length >= 4 && ts.isIdentifier(n.arguments[1]) && weakMaps.has(n.arguments[1].text) && ts.isStringLiteral(n.arguments[3]) && n.arguments[3].text === 'f') {
				privFields.add(n.arguments[1].text);
			}
		}
		ts.forEachChild(n, scanHelperUses);
	};
	scanHelperUses(sf);
	if (!privFields.size) return raw;

	const propOf = (name: string) => `__priv${name}`;
	const isSimpleRecv = (recv: ts.Expression) => recv.kind === ts.SyntaxKind.ThisKeyword || ts.isIdentifier(recv);
	const enclosingClassOf = (n: ts.Node): ts.ClassLikeDeclaration | null => {
		let cur: ts.Node | undefined = n.parent;
		while (cur) {
			if (ts.isClassLike(cur)) return cur;
			cur = cur.parent;
		}
		return null;
	};
	const classFields = new Map<ts.ClassLikeDeclaration, Set<string>>();
	const recordField = (recv: ts.Expression, prop: string) => {
		if (recv.kind !== ts.SyntaxKind.ThisKeyword) return;
		const cls = enclosingClassOf(recv);
		if (!cls) return;
		const set = classFields.get(cls) ?? new Set<string>();
		set.add(prop);
		classFields.set(cls, set);
	};
	const edits: { start: number; end: number; text: string }[] = [];
	let remainingGet = 0;
	let remainingSet = 0;

	const rewrite = (n: ts.Node): void => {
		if (ts.isExpressionStatement(n) && newWeakMapStmts.has(n)) {
			const names: string[] = [];
			if (collectCommaWeakMaps(n.expression, names) && names.every((k) => privFields.has(k))) {
				edits.push({ start: n.getStart(sf), end: n.end, text: '' });
				return;
			}
		}
		if (ts.isComputedPropertyName(n) && computedWeakMapExprs.has(n)) {
			const rem = computedWeakMapExprs.get(n)!;
			edits.push({ start: n.expression.getStart(sf), end: n.expression.end, text: rem.getText(sf) });
			return;
		}
		if (ts.isVariableStatement(n) && n.declarationList.declarations.every((d) => ts.isIdentifier(d.name) && !d.initializer && privFields.has(d.name.text))) {
			edits.push({ start: n.getStart(sf), end: n.end, text: '' });
			return;
		}
		if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) {
			const fn = n.expression.text;
			if (fn === '__classPrivateFieldGet') {
				if (n.arguments.length >= 3 && ts.isIdentifier(n.arguments[1]) && privFields.has(n.arguments[1].text) && ts.isStringLiteral(n.arguments[2]) && n.arguments[2].text === 'f') {
					const recv = n.arguments[0];
					const prop = propOf(n.arguments[1].text);
					recordField(recv, prop);
					const simple = isSimpleRecv(recv);
					edits.push({ start: n.getStart(sf), end: recv.getStart(sf), text: simple ? '' : '(' });
					edits.push({ start: recv.end, end: n.end, text: `${simple ? '' : ')'}.${prop}` });
					rewrite(recv);
					return;
				}
				remainingGet++;
			} else if (fn === '__classPrivateFieldSet') {
				if (n.arguments.length >= 4 && ts.isIdentifier(n.arguments[1]) && privFields.has(n.arguments[1].text) && ts.isStringLiteral(n.arguments[3]) && n.arguments[3].text === 'f') {
					const recv = n.arguments[0];
					const val = n.arguments[2];
					const prop = propOf(n.arguments[1].text);
					recordField(recv, prop);
					const simple = isSimpleRecv(recv);
					const wrap = !ts.isExpressionStatement(n.parent);
					edits.push({ start: n.getStart(sf), end: recv.getStart(sf), text: `${wrap ? '(' : ''}${simple ? '' : '('}` });
					edits.push({ start: recv.end, end: val.getStart(sf), text: `${simple ? '' : ')'}.${prop} = ` });
					edits.push({ start: val.end, end: n.end, text: wrap ? ')' : '' });
					rewrite(recv);
					rewrite(val);
					return;
				}
				remainingSet++;
			}
		}
		if (
			ts.isCallExpression(n) &&
			ts.isPropertyAccessExpression(n.expression) &&
			n.expression.name.text === 'set' &&
			ts.isIdentifier(n.expression.expression) &&
			privFields.has(n.expression.expression.text) &&
			n.arguments.length === 2
		) {
			const recv = n.arguments[0];
			const val = n.arguments[1];
			const prop = propOf(n.expression.expression.text);
			recordField(recv, prop);
			const simple = isSimpleRecv(recv);
			const wrap = !ts.isExpressionStatement(n.parent);
			edits.push({ start: n.getStart(sf), end: recv.getStart(sf), text: `${wrap ? '(' : ''}${simple ? '' : '('}` });
			edits.push({ start: recv.end, end: val.getStart(sf), text: `${simple ? '' : ')'}.${prop} = ` });
			edits.push({ start: val.end, end: n.end, text: wrap ? ')' : '' });
			rewrite(recv);
			rewrite(val);
			return;
		}
		ts.forEachChild(n, rewrite);
	};
	rewrite(sf);

	// Declare un-lowered private fields as class fields so native subclasses and TypeScript treat them as own fields.
	for (const [cls, fields] of classFields) {
		const existing = new Set(cls.members.map((m) => (m.name && ts.isIdentifier(m.name) ? m.name.text : null)).filter((x): x is string => !!x));
		const missing = [...fields].filter((p) => !existing.has(p));
		if (!missing.length) continue;
		const openBrace = raw.indexOf('{', cls.getStart(sf));
		if (openBrace >= 0) {
			edits.push({ start: openBrace + 1, end: openBrace + 1, text: `\n${missing.map((p) => `    ${p};`).join('\n')}` });
		}
	}

	// Drop unused `__classPrivateFieldGet` / `__classPrivateFieldSet` helper boilerplate.
	for (const st of sf.statements) {
		if (ts.isVariableStatement(st) && st.declarationList.declarations.length === 1 && ts.isIdentifier(st.declarationList.declarations[0].name)) {
			const nm = st.declarationList.declarations[0].name.text;
			if ((nm === '__classPrivateFieldGet' && remainingGet === 0) || (nm === '__classPrivateFieldSet' && remainingSet === 0)) {
				edits.push({ start: st.getStart(sf), end: st.end, text: '' });
			}
		}
	}

	if (!edits.length) return raw;
	let out = raw;
	for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
	return out;
}

/**
 * Un-lowers TypeScript's ES5 class IIFE (`var C = (function (_super) { __extends(C, _super); ... return C; }(Base));`)
 * emitted for `@NativeClass()` plugin classes back into standard ES6 `class C extends Base { ... }`.
 */
function unlowerEs5Classes(raw: string, file: string): string {
	if (!raw.includes('__extends(')) return raw;
	const sf = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	const edits: { start: number; end: number; text: string }[] = [];

	const unwrapParens = (e: ts.Expression): ts.Expression => {
		while (ts.isParenthesizedExpression(e)) e = e.expression;
		return e;
	};

	const tryRewriteIife = (st: ts.VariableStatement): string | null => {
		if (st.declarationList.declarations.length !== 1) return null;
		const decl = st.declarationList.declarations[0];
		if (!ts.isIdentifier(decl.name) || !decl.initializer) return null;
		const clsName = decl.name.text;
		const call = unwrapParens(decl.initializer);
		if (!ts.isCallExpression(call) || call.arguments.length > 1) return null;
		const fn = unwrapParens(call.expression);
		if (!ts.isFunctionExpression(fn) || !fn.body) return null;
		const superParam = fn.parameters.length === 1 && ts.isIdentifier(fn.parameters[0].name) ? fn.parameters[0].name.text : null;
		const baseExpr = call.arguments.length === 1 ? call.arguments[0].getText(sf) : null;
		if (baseExpr && !superParam) return null;

		const stmts = fn.body.statements;
		if (stmts.length < 2) return null;
		const first = stmts[0];
		if (
			!ts.isExpressionStatement(first) ||
			!ts.isCallExpression(first.expression) ||
			!ts.isIdentifier(first.expression.expression) ||
			first.expression.expression.text !== '__extends' ||
			first.expression.arguments.length !== 2 ||
			!ts.isIdentifier(first.expression.arguments[0]) ||
			first.expression.arguments[0].text !== clsName
		) {
			return null;
		}
		const last = stmts[stmts.length - 1];
		if (!ts.isReturnStatement(last) || !last.expression || !ts.isIdentifier(last.expression) || last.expression.text !== clsName) return null;

		const members: string[] = [];
		const aliases = new Set<string>();
		const exposedObjCMethods: string[] = [];
		const rewriteSuperMethods = (bodyText: string): string => {
			if (!superParam) return bodyText;
			const escaped = superParam.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
			return bodyText
				.replace(new RegExp(`\\b${escaped}\\.prototype\\.([A-Za-z_$][\\w$]*)\\.call\\(\\s*this\\s*,\\s*`, 'g'), 'super.$1(')
				.replace(new RegExp(`\\b${escaped}\\.prototype\\.([A-Za-z_$][\\w$]*)\\.call\\(\\s*this\\s*\\)`, 'g'), 'super.$1()')
				.replace(new RegExp(`\\b${escaped}\\.prototype\\.([A-Za-z_$][\\w$]*)\\.apply\\(\\s*this\\s*,\\s*arguments\\s*\\)`, 'g'), 'super.$1()');
		};

		const rewriteCtor = (ctorFn: ts.FunctionDeclaration): string | null => {
			if (!ctorFn.body) return null;
			const params = ctorFn.parameters.map((p) => p.getText(sf)).join(', ');
			const bodyStmts = ctorFn.body.statements;
			// Synthetic default constructor: `return _super !== null && _super.apply(this, arguments) || this;`
			if (
				ctorFn.parameters.length === 0 &&
				bodyStmts.length === 1 &&
				ts.isReturnStatement(bodyStmts[0]) &&
				superParam &&
				new RegExp(`\\b${superParam}\\.apply\\(\\s*this\\s*,\\s*arguments\\s*\\)`).test(bodyStmts[0].getText(sf))
			) {
				return null; // Omit constructor so Kotlin/Swift inherits all base constructors.
			}
			const outStmts: string[] = [];
			let thisAlias: string | null = null;
			// If `_this` is referenced inside a nested `function (...) { ... }` closure, replacing `_this` with `this`
			// would rebind it to the inner function's receiver; keep `const _this = this;` after `super(...)` instead.
			const aliasUsedInNestedFn = (aliasName: string): boolean => {
				let used = false;
				const walk = (n: ts.Node, inNestedFn: boolean): void => {
					if (used) return;
					if (inNestedFn && ts.isIdentifier(n) && n.text === aliasName && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
						used = true;
						return;
					}
					const nextNested = inNestedFn || (n !== ctorFn && (ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n)));
					ts.forEachChild(n, (c) => walk(c, nextNested));
				};
				walk(ctorFn.body!, false);
				return used;
			};
			let keepThisAlias = false;
			for (const bs of bodyStmts) {
				const t = bs.getText(sf).trim();
				// `var _this = _super.call(this, ...args) || this;`
				if (ts.isVariableStatement(bs) && bs.declarationList.declarations.length === 1 && superParam) {
					const vd = bs.declarationList.declarations[0];
					const m = vd.initializer && new RegExp(`^${superParam}\\.call\\(\\s*this(?:\\s*,\\s*([\\s\\S]*))?\\)\\s*\\|\\|\\s*this$`).exec(vd.initializer.getText(sf).trim());
					if (m && ts.isIdentifier(vd.name)) {
						thisAlias = vd.name.text;
						keepThisAlias = aliasUsedInNestedFn(thisAlias);
						outStmts.push(`super(${(m[1] ?? '').trim()});`);
						if (keepThisAlias) outStmts.push(`const ${thisAlias} = this;`);
						continue;
					}
					const ma = vd.initializer && new RegExp(`^${superParam}\\s*!==\\s*null\\s*&&\\s*${superParam}\\.apply\\(\\s*this\\s*,\\s*arguments\\s*\\)\\s*\\|\\|\\s*this$`).exec(vd.initializer.getText(sf).trim());
					if (ma && ts.isIdentifier(vd.name)) {
						thisAlias = vd.name.text;
						keepThisAlias = aliasUsedInNestedFn(thisAlias);
						outStmts.push('super();');
						if (keepThisAlias) outStmts.push(`const ${thisAlias} = this;`);
						continue;
					}
				}
				// `return _super.call(this, ...) || this;`
				if (ts.isReturnStatement(bs) && bs.expression && superParam) {
					const retText = bs.expression.getText(sf).trim();
					const m = new RegExp(`^${superParam}\\.call\\(\\s*this(?:\\s*,\\s*([\\s\\S]*))?\\)\\s*\\|\\|\\s*this$`).exec(retText);
					if (m) {
						outStmts.push(`super(${(m[1] ?? '').trim()});`);
						continue;
					}
					if (thisAlias && (retText === thisAlias || retText === `global.__native(${thisAlias})`)) {
						continue;
					}
				}
				let line = t;
				if (thisAlias && !keepThisAlias) line = line.replace(new RegExp(`(?<![\\w$.])${thisAlias}(?![\\w$])`, 'g'), 'this');
				outStmts.push(rewriteSuperMethods(line));
			}
			return `constructor(${params}) {\n        ${outStmts.join('\n        ')}\n    }`;
		};

		for (let idx = 1; idx < stmts.length - 1; idx++) {
			const s = stmts[idx];
			if (ts.isFunctionDeclaration(s) && s.name?.text === clsName) {
				const ctor = rewriteCtor(s);
				if (ctor) members.push(ctor);
				continue;
			}
			// `var Cls_1;`
			if (ts.isVariableStatement(s) && s.declarationList.declarations.every((d) => ts.isIdentifier(d.name) && !d.initializer)) {
				for (const d of s.declarationList.declarations) aliases.add((d.name as ts.Identifier).text);
				continue;
			}
			// `Cls_1 = Cls;`
			if (
				ts.isExpressionStatement(s) &&
				ts.isBinaryExpression(s.expression) &&
				s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				ts.isIdentifier(s.expression.left) &&
				ts.isIdentifier(s.expression.right) &&
				s.expression.right.text === clsName
			) {
				aliases.add(s.expression.left.text);
				continue;
			}
			// `Cls = (Cls_1 = )? __decorate([...], Cls);`
			if (ts.isExpressionStatement(s) && ts.isBinaryExpression(s.expression) && s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
				let rhs: ts.Expression = s.expression;
				const lhs: string[] = [];
				while (ts.isBinaryExpression(rhs) && rhs.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(rhs.left)) {
					lhs.push(rhs.left.text);
					rhs = rhs.right;
				}
				if (lhs[0] === clsName && ts.isCallExpression(rhs) && ts.isIdentifier(rhs.expression) && rhs.expression.text === '__decorate' && rhs.arguments.length === 2 && ts.isArrayLiteralExpression(rhs.arguments[0])) {
					for (const a of lhs.slice(1)) aliases.add(a);
					for (const el of rhs.arguments[0].elements) {
						if (!ts.isCallExpression(el) || !ts.isIdentifier(el.expression)) continue;
						const dn = el.expression.text;
						if (dn === 'Interfaces' && el.arguments.length === 1) {
							members.unshift(`static interfaces = ${el.arguments[0].getText(sf)};`);
						} else if (dn === 'ObjCClass' && el.arguments.length >= 1) {
							members.unshift(`static ObjCProtocols = [${el.arguments.map((a) => a.getText(sf)).join(', ')}];`);
						}
					}
					continue;
				}
			}
			// `Cls.prototype.method = function (...) { ... };`
			if (
				ts.isExpressionStatement(s) &&
				ts.isBinaryExpression(s.expression) &&
				s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				ts.isPropertyAccessExpression(s.expression.left) &&
				ts.isPropertyAccessExpression(s.expression.left.expression) &&
				s.expression.left.expression.name.text === 'prototype' &&
				ts.isIdentifier(s.expression.left.expression.expression) &&
				s.expression.left.expression.expression.text === clsName
			) {
				const mName = s.expression.left.name.text;
				const rhs = s.expression.right;
				if (ts.isFunctionExpression(rhs) && rhs.body) {
					const params = rhs.parameters.map((p) => p.getText(sf)).join(', ');
					members.push(`${mName}(${params}) ${rewriteSuperMethods(rhs.body.getText(sf))}`);
					continue;
				}
			}
			// `Object.defineProperty(Cls.prototype, "prop", { get: function () {...}, set: function (v) {...} });`
			if (
				ts.isExpressionStatement(s) &&
				ts.isCallExpression(s.expression) &&
				ts.isPropertyAccessExpression(s.expression.expression) &&
				s.expression.expression.expression.getText(sf) === 'Object' &&
				s.expression.expression.name.text === 'defineProperty' &&
				s.expression.arguments.length === 3 &&
				s.expression.arguments[0].getText(sf) === `${clsName}.prototype` &&
				ts.isStringLiteralLike(s.expression.arguments[1]) &&
				ts.isObjectLiteralExpression(s.expression.arguments[2])
			) {
				const propName = s.expression.arguments[1].text;
				for (const prop of s.expression.arguments[2].properties) {
					if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name) && ts.isFunctionExpression(prop.initializer) && prop.initializer.body) {
						if (prop.name.text === 'get') {
							members.push(`get ${propName}() ${rewriteSuperMethods(prop.initializer.body.getText(sf))}`);
						} else if (prop.name.text === 'set') {
							const params = prop.initializer.parameters.map((p) => p.getText(sf)).join(', ');
							members.push(`set ${propName}(${params}) ${rewriteSuperMethods(prop.initializer.body.getText(sf))}`);
						}
					}
				}
				continue;
			}
			// `Cls.staticMember = function (...) { ... }` or `Cls.staticProp = expr;`
			if (
				ts.isExpressionStatement(s) &&
				ts.isBinaryExpression(s.expression) &&
				s.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
				ts.isPropertyAccessExpression(s.expression.left) &&
				ts.isIdentifier(s.expression.left.expression) &&
				s.expression.left.expression.text === clsName
			) {
				const mName = s.expression.left.name.text;
				const rhs = s.expression.right;
				if (ts.isFunctionExpression(rhs) && rhs.body) {
					const params = rhs.parameters.map((p) => p.getText(sf)).join(', ');
					members.push(`static ${mName}(${params}) ${rewriteSuperMethods(rhs.body.getText(sf))}`);
				} else {
					members.push(`static ${mName} = ${rhs.getText(sf)};`);
				}
				continue;
			}
			// Method-level `__decorate([ObjCMethod(), __param(0, ObjCParam(UITapGestureRecognizer))], Cls.prototype, "method", null);`
			if (
				ts.isExpressionStatement(s) &&
				ts.isCallExpression(s.expression) &&
				ts.isIdentifier(s.expression.expression) &&
				s.expression.expression.text === '__decorate' &&
				s.expression.arguments.length >= 3 &&
				ts.isArrayLiteralExpression(s.expression.arguments[0]) &&
				s.expression.arguments[1].getText(sf) === `${clsName}.prototype` &&
				ts.isStringLiteralLike(s.expression.arguments[2])
			) {
				const methodName = s.expression.arguments[2].text;
				const decs = s.expression.arguments[0].elements;
				let isObjCMethod = false;
				let retType = 'interop.types.void';
				const paramTypes: string[] = [];
				for (const el of decs) {
					if (!ts.isCallExpression(el) || !ts.isIdentifier(el.expression)) continue;
					const dn = el.expression.text;
					if (dn === 'ObjCMethod') {
						isObjCMethod = true;
						if (el.arguments.length >= 1) retType = el.arguments[0].getText(sf);
					} else if (dn === '__param' && el.arguments.length === 2 && ts.isNumericLiteral(el.arguments[0])) {
						const idxArg = Number(el.arguments[0].text);
						const pCall = el.arguments[1];
						if (ts.isCallExpression(pCall) && ts.isIdentifier(pCall.expression) && pCall.expression.text === 'ObjCParam' && pCall.arguments.length === 1) {
							paramTypes[idxArg] = pCall.arguments[0].getText(sf);
						}
					}
				}
				if (isObjCMethod) {
					const paramsList = paramTypes.map((p) => p ?? 'interop.types.id').join(', ');
					exposedObjCMethods.push(`${JSON.stringify(methodName)}: { returns: ${retType}, params: [${paramsList}] }`);
				}
				continue;
			}
			// Unrecognized statement inside ES5 class IIFE — bail out safely rather than corrupting code.
			return null;
		}

		if (exposedObjCMethods.length) {
			members.unshift(`static ObjCExposedMethods = { ${exposedObjCMethods.join(', ')} };`);
		}

		const isExported = !!ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
		let clsText = `${isExported ? 'export ' : ''}class ${clsName}${baseExpr ? ` extends ${baseExpr}` : ''} {\n    ${members.join('\n    ')}\n}`;
		for (const a of aliases) {
			clsText = clsText.replace(new RegExp(`(?<![\\w$.])${a}(?![\\w$])`, 'g'), clsName);
		}
		return clsText;
	};

	const visit = (n: ts.Node) => {
		if (ts.isVariableStatement(n)) {
			const rewritten = tryRewriteIife(n);
			if (rewritten !== null) {
				edits.push({ start: n.getStart(sf), end: n.end, text: rewritten });
				return;
			}
		}
		ts.forEachChild(n, visit);
	};
	visit(sf);

	if (!edits.length) return raw;
	let out = raw;
	for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
	return out;
}

/**
 * For a pure-JS plugin compiled from `.js`/`.mjs` (e.g. `clsx`), exposes type/interface names declared in its
 * sibling or package `.d.ts` as JSDoc `@typedef` so `import { clsx, type ClassValue } from 'clsx'` type-checks.
 */
function pluginJsTypedefs(file: string, plugins?: PluginSources): string {
	const dtsPaths: string[] = [];
	const sibling = file.replace(/\.m?js$/, '.d.ts');
	if (sibling !== file && existsSync(sibling)) dtsPaths.push(sibling);
	const platformSibling = file.replace(/\.(ios|android)\.m?js$/, '.d.ts');
	if (platformSibling !== file && platformSibling !== sibling && existsSync(platformSibling)) dtsPaths.push(platformSibling);
	const normFile = file.replace(/\\/g, '/');
	const owner = plugins?.all().find((p) => {
		const pr = p.root.replace(/\\/g, '/');
		const pd = p.dir.replace(/\\/g, '/');
		return normFile.startsWith(pr + '/') || normFile.startsWith(pd + '/');
	});
	if (owner) {
		const pkgPath = resolve(owner.dir, 'package.json');
		if (existsSync(pkgPath)) {
			try {
				const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
				for (const rel of [pkg.types, pkg.typings]) {
					if (typeof rel !== 'string') continue;
					const p = resolve(owner.dir, rel);
					if (existsSync(p) && !dtsPaths.includes(p)) {
						dtsPaths.push(p);
						break;
					}
				}
			} catch {
				// ignore malformed package.json
			}
		}
	}
	if (!dtsPaths.length) return '';
	const names = new Set<string>();
	const scan = (st: ts.Statement) => {
		if ((ts.isTypeAliasDeclaration(st) || ts.isInterfaceDeclaration(st)) && st.name) names.add(st.name.text);
		else if (ts.isModuleDeclaration(st) && st.body && ts.isModuleBlock(st.body)) st.body.statements.forEach(scan);
	};
	for (const dtsPath of dtsPaths) {
		const dts = ts.createSourceFile(dtsPath, readFileSync(dtsPath, 'utf8'), ts.ScriptTarget.Latest, false);
		dts.statements.forEach(scan);
	}
	return [...names].map((n) => `/** @typedef {any} ${n} */`).join('\n');
}
