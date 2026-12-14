// ns-compiled-verify: a compiled release and its JavaScript release run the same way on one simulator/emulator and compared:
//   - pixel-to-pixel visual diff (channel tolerance, percentage, connected-component regions, diff heatmaps & side-by-side PNGs)
//   - cold launch and time-to-interactive (TTI) telemetry + per-module startup breakdown
//   - crash detection + actionable compiler/user-code diagnostics
//   ns-compiled-verify --js <JS .app|.apk> --compiled <compiled .app|.apk> [--platform ios|android] [--steps verify.json]
//                      [--out <dir>] [--device <udid|serial>] [--tolerance <pixels>] [--max-diff-percent <pct>]
//                      [--channel-tolerance <0..255>] [--runs <n>] [--max-launch-ms <ms>] [--max-tti-ms <ms>]
//                      [--max-launch-regression-pct <pct>] [--max-tti-regression-pct <pct>]
//
// Steps (verify.json), as points on the device's screen:
//   { "screens": [{ "name": "home", "steps": [["shot", "start"], ["tap", 200, 400], ["wait", 1], ["type", "Ada"], ["shot", "typed"]] }] }
// Each screen launches the app afresh. Without steps: one screen, a shot once it settles.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { xcodegen } from '../targets/ios/xcodegen.ts';
import { compareVersions } from '../program/order.ts';
import { analyzeBlankScreen, compareAndRenderDiff, compareDecodedPng, comparePng, decodePng, encodePng, type BlankScreenAnalysis, type CompareOptions, type DecodedPng, type DiffRegion, type PngDiffResult } from './verify-image.ts';
import { comparePerformance, diagnoseVerifyResults, diffRuntimeFaults, formatVerifySummary, median, parseRuntimeFaults, parseStartupLogs, writeOptimizeProfile, type BlankScreenInfo, type LaunchMetrics, type LaunchRunSample, type PerfComparison, type PerfThresholds, type RuntimeFault, type ShotReport, type StartupProfile, type StuckTransition, type VerifyDiagnostic, type VerifyReport } from './verify-diagnostics.ts';
import { diffLayoutTrees, discoverExploreTargets, evaluateLayoutParity, findNodeByLabel, normalizeLayoutNode, parseAndroidUiAutomatorXml, type AccessibilityDelta, type ExploreTarget, type LayoutDelta, type LayoutDiffOptions, type LayoutDiffSummary, type LayoutFrame, type LayoutGateEvaluation, type LayoutGateThresholds, type LayoutNode } from './verify-layout.ts';
import { compareBehavioralTraces, type BehavioralComparison } from '../verification/comparator.ts';
import { expandStateProbes, recordProbeOutcome, type SynthesizedExploreScreen } from '../verification/exploration/discover.ts';
import { ExplorationGraph, fingerprintLayoutTree, type SerializedExplorationGraph } from '../verification/exploration/graph.ts';
import { minimizeFailingSequence } from '../verification/exploration/minimize.ts';
import { buildCertificationReport, checkEngineFreeArtifact, evaluateVerificationGate, formatCertificationSummary, type EvidenceIssue, type GateCheckResult, type ReleaseCertificationReport, type VerificationGatePolicy, type VerificationGateResult, type VerificationOutcome } from '../verification/gate.ts';
import { generateHeldOutNetworkVariants, generateHeldOutScenarios } from '../verification/heldout.ts';
import { hashStateFixture, loadStateFixture, saveStateFixture, verifyStateMatchesFixture, type StateFixture } from '../verification/isolation.ts';
import { collectProvenance, createVerificationManifest, readVerificationManifest, validateManifestIntegrity, writeVerificationManifest, type AcceptedDivergence, type ManifestValidationResult, type VerificationManifest } from '../verification/manifest.ts';
import { mergeBehavioralTraces, parseTraceLogs, type BehavioralTrace, type TraceEvent } from '../verification/protocol.ts';
import { createVerificationSession, loadVerificationSession, saveVerificationSession, type VerificationSession } from '../verification/recorder.ts';
import { compareReplayAgainstSession, NetworkFixtureReplayer, resolveSessionForPlatform } from '../verification/replay.ts';
import { buildRouteSweepScreens, DEFAULT_VERIFY_ROUTE_SCHEME, discoverProjectRoutes, evaluateRouteCoverage, resolveParameterizedRoute, type DiscoveredRedirect, type DiscoveredRoute, type RouteCoverageSummary, type RouteManifest, type RouteSweepSelection } from '../verification/routes.ts';
import { formatSelftestSummary, runVerificationSelftest, type SelftestReport } from '../verification/selftest.ts';

export {
	analyzeBlankScreen,
	compareAndRenderDiff,
	compareDecodedPng,
	comparePng,
	decodePng,
	encodePng,
	comparePerformance,
	diagnoseVerifyResults,
	diffRuntimeFaults,
	formatVerifySummary,
	median,
	parseRuntimeFaults,
	parseStartupLogs,
	writeOptimizeProfile,
	diffLayoutTrees,
	discoverExploreTargets,
	evaluateLayoutParity,
	findNodeByLabel,
	normalizeLayoutNode,
	parseAndroidUiAutomatorXml,
	compareBehavioralTraces,
	ExplorationGraph,
	fingerprintLayoutTree,
	expandStateProbes,
	recordProbeOutcome,
	minimizeFailingSequence,
	evaluateVerificationGate,
	buildCertificationReport,
	checkEngineFreeArtifact,
	formatCertificationSummary,
	generateHeldOutScenarios,
	generateHeldOutNetworkVariants,
	hashStateFixture,
	loadStateFixture,
	saveStateFixture,
	verifyStateMatchesFixture,
	collectProvenance,
	createVerificationManifest,
	readVerificationManifest,
	validateManifestIntegrity,
	writeVerificationManifest,
	parseTraceLogs,
	mergeBehavioralTraces,
	createVerificationSession,
	loadVerificationSession,
	saveVerificationSession,
	resolveSessionForPlatform,
	compareReplayAgainstSession,
	NetworkFixtureReplayer,
	discoverProjectRoutes,
	buildRouteSweepScreens,
	evaluateRouteCoverage,
	resolveParameterizedRoute,
	DEFAULT_VERIFY_ROUTE_SCHEME,
	runVerificationSelftest,
	formatSelftestSummary,
};
export type {
	AccessibilityDelta,
	AcceptedDivergence,
	BehavioralComparison,
	BehavioralTrace,
	BlankScreenAnalysis,
	BlankScreenInfo,
	CompareOptions,
	DecodedPng,
	DiffRegion,
	EvidenceIssue,
	ExploreTarget,
	GateCheckResult,
	LayoutDelta,
	LayoutDiffOptions,
	LayoutDiffSummary,
	LayoutFrame,
	LayoutGateEvaluation,
	LayoutGateThresholds,
	LayoutNode,
	LaunchMetrics,
	LaunchRunSample,
	ManifestValidationResult,
	PerfComparison,
	PerfThresholds,
	PngDiffResult,
	ReleaseCertificationReport,
	RuntimeFault,
	SelftestReport,
	SerializedExplorationGraph,
	ShotReport,
	StartupProfile,
	StateFixture,
	StuckTransition,
	TraceEvent,
	VerificationGatePolicy,
	VerificationGateResult,
	VerificationManifest,
	VerificationOutcome,
	VerificationSession,
	VerifyDiagnostic,
	VerifyReport,
	DiscoveredRedirect,
	DiscoveredRoute,
	RouteCoverageSummary,
	RouteManifest,
	RouteSweepSelection,
};

type Step = [string, ...(string | number)[]];
interface Screen {
	name: string;
	steps: Step[];
}

export interface VerifyOptions {
	js: string;
	compiled: string;
	platform?: 'ios' | 'android';
	steps?: string;
	out: string;
	device?: string;
	/** Max differing pixel count per shot (default 0 when maxDiffPercent is unset). */
	tolerance: number;
	/** Max differing pixel percentage per shot (0..100). Overrides pixel tolerance when provided. */
	maxDiffPercent?: number;
	/** Max per-channel RGB delta (0..255) ignored as anti-aliasing/subpixel noise (default 0). */
	channelTolerance?: number;
	/** Number of cold-launch + TTI benchmark runs per build (default 2, 0 to skip perf runs). */
	runs?: number;
	/** Optional launch/TTI budgets and regression thresholds. */
	perf?: PerfThresholds;
	/** Preserve existing app data/Keychain session across JS & compiled installs (skip uninstall). */
	keepData?: boolean;
	/** Capture & diff native layout trees alongside each screenshot (default true). */
	layoutDiff?: boolean;
	/** Auto-discover and probe up to N interactive elements per screen on both JS and Compiled builds. */
	explore?: number;
	/** Maximum stateful exploration depth when --explore is enabled (default 1). */
	exploreDepth?: number;
	/** Enable strict fail-closed layout, accessibility, behavioral, and evidence verification gates. */
	strict?: boolean;
	/** Explicit structural and accessibility layout parity thresholds. */
	layoutThresholds?: LayoutGateThresholds;
	/** Record a deterministic VerificationSession artifact from the JS run to this path. */
	record?: string;
	/** Replay a recorded VerificationSession artifact from this path instead of raw verify.json. */
	replay?: string;
	/** Generate and run fresh held-out boundary input scenarios derived from the base screens. */
	heldOut?: boolean;
	/** Validate verification provenance and artifact hashes against an existing manifest file. */
	manifest?: string;
	/** Write a provenance manifest file capturing versions, commits, and artifact hashes. */
	writeManifest?: string;
	/** Optional application root directory used for provenance metadata collection. */
	appDir?: string;
	/** Require behavioral trace events (NS_VERIFY_EVENT / NS_VERIFY_CHECKPOINT) to be present. */
	requireBehavioral?: boolean;
	/** Emit a unified 7-layer release certification summary and check engine-free compiled artifact. */
	certify?: boolean;
	/** Automatically dismiss OS-level system alerts (ATT, permissions, AutoFill Save Password) after app launch (default: true). */
	autoDismissAlerts?: boolean;
	/** Synthesize an in-session route sweep from discovered project routes (`all`, `unguarded`, `guarded`, or specific route paths). */
	routes?: RouteSweepSelection;
	/** Deep-link URL prefix used by `['navigate', '/path']` and `--routes` sweeps (default: `ns-verify://route`). */
	routeScheme?: string;
	/** Path to a deterministic StateFixture JSON file applied before each build run (storage + permissions). */
	stateFixture?: string;
	/** Enable OS Reduce Motion (iOS) / zero animator scales (Android) during verification to suppress ambient animation noise. */
	reduceMotion?: boolean;
	/** When true, returns the structured report without exiting non-zero on perf/visual failure alone. */
	returnReport?: boolean;
}

const simctl = (...args: string[]) => execFileSync('xcrun', ['simctl', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sleep = (s: number) => new Promise((done) => setTimeout(done, s * 1000));

function adbBin(): string {
	const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? join(homedir(), 'Library', 'Android', 'sdk');
	const candidate = join(sdk, 'platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
	return existsSync(candidate) ? candidate : 'adb';
}

const adbTimed = (serial: string, timeout: number, ...args: string[]) => execFileSync(adbBin(), ['-s', serial, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout });
const adb = (serial: string, ...args: string[]) => adbTimed(serial, 60_000, ...args);
const adbRaw = (serial: string, ...args: string[]) => execFileSync(adbBin(), ['-s', serial, ...args], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 });

/** Selects the newest single-display iPhone simulator runtime/device (avoiding dual-display Duo/Fold devices unless none else exist). */
export function selectPreferredIosSimulator(runtimes: readonly any[]): { runtime: any; phone: any } | null {
	const available = runtimes
		.filter((r: any) => r.platform === 'iOS' && r.isAvailable)
		.sort((a: any, b: any) => compareVersions(a.version, b.version));
	const isMultiDisplay = (name: string) => /\b(?:duo|fold)\b/i.test(name);
	// Pass 1: newest iOS runtime with a standard single-display iPhone.
	for (let i = available.length - 1; i >= 0; i--) {
		const r = available[i];
		const phones = (r.supportedDeviceTypes ?? []).filter((d: any) => d.productFamily === 'iPhone' && !isMultiDisplay(String(d.name ?? '')));
		if (phones.length) return { runtime: r, phone: phones[phones.length - 1] };
	}
	// Pass 2: fallback to any available iPhone device type.
	for (let i = available.length - 1; i >= 0; i--) {
		const r = available[i];
		const phones = (r.supportedDeviceTypes ?? []).filter((d: any) => d.productFamily === 'iPhone');
		if (phones.length) return { runtime: r, phone: phones[phones.length - 1] };
	}
	return null;
}

/** The newest iOS simulator runtime and single-display iPhone it runs, as a device made for this run. */
function makeDevice(): string {
	const all = JSON.parse(simctl('list', 'runtimes', '-j')).runtimes;
	const chosen = selectPreferredIosSimulator(all);
	if (!chosen) throw new Error('no iOS simulator runtime with an iPhone is installed');
	return simctl('create', 'ns-compiled-verify', chosen.phone.identifier, chosen.runtime.identifier).trim();
}

const iosDisplayCache = new Map<string, string>();

/** Parses the primary `--display=<id>` flag from a multi-display `simctl io screenshot` error message. */
export function parsePrimaryDisplayId(errText: string): string | null {
	const matches = [...errText.matchAll(/--display=(\S+)\s+([^\n]*)/g)];
	if (!matches.length) return null;
	// Prefer `(primary)` over `(primary-1)` or secondary displays.
	const primary = matches.find((m) => /\(primary\)/.test(m[2])) ?? matches.find((m) => m[1] === '1') ?? matches[0];
	return primary[1];
}

/** Captures an iOS Simulator screenshot, automatically supplying `--display=<primary>` on multi-display simulators (e.g. iPhone Duo). */
function screenshotIos(udid: string, file: string): void {
	const cached = iosDisplayCache.get(udid);
	if (cached) {
		simctl('io', udid, 'screenshot', `--display=${cached}`, file);
		return;
	}
	try {
		simctl('io', udid, 'screenshot', file);
	} catch (err: any) {
		const text = `${err?.stderr ?? ''}\n${err?.message ?? ''}`;
		const displayId = parsePrimaryDisplayId(text);
		if (!displayId) throw err;
		iosDisplayCache.set(udid, displayId);
		simctl('io', udid, 'screenshot', `--display=${displayId}`, file);
	}
}

function findAndroidDevice(): string {
	const list = execFileSync(adbBin(), ['devices'], { encoding: 'utf8' });
	const line = list
		.split(/\r?\n/)
		.slice(1)
		.find((l) => /\tdevice\b/.test(l));
	if (!line) throw new Error('no running Android device or emulator found (start an emulator or pass --device <serial>)');
	return line.split('\t')[0].trim();
}

/** XCUITest serving taps and typing on the simulator, built once per version of its sources into the cache. */
class UIDriver {
	private dir = '';
	private n = 0;
	private child: ChildProcess | null = null;
	private udid: string;
	constructor(udid: string) {
		this.udid = udid;
	}

	private xctestrun(): string {
		const project = fileURLToPath(new URL('../../verify/ui-driver', import.meta.url));
		const sources = ['project.yml', 'Host/App.swift', 'Tests/Driver.swift'].map((f) => readFileSync(join(project, f)));
		const cache = join(process.env.XDG_CACHE_HOME ?? join(homedir(), 'Library', 'Caches'), 'nativescript', 'ui-driver', createHash('sha256').update(Buffer.concat(sources)).digest('hex').slice(0, 12));
		const products = join(cache, 'build', 'Build', 'Products');
		const built = () =>
			existsSync(products)
				? readdirSync(products)
						.sort()
						.find((f) => f.endsWith('.xctestrun'))
				: undefined;
		if (!built()) {
			mkdirSync(cache, { recursive: true });
			execFileSync(xcodegen(), ['generate', '--quiet', '--spec', join(project, 'project.yml'), '--project', cache], { stdio: 'inherit' });
			execFileSync('xcodebuild', ['build-for-testing', '-project', join(cache, 'UIDriver.xcodeproj'), '-scheme', 'UIDriverTests', '-destination', 'generic/platform=iOS Simulator', '-derivedDataPath', join(cache, 'build'), '-quiet'], { stdio: 'inherit' });
		}
		return join(products, built()!);
	}

	async start(): Promise<void> {
		this.dir = join(process.env.TMPDIR ?? '/tmp', `ns-ui-driver-${this.udid}`);
		rmSync(this.dir, { recursive: true, force: true });
		mkdirSync(this.dir, { recursive: true });
		const child = (this.child = spawn('xcodebuild', ['test-without-building', '-xctestrun', this.xctestrun(), '-destination', `id=${this.udid}`, '-only-testing:UIDriverTests/Driver/testServe'], { env: { ...process.env, TEST_RUNNER_DRIVER_DIR: this.dir }, stdio: 'ignore', detached: true }));
		child.unref();
		for (let waited = 0; !existsSync(join(this.dir, 'ready')); waited += 0.3) {
			if (child.exitCode !== null || waited > 180) throw new Error(`the UI driver did not start on ${this.udid}`);
			await sleep(0.3);
		}
	}

	async send(command: Record<string, unknown>, timeout = 30): Promise<string> {
		const id = `${process.pid}-${String(++this.n).padStart(6, '0')}`;
		const tmp = join(this.dir, `.cmd-${id}`);
		writeFileSync(tmp, JSON.stringify(command));
		renameSync(tmp, join(this.dir, `cmd-${id}.json`));
		const done = join(this.dir, `done-${id}`);
		for (let waited = 0; !existsSync(done); waited += 0.02) {
			if (waited > timeout) throw new Error(`the UI driver did not answer ${JSON.stringify(command)}`);
			await sleep(0.02);
		}
		const result = readFileSync(done, 'utf8');
		rmSync(done);
		if (result !== 'ok' && !result.startsWith('ok:')) throw new Error(`${JSON.stringify(command)}: ${result}`);
		return result;
	}

	/** A command, retried once on a new driver when it goes unanswered: XCUITest can wait on an app's idle state indefinitely. */
	async run(command: Record<string, unknown>): Promise<string> {
		try {
			return await this.send(command);
		} catch (e) {
			if (!String(e).includes('did not answer')) throw e;
			this.kill();
			await this.start();
			return await this.send(command);
		}
	}

	async stop(): Promise<void> {
		const answered =
			this.dir &&
			existsSync(join(this.dir, 'ready')) &&
			(await this.send({ op: 'stop' }, 10).then(
				() => true,
				() => false,
			));
		if (!answered) this.kill();
	}

	/** Ends a driver that no longer answers: its xcodebuild and the runner it left on the device, which would otherwise hold the device. */
	private kill(): void {
		if (this.child?.pid && this.child.exitCode === null)
			try {
				process.kill(-this.child.pid, 'SIGKILL');
			} catch {}
		this.child = null;
		try {
			simctl('terminate', this.udid, 'org.nativescript.uidriver.UIDriverTests.xctrunner');
		} catch {}
	}
}

/** Whether the iOS app is still running on the simulator. */
function runningIos(udid: string, bundle: string): boolean {
	return simctl('spawn', udid, 'launchctl', 'list').includes(`UIKitApplication:${bundle}`);
}

/** Whether two consecutive frames are perceptually settled (allowing subtle localized ambient animations like gradient shimmers or cursors). */
function frameSettled(prev: DecodedPng, now: DecodedPng, ignoreTopFraction: number): boolean {
	const { result } = compareDecodedPng(prev, now, { channelTolerance: 4, ignoreTopFraction, ignoreBottomFraction: 0.02 });
	return result.diffPercent <= 0.15 || (result.diffPercent <= 6 && result.maxChannelDelta <= 28);
}

/** A screenshot once the screen stops changing (an animation finished), or after a few tries. */
async function settledShotIos(udid: string, file: string, maxTries = 8, intervalSec = 0.35): Promise<number> {
	const started = Date.now();
	let previous: Buffer | null = null;
	let previousImg: DecodedPng | null = null;
	for (let tries = 0; tries < maxTries; tries++) {
		screenshotIos(udid, file);
		const now = readFileSync(file);
		if (previous && now.equals(previous)) return Date.now() - started;
		const img = decodePng(file);
		if (previousImg && frameSettled(previousImg, img, 0.06)) return Date.now() - started;
		previous = now;
		previousImg = img;
		await sleep(intervalSec);
	}
	return Date.now() - started;
}

/** Captures an Android emulator screenshot to `file` via `adb exec-out screencap -p`. */
function screenshotAndroid(serial: string, file: string): Buffer {
	const buf = adbRaw(serial, 'exec-out', 'screencap', '-p');
	writeFileSync(file, buf);
	return buf;
}

async function settledShotAndroid(serial: string, file: string, maxTries = 8, intervalSec = 0.35): Promise<number> {
	const started = Date.now();
	let previous: Buffer | null = null;
	let previousImg: DecodedPng | null = null;
	for (let tries = 0; tries < maxTries; tries++) {
		const now = screenshotAndroid(serial, file);
		if (previous && now.equals(previous)) return Date.now() - started;
		const img = decodePng(file);
		if (previousImg && frameSettled(previousImg, img, 0.04)) return Date.now() - started;
		previous = now;
		previousImg = img;
		await sleep(intervalSec);
	}
	return Date.now() - started;
}

const bundleId = (app: string) => execFileSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', join(app, 'Info.plist')], { encoding: 'utf8' }).trim();
const executableName = (app: string) => execFileSync('plutil', ['-extract', 'CFBundleExecutable', 'raw', join(app, 'Info.plist')], { encoding: 'utf8' }).trim();

/** Reads the Android package ID from an APK using `aapt2` (from Android build-tools) or `apkanalyzer`, falling back to `dumpsys` after install. */
function apkPackageId(apk: string): string | null {
	const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? join(homedir(), 'Library', 'Android', 'sdk');
	const bt = join(sdk, 'build-tools');
	if (existsSync(bt)) {
		const versions = readdirSync(bt).sort(compareVersions).reverse();
		for (const v of versions) {
			const aapt2 = join(bt, v, process.platform === 'win32' ? 'aapt2.exe' : 'aapt2');
			if (existsSync(aapt2)) {
				try {
					const out = execFileSync(aapt2, ['dump', 'badging', apk], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
					const m = /package:\s+name='([^']+)'/.exec(out);
					if (m) return m[1];
				} catch {}
			}
		}
	}
	return null;
}

/** Measures cold launch (first real content frame past splash) and TTI (settled screen) on iOS Simulator, plus parses `NS_VERIFY_STARTUP` logs. */
async function measureIosLaunch(udid: string, app: string, runs: number, out: string, label: string): Promise<LaunchMetrics> {
	const bundle = bundleId(app);
	const exec = executableName(app);
	const samples: LaunchRunSample[] = [];
	let startup: StartupProfile | undefined;
	const probeFile = join(out, `.probe-${label}.png`);
	const preFile = join(out, `.pre-${label}.png`);
	const perfStdout = join(out, `.perf-${label}.stdout.log`);
	const perfStderr = join(out, `.perf-${label}.stderr.log`);
	let collectedLogs = '';

	for (let r = 0; r < runs; r++) {
		try {
			simctl('terminate', udid, bundle);
		} catch {}
		rmSync(perfStdout, { force: true });
		rmSync(perfStderr, { force: true });
		await sleep(0.5);
		screenshotIos(udid, preFile);
		const baselineBuf = readFileSync(preFile);
		const baselineImg = decodePng(preFile);

		const t0 = Date.now();
		simctl('launch', `--stdout=${perfStdout}`, `--stderr=${perfStderr}`, udid, bundle);

		let firstPaintMs = 0;
		let contentFrameMs = 0;
		let splashImg: DecodedPng | null = null;
		let prevBuf: Buffer | null = null;
		let prevImg: DecodedPng | null = null;
		let stableCount = 0;
		let ttiMs = 0;
		for (let i = 0; i < 30; i++) {
			screenshotIos(udid, probeFile);
			const nowBuf = readFileSync(probeFile);
			const elapsed = Date.now() - t0;
			const nowImg = decodePng(probeFile);
			if (!firstPaintMs && !nowBuf.equals(baselineBuf)) {
				const dBase = compareDecodedPng(baselineImg, nowImg, { channelTolerance: 4, ignoreTopFraction: 0.06, ignoreBottomFraction: 0.02 }).result;
				if (dBase.diffPercent > 1) {
					firstPaintMs = elapsed;
					splashImg = nowImg;
				}
			} else if (splashImg && !contentFrameMs) {
				// Detect transition from static LaunchScreen storyboard to the app's first rendered content frame.
				const dSplash = compareDecodedPng(splashImg, nowImg, { channelTolerance: 4, ignoreTopFraction: 0.06, ignoreBottomFraction: 0.02 }).result;
				if (dSplash.diffPercent > 3) contentFrameMs = elapsed;
			}
			if (firstPaintMs) {
				const same = (!!prevBuf && nowBuf.equals(prevBuf)) || (!!prevImg && frameSettled(prevImg, nowImg, 0.06));
				if (same) {
					// If we already left the splash screen (or waited >= 2s with no splash change), count as settled.
					if (contentFrameMs || elapsed >= 2000) {
						stableCount++;
						if (stableCount >= 2) {
							ttiMs = elapsed;
							break;
						}
					}
				} else {
					stableCount = 0;
				}
			}
			prevBuf = nowBuf;
			prevImg = nowImg;
			await sleep(0.15);
		}
		const coldLaunchMs = contentFrameMs || firstPaintMs || Date.now() - t0;
		if (!ttiMs) ttiMs = Date.now() - t0;

		for (const f of [perfStdout, perfStderr]) {
			if (existsSync(f)) {
				try {
					collectedLogs += '\n' + readFileSync(f, 'utf8');
				} catch {}
				rmSync(f, { force: true });
			}
		}

		samples.push({ coldLaunchMs: Math.round(coldLaunchMs), ttiMs: Math.round(Math.max(coldLaunchMs, ttiMs)) });
	}
	rmSync(probeFile, { force: true });
	rmSync(preFile, { force: true });
	try {
		simctl('terminate', udid, bundle);
	} catch {}
	await sleep(0.5);
	try {
		const windowSec = Math.max(45, runs * 20);
		collectedLogs += '\n' + simctl('spawn', udid, 'log', 'show', '--last', `${windowSec}s`, '--predicate', `process == "${exec}" AND eventMessage CONTAINS "NS_VERIFY_"`, '--style', 'compact');
	} catch {}
	const parsed = parseStartupLogs(collectedLogs);
	if (parsed) startup = parsed;
	return {
		coldLaunchMs: median(samples.map((s) => s.coldLaunchMs)),
		ttiMs: median(samples.map((s) => s.ttiMs)),
		runs: samples,
		...(startup ? { startup } : {}),
	};
}

/** Measures cold launch (`am start -W` `TotalTime`) and TTI (settled screen) on Android, plus parses `NS_VERIFY_STARTUP` logcat. */
async function measureAndroidLaunch(serial: string, pkg: string, activity: string, runs: number, out: string, label: string): Promise<LaunchMetrics> {
	const samples: LaunchRunSample[] = [];
	let startup: StartupProfile | undefined;
	const probeFile = join(out, `.probe-${label}.png`);

	for (let r = 0; r < runs; r++) {
		try {
			adb(serial, 'shell', 'am', 'force-stop', pkg);
		} catch {}
		try {
			adb(serial, 'shell', 'input', 'keyevent', 'KEYCODE_HOME');
		} catch {}
		await sleep(0.5);
		try {
			adb(serial, 'logcat', '-c');
		} catch {}

		const t0 = Date.now();
		const startOut = adb(serial, 'shell', 'am', 'start', '-W', '-n', activity);
		const totalMatch = /TotalTime:\s*(\d+)/.exec(startOut);
		const amLaunchMs = totalMatch ? Number(totalMatch[1]) : Date.now() - t0;

		let prevBuf: Buffer | null = null;
		let prevImg: DecodedPng | null = null;
		let stableCount = 0;
		let ttiMs = 0;
		for (let i = 0; i < 25; i++) {
			const now = screenshotAndroid(serial, probeFile);
			const elapsed = Date.now() - t0;
			const nowImg = decodePng(probeFile);
			if ((prevBuf && now.equals(prevBuf)) || (prevImg && frameSettled(prevImg, nowImg, 0.04))) {
				stableCount++;
				if (stableCount >= 2) {
					ttiMs = elapsed;
					break;
				}
			} else {
				stableCount = 0;
			}
			prevBuf = now;
			prevImg = nowImg;
			await sleep(0.2);
		}
		if (!ttiMs) ttiMs = Date.now() - t0;

		try {
			const logOut = adb(serial, 'logcat', '-d', '-s', 'NSVerify:I');
			const parsed = parseStartupLogs(logOut);
			if (parsed) startup = parsed;
		} catch {}

		samples.push({ coldLaunchMs: Math.round(amLaunchMs), ttiMs: Math.round(Math.max(amLaunchMs, ttiMs)) });
	}
	rmSync(probeFile, { force: true });
	try {
		adb(serial, 'shell', 'am', 'force-stop', pkg);
	} catch {}
	return {
		coldLaunchMs: median(samples.map((s) => s.coldLaunchMs)),
		ttiMs: median(samples.map((s) => s.ttiMs)),
		runs: samples,
		...(startup ? { startup } : {}),
	};
}

/** Extracts exception type + top stack frames from the newest macOS Simulator `.ips` crash report for `execName`. */
function latestIosCrashSummary(execName: string, sinceMs: number): string | null {
	try {
		const dir = join(homedir(), 'Library', 'Logs', 'DiagnosticReports');
		if (!existsSync(dir)) return null;
		const prefix = `${execName}-`;
		const matches = readdirSync(dir)
			.filter((f) => f.startsWith(prefix) && f.endsWith('.ips'))
			.map((f) => ({ file: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
			.filter((e) => e.mtime >= sinceMs - 3000)
			.sort((a, b) => b.mtime - a.mtime);
		if (!matches.length) return null;
		const text = readFileSync(matches[0].file, 'utf8');
		const nl = text.indexOf('\n');
		if (nl < 0) return null;
		const data = JSON.parse(text.slice(nl + 1));
		const exc = data.exception?.type ? `${data.exception.type}${data.exception.signal ? `/${data.exception.signal}` : ''}` : 'crash';
		const faultIdx = Number(data.faultingThread ?? 0);
		const frames: any[] = data.threads?.[faultIdx]?.frames ?? [];
		const top = frames
			.slice(0, 4)
			.map((fr) => {
				const sym = String(fr.symbol ?? '').trim();
				const loc = fr.sourceFile ? ` (${fr.sourceFile}${fr.sourceLine ? `:${fr.sourceLine}` : ''})` : '';
				return sym ? `${sym}${loc}` : '';
			})
			.filter(Boolean)
			.join(' <- ');
		return top ? `${exc}: ${top}` : exc;
	} catch {
		return null;
	}
}

/** Extracts top FATAL EXCEPTION lines from Android logcat output. */
function latestAndroidCrashSummary(logText: string): string | null {
	const lines = logText.split(/\r?\n/);
	const idx = lines.findIndex((l) => /FATAL EXCEPTION|AndroidRuntime.*Exception/i.test(l));
	if (idx < 0) return null;
	return lines
		.slice(idx, idx + 4)
		.map((l) => l.replace(/^.*AndroidRuntime:\s*/, '').trim())
		.filter(Boolean)
		.join(' | ')
		.slice(0, 260);
}

const INTERACTIVE_OPS = new Set(['tap', 'taps', 'tapLabel', 'swipe', 'drag', 'type', 'openurl', 'navigate']);
const ANDROID_ALERT_BUTTONS = ['While using the app', 'Allow', 'Only this time', 'Not now', 'OK', "Don't allow", 'Continue', 'Cancel'];

interface RunScreenOptions {
	autoDismissAlerts?: boolean;
	routeScheme?: string;
	setup?: readonly Step[];
	stateFixture?: StateFixture;
}

const IOS_PRIVACY_SERVICE: Record<string, string> = {
	all: 'all',
	calendar: 'calendar',
	camera: 'camera',
	contacts: 'contacts',
	location: 'location-always',
	microphone: 'microphone',
	photos: 'photos',
	reminders: 'reminders',
	motion: 'motion',
};

const ANDROID_PERMISSION_MAP: Record<string, string> = {
	notifications: 'android.permission.POST_NOTIFICATIONS',
	location: 'android.permission.ACCESS_FINE_LOCATION',
	camera: 'android.permission.CAMERA',
	microphone: 'android.permission.RECORD_AUDIO',
	contacts: 'android.permission.READ_CONTACTS',
	calendar: 'android.permission.READ_CALENDAR',
	photos: 'android.permission.READ_MEDIA_IMAGES',
};

function setIosReduceMotion(udid: string, enable: boolean): void {
	try {
		simctl('spawn', udid, 'defaults', 'write', 'com.apple.Accessibility', 'ReduceMotionEnabled', '-bool', enable ? 'true' : 'false');
		simctl('spawn', udid, 'notifyutil', '-p', 'com.apple.accessibility.cache.app.ax');
	} catch {}
}

function setAndroidReduceMotion(serial: string, enable: boolean): void {
	const scale = enable ? '0' : '1';
	for (const key of ['animator_duration_scale', 'transition_animation_scale', 'window_animation_scale']) {
		try {
			adb(serial, 'shell', 'settings', 'put', 'global', key, scale);
		} catch {}
	}
}

/** Applies a deterministic StateFixture (permissions + ApplicationSettings/UserDefaults storage) to an installed iOS app. */
export function applyIosStateFixture(udid: string, bundle: string, fixture: StateFixture): { permissions: number; storageKeys: number } {
	let permissions = 0;
	let storageKeys = 0;
	if (fixture.permissions) {
		for (const [name, state] of Object.entries(fixture.permissions)) {
			const service = IOS_PRIVACY_SERVICE[name.toLowerCase()] ?? name;
			const action = state === 'granted' ? 'grant' : 'revoke';
			try {
				simctl('privacy', udid, action, service, bundle);
				permissions++;
			} catch {}
		}
	}
	if (fixture.storage) {
		for (const [key, value] of Object.entries(fixture.storage)) {
			try {
				if (typeof value === 'boolean') {
					simctl('spawn', udid, 'defaults', 'write', bundle, key, '-bool', value ? 'true' : 'false');
				} else if (typeof value === 'number' && Number.isFinite(value)) {
					simctl('spawn', udid, 'defaults', 'write', bundle, key, Number.isInteger(value) ? '-int' : '-float', String(value));
				} else if (typeof value === 'string') {
					simctl('spawn', udid, 'defaults', 'write', bundle, key, '-string', value);
				} else if (value !== null && value !== undefined) {
					simctl('spawn', udid, 'defaults', 'write', bundle, key, '-string', JSON.stringify(value));
				}
				storageKeys++;
			} catch {}
		}
	}
	return { permissions, storageKeys };
}

/** Applies a deterministic StateFixture (permissions + ApplicationSettings SharedPreferences) to an installed Android app. */
export function applyAndroidStateFixture(serial: string, pkg: string, fixture: StateFixture): { permissions: number; storageKeys: number } {
	let permissions = 0;
	let storageKeys = 0;
	if (fixture.permissions) {
		for (const [name, state] of Object.entries(fixture.permissions)) {
			const perm = ANDROID_PERMISSION_MAP[name.toLowerCase()] ?? name;
			const action = state === 'granted' ? 'grant' : 'revoke';
			try {
				adb(serial, 'shell', 'pm', action, pkg, perm);
				permissions++;
			} catch {}
		}
	}
	if (fixture.storage && Object.keys(fixture.storage).length > 0) {
		const xmlEsc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
		const entries: string[] = [];
		for (const [key, value] of Object.entries(fixture.storage)) {
			if (typeof value === 'boolean') entries.push(`  <boolean name="${xmlEsc(key)}" value="${value ? 'true' : 'false'}" />`);
			else if (typeof value === 'number' && Number.isFinite(value)) entries.push(`  <float name="${xmlEsc(key)}" value="${value}" />`);
			else if (typeof value === 'string') entries.push(`  <string name="${xmlEsc(key)}">${xmlEsc(value)}</string>`);
			else if (value !== null && value !== undefined) entries.push(`  <string name="${xmlEsc(key)}">${xmlEsc(JSON.stringify(value))}</string>`);
			storageKeys++;
		}
		const xml = `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>\n<map>\n${entries.join('\n')}\n</map>\n`;
		try {
			const b64 = Buffer.from(xml, 'utf8').toString('base64');
			adb(serial, 'shell', `run-as ${pkg} sh -c 'mkdir -p shared_prefs && echo "${b64}" | base64 -d > shared_prefs/prefs.db.xml'`);
		} catch {
			storageKeys = 0;
		}
	}
	return { permissions, storageKeys };
}

function buildNavigateUrl(routeScheme: string, rawTarget: string): string {
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawTarget)) return rawTarget;
	const prefix = routeScheme.replace(/\/+$/, '');
	const path = rawTarget.startsWith('/') ? rawTarget : `/${rawTarget}`;
	return `${prefix}${path}`;
}

async function runIos(
	udid: string,
	driver: UIDriver,
	app: string,
	label: 'js' | 'compiled',
	screens: Screen[],
	out: string,
	other: string,
	perfRuns: number,
	keepData: boolean,
	captureLayout: boolean,
	skipInstall = false,
	runOpts: RunScreenOptions = {},
): Promise<{ crashes: string[]; faults: RuntimeFault[]; traces: BehavioralTrace[]; metrics?: LaunchMetrics; startup?: StartupProfile }> {
	const bundle = bundleId(app);
	const exec = executableName(app);
	const autoDismiss = runOpts.autoDismissAlerts !== false;
	const routeScheme = runOpts.routeScheme ?? DEFAULT_VERIFY_ROUTE_SCHEME;
	if (!skipInstall) {
		// A build installed over another of the same id keeps the other's files (desirable with --keep-data for authenticated sessions).
		if (!keepData) {
			try {
				simctl('uninstall', udid, bundle);
			} catch {}
		}
		simctl('install', udid, app);
		if (runOpts.stateFixture) applyIosStateFixture(udid, bundle, runOpts.stateFixture);
	}

	const metrics = perfRuns > 0 ? await measureIosLaunch(udid, app, perfRuns, out, label) : undefined;

	const crashes: string[] = [];
	const faults: RuntimeFault[] = [];
	const traces: BehavioralTrace[] = [];
	let capturedStartup: StartupProfile | undefined = metrics?.startup;
	const allRuns: Array<{ screen: Screen; isSetup?: boolean }> = [];
	if (!skipInstall && runOpts.setup?.length) {
		allRuns.push({ screen: { name: '__setup', steps: [...runOpts.setup] }, isSetup: true });
	}
	for (const s of screens) allRuns.push({ screen: s });

	for (const { screen } of allRuns) {
		const screenStarted = Date.now();
		const stdoutFile = join(out, `.${label}-${screen.name}.stdout.log`);
		const stderrFile = join(out, `.${label}-${screen.name}.stderr.log`);
		rmSync(stdoutFile, { force: true });
		rmSync(stderrFile, { force: true });
		// An app launched over another in front shows a back link to it in the status bar.
		for (const b of [bundle, other])
			try {
				simctl('terminate', udid, b);
			} catch {}
		const launchArgs = ['launch', `--stdout=${stdoutFile}`, `--stderr=${stderrFile}`, udid, bundle];
		try {
			simctl(...launchArgs);
		} catch {
			try {
				simctl('boot', udid);
			} catch {}
			simctl('bootstatus', udid, '-b');
			simctl(...launchArgs);
		}
		const dismissSystemAlert = async (): Promise<boolean> => {
			if (!autoDismiss) return false;
			try {
				const res = await driver.run({ op: 'dismissAlert', app: bundle, scope: 'system' });
				if (res === 'ok:dismissed') {
					await sleep(0.6);
					return true;
				}
			} catch {}
			return false;
		};
		await sleep(2);
		await dismissSystemAlert();
		let crashedInScreen = false;
		for (const [op, ...args] of screen.steps) {
			const stepStarted = Date.now();
			if (op === 'shot') {
				await dismissSystemAlert();
				await settledShotIos(udid, join(out, `${label}-${screen.name}-${args[0]}.png`));
				if (await dismissSystemAlert()) {
					// A late-arriving system alert (e.g. ATT) appeared while frames were settling; recapture cleanly.
					await settledShotIos(udid, join(out, `${label}-${screen.name}-${args[0]}.png`));
				}
				if (captureLayout) {
					try {
						await driver.run({ op: 'tree', app: bundle, out: join(out, `${label}-${screen.name}-${args[0]}.layout.json`) });
					} catch {}
				}
			} else if (op === 'wait') await sleep(Number(args[0]));
			else if (op === 'dismissAlert') {
				const btn = args[0] !== undefined ? String(args[0]) : undefined;
				try {
					const res = await driver.run({ op: 'dismissAlert', app: bundle, scope: btn ? 'any' : 'system', ...(btn ? { button: btn } : {}) });
					if (res === 'ok:dismissed') await sleep(0.5);
				} catch {}
			} else if (op === 'waitFor') {
				const query = String(args[0] ?? '');
				const timeoutSec = Math.max(0.5, Number(args[1] ?? 10));
				const deadline = Date.now() + timeoutSec * 1000;
				const tmpTree = join(out, `.waitfor-tree-${label}.json`);
				let found = false;
				while (Date.now() < deadline) {
					try {
						await driver.run({ op: 'tree', app: bundle, out: tmpTree });
						if (existsSync(tmpTree)) {
							const hit = findNodeByLabel(normalizeLayoutNode(JSON.parse(readFileSync(tmpTree, 'utf8'))), query);
							if (hit) {
								found = true;
								break;
							}
						}
					} catch {}
					await sleep(0.4);
				}
				rmSync(tmpTree, { force: true });
				if (!found) {
					faults.push({ category: 'native-error', severity: 'critical', screen: screen.name, message: `waitFor("${query}") timed out after ${timeoutSec}s`, count: 1 });
				}
			} else if (op === 'tap') {
				await dismissSystemAlert();
				await driver.run({ op: 'tap', x: args[0], y: args[1], duration: args[2] ?? 0 });
			} else if (op === 'taps') await driver.run({ op: 'taps', x: args[0], y: args[1], count: args[2] ?? 2 });
			else if (op === 'tapLabel') {
				await dismissSystemAlert();
				const query = String(args[0] ?? '');
				const tmpTree = join(out, `.tap-tree-${label}.json`);
				let hit: ExploreTarget | null = null;
				try {
					await driver.run({ op: 'tree', app: bundle, out: tmpTree });
					if (existsSync(tmpTree)) {
						hit = findNodeByLabel(normalizeLayoutNode(JSON.parse(readFileSync(tmpTree, 'utf8'))), query);
					}
				} catch {}
				rmSync(tmpTree, { force: true });
				if (!hit) {
					faults.push({ category: 'native-error', severity: 'critical', screen: screen.name, message: `tapLabel("${query}") could not find a matching visible element`, count: 1 });
				} else {
					await driver.run({ op: 'tap', x: hit.x, y: hit.y, duration: 0 });
				}
			} else if (op === 'swipe') await driver.run({ op: 'swipe', x: args[0], y: args[1], toX: args[2], toY: args[3] });
			else if (op === 'drag') await driver.run({ op: 'drag', x: args[0], y: args[1], toX: args[2], toY: args[3], duration: args[4] ?? 0.5 });
			else if (op === 'type') await driver.run({ op: 'type', app: bundle, text: String(args[0]) });
			else if (op === 'openurl') simctl('openurl', udid, String(args[0]));
			else if (op === 'navigate') simctl('openurl', udid, buildNavigateUrl(routeScheme, String(args[0] ?? '/')));
			else throw new Error(`${screen.name}: unknown step ${op}`);

			if (INTERACTIVE_OPS.has(op)) {
				await sleep(0.25);
				if (!runningIos(udid, bundle)) {
					await sleep(0.6);
					const summary = latestIosCrashSummary(exec, stepStarted);
					crashes.push(`${label} crashed during ${screen.name} after ${op}(${args.join(', ')})${summary ? ` — ${summary}` : ''}`);
					crashedInScreen = true;
					break;
				}
			}
		}
		if (!crashedInScreen && !runningIos(udid, bundle)) {
			await sleep(0.5);
			const summary = latestIosCrashSummary(exec, screenStarted);
			crashes.push(`${label} stopped running during ${screen.name}${summary ? ` — ${summary}` : ''}`);
		}
		let combinedLogs = '';
		try {
			const pad2 = (n: number) => String(n).padStart(2, '0');
			const dt = new Date(screenStarted);
			const startStr = `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())} ${pad2(dt.getHours())}:${pad2(dt.getMinutes())}:${pad2(dt.getSeconds())}`;
			combinedLogs += simctl('spawn', udid, 'log', 'show', '--start', startStr, '--predicate', `process == "${exec}"`, '--style', 'compact');
		} catch {}
		for (const f of [stdoutFile, stderrFile]) {
			if (existsSync(f)) {
				try {
					combinedLogs += '\n' + readFileSync(f, 'utf8');
				} catch {}
				rmSync(f, { force: true });
			}
		}
		if (combinedLogs) {
			faults.push(...parseRuntimeFaults(combinedLogs, screen.name));
			traces.push(parseTraceLogs(combinedLogs, { build: label, platform: 'ios', defaultScreen: screen.name }));
			if (!capturedStartup) {
				const parsed = parseStartupLogs(combinedLogs);
				if (parsed) capturedStartup = parsed;
			}
		}
	}
	try {
		simctl('terminate', udid, bundle);
	} catch {}
	if (metrics && !metrics.startup && capturedStartup) metrics.startup = capturedStartup;
	return { crashes, faults, traces, metrics, ...(capturedStartup ? { startup: capturedStartup } : {}) };
}

function setAndroidDemoMode(serial: string, enable: boolean): void {
	try {
		if (enable) {
			adb(serial, 'shell', 'settings', 'put', 'global', 'sysui_demo_allowed', '1');
			adb(serial, 'shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', 'enter');
			adb(serial, 'shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', 'clock', '-e', 'hhmm', '0941');
			adb(serial, 'shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', 'battery', '-e', 'level', '100', '-e', 'plugged', 'false');
			adb(serial, 'shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', 'network', '-e', 'wifi', 'show', '-e', 'level', '4', '-e', 'mobile', 'show', '-e', 'datatype', 'none', '-e', 'level', '4');
			adb(serial, 'shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', 'notifications', '-e', 'visible', 'false');
		} else {
			adb(serial, 'shell', 'am', 'broadcast', '-a', 'com.android.systemui.demo', '-e', 'command', 'exit');
		}
	} catch {}
}

function androidRunning(serial: string, pkg: string): boolean {
	try {
		return adb(serial, 'shell', 'pidof', pkg).trim().length > 0;
	} catch {
		return false;
	}
}

function dumpAndroidTree(serial: string): LayoutNode | null {
	try {
		adbTimed(serial, 5_000, 'shell', 'rm', '-f', '/sdcard/ns-verify-tree.xml');
		adbTimed(serial, 10_000, 'shell', 'uiautomator', 'dump', '--compressed', '/sdcard/ns-verify-tree.xml');
		const xml = adbTimed(serial, 10_000, 'exec-out', 'cat', '/sdcard/ns-verify-tree.xml');
		return xml.includes('<hierarchy') ? parseAndroidUiAutomatorXml(xml) : null;
	} catch {
		return null;
	}
}

async function runAndroid(
	serial: string,
	apk: string,
	label: 'js' | 'compiled',
	screens: Screen[],
	out: string,
	perfRuns: number,
	keepData: boolean,
	captureLayout: boolean,
	skipInstall = false,
	runOpts: RunScreenOptions = {},
): Promise<{ crashes: string[]; faults: RuntimeFault[]; traces: BehavioralTrace[]; metrics?: LaunchMetrics; startup?: StartupProfile }> {
	const pkg = apkPackageId(apk);
	if (!pkg) throw new Error(`${apk}: could not determine Android package ID (ensure Android build-tools with aapt2 is installed)`);
	const autoDismiss = runOpts.autoDismissAlerts !== false;
	const routeScheme = runOpts.routeScheme ?? DEFAULT_VERIFY_ROUTE_SCHEME;
	if (!skipInstall) {
		// Keep the emulator display awake and unlocked so `am start -W`, `screencap`, and `uiautomator` never stall behind a sleeping screen or keyguard.
		for (const cmd of [
			['shell', 'svc', 'power', 'stayon', 'true'],
			['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'],
			['shell', 'wm', 'dismiss-keyguard'],
		]) {
			try {
				adbTimed(serial, 10_000, ...cmd);
			} catch {}
		}
		if (!keepData) {
			try {
				adb(serial, 'uninstall', pkg);
			} catch {}
		}
		adbTimed(serial, 180_000, 'install', '-r', apk);
		if (runOpts.stateFixture) applyAndroidStateFixture(serial, pkg, runOpts.stateFixture);
	}
	const resolved = adb(serial, 'shell', 'cmd', 'package', 'resolve-activity', '--brief', pkg).trim().split(/\r?\n/).pop()!.trim();
	const activity = resolved.includes('/') ? resolved : `${pkg}/com.tns.NativeScriptActivity`;

	const metrics = perfRuns > 0 ? await measureAndroidLaunch(serial, pkg, activity, perfRuns, out, label) : undefined;

	const crashes: string[] = [];
	const faults: RuntimeFault[] = [];
	const traces: BehavioralTrace[] = [];
	let capturedStartup: StartupProfile | undefined = metrics?.startup;
	const allRuns: Array<{ screen: Screen; isSetup?: boolean }> = [];
	if (!skipInstall && runOpts.setup?.length) {
		allRuns.push({ screen: { name: '__setup', steps: [...runOpts.setup] }, isSetup: true });
	}
	for (const s of screens) allRuns.push({ screen: s });

	const dismissAndroidAlert = (button?: string): boolean => {
		const tree = dumpAndroidTree(serial);
		if (!tree) return false;
		const candidates = button ? [button] : ANDROID_ALERT_BUTTONS;
		for (const b of candidates) {
			const hit = findNodeByLabel(tree, b);
			if (hit && /Button/i.test(hit.type)) {
				adb(serial, 'shell', 'input', 'tap', String(hit.x), String(hit.y));
				return true;
			}
		}
		return false;
	};

	for (const { screen } of allRuns) {
		try {
			adb(serial, 'shell', 'am', 'force-stop', pkg);
		} catch {}
		try {
			adb(serial, 'logcat', '-c');
		} catch {}
		adb(serial, 'shell', 'am', 'start', '-W', '-n', activity);
		await sleep(2);
		if (autoDismiss) {
			try {
				if (dismissAndroidAlert()) await sleep(0.4);
			} catch {}
		}
		let crashedInScreen = false;
		for (const [op, ...args] of screen.steps) {
			if (op === 'shot') {
				await settledShotAndroid(serial, join(out, `${label}-${screen.name}-${args[0]}.png`));
				if (captureLayout) {
					const tree = dumpAndroidTree(serial);
					if (tree) writeFileSync(join(out, `${label}-${screen.name}-${args[0]}.layout.json`), JSON.stringify(tree));
				}
			} else if (op === 'wait') await sleep(Number(args[0]));
			else if (op === 'dismissAlert') {
				dismissAndroidAlert(args[0] !== undefined ? String(args[0]) : undefined);
			} else if (op === 'waitFor') {
				const query = String(args[0] ?? '');
				const timeoutSec = Math.max(0.5, Number(args[1] ?? 10));
				const deadline = Date.now() + timeoutSec * 1000;
				let found = false;
				while (Date.now() < deadline) {
					const tree = dumpAndroidTree(serial);
					if (tree && findNodeByLabel(tree, query)) {
						found = true;
						break;
					}
					await sleep(0.4);
				}
				if (!found) {
					faults.push({ category: 'native-error', severity: 'critical', screen: screen.name, message: `waitFor("${query}") timed out after ${timeoutSec}s`, count: 1 });
				}
			} else if (op === 'tap') adb(serial, 'shell', 'input', 'tap', String(args[0]), String(args[1]));
			else if (op === 'tapLabel') {
				const query = String(args[0] ?? '');
				const tree = dumpAndroidTree(serial);
				const hit = tree ? findNodeByLabel(tree, query) : null;
				if (!hit) {
					faults.push({ category: 'native-error', severity: 'critical', screen: screen.name, message: `tapLabel("${query}") could not find a matching visible element`, count: 1 });
				} else {
					adb(serial, 'shell', 'input', 'tap', String(hit.x), String(hit.y));
				}
			} else if (op === 'taps') {
				const count = Number(args[2] ?? 2);
				for (let k = 0; k < count; k++) {
					adb(serial, 'shell', 'input', 'tap', String(args[0]), String(args[1]));
					await sleep(0.08);
				}
			} else if (op === 'swipe' || op === 'drag') {
				const durMs = Math.round(Number(args[4] ?? (op === 'drag' ? 0.5 : 0.2)) * 1000);
				adb(serial, 'shell', 'input', 'swipe', String(args[0]), String(args[1]), String(args[2]), String(args[3]), String(durMs));
			} else if (op === 'type') {
				const raw = String(args[0]);
				const escaped = `'${raw.replace(/\s/g, '%s').replace(/'/g, "'\\''")}'`;
				adb(serial, 'shell', 'input', 'text', escaped);
			} else if (op === 'openurl') {
				adb(serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', String(args[0]));
			} else if (op === 'navigate') {
				adb(serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', buildNavigateUrl(routeScheme, String(args[0] ?? '/')));
			} else throw new Error(`${screen.name}: unknown step ${op}`);

			if (INTERACTIVE_OPS.has(op)) {
				await sleep(0.25);
				if (!androidRunning(serial, pkg)) {
					let logOut = '';
					try {
						logOut = adb(serial, 'logcat', '-d');
					} catch {}
					const summary = latestAndroidCrashSummary(logOut);
					crashes.push(`${label} crashed during ${screen.name} after ${op}(${args.join(', ')})${summary ? ` — ${summary}` : ''}`);
					crashedInScreen = true;
					break;
				}
			}
		}
		let logOut = '';
		try {
			logOut = adb(serial, 'logcat', '-d');
		} catch {}
		if (!crashedInScreen && !androidRunning(serial, pkg)) {
			const summary = latestAndroidCrashSummary(logOut);
			crashes.push(`${label} stopped running during ${screen.name}${summary ? ` — ${summary}` : ''}`);
		}
		if (logOut) {
			faults.push(...parseRuntimeFaults(logOut, screen.name));
			traces.push(parseTraceLogs(logOut, { build: label, platform: 'android', defaultScreen: screen.name }));
			if (!capturedStartup) {
				const parsed = parseStartupLogs(logOut);
				if (parsed) capturedStartup = parsed;
			}
		}
	}
	try {
		adb(serial, 'shell', 'am', 'force-stop', pkg);
	} catch {}
	if (metrics && !metrics.startup && capturedStartup) metrics.startup = capturedStartup;
	return { crashes, faults, traces, metrics, ...(capturedStartup ? { startup: capturedStartup } : {}) };
}

/** Synthesizes bounded stateful exploration probes from captured JS layout trees using ExplorationGraph. */
function buildStatefulExploreWave(
	graph: ExplorationGraph,
	sourceScreens: readonly Screen[],
	out: string,
	maxPerScreen: number,
	depth: number,
	maxDepth: number,
): SynthesizedExploreScreen[] {
	const extra: SynthesizedExploreScreen[] = [];
	for (const screen of sourceScreens) {
		const lastShotIdx = screen.steps.map(([op], i) => (op === 'shot' ? i : -1)).filter((i) => i >= 0).pop();
		if (lastShotIdx === undefined) continue;
		const shotName = String(screen.steps[lastShotIdx][1]);
		const layoutFile = join(out, `js-${screen.name}-${shotName}.layout.json`);
		if (!existsSync(layoutFile)) continue;
		try {
			const tree = normalizeLayoutNode(JSON.parse(readFileSync(layoutFile, 'utf8')));
			const prefixSteps = screen.steps.slice(0, lastShotIdx).filter(([op]) => op !== 'shot');
			const expanded = expandStateProbes(graph, screen.name, tree, prefixSteps, depth, { maxTargetsPerState: maxPerScreen, maxDepth });
			extra.push(...expanded.probes);
		} catch {}
	}
	return extra;
}

export async function verifyWithReport(o: VerifyOptions): Promise<{ ok: boolean; outcome: VerificationOutcome; report: VerifyReport }> {
	const platform: 'ios' | 'android' = o.platform ?? (o.compiled.endsWith('.apk') || o.js.endsWith('.apk') ? 'android' : 'ios');
	if (platform === 'ios') {
		for (const app of [o.js, o.compiled]) if (!existsSync(join(app, 'Info.plist'))) throw new Error(`${app} is not a built .app`);
	} else {
		for (const apk of [o.js, o.compiled]) if (!existsSync(apk)) throw new Error(`${apk} does not exist`);
	}

	let replayedSession: VerificationSession | undefined;
	let screens: Screen[];
	let setupSteps: Step[] | undefined;
	let stepsAutoDismiss: boolean | undefined;
	let stepsRouteScheme: string | undefined;
	let stepsRouteParams: Record<string, string> | undefined;
	let stepsStateFixture: string | undefined;
	let stepsReduceMotion: boolean | undefined;
	if (o.replay) {
		replayedSession = loadVerificationSession(o.replay);
		screens = resolveSessionForPlatform(replayedSession, platform).screens;
	} else if (o.steps) {
		const raw = JSON.parse(readFileSync(o.steps, 'utf8'));
		screens = Array.isArray(raw.screens) ? raw.screens : [];
		if (Array.isArray(raw.setup) && raw.setup.length) setupSteps = raw.setup;
		if (typeof raw.autoDismissAlerts === 'boolean') stepsAutoDismiss = raw.autoDismissAlerts;
		if (typeof raw.routeScheme === 'string' && raw.routeScheme.trim()) stepsRouteScheme = raw.routeScheme.trim();
		if (raw.routeParams && typeof raw.routeParams === 'object') stepsRouteParams = raw.routeParams;
		if (typeof raw.stateFixture === 'string' && raw.stateFixture.trim()) stepsStateFixture = resolve(o.appDir ?? process.cwd(), raw.stateFixture.trim());
		if (typeof raw.reduceMotion === 'boolean') stepsReduceMotion = raw.reduceMotion;
	} else {
		screens = [];
	}

	const routeManifest = o.appDir && existsSync(o.appDir) ? discoverProjectRoutes(o.appDir) : undefined;
	if (o.routes && routeManifest && routeManifest.routes.length > 0) {
		const sweepScreens = buildRouteSweepScreens(routeManifest, {
			selection: o.routes,
			routeParams: stepsRouteParams,
		});
		for (const sw of sweepScreens) screens.push({ name: sw.name, steps: sw.steps });
	}
	if (!screens.length) {
		screens = [
			{
				name: 'launch',
				steps: [
					['wait', 2],
					['shot', 'screen'],
				],
			},
		];
	}

	if (o.heldOut) {
		const heldOut = generateHeldOutScenarios(screens);
		for (const sc of heldOut) {
			screens.push({ name: sc.name, steps: sc.steps });
		}
	}

	mkdirSync(o.out, { recursive: true });
	const perfRuns = o.runs ?? 2;
	const keepData = !!o.keepData;
	const captureLayout = o.layoutDiff !== false || !!o.explore;
	const autoDismissAlerts = o.autoDismissAlerts ?? stepsAutoDismiss ?? true;
	const routeScheme = o.routeScheme ?? stepsRouteScheme ?? DEFAULT_VERIFY_ROUTE_SCHEME;
	const reduceMotion = o.reduceMotion ?? stepsReduceMotion ?? false;
	const stateFixturePath = o.stateFixture ?? stepsStateFixture;
	const stateFixture = stateFixturePath ? loadStateFixture(stateFixturePath) : undefined;
	const stateFixtureMeta = stateFixture
		? {
				id: stateFixture.id,
				hash: hashStateFixture(stateFixture),
				storageKeys: Object.keys(stateFixture.storage ?? {}).length,
				permissions: Object.keys(stateFixture.permissions ?? {}).length,
			}
		: undefined;
	const runOpts: RunScreenOptions = {
		autoDismissAlerts,
		routeScheme,
		...(setupSteps ? { setup: setupSteps } : {}),
		...(stateFixture ? { stateFixture } : {}),
	};
	const exploreDepth = Math.max(1, o.exploreDepth ?? 1);
	const explorationGraph = o.explore && o.explore > 0 ? new ExplorationGraph() : undefined;
	let crashes: string[] = [];
	let jsFaults: RuntimeFault[] = [];
	let compFaults: RuntimeFault[] = [];
	const jsTraces: BehavioralTrace[] = [];
	const compTraces: BehavioralTrace[] = [];
	let jsMetrics: LaunchMetrics | undefined;
	let compiledMetrics: LaunchMetrics | undefined;

	if (platform === 'ios') {
		const made = !o.device;
		const udid = o.device ?? makeDevice();
		const driver = new UIDriver(udid);
		try {
			try {
				simctl('boot', udid);
			} catch {}
			simctl('bootstatus', udid, '-b');
			// The clock and the signal would differ between two runs.
			simctl('status_bar', udid, 'override', '--time', '9:41', '--batteryState', 'charged', '--batteryLevel', '100', '--cellularBars', '4', '--wifiBars', '3');
			if (reduceMotion) setIosReduceMotion(udid, true);
			const needsDriver =
				captureLayout ||
				autoDismissAlerts ||
				!!o.explore ||
				!!setupSteps?.length ||
				screens.some((s) => s.steps.some(([op]) => ['tap', 'taps', 'tapLabel', 'swipe', 'drag', 'type', 'dismissAlert', 'waitFor'].includes(op)));
			if (needsDriver) await driver.start();
			const jsRes = await runIos(udid, driver, o.js, 'js', screens, o.out, bundleId(o.compiled), perfRuns, keepData, captureLayout, false, runOpts);
			jsFaults.push(...jsRes.faults);
			jsTraces.push(...jsRes.traces);
			crashes.push(...jsRes.crashes);
			jsMetrics = jsRes.metrics;
			if (o.explore && o.explore > 0 && explorationGraph) {
				let frontier: Screen[] = [...screens];
				for (let d = 0; d < exploreDepth && frontier.length > 0; d++) {
					const wave = buildStatefulExploreWave(explorationGraph, frontier, o.out, o.explore, d, exploreDepth);
					if (!wave.length) break;
					const waveScreens: Screen[] = wave.map((p) => ({ name: p.name, steps: p.steps }));
					screens.push(...waveScreens);
					const jsExplore = await runIos(udid, driver, o.js, 'js', waveScreens, o.out, bundleId(o.compiled), 0, true, captureLayout, true, { autoDismissAlerts, routeScheme });
					jsFaults.push(...jsExplore.faults);
					jsTraces.push(...jsExplore.traces);
					crashes.push(...jsExplore.crashes);
					const nextFrontier: Screen[] = [];
					for (const probe of wave) {
						const afterLayout = join(o.out, `js-${probe.name}-after.layout.json`);
						if (!existsSync(afterLayout)) continue;
						try {
							const afterTree = normalizeLayoutNode(JSON.parse(readFileSync(afterLayout, 'utf8')));
							const outcome = recordProbeOutcome(explorationGraph, probe, afterTree);
							if (outcome.isNewState) nextFrontier.push({ name: probe.name, steps: probe.steps });
						} catch {}
					}
					frontier = nextFrontier;
				}
			}
			const compRes = await runIos(udid, driver, o.compiled, 'compiled', screens, o.out, bundleId(o.js), perfRuns, keepData, captureLayout, false, runOpts);
			compFaults.push(...compRes.faults);
			compTraces.push(...compRes.traces);
			crashes.push(...compRes.crashes);
			compiledMetrics = compRes.metrics;
		} finally {
			await driver.stop();
			try {
				simctl('status_bar', udid, 'clear');
			} catch {}
			if (reduceMotion && !made) setIosReduceMotion(udid, false);
			if (made) {
				try {
					simctl('shutdown', udid);
				} catch {}
				try {
					simctl('delete', udid);
				} catch {}
			}
		}
	} else {
		const serial = o.device ?? findAndroidDevice();
		setAndroidDemoMode(serial, true);
		if (reduceMotion) setAndroidReduceMotion(serial, true);
		try {
			const jsRes = await runAndroid(serial, o.js, 'js', screens, o.out, perfRuns, keepData, captureLayout, false, runOpts);
			jsFaults.push(...jsRes.faults);
			jsTraces.push(...jsRes.traces);
			crashes.push(...jsRes.crashes);
			jsMetrics = jsRes.metrics;
			if (o.explore && o.explore > 0 && explorationGraph) {
				let frontier: Screen[] = [...screens];
				for (let d = 0; d < exploreDepth && frontier.length > 0; d++) {
					const wave = buildStatefulExploreWave(explorationGraph, frontier, o.out, o.explore, d, exploreDepth);
					if (!wave.length) break;
					const waveScreens: Screen[] = wave.map((p) => ({ name: p.name, steps: p.steps }));
					screens.push(...waveScreens);
					const jsExplore = await runAndroid(serial, o.js, 'js', waveScreens, o.out, 0, true, captureLayout, true, { autoDismissAlerts, routeScheme });
					jsFaults.push(...jsExplore.faults);
					jsTraces.push(...jsExplore.traces);
					crashes.push(...jsExplore.crashes);
					const nextFrontier: Screen[] = [];
					for (const probe of wave) {
						const afterLayout = join(o.out, `js-${probe.name}-after.layout.json`);
						if (!existsSync(afterLayout)) continue;
						try {
							const afterTree = normalizeLayoutNode(JSON.parse(readFileSync(afterLayout, 'utf8')));
							const outcome = recordProbeOutcome(explorationGraph, probe, afterTree);
							if (outcome.isNewState) nextFrontier.push({ name: probe.name, steps: probe.steps });
						} catch {}
					}
					frontier = nextFrontier;
				}
			}
			const compRes = await runAndroid(serial, o.compiled, 'compiled', screens, o.out, perfRuns, keepData, captureLayout, false, runOpts);
			compFaults.push(...compRes.faults);
			compTraces.push(...compRes.traces);
			crashes.push(...compRes.crashes);
			compiledMetrics = compRes.metrics;
		} finally {
			if (reduceMotion) setAndroidReduceMotion(serial, false);
			setAndroidDemoMode(serial, false);
		}
	}

	const compareOpts: CompareOptions = {
		channelTolerance: o.channelTolerance ?? 0,
		ignoreTopFraction: platform === 'ios' ? 0.06 : 0.04,
		ignoreBottomFraction: 0.02,
	};
	const shots: ShotReport[] = [];
	const stuckTransitions: StuckTransition[] = [];
	const evidenceIssues: EvidenceIssue[] = [];
	let expectedShots = 0;

	for (const screen of screens) {
		let prevShotName: string | null = null;
		let prevJsImg: DecodedPng | null = null;
		let prevCompImg: DecodedPng | null = null;
		let actionsSincePrev: string[] = [];
		for (const [op, ...stepArgs] of screen.steps) {
			if (INTERACTIVE_OPS.has(op)) {
				actionsSincePrev.push(`${op}(${stepArgs.join(', ')})`);
				continue;
			}
			if (op !== 'shot') continue;
			expectedShots++;
			const name = String(stepArgs[0]);
			const jsPng = join(o.out, `js-${screen.name}-${name}.png`);
			const compPng = join(o.out, `compiled-${screen.name}-${name}.png`);
			const hasJsPng = existsSync(jsPng);
			const hasCompPng = existsSync(compPng);
			if (!hasJsPng || !hasCompPng) {
				const missingSide = !hasJsPng && !hasCompPng ? 'both JS and compiled' : !hasJsPng ? 'JS' : 'compiled';
				evidenceIssues.push({
					kind: 'missing-screenshot',
					screen: screen.name,
					shot: name,
					detail: `Missing ${missingSide} screenshot for ${screen.name}/${name}`,
				});
				prevShotName = null;
				prevJsImg = null;
				prevCompImg = null;
				actionsSincePrev = [];
				continue;
			}
			const diffPng = join(o.out, `diff-${screen.name}-${name}.png`);
			const compareImg = join(o.out, `compare-${screen.name}-${name}.png`);
			const res = compareAndRenderDiff(jsPng, compPng, diffPng, compareImg, compareOpts);
			const jsDecoded = decodePng(jsPng);
			const compDecoded = decodePng(compPng);
			const jsBlank = analyzeBlankScreen(jsDecoded, { ignoreTopFraction: compareOpts.ignoreTopFraction, ignoreBottomFraction: 0.04 });
			const compBlank = analyzeBlankScreen(compDecoded, { ignoreTopFraction: compareOpts.ignoreTopFraction, ignoreBottomFraction: 0.04 });

			let layout: LayoutDiffSummary | undefined;
			const jsLayoutFile = join(o.out, `js-${screen.name}-${name}.layout.json`);
			const compLayoutFile = join(o.out, `compiled-${screen.name}-${name}.layout.json`);
			if (captureLayout) {
				const hasJsLayout = existsSync(jsLayoutFile);
				const hasCompLayout = existsSync(compLayoutFile);
				if (!hasJsLayout || !hasCompLayout) {
					const missingSide = !hasJsLayout && !hasCompLayout ? 'both JS and compiled' : !hasJsLayout ? 'JS' : 'compiled';
					evidenceIssues.push({
						kind: 'missing-layout',
						screen: screen.name,
						shot: name,
						detail: `Missing ${missingSide} layout tree for ${screen.name}/${name}`,
					});
				} else {
					try {
						const jsTree = normalizeLayoutNode(JSON.parse(readFileSync(jsLayoutFile, 'utf8')));
						const compTree = normalizeLayoutNode(JSON.parse(readFileSync(compLayoutFile, 'utf8')));
						const rootH = jsTree.frame.height || (platform === 'ios' ? 852 : res.height);
						layout = diffLayoutTrees(jsTree, compTree, {
							positionTolerance: platform === 'ios' ? 2 : 4,
							sizeTolerance: platform === 'ios' ? 2 : 4,
							ignoreTopPx: platform === 'ios' ? Math.round(rootH * 0.06) : Math.round(rootH * 0.04),
							ignoreBottomY: Math.round(rootH * 0.98),
						});
					} catch (err) {
						evidenceIssues.push({
							kind: 'layout-parse-error',
							screen: screen.name,
							shot: name,
							detail: `Failed to parse layout tree for ${screen.name}/${name}: ${(err as Error).message}`,
						});
					}
				}
			}
			const compiledBlank = compBlank.isBlank && !jsBlank.isBlank;
			const layoutCollapsed = !!layout && layout.jsNodes >= 4 && layout.compiledNodes <= Math.max(1, Math.floor(layout.jsNodes * 0.25));
			const blankScreen: BlankScreenInfo | undefined =
				compiledBlank || layoutCollapsed ? { jsUniformPct: jsBlank.uniformPercent, compiledUniformPct: compBlank.uniformPercent, compiledBlank, layoutCollapsed } : undefined;

			if (prevShotName && prevJsImg && prevCompImg && actionsSincePrev.length) {
				const jsDelta = compareDecodedPng(prevJsImg, jsDecoded, { channelTolerance: 4, ignoreTopFraction: compareOpts.ignoreTopFraction, ignoreBottomFraction: 0.04 }).result.diffPercent;
				const compDelta = compareDecodedPng(prevCompImg, compDecoded, { channelTolerance: 4, ignoreTopFraction: compareOpts.ignoreTopFraction, ignoreBottomFraction: 0.04 }).result.diffPercent;
				if (jsDelta >= 4 && compDelta < 1) {
					stuckTransitions.push({
						screen: screen.name,
						fromShot: prevShotName,
						toShot: name,
						action: actionsSincePrev.join(' -> '),
						jsChangePct: jsDelta,
						compiledChangePct: compDelta,
					});
				}
			}

			shots.push({
				screen: screen.name,
				shot: name,
				width: res.width,
				height: res.height,
				differ: res.differ,
				diffPercent: res.diffPercent,
				maxChannelDelta: res.maxChannelDelta,
				bbox: res.bbox,
				regions: res.regions,
				...(res.differ ? { diffImage: diffPng, compareImage: compareImg } : {}),
				...(layout ? { layout } : {}),
				...(blankScreen ? { blankScreen } : {}),
			});
			prevShotName = name;
			prevJsImg = jsDecoded;
			prevCompImg = compDecoded;
			actionsSincePrev = [];
		}
	}

	const mergedJsTrace = mergeBehavioralTraces('js', jsTraces, platform);
	const mergedCompTrace = mergeBehavioralTraces('compiled', compTraces, platform);
	const hasTraceEvidence =
		mergedJsTrace.events.length > 0 ||
		mergedCompTrace.events.length > 0 ||
		mergedJsTrace.parseErrors.length > 0 ||
		mergedCompTrace.parseErrors.length > 0 ||
		!!o.requireBehavioral ||
		!!replayedSession?.referenceTrace.length;
	const behavioral: BehavioralComparison | undefined = hasTraceEvidence
		? replayedSession && mergedJsTrace.events.length === 0 && replayedSession.referenceTrace.length > 0
			? compareReplayAgainstSession(replayedSession, mergedCompTrace)
			: compareBehavioralTraces(mergedJsTrace, mergedCompTrace)
		: undefined;

	const provenanceBase = o.appDir ?? process.cwd();
	if (o.record) {
		const initialProvenance = collectProvenance({
			appDir: o.appDir,
			platform,
			device: o.device,
			artifacts: [o.steps, o.replay].filter((x): x is string => typeof x === 'string' && existsSync(x)),
			baseDir: provenanceBase,
		});
		const session = createVerificationSession({
			id: `session-${platform}-${Date.now()}`,
			platform,
			screens,
			jsTrace: mergedJsTrace,
			provenance: initialProvenance,
		});
		saveVerificationSession(o.record, session);
	}

	const provenanceArtifacts = [o.steps, o.replay, o.record, stateFixturePath].filter((x): x is string => typeof x === 'string' && existsSync(x));
	const currentProvenance = collectProvenance({
		appDir: o.appDir,
		platform,
		device: o.device,
		artifacts: provenanceArtifacts,
		baseDir: provenanceBase,
	});

	let manifestValidation: ManifestValidationResult | undefined;
	let acceptedDivergences: AcceptedDivergence[] | undefined;
	if (o.manifest) {
		const manifest = readVerificationManifest(o.manifest);
		acceptedDivergences = manifest.acceptedDivergences;
		manifestValidation = validateManifestIntegrity(manifest, {
			baseDir: o.appDir ?? process.cwd(),
			current: currentProvenance,
		});
	}
	if (o.writeManifest) {
		const freshManifest = createVerificationManifest(currentProvenance, Object.keys(currentProvenance.artifactHashes));
		writeVerificationManifest(o.writeManifest, freshManifest);
	}

	const serializedExploration = explorationGraph ? explorationGraph.toJSON() : undefined;
	if (explorationGraph && serializedExploration) {
		writeFileSync(join(o.out, 'exploration-graph.json'), JSON.stringify(serializedExploration, null, 2) + '\n');
		writeFileSync(join(o.out, 'exploration-graph.mmd'), explorationGraph.toMermaid() + '\n');
	}

	const routeCoverage =
		routeManifest && routeManifest.routes.length > 0 ? evaluateRouteCoverage(routeManifest, screens, [mergedJsTrace, mergedCompTrace]) : undefined;
	if (routeManifest && routeManifest.routes.length > 0) {
		writeFileSync(join(o.out, 'route-manifest.json'), JSON.stringify(routeManifest, null, 2) + '\n');
	}
	if (routeCoverage) {
		writeFileSync(join(o.out, 'route-coverage.json'), JSON.stringify(routeCoverage, null, 2) + '\n');
	}

	const runtimeFaults = diffRuntimeFaults(jsFaults, compFaults);
	const performance = jsMetrics && compiledMetrics ? comparePerformance(jsMetrics, compiledMetrics, o.perf) : undefined;
	const hasPerfThresholds = !!(
		o.perf &&
		(o.perf.maxLaunchMs !== undefined ||
			o.perf.maxTtiMs !== undefined ||
			o.perf.maxLaunchRegressionPct !== undefined ||
			o.perf.maxTtiRegressionPct !== undefined)
	);
	const requirePerformance = perfRuns > 0 || hasPerfThresholds;

	const gateResult = evaluateVerificationGate(
		{
			platform,
			expectedShots,
			shots,
			crashes,
			runtimeFaults,
			stuckTransitions,
			performance,
			behavioral,
			evidenceIssues,
			manifestValidation,
			...(o.certify ? { compiledArtifactPath: o.compiled } : {}),
		},
		{
			tolerance: o.tolerance,
			maxDiffPercent: o.maxDiffPercent,
			strict: o.strict,
			requireLayout: captureLayout,
			requirePerformance,
			requireBehavioral: o.requireBehavioral,
			layoutThresholds: o.layoutThresholds,
			acceptedDivergences,
		},
	);

	const certification = o.certify ? buildCertificationReport(platform, gateResult, o.compiled) : undefined;
	const diagnostics = diagnoseVerifyResults(performance, shots, runtimeFaults, stuckTransitions, gateResult.evidenceIssues, behavioral);
	const report: VerifyReport = {
		platform,
		outcome: gateResult.outcome,
		shots,
		crashes,
		...(runtimeFaults.length ? { runtimeFaults } : {}),
		...(stuckTransitions.length ? { stuckTransitions } : {}),
		...(gateResult.evidenceIssues.length ? { evidenceIssues: gateResult.evidenceIssues } : {}),
		gates: gateResult.gates,
		...(behavioral ? { behavioral } : {}),
		...(serializedExploration ? { exploration: serializedExploration } : {}),
		...(routeCoverage ? { routeCoverage } : {}),
		...(stateFixtureMeta ? { stateFixture: stateFixtureMeta } : {}),
		...(manifestValidation ? { manifestValidation } : {}),
		...(certification ? { certification } : {}),
		...(performance ? { performance } : {}),
		diagnostics,
	};
	writeFileSync(join(o.out, 'report.json'), JSON.stringify(report, null, 2) + '\n');
	console.log(formatVerifySummary(report, o.out));
	if (certification) console.log(formatCertificationSummary(certification));

	const ok = gateResult.ok;
	const statusBanner =
		gateResult.outcome === 'pass'
			? `PASS: compiled release matches baseline (${shots.length} shots)`
			: gateResult.outcome === 'incomplete'
				? `INCOMPLETE: required verification evidence missing (${gateResult.evidenceIssues.length} issue(s)); see ${o.out}`
				: `FAIL: see report and visual diffs in ${o.out}`;
	console.log(statusBanner);
	return { ok, outcome: gateResult.outcome, report };
}

export async function verify(o: VerifyOptions): Promise<boolean> {
	return (await verifyWithReport(o)).ok;
}

// Run as a command (through bin/ns-compiled-verify.js, node_modules/.bin/ns-compiled-verify, or directly), not when imported.
const entry = (() => {
	if (!process.argv[1]) return '';
	try {
		return realpathSync(process.argv[1]);
	} catch {
		return resolve(process.argv[1]);
	}
})();
const selfPath = (() => {
	try {
		return realpathSync(fileURLToPath(import.meta.url));
	} catch {
		return fileURLToPath(import.meta.url);
	}
})();
if (entry === selfPath || /[\\/]ns-compiled-verify(?:\.js)?$/.test(entry)) {
	const args = process.argv.slice(2);
	if (args.includes('--selftest') || args[0] === 'selftest') {
		const result = runVerificationSelftest();
		if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
		else console.log(formatSelftestSummary(result));
		process.exit(result.ok ? 0 : 1);
	}
	const opt = (name: string) => {
		const k = args.indexOf(name);
		return k >= 0 ? args[k + 1] : undefined;
	};
	if (args.includes('--routes-manifest') || args[0] === 'routes') {
		const targetDir = resolve(opt('--app-dir') ?? process.cwd());
		const manifest = discoverProjectRoutes(targetDir);
		if (args.includes('--json')) {
			console.log(JSON.stringify(manifest, null, 2));
		} else {
			console.log(`Discovered ${manifest.routes.length} route(s) and ${manifest.redirects.length} redirect(s) [${manifest.framework}] in ${manifest.appDir}`);
			for (const r of manifest.routes) {
				const flags = [r.guarded ? 'guarded' : 'open', ...(r.parameterized ? ['param'] : []), ...(r.outlet ? [`outlet:${r.outlet}`] : [])].join(', ');
				console.log(`  ${r.url.padEnd(48)} [${flags}]${r.component ? ` (${r.component})` : ''}`);
			}
		}
		process.exit(0);
	}
	const numOpt = (name: string) => {
		const raw = opt(name);
		return raw !== undefined ? Number(raw) : undefined;
	};
	const js = opt('--js'),
		compiled = opt('--compiled');
	if (!js || !compiled) {
		console.error(
			'ns-compiled-verify --js <JS .app|.apk> --compiled <compiled .app|.apk> [--platform ios|android] [--steps verify.json] [--out <dir>] [--device <udid|serial>] [--tolerance <pixels>] [--max-diff-percent <pct>] [--channel-tolerance <0..255>] [--runs <n>] [--max-launch-ms <ms>] [--max-tti-ms <ms>] [--max-launch-regression-pct <pct>] [--max-tti-regression-pct <pct>] [--strict] [--explore <N>] [--explore-depth <D>] [--routes <all|unguarded|guarded|csv>] [--route-scheme <prefix>] [--no-auto-dismiss-alerts] [--record <session.json>] [--replay <session.json>] [--held-out] [--manifest <manifest.json>] [--write-manifest <manifest.json>] [--require-behavioral] [--certify] | --selftest | --routes-manifest',
		);
		process.exit(2);
	}
	const platformArg = opt('--platform');
	const exploreIdx = args.indexOf('--explore');
	const exploreVal = exploreIdx >= 0 ? (args[exploreIdx + 1] && /^\d+$/.test(args[exploreIdx + 1]) ? Number(args[exploreIdx + 1]) : 4) : undefined;
	const routesRaw = opt('--routes');
	const routesVal: RouteSweepSelection | undefined = !routesRaw
		? undefined
		: routesRaw === 'all' || routesRaw === 'unguarded' || routesRaw === 'guarded'
			? routesRaw
			: routesRaw
					.split(',')
					.map((s) => s.trim())
					.filter(Boolean);
	const maxMissing = numOpt('--max-missing-nodes');
	const maxExtra = numOpt('--max-extra-nodes');
	const maxShift = numOpt('--max-layout-shift');
	const maxResize = numOpt('--max-layout-resize');
	const maxA11y = numOpt('--max-a11y-mismatches');
	const hasLayoutThresholds =
		maxMissing !== undefined || maxExtra !== undefined || maxShift !== undefined || maxResize !== undefined || maxA11y !== undefined;
	const ok = await verify({
		js: resolve(js),
		compiled: resolve(compiled),
		platform: platformArg === 'android' || platformArg === 'ios' ? platformArg : undefined,
		steps: opt('--steps'),
		out: resolve(opt('--out') ?? 'verify-output'),
		device: opt('--device'),
		tolerance: Number(opt('--tolerance') ?? 0),
		maxDiffPercent: numOpt('--max-diff-percent'),
		channelTolerance: numOpt('--channel-tolerance'),
		runs: numOpt('--runs'),
		keepData: args.includes('--keep-data'),
		layoutDiff: !args.includes('--no-layout-diff'),
		explore: exploreVal,
		exploreDepth: numOpt('--explore-depth'),
		strict: args.includes('--strict'),
		...(hasLayoutThresholds
			? {
					layoutThresholds: {
						strict: args.includes('--strict'),
						maxMissing,
						maxExtra,
						maxShift,
						maxResize,
						maxA11yMismatches: maxA11y,
					},
				}
			: {}),
		record: opt('--record') ? resolve(opt('--record')!) : undefined,
		replay: opt('--replay') ? resolve(opt('--replay')!) : undefined,
		heldOut: args.includes('--held-out'),
		manifest: opt('--manifest') ? resolve(opt('--manifest')!) : undefined,
		writeManifest: opt('--write-manifest') ? resolve(opt('--write-manifest')!) : undefined,
		appDir: opt('--app-dir') ? resolve(opt('--app-dir')!) : undefined,
		requireBehavioral: args.includes('--require-behavioral'),
		certify: args.includes('--certify'),
		autoDismissAlerts: !args.includes('--no-auto-dismiss-alerts'),
		routes: routesVal,
		routeScheme: opt('--route-scheme'),
		stateFixture: opt('--state-fixture') ? resolve(opt('--state-fixture')!) : undefined,
		reduceMotion: args.includes('--reduce-motion'),
		perf: {
			maxLaunchMs: numOpt('--max-launch-ms'),
			maxTtiMs: numOpt('--max-tti-ms'),
			maxLaunchRegressionPct: numOpt('--max-launch-regression-pct'),
			maxTtiRegressionPct: numOpt('--max-tti-regression-pct'),
		},
	});
	process.exit(ok ? 0 : 1);
}
