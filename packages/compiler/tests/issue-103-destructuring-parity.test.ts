import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Translator } from '../src/kotlin/translator.ts';
import { Translator as SwiftTranslator } from '../src/swift/translator.ts';
import { CoreKotlin } from '../src/kotlin/core-api.ts';
import { AndroidNativeAPI } from '../src/kotlin/native/api.ts';
import { ACC_PUBLIC, type JavaClass } from '../src/kotlin/native/classfiles.ts';
import { KIT_ANDROID, KIT_APPLE_SOURCES } from '../src/driver/paths.ts';
import { createProgram, nodeModules } from '../src/program/program.ts';
import { collectProperties } from '../src/program/properties.ts';

const modulesDir = nodeModules(import.meta.dirname);
const hasKotlinKit = existsSync(join(KIT_ANDROID, 'generated', 'kotlin'));
const hasSwiftKit = existsSync(join(KIT_APPLE_SOURCES, 'Core', 'kit-index.json'));
const skipWithoutKotlinKit = process.env.NS_REQUIRE_KOTLIN_KIT !== '1' && !hasKotlinKit ? 'requires generated kit-android (npm run kit:android)' : false;
const skipWithoutSwiftKit = process.env.NS_REQUIRE_SWIFT_KIT !== '1' && !hasSwiftKit ? 'requires generated kit-apple (npm run kit)' : false;

const iosUiKitDecls = [
	join(modulesDir, '@nativescript/types-ios/lib/ios/objc-x86_64/objc!UIKit.d.ts'),
	join(modulesDir, '@nativescript/types-ios/lib/ios/objc-x86_64/objc!CoreFoundation.d.ts'),
	join(modulesDir, '@nativescript/types-ios/lib/ios/objc-x86_64/objc!CoreGraphics.d.ts'),
];
const hasIosSdk = process.platform === 'darwin' && iosUiKitDecls.every((p) => existsSync(p));

function translateKotlin(
	files: Record<string, string>,
	opts: { withCore?: boolean; native?: (t: Translator) => AndroidNativeAPI } = {},
): string {
	const root = '/virtual-kt-103';
	const virtual = new Map<string, string>();
	const roots: string[] = [];
	for (const [rel, text] of Object.entries(files)) {
		const abs = rel.startsWith('/') ? rel : `${root}/${rel}`;
		virtual.set(abs, text);
		if (!abs.endsWith('.d.ts')) roots.push(abs);
	}
	const decls = [...virtual.keys()].filter((k) => k.endsWith('.d.ts'));
	const prog = createProgram(roots, virtual, 'android', modulesDir, undefined, decls);
	const translator = new Translator(prog.checker, new Map(), prog.files, {
		properties: collectProperties(prog.checker, prog.files),
		core: opts.withCore === false ? undefined : (t) => new CoreKotlin(t),
		native: opts.native,
	});
	const seen = new Set<string>();
	return prog.files
		.filter((sf) => !sf.isDeclarationFile && roots.includes(sf.fileName) && !seen.has(sf.fileName) && (seen.add(sf.fileName), true))
		.map((sf) => translator.module(sf).code)
		.join('\n');
}

function translateSwift(files: Record<string, string>, opts: { extraDecls?: string[] } = {}): string {
	const root = '/virtual-sw-103';
	const virtual = new Map<string, string>();
	const roots: string[] = [];
	for (const [rel, text] of Object.entries(files)) {
		const abs = rel.startsWith('/') ? rel : `${root}/${rel}`;
		virtual.set(abs, text);
		if (!abs.endsWith('.d.ts')) roots.push(abs);
	}
	const decls = [...[...virtual.keys()].filter((k) => k.endsWith('.d.ts')), ...(opts.extraDecls ?? [])];
	const prog = createProgram(roots, virtual, 'ios', modulesDir, undefined, decls);
	const translator = new SwiftTranslator(prog.checker, new Map(), prog.files, {
		properties: collectProperties(prog.checker, prog.files),
	});
	const seen = new Set<string>();
	return prog.files
		.filter((sf) => !sf.isDeclarationFile && roots.includes(sf.fileName) && !seen.has(sf.fileName) && (seen.add(sf.fileName), true))
		.map((sf) => translator.module(sf).code)
		.join('\n');
}

test('#103: destructuring String.length and tuple.length matches normal property reads (Swift & Kotlin)', () => {
	const files = {
		'len.ts': `
export function measure(s: string, pair: [number, string]): number {
  const { length: slen } = s;
  const { length: plen } = pair;
  return slen + plen;
}
`,
	};
	const sw = translateSwift(files);
	assert.ok(sw.includes('Double(__d_1.utf16.count)'), `expected Double(__d_1.utf16.count) in Swift:\n${sw}`);
	assert.ok(sw.includes('let plen: Double = Double(2)'), `expected Double(2) for tuple length in Swift:\n${sw}`);
	assert.ok(!sw.includes('__d_1.length'), `must not emit .length on String in Swift:\n${sw}`);

	const kt = translateKotlin(files, { withCore: false });
	assert.ok(kt.includes('__d_1.length.toDouble()'), `expected __d_1.length.toDouble() in Kotlin:\n${kt}`);
	assert.ok(kt.includes('val plen: Double = 2.0'), `expected 2.0 for Pair length in Kotlin:\n${kt}`);
});

test('#103: destructuring native Apple CGPoint/CGSize structs and UIView ObjC properties routes through NativeAPI (Swift)', { skip: !hasIosSdk ? 'requires macOS iOS SDK and @nativescript/types-ios' : false }, () => {
	const sw = translateSwift(
		{
			'native-destruct.ts': `
export function readNative(pt: CGPoint, sz: CGSize, view: UIView): number {
  const { x, y } = pt;
  const { width, height } = sz;
  const { hidden, alpha } = view;
  return x + y + width + height + (hidden ? 0 : alpha);
}
`,
		},
		{ extraDecls: iosUiKitDecls },
	);
	assert.ok(sw.includes('let x: Double = Double(__d_1.x)'), `expected Double(__d_1.x) for CGPoint.x:\n${sw}`);
	assert.ok(sw.includes('let y: Double = Double(__d_1.y)'), `expected Double(__d_1.y) for CGPoint.y:\n${sw}`);
	assert.ok(sw.includes('let width: Double = Double(__d_2.width)'), `expected Double(__d_2.width) for CGSize.width:\n${sw}`);
	assert.ok(sw.includes('let hidden: Bool = __d_3.isHidden'), `expected ObjC renamed __d_3.isHidden for UIView.hidden:\n${sw}`);
	assert.ok(sw.includes('let alpha: Double = Double(__d_3.alpha)'), `expected Double(__d_3.alpha) for UIView.alpha:\n${sw}`);
});

test('#103: destructuring Core View platform members (ios/android/nativeView) routes through Core API (Kotlin)', { skip: skipWithoutKotlinKit }, () => {
	const kt = translateKotlin({
		'view-destruct.ts': `
import { View } from '@nativescript/core';

export function inspect(view: View) {
  const { ios, nativeView } = view;
  return ios ?? nativeView;
}
`,
	});
	assert.ok(kt.includes('val ios: Any? = null'), `expected null for destructured view.ios on Android:\n${kt}`);
	assert.ok(kt.includes('val nativeView: Any? = __d_1.nativeView'), `expected __d_1.nativeView on Android:\n${kt}`);
});

test('#103: destructuring EventData custom properties and narrowed object routes through EventData rules (Kotlin & Swift)', { skip: skipWithoutKotlinKit }, () => {
	const files = {
		'event-destruct.ts': `
import type { EventData, View } from '@nativescript/core';

interface CustomEvent extends EventData {
  action: string;
  object: View;
}

export function handle(ev: CustomEvent, fallback: EventData) {
  const { action = 'up', object } = ev;
  const { eventName } = fallback;
  return action + eventName + String(object != null);
}
`,
	};
	const kt = translateKotlin(files);
	assert.ok(kt.includes('__d_1.jsGet("action")') || kt.includes('jsGet(__d_1, "action")'), `expected dynamic read for custom EventData key on Kotlin:\n${kt}`);
	assert.ok(kt.includes('?: "up"'), `expected default value preserved when destructuring EventData key on Kotlin:\n${kt}`);
	assert.ok(!kt.includes('__d_1.action'), `must not emit direct __d_1.action on Kotlin EventData:\n${kt}`);
});

test('#103: destructuring EventData custom properties with defaults & narrowed object (Swift)', { skip: skipWithoutSwiftKit }, () => {
	const sw = translateSwift({
		'event-destruct.ts': `
import type { EventData, View } from '@nativescript/core';

interface CustomEvent extends EventData {
  action: string;
  object: View;
}

export function handle(ev: CustomEvent) {
  const { action = 'up', object } = ev;
  return action + String(object != null);
}
`,
	});
	assert.ok(sw.includes('__d_1[jsKey: "action"]'), `expected dynamic read for custom EventData key on Swift:\n${sw}`);
	assert.ok(sw.includes('?? "up"'), `expected default value preserved on Swift:\n${sw}`);
	assert.ok(sw.includes('(__d_1.object as! View)'), `expected narrowed EventData.object cast to View on Swift:\n${sw}`);
});

test('#103: destructuring Java @Nullable CharSequence and primitive fields widens via AndroidNativeAPI (Kotlin)', () => {
	const classes = new Map<string, JavaClass>();
	classes.set('android/widget/Demo', {
		name: 'android/widget/Demo',
		superName: 'java/lang/Object',
		interfaces: [],
		access: ACC_PUBLIC,
		fields: [
			{ owner: 'android/widget/Demo', name: 'count', descriptor: 'I', access: ACC_PUBLIC },
			{ owner: 'android/widget/Demo', name: 'label', descriptor: 'Ljava/lang/CharSequence;', access: ACC_PUBLIC, nullable: true },
		],
		methods: [],
	});
	classes.set('java/lang/Object', { name: 'java/lang/Object', superName: null, interfaces: [], access: ACC_PUBLIC, fields: [], methods: [] });
	const fakeCp = {
		get: (n: string) => classes.get(n),
		supertypes: (n: string) => {
			const out: JavaClass[] = [];
			for (let cur = classes.get(n); cur; cur = cur.superName ? classes.get(cur.superName) : undefined) out.push(cur);
			return out;
		},
		distance: (a: string, b: string) => (a === b ? 0 : null),
	};
	const kt = translateKotlin(
		{
			'/virtual-kt-103/node_modules/@nativescript/types-android/lib/android/android-platform-35.d.ts': `
declare namespace android { namespace widget { class Demo { count: number; label: string; } } }
`,
			'demo.ts': `
export function read(d: android.widget.Demo): string {
  const { count, label } = d;
  return label + String(count);
}
`,
		},
		{ withCore: false, native: (t) => new AndroidNativeAPI(t, fakeCp as any) },
	);
	assert.ok(kt.includes('val count: Double = __d_1.count.toDouble()'), `expected count.toDouble():\n${kt}`);
	assert.ok(kt.includes('(__d_1.label?.toString() ?: "")'), `expected null-safe CharSequence widening:\n${kt}`);
});
