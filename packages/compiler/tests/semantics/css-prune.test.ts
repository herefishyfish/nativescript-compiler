import { test } from 'node:test';
import assert from 'node:assert/strict';
import { kitAst, type CssNode, type Stylesheet } from '../../src/css/css.ts';
import { collectDefines } from '../../src/css/defines.ts';

const sheet = (rules: CssNode[]): Stylesheet => ({
	file: '/app/app.css',
	css: '',
	ast: { type: 'stylesheet', stylesheet: { rules } },
});

test('kitAst strips comments, web-only pseudo-elements, and empty rules while keeping valid NativeScript rules', () => {
	const out = JSON.parse(
		kitAst([
			sheet([
				{ type: 'comment', comment: 'Tailwind base' },
				{
					type: 'rule',
					selectors: ['*', '::before', '::after'],
					declarations: [
						{ type: 'comment', comment: 'reset' },
						{ type: 'declaration', property: 'margin-left', value: '0' },
					],
				},
				{
					type: 'rule',
					selectors: ['::backdrop', '::placeholder', '::-webkit-scrollbar'],
					declarations: [{ type: 'declaration', property: 'color', value: 'red' }],
				},
				{
					type: 'rule',
					selectors: ['Button:pressed', 'Label:not(.disabled)'],
					declarations: [{ type: 'declaration', property: 'opacity', value: '0.7' }],
				},
				{
					type: 'rule',
					selectors: ['.empty'],
					declarations: [{ type: 'comment', comment: 'only comment' }],
				},
			]),
		]),
	);
	assert.equal(out.stylesheet.rules.length, 2);
	assert.deepEqual(out.stylesheet.rules[0].selectors, ['*']);
	assert.deepEqual(out.stylesheet.rules[0].declarations, [{ type: 'declaration', property: 'margin-left', value: '0' }]);
	assert.deepEqual(out.stylesheet.rules[1].selectors, ['Button:pressed', 'Label:not(.disabled)']);
});

test('kitAst strips opposite-platform selectors but preserves :not(.ns-android) / :not(.ns-ios) negations', () => {
	const input = [
		sheet([
			{
				type: 'rule',
				selectors: ['.ns-android .card', '.ns-android-35 .card'],
				declarations: [{ type: 'declaration', property: 'elevation', value: '4' }],
			},
			{
				type: 'rule',
				selectors: ['.ns-ios .card', '.ns-visionos .card', '.ns-ios-17 .card'],
				declarations: [{ type: 'declaration', property: 'box-shadow', value: '0 2 4 black' }],
			},
			{
				type: 'rule',
				selectors: [':not(.ns-android) .shared', '.ns-ios .ios-only', '.ns-android .android-only'],
				declarations: [{ type: 'declaration', property: 'padding', value: '8' }],
			},
			{
				type: 'media',
				media: '(prefers-color-scheme: dark)',
				rules: [
					{
						type: 'rule',
						selectors: ['.ns-android .dark-only'],
						declarations: [{ type: 'declaration', property: 'color', value: 'white' }],
					},
				],
			},
		]),
	];

	const ios = JSON.parse(kitAst(input, 'ios'));
	assert.equal(ios.stylesheet.rules.length, 2);
	assert.deepEqual(ios.stylesheet.rules[0].selectors, ['.ns-ios .card', '.ns-visionos .card', '.ns-ios-17 .card']);
	assert.deepEqual(ios.stylesheet.rules[1].selectors, [':not(.ns-android) .shared', '.ns-ios .ios-only']);

	const android = JSON.parse(kitAst(input, 'android'));
	assert.equal(android.stylesheet.rules.length, 3);
	assert.deepEqual(android.stylesheet.rules[0].selectors, ['.ns-android .card', '.ns-android-35 .card']);
	assert.deepEqual(android.stylesheet.rules[1].selectors, [':not(.ns-android) .shared', '.ns-android .android-only']);
	assert.equal(android.stylesheet.rules[2].type, 'media');
});

test('kitAst preserves @keyframes (stripping comments) and rejects @import', () => {
	const out = JSON.parse(
		kitAst([
			sheet([
				{
					type: 'keyframes',
					name: 'pulse',
					keyframes: [
						{ type: 'comment' },
						{ type: 'keyframe', values: ['from'], declarations: [{ type: 'comment' }, { type: 'declaration', property: 'opacity', value: '0' }] },
						{ type: 'keyframe', values: ['to'], declarations: [{ type: 'declaration', property: 'opacity', value: '1' }] },
					],
				},
			]),
		]),
	);
	assert.equal(out.stylesheet.rules.length, 1);
	assert.equal(out.stylesheet.rules[0].keyframes.length, 2);
	assert.deepEqual(out.stylesheet.rules[0].keyframes[0].declarations, [{ type: 'declaration', property: 'opacity', value: '0' }]);

	assert.throws(() => kitAst([sheet([{ type: 'import', import: '"./extra.css"' }])]), /@import/);
});

test('collectDefines preserves Vite/webpack boolean, number, null, undefined, and nested object defines while skipping global aliases', () => {
	const defines = collectDefines({
		__COMMONJS__: false,
		__UI_USE_XML_PARSER__: true,
		__BUILD_NUM__: 42,
		__NULL_FLAG__: null,
		'process.env.TEST_ENV': undefined,
		'process.env.NODE_ENV': '"production"',
		process: 'global.process',
		__CFG__: { feature: true, name: '"demo"' },
	});
	assert.deepEqual(defines, {
		__COMMONJS__: 'false',
		__UI_USE_XML_PARSER__: 'true',
		__BUILD_NUM__: '42',
		__NULL_FLAG__: 'null',
		'process.env.TEST_ENV': 'undefined',
		'process.env.NODE_ENV': '"production"',
		'__CFG__.feature': 'true',
		'__CFG__.name': '"demo"',
	});
});

test('kitAst preserves :is(.ns-ios, .ns-android) and :where(...) when at least one branch matches target platform', () => {
	const input = [
		sheet([
			{
				type: 'rule',
				selectors: [':is(.ns-ios, .ns-android) .btn', ':where(.ns-ios-18, .ns-ios-26) .ios-only', ':is(.ns-android-35, .ns-android) .android-only'],
				declarations: [{ type: 'declaration', property: 'color', value: 'blue' }],
			},
		]),
	];
	const ios = JSON.parse(kitAst(input, 'ios'));
	assert.deepEqual(ios.stylesheet.rules[0].selectors, [':is(.ns-ios, .ns-android) .btn', ':where(.ns-ios-18, .ns-ios-26) .ios-only']);
	const android = JSON.parse(kitAst(input, 'android'));
	assert.deepEqual(android.stylesheet.rules[0].selectors, [':is(.ns-ios, .ns-android) .btn', ':is(.ns-android-35, .ns-android) .android-only']);
});
