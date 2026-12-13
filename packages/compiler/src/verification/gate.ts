// Fail-closed verification gate evaluator and 7-layer release certification builder.
// Enforces a strict 3-way verdict: 'pass' | 'fail' | 'incomplete'.
// Missing required evidence (missing screenshots, missing/unparseable layouts, missing perf metrics,
// malformed behavioral traces, or missing required artifacts) NEVER passes.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { PerfComparison, RuntimeFault, ShotReport, StuckTransition } from '../tools/verify-diagnostics.ts';
import { evaluateLayoutParity, type LayoutGateThresholds } from '../tools/verify-layout.ts';
import type { BehavioralComparison } from './comparator.ts';
import { findAcceptedDivergence, type AcceptedDivergence, type ManifestValidationResult } from './manifest.ts';

export type VerificationOutcome = 'pass' | 'fail' | 'incomplete';

export interface EvidenceIssue {
	kind:
		| 'missing-screenshot'
		| 'missing-layout'
		| 'layout-parse-error'
		| 'missing-performance'
		| 'missing-trace'
		| 'trace-parse-error'
		| 'missing-recording'
		| 'manifest-incomplete';
	screen?: string;
	shot?: string;
	detail: string;
}

export interface GateCheckResult {
	layer:
		| 'visual'
		| 'layout'
		| 'accessibility'
		| 'behavioral'
		| 'runtime'
		| 'performance'
		| 'evidence'
		| 'provenance'
		| 'engine-free';
	name: string;
	outcome: VerificationOutcome;
	detail: string;
	acceptedBy?: string;
}

export interface VerificationGatePolicy {
	/** Max differing pixel count per shot (default 0 when maxDiffPercent is unset). */
	tolerance: number;
	/** Max differing pixel percentage per shot (0..100). Overrides pixel tolerance when set. */
	maxDiffPercent?: number;
	/** Strict mode: enables strict layout/accessibility parity and fails closed on every layer. */
	strict?: boolean;
	/** Require layout trees for every captured shot (default true unless --no-layout-diff). */
	requireLayout?: boolean;
	/** Require performance comparison to be present (true when runs > 0 or perf thresholds configured). */
	requirePerformance?: boolean;
	/** Require at least one behavioral trace event on both JS and compiled builds. */
	requireBehavioral?: boolean;
	/** Explicit structural and accessibility layout parity thresholds. */
	layoutThresholds?: LayoutGateThresholds;
	/** Explicit reviewed divergences (crashes and missing evidence can never be waived). */
	acceptedDivergences?: readonly AcceptedDivergence[];
	/** Reference timestamp for checking divergence expiration. */
	nowMs?: number;
}

export interface VerificationGateInput {
	platform: 'ios' | 'android';
	expectedShots: number;
	shots: readonly ShotReport[];
	crashes: readonly string[];
	runtimeFaults: readonly RuntimeFault[];
	stuckTransitions: readonly StuckTransition[];
	performance?: PerfComparison;
	behavioral?: BehavioralComparison;
	evidenceIssues: readonly EvidenceIssue[];
	manifestValidation?: ManifestValidationResult;
	/** Optional path to compiled .app or .apk to inspect for engine-free release certification. */
	compiledArtifactPath?: string;
}

export interface VerificationGateResult {
	outcome: VerificationOutcome;
	ok: boolean;
	gates: GateCheckResult[];
	evidenceIssues: EvidenceIssue[];
	failures: string[];
	waived: Array<{ gate: string; divergenceId: string; reason: string }>;
}

export interface CertificationLayerEntry {
	layer: string;
	evidence: string;
	outcome: VerificationOutcome;
	detail: string;
}

export interface ReleaseCertificationReport {
	platform: 'ios' | 'android';
	outcome: VerificationOutcome;
	certified: boolean;
	generatedAt: string;
	engineFree?: { checked: boolean; ok: boolean; detail: string };
	layers: CertificationLayerEntry[];
}

const JS_ENGINE_ARTIFACT_MARKERS = ['NativeScript.framework', 'libNativeScript.so', 'libv8.so', 'libv8_libplatform.so', 'libv8_libbase.so', 'libhermes.so', 'libjsi.so', 'JavaScriptCore.framework'];

/** Reads entry names from a ZIP/APK central directory without shelling out. Returns null if not a valid ZIP archive. */
function listZipEntryNames(archivePath: string): string[] | null {
	let buf: Buffer;
	try {
		buf = readFileSync(archivePath);
	} catch {
		return null;
	}
	// Locate End of Central Directory record (0x06054b50) within last 64 KiB + 22 bytes.
	const minPos = Math.max(0, buf.length - 65557);
	let eocd = -1;
	for (let i = buf.length - 22; i >= minPos; i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) return null;
	const cdSize = buf.readUInt32LE(eocd + 12);
	const cdOffset = buf.readUInt32LE(eocd + 16);
	if (cdOffset + cdSize > buf.length) return null;
	const names: string[] = [];
	let pos = cdOffset;
	const end = cdOffset + cdSize;
	while (pos + 46 <= end && buf.readUInt32LE(pos) === 0x02014b50) {
		const nameLen = buf.readUInt16LE(pos + 28);
		const extraLen = buf.readUInt16LE(pos + 30);
		const commentLen = buf.readUInt16LE(pos + 32);
		if (pos + 46 + nameLen > end) break;
		names.push(buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8'));
		pos += 46 + nameLen + extraLen + commentLen;
	}
	return names;
}

/** Inspects a built .app directory or Android APK/exploded directory to verify no embedded JS runtime engine binary is bundled. */
export function checkEngineFreeArtifact(artifactPath: string, platform: 'ios' | 'android'): { checked: boolean; ok: boolean; detail: string } {
	if (!existsSync(artifactPath)) {
		return { checked: false, ok: false, detail: `Artifact not found: ${artifactPath}` };
	}
	if (platform === 'ios') {
		const frameworksDir = join(artifactPath, 'Frameworks');
		if (!existsSync(frameworksDir)) {
			return { checked: true, ok: true, detail: 'No embedded JS engine framework in .app/Frameworks' };
		}
		const entries = readdirSync(frameworksDir);
		const forbidden = entries.filter((e) => JS_ENGINE_ARTIFACT_MARKERS.includes(e));
		if (forbidden.length) {
			return { checked: true, ok: false, detail: `Embedded JS engine framework(s) found: ${forbidden.join(', ')}` };
		}
		return { checked: true, ok: true, detail: `Verified engine-free .app (${entries.length} native framework(s), 0 JS engine frameworks)` };
	}
	// Android: inspect APK ZIP central directory (or exploded directory's lib/ tree) directly without spawning unzip.
	const st = statSync(artifactPath);
	if (st.isDirectory()) {
		const libDir = join(artifactPath, 'lib');
		if (!existsSync(libDir)) {
			return { checked: true, ok: true, detail: 'Verified engine-free Android artifact directory (no lib/ directory)' };
		}
		const libs: string[] = [];
		for (const abi of readdirSync(libDir)) {
			const abiDir = join(libDir, abi);
			if (statSync(abiDir).isDirectory()) {
				for (const f of readdirSync(abiDir)) if (f.endsWith('.so')) libs.push(f);
			}
		}
		const forbidden = [...new Set(libs.filter((f) => JS_ENGINE_ARTIFACT_MARKERS.includes(f)))];
		if (forbidden.length) {
			return { checked: true, ok: false, detail: `Embedded JS engine native lib(s) found: ${forbidden.join(', ')}` };
		}
		return { checked: true, ok: true, detail: `Verified engine-free Android directory (${libs.length} native .so lib(s), 0 JS engine libs)` };
	}
	const entries = listZipEntryNames(artifactPath);
	if (!entries) {
		return { checked: false, ok: false, detail: `Could not read APK archive entries for engine-free verification: ${artifactPath}` };
	}
	const nativeLibs = entries.filter((e) => e.endsWith('.so')).map((e) => basename(e));
	const forbidden = [...new Set(nativeLibs.filter((f) => JS_ENGINE_ARTIFACT_MARKERS.includes(f)))];
	if (forbidden.length) {
		return { checked: true, ok: false, detail: `Embedded JS engine native lib(s) found in APK: ${forbidden.join(', ')}` };
	}
	return { checked: true, ok: true, detail: `Verified engine-free APK (${nativeLibs.length} native .so lib(s), 0 JS engine libs)` };
}

/**
 * Evaluates all verification gates under fail-closed semantics:
 * - Missing/corrupt required evidence => 'incomplete' (ok = false)
 * - Evidence present with mismatches/crashes/faults/regressions => 'fail' (ok = false)
 * - All required evidence present and all active gates satisfied => 'pass' (ok = true)
 */
export function evaluateVerificationGate(input: VerificationGateInput, policy: VerificationGatePolicy): VerificationGateResult {
	const nowMs = policy.nowMs ?? Date.now();
	const evidenceIssues: EvidenceIssue[] = [...input.evidenceIssues];
	const gates: GateCheckResult[] = [];
	const failures: string[] = [];
	const waived: Array<{ gate: string; divergenceId: string; reason: string }> = [];

	// 1. Evidence completeness checks (fail-closed, never waivable).
	if (input.expectedShots > 0 && input.shots.length < input.expectedShots) {
		const missingCount = input.expectedShots - input.shots.length;
		if (!evidenceIssues.some((e) => e.kind === 'missing-screenshot')) {
			evidenceIssues.push({
				kind: 'missing-screenshot',
				detail: `Expected ${input.expectedShots} screenshot comparison(s), but only ${input.shots.length} were captured (${missingCount} missing)`,
			});
		}
	}

	if (policy.requireLayout) {
		for (const s of input.shots) {
			if (!s.layout) {
				const alreadyTracked = evidenceIssues.some(
					(e) => (e.kind === 'missing-layout' || e.kind === 'layout-parse-error') && e.screen === s.screen && e.shot === s.shot,
				);
				if (!alreadyTracked) {
					evidenceIssues.push({
						kind: 'missing-layout',
						screen: s.screen,
						shot: s.shot,
						detail: `Missing layout tree comparison for ${s.screen}/${s.shot}`,
					});
				}
			}
		}
	}

	if (policy.requirePerformance && !input.performance) {
		if (!evidenceIssues.some((e) => e.kind === 'missing-performance')) {
			evidenceIssues.push({
				kind: 'missing-performance',
				detail: 'Performance verification was required, but launch/TTI comparison metrics are missing',
			});
		}
	}

	if (policy.requireBehavioral) {
		if (!input.behavioral || (input.behavioral.jsTotalEvents === 0 && input.behavioral.compiledTotalEvents === 0)) {
			evidenceIssues.push({
				kind: 'missing-trace',
				detail: 'Behavioral trace verification was required, but no NS_VERIFY_EVENT / NS_VERIFY_CHECKPOINT events were captured',
			});
		}
	}

	if (input.behavioral && (input.behavioral.parseErrors.js.length > 0 || input.behavioral.parseErrors.compiled.length > 0)) {
		for (const pe of input.behavioral.parseErrors.js) {
			evidenceIssues.push({ kind: 'trace-parse-error', detail: `JS trace parse error (line ${pe.lineNumber}): ${pe.reason}` });
		}
		for (const pe of input.behavioral.parseErrors.compiled) {
			evidenceIssues.push({ kind: 'trace-parse-error', detail: `Compiled trace parse error (line ${pe.lineNumber}): ${pe.reason}` });
		}
	}

	if (input.manifestValidation) {
		for (const issue of input.manifestValidation.issues) {
			if (issue.severity === 'incomplete') {
				evidenceIssues.push({ kind: issue.kind === 'missing-artifact' ? 'missing-recording' : 'manifest-incomplete', detail: issue.detail });
			}
		}
	}

	gates.push({
		layer: 'evidence',
		name: 'Evidence completeness',
		outcome: evidenceIssues.length === 0 ? 'pass' : 'incomplete',
		detail: evidenceIssues.length === 0 ? `All required evidence captured (${input.shots.length} shot(s))` : `${evidenceIssues.length} missing/corrupt evidence issue(s)`,
	});

	// 2. Runtime stability (crashes, critical runtime faults, blank screens, stuck transitions) — crashes never waivable.
	const runtimeProblems: string[] = [];
	for (const c of input.crashes) runtimeProblems.push(`crash: ${c}`);
	for (const s of input.shots) {
		if (s.blankScreen?.compiledBlank) runtimeProblems.push(`blank screen on ${s.screen}/${s.shot}`);
		if (s.blankScreen?.layoutCollapsed) runtimeProblems.push(`layout collapsed on ${s.screen}/${s.shot}`);
	}
	for (const st of input.stuckTransitions) {
		runtimeProblems.push(`stuck transition on ${st.screen} (${st.fromShot} -> ${st.toShot})`);
	}
	for (const f of input.runtimeFaults) {
		if (f.severity !== 'critical') continue;
		const waiver = findAcceptedDivergence(policy.acceptedDivergences, 'runtime', `${f.screen}:${f.category}`, nowMs);
		if (waiver) {
			waived.push({ gate: `runtime:${f.screen}:${f.category}`, divergenceId: waiver.id, reason: waiver.reason });
		} else {
			runtimeProblems.push(`runtime fault [${f.category}] on ${f.screen}: ${f.message}`);
		}
	}
	if (runtimeProblems.length) failures.push(...runtimeProblems);
	gates.push({
		layer: 'runtime',
		name: 'Runtime stability',
		outcome: runtimeProblems.length === 0 ? 'pass' : 'fail',
		detail: runtimeProblems.length === 0 ? '0 crashes, 0 blank screens, 0 stuck transitions, 0 critical faults' : runtimeProblems.join('; '),
	});

	// 3. Visual parity.
	const visualProblems: string[] = [];
	for (const s of input.shots) {
		const passed = policy.maxDiffPercent !== undefined ? s.diffPercent <= policy.maxDiffPercent : s.differ <= policy.tolerance;
		if (!passed) {
			const target = `${s.screen}/${s.shot}`;
			const waiver = findAcceptedDivergence(policy.acceptedDivergences, 'visual', target, nowMs);
			if (waiver) {
				waived.push({ gate: `visual:${target}`, divergenceId: waiver.id, reason: waiver.reason });
			} else {
				visualProblems.push(
					`${target}: ${s.differ} px (${s.diffPercent}%) exceeded ${policy.maxDiffPercent !== undefined ? `maxDiffPercent=${policy.maxDiffPercent}%` : `tolerance=${policy.tolerance}px`}`,
				);
			}
		}
	}
	if (visualProblems.length) failures.push(...visualProblems);
	const visualOutcome: VerificationOutcome =
		evidenceIssues.some((e) => e.kind === 'missing-screenshot') && visualProblems.length === 0
			? 'incomplete'
			: visualProblems.length === 0
				? 'pass'
				: 'fail';
	gates.push({
		layer: 'visual',
		name: 'Visual parity',
		outcome: visualOutcome,
		detail: visualProblems.length === 0 ? `${input.shots.length} shot(s) within visual threshold` : visualProblems.join('; '),
	});

	// 4. Structural layout & accessibility parity.
	const effectiveLayoutThresholds: LayoutGateThresholds | undefined =
		policy.layoutThresholds || policy.strict
			? { ...(policy.layoutThresholds ?? {}), strict: policy.layoutThresholds?.strict ?? policy.strict }
			: undefined;

	const layoutProblems: string[] = [];
	const a11yProblems: string[] = [];
	if (effectiveLayoutThresholds) {
		for (const s of input.shots) {
			if (!s.layout) continue;
			const target = `${s.screen}/${s.shot}`;
			const layoutOnlyThresholds: LayoutGateThresholds = {
				strict: effectiveLayoutThresholds.strict,
				maxMissing: effectiveLayoutThresholds.maxMissing,
				maxExtra: effectiveLayoutThresholds.maxExtra,
				maxShifted: effectiveLayoutThresholds.maxShifted,
				maxResized: effectiveLayoutThresholds.maxResized,
				maxShift: effectiveLayoutThresholds.maxShift,
				maxResize: effectiveLayoutThresholds.maxResize,
				maxA11yMismatches: Number.POSITIVE_INFINITY,
			};
			const layoutEval = evaluateLayoutParity(s.layout, layoutOnlyThresholds);
			if (!layoutEval.ok) {
				const waiver = findAcceptedDivergence(policy.acceptedDivergences, 'layout', target, nowMs);
				if (waiver) waived.push({ gate: `layout:${target}`, divergenceId: waiver.id, reason: waiver.reason });
				else layoutProblems.push(`${target}: ${layoutEval.reasons.join(', ')}`);
			}

			const maxA11y = effectiveLayoutThresholds.maxA11yMismatches ?? (effectiveLayoutThresholds.strict ? 0 : undefined);
			const a11yCount = s.layout.a11yMismatches ?? 0;
			if (maxA11y !== undefined && a11yCount > maxA11y) {
				const waiver = findAcceptedDivergence(policy.acceptedDivergences, 'accessibility', target, nowMs);
				if (waiver) waived.push({ gate: `accessibility:${target}`, divergenceId: waiver.id, reason: waiver.reason });
				else a11yProblems.push(`${target}: ${a11yCount} accessibility mismatch(es) exceeded limit (${maxA11y})`);
			}
		}
	}
	if (layoutProblems.length) failures.push(...layoutProblems);
	if (a11yProblems.length) failures.push(...a11yProblems);

	const layoutMissing = evidenceIssues.some((e) => e.kind === 'missing-layout' || e.kind === 'layout-parse-error');
	gates.push({
		layer: 'layout',
		name: 'Layout parity',
		outcome: layoutProblems.length > 0 ? 'fail' : layoutMissing ? 'incomplete' : 'pass',
		detail:
			layoutProblems.length > 0
				? layoutProblems.join('; ')
				: layoutMissing
					? 'Layout tree evidence missing or unparseable'
					: effectiveLayoutThresholds
						? 'Layout structure within configured thresholds'
						: 'Layout trees captured (diagnostic mode)',
	});
	gates.push({
		layer: 'accessibility',
		name: 'Accessibility parity',
		outcome: a11yProblems.length > 0 ? 'fail' : layoutMissing ? 'incomplete' : 'pass',
		detail:
			a11yProblems.length > 0
				? a11yProblems.join('; ')
				: layoutMissing
					? 'Accessibility tree evidence missing or unparseable'
					: effectiveLayoutThresholds
						? 'Accessibility labels, values, and identifiers match'
						: 'Accessibility deltas recorded (diagnostic mode)',
	});

	// 5. Behavioral & side-effect parity.
	const behavioralProblems: string[] = [];
	if (input.behavioral) {
		for (const d of input.behavioral.divergences) {
			if (d.channel === 'parse') continue; // tracked as incomplete evidence above
			const waiver =
				findAcceptedDivergence(policy.acceptedDivergences, 'behavioral', `${d.channel}:${d.kind}`, nowMs) ??
				(d.target ? findAcceptedDivergence(policy.acceptedDivergences, 'behavioral', `${d.channel}:${d.target}`, nowMs) : undefined);
			if (waiver) {
				waived.push({ gate: `behavioral:${d.channel}:${d.kind}`, divergenceId: waiver.id, reason: waiver.reason });
			} else {
				behavioralProblems.push(`[${d.channel}] ${d.detail}`);
			}
		}
	}
	if (behavioralProblems.length) failures.push(...behavioralProblems);
	const traceEvidenceBad = evidenceIssues.some((e) => e.kind === 'missing-trace' || e.kind === 'trace-parse-error');
	gates.push({
		layer: 'behavioral',
		name: 'Behavioral & side-effect parity',
		outcome: behavioralProblems.length > 0 ? 'fail' : traceEvidenceBad ? 'incomplete' : 'pass',
		detail:
			behavioralProblems.length > 0
				? behavioralProblems.slice(0, 5).join('; ')
				: traceEvidenceBad
					? 'Behavioral trace evidence missing or malformed'
					: input.behavioral
						? `JS=${input.behavioral.jsTotalEvents} / Compiled=${input.behavioral.compiledTotalEvents} event(s) matched`
						: 'No behavioral trace events emitted',
	});

	// 6. Performance parity.
	const perfProblems: string[] = [];
	if (input.performance?.regressed) {
		const waiver = findAcceptedDivergence(policy.acceptedDivergences, 'performance', 'launch-tti', nowMs);
		if (waiver) {
			waived.push({ gate: 'performance:launch-tti', divergenceId: waiver.id, reason: waiver.reason });
		} else {
			perfProblems.push(...input.performance.reasons);
		}
	}
	if (perfProblems.length) failures.push(...perfProblems);
	const perfMissing = evidenceIssues.some((e) => e.kind === 'missing-performance');
	gates.push({
		layer: 'performance',
		name: 'Performance budgets',
		outcome: perfProblems.length > 0 ? 'fail' : perfMissing ? 'incomplete' : 'pass',
		detail:
			perfProblems.length > 0
				? perfProblems.join('; ')
				: perfMissing
					? 'Required launch/TTI performance metrics missing'
					: input.performance
						? `Launch ${input.performance.compiled.coldLaunchMs}ms (${input.performance.launchDeltaMs >= 0 ? '+' : ''}${input.performance.launchDeltaMs}ms), TTI ${input.performance.compiled.ttiMs}ms`
						: 'Performance runs skipped (--runs 0)',
	});

	// 7. Provenance & manifest integrity.
	if (input.manifestValidation) {
		const failIssues = input.manifestValidation.issues.filter((i) => i.severity === 'fail');
		for (const i of failIssues) failures.push(`provenance: ${i.detail}`);
		gates.push({
			layer: 'provenance',
			name: 'Verification integrity & provenance',
			outcome: input.manifestValidation.outcome,
			detail: input.manifestValidation.valid ? 'Manifest, artifact hashes, and baseline provenance verified' : input.manifestValidation.issues.map((i) => i.detail).join('; '),
		});
	}

	// 8. Optional engine-free artifact check (fail-closed: unchecked artifact => 'incomplete', never 'pass').
	if (input.compiledArtifactPath) {
		const ef = checkEngineFreeArtifact(input.compiledArtifactPath, input.platform);
		if (ef.checked && !ef.ok) failures.push(ef.detail);
		gates.push({
			layer: 'engine-free',
			name: 'Engine-free artifact',
			outcome: ef.checked ? (ef.ok ? 'pass' : 'fail') : 'incomplete',
			detail: ef.detail,
		});
	}

	// Final three-way outcome: any failure => 'fail'; otherwise any incomplete evidence => 'incomplete'; else 'pass'.
	const hasFail = failures.length > 0 || gates.some((g) => g.outcome === 'fail');
	const hasIncomplete = evidenceIssues.length > 0 || gates.some((g) => g.outcome === 'incomplete');
	const outcome: VerificationOutcome = hasFail ? 'fail' : hasIncomplete ? 'incomplete' : 'pass';

	return {
		outcome,
		ok: outcome === 'pass',
		gates,
		evidenceIssues,
		failures,
		waived,
	};
}

/** Builds a structured ReleaseCertificationReport summarizing every verification layer. */
export function buildCertificationReport(
	platform: 'ios' | 'android',
	gateResult: VerificationGateResult,
	compiledArtifactPath?: string,
): ReleaseCertificationReport {
	const engineFree = compiledArtifactPath ? checkEngineFreeArtifact(compiledArtifactPath, platform) : undefined;
	const layers: CertificationLayerEntry[] = gateResult.gates.map((g) => ({
		layer: g.name,
		evidence: g.layer,
		outcome: g.outcome,
		detail: g.detail,
	}));
	return {
		platform,
		outcome: gateResult.outcome,
		certified: gateResult.outcome === 'pass',
		generatedAt: new Date().toISOString(),
		...(engineFree ? { engineFree } : {}),
		layers,
	};
}

/** Formats a Markdown/CLI release certification table. */
export function formatCertificationSummary(cert: ReleaseCertificationReport): string {
	const badge = (o: VerificationOutcome) => (o === 'pass' ? 'PASS' : o === 'incomplete' ? 'INCOMPLETE' : 'FAIL');
	const lines = [
		'',
		`=== NativeScript Release Verification Certification (${cert.platform}) ===`,
		...cert.layers.map((l) => `  [${badge(l.outcome).padEnd(10)}] ${l.layer.padEnd(36)} ${l.detail}`),
		'',
		`Release verification: ${cert.outcome.toUpperCase()}`,
	];
	return lines.join('\n');
}
