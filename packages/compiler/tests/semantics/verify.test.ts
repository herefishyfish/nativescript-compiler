// Unit tests for ns compile verify: PNG round-trip, perceptual diff, region clustering, heatmaps, launch/TTI telemetry, and auto-diagnostics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Verification } from '../../src/api/verification.ts';
import { analyzeBlankScreen, compareAndRenderDiff, comparePng, decodePng, encodePng } from '../../src/tools/verify-image.ts';
import { comparePerformance, diagnoseVerifyResults, diffRuntimeFaults, formatVerifySummary, median, parseRuntimeFaults, parseStartupLogs, writeOptimizeProfile, type ShotReport } from '../../src/tools/verify-diagnostics.ts';
import { diffLayoutTrees, discoverExploreTargets, findNodeByLabel, normalizeAccessibilityString, normalizeLayoutNode, parseAndroidUiAutomatorXml } from '../../src/tools/verify-layout.ts';
import { parsePrimaryDisplayId, selectPreferredIosSimulator } from '../../src/tools/verify.ts';
import { buildRouteSweepScreens, discoverProjectRoutes, evaluateRouteCoverage } from '../../src/verification/routes.ts';
import { loadDeferInits } from '../../src/driver/compile.ts';

function solidImage(w: number, h: number, r: number, g: number, b: number): Uint8Array {
	const buf = new Uint8Array(w * h * 4);
	for (let i = 0; i < w * h; i++) {
		buf[i * 4] = r;
		buf[i * 4 + 1] = g;
		buf[i * 4 + 2] = b;
		buf[i * 4 + 3] = 255;
	}
	return buf;
}

function paintRect(rgba: Uint8Array, w: number, x0: number, y0: number, rw: number, rh: number, r: number, g: number, b: number): void {
	for (let y = y0; y < y0 + rh; y++) {
		for (let x = x0; x < x0 + rw; x++) {
			const k = (y * w + x) * 4;
			rgba[k] = r;
			rgba[k + 1] = g;
			rgba[k + 2] = b;
			rgba[k + 3] = 255;
		}
	}
}

test('encodePng and decodePng round-trip RGBA images losslessly', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ns-verify-png-'));
	try {
		const w = 40,
			h = 30;
		const src = solidImage(w, h, 20, 40, 80);
		paintRect(src, w, 5, 6, 10, 8, 220, 120, 30);
		const file = join(dir, 'sample.png');
		writeFileSync(file, encodePng(w, h, src));
		const dec = decodePng(file);
		assert.equal(dec.width, w);
		assert.equal(dec.height, h);
		assert.deepEqual(dec.rgba, src);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('comparePng respects channelTolerance and clusters separated card mismatches into distinct regions', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ns-verify-diff-'));
	try {
		const w = 120,
			h = 200;
		const js = solidImage(w, h, 245, 245, 245);
		const compiled = solidImage(w, h, 245, 245, 245);

		// Subpixel anti-aliasing jitter (delta = 2) ignored when channelTolerance = 2.
		paintRect(compiled, w, 5, 5, 10, 10, 243, 245, 247);
		// Two distinct card spacing mismatches separated vertically.
		paintRect(compiled, w, 12, 30, 80, 20, 30, 60, 200);
		paintRect(compiled, w, 12, 120, 60, 15, 200, 40, 40);

		const jsFile = join(dir, 'js.png');
		const compFile = join(dir, 'compiled.png');
		const diffFile = join(dir, 'diff.png');
		const compareFile = join(dir, 'compare.png');
		writeFileSync(jsFile, encodePng(w, h, js));
		writeFileSync(compFile, encodePng(w, h, compiled));

		const strict = comparePng(jsFile, compFile, { channelTolerance: 0, ignoreBottomFraction: 0 });
		assert.equal(strict.differ, 10 * 10 + 80 * 20 + 60 * 15);

		const rendered = compareAndRenderDiff(jsFile, compFile, diffFile, compareFile, { channelTolerance: 2, ignoreBottomFraction: 0 });
		assert.equal(rendered.differ, 80 * 20 + 60 * 15);
		assert.equal(rendered.regions.length, 2);
		assert.equal(rendered.regions[0].x, 12);
		assert.equal(rendered.regions[0].y, 30);
		assert.equal(rendered.regions[0].width, 80);
		assert.equal(rendered.regions[0].height, 20);
		assert.equal(rendered.regions[1].x, 12);
		assert.equal(rendered.regions[1].y, 120);
		assert.equal(rendered.regions[1].width, 60);
		assert.equal(rendered.regions[1].height, 15);

		assert.ok(existsSync(diffFile));
		assert.ok(existsSync(compareFile));
		const decDiff = decodePng(diffFile);
		assert.equal(decDiff.width, w);
		assert.equal(decDiff.height, h);
		const decCompare = decodePng(compareFile);
		assert.equal(decCompare.width, w * 3 + 16);
		assert.equal(decCompare.height, h);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('parseStartupLogs extracts iOS and Android NS_VERIFY_STARTUP and NS_VERIFY_FIRST_FRAME payloads', () => {
	const log = `
12-05 16:00:01.100 1234 1234 I NSVerify: NS_VERIFY_STARTUP {"coreInitMs":42.5,"appInitMs":185.25,"extractMs":12.0,"totalPreRunMs":240.0,"initCount":140,"slowInits":[{"name":"node_modules/@nativescript/rive/index.android.ts","ms":78.4},{"name":"src/app/services/session-storage.service.ts","ms":34.2}]}
12-05 16:00:01.420 1234 1234 I NSVerify: NS_VERIFY_FIRST_FRAME {"ms":310.5}
`;
	const parsed = parseStartupLogs(log);
	assert.ok(parsed);
	assert.equal(parsed.coreInitMs, 42.5);
	assert.equal(parsed.appInitMs, 185.25);
	assert.equal(parsed.extractMs, 12.0);
	assert.equal(parsed.initCount, 140);
	assert.equal(parsed.firstFrameMs, 310.5);
	assert.equal(parsed.slowInits.length, 2);
	assert.equal(parsed.slowInits[0].name, 'node_modules/@nativescript/rive/index.android.ts');

	// Separate NS_VERIFY_SLOW_INIT lines (avoids iOS OSLog 1024-byte truncation)
	const splitLog = `
2026-12-05 19:00:01.000 Df app[1:1] NS_VERIFY_STARTUP {"coreInitMs":84.5,"appInitMs":710.2,"extractMs":0,"totalPreRunMs":1391.9,"initCount":458}
2026-12-05 19:00:01.001 Df app[1:1] NS_VERIFY_SLOW_INIT {"name":"src/a.ts","ms":12.4}
2026-12-05 19:00:01.002 Df app[1:1] NS_VERIFY_SLOW_INIT {"name":"src/main.ts","ms":594.1}
2026-12-05 19:00:01.003 Df app[1:1] NS_VERIFY_FIRST_FRAME {"ms":1391.9}
`;
	const splitParsed = parseStartupLogs(splitLog);
	assert.ok(splitParsed);
	assert.equal(splitParsed.initCount, 458);
	assert.equal(splitParsed.slowInits.length, 2);
	assert.equal(splitParsed.slowInits[0].name, 'src/main.ts');
	assert.equal(splitParsed.slowInits[0].ms, 594.1);

	// Truncated single-line OSLog fallback recovery
	const truncLog = `2026-12-05 19:00:20.465 Df app[1:1] NS_VERIFY_STARTUP {"coreInitMs":101.27,"appInitMs":792.86,"extractMs":0,"totalPreRunMs":1591.50,"initCount":458,"slowInits":[{"name":"src/main.ts","ms":672.15},{"name":"pkg/trunc<…>`;
	const truncParsed = parseStartupLogs(truncLog);
	assert.ok(truncParsed);
	assert.equal(truncParsed.coreInitMs, 101.27);
	assert.equal(truncParsed.slowInits.length, 1);
	assert.equal(truncParsed.slowInits[0].name, 'src/main.ts');
});

test('comparePerformance detects budgets and regressions and diagnoseVerifyResults classifies auto-fix vs user advisories', () => {
	assert.equal(median([900, 1200, 1000]), 1000);
	assert.equal(median([800, 1000]), 900);

	const js = { coldLaunchMs: 800, ttiMs: 1400, runs: [{ coldLaunchMs: 800, ttiMs: 1400 }] };
	const compiled = {
		coldLaunchMs: 1450,
		ttiMs: 2600,
		runs: [{ coldLaunchMs: 1450, ttiMs: 2600 }],
		startup: {
			coreInitMs: 190,
			appInitMs: 420,
			extractMs: 180,
			totalPreRunMs: 790,
			initCount: 150,
			firstFrameMs: 840,
			slowInits: [
				{ name: 'app/main.ts', ms: 65 },
				{ name: '@nativescript/rive@1.0.0 index.ios.ts', ms: 92 },
				{ name: 'src/services/session-storage.service.ts', ms: 48 },
			],
		},
	};
	const perf = comparePerformance(js, compiled, { maxLaunchMs: 1200, maxTtiMs: 2000 });
	assert.equal(perf.regressed, true);
	assert.ok(perf.reasons.length >= 2);

	const shots: ShotReport[] = [
		{
			screen: 'home',
			shot: 'cards',
			width: 1170,
			height: 2532,
			differ: 12000,
			diffPercent: 0.41,
			maxChannelDelta: 210,
			bbox: [32, 400, 1138, 1200],
			regions: [
				{ x: 32, y: 400, width: 1106, height: 180, pixels: 7000, percent: 0.24 },
				{ x: 32, y: 980, width: 1106, height: 180, pixels: 5000, percent: 0.17 },
			],
			diffImage: '/tmp/diff-home-cards.png',
			compareImage: '/tmp/compare-home-cards.png',
		},
	];

	const diags = diagnoseVerifyResults(perf, shots);
	const autoFixes = diags.filter((d) => d.kind === 'compiler-auto');
	assert.equal(autoFixes.length, 1);
	assert.equal(autoFixes[0].deferCandidate, '@nativescript/rive@1.0.0 index.ios.ts');
	assert.ok(!autoFixes.some((d) => d.deferCandidate === 'app/main.ts'), 'boot-critical entry must never be auto-deferred');
	assert.ok(diags.some((d) => d.kind === 'user-advisory' && d.file === 'src/services/session-storage.service.ts'));
	assert.ok(diags.some((d) => d.kind === 'compiler-config' && d.title.includes('Localized layout/style mismatch')));

	const summary = formatVerifySummary({ platform: 'ios', shots, crashes: [], performance: perf, diagnostics: diags }, '/tmp/out');
	assert.match(summary, /Cold Launch : JS 800ms \| Compiled 1450ms/);
	assert.match(summary, /\[AUTO-FIX\]/);
	assert.match(summary, /\[ADVISORY\]/);
});

test('writeOptimizeProfile writes and merges ns-compiled.profile.json cleanly', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ns-verify-profile-'));
	try {
		const first = writeOptimizeProfile(dir, 'ios', ['@nativescript/rive']);
		assert.equal(first.previous, null);
		const second = writeOptimizeProfile(dir, 'ios', ['@nativescript/rive', 'nativescript-klaviyo']);
		assert.ok(second.previous !== null);
		const parsed = JSON.parse(readFileSync(second.path, 'utf8'));
		assert.deepEqual(parsed.ios.deferInits, ['@nativescript/rive', 'nativescript-klaviyo']);

		// loadDeferInits merges explicit + nativescript.config.ts + platform-scoped ns-compiled.profile.json.
		writeFileSync(join(dir, 'nativescript.config.ts'), `export default { release: { deferInits: ['analytics-sdk'] } };\n`);
		assert.deepEqual(loadDeferInits(dir, 'ios', ['extra-mod']).sort(), ['@nativescript/rive', 'analytics-sdk', 'extra-mod', 'nativescript-klaviyo']);
		assert.deepEqual(loadDeferInits(dir, 'android').sort(), ['analytics-sdk']);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('parseAndroidUiAutomatorXml extracts class, label, resource-id, and bounds', () => {
	const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" bounds="[0,0][1080,2400]">
    <node index="0" text="Good morning &amp; welcome" resource-id="com.app:id/hero_title" class="android.widget.TextView" content-desc="" bounds="[48,220][1032,310]" />
    <node index="1" text="" resource-id="" class="android.widget.Button" content-desc="Continue" bounds="[48,2100][1032,2240]" />
  </node>
</hierarchy>`;
	const tree = parseAndroidUiAutomatorXml(xml);
	assert.equal(tree.type, 'FrameLayout');
	assert.deepEqual(tree.frame, { x: 0, y: 0, width: 1080, height: 2400 });
	assert.equal(tree.children.length, 2);
	assert.equal(tree.children[0].type, 'TextView');
	assert.equal(tree.children[0].label, 'Good morning & welcome');
	assert.equal(tree.children[0].identifier, 'hero_title');
	assert.deepEqual(tree.children[0].frame, { x: 48, y: 220, width: 984, height: 90 });
	assert.equal(tree.children[1].type, 'Button');
	assert.equal(tree.children[1].label, 'Continue');
});

test('diffLayoutTrees detects shifts, resizes, missing/extra nodes and ignores status bar', () => {
	const jsTree = normalizeLayoutNode({
		type: 'Application',
		frame: { x: 0, y: 0, width: 393, height: 852 },
		children: [
			{ type: 'StatusBar', frame: { x: 0, y: 0, width: 393, height: 54 }, children: [{ type: 'StaticText', label: '9:41', frame: { x: 20, y: 14, width: 40, height: 20 } }] },
			{ type: 'StaticText', label: 'Today', frame: { x: 16, y: 100, width: 120, height: 32 } },
			{ type: 'StaticText', label: 'Card Body', frame: { x: 16, y: 160, width: 361, height: 80 } },
			{ type: 'Button', label: 'Start', frame: { x: 16, y: 740, width: 361, height: 52 } },
		],
	});
	const compTree = normalizeLayoutNode({
		type: 'Application',
		frame: { x: 0, y: 0, width: 393, height: 852 },
		children: [
			{ type: 'StatusBar', frame: { x: 0, y: 0, width: 393, height: 54 }, children: [{ type: 'StaticText', label: '9:42', frame: { x: 22, y: 14, width: 40, height: 20 } }] },
			{ type: 'StaticText', label: 'Today', frame: { x: 16, y: 100, width: 120, height: 32 } },
			{ type: 'StaticText', label: 'Card Body', frame: { x: 16, y: 174, width: 361, height: 96 } },
			{ type: 'StaticText', label: 'Unexpected Badge', frame: { x: 300, y: 104, width: 60, height: 20 } },
		],
	});

	const diff = diffLayoutTrees(jsTree, compTree, { positionTolerance: 2, sizeTolerance: 2, ignoreTopPx: 54 });
	assert.equal(diff.matched, 2);
	assert.equal(diff.shifted, 1);
	assert.equal(diff.resized, 1);
	assert.equal(diff.missing, 1);
	assert.equal(diff.extra, 1);
	assert.equal(diff.maxShift, 14);
	assert.equal(diff.maxResize, 16);
	assert.ok(diff.deltas.some((d) => d.kind === 'missing' && d.label === 'Start'));
	assert.ok(diff.deltas.some((d) => d.kind === 'extra' && d.label === 'Unexpected Badge'));
	assert.ok(diff.deltas.some((d) => d.label === 'Card Body' && d.dy === 14 && d.dh === 16));

	const shot: ShotReport = {
		screen: 'today',
		shot: 'cards',
		width: 1179,
		height: 2556,
		differ: 500,
		diffPercent: 0.02,
		maxChannelDelta: 120,
		bbox: [48, 480, 1131, 810],
		regions: [{ x: 48, y: 480, width: 1083, height: 330, pixels: 500, percent: 0.02 }],
		layout: diff,
	};
	const diags = diagnoseVerifyResults(undefined, [shot]);
	assert.ok(diags.some((d) => d.title.includes('Native layout-tree delta on today/cards')));
	const summary = formatVerifySummary({ platform: 'ios', shots: [shot], crashes: [], diagnostics: diags }, '/tmp/out');
	assert.match(summary, /layout: 2\/3 matched, shifted=1 \(max 14pt\), resized=1 \(max 16pt\), missing=1, extra=1/);
	assert.match(summary, /Card Body/);
});

test('analyzeBlankScreen flags solid white/black screens and accepts screens with real UI', () => {
	const w = 120,
		h = 200;
	const white = { width: w, height: h, rgba: solidImage(w, h, 255, 255, 255) };
	const blankRes = analyzeBlankScreen(white);
	assert.equal(blankRes.isBlank, true);
	assert.ok(blankRes.uniformPercent >= 99);

	const uiRgba = solidImage(w, h, 255, 255, 255);
	paintRect(uiRgba, w, 10, 30, 100, 60, 20, 150, 130);
	paintRect(uiRgba, w, 10, 110, 100, 50, 240, 180, 40);
	const uiRes = analyzeBlankScreen({ width: w, height: h, rgba: uiRgba });
	assert.equal(uiRes.isBlank, false);
	assert.ok(uiRes.uniformPercent < 80);
});

test('parseRuntimeFaults, diffRuntimeFaults, and diagnoseVerifyResults surface SwiftUI faults, blank screens, and stuck transitions', () => {
	const jsLog = `2026-12-06 10:00:00.000 Df app[1:1] normal boot log`;
	const compLog = [
		`2026-12-06 10:04:07.352 F app[1:1] [com.apple.runtime-issues:SwiftUI] Accessing State<Array<Particle>>'s value without being installed on a View. This will create a new Array<Particle> instance each time.`,
		`2026-12-06 10:04:07.368 F app[1:1] [com.apple.runtime-issues:SwiftUI] Accessing State<Array<Particle>>'s value without being installed on a View. This will create a new Array<Particle> instance each time.`,
		`2026-12-06 10:04:08.001 E app[1:1] TypeError: Cannot read properties of undefined (reading 'id')`,
	].join('\n');

	const jsFaults = parseRuntimeFaults(jsLog, 'insights');
	const compFaults = parseRuntimeFaults(compLog, 'insights');
	assert.equal(jsFaults.length, 0);
	assert.equal(compFaults.length, 2);
	assert.equal(compFaults[0].category, 'swiftui');
	assert.equal(compFaults[0].count, 2);
	assert.equal(compFaults[1].category, 'js-error');

	const diffed = diffRuntimeFaults(jsFaults, compFaults);
	assert.equal(diffed.length, 2);

	const blankShot: ShotReport = {
		screen: 'library',
		shot: 'collection',
		width: 400,
		height: 850,
		differ: 200000,
		diffPercent: 60,
		maxChannelDelta: 240,
		bbox: [0, 50, 400, 800],
		regions: [{ x: 0, y: 50, width: 400, height: 750, pixels: 200000, percent: 60 }],
		blankScreen: { jsUniformPct: 42, compiledUniformPct: 99.5, compiledBlank: true, layoutCollapsed: true },
	};
	const stuck = [{ screen: 'insights', fromShot: 'open', toShot: 'closed', action: 'tap(374, 90)', jsChangePct: 48.2, compiledChangePct: 0.1 }];
	const diags = diagnoseVerifyResults(undefined, [blankShot], diffed, stuck);
	assert.ok(diags.some((d) => d.kind === 'bug' && d.title.includes('Blank/uniform screen')));
	assert.ok(diags.some((d) => d.kind === 'bug' && d.title.includes('Unresponsive interaction / stuck screen')));
	assert.ok(diags.some((d) => d.kind === 'bug' && d.detail.includes('SWIFT_REFLECTION_METADATA_LEVEL')));

	const summary = formatVerifySummary({ platform: 'ios', shots: [blankShot], crashes: [], runtimeFaults: diffed, stuckTransitions: stuck, diagnostics: diags }, '/tmp/out');
	assert.match(summary, /\[STUCK\] insights/);
	assert.match(summary, /\[SWIFTUI\] insights \(x2\)/);
	assert.match(summary, /\[BUG\]\[HIGH\]/);
});

test('findNodeByLabel and discoverExploreTargets locate safe controls and skip destructive buttons', () => {
	const tree = normalizeLayoutNode({
		type: 'Application',
		frame: { x: 0, y: 0, width: 400, height: 860 },
		children: [
			{ type: 'Button', label: 'Week', frame: { x: 140, y: 120, width: 80, height: 36 } },
			{ type: 'Button', label: 'Month', frame: { x: 240, y: 120, width: 80, height: 36 } },
			{ type: 'StaticText', label: 'Featured Collection', frame: { x: 20, y: 320, width: 160, height: 40 } },
			{ type: 'Other', label: 'Horizontal scroll bar, 1 page', frame: { x: 100, y: 760, width: 200, height: 30 } },
			{ type: 'Button', label: 'Log Out', frame: { x: 20, y: 700, width: 140, height: 44 } },
		],
	});
	const hit = findNodeByLabel(tree, 'featured collection');
	assert.ok(hit);
	assert.equal(hit.x, 100);
	assert.equal(hit.y, 340);

	const targets = discoverExploreTargets(tree, { maxTargets: 4 });
	assert.ok(targets.some((t) => t.label === 'Week'));
	assert.ok(targets.some((t) => t.label === 'Month'));
	assert.ok(targets.some((t) => t.label === 'Featured Collection'));
	assert.ok(!targets.some((t) => t.label === 'Log Out'), 'unsafe destructive labels must be excluded from auto-explore');
	assert.ok(!targets.some((t) => t.label.includes('scroll bar')), 'system scroll bar indicators must be excluded from auto-explore');
});

test('selectPreferredIosSimulator prefers single-display iPhone over iPhone Duo and parsePrimaryDisplayId selects primary display', () => {
	const runtimes = [
		{
			platform: 'iOS',
			version: '27.2',
			isAvailable: true,
			identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2-standard',
			supportedDeviceTypes: [
				{ productFamily: 'iPhone', name: 'iPhone 18', identifier: 'iphone-18' },
				{ productFamily: 'iPhone', name: 'iPhone 18 Pro', identifier: 'iphone-18-pro' },
			],
		},
		{
			platform: 'iOS',
			version: '27.2',
			isAvailable: true,
			identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-2-duo',
			supportedDeviceTypes: [{ productFamily: 'iPhone', name: 'iPhone Duo', identifier: 'iphone-duo' }],
		},
	];
	const chosen = selectPreferredIosSimulator(runtimes);
	assert.ok(chosen);
	assert.equal(chosen.phone.name, 'iPhone 18 Pro');
	assert.equal(chosen.runtime.identifier, 'com.apple.CoreSimulator.SimRuntime.iOS-27-2-standard');

	// Fallback when only a Duo runtime exists
	const duoOnly = selectPreferredIosSimulator([runtimes[1]]);
	assert.ok(duoOnly);
	assert.equal(duoOnly.phone.name, 'iPhone Duo');

	const err = `Cannot choose between 2 displays. Specify one with --display:\n    --display=3  LCD-1 (primary-1) 2007x2853\n    --display=1  LCD (primary) 1398x2034\nInvalid argument`;
	assert.equal(parsePrimaryDisplayId(err), '1');
});

test('normalizeLayoutNode strips ephemeral Simulator container/device UUIDs so identical asset images have 0 a11y mismatches', () => {
	const jsTree = normalizeLayoutNode({
		type: 'Application',
		frame: { x: 0, y: 0, width: 402, height: 874 },
		children: [
			{
				type: 'Image',
				identifier: '/Users/dev/Library/Developer/CoreSimulator/Devices/3720AED7-9AFC-4E6F-84CD-00986262FFEC/data/Containers/Bundle/Application/7E62FD7F-8A1F-49DB-8C92-3DAB185B3EA9/app.app/app/assets/logo.png',
				frame: { x: 24, y: 120, width: 120, height: 48 },
			},
		],
	});
	const compTree = normalizeLayoutNode({
		type: 'Application',
		frame: { x: 0, y: 0, width: 402, height: 874 },
		children: [
			{
				type: 'Image',
				identifier: '/Users/dev/Library/Developer/CoreSimulator/Devices/AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE/data/Containers/Bundle/Application/FEE0DC33-0D7F-4C29-B8CE-7D747BA4F4C4/app.app/app/assets/logo.png',
				frame: { x: 24, y: 120, width: 120, height: 48 },
			},
		],
	});
	assert.ok(jsTree.children[0].identifier?.includes('/Containers/Bundle/Application/<UUID>/'));
	assert.ok(jsTree.children[0].identifier?.includes('/CoreSimulator/Devices/<DEVICE>/'));
	assert.equal(normalizeAccessibilityString('plain-id'), 'plain-id');
	const diff = diffLayoutTrees(jsTree, compTree);
	assert.equal(diff.missing, 0);
	assert.equal(diff.extra, 0);
	assert.equal(diff.a11yMismatches, 0);
});

test('discoverExploreTargets discovers icon-only TabBar buttons below standard bottom chrome margin', () => {
	const tree = normalizeLayoutNode({
		type: 'Application',
		frame: { x: 0, y: 0, width: 402, height: 874 },
		children: [
			{
				type: 'TabBar',
				frame: { x: 20, y: 790, width: 362, height: 64 },
				children: [
					{ type: 'Button', frame: { x: 30, y: 800, width: 80, height: 50 } },
					{ type: 'Button', frame: { x: 120, y: 800, width: 80, height: 50 } },
					{ type: 'Button', label: 'Library', frame: { x: 210, y: 800, width: 80, height: 50 } },
				],
			},
		],
	});
	const targets = discoverExploreTargets(tree, { maxTargets: 4 });
	assert.equal(targets.length, 3);
	assert.equal(targets[0].type, 'TabBarItem');
	assert.equal(targets[0].label, 'tab_0');
	assert.equal(targets[1].label, 'tab_1');
	assert.equal(targets[2].label, 'Library');
});

test('parseRuntimeFaults captures Angular Global Error Handler faults', () => {
	const faults = parseRuntimeFaults('Global Error Handler:  undefined is not a function\nGlobal Error Handler:  Cannot convert undefined or null to object', 'today');
	assert.equal(faults.length, 2);
	assert.equal(faults[0].category, 'js-error');
	assert.match(faults[0].message, /undefined is not a function/);
});

test('discoverProjectRoutes, buildRouteSweepScreens, evaluateRouteCoverage, and Verification.handleRouteUrl cover Angular routes with outlets, guards, enums, and lazy loadChildren', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ns-verify-routes-'));
	try {
		mkdirSync(join(dir, 'src', 'app', 'talk'), { recursive: true });
		mkdirSync(join(dir, 'src', 'app', 'survey'), { recursive: true });
		writeFileSync(join(dir, 'nativescript.config.ts'), `export default { appPath: 'src' };\n`);
		writeFileSync(
			join(dir, 'src', 'app', 'survey', 'survey.enum.ts'),
			`export enum SurveyStep { Q1 = 'q1', Q2 = 'q2' }\n`,
		);
		writeFileSync(
			join(dir, 'src', 'app', 'survey', 'survey.routes.ts'),
			`import { SurveyStep } from './survey.enum';
			export const surveyRoutes = [
				{ path: '', redirectTo: SurveyStep.Q1, pathMatch: 'full' },
				{ path: SurveyStep.Q1, loadComponent: () => import('./q1').then(m => m.Q1Component) },
				{ path: \`\${SurveyStep.Q2}/detail\`, loadComponent: () => import('./q2').then(m => m.Q2Component) },
			];\n`,
		);
		writeFileSync(
			join(dir, 'src', 'app', 'talk', 'talk.routes.ts'),
			`export const talkRoutes = [
				{ path: '', component: TalkShell, children: [
					{ path: 'today', outlet: 'todayTab', component: TodayComponent },
					{ path: 'chat/:id', outlet: 'chatTab', component: ChatComponent },
				] }
			];\n`,
		);
		writeFileSync(
			join(dir, 'src', 'app', 'app.routes.ts'),
			`import { talkRoutes } from './talk/talk.routes';
			export const routes = [
				{ path: 'login', loadComponent: () => import('./login').then(m => m.LoginComponent) },
				{ path: 'survey', loadChildren: () => import('~/app/survey/survey.routes').then(m => m.surveyRoutes) },
				{ path: 'talk', children: talkRoutes, canActivate: [AuthGuard] },
				{ path: 'account', redirectTo: 'login', pathMatch: 'full' },
			];\n`,
		);

		const manifest = discoverProjectRoutes(dir);
		assert.equal(manifest.framework, 'angular');
		assert.equal(manifest.redirects.length, 2);
		assert.deepEqual(
			manifest.routes.map((r) => ({ url: r.url, guarded: r.guarded, param: r.parameterized, comp: r.component })),
			[
				{ url: '/login', guarded: false, param: false, comp: 'LoginComponent' },
				{ url: '/survey/q1', guarded: false, param: false, comp: 'Q1Component' },
				{ url: '/survey/q2/detail', guarded: false, param: false, comp: 'Q2Component' },
				{ url: '/talk/(todayTab:today)', guarded: true, param: false, comp: 'TodayComponent' },
				{ url: '/talk/(chatTab:chat/:id)', guarded: true, param: true, comp: 'ChatComponent' },
			],
		);

		const unguardedSweep = buildRouteSweepScreens(manifest, { selection: 'unguarded' });
		assert.equal(unguardedSweep.length, 1);
		assert.equal(unguardedSweep[0].name, 'routes_unguarded');
		assert.deepEqual(
			unguardedSweep[0].steps.filter(([op]) => op === 'navigate'),
			[
				['navigate', '/login'],
				['navigate', '/survey/q1'],
				['navigate', '/survey/q2/detail'],
			],
		);

		const allWithParams = buildRouteSweepScreens(manifest, { selection: 'all', routeParams: { id: '42' } });
		assert.equal(allWithParams[0].steps.filter(([op]) => op === 'navigate').length, 5);

		const coverage = evaluateRouteCoverage(manifest, unguardedSweep, [
			{
				protocolVersion: 1,
				build: 'js',
				events: [{ seq: 1, channel: 'navigation', action: 'verify-route', target: '/talk/(chatTab:chat/42)' }],
				parseErrors: [],
			},
		]);
		assert.equal(coverage.totalRoutes, 5);
		assert.equal(coverage.coveredCount, 4);
		assert.equal(coverage.unguardedCovered, 3);
		assert.equal(coverage.guardedCovered, 1);
		assert.equal(coverage.uncovered.length, 1);
		assert.equal(coverage.uncovered[0].url, '/talk/(todayTab:today)');

		const summary = formatVerifySummary({ platform: 'ios', shots: [], crashes: [], diagnostics: [], routeCoverage: coverage }, dir);
		assert.match(summary, /Route Coverage \(angular\): 4\/5 \(80%\)/);
		assert.match(summary, /\/talk\/\(todayTab:today\) \[guarded\]/);

		// Verification.handleRouteUrl dispatches deep links and emits a navigation trace event
		const emitted: string[] = [];
		const navigated: string[] = [];
		Verification.reset();
		Verification.setEnabled(true);
		Verification.setSink((line) => emitted.push(line));
		try {
			assert.equal(Verification.handleRouteUrl('https://example.com/other', (p) => navigated.push(p)), false);
			assert.equal(Verification.handleRouteUrl('ns-verify://route/talk/(todayTab:today)', (p) => navigated.push(p)), true);
			assert.deepEqual(navigated, ['/talk/(todayTab:today)']);
			assert.equal(emitted.length, 1);
			assert.match(emitted[0], /"channel":"navigation"/);
			assert.match(emitted[0], /"target":"\/talk\/\(todayTab:today\)"/);
		} finally {
			Verification.setSink(undefined);
			Verification.setEnabled(undefined);
			Verification.reset();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('Verification.instrumentRuntime emits navigation, storage, and network NS_VERIFY_EVENT traces and wires openURL deep-route dispatch', async () => {
	const records: Array<{ channel: string; action: string; target?: string; payload?: any }> = [];
	const navigated: string[] = [];
	let routerCb: ((e: any) => void) | undefined;
	let openUrlCb: ((e: any) => void) | undefined;
	const store: Record<string, any> = {};
	const applicationSettings = {
		setString(k: string, v: string) {
			store[k] = v;
		},
		remove(k: string) {
			delete store[k];
		},
	};
	const http = {
		async request(_opts: any) {
			return { statusCode: 200, content: '{}' };
		},
	};
	const origSetString = applicationSettings.setString;
	const origRequest = http.request;

	Verification.reset();
	Verification.setEnabled(true);
	Verification.setSink((_line, rec) => records.push({ channel: rec.channel, action: rec.action, target: rec.target, payload: rec.payload }));
	try {
		const dispose = Verification.instrumentRuntime({
			router: {
				events: {
					subscribe(cb) {
						routerCb = cb;
						return { unsubscribe() { routerCb = undefined; } };
					},
				},
				navigateByUrl(url) {
					navigated.push(url);
				},
			},
			application: {
				on(_name, cb) {
					openUrlCb = cb;
				},
				off() {
					openUrlCb = undefined;
				},
			},
			applicationSettings,
			http,
		});

		routerCb?.({ url: '/login', urlAfterRedirects: '/login' });
		openUrlCb?.({ url: 'ns-verify://route/profile' });
		applicationSettings.setString('theme', 'dark');
		applicationSettings.remove('theme');
		await http.request({ url: 'https://api.example.com/v1/user', method: 'post' });

		assert.deepEqual(navigated, ['/profile']);
		assert.deepEqual(
			records.map((r) => `${r.channel}:${r.action}:${r.target}`),
			[
				'navigation:navigate:/login',
				'navigation:verify-route:/profile',
				'storage:set:theme',
				'storage:remove:theme',
				'network:request:https://api.example.com/v1/user',
				'network:response:https://api.example.com/v1/user',
			],
		);
		assert.equal(records[5].payload?.status, 200);

		dispose();
		assert.equal(applicationSettings.setString, origSetString);
		assert.equal(http.request, origRequest);
		assert.equal(routerCb, undefined);
		assert.equal(openUrlCb, undefined);
	} finally {
		Verification.setSink(undefined);
		Verification.setEnabled(undefined);
		Verification.reset();
	}
});
