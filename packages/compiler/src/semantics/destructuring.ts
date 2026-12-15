// Shared decision for object-destructuring property reads (`const { k } = obj`):
// classifies how a destructured binding reads its member so both Swift and Kotlin
// route destructuring through the same property-read semantics as `obj.k`.
import ts from 'typescript';
import { definedField, type ShapeFacts } from './shapes.ts';
import { isNamed, isUntyped, spelledType } from './types.ts';
import { isCoreDeclaration } from '../program/core-facts.ts';
import type { ValueStates } from './states/value-states.ts';

export type DestructuredReadPlan =
	| { kind: 'nullish'; key: string; untypedSource: boolean }
	| { kind: 'keyed'; key: string }
	| { kind: 'untyped'; key: string; convert: boolean }
	| { kind: 'defined'; key: string; node: ts.Node }
	| { kind: 'record'; key: string; valueType: string; keepOptional: boolean }
	| { kind: 'stringLength' }
	| { kind: 'tupleLength'; length: number }
	| { kind: 'arrayIndex'; index: number; elemType: string }
	| { kind: 'interopValue' }
	| { kind: 'eventObject' }
	| { kind: 'eventDynamic'; key: string }
	| { kind: 'eventValue'; key: string }
	| { kind: 'typed'; key: string; hasDefault: boolean };

export interface DestructuredReadContext {
	checker: ts.TypeChecker;
	states: ValueStates;
	shapeFacts: () => ShapeFacts;
	isAny: (n: ts.Node) => boolean;
	typeOf: (n: ts.Node) => string;
	hasEventMember: (key: string) => boolean;
	eventValueKeys: readonly string[];
	allowEventObjectCast: boolean;
}

/** Property key name for an object binding element (`{ a }`, `{ a: b }`, `{ 'a-b': b }`). */
export function destructuredKey(el: ts.BindingElement): string {
	const prop = el.propertyName ?? el.name;
	return ts.isStringLiteral(prop) || ts.isNumericLiteral(prop) ? prop.text : prop.getText();
}

/** Whether `key` on `source` is declared solely in non-declaration app code (not a kit or native SDK member). */
export function isAppDeclaredProperty(source: ts.Type, key: string, excludeCore = false): boolean {
	const sym = source.getProperty(key);
	if (!sym?.declarations?.length) return false;
	return sym.declarations.every((d) => !d.getSourceFile().isDeclarationFile && (!excludeCore || !isCoreDeclaration(d)));
}

/** The inherited kit class owner for an app class extending a `@nativescript/core` class, or null. */
export function inheritedKitOwner(decl: ts.Declaration | undefined, kitRootOf: (c: ts.ClassLikeDeclaration) => string | null, has: (name: string) => boolean): { name: string; isStatic: false } | null {
	const root = decl && ts.isClassLike(decl) ? kitRootOf(decl) : null;
	return root && has(root) ? { name: root, isStatic: false } : null;
}

/** Classifies how a destructured binding element reads its property from `source`. */
export function planDestructuredProperty(
	ctx: DestructuredReadContext,
	name: ts.ObjectBindingPattern,
	el: ts.BindingElement,
	source: ts.Type,
	heldType: string,
): DestructuredReadPlan {
	const key = destructuredKey(el);
	const meets = ctx.states.bindingDefault(el);
	const hasDefault = !!el.initializer && meets !== 'never';
	const untypedSource = ctx.isAny(name) || isUntyped(spelledType(heldType));
	const nullishBinding = ts.isIdentifier(el.name) && (ctx.states.nullishHeld(el) || ctx.states.nullish().held.has(el));
	if (nullishBinding) return { kind: 'nullish', key, untypedSource };
	if (meets === 'keyed') return { kind: 'keyed', key };
	if (untypedSource) return { kind: 'untyped', key, convert: false };
	const defined = definedField(ctx.states, ctx.shapeFacts, name, key);
	if (defined) return { kind: 'defined', key, node: defined.name! };
	const patternType = ctx.typeOf(name).replace(/[?!]$/, '');
	const record = /^JSRecord<(.*)>$/.exec(patternType);
	if (record) return { kind: 'record', key, valueType: record[1], keepOptional: hasDefault };
	const base = (heldType || ctx.typeOf(name)).replace(/[?!]$/, '');
	if (
		(source.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void | ts.TypeFlags.Never)) !== 0 ||
		base === 'Unit' ||
		base === 'Void' ||
		base === 'Nothing' ||
		base === 'Never' ||
		base === 'JSNull'
	) {
		return { kind: 'untyped', key, convert: true };
	}
	const arrayMatch = /^JSArray<(.*)>$/.exec(base);
	if (arrayMatch && /^\d+$/.test(key)) return { kind: 'arrayIndex', index: Number(key), elemType: arrayMatch[1] };
	if (key === 'length' && base === 'String') return { kind: 'stringLength' };
	if (key === 'length' && (base.startsWith('Pair<') || base.startsWith('Triple<'))) {
		return { kind: 'tupleLength', length: base.startsWith('Pair<') ? 2 : 3 };
	}
	if (key === 'length' && ctx.checker.isTupleType(source) && (/^\(/.test(base) || !base.startsWith('JSArray<'))) {
		return { kind: 'tupleLength', length: ctx.checker.getTypeArguments(source as ts.TypeReference).length };
	}
	if (base === 'InteropReference' && key === 'value') return { kind: 'interopValue' };
	if (isNamed(spelledType(base), 'EventData', false)) {
		if (key === 'object' && ctx.allowEventObjectCast) return { kind: 'eventObject' };
		if (!ctx.hasEventMember(key)) return { kind: 'eventDynamic', key };
		if (ctx.eventValueKeys.includes(key)) return { kind: 'eventValue', key };
	}
	return { kind: 'typed', key, hasDefault };
}
