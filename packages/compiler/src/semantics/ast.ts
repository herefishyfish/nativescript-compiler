// Syntax-tree questions both backends ask, answered the same way for each.
import ts from 'typescript';

/** The local symbol an identifier names, resolving `{ x }` shorthand properties to their value symbol. */
export function shorthandOrLocalSymbol(e: ts.Identifier, checker: ts.TypeChecker): ts.Symbol | undefined {
	return ts.isShorthandPropertyAssignment(e.parent) && e.parent.name === e ? checker.getShorthandAssignmentValueSymbol(e.parent) : checker.getSymbolAtLocation(e);
}

/** The parameter declaration an identifier names (either as the parameter's own name or a reference to it), or undefined. */
export function parameterDeclOf(n: ts.Identifier, checker: ts.TypeChecker): ts.ParameterDeclaration | undefined {
	const pd = ts.isParameter(n.parent) && n.parent.name === n ? n.parent : checker.getSymbolAtLocation(n)?.valueDeclaration;
	return pd && ts.isParameter(pd) ? pd : undefined;
}

/** Whether `name` is an ambient NativeScript bundler build flag (`__UI_USE_XML_PARSER__`, `__UI_USE_EXTERNAL_RENDERER__`) with no source declaration. */
export function isBuildFlagGlobal(name: string, resolved: ts.Symbol | undefined): boolean {
	return (name === '__UI_USE_XML_PARSER__' || name === '__UI_USE_EXTERNAL_RENDERER__') && !resolved?.declarations?.some((d) => !d.getSourceFile().isDeclarationFile);
}

/** Whether a block contains a `return <expr>` statement (excluding nested functions). */
export function hasValueReturn(body: ts.Block): boolean {
	let found = false;
	const visit = (n: ts.Node) => {
		if (found || ts.isFunctionLike(n)) return;
		if (ts.isReturnStatement(n) && n.expression) {
			found = true;
			return;
		}
		ts.forEachChild(n, visit);
	};
	ts.forEachChild(body, visit);
	return found;
}

/** A constructor body's statements excluding any bare `super(...)` call expression statement. */
export function nonSuperStatements(ctor: ts.ConstructorDeclaration | undefined): ts.Statement[] {
	return (ctor?.body?.statements ?? []).filter((s) => !(ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) && s.expression.expression.kind === ts.SyntaxKind.SuperKeyword));
}

/**
 * Finds `this` keywords inside arrow functions nested within `args` (e.g. `super(() => this.x)` or
 * `super({ onTick: () => this.tick() })`). Non-arrow functions and nested classes bind their own `this` and are skipped.
 */
export function thisInSuperClosures(args: readonly ts.Expression[]): ts.Node[] {
	const found: ts.Node[] = [];
	const visit = (n: ts.Node, inArrow: boolean): void => {
		if (n.kind === ts.SyntaxKind.ThisKeyword) {
			if (inArrow) found.push(n);
			return;
		}
		if (ts.isArrowFunction(n)) {
			ts.forEachChild(n, (c) => visit(c, true));
			return;
		}
		if (ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isClassLike(n)) {
			return;
		}
		ts.forEachChild(n, (c) => visit(c, inArrow));
	};
	for (const a of args) visit(a, false);
	return found;
}

/** Temporarily binds `nodes` to `replacement` in `subst` for the duration of `fn`, always cleaning up in `finally`. */
export function withNodeSubst<T>(subst: Map<ts.Node, string>, nodes: readonly ts.Node[], replacement: string | null, fn: () => T): T {
	if (!replacement || !nodes.length) return fn();
	for (const n of nodes) subst.set(n, replacement);
	try {
		return fn();
	} finally {
		for (const n of nodes) subst.delete(n);
	}
}

/** The `extends` heritage entry of a class, if any. */
export function extendsHeritage(cls: ts.ClassLikeDeclaration): ts.ExpressionWithTypeArguments | undefined {
	return cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0];
}

/**
 * `o.k = (o = other)`, `o.k += (o = other).k`: an assignment to a member of the variable `o` whose value assigns `o`.
 * Script evaluates the target's object before the value, so the member is written on the object `o` held first.
 */
export function reassignedBase(e: ts.Expression, checker: ts.TypeChecker): ts.Identifier | null {
	const x = ts.skipOuterExpressions(e, ts.OuterExpressionKinds.Parentheses);
	if (!ts.isBinaryExpression(x) || x.operatorToken.kind < ts.SyntaxKind.FirstAssignment || x.operatorToken.kind > ts.SyntaxKind.LastAssignment) return null;
	const target = ts.skipOuterExpressions(x.left, ts.OuterExpressionKinds.Parentheses);
	if (!(ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) || !ts.isIdentifier(target.expression)) return null;
	const base = target.expression;
	const sym = checker.getSymbolAtLocation(base);
	if (!sym) return null;
	const assigns = (n: ts.Node): boolean => {
		if (ts.isFunctionLike(n)) return false;
		const written = ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment ? n.left : (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) ? n.operand : undefined;
		const w = written && ts.skipOuterExpressions(written, ts.OuterExpressionKinds.Parentheses);
		if (w && ts.isIdentifier(w) && checker.getSymbolAtLocation(w) === sym) return true;
		return !!ts.forEachChild(n, (c) => assigns(c) || undefined);
	};
	return assigns(x.right) ? base : null;
}

/** Whether a closure inside `body` refers to the variable `name` declares. */
export function capturedIn(name: ts.Identifier, body: ts.Node, checker: ts.TypeChecker): boolean {
	const sym = checker.getSymbolAtLocation(name);
	let found = false;
	const visit = (n: ts.Node, inClosure: boolean) => {
		if (found) return;
		if (inClosure && ts.isIdentifier(n) && checker.getSymbolAtLocation(n) === sym) {
			found = true;
			return;
		}
		ts.forEachChild(n, (c) => visit(c, inClosure || ts.isFunctionLike(n)));
	};
	visit(body, false);
	return found;
}

/** The `this` nodes of a function, and of the arrow functions inside it. */
export function thisNodes(fn: ts.Node): ts.Node[] {
	const out: ts.Node[] = [];
	const visit = (n: ts.Node) => {
		if (n.kind === ts.SyntaxKind.ThisKeyword) out.push(n);
		if (n !== fn && (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n) || ts.isAccessor(n) || ts.isClassLike(n) || ts.isConstructorDeclaration(n))) return;
		ts.forEachChild(n, visit);
	};
	visit(fn);
	return out;
}

/** Whether a `continue label` inside `n` targets the loop labeled `label`. */
export function continuesTo(n: ts.Node, label: string): boolean {
	let found = false;
	const visit = (c: ts.Node) => {
		if (found || ts.isFunctionLike(c)) return;
		if (ts.isContinueStatement(c) && c.label?.text === label) {
			found = true;
			return;
		}
		ts.forEachChild(c, visit);
	};
	visit(n);
	return found;
}

/** A Swift parameter's type without its default value (`= nil`). */
export function withoutDefault(text: string): string {
	let depth = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if ('([<'.includes(ch)) depth++;
		else if (')]>'.includes(ch) && text[i - 1] !== '-') depth--;
		else if (ch === '=' && depth === 0 && text[i + 1] !== '=') return text.slice(0, i);
	}
	return text;
}

/** `Symbol.iterator`, as the library declares `Symbol`. */
export function isSymbolIterator(e: ts.Expression, checker: ts.TypeChecker): boolean {
	return ts.isPropertyAccessExpression(e) && e.name.text === 'iterator' && ts.isIdentifier(e.expression) && e.expression.text === 'Symbol' && !!checker.getSymbolAtLocation(e.expression)?.declarations?.every((d) => d.getSourceFile().isDeclarationFile);
}

/** `Symbol.asyncIterator`, as the library declares `Symbol`. */
export function isSymbolAsyncIterator(e: ts.Expression, checker: ts.TypeChecker): boolean {
	return ts.isPropertyAccessExpression(e) && e.name.text === 'asyncIterator' && ts.isIdentifier(e.expression) && e.expression.text === 'Symbol' && !!checker.getSymbolAtLocation(e.expression)?.declarations?.every((d) => d.getSourceFile().isDeclarationFile);
}

/**
 * How many of a built-in's callback arguments (element, index, array) a function value reads: its signature's
 * parameters, at least one; every argument where it is held untyped, as script calls it with all of them.
 */
export function callbackArity(e: ts.Expression, checker: ts.TypeChecker): number {
	const t = checker.getTypeAtLocation(e);
	if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return Infinity;
	return Math.max(1, t.getCallSignatures()[0]?.getParameters().length ?? 1);
}

/**
 * `x instanceof Object`, `Object` the library's: true of every object and function whose prototype chain reaches
 * Object.prototype, false of null and the primitives, which no class test of the value's native type tells apart.
 */
export function isObjectInstanceTest(e: ts.BinaryExpression, checker: ts.TypeChecker): boolean {
	return e.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && ts.isIdentifier(e.right) && e.right.text === 'Object' && isLibDeclaration(resolveSymbol(e.right, checker)?.declarations?.[0]);
}

/** A declaration in a declarations file of the program's own (an app's `globals.d.ts`), not a package's, the compiler's shims or the ES library. */
export function isAppDeclarationFile(d: ts.Node | undefined): boolean {
	const f = d?.getSourceFile();
	return !!f && f.isDeclarationFile && !/[\\/]node_modules[\\/]/.test(f.fileName) && !f.fileName.startsWith('/__shims__/') && !isLibDeclaration(d);
}

export function boundNames(name: ts.BindingName): ts.Identifier[] {
	if (ts.isIdentifier(name)) return [name];
	return name.elements.flatMap((e) => (ts.isOmittedExpression(e) ? [] : boundNames(e.name)));
}

export function isLibDeclaration(d: ts.Node | undefined): boolean {
	return !!d && /[\\/]typescript[\\/]lib[\\/]/.test(d.getSourceFile().fileName);
}

/** The symbol a name refers to, through imports; a shorthand property's name (`{ name }`) refers to what it reads. */
export function resolveSymbol(n: ts.Node, checker: ts.TypeChecker): ts.Symbol | undefined {
	const sym = ts.isIdentifier(n) && ts.isShorthandPropertyAssignment(n.parent) && n.parent.name === n ? checker.getShorthandAssignmentValueSymbol(n.parent) : checker.getSymbolAtLocation(n);
	return sym && sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym;
}

export function hasModifier(n: ts.Node, kind: ts.SyntaxKind): boolean {
	return ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some((m) => m.kind === kind);
}

/** The mixins of a core class installed so far that define a method of this name, by their index among those that do. */
export function mixinChain(target: string, method: string): string {
	return `__mixins_${target}_${method}`;
}

/** Whether a module function `fn` called at `at` is shadowed by a member of the class around it, as a bare name is in Swift and Kotlin. */
export function shadowedByMember(at: ts.Node, decl: ts.Declaration | undefined, fn: string, ident: (name: string) => string): boolean {
	if (!decl || !ts.isFunctionDeclaration(decl) || !ts.isSourceFile(decl.parent)) return false;
	const cls = ts.findAncestor(at, ts.isClassLike);
	return !!cls && cls.members.some((m) => !!m.name && ts.isIdentifier(m.name) && ident(m.name.text) === fn);
}

/** The final copy of a method that `X.prototype.m.call(obj, …)` calls (see `nonVirtualEntry`). */
export function nonVirtualName(method: string, cls: string): string {
	return `${method}__${cls}`;
}

/** A node an assignment or an increment writes, or a target in a destructuring assignment's pattern. */
export function isWriteTarget(e: ts.Node): boolean {
	let x = e;
	while (ts.isParenthesizedExpression(x.parent)) x = x.parent;
	const p = x.parent;
	if (ts.isBinaryExpression(p) && p.left === x && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
	if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) return true;
	return inAssignmentPattern(e);
}

/** A target inside a destructuring assignment's pattern (`[a, o.b] = …`, `({ x: arr[0] } = …)`, `for ([k, v] of …)`). */
export function inAssignmentPattern(e: ts.Node): boolean {
	let n = e;
	for (;;) {
		const p = n.parent;
		if (!p) return false;
		if (ts.isParenthesizedExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p) || (ts.isPropertyAssignment(p) && p.initializer === n) || (ts.isShorthandPropertyAssignment(p) && p.name === n)) {
			n = p;
			continue;
		}
		if (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && (ts.isArrayLiteralExpression(p.parent) || ts.isPropertyAssignment(p.parent))) {
			n = p;
			continue;
		}
		if (ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p)) {
			const q = p.parent;
			if ((ts.isBinaryExpression(q) && q.left === p && q.operatorToken.kind === ts.SyntaxKind.EqualsToken) || ((ts.isForOfStatement(q) || ts.isForInStatement(q)) && q.initializer === p)) return true;
			n = p;
			continue;
		}
		return false;
	}
}

/** Whether a `return <expr>` inside a derived class constructor returns a non-undefined primitive, which JS rejects with a TypeError. */
export function derivedConstructorPrimitiveReturn(s: ts.ReturnStatement, checker: ts.TypeChecker): boolean {
	if (!s.expression) return false;
	const fn = ts.findAncestor(s.parent, ts.isFunctionLike);
	if (!fn || !ts.isConstructorDeclaration(fn)) return false;
	const cls = fn.parent;
	if (!ts.isClassLike(cls) || !cls.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword)) return false;
	const bare = ts.skipOuterExpressions(s.expression);
	if (bare.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isIdentifier(bare) && bare.text === 'undefined')) return false;
	if (bare.kind === ts.SyntaxKind.NullKeyword) return true;
	const t = checker.getTypeAtLocation(s.expression);
	return !!(t.flags & (ts.TypeFlags.NumberLike | ts.TypeFlags.StringLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.BigIntLike | ts.TypeFlags.Null));
}

/** An unannotated array destructuring parameter with no default whose elements are omitted or untyped (`function* f([,]) {}`, `function* f([]) {}`), which callers may pass any iterable to. */
export function untypedArrayDestructuringParam(p: ts.ParameterDeclaration, checker: ts.TypeChecker): boolean {
	if (p.type || p.initializer || !ts.isArrayBindingPattern(p.name)) return false;
	const fn = p.parent;
	if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && checker.getContextualType(fn)) return false;
	if (p.name.elements.length === 0 || p.name.elements.every(ts.isOmittedExpression)) return true;
	const t = checker.getTypeAtLocation(p.name);
	if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return true;
	if (checker.isArrayType(t)) {
		const el = checker.getTypeArguments(t as ts.TypeReference)[0];
		return !el || !!(el.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never));
	}
	return false;
}

/** Whether `n` holds a jump of this kind that leaves it: not one inside a nested function, nor a break or continue of a nested loop. */
export function containsJump(n: ts.Node, kind: ts.SyntaxKind): boolean {
	let found = false;
	const visit = (c: ts.Node) => {
		if (found || ts.isFunctionLike(c)) return;
		if (c.kind === kind) {
			found = true;
			return;
		}
		// A break or continue inside a nested loop belongs to that loop.
		if ((kind === ts.SyntaxKind.ContinueStatement || kind === ts.SyntaxKind.BreakStatement) && ts.isIterationStatement(c, false)) return;
		ts.forEachChild(c, visit);
	};
	ts.forEachChild(n, visit);
	if (n.kind === kind) return true;
	return found;
}

/** The implementation of an overload signature (one without a body) in source; null for anything else. */
export function implementationOf(d: ts.SignatureDeclaration | ts.JSDocSignature): ts.FunctionLikeDeclaration | null {
	if (ts.isJSDocSignature(d) || d.getSourceFile().isDeclarationFile || ('body' in d && d.body)) return null;
	if (ts.isConstructorDeclaration(d)) return d.parent.members.find((m): m is ts.ConstructorDeclaration => ts.isConstructorDeclaration(m) && !!m.body) ?? null;
	if ((ts.isMethodDeclaration(d) || ts.isFunctionDeclaration(d)) && d.name) {
		const siblings = ts.isMethodDeclaration(d) ? (d.parent as ts.ClassLikeDeclaration).members : (d.parent as ts.SourceFile | ts.ModuleBlock | ts.Block).statements;
		return (siblings as ts.NodeArray<ts.Node>).find((m): m is ts.FunctionLikeDeclaration => (ts.isMethodDeclaration(m) || ts.isFunctionDeclaration(m)) && !!m.body && m.name?.getText() === d.name!.getText()) ?? null;
	}
	return null;
}

/** What a `var` named `name` at `n` belongs to: its function, static block, namespace or module, or a catch clause whose parameter it names (`catch (e) { var e = 3 }`). */
function varOwner(n: ts.Node, name: string): ts.Node | undefined {
	return ts.findAncestor(n, (a) => ts.isFunctionLike(a) || ts.isClassStaticBlockDeclaration(a) || ts.isModuleDeclaration(a) || ts.isSourceFile(a) || (ts.isCatchClause(a) && !!a.variableDeclaration && ts.isIdentifier(a.variableDeclaration.name) && a.variableDeclaration.name.text === name));
}

const inStatementOf = (x: ts.Declaration, parent: ts.Node) => ts.isVariableDeclaration(x) && ts.isVariableStatement(x.parent.parent) && x.parent.parent.parent === parent;

/**
 * A `var` declaring a variable another declaration declares, so assigning it: an earlier `var` of the same block, or,
 * for a `var` in a nested block of a module's statements (`{ var n = n + 5 }`, a loop's head), a `var` statement of the module.
 */
export function redeclaredVar(d: ts.VariableDeclaration, checker: ts.TypeChecker): boolean {
	if (d.parent.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) return false;
	const st = d.parent.parent;
	const decls = checker.getSymbolAtLocation(d.name)?.declarations ?? [];
	if (ts.isVariableStatement(st) && decls.some((x) => x.pos < d.pos && inStatementOf(x, st.parent))) return true;
	const sf = d.getSourceFile();
	if (!(ts.isVariableStatement(st) ? st.parent !== sf : ts.isForStatement(st))) return false;
	return varOwner(st, d.name.getText()) === sf && decls.some((x) => inStatementOf(x, sf));
}

/**
 * The module's variables only `var`s in its nested blocks declare (`if (…) { var observer = … }`), each as all its
 * declarations: one variable of the module, which every declaration assigns. Not one a for-in or for-of head declares.
 */
export function moduleBlockVars(sf: ts.SourceFile, checker: ts.TypeChecker): ts.VariableDeclaration[][] {
	const vars = new Map<ts.Symbol, ts.VariableDeclaration[]>();
	const own = (x: ts.Declaration) => ts.isVariableDeclaration(x) && ts.isIdentifier(x.name) && !(x.parent.flags & ts.NodeFlags.BlockScoped) && !inStatementOf(x, sf) && !ts.isForInStatement(x.parent.parent) && !ts.isForOfStatement(x.parent.parent) && x.getSourceFile() === sf && varOwner(x, x.name.text) === sf;
	const collect = (n: ts.Node) => {
		if (ts.isFunctionLike(n) || ts.isClassLike(n)) return;
		if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && own(n)) {
			const sym = checker.getSymbolAtLocation(n.name);
			if (sym?.declarations?.every(own)) vars.set(sym, [...(vars.get(sym) ?? []), n]);
		}
		ts.forEachChild(n, collect);
	};
	for (const st of sf.statements) if (!ts.isVariableStatement(st) && !ts.isFunctionDeclaration(st) && !ts.isClassDeclaration(st) && !ts.isModuleDeclaration(st) && !hasModifier(st, ts.SyntaxKind.DeclareKeyword)) ts.forEachChild(st, collect);
	return [...vars.values()];
}

/** A member name the program's own source declares (not a declaration file, the platform's typings among them). */
export function appMember(name: ts.Node, checker: ts.TypeChecker): boolean {
	const decl = checker.getSymbolAtLocation(name)?.declarations?.[0];
	return !!decl && !decl.getSourceFile().isDeclarationFile && !(decl.flags & ts.NodeFlags.Ambient);
}

/**
 * Whether a literal is (or is nested in) the value a destructuring declaration or assignment destructures: typed as its
 * own, since the pattern's implied type would drop what a rest element takes (`({ a, ...rest } = { a: 1, b: 2 })`).
 */
export function destructuringSource(e: ts.Expression): boolean {
	let n: ts.Node = e;
	for (;;) {
		const p = n.parent;
		if (ts.isParenthesizedExpression(p) || ts.isArrayLiteralExpression(p)) n = p;
		else if (ts.isPropertyAssignment(p) && p.initializer === n) n = p.parent;
		else return (ts.isBinaryExpression(p) && p.right === n && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && (ts.isArrayLiteralExpression(ts.skipOuterExpressions(p.left)) || ts.isObjectLiteralExpression(ts.skipOuterExpressions(p.left)))) || (ts.isVariableDeclaration(p) && p.initializer === n && ts.isBindingPattern(p.name));
	}
}

/** Component props excluding names implemented as `get`/`set` accessors on `cls`. */
export function nonAccessorProps(cls: ts.ClassDeclaration, props: readonly string[]): Set<string> {
	const accessors = new Set(cls.members.filter((m) => (ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) && ts.isIdentifier(m.name)).map((m) => (m.name as ts.Identifier).text));
	return new Set(props.filter((p) => !accessors.has(p)));
}

/** A function declaration with a `this` parameter (not `this: void`). */
export function declaresThis(fn: ts.SignatureDeclaration): boolean {
	const first = fn.parameters[0];
	return !!first && ts.isIdentifier(first.name) && first.name.text === 'this' && first.type?.kind !== ts.SyntaxKind.VoidKeyword;
}

/** A function type, function expression or method signature declaring its `this` with a type other than void. */
export function takesOwnThis(d: ts.Declaration | undefined): boolean {
	return !!d && (ts.isFunctionTypeNode(d) || ts.isFunctionExpression(d) || ts.isMethodSignature(d)) && d.parameters.some((q) => ts.isIdentifier(q.name) && q.name.text === 'this' && !!q.type && q.type.kind !== ts.SyntaxKind.VoidKeyword);
}

/** Whether `this` appears in `e` outside nested functions, methods and classes, which bind their own. */
export function refersToThis(e: ts.Node): boolean {
	let found = false;
	const visit = (n: ts.Node) => {
		if (found) return;
		if (n.kind === ts.SyntaxKind.ThisKeyword) {
			found = true;
			return;
		}
		if (ts.isFunctionDeclaration(n) || (ts.isFunctionExpression(n) && !(n === e && ts.isPropertyDeclaration(n.parent) && ts.isClassLike(n.parent.parent))) || ts.isMethodDeclaration(n) || ts.isClassLike(n)) return;
		ts.forEachChild(n, visit);
	};
	visit(e);
	return found;
}

/** Whether `n` is an explicit `as` assertion (unwrapping outer parentheses). */
export function isExplicitAs(n: ts.Node): boolean {
	return ts.isExpression(n) && ts.isAsExpression(ts.skipOuterExpressions(n, ts.OuterExpressionKinds.Parentheses));
}

/** `undefined as never` / `null as never`: an explicit `as never` over a nullish operand. */
export function isNullishAsNever(n: ts.Node): boolean {
	if (!isExplicitAs(n)) return false;
	const inner = ts.skipOuterExpressions(n as ts.Expression, ts.OuterExpressionKinds.Parentheses) as ts.AsExpression;
	const operand = ts.skipOuterExpressions(inner.expression);
	return operand.kind === ts.SyntaxKind.NullKeyword || ts.isVoidExpression(operand) || (ts.isIdentifier(operand) && operand.text === 'undefined');
}

/**
 * `e` as V8 prints an expression in its TypeErrors: the JavaScript, without TypeScript's assertions, a string-literal
 * key as a dot access, a call's arguments as `...`; parentheses only around an operand other than a name, member or call.
 */
export function v8Text(e: ts.Expression): string {
	const x = ts.skipOuterExpressions(e);
	if (ts.isPropertyAccessExpression(x)) return `${v8Text(x.expression)}${x.questionDotToken ? '?.' : '.'}${x.name.text}`;
	if (ts.isElementAccessExpression(x)) {
		const key = ts.skipOuterExpressions(x.argumentExpression);
		return ts.isStringLiteral(key) && /^[A-Za-z_$][\w$]*$/.test(key.text) ? `${v8Text(x.expression)}.${key.text}` : `${v8Text(x.expression)}[${v8Text(key)}]`;
	}
	if (ts.isCallExpression(x)) return `${v8Text(x.expression)}(...)`;
	const text = x.getText().replace(/\s+/g, ' ');
	let inner: ts.Expression = e;
	while (!ts.isParenthesizedExpression(inner) && inner !== x) inner = (inner as ts.AsExpression).expression;
	return ts.isParenthesizedExpression(inner) && !ts.isIdentifier(x) && x.kind !== ts.SyntaxKind.ThisKeyword ? `(${text})` : text;
}

/** V8's TypeError for iterating `e` where it is not iterable. */
export function notIterable(e: ts.Expression): string {
	const x = ts.skipOuterExpressions(e);
	return ts.isCallExpression(x) ? `${v8Text(x.expression)} is not a function or its return value is not iterable` : `${v8Text(x)} is not iterable`;
}

/** The `length` property's value expression in `Array.from({ length }, fn)` / `Array.from({ length: n }, fn)`, if present. */
export function arrayFromLengthInit(obj: ts.ObjectLiteralExpression): ts.Expression | undefined {
	const length = obj.properties.find((p) => p.name?.getText() === 'length');
	return length && (ts.isPropertyAssignment(length) ? length.initializer : ts.isShorthandPropertyAssignment(length) ? length.name : undefined);
}

/** The element types of a spread expression `...x` when `x` is a fixed tuple type; null otherwise. */
export function tupleSpreadTypes(x: ts.SpreadElement, checker: ts.TypeChecker): readonly ts.Type[] | null {
	const st = checker.getNonNullableType(checker.getTypeAtLocation(x.expression));
	return checker.isTupleType(st) ? checker.getTypeArguments(st as ts.TypeReference) : null;
}

/** Whether `name` is declared as a type parameter on an enclosing function, method, or class around `node`. */
export function hasEnclosingTypeParameter(node: ts.Node, name: string): boolean {
	for (let p: ts.Node | undefined = node; p; p = p.parent) {
		if ((ts.isFunctionLike(p) || ts.isClassLike(p)) && p.typeParameters?.some((tp) => tp.name.text === name)) return true;
	}
	return false;
}

/** Whether `node` needs a cast from `from` to an in-scope kept type parameter `toBase` (non-matching types and enclosed by `<toBase>`). */
export function inScopeTypeParamCast(node: ts.Node, from: string, to: string, toBase: string, isParam: (name: string) => boolean): boolean {
	return from !== to && isParam(toBase) && hasEnclosingTypeParameter(node, toBase);
}

/** Whether `callee` is a worker global (`postMessage` or `close`) declared in the compiler shims or TypeScript lib typings. */
export function isWorkerGlobalCall(callee: ts.Identifier, decl: ts.Declaration | undefined): boolean {
	return (callee.text === 'postMessage' || callee.text === 'close') && !!decl && (decl.getSourceFile().fileName === '/__shims__/globals.d.ts' || isLibDeclaration(decl));
}

/** Whether `p` is a self-returning `[Symbol.iterator]()` / `[Symbol.asyncIterator]()` member on iterator literal `literal`. */
function isSelfIteratorMember(p: ts.ObjectLiteralElementLike, literal: ts.ObjectLiteralExpression, async: boolean, checker: ts.TypeChecker): boolean {
	if (!p.name || !ts.isComputedPropertyName(p.name)) return false;
	const k = p.name.expression;
	if (!ts.isPropertyAccessExpression(k) || !ts.isIdentifier(k.expression) || k.expression.text !== 'Symbol') return false;
	const fn = ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer)) ? p.initializer : null;
	if (!fn || fn.parameters.some((param) => !(ts.isIdentifier(param.name) && param.name.text === 'this')) || !fn.body) return false;
	if ((k.name.text === 'dispose' || (async && k.name.text === 'asyncDispose')) && ts.isBlock(fn.body) && !fn.body.statements.length) return true;
	if (k.name.text !== (async ? 'asyncIterator' : 'iterator')) return false;
	const ret = ts.isBlock(fn.body) ? (fn.body.statements.length === 1 && ts.isReturnStatement(fn.body.statements[0]) ? fn.body.statements[0].expression : undefined) : fn.body;
	if (!ret) return false;
	const inner = ts.skipOuterExpressions(ret);
	if (inner.kind === ts.SyntaxKind.ThisKeyword) return true;
	if (!ts.isIdentifier(inner)) return false;
	const decl = checker.getSymbolAtLocation(inner)?.valueDeclaration;
	return !!decl && ts.isVariableDeclaration(decl) && !!decl.initializer && ts.skipOuterExpressions(decl.initializer) === literal;
}

/** Returns the first unsupported member of an iterator object literal (`next`/`return`/`throw` and self-returning `[Symbol.iterator]`/`[Symbol.asyncIterator]` are allowed), else null. */
export function invalidIteratorMember(literal: ts.ObjectLiteralExpression, async: boolean, checker: ts.TypeChecker, keyOf: (name: ts.PropertyName) => string | undefined): ts.ObjectLiteralElementLike | null {
	for (const p of literal.properties) {
		if (isSelfIteratorMember(p, literal, async, checker)) continue;
		const key = p.name && keyOf(p.name);
		if (!key || !['next', 'return', 'throw'].includes(key)) return p;
	}
	return null;
}

/**
 * When a call resolves to a later overload of an interface method signature that the backend deduplicates
 * to the first overload, returns the corresponding parameter declaration of the first overload.
 */
export function firstOverloadedInterfaceParam(e: ts.CallExpression | ts.NewExpression, decl: ts.Declaration | undefined, k: number, checker: ts.TypeChecker): ts.ParameterDeclaration | null {
	if (!decl || !ts.isParameter(decl) || !ts.isMethodSignature(decl.parent) || !ts.isInterfaceDeclaration(decl.parent.parent) || decl.parent.parent.getSourceFile().isDeclarationFile || !ts.isCallExpression(e) || !ts.isPropertyAccessExpression(e.expression)) return null;
	const overloads = checker.getSymbolAtLocation(e.expression.name)?.declarations?.filter((d): d is ts.MethodSignature => ts.isMethodSignature(d) && d.parent === decl.parent.parent) ?? [];
	return overloads.length > 1 && overloads[0] !== decl.parent && overloads[0].parameters[k] ? overloads[0].parameters[k] : null;
}

/** Whether `e` reads a property declared on a generic interface (whose type arguments the backend erases). */
export function isErasedGenericInterfaceProperty(e: ts.Expression, checker: ts.TypeChecker): boolean {
	if (!ts.isPropertyAccessExpression(e)) return false;
	const propDecl = checker.getSymbolAtLocation(e.name)?.valueDeclaration;
	return !!propDecl && ts.isPropertySignature(propDecl) && ts.isInterfaceDeclaration(propDecl.parent) && !!propDecl.parent.typeParameters?.length;
}

/** Whether `e` calls `Promise.prototype.then`/`catch`/`finally` from the TS standard library (e.g. via `interface CancelablePromise<T> extends Promise<T>`). */
export function isLibPromiseMethodCall(e: ts.CallExpression, method: string, checker: ts.TypeChecker): boolean {
	if (!['then', 'catch', 'finally'].includes(method)) return false;
	const sigDecl = checker.getResolvedSignature(e)?.getDeclaration();
	return !!sigDecl && isLibDeclaration(sigDecl) && ts.isInterfaceDeclaration(sigDecl.parent) && sigDecl.parent.name.text === 'Promise';
}

/** When `src` in `new Map(src)` is a `JSMap<K, V>` (or `map.entries()`), returns `[srcMap, sk, sv]` for its key/value types, else null. */
export function mapSourceEntryTypes(
	src: ts.Expression,
	resolve: (id: ts.Identifier) => ts.Symbol | undefined,
	typeOf: (node: ts.Node) => string,
	fallbackTypeOf: (expr: ts.Expression) => string,
	split: (s: string) => string[],
): [string, string, string] | null {
	const mapRecv = ts.isCallExpression(src) && ts.isPropertyAccessExpression(src.expression) && src.expression.name.text === 'entries' ? src.expression.expression : src;
	const mapDecl = ts.isIdentifier(mapRecv) ? resolve(mapRecv)?.valueDeclaration : undefined;
	const srcMap = (mapDecl && (ts.isParameter(mapDecl) || ts.isVariableDeclaration(mapDecl)) ? typeOf(mapDecl.name) : fallbackTypeOf(mapRecv)).replace(/[?!]$/, '');
	const srcEntry = /^JSMap<(.*)>$/.exec(srcMap)?.[1];
	if (!srcEntry) return null;
	const [sk, sv] = split(srcEntry);
	return [srcMap, sk, sv];
}

/** Shared structural purity checks for composite expressions (literals, templates, arrays, objects, unary/binary, pure calls, Map/Set construction). */
export function isPureComposite(
	e: ts.Expression,
	pure: (x: ts.Expression) => boolean,
	isPureGlobalCall: (id: ts.Identifier) => boolean,
): boolean | null {
	if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) return pure(e.expression);
	if (ts.isLiteralExpression(e) || ts.isNoSubstitutionTemplateLiteral(e) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(e.kind)) return true;
	if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return true;
	if (ts.isTemplateExpression(e)) return e.templateSpans.every((s) => pure(s.expression));
	if (ts.isArrayLiteralExpression(e)) return e.elements.every((x) => (ts.isSpreadElement(x) ? ts.isArrayLiteralExpression(x.expression) && pure(x.expression) : pure(x)));
	if (ts.isObjectLiteralExpression(e)) return e.properties.every((p) => (ts.isPropertyAssignment(p) ? pure(p.initializer) && (!ts.isComputedPropertyName(p.name) || pure(p.name.expression)) : ts.isShorthandPropertyAssignment(p) ? pure(p.name) : ts.isMethodDeclaration(p)));
	if (ts.isPrefixUnaryExpression(e)) return e.operator !== ts.SyntaxKind.PlusPlusToken && e.operator !== ts.SyntaxKind.MinusMinusToken && pure(e.operand);
	if (ts.isBinaryExpression(e)) return e.operatorToken.kind !== ts.SyntaxKind.EqualsToken && pure(e.left) && pure(e.right);
	if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && isPureGlobalCall(e.expression)) return e.arguments.every((a) => pure(a));
	if (ts.isNewExpression(e) && ts.isIdentifier(e.expression) && ['Map', 'Set'].includes(e.expression.text)) return !e.arguments?.length || e.arguments.every((a) => pure(a));
	return null;
}

/** Whether a call's returned promise is neither awaited, discarded (`expr;` / `void expr;`), nor returned as-is. */
export function isUnawaitedValueUse(e: ts.CallExpression): boolean {
	const p = ts.walkUpParenthesizedExpressions(e.parent);
	return !ts.isAwaitExpression(p) && !ts.isExpressionStatement(p) && !(ts.isVoidExpression(p) && ts.isExpressionStatement(p.parent));
}

/** Default argument expressions for calling a callback value `e` with no arguments (rest params get an empty array, others their zero/nullish value). */
export function zeroCallbackArgs(
	e: ts.Expression,
	checker: ts.TypeChecker,
	spellParam: (t: ts.Type) => string,
	restValue: (pt: string) => string,
	emptyValue: (pt: string) => string,
): string[] {
	const sig = checker.getTypeAtLocation(e).getCallSignatures()[0];
	return (sig?.getParameters() ?? []).map((p) => {
		const pt = spellParam(checker.getTypeOfSymbolAtLocation(p, e));
		return p.valueDeclaration && ts.isParameter(p.valueDeclaration) && p.valueDeclaration.dotDotDotToken ? restValue(pt) : emptyValue(pt);
	});
}
