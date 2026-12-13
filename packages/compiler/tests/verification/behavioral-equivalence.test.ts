// Comprehensive tests for the behavioral equivalence verification architecture:
// trace protocol, public Verification API, normalizers/secret redaction, side-effect probes,
// fail-closed gates (pass/fail/incomplete), strict layout & a11y parity, provenance manifests,
// state fixtures, deterministic record/replay, held-out generation, stateful exploration, and ddmin minimization.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Verification } from '../../src/api/verification.ts';
import { buildCompileArgs } from '../../src/cli/runtime.ts';
import { compileVerifyCommand } from '../../src/cli/commands/compile-verify.ts';
import { diffLayoutTrees, evaluateLayoutParity, normalizeLayoutNode } from '../../src/tools/verify-layout.ts';
import { diagnoseVerifyResults, formatVerifySummary, type ShotReport } from '../../src/tools/verify-diagnostics.ts';
import { compareBehavioralTraces } from '../../src/verification/comparator.ts';
import { expandStateProbes, recordProbeOutcome } from '../../src/verification/exploration/discover.ts';
import { ExplorationGraph, fingerprintLayoutTree } from '../../src/verification/exploration/graph.ts';
import { minimizeFailingSequence } from '../../src/verification/exploration/minimize.ts';
import { buildCertificationReport, checkEngineFreeArtifact, evaluateVerificationGate, formatCertificationSummary } from '../../src/verification/gate.ts';
import { generateHeldOutNetworkVariants, generateHeldOutScenarios } from '../../src/verification/heldout.ts';
import { hashStateFixture, loadStateFixture, saveStateFixture, verifyStateMatchesFixture } from '../../src/verification/isolation.ts';
import { collectProvenance, createVerificationManifest, hashFileSha256, validateManifestIntegrity } from '../../src/verification/manifest.ts';
import { normalizeHeaders, normalizeString, normalizeUrl, normalizeValue, REDACTED_VALUE } from '../../src/verification/normalizers.ts';
import { formatCheckpointLine, formatTraceEventLine, parseTraceLogs, UNDEFINED_SENTINEL } from '../../src/verification/protocol.ts';
import { createVerificationSession, loadVerificationSession, saveVerificationSession } from '../../src/verification/recorder.ts';
import { compareReplayAgainstSession, NetworkFixtureReplayer, resolveSessionForPlatform } from '../../src/verification/replay.ts';

test('Verification public API is a no-op when disabled and emits parseable NS_VERIFY_EVENT lines when enabled', () => {
	const lines: string[] = [];
	Verification.reset();
	Verification.setSink((line) => lines.push(line));
	Verification.setEnabled(false);
	try {
		Verification.checkpoint('cart.hidden', { total: 10 });
		Verification.record('network', 'request', { target: 'https://api.example.test/items' });
		assert.equal(lines.length, 0, 'disabled verification must emit nothing');

		Verification.setEnabled(true);
		Verification.setScreen('checkout');
		Verification.checkpoint('cart.updated', { itemCount: 2, total: 49.99, coupon: undefined, note: null });
		Verification.record('storage', 'set', { target: 'theme', payload: { value: 'dark' } });
		assert.equal(lines.length, 2);

		const trace = parseTraceLogs(lines.join('\n'), { build: 'js', platform: 'ios' });
		assert.equal(trace.parseErrors.length, 0);
		assert.equal(trace.events.length, 2);
		assert.equal(trace.events[0].channel, 'checkpoint');
		assert.equal(trace.events[0].target, 'cart.updated');
		assert.equal(trace.events[0].screen, 'checkout');
		const payload = trace.events[0].payload as Record<string, unknown>;
		assert.equal(payload.coupon, UNDEFINED_SENTINEL);
		assert.equal(payload.note, null);
		assert.equal(trace.events[1].channel, 'storage');
		assert.equal(trace.events[1].target, 'theme');
	} finally {
		Verification.setEnabled(undefined);
		Verification.setSink(undefined);
		Verification.reset();
	}
});

test('normalizers redact secrets, tokens, cookies, and PII while normalizing volatile timestamps/UUIDs/ports', () => {
	const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
	const cleaned = normalizeString(`Bearer secretToken123456 at 2026-12-11T17:30:00.123Z id=550e8400-e29b-41d4-a716-446655440000 url=http://127.0.0.1:54321/api jwt=${jwt}`);
	assert.ok(!cleaned.includes('secretToken123456'));
	assert.ok(!cleaned.includes('eyJhbGci'));
	assert.ok(cleaned.includes('<TIMESTAMP>'));
	assert.ok(cleaned.includes('<UUID>'));
	assert.ok(cleaned.includes('http://127.0.0.1:<PORT>/api'));

	const normUrl = normalizeUrl('https://alice:supersecret@api.example.test/v1/user?b=2&api_key=xyz999&a=1');
	assert.ok(!normUrl.includes('supersecret'));
	assert.ok(!normUrl.includes('xyz999'));
	assert.ok(normUrl.includes('a=1'));
	assert.ok(normUrl.includes('b=2'));

	const headers = normalizeHeaders({
		Authorization: 'Bearer my-secret-token-value',
		'X-Request-Id': 'req-abc-123',
		Date: 'Fri, 11 Dec 2026 17:30:00 GMT',
		'Content-Type': 'application/json',
		Cookie: 'session=abc',
	});
	assert.equal(headers.authorization, REDACTED_VALUE);
	assert.equal(headers.cookie, REDACTED_VALUE);
	assert.equal(headers['content-type'], 'application/json');
	assert.equal(headers['x-request-id'], undefined);
	assert.equal(headers.date, undefined);

	const normObj = normalizeValue({
		password: 'hunter2',
		timestampMs: 1234567890,
		requestId: 'req-1',
		user: { name: 'Ada', accessToken: 'tok_secret' },
	}) as Record<string, any>;
	assert.equal(normObj.password, REDACTED_VALUE);
	assert.equal(normObj.user.accessToken, REDACTED_VALUE);
	assert.equal(normObj.user.name, 'Ada');
	assert.equal(normObj.timestampMs, undefined);
	assert.equal(normObj.requestId, undefined);
});

test('parseTraceLogs records malformed JSON lines without dropping them and compareBehavioralTraces detects every side-effect divergence', () => {
	const jsLog = [
		formatTraceEventLine({ seq: 1, channel: 'network', action: 'request', target: 'https://api.test/save', payload: { method: 'POST', url: 'https://api.test/save', body: { ok: true }, status: 200 } }),
		formatTraceEventLine({ seq: 2, channel: 'storage', action: 'set', target: 'prefs.lang', payload: { value: 'en' } }),
		formatTraceEventLine({ seq: 3, channel: 'sqlite', action: 'insert', target: 'main.db', payload: { sql: 'INSERT INTO notes VALUES (?)', params: ['hello'] } }),
		formatTraceEventLine({ seq: 4, channel: 'lifecycle', action: 'loaded', target: 'HomePage' }),
		formatTraceEventLine({ seq: 5, channel: 'worker', action: 'onmessage', target: 'calc', payload: { sum: 42 } }),
		formatCheckpointLine('save.complete', { saved: true, count: 1 }, 6, 'home'),
	].join('\n');

	const compLog = [
		// Duplicate HTTP POST
		formatTraceEventLine({ seq: 1, channel: 'network', action: 'request', target: 'https://api.test/save', payload: { method: 'POST', url: 'https://api.test/save', body: { ok: true }, status: 200 } }),
		formatTraceEventLine({ seq: 2, channel: 'network', action: 'request', target: 'https://api.test/save', payload: { method: 'POST', url: 'https://api.test/save', body: { ok: true }, status: 200 } }),
		// Wrong storage value
		formatTraceEventLine({ seq: 3, channel: 'storage', action: 'set', target: 'prefs.lang', payload: { value: 'fr' } }),
		// Wrong SQLite param
		formatTraceEventLine({ seq: 4, channel: 'sqlite', action: 'insert', target: 'main.db', payload: { sql: 'INSERT INTO notes VALUES (?)', params: ['corrupt'] } }),
		// Missing lifecycle loaded
		// Wrong worker payload
		formatTraceEventLine({ seq: 5, channel: 'worker', action: 'onmessage', target: 'calc', payload: { sum: 0 } }),
		// Mismatched checkpoint
		formatCheckpointLine('save.complete', { saved: false, count: 1 }, 6, 'home'),
		// Malformed line
		'NS_VERIFY_EVENT {"channel": "network", broken',
	].join('\n');

	const jsTrace = parseTraceLogs(jsLog, { build: 'js', platform: 'ios' });
	const compTrace = parseTraceLogs(compLog, { build: 'compiled', platform: 'ios' });
	assert.equal(jsTrace.parseErrors.length, 0);
	assert.equal(compTrace.parseErrors.length, 1);

	const cmp = compareBehavioralTraces(jsTrace, compTrace);
	assert.equal(cmp.ok, false);
	assert.equal(cmp.network.divergences[0].kind, 'duplicate-request');
	assert.equal(cmp.storage.divergences[0].kind, 'value-mismatch');
	assert.equal(cmp.sqlite.divergences[0].kind, 'statement-mismatch');
	assert.equal(cmp.lifecycle.divergences[0].kind, 'suppressed-callback');
	assert.equal(cmp.workers.divergences[0].kind, 'payload-mismatch');
	assert.equal(cmp.state.divergences[0].kind, 'value-mismatch');

	const diags = diagnoseVerifyResults(undefined, [], [], [], [], cmp);
	assert.ok(diags.some((d) => d.title.includes('Behavioral divergence [network/duplicate-request]')));
});

test('strict layout and accessibility parity detects value/label/identifier mismatches and fail-closed gates distinguish pass/fail/incomplete', () => {
	const jsTree = normalizeLayoutNode({
		type: 'Application',
		frame: { x: 0, y: 0, width: 393, height: 852 },
		children: [
			{ type: 'TextField', label: 'Email', identifier: 'email_field', value: 'ada@example.com', frame: { x: 16, y: 120, width: 361, height: 44 } },
			{ type: 'Button', label: 'Submit', identifier: 'submit_btn', frame: { x: 16, y: 200, width: 361, height: 48 } },
		],
	});
	const compTree = normalizeLayoutNode({
		type: 'Application',
		frame: { x: 0, y: 0, width: 393, height: 852 },
		children: [
			{ type: 'TextField', label: 'Email', identifier: 'email_field', value: '', frame: { x: 16, y: 120, width: 361, height: 44 } },
			{ type: 'Button', label: 'Submit', identifier: 'submit_btn', frame: { x: 16, y: 200, width: 361, height: 48 } },
		],
	});

	const diff = diffLayoutTrees(jsTree, compTree);
	assert.equal(diff.shifted, 0);
	assert.equal(diff.missing, 0);
	assert.equal(diff.a11yMismatches, 1);
	assert.equal(diff.a11yDeltas?.[0].kind, 'value-mismatch');

	const strictEval = evaluateLayoutParity(diff, { strict: true });
	assert.equal(strictEval.ok, false);
	assert.ok(strictEval.reasons.some((r) => r.includes('accessibility mismatches')));

	const shot: ShotReport = {
		screen: 'login',
		shot: 'filled',
		width: 393,
		height: 852,
		differ: 0,
		diffPercent: 0,
		maxChannelDelta: 0,
		bbox: null,
		regions: [],
		layout: diff,
	};

	const failGate = evaluateVerificationGate(
		{
			platform: 'ios',
			expectedShots: 1,
			shots: [shot],
			crashes: [],
			runtimeFaults: [],
			stuckTransitions: [],
			evidenceIssues: [],
		},
		{ tolerance: 0, strict: true, requireLayout: true, requirePerformance: false },
	);
	assert.equal(failGate.outcome, 'fail');
	assert.equal(failGate.ok, false);

	// Missing evidence must return 'incomplete' even when shots look visually clean.
	const incompleteGate = evaluateVerificationGate(
		{
			platform: 'ios',
			expectedShots: 2,
			shots: [{ ...shot, layout: diffLayoutTrees(jsTree, jsTree) }],
			crashes: [],
			runtimeFaults: [],
			stuckTransitions: [],
			evidenceIssues: [{ kind: 'missing-screenshot', screen: 'login', shot: 'after', detail: 'Missing compiled screenshot' }],
		},
		{ tolerance: 0, strict: true, requireLayout: true, requirePerformance: false },
	);
	assert.equal(incompleteGate.outcome, 'incomplete');
	assert.equal(incompleteGate.ok, false);

	const summary = formatVerifySummary(
		{
			platform: 'ios',
			outcome: incompleteGate.outcome,
			shots: [shot],
			crashes: [],
			evidenceIssues: incompleteGate.evidenceIssues,
			gates: incompleteGate.gates,
			diagnostics: [],
		},
		'/tmp/verify',
	);
	assert.match(summary, /\[INCOMPLETE\]/);
	assert.match(summary, /Missing \/ Corrupt Verification Evidence/);
});

test('manifest provenance detects drift, missing artifacts, tampered hashes, expired divergences, and validates clean releases', () => {
	const dir = mkdtempSync(join(tmpdir(), 'ns-verify-manifest-'));
	try {
		writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'demo', dependencies: { '@nativescript/core': '9.2.0', '@angular/core': '22.0.0' } }));
		writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
		const stepsFile = join(dir, 'verify.json');
		writeFileSync(stepsFile, JSON.stringify({ screens: [{ name: 'home', steps: [['shot', 'start']] }] }));

		const prov = collectProvenance({ appDir: dir, platform: 'ios', artifacts: [stepsFile], baseDir: dir });
		assert.equal(prov.framework, 'angular');
		assert.equal(prov.coreVersion, '9.2.0');
		assert.ok(prov.lockfileHash);
		assert.equal(prov.artifactHashes['verify.json'], hashFileSha256(stepsFile));

		const manifest = createVerificationManifest(prov, ['verify.json'], [
			{ id: 'waiver-1', scope: 'visual', target: 'home/start', reason: 'Subtle font AA difference on iOS simulator', expiresAt: '2030-01-01T00:00:00.000Z' },
		]);
		const clean = validateManifestIntegrity(manifest, { baseDir: dir, current: prov, nowMs: Date.parse('2026-12-11T00:00:00.000Z') });
		assert.equal(clean.valid, true);
		assert.equal(clean.outcome, 'pass');

		// Tamper with verify.json -> fail.
		writeFileSync(stepsFile, '{"screens":[]}\n');
		const tampered = validateManifestIntegrity(manifest, { baseDir: dir, current: prov, nowMs: Date.parse('2026-12-11T00:00:00.000Z') });
		assert.equal(tampered.valid, false);
		assert.equal(tampered.outcome, 'fail');
		assert.ok(tampered.issues.some((i) => i.kind === 'artifact-hash-mismatch'));

		// Check engine-free certification check on mock .app bundle.
		const fakeApp = join(dir, 'App.app');
		mkdirSync(join(fakeApp, 'Frameworks'), { recursive: true });
		const cleanEf = checkEngineFreeArtifact(fakeApp, 'ios');
		assert.equal(cleanEf.checked, true);
		assert.equal(cleanEf.ok, true);

		mkdirSync(join(fakeApp, 'Frameworks', 'NativeScript.framework'), { recursive: true });
		const dirtyEf = checkEngineFreeArtifact(fakeApp, 'ios');
		assert.equal(dirtyEf.ok, false);

		const cert = buildCertificationReport('ios', { outcome: 'pass', ok: true, gates: [{ layer: 'visual', name: 'Visual parity', outcome: 'pass', detail: '1 shot ok' }], evidenceIssues: [], failures: [], waived: [] });
		assert.equal(cert.certified, true);
		assert.match(formatCertificationSummary(cert), /Release verification: PASS/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('state fixtures, session record/replay, held-out generation, stateful exploration graph, and ddmin minimizer work end-to-end', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'ns-verify-session-'));
	try {
		// 1. State fixture sanitization & verification.
		const fixturePath = join(dir, 'fixture.json');
		const hash = saveStateFixture(fixturePath, {
			version: 1,
			id: 'logged-in-user',
			clockIso: '2026-12-11T09:41:00.000Z',
			randomSeed: 42,
			storage: { theme: 'dark', authToken: 'super-secret-token' },
			sqlite: { 'app.db': { items: [{ id: 1, name: 'Coffee' }] } },
		});
		const loadedFixture = loadStateFixture(fixturePath);
		assert.equal(hash, hashStateFixture(loadedFixture));
		assert.equal(loadedFixture.storage?.authToken, REDACTED_VALUE);

		const matchRes = verifyStateMatchesFixture(loadedFixture, {
			storage: { theme: 'dark', authToken: REDACTED_VALUE },
			sqlite: { 'app.db': { items: [{ id: 1, name: 'Coffee' }] } },
		});
		assert.equal(matchRes.ok, true);

		// 2. Session recording & cross-platform replay + NetworkFixtureReplayer.
		const jsTrace = parseTraceLogs(
			[
				formatTraceEventLine({
					seq: 1,
					channel: 'network',
					action: 'request',
					target: 'https://api.example.test/v1/login',
					payload: { method: 'POST', url: 'https://api.example.test/v1/login', headers: { Authorization: 'Bearer secret123456' }, body: { user: 'ada' }, status: 200, responseBody: { ok: true } },
				}),
				formatCheckpointLine('auth.ready', { user: 'ada' }, 2, 'login'),
			].join('\n'),
			{ build: 'js', platform: 'ios' },
		);

		const session = createVerificationSession({
			id: 'login-flow',
			platform: 'ios',
			clockIso: '2026-12-11T09:41:00.000Z',
			randomSeed: 7,
			initialState: loadedFixture,
			screens: [
				{
					name: 'login',
					steps: [
						['tap', 180, 220],
						['type', 'ada@example.com'],
						['tapLabel', 'Sign In'],
						['shot', 'after'],
					],
					platformOverrides: {
						android: [
							['tap', 540, 660],
							['type', 'ada@example.com'],
							['tapLabel', 'Sign In'],
							['shot', 'after'],
						],
					},
				},
			],
			jsTrace,
		});
		const sessionPath = join(dir, 'login.session.json');
		saveVerificationSession(sessionPath, session);
		const reloaded = loadVerificationSession(sessionPath);
		assert.equal(reloaded.networkFixtures.length, 1);
		assert.equal(reloaded.networkFixtures[0].requestHeaders?.authorization, REDACTED_VALUE);

		const androidPlan = resolveSessionForPlatform(reloaded, 'android');
		assert.deepEqual(androidPlan.screens[0].steps[0], ['tap', 540, 660]);

		const replayer = new NetworkFixtureReplayer(androidPlan.networkFixtures);
		const resp = replayer.next('POST', 'https://api.example.test/v1/login');
		assert.equal(resp?.status, 200);
		assert.equal(replayer.remainingCount(), 0);
		assert.equal(replayer.next('GET', 'https://api.example.test/unknown'), null);
		assert.equal(replayer.getUnmatchedRequests().length, 1);

		const replayCmp = compareReplayAgainstSession(reloaded, jsTrace);
		assert.equal(replayCmp.ok, true);

		// 3. Held-out scenario & network fault generation.
		const heldOut = generateHeldOutScenarios(androidPlan.screens, { maxPerScreen: 5, seed: 42 });
		assert.ok(heldOut.some((s) => s.mutationKind === 'empty-input'));
		assert.ok(heldOut.some((s) => s.mutationKind === 'unicode-input'));
		assert.ok(heldOut.some((s) => s.mutationKind === 'repeated-submit'));

		const netVariants = generateHeldOutNetworkVariants(reloaded.networkFixtures);
		assert.equal(netVariants.length, 3);
		assert.equal(netVariants[0].fixtures[0].status, 401);

		// 4. Stateful exploration graph & cycle detection.
		const homeTree = normalizeLayoutNode({
			type: 'Application',
			frame: { x: 0, y: 0, width: 393, height: 852 },
			children: [
				{ type: 'StaticText', label: 'Home', frame: { x: 16, y: 80, width: 100, height: 30 } },
				{ type: 'Button', label: 'Settings', frame: { x: 16, y: 200, width: 140, height: 44 } },
			],
		});
		const settingsTree = normalizeLayoutNode({
			type: 'Application',
			frame: { x: 0, y: 0, width: 393, height: 852 },
			children: [
				{ type: 'StaticText', label: 'Settings', frame: { x: 16, y: 80, width: 120, height: 30 } },
				{ type: 'Button', label: 'Back', frame: { x: 16, y: 200, width: 100, height: 44 } },
			],
		});
		assert.notEqual(fingerprintLayoutTree(homeTree).fingerprint, fingerprintLayoutTree(settingsTree).fingerprint);

		const graph = new ExplorationGraph();
		const wave1 = expandStateProbes(graph, 'home', homeTree, [['wait', 1]], 0, { maxDepth: 2, maxTargetsPerState: 2 });
		assert.equal(wave1.isNew, true);
		assert.ok(wave1.probes.length >= 1);
		assert.equal(wave1.probes[0].targetLabel, 'Settings');
		const outcome1 = recordProbeOutcome(graph, wave1.probes[0], settingsTree);
		assert.equal(outcome1.isNewState, true);
		assert.equal(outcome1.isCycle, false);

		// Navigate back from Settings -> Home => cycle detected!
		const wave2 = expandStateProbes(graph, 'settings', settingsTree, wave1.probes[0].steps, 1, { maxDepth: 2, maxTargetsPerState: 2 });
		const outcome2 = recordProbeOutcome(graph, wave2.probes[0], homeTree);
		assert.equal(outcome2.isNewState, false);
		assert.equal(outcome2.isCycle, true);
		assert.equal(graph.getCyclesDetected(), 1);
		assert.match(graph.toMermaid(), /flowchart TD/);
		assert.match(graph.toMermaid(), /-\.->/);

		// 5. Delta-debugging minimizer shrinks a 6-step failing sequence down to its minimal 2-step + shot trigger.
		const failingSteps: Array<[string, ...(string | number)[]]> = [
			['wait', 1],
			['tap', 10, 20],
			['tapLabel', 'Open Cart'],
			['wait', 0.5],
			['tapLabel', 'Checkout'],
			['tap', 99, 99],
			['shot', 'crash'],
		];
		const minRes = await minimizeFailingSequence(failingSteps, (cand) => {
			const hasOpen = cand.some(([op, a]) => op === 'tapLabel' && a === 'Open Cart');
			const hasCheckout = cand.some(([op, a]) => op === 'tapLabel' && a === 'Checkout');
			return hasOpen && hasCheckout;
		});
		assert.equal(minRes.stillFails, true);
		assert.deepEqual(minRes.minimized, [
			['tapLabel', 'Open Cart'],
			['tapLabel', 'Checkout'],
			['shot', 'crash'],
		]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('buildCompileArgs maps verifyTrace and compileVerifyCommand accepts selftest target', () => {
	const args = buildCompileArgs(
		'ios',
		{ projectDir: '/tmp/app', projectName: 'Demo', platformsDir: '/tmp/app/platforms', initializeProjectData() {} },
		{ profileStartup: true, verifyTrace: true },
		'/tmp/app/platforms/compiled/ios',
	);
	assert.ok(args.includes('--profile-startup'));
	assert.ok(args.includes('--verify-trace'));

	const okSelftest = compileVerifyCommand.canExecute?.({
		args: ['selftest'],
		params: { platform: 'selftest' },
		options: {},
		injector: { get: () => undefined },
		fail(msg: string): never {
			throw new Error(msg);
		},
	} as any);
	assert.equal(okSelftest, true);
});

test('DAG trace encoding, duplicate OSLog/stderr dedupe, Android APK engine-free ZIP check, and zero-pixel a11y diagnostics', () => {
	// 1. Shared non-circular DAG objects are NOT marked circular, while real cycles still are.
	const shared = { id: 1, tag: 'ok' };
	const dag = { a: shared, b: shared, list: [shared, shared] };
	const lines: string[] = [];
	Verification.reset();
	Verification.setSink((line) => lines.push(line));
	Verification.setEnabled(true);
	try {
		Verification.checkpoint('dag', dag);
		const cyclic: Record<string, unknown> = { name: 'loop' };
		cyclic.self = cyclic;
		Verification.checkpoint('cycle', cyclic);
	} finally {
		Verification.setSink(undefined);
		Verification.setEnabled(undefined);
	}
	assert.ok(!lines[0].includes('__NS_VERIFY_CIRCULAR__'), `shared DAG should not be marked circular: ${lines[0]}`);
	assert.ok(lines[1].includes('__NS_VERIFY_CIRCULAR__'), `true cycle should be marked circular: ${lines[1]}`);

	// 2. Duplicate sequenced NS_VERIFY_EVENT lines (OSLog + stderr mirror) are deduplicated.
	const duplicated = [lines[0], `2026-12-12 12:00:00 app[1:1] ${lines[0]}`].join('\n');
	const parsed = parseTraceLogs(duplicated, { build: 'compiled', platform: 'ios' });
	assert.equal(parsed.events.length, 1);

	// 3. Android engine-free APK inspection fails closed on invalid APK and inspects real ZIP central directory.
	const dir = mkdtempSync(join(tmpdir(), 'ns-verify-apk-'));
	try {
		const bogusApk = join(dir, 'corrupt.apk');
		writeFileSync(bogusApk, 'not-a-zip');
		const corruptRes = checkEngineFreeArtifact(bogusApk, 'android');
		assert.equal(corruptRes.checked, false);
		assert.equal(corruptRes.ok, false);

		// Build a minimal valid ZIP archive containing a central directory with given entry names.
		const makeZip = (names: string[]): Buffer => {
			const cdParts: Buffer[] = [];
			for (const name of names) {
				const nameBuf = Buffer.from(name, 'utf8');
				const cd = Buffer.alloc(46 + nameBuf.length);
				cd.writeUInt32LE(0x02014b50, 0);
				cd.writeUInt16LE(nameBuf.length, 28);
				nameBuf.copy(cd, 46);
				cdParts.push(cd);
			}
			const cdBuf = Buffer.concat(cdParts);
			const eocd = Buffer.alloc(22);
			eocd.writeUInt32LE(0x06054b50, 0);
			eocd.writeUInt16LE(names.length, 8);
			eocd.writeUInt16LE(names.length, 10);
			eocd.writeUInt32LE(cdBuf.length, 12);
			eocd.writeUInt32LE(0, 16);
			return Buffer.concat([cdBuf, eocd]);
		};

		const cleanApk = join(dir, 'clean.apk');
		writeFileSync(cleanApk, makeZip(['AndroidManifest.xml', 'lib/arm64-v8a/libmyapp.so']));
		const cleanRes = checkEngineFreeArtifact(cleanApk, 'android');
		assert.equal(cleanRes.checked, true);
		assert.equal(cleanRes.ok, true);

		const dirtyApk = join(dir, 'dirty.apk');
		writeFileSync(dirtyApk, makeZip(['AndroidManifest.xml', 'lib/arm64-v8a/libNativeScript.so']));
		const dirtyRes = checkEngineFreeArtifact(dirtyApk, 'android');
		assert.equal(dirtyRes.checked, true);
		assert.equal(dirtyRes.ok, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}

	// 4. Layout/a11y diagnostics still surface when pixel diff is 0 (shot.differ === 0).
	const a11yShot: ShotReport = {
		screen: 'home',
		shot: 'initial',
		width: 400,
		height: 800,
		differ: 0,
		diffPercent: 0,
		maxChannelDelta: 0,
		bbox: null,
		regions: [],
		layout: {
			jsNodes: 1,
			compiledNodes: 1,
			matched: 1,
			shifted: 0,
			resized: 0,
			missing: 0,
			extra: 0,
			maxShift: 0,
			maxResize: 0,
			a11yMismatches: 1,
			deltas: [],
		},
	};
	const diags = diagnoseVerifyResults(undefined, [a11yShot]);
	assert.ok(diags.some((d) => d.title.includes('a11y=1')), 'expected layout/a11y diagnostic even with 0 pixel diff');
});
