// `Object`'s functions.
import { apiTable } from './api.ts';

export type ObjectStatic = 'assign' | 'create' | 'defineProperties' | 'defineProperty' | 'entries' | 'freeze' | 'fromEntries' | 'getOwnPropertyDescriptor' | 'getOwnPropertyDescriptors' | 'getOwnPropertyNames' | 'getOwnPropertySymbols' | 'getPrototypeOf' | 'groupBy' | 'hasOwn' | 'is' | 'isExtensible' | 'isFrozen' | 'isSealed' | 'keys' | 'preventExtensions' | 'seal' | 'setPrototypeOf' | 'values';

export const OBJECT_STATICS = apiTable<ObjectStatic>('static', {
	assign: { arity: 2, rest: true, result: 'object' },
	create: { arity: 2, result: 'object', throws: true },
	defineProperties: { arity: 2, result: 'object', throws: true },
	defineProperty: { arity: 3, result: 'object', throws: true },
	entries: { arity: 1, result: 'object' },
	freeze: { arity: 1, result: 'object', runtime: 'jsFreeze', args: ['value'] },
	fromEntries: { arity: 1, result: 'object', runtime: 'jsObjectFromEntries', args: ['iterable'] },
	getOwnPropertyDescriptor: { arity: 2, result: 'object', throws: true },
	getOwnPropertyDescriptors: { arity: 1, result: 'object', throws: true, runtime: 'jsOwnPropertyDescriptors', args: ['any'] },
	getOwnPropertyNames: { arity: 1, result: 'object', throws: true, runtime: 'jsOwnPropertyNames', args: ['any'] },
	getOwnPropertySymbols: { arity: 1, result: 'object', throws: true, runtime: 'jsOwnPropertySymbols', args: ['any'] },
	getPrototypeOf: { arity: 1, result: 'object', throws: true, runtime: 'jsGetPrototypeOf', args: ['any'] },
	groupBy: { arity: 2, result: 'object' },
	hasOwn: { arity: 2, result: 'boolean', runtime: 'jsHasOwn', args: ['any', 'key'] },
	is: { arity: 2, result: 'boolean', runtime: 'jsSameValue', args: ['any', 'any'] },
	isExtensible: { arity: 1, result: 'boolean', runtime: 'jsIsExtensible', args: ['any'] },
	isFrozen: { arity: 1, result: 'boolean', runtime: 'jsIsFrozen', args: ['any'] },
	isSealed: { arity: 1, result: 'boolean', runtime: 'jsIsSealed', args: ['any'] },
	keys: { arity: 1, result: 'object' },
	preventExtensions: { arity: 1, result: 'object' },
	seal: { arity: 1, result: 'object' },
	setPrototypeOf: { arity: 2, result: 'object', throws: true, runtime: 'jsSetPrototypeOf', args: ['any', 'any'] },
	values: { arity: 1, result: 'object' },
});

export type ReflectStatic = 'deleteProperty' | 'get' | 'getOwnPropertyDescriptor' | 'getPrototypeOf' | 'has' | 'isExtensible' | 'ownKeys';

export const REFLECT_STATICS = apiTable<ReflectStatic>('static', {
	deleteProperty: { arity: 2, result: 'boolean', throws: true, runtime: 'jsReflectDelete', args: ['any', 'key'] },
	get: { arity: 2, result: 'any', throws: true, runtime: 'jsGet', args: ['any', 'key'] },
	getOwnPropertyDescriptor: { arity: 2, result: 'object', throws: true, runtime: 'jsOwnPropertyDescriptor', args: ['any', 'key'] },
	getPrototypeOf: { arity: 1, result: 'object', throws: true, runtime: 'jsGetPrototypeOf', args: ['any'] },
	has: { arity: 2, result: 'boolean', throws: true, runtime: 'jsReflectHas', args: ['any', 'key'] },
	isExtensible: { arity: 1, result: 'boolean', throws: true, runtime: 'jsIsExtensible', args: ['any'] },
	ownKeys: { arity: 1, result: 'object', throws: true, runtime: 'jsOwnKeys', args: ['any'] },
});
