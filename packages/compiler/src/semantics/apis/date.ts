// `Date`'s functions.
import { apiTable } from './api.ts';

export type DateStatic = 'UTC' | 'now' | 'parse';

export const DATE_STATICS = apiTable<DateStatic>('static', {
	UTC: { arity: 7, result: 'number' },
	now: { arity: 0, result: 'number' },
	parse: { arity: 1, result: 'number' },
});

/** `Date.prototype.set*` field-setter specs `[utc, kind]` for `JSDate.setFieldsAny`. */
export const DATE_SETTER_KINDS: ReadonlyMap<string, readonly [boolean, number]> = new Map([
	['setFullYear', [false, 0]],
	['setMonth', [false, 1]],
	['setDate', [false, 2]],
	['setHours', [false, 3]],
	['setMinutes', [false, 4]],
	['setSeconds', [false, 5]],
	['setMilliseconds', [false, 6]],
	['setUTCFullYear', [true, 0]],
	['setUTCMonth', [true, 1]],
	['setUTCDate', [true, 2]],
	['setUTCHours', [true, 3]],
	['setUTCMinutes', [true, 4]],
	['setUTCSeconds', [true, 5]],
	['setUTCMilliseconds', [true, 6]],
]);
