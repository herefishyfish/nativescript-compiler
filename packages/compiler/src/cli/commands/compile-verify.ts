import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { booleanOption, defineCommand, provideProject, stringOption, type CliLogger, type CliProjectData } from '../contracts.ts';
import { buildCompileArgs, compiledOutputDir, compilerBin, resolveCompilerPackage, runNodeBin } from '../runtime.ts';
import type { VerifyReport } from '../../tools/verify-diagnostics.ts';

function writeOptimizeProfile(appDir: string, platform: 'ios' | 'android', deferInits: string[]): { path: string; previous: string | null } {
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

function findArtifact(dir: string, suffix: string): string | undefined {
	if (!existsSync(dir)) return undefined;
	const match = readdirSync(dir).find((entry) => entry.endsWith(suffix));
	return match ? join(dir, match) : undefined;
}

function findJsIosApp(platformsDir: string): string | undefined {
	const direct = findArtifact(join(platformsDir, 'ios', 'build', 'Release-iphonesimulator'), '.app');
	if (direct) return direct;
	const dd = join(platformsDir, 'ios', 'build', 'DerivedData');
	if (existsSync(dd)) {
		for (const entry of readdirSync(dd)) {
			const hit = findArtifact(join(dd, entry, 'Build', 'Products', 'Release-iphonesimulator'), '.app');
			if (hit) return hit;
		}
	}
	return undefined;
}

const options = {
	steps: stringOption({ hasSensitiveValue: true, description: 'Path to verify.json steps file (defaults to <project>/verify.json if present).' }),
	out: stringOption({ hasSensitiveValue: true, description: 'Output directory for screenshots, heatmaps, and diff/perf report (default: platforms/compiled/verify).' }),
	device: stringOption({ description: 'Target simulator UDID (iOS) or adb device serial (Android).' }),
	jsApp: stringOption({ hasSensitiveValue: true, description: 'Existing JavaScript Release .app/.apk to compare against instead of running `ns build <platform> --release`.' }),
	compiledApp: stringOption({ hasSensitiveValue: true, description: 'Existing compiled Release .app/.apk to compare instead of building a fresh one.' }),
	tolerance: stringOption({ description: 'Maximum differing pixel count per shot (default: 0 unless --max-diff-percent is set).' }),
	maxDiffPercent: stringOption({ description: 'Maximum differing pixel percentage per shot (0..100, e.g. 0.5).' }),
	channelTolerance: stringOption({ description: 'Maximum per-channel RGB delta (0..255) ignored for anti-aliasing noise (default: 0).' }),
	runs: stringOption({ description: 'Number of cold-launch & TTI measurement runs per build (default: 2; 0 skips perf timing).' }),
	maxLaunchMs: stringOption({ description: 'Maximum allowed compiled cold-launch time in milliseconds.' }),
	maxTtiMs: stringOption({ description: 'Maximum allowed compiled time-to-interactive (TTI) in milliseconds.' }),
	maxLaunchRegressionPct: stringOption({ description: 'Maximum allowed compiled cold-launch regression % vs JS baseline (default: 15).' }),
	maxTtiRegressionPct: stringOption({ description: 'Maximum allowed compiled TTI regression % vs JS baseline (default: 15).' }),
	autoOptimize: booleanOption({ description: 'Automatically apply safe compiler startup optimizations (deferring slow non-boot initializers), recompile, re-verify, and roll back if anything regresses.' }),
	keepData: booleanOption({ description: 'Preserve existing app data/Keychain session across JS & compiled installs (skip uninstall).' }),
	noLayoutDiff: booleanOption({ description: 'Skip native layout-tree snapshot & diff capture alongside screenshots.' }),
	explore: stringOption({ description: 'Auto-discover and tap up to N visible controls/cards per screen (e.g. --explore 4) to catch blank screens, crashes, and stuck flows.' }),
	exploreDepth: stringOption({ description: 'Maximum stateful exploration depth when --explore is set (default: 1).' }),
	strict: booleanOption({ description: 'Fail closed on structural layout, accessibility, behavioral, performance, and evidence completeness gates.' }),
	maxMissingNodes: stringOption({ description: 'Maximum allowed missing layout nodes per shot.' }),
	maxExtraNodes: stringOption({ description: 'Maximum allowed extra layout nodes per shot.' }),
	maxLayoutShift: stringOption({ description: 'Maximum allowed layout position shift (pt on iOS, px on Android).' }),
	maxLayoutResize: stringOption({ description: 'Maximum allowed layout size delta (pt on iOS, px on Android).' }),
	maxA11yMismatches: stringOption({ description: 'Maximum allowed accessibility parity mismatches per shot.' }),
	record: stringOption({ hasSensitiveValue: true, description: 'Record a sanitized VerificationSession artifact from the JS run to this path.' }),
	replay: stringOption({ hasSensitiveValue: true, description: 'Replay a recorded VerificationSession artifact instead of raw verify.json.' }),
	heldOut: booleanOption({ description: 'Also generate and run fresh held-out boundary input scenarios derived from the base workflow.' }),
	manifest: stringOption({ hasSensitiveValue: true, description: 'Validate recording provenance and artifact SHA-256 hashes against this manifest.' }),
	writeManifest: stringOption({ hasSensitiveValue: true, description: 'Write a verification provenance manifest file after running.' }),
	requireBehavioral: booleanOption({ description: 'Fail as incomplete if no behavioral trace events (NS_VERIFY_EVENT / NS_VERIFY_CHECKPOINT) were captured.' }),
	certify: booleanOption({ description: 'Emit a 7-layer release certification summary and inspect compiled artifact for absence of a JS engine.' }),
	routes: stringOption({ description: 'Synthesize an in-session route sweep from statically discovered routes (`all`, `unguarded`, `guarded`, or comma-separated route paths).' }),
	routeScheme: stringOption({ description: 'Deep-link URL prefix used for `navigate` steps and `--routes` sweeps (default: `ns-verify://route`).' }),
	stateFixture: stringOption({ hasSensitiveValue: true, description: 'Path to a deterministic StateFixture JSON file applied before each build run (permissions + storage).' }),
	reduceMotion: booleanOption({ description: 'Enable OS Reduce Motion (iOS) / zero animator scales (Android) to suppress ambient animation diffs.' }),
	noAutoDismissAlerts: booleanOption({ description: 'Disable automatic dismissal of OS-level system alerts (ATT, permissions, AutoFill Save Password) after app launch.' }),
	json: booleanOption({ description: 'Emit JSON output (for `ns compile verify selftest` and `ns compile verify routes`).' }),
	allowCoreMismatch: booleanOption({ description: 'Warn instead of failing when @nativescript/core differs from the kit version.' }),
};

export const compileVerifyCommand = defineCommand({
	name: 'compile|verify',
	description: 'Builds and compares the compiled release against the JavaScript release (visual, layout/a11y, behavioral side effects, route coverage, cold launch/TTI, `routes` discovery, and `selftest` mutation checks).',
	options,
	params: [{ name: 'platform', required: false, description: 'Target platform (`ios`, `android`), `routes`, or `selftest` (default: ios).' }],
	providers: [provideProject()],
	canExecute(context) {
		const target = String(context.params.platform ?? 'ios').toLowerCase();
		if (target === 'selftest' || target === 'routes') return true;
		if (target !== 'ios' && target !== 'android') {
			context.fail(`Unsupported target '${target}': expected ios, android, routes, or selftest.`, { help: false });
		}
		if (target === 'ios' && process.platform !== 'darwin') {
			context.fail('ns compile verify ios requires macOS and Xcode.', { help: false });
		}
		return true;
	},
	async run(context) {
		const target = String(context.params.platform ?? 'ios').toLowerCase();
		const projectData = context.injector.get<CliProjectData>('projectData', { optional: true });
		const logger = context.injector.get<CliLogger>('logger', { optional: true });
		const projectDir = projectData?.projectDir ?? process.cwd();
		const compilerPkg = resolveCompilerPackage(projectDir);

		if (target === 'selftest') {
			const selftestArgs = ['--selftest'];
			if (context.options.json) selftestArgs.push('--json');
			const code = await runNodeBin(compilerBin(compilerPkg, 'ns-compiled-verify'), selftestArgs, projectDir);
			if (code !== 0) {
				context.fail('Verification self-test failed: one or more planted defects escaped detection.', { help: false });
			}
			return;
		}

		if (target === 'routes') {
			const routeArgs = ['--routes-manifest', '--app-dir', projectDir];
			if (context.options.json) routeArgs.push('--json');
			const code = await runNodeBin(compilerBin(compilerPkg, 'ns-compiled-verify'), routeArgs, projectDir);
			if (code !== 0) {
				context.fail('Failed to discover application routes.', { help: false });
			}
			return;
		}

		const platform = target as 'ios' | 'android';
		if (!projectData) {
			return context.fail('ns compile verify requires a NativeScript project directory.', { help: false });
		}
		const artifactSuffix = platform === 'ios' ? '.app' : '.apk';

		let jsApp = context.options.jsApp ? resolve(projectData.projectDir, context.options.jsApp) : undefined;
		if (!jsApp) {
			logger?.info(`Building the JavaScript ${platform} release (ns build ${platform} --release)...`);
			const cliEntry = process.argv[1];
			const code = await runNodeBin(cliEntry, ['build', platform, '--release'], projectData.projectDir);
			if (code !== 0) return context.fail(`JavaScript release build failed (exit code ${code}).`, { help: false });
			const jsDir = platform === 'ios' ? join(projectData.platformsDir, 'ios', 'build', 'Release-iphonesimulator') : join(projectData.platformsDir, 'android', 'app', 'build', 'outputs', 'apk', 'release');
			jsApp = platform === 'ios' ? findJsIosApp(projectData.platformsDir) : findArtifact(jsDir, artifactSuffix);
			if (!jsApp) return context.fail(`No JavaScript ${artifactSuffix} found in ${jsDir}.`, { help: false });
		}

		const buildCompiled = async (): Promise<string | undefined> => {
			logger?.info(`Building the compiled ${platform} release (with startup profiling and behavioral verification trace)...`);
			const outDir = compiledOutputDir(projectData, platform);
			const compileArgs = buildCompileArgs(platform, projectData, { profileStartup: true, verifyTrace: true, allowCoreMismatch: context.options.allowCoreMismatch }, outDir);
			const code = await runNodeBin(compilerBin(compilerPkg, 'ns-compiled'), compileArgs, projectData.projectDir);
			if (code !== 0) {
				context.fail(`Compiled release build failed (exit code ${code}).`, { help: false });
				return undefined;
			}
			const compiledDir = platform === 'ios' ? join(outDir, 'build', 'Build', 'Products', 'Release-iphonesimulator') : join(outDir, 'build', 'outputs', 'apk', 'release');
			const found = findArtifact(compiledDir, artifactSuffix);
			if (!found) {
				context.fail(`No compiled ${artifactSuffix} found in ${compiledDir}.`, { help: false });
				return undefined;
			}
			return found;
		};

		let compiledApp = context.options.compiledApp ? resolve(projectData.projectDir, context.options.compiledApp) : undefined;
		if (!compiledApp) {
			compiledApp = await buildCompiled();
			if (!compiledApp) return;
		}

		const stepsFile = context.options.steps ? resolve(projectData.projectDir, context.options.steps) : join(projectData.projectDir, 'verify.json');
		const verifyOut = context.options.out ? resolve(projectData.projectDir, context.options.out) : join(projectData.platformsDir, 'compiled', 'verify');
		const buildVerifyArgs = (targetCompiled: string, targetOut: string): string[] => {
			const args = ['--platform', platform, '--js', jsApp!, '--compiled', targetCompiled, '--out', targetOut, '--app-dir', projectData.projectDir];
			if (context.options.replay) {
				args.push('--replay', resolve(projectData.projectDir, context.options.replay));
			} else if (existsSync(stepsFile)) {
				args.push('--steps', stepsFile);
			}
			if (context.options.device) args.push('--device', context.options.device);
			if (context.options.tolerance !== undefined) args.push('--tolerance', context.options.tolerance);
			if (context.options.maxDiffPercent !== undefined) args.push('--max-diff-percent', context.options.maxDiffPercent);
			if (context.options.channelTolerance !== undefined) args.push('--channel-tolerance', context.options.channelTolerance);
			if (context.options.runs !== undefined) args.push('--runs', context.options.runs);
			if (context.options.maxLaunchMs !== undefined) args.push('--max-launch-ms', context.options.maxLaunchMs);
			if (context.options.maxTtiMs !== undefined) args.push('--max-tti-ms', context.options.maxTtiMs);
			if (context.options.maxLaunchRegressionPct !== undefined) args.push('--max-launch-regression-pct', context.options.maxLaunchRegressionPct);
			if (context.options.maxTtiRegressionPct !== undefined) args.push('--max-tti-regression-pct', context.options.maxTtiRegressionPct);
			if (context.options.keepData) args.push('--keep-data');
			if (context.options.noLayoutDiff) args.push('--no-layout-diff');
			if (context.options.explore !== undefined) args.push('--explore', String(context.options.explore || '4'));
			if (context.options.exploreDepth !== undefined) args.push('--explore-depth', context.options.exploreDepth);
			if (context.options.strict) args.push('--strict');
			if (context.options.maxMissingNodes !== undefined) args.push('--max-missing-nodes', context.options.maxMissingNodes);
			if (context.options.maxExtraNodes !== undefined) args.push('--max-extra-nodes', context.options.maxExtraNodes);
			if (context.options.maxLayoutShift !== undefined) args.push('--max-layout-shift', context.options.maxLayoutShift);
			if (context.options.maxLayoutResize !== undefined) args.push('--max-layout-resize', context.options.maxLayoutResize);
			if (context.options.maxA11yMismatches !== undefined) args.push('--max-a11y-mismatches', context.options.maxA11yMismatches);
			if (context.options.record) args.push('--record', resolve(projectData.projectDir, context.options.record));
			if (context.options.heldOut) args.push('--held-out');
			if (context.options.manifest) args.push('--manifest', resolve(projectData.projectDir, context.options.manifest));
			if (context.options.writeManifest) args.push('--write-manifest', resolve(projectData.projectDir, context.options.writeManifest));
			if (context.options.requireBehavioral) args.push('--require-behavioral');
			if (context.options.certify) args.push('--certify');
			if (context.options.routes !== undefined) args.push('--routes', String(context.options.routes || 'unguarded'));
			if (context.options.routeScheme) args.push('--route-scheme', context.options.routeScheme);
			if (context.options.stateFixture) args.push('--state-fixture', resolve(projectData.projectDir, context.options.stateFixture));
			if (context.options.reduceMotion) args.push('--reduce-motion');
			if (context.options.noAutoDismissAlerts) args.push('--no-auto-dismiss-alerts');
			return args;
		};

		let exitCode = await runNodeBin(compilerBin(compilerPkg, 'ns-compiled-verify'), buildVerifyArgs(compiledApp, verifyOut), projectData.projectDir);

		// Closed-loop auto-optimize: if --auto-optimize is set and we built the compiled app, apply safe deferred-init candidates, recompile, re-verify, and roll back if anything worsens.
		const reportFile = join(verifyOut, 'report.json');
		if (context.options.autoOptimize && !context.options.compiledApp && existsSync(reportFile)) {
			const before = JSON.parse(readFileSync(reportFile, 'utf8')) as VerifyReport;
			const candidates = before.diagnostics.filter((d) => d.kind === 'compiler-auto' && d.deferCandidate).map((d) => d.deferCandidate!);
			if (candidates.length && (before.performance?.regressed || (before.performance?.compiled.startup?.appInitMs ?? 0) >= 40)) {
				logger?.info(`Auto-optimizing startup by deferring ${candidates.length} slow non-boot initializer(s): ${candidates.join(', ')}`);
				const backup = writeOptimizeProfile(projectData.projectDir, platform, candidates);
				const optCompiled = await buildCompiled();
				if (optCompiled) {
					const optOut = join(verifyOut, 'optimized');
					const optExit = await runNodeBin(compilerBin(compilerPkg, 'ns-compiled-verify'), buildVerifyArgs(optCompiled, optOut), projectData.projectDir);
					const optReportFile = join(optOut, 'report.json');
					const after = existsSync(optReportFile) ? (JSON.parse(readFileSync(optReportFile, 'utf8')) as VerifyReport) : undefined;
					const beforeDiffSum = before.shots.reduce((acc, s) => acc + s.differ, 0);
					const afterDiffSum = after ? after.shots.reduce((acc, s) => acc + s.differ, 0) : Infinity;
					const beforeLaunch = before.performance?.compiled.coldLaunchMs ?? 0;
					const afterLaunch = after?.performance?.compiled.coldLaunchMs ?? Infinity;
					const beforeTti = before.performance?.compiled.ttiMs ?? 0;
					const afterTti = after?.performance?.compiled.ttiMs ?? Infinity;
					const improved = !!after && after.crashes.length === 0 && afterDiffSum <= beforeDiffSum && (afterLaunch < beforeLaunch || afterTti < beforeTti);

					if (improved && after) {
						after.autoOptimize = { applied: true, rolledBack: false, deferredInits: candidates, beforeLaunchMs: beforeLaunch, afterLaunchMs: afterLaunch, beforeTtiMs: beforeTti, afterTtiMs: afterTti };
						writeFileSync(reportFile, JSON.stringify(after, null, 2) + '\n');
						logger?.info(`Auto-optimize kept (${backup.path}): launch ${beforeLaunch}ms -> ${afterLaunch}ms, TTI ${beforeTti}ms -> ${afterTti}ms`);
						exitCode = optExit;
					} else {
						if (backup.previous === null) rmSync(backup.path, { force: true });
						else writeFileSync(backup.path, backup.previous);
						before.autoOptimize = { applied: false, rolledBack: true, deferredInits: candidates, beforeLaunchMs: beforeLaunch, afterLaunchMs: afterLaunch, beforeTtiMs: beforeTti, afterTtiMs: afterTti };
						writeFileSync(reportFile, JSON.stringify(before, null, 2) + '\n');
						logger?.warn('Auto-optimize rolled back because the optimized build did not improve launch/TTI cleanly without visual/runtime regressions.');
					}
				}
			}
		}

		if (exitCode !== 0) {
			context.fail(`Verification did not pass (fail or incomplete evidence): see ${verifyOut}`, { help: false });
		}
	},
});

export default compileVerifyCommand;
