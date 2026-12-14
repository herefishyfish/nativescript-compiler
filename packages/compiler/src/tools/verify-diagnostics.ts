// Launch/TTI telemetry parsing, regression gating, and self-improving diagnostics/advisories for `ns compile verify`.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DiffRegion } from './verify-image.ts';
import type { LayoutDiffSummary } from './verify-layout.ts';
import type { BehavioralComparison } from '../verification/comparator.ts';
import type { SerializedExplorationGraph } from '../verification/exploration/graph.ts';
import type { EvidenceIssue, GateCheckResult, ReleaseCertificationReport, VerificationOutcome } from '../verification/gate.ts';
import type { ManifestValidationResult } from '../verification/manifest.ts';
import type { RouteCoverageSummary } from '../verification/routes.ts';

export interface SlowInitEntry {
	name: string;
	ms: number;
}

export interface StartupProfile {
	coreInitMs: number;
	appInitMs: number;
	extractMs: number;
	totalPreRunMs: number;
	initCount: number;
	slowInits: SlowInitEntry[];
	firstFrameMs?: number;
}

export interface LaunchRunSample {
	coldLaunchMs: number;
	ttiMs: number;
}

export interface LaunchMetrics {
	coldLaunchMs: number;
	ttiMs: number;
	runs: LaunchRunSample[];
	startup?: StartupProfile;
}

export interface PerfThresholds {
	maxLaunchMs?: number;
	maxTtiMs?: number;
	/** Max allowed compiled-over-JS cold launch regression % (when delta also exceeds 150ms). Default 15%. */
	maxLaunchRegressionPct?: number;
	/** Max allowed compiled-over-JS TTI regression % (when delta also exceeds 200ms). Default 15%. */
	maxTtiRegressionPct?: number;
}

export interface PerfComparison {
	js: LaunchMetrics;
	compiled: LaunchMetrics;
	launchDeltaMs: number;
	launchDeltaPct: number;
	ttiDeltaMs: number;
	ttiDeltaPct: number;
	regressed: boolean;
	reasons: string[];
}

export interface VerifyDiagnostic {
	kind: 'compiler-auto' | 'compiler-config' | 'user-advisory' | 'bug';
	severity: 'high' | 'medium' | 'low';
	title: string;
	detail: string;
	estimatedSavingsMs?: number;
	deferCandidate?: string;
	file?: string;
}

export interface RuntimeFault {
	category: 'swiftui' | 'crash' | 'js-error' | 'native-error';
	severity: 'critical' | 'warning';
	screen: string;
	message: string;
	count: number;
}

export interface BlankScreenInfo {
	jsUniformPct: number;
	compiledUniformPct: number;
	compiledBlank: boolean;
	layoutCollapsed: boolean;
}

export interface StuckTransition {
	screen: string;
	fromShot: string;
	toShot: string;
	action: string;
	jsChangePct: number;
	compiledChangePct: number;
}

export interface ShotReport {
	screen: string;
	shot: string;
	width: number;
	height: number;
	differ: number;
	diffPercent: number;
	maxChannelDelta: number;
	bbox: [number, number, number, number] | null;
	regions: DiffRegion[];
	diffImage?: string;
	compareImage?: string;
	layout?: LayoutDiffSummary;
	blankScreen?: BlankScreenInfo;
}

export interface VerifyReport {
	platform: 'ios' | 'android';
	/** Explicit three-way verification verdict: 'pass' | 'fail' | 'incomplete'. */
	outcome?: VerificationOutcome;
	shots: ShotReport[];
	crashes: string[];
	runtimeFaults?: RuntimeFault[];
	stuckTransitions?: StuckTransition[];
	evidenceIssues?: EvidenceIssue[];
	gates?: GateCheckResult[];
	behavioral?: BehavioralComparison;
	exploration?: SerializedExplorationGraph;
	routeCoverage?: RouteCoverageSummary;
	stateFixture?: { id: string; hash: string; storageKeys: number; permissions: number };
	manifestValidation?: ManifestValidationResult;
	certification?: ReleaseCertificationReport;
	performance?: PerfComparison;
	diagnostics: VerifyDiagnostic[];
	autoOptimize?: {
		applied: boolean;
		rolledBack: boolean;
		deferredInits: string[];
		beforeLaunchMs: number;
		afterLaunchMs: number;
		beforeTtiMs: number;
		afterTtiMs: number;
	};
}

/** Median of numeric samples, rounded to 1 decimal place. */
export function median(values: readonly number[]): number {
	if (!values.length) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	const raw = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
	return Math.round(raw * 10) / 10;
}

/** Extracts `NS_VERIFY_STARTUP`, `NS_VERIFY_SLOW_INIT`, and `NS_VERIFY_FIRST_FRAME` JSON payloads from iOS unified logs or Android logcat. */
export function parseStartupLogs(logText: string): StartupProfile | undefined {
	let startup: StartupProfile | undefined;
	let firstFrameMs: number | undefined;
	for (const line of logText.split(/\r?\n/)) {
		const sm = /NS_VERIFY_STARTUP\s+(\{.*)/.exec(line);
		if (sm) {
			try {
				const parsed = JSON.parse(sm[1]);
				startup = {
					coreInitMs: Number(parsed.coreInitMs ?? 0),
					appInitMs: Number(parsed.appInitMs ?? 0),
					extractMs: Number(parsed.extractMs ?? 0),
					totalPreRunMs: Number(parsed.totalPreRunMs ?? 0),
					initCount: Number(parsed.initCount ?? 0),
					slowInits: Array.isArray(parsed.slowInits) ? parsed.slowInits.map((x: any) => ({ name: String(x.name ?? ''), ms: Number(x.ms ?? 0) })).filter((x: SlowInitEntry) => x.name) : [],
				};
			} catch {
				// Recover from OSLog 1024-byte truncation (`<…>`) on older profiled builds.
				const num = (k: string) => Number(new RegExp(`"${k}":([0-9.]+)`).exec(sm[1])?.[1] ?? 0);
				if (/"coreInitMs":/.test(sm[1])) {
					const slowInits: SlowInitEntry[] = [];
					for (const m of sm[1].matchAll(/\{"name":"((?:[^"\\]|\\.)+)","ms":([0-9.]+)\}/g)) {
						try {
							slowInits.push({ name: JSON.parse(`"${m[1]}"`), ms: Number(m[2]) });
						} catch {}
					}
					startup = {
						coreInitMs: num('coreInitMs'),
						appInitMs: num('appInitMs'),
						extractMs: num('extractMs'),
						totalPreRunMs: num('totalPreRunMs'),
						initCount: num('initCount'),
						slowInits,
					};
				}
			}
		}
		const slow = /NS_VERIFY_SLOW_INIT\s+(\{.*\})/.exec(line);
		if (slow && startup) {
			try {
				const parsed = JSON.parse(slow[1]);
				if (typeof parsed.name === 'string' && parsed.name) {
					startup.slowInits.push({ name: parsed.name, ms: Number(parsed.ms ?? 0) });
				}
			} catch {}
		}
		const fm = /NS_VERIFY_FIRST_FRAME\s+(\{.*\})/.exec(line);
		if (fm) {
			try {
				const parsed = JSON.parse(fm[1]);
				if (typeof parsed.ms === 'number' && Number.isFinite(parsed.ms)) firstFrameMs = Math.round(parsed.ms * 10) / 10;
			} catch {}
		}
	}
	if (startup) {
		startup.slowInits.sort((a, b) => b.ms - a.ms);
		if (firstFrameMs !== undefined) startup.firstFrameMs = firstFrameMs;
	}
	return startup;
}

/** Compares compiled vs JS cold launch and TTI metrics against absolute budgets and relative regression thresholds. */
export function comparePerformance(js: LaunchMetrics, compiled: LaunchMetrics, thresholds: PerfThresholds = {}): PerfComparison {
	const launchDeltaMs = Math.round((compiled.coldLaunchMs - js.coldLaunchMs) * 10) / 10;
	const launchDeltaPct = js.coldLaunchMs > 0 ? Math.round((launchDeltaMs / js.coldLaunchMs) * 1000) / 10 : 0;
	const ttiDeltaMs = Math.round((compiled.ttiMs - js.ttiMs) * 10) / 10;
	const ttiDeltaPct = js.ttiMs > 0 ? Math.round((ttiDeltaMs / js.ttiMs) * 1000) / 10 : 0;
	const reasons: string[] = [];

	if (thresholds.maxLaunchMs !== undefined && compiled.coldLaunchMs > thresholds.maxLaunchMs) {
		reasons.push(`compiled cold launch (${compiled.coldLaunchMs}ms) exceeded budget (${thresholds.maxLaunchMs}ms)`);
	}
	if (thresholds.maxTtiMs !== undefined && compiled.ttiMs > thresholds.maxTtiMs) {
		reasons.push(`compiled TTI (${compiled.ttiMs}ms) exceeded budget (${thresholds.maxTtiMs}ms)`);
	}
	const maxLaunchReg = thresholds.maxLaunchRegressionPct ?? 15;
	if (js.coldLaunchMs > 0 && launchDeltaMs > 150 && launchDeltaPct > maxLaunchReg) {
		reasons.push(`compiled cold launch regressed +${launchDeltaMs}ms (+${launchDeltaPct}%) vs JS baseline (${js.coldLaunchMs}ms -> ${compiled.coldLaunchMs}ms)`);
	}
	const maxTtiReg = thresholds.maxTtiRegressionPct ?? 15;
	if (js.ttiMs > 0 && ttiDeltaMs > 200 && ttiDeltaPct > maxTtiReg) {
		reasons.push(`compiled TTI regressed +${ttiDeltaMs}ms (+${ttiDeltaPct}%) vs JS baseline (${js.ttiMs}ms -> ${compiled.ttiMs}ms)`);
	}

	return {
		js,
		compiled,
		launchDeltaMs,
		launchDeltaPct,
		ttiDeltaMs,
		ttiDeltaPct,
		regressed: reasons.length > 0,
		reasons,
	};
}

const DEFERRABLE_PLUGIN_HINT = /(?:analytics|tracking|sentry|klaviyo|tiktok|branch|revenuecat|purchases|rive|lottie|exoplayer|video|audio|recorder|speech|tts|pdf|chart|webview|fonticon|canvas|calendar|notifications)/i;
const BOOT_CRITICAL_HINT = /(?:^|\/)(?:main|app|app\.module|app\.routes|app-routing|polyfills|zone|core\/|@nativescript\/core|@angular\/core|@nativescript\/angular)/i;
const APP_SERVICE_HINT = /(?:service|store|storage|auth|session|state|cache|hydrat|init)/i;

const RUNTIME_FAULT_RULES: Array<{ pattern: RegExp; category: RuntimeFault['category']; severity: RuntimeFault['severity'] }> = [
	{ pattern: /\[com\.apple\.runtime-issues:SwiftUI\]\s*(.+)/, category: 'swiftui', severity: 'critical' },
	{ pattern: /Swift runtime failure:\s*(.+)/, category: 'crash', severity: 'critical' },
	{ pattern: /Fatal error:\s*(.+)/, category: 'crash', severity: 'critical' },
	{ pattern: /FATAL EXCEPTION:\s*(.+)/, category: 'crash', severity: 'critical' },
	{ pattern: /(?:Unhandled error|Uncaught(?:\s+\w*Error)?|JSException):\s*(.+)/, category: 'js-error', severity: 'critical' },
	{ pattern: /\bGlobal Error Handler:\s*(.+)/i, category: 'js-error', severity: 'critical' },
	{ pattern: /\b((?:TypeError|ReferenceError|RangeError|SyntaxError):\s*.+)/, category: 'js-error', severity: 'critical' },
	{ pattern: /\b((?:NullPointerException|ClassCastException|IllegalStateException|NoSuchMethodError):\s*.+)/, category: 'native-error', severity: 'critical' },
];

/** Extracts and deduplicates runtime faults (SwiftUI dynamic-property faults, crashes, uncaught JS/native errors) from device logs. */
export function parseRuntimeFaults(logText: string, screen: string): RuntimeFault[] {
	const byKey = new Map<string, RuntimeFault>();
	for (const rawLine of logText.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		for (const rule of RUNTIME_FAULT_RULES) {
			const m = rule.pattern.exec(line);
			if (!m) continue;
			const msg = (m[1] ?? line).trim().slice(0, 240);
			const key = `${rule.category}\u0000${msg}`;
			const existing = byKey.get(key);
			if (existing) existing.count++;
			else byKey.set(key, { category: rule.category, severity: rule.severity, screen, message: msg, count: 1 });
			break;
		}
	}
	return [...byKey.values()];
}

/** Returns compiled runtime faults that did not occur in the JS baseline on the same screen. */
export function diffRuntimeFaults(jsFaults: readonly RuntimeFault[], compiledFaults: readonly RuntimeFault[]): RuntimeFault[] {
	const baseline = new Set(jsFaults.map((f) => `${f.screen}\u0000${f.category}\u0000${f.message}`));
	return compiledFaults.filter((f) => !baseline.has(`${f.screen}\u0000${f.category}\u0000${f.message}`));
}

/**
 * Inspects startup metrics, per-module init timings, visual diffs, blank screens, stuck transitions, and runtime faults
 * to produce prioritized bug diagnostics, auto-optimizations, and optional user-code advisories.
 */
export function diagnoseVerifyResults(
	perf: PerfComparison | undefined,
	shots: readonly ShotReport[],
	runtimeFaults: readonly RuntimeFault[] = [],
	stuckTransitions: readonly StuckTransition[] = [],
	evidenceIssues: readonly EvidenceIssue[] = [],
	behavioral?: BehavioralComparison,
): VerifyDiagnostic[] {
	const out: VerifyDiagnostic[] = [];
	const startup = perf?.compiled.startup;

	// -1. Missing or corrupted verification evidence (fail-closed diagnostics).
	for (const issue of evidenceIssues) {
		out.push({
			kind: 'bug',
			severity: 'high',
			title: `Incomplete verification evidence [${issue.kind}]${issue.screen ? ` on ${issue.screen}${issue.shot ? `/${issue.shot}` : ''}` : ''}`,
			detail: `${issue.detail}. Missing evidence fails closed as 'incomplete' instead of being skipped.`,
		});
	}

	// -0.5. Behavioral & side-effect divergences (network, storage, SQLite, lifecycle, events, workers, state/checkpoints).
	if (behavioral && behavioral.divergences.length) {
		for (const div of behavioral.divergences.slice(0, 12)) {
			out.push({
				kind: 'bug',
				severity: 'high',
				title: `Behavioral divergence [${div.channel}/${div.kind}]`,
				detail: div.detail,
			});
		}
	}

	// 0. Critical correctness defects: blank screens, stuck transitions, compiled-only runtime faults.
	for (const shot of shots) {
		if (shot.blankScreen?.compiledBlank) {
			out.push({
				kind: 'bug',
				severity: 'high',
				title: `Blank/uniform screen detected on ${shot.screen}/${shot.shot} (compiled ${shot.blankScreen.compiledUniformPct}% uniform vs JS ${shot.blankScreen.jsUniformPct}%)`,
				detail: `Compiled build rendered an empty/solid screen while JS rendered real UI. Check navigation route parameters/queryParams, missing component registrations, or an uncaught error during component init/render.`,
			});
		} else if (shot.blankScreen?.layoutCollapsed && shot.layout) {
			out.push({
				kind: 'bug',
				severity: 'high',
				title: `Layout tree collapsed on ${shot.screen}/${shot.shot} (compiled ${shot.layout.compiledNodes} nodes vs JS ${shot.layout.jsNodes} nodes)`,
				detail: `Compiled build is missing most of the visible view hierarchy shown in JS. Inspect ${shot.compareImage ?? shot.diffImage ?? 'verify output'} and check route activation, @if/ForEach bindings, or thrown errors.`,
			});
		}
	}
	for (const st of stuckTransitions) {
		out.push({
			kind: 'bug',
			severity: 'high',
			title: `Unresponsive interaction / stuck screen on ${st.screen} (${st.fromShot} -> ${st.toShot} after ${st.action})`,
			detail: `JS screen changed ${st.jsChangePct}% after ${st.action}, while Compiled changed only ${st.compiledChangePct}%. Check tap handler binding, hit-testing/z-order, modal/overlay dismissal, or router navigation.`,
		});
	}
	for (const fault of runtimeFaults) {
		const isSwiftUiState = fault.category === 'swiftui' && /Accessing State.*without being installed on a View/i.test(fault.message);
		out.push({
			kind: 'bug',
			severity: fault.severity === 'critical' ? 'high' : 'medium',
			title: `Compiled runtime fault [${fault.category}] on ${fault.screen}${fault.count > 1 ? ` (x${fault.count})` : ''}: ${fault.message.slice(0, 120)}`,
			detail: isSwiftUiState
				? `SwiftUI @State/DynamicProperty failed to install on a View. Ensure SWIFT_REFLECTION_METADATA_LEVEL is NOT 'none' for targets compiling SwiftUI views (App_Resources/iOS/src, SwiftUI plugins, widgets).`
				: `Occurred in Compiled build but not in JS baseline during ${fault.screen}: ${fault.message}`,
		});
	}

	if (startup) {
		// 1. Slow plugin/feature module initializers that are strong candidates for post-first-frame deferral.
		for (const item of startup.slowInits) {
			if (item.ms < 10) continue;
			if (!BOOT_CRITICAL_HINT.test(item.name) && DEFERRABLE_PLUGIN_HINT.test(item.name)) {
				out.push({
					kind: 'compiler-auto',
					severity: item.ms >= 50 ? 'high' : 'medium',
					title: `Defer heavy module initializer: ${item.name} (${item.ms.toFixed(1)}ms)`,
					detail: `Runs synchronously before first frame. Deferring it to the first main-queue turn via ns-compiled.profile.json (or --auto-optimize) can reclaim ~${Math.round(item.ms)}ms of launch time.`,
					estimatedSavingsMs: Math.round(item.ms),
					deferCandidate: item.name,
					file: item.name,
				});
			} else if (!BOOT_CRITICAL_HINT.test(item.name) && APP_SERVICE_HINT.test(item.name) && item.ms >= 15) {
				out.push({
					kind: 'user-advisory',
					severity: item.ms >= 60 ? 'high' : 'medium',
					title: `Heavy startup work in ${item.name} (${item.ms.toFixed(1)}ms)`,
					detail: `This module runs synchronously during startup before initial paint. Consider lazily initializing cached state (e.g. ApplicationSettings / JSON.parse) on first read or after first frame.`,
					estimatedSavingsMs: Math.round(item.ms),
					file: item.name,
				});
			}
		}

		// 2. High core init time or very high eager module count.
		if (startup.coreInitMs >= 150) {
			out.push({
				kind: 'compiler-config',
				severity: startup.coreInitMs >= 300 ? 'high' : 'medium',
				title: `High @nativescript/core startup init (${startup.coreInitMs.toFixed(1)}ms)`,
				detail: `Ensure --whole-kit is not enabled on iOS and keep unused core modules out of root imports so closed-world dead-code stripping trims unused CoreModules initializers.`,
				estimatedSavingsMs: Math.round(startup.coreInitMs * 0.3),
			});
		}

		if (startup.initCount >= 120 && startup.appInitMs >= 100) {
			out.push({
				kind: 'user-advisory',
				severity: 'medium',
				title: `${startup.initCount} eager module initializers ran synchronously (${startup.appInitMs.toFixed(1)}ms)`,
				detail: `Lazy-loading non-initial routes or dynamically importing heavy plugins (e.g. charts, video, PDF, Lottie) reduces eager boot work on both iOS and Android.`,
				estimatedSavingsMs: Math.round(startup.appInitMs * 0.35),
			});
		}

		// 3. First-install Android asset extraction cost.
		if (startup.extractMs >= 150) {
			out.push({
				kind: 'user-advisory',
				severity: 'low',
				title: `First-install asset extraction took ${startup.extractMs.toFixed(1)}ms`,
				detail: `NativeScriptApplication caches extraction across subsequent launches via lastUpdateTime, so only first-run pays this cost. Pruning unused large assets under app/ speeds up first launch.`,
				estimatedSavingsMs: Math.round(startup.extractMs * 0.5),
			});
		}

		// 4. Large post-init gap before TTI (root component / DI / initial render storm).
		const postInitMs = perf ? perf.compiled.ttiMs - startup.totalPreRunMs : 0;
		if (perf && perf.ttiDeltaMs > 200 && postInitMs > 400) {
			out.push({
				kind: 'user-advisory',
				severity: 'medium',
				title: `${Math.round(postInitMs)}ms spent between startup init and settled first screen`,
				detail: `Check root component constructors, eager APP_INITIALIZER/root DI services, or synchronous storage/CSS work running before the initial route settles.`,
			});
		}
	} else if (perf?.regressed) {
		out.push({
			kind: 'compiler-config',
			severity: 'medium',
			title: `Startup regression detected without module-level timing trace`,
			detail: `Rebuild with --profile-startup (enabled automatically when ns compile verify builds the compiled app) to identify the exact slow module initializers and unlock --auto-optimize.`,
		});
	}

	// 5. Visual layout-cluster and native layout/a11y advisories.
	for (const shot of shots) {
		if (shot.differ && shot.regions.length) {
			const top = shot.regions[0];
			if (shot.maxChannelDelta < 20 && shot.diffPercent < 15) {
				out.push({
					kind: 'user-advisory',
					severity: 'low',
					title: `Low-contrast gradient/shimmer delta on ${shot.screen}/${shot.shot} (maxΔ=${shot.maxChannelDelta}, ${shot.diffPercent}% pixels)`,
					detail: `Subtle pixel delta (${top.width}x${top.height}px at (${top.x}, ${top.y})) typically comes from an ambient animation or shader phase offset rather than a layout bug. Use --channel-tolerance ${Math.min(255, shot.maxChannelDelta)} if expected.`,
				});
			} else if (shot.regions.length >= 2 && shot.diffPercent < 15) {
				out.push({
					kind: 'compiler-config',
					severity: 'medium',
					title: `Localized layout/style mismatch on ${shot.screen}/${shot.shot} (${shot.regions.length} regions, ${shot.diffPercent}% pixels)`,
					detail: `Largest differing box at (${top.x}, ${top.y}) ${top.width}x${top.height}px (${top.percent}%). Inspect ${shot.compareImage ?? shot.diffImage ?? 'verify output'} — localized horizontal/vertical bands often indicate margin/padding/className application order differences.`,
				});
			}
		}
		if (shot.layout && (shot.layout.shifted || shot.layout.resized || shot.layout.missing || shot.layout.extra || (shot.layout.a11yMismatches ?? 0) > 0)) {
			const l = shot.layout;
			const sample = l.deltas
				.slice(0, 3)
				.map((d) => {
					const who = d.label ? `${d.type} "${d.label.slice(0, 32)}"` : d.identifier ? `${d.type}#${d.identifier}` : d.type;
					if (d.kind === 'missing' || d.kind === 'extra') return `${d.kind} ${who}`;
					const parts: string[] = [];
					if (d.dx) parts.push(`dx=${d.dx > 0 ? '+' : ''}${d.dx}`);
					if (d.dy) parts.push(`dy=${d.dy > 0 ? '+' : ''}${d.dy}`);
					if (d.dw) parts.push(`dw=${d.dw > 0 ? '+' : ''}${d.dw}`);
					if (d.dh) parts.push(`dh=${d.dh > 0 ? '+' : ''}${d.dh}`);
					return `${who} (${parts.join(', ')})`;
				})
				.join('; ');
			const a11ySuffix = l.a11yMismatches ? `, a11y=${l.a11yMismatches}` : '';
			out.push({
				kind: 'compiler-config',
				severity: l.missing || l.maxShift >= 8 || l.maxResize >= 8 || (l.a11yMismatches ?? 0) > 0 ? 'high' : 'medium',
				title: `Native layout-tree delta on ${shot.screen}/${shot.shot} (shifted=${l.shifted}, resized=${l.resized}, missing=${l.missing}, extra=${l.extra}${a11ySuffix})`,
				detail: `Top deltas: ${sample || 'accessibility attribute delta'}. Check margin/padding/lineHeight/className and accessibility bindings on these views.`,
			});
		}
	}

	return out;
}

/** Writes or updates `platforms/compiled/ns-compiled.profile.json` with deferred init candidates; returns previous content (or null) for rollback. */
export function writeOptimizeProfile(appDir: string, platform: 'ios' | 'android', deferInits: string[]): { path: string; previous: string | null } {
	const profilePath = join(appDir, 'platforms', 'compiled', 'ns-compiled.profile.json');
	const previous = existsSync(profilePath) ? readFileSync(profilePath, 'utf8') : null;
	let data: Record<string, any> = {};
	if (previous) {
		try {
			data = JSON.parse(previous);
		} catch {}
	}
	const existing = Array.isArray(data[platform]?.deferInits) ? data[platform].deferInits : [];
	data[platform] = {
		...(typeof data[platform] === 'object' && data[platform] ? data[platform] : {}),
		deferInits: [...new Set([...existing, ...deferInits])],
		updatedAt: new Date().toISOString(),
	};
	mkdirSync(dirname(profilePath), { recursive: true });
	writeFileSync(profilePath, JSON.stringify(data, null, 2) + '\n');
	return { path: profilePath, previous };
}

/** Formats a clear, human-readable verification summary for CLI output. */
export function formatVerifySummary(report: VerifyReport, outDir: string): string {
	const lines: string[] = [];
	const outcomeTag = report.outcome ? ` [${report.outcome.toUpperCase()}]` : '';
	lines.push(`\n=== ns compile verify (${report.platform})${outcomeTag} ===`);

	if (report.performance) {
		const p = report.performance;
		const sign = (n: number) => (n > 0 ? `+${n}` : `${n}`);
		lines.push('');
		lines.push('Launch & TTI Metrics (median across runs):');
		lines.push(`  Cold Launch : JS ${p.js.coldLaunchMs}ms | Compiled ${p.compiled.coldLaunchMs}ms (${sign(p.launchDeltaMs)}ms, ${sign(p.launchDeltaPct)}%)`);
		lines.push(`  TTI         : JS ${p.js.ttiMs}ms | Compiled ${p.compiled.ttiMs}ms (${sign(p.ttiDeltaMs)}ms, ${sign(p.ttiDeltaPct)}%)`);
		if (p.compiled.startup) {
			const s = p.compiled.startup;
			lines.push(`  Compiled Breakdown : coreInit=${s.coreInitMs}ms, appInit=${s.appInitMs}ms (${s.initCount} modules), extract=${s.extractMs}ms, preRun=${s.totalPreRunMs}ms${s.firstFrameMs !== undefined ? `, firstFrame=${s.firstFrameMs}ms` : ''}`);
			if (s.slowInits.length) {
				lines.push('  Slowest Module Initializers:');
				for (const item of s.slowInits.slice(0, 5)) lines.push(`    - ${item.name}: ${item.ms.toFixed(1)}ms`);
			}
		}
		if (p.reasons.length) {
			for (const r of p.reasons) lines.push(`  [PERF REGRESSION] ${r}`);
		}
	}

	if (report.shots.length) {
		lines.push('');
		lines.push('Visual Comparison:');
		for (const s of report.shots) {
			const regionSummary = s.regions.length ? `, ${s.regions.length} region(s): ` + s.regions.slice(0, 3).map((r) => `(${r.x},${r.y} ${r.width}x${r.height}px)`).join(', ') : '';
			lines.push(`  ${s.screen}/${s.shot}: ${s.differ} px (${s.diffPercent}%, maxΔ=${s.maxChannelDelta})${regionSummary}`);
			if (s.layout) {
				const l = s.layout;
				const unit = report.platform === 'ios' ? 'pt' : 'px';
				const a11yInfo = l.a11yMismatches ? `, a11y=${l.a11yMismatches}` : '';
				lines.push(`    layout: ${l.matched}/${l.jsNodes} matched, shifted=${l.shifted} (max ${l.maxShift}${unit}), resized=${l.resized} (max ${l.maxResize}${unit}), missing=${l.missing}, extra=${l.extra}${a11yInfo}`);
				for (const d of l.deltas.slice(0, 5)) {
					const who = d.label ? `${d.type} "${d.label.slice(0, 40)}"` : d.identifier ? `${d.type}#${d.identifier}` : d.type;
					if (d.kind === 'missing' || d.kind === 'extra') {
						const f = d.jsFrame ?? d.compiledFrame;
						lines.push(`      - [${d.kind}] ${who}${f ? ` @ (${f.x},${f.y} ${f.width}x${f.height}${unit})` : ''}`);
					} else {
						const sign = (n: number) => (n > 0 ? `+${n}` : `${n}`);
						lines.push(`      - [${d.kind}] ${who}: dx=${sign(d.dx)}, dy=${sign(d.dy)}, dw=${sign(d.dw)}, dh=${sign(d.dh)}${unit}`);
					}
				}
			}
		}
	}

	if (report.evidenceIssues?.length) {
		lines.push('');
		lines.push('Missing / Corrupt Verification Evidence:');
		for (const e of report.evidenceIssues) {
			lines.push(`  [INCOMPLETE][${e.kind}] ${e.detail}`);
		}
	}

	if (report.behavioral && (report.behavioral.jsTotalEvents > 0 || report.behavioral.compiledTotalEvents > 0 || report.behavioral.divergenceCount > 0)) {
		const b = report.behavioral;
		lines.push('');
		lines.push('Behavioral & Side-Effect Parity:');
		lines.push(
			`  Events: JS ${b.jsTotalEvents} | Compiled ${b.compiledTotalEvents} | Divergences: ${b.divergenceCount} (network=${b.network.divergences.length}, storage=${b.storage.divergences.length}, sqlite=${b.sqlite.divergences.length}, lifecycle=${b.lifecycle.divergences.length}, events=${b.events.divergences.length}, workers=${b.workers.divergences.length}, state=${b.state.divergences.length})`,
		);
		for (const d of b.divergences.slice(0, 8)) {
			lines.push(`  [${d.channel.toUpperCase()}][${d.kind}] ${d.detail}`);
		}
	}

	if (report.exploration) {
		lines.push('');
		lines.push(`Stateful Exploration: ${report.exploration.states.length} state(s), ${report.exploration.edges.length} transition(s), ${report.exploration.cyclesDetected} cycle(s)`);
	}

	if (report.routeCoverage && report.routeCoverage.totalRoutes > 0) {
		const rc = report.routeCoverage;
		lines.push('');
		lines.push(
			`Route Coverage (${rc.framework}): ${rc.coveredCount}/${rc.totalRoutes} (${rc.coveragePct}%) — unguarded ${rc.unguardedCovered}/${rc.unguardedTotal}, guarded ${rc.guardedCovered}/${rc.guardedTotal}`,
		);
		if (rc.uncovered.length) {
			const sample = rc.uncovered
				.slice(0, 8)
				.map((u) => `${u.url}${u.guarded ? ' [guarded]' : ''}${u.parameterized ? ' [param]' : ''}`)
				.join(', ');
			lines.push(`  Uncovered (${rc.uncovered.length}): ${sample}${rc.uncovered.length > 8 ? `, ... (+${rc.uncovered.length - 8} more)` : ''}`);
		}
	}

	if (report.gates?.length) {
		lines.push('');
		lines.push('Verification Gates:');
		for (const g of report.gates) {
			lines.push(`  [${g.outcome.toUpperCase().padEnd(10)}] ${g.name}: ${g.detail}`);
		}
	}

	if (report.crashes.length) {
		lines.push('');
		lines.push('Crashes:');
		for (const c of report.crashes) lines.push(`  [CRASH] ${c}`);
	}

	if (report.stuckTransitions?.length) {
		lines.push('');
		lines.push('Unresponsive / Stuck Transitions:');
		for (const st of report.stuckTransitions) {
			lines.push(`  [STUCK] ${st.screen} (${st.fromShot} -> ${st.toShot}) after ${st.action}: JS Δ=${st.jsChangePct}%, Compiled Δ=${st.compiledChangePct}%`);
		}
	}

	if (report.runtimeFaults?.length) {
		lines.push('');
		lines.push('Compiled-Only Runtime Faults:');
		for (const f of report.runtimeFaults) {
			lines.push(`  [${f.category.toUpperCase()}] ${f.screen}${f.count > 1 ? ` (x${f.count})` : ''}: ${f.message}`);
		}
	}

	if (report.autoOptimize) {
		const a = report.autoOptimize;
		lines.push('');
		lines.push(
			a.rolledBack
				? `Auto-Optimize: rolled back (${a.deferredInits.length} candidate(s) caused regression/crash)`
				: `Auto-Optimize: applied (${a.deferredInits.length} deferred init(s)) — Launch ${a.beforeLaunchMs}ms -> ${a.afterLaunchMs}ms, TTI ${a.beforeTtiMs}ms -> ${a.afterTtiMs}ms`,
		);
	}

	if (report.diagnostics.length) {
		lines.push('');
		lines.push('Diagnostics & Recommendations:');
		for (const d of report.diagnostics) {
			const tag = d.kind === 'bug' ? 'BUG' : d.kind === 'compiler-auto' ? 'AUTO-FIX' : d.kind === 'compiler-config' ? 'CONFIG' : 'ADVISORY';
			lines.push(`  [${tag}][${d.severity.toUpperCase()}] ${d.title}`);
			lines.push(`    ${d.detail}`);
		}
	}

	lines.push('');
	lines.push(`Report & artifacts: ${outDir}`);
	return lines.join('\n');
}
