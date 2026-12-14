#!/usr/bin/env node
// Preflight diagnostics for `@nstudio/nativescript-compiler`: checks host toolchains, generated kits,
// `@nativescript/core` version parity, detected framework adapter, and engine-bound/binary plugins.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import ts from 'typescript';
import { detectFramework } from '../adapters/framework.ts';
import { adapterOf, availableAdapters, compilerVersion, type AdapterManifest } from '../adapters/load.ts';
import { checkContract, installedVersion, kitManifest } from '../driver/contract.ts';
import { preflight, type PreflightFinding } from '../driver/preflight.ts';
import { checkToolchain } from '../driver/toolchain.ts';
import { appBindings, pluginStubs, unboundEnginePlugins } from '../plugins/bindings.ts';
import { productionPlugins, releaseOptions, stubbedPlugins } from '../targets/resources.ts';

export type CheckStatus = 'ok' | 'warn' | 'error';

export interface DoctorCheck {
	category: string;
	status: CheckStatus;
	message: string;
}

export type DoctorReadiness = 'ready' | 'ready-with-warnings' | 'blocked';

export interface DoctorPreflightSummary {
	filesScanned: number;
	findings: PreflightFinding[];
	byId: Record<string, number>;
}

export interface DoctorPluginInventory {
	platform: 'ios' | 'android';
	total: number;
	bindings: number;
	stubbed: number;
	sourceOverrides: number;
}

export interface DoctorReport {
	compilerVersion: string;
	projectDir: string | null;
	framework: string | null;
	readiness: DoctorReadiness;
	checks: DoctorCheck[];
	plugins: DoctorPluginInventory[];
	preflight?: DoctorPreflightSummary;
	errors: number;
	warnings: number;
}

export interface DoctorOptions {
	/** Run a fast static TypeScript preflight scan over app sources (default true). */
	preflight?: boolean;
}

/** Built-in compile-time flags injected automatically by NativeScript's Vite and webpack bundlers. */
const BUILTIN_BUNDLER_DEFINES = ['__DEV__', '__IOS__', '__ANDROID__', '__APPLE__', '__VISIONOS__', '__TVOS__', '__UI_USE_XML_PARSER__', '__UI_USE_EXTERNAL_RENDERER__'];

/** Statically scans Vite / webpack config files in `projectDir` for compile-time `define` / `DefinePlugin` keys. */
export function discoverBundlerDefines(projectDir: string): Set<string> {
	const defined = new Set<string>(BUILTIN_BUNDLER_DEFINES);
	const candidates = [
		'vite.config.ts',
		'vite.config.mts',
		'vite.config.mjs',
		'vite.config.js',
		'vite.config.cjs',
		'webpack.config.ts',
		'webpack.config.mjs',
		'webpack.config.js',
		'webpack.config.cjs',
	];
	const recordKey = (key: string) => {
		defined.add(key);
		const stripped = /^(?:global|globalThis|window|self)\.(.+)$/.exec(key)?.[1];
		if (stripped) defined.add(stripped);
	};
	const collectObject = (obj: ts.ObjectLiteralExpression, prefix = '') => {
		for (const prop of obj.properties) {
			if (!ts.isPropertyAssignment(prop)) continue;
			const rawKey = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : null;
			if (!rawKey) continue;
			const full = prefix ? `${prefix}.${rawKey}` : rawKey;
			const init = ts.skipParentheses(prop.initializer);
			if (ts.isObjectLiteralExpression(init)) {
				collectObject(init, full);
			} else {
				recordKey(full);
			}
		}
	};
	const visit = (node: ts.Node) => {
		if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === 'define') {
			const init = ts.skipParentheses(node.initializer);
			if (ts.isObjectLiteralExpression(init)) collectObject(init);
		} else if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && node.arguments?.length) {
			const callee = node.expression;
			const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
			if (name === 'DefinePlugin' || name === 'define') {
				const arg0 = ts.skipParentheses(node.arguments[0]);
				if (ts.isObjectLiteralExpression(arg0)) collectObject(arg0);
			}
		}
		ts.forEachChild(node, visit);
	};
	for (const file of candidates) {
		const full = join(projectDir, file);
		if (!existsSync(full)) continue;
		try {
			const sf = ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true);
			visit(sf);
		} catch {}
	}
	return defined;
}

function runAppPreflight(projectDir: string, appFiles: readonly string[]): DoctorPreflightSummary {
	const tsFiles = appFiles.filter((f) => /\.[cm]?tsx?$/.test(f) && !f.endsWith('.d.ts') && !/\.(?:spec|test)\.[cm]?tsx?$/.test(f) && !/(?:^|[\\/])__tests__[\\/]/.test(f));
	if (!tsFiles.length) return { filesScanned: 0, findings: [], byId: {} };
	const declFiles = appFiles.filter((f) => f.endsWith('.d.ts'));
	let compilerOptions: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, skipLibCheck: true, noEmit: true, allowJs: true, jsx: ts.JsxEmit.Preserve };
	const tsconfig = join(projectDir, 'tsconfig.json');
	if (existsSync(tsconfig)) {
		try {
			const read = ts.readConfigFile(tsconfig, (p) => readFileSync(p, 'utf8'));
			if (read.config) {
				const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, projectDir);
				compilerOptions = { ...parsed.options, skipLibCheck: true, noEmit: true };
			}
		} catch {}
	}
	const program = ts.createProgram([...tsFiles, ...declFiles], compilerOptions);
	const appSet = new Set(tsFiles.map((f) => resolve(f)));
	const sources = program.getSourceFiles().filter((sf) => !sf.isDeclarationFile && appSet.has(resolve(sf.fileName)));
	const definedNames = discoverBundlerDefines(projectDir);
	const findings = preflight(program.getTypeChecker(), sources, undefined, undefined, undefined, definedNames);
	const byId: Record<string, number> = {};
	for (const f of findings) byId[f.id] = (byId[f.id] ?? 0) + 1;
	return { filesScanned: sources.length, findings, byId };
}

function readinessOf(errors: number, warnings: number): DoctorReadiness {
	return errors > 0 ? 'blocked' : warnings > 0 ? 'ready-with-warnings' : 'ready';
}

function collectAppFiles(appDir: string): string[] {
	if (!existsSync(appDir)) return [];
	const files: string[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir).sort()) {
			const full = join(dir, name);
			if (statSync(full).isDirectory()) walk(full);
			else files.push(full);
		}
	};
	walk(appDir);
	return files;
}

export function runDoctor(appPath: string | null, platforms: readonly ('ios' | 'android')[] = ['ios', 'android'], options: DoctorOptions = {}): DoctorReport {
	const checks: DoctorCheck[] = [];
	const plugins: DoctorPluginInventory[] = [];
	const version = compilerVersion();
	const add = (category: string, status: CheckStatus, message: string) => checks.push({ category, status, message });

	for (const platform of platforms) {
		const tc = checkToolchain(platform);
		if (!tc.errors.length && !tc.warnings.length) {
			add(`toolchain:${platform}`, 'ok', `${platform === 'ios' ? 'iOS (Xcode)' : 'Android (JDK + SDK)'} toolchain ready`);
		}
		for (const w of tc.warnings) add(`toolchain:${platform}`, 'warn', w);
		for (const e of tc.errors) add(`toolchain:${platform}`, 'error', e);

		const kit = kitManifest(platform);
		if (kit) {
			add(`kit:${platform}`, 'ok', `NativeScriptKit (${platform}) generated from @nativescript/core ${kit.core}`);
		} else {
			add(`kit:${platform}`, 'error', `NativeScriptKit (${platform}) is not generated yet (run nx run compiler:${platform === 'ios' ? 'kit' : 'kit-android'})`);
		}
	}

	const projectDir = appPath && existsSync(join(resolve(appPath), 'package.json')) ? resolve(appPath) : null;
	let framework: string | null = null;
	if (!projectDir) {
		add('project', 'warn', 'No NativeScript project found in the current directory; skipped project, framework, and plugin checks.');
		const errors = checks.filter((c) => c.status === 'error').length;
		const warnings = checks.filter((c) => c.status === 'warn').length;
		return {
			compilerVersion: version,
			projectDir: null,
			framework: null,
			readiness: readinessOf(errors, warnings),
			checks,
			plugins,
			errors,
			warnings,
		};
	}

	const pkg = JSON.parse(readFileSync(join(projectDir, 'package.json'), 'utf8')) as { main?: string };
	const coreVersion = installedVersion(projectDir, '@nativescript/core');
	if (coreVersion) {
		add('core', 'ok', `Installed @nativescript/core ${coreVersion}`);
	} else {
		add('core', 'error', '@nativescript/core is not installed in node_modules (run npm install)');
	}

	const entry = join(projectDir, pkg.main ?? 'app/app.ts');
	const appDir = dirname(entry);
	const files = collectAppFiles(appDir);
	const adapters = availableAdapters(projectDir);
	framework = detectFramework(projectDir, adapters, entry, files, appDir);

	let adapterPkg: AdapterManifest | null = null;
	if (!framework) {
		add('framework', 'warn', 'Could not detect a NativeScript framework from package.json or app files.');
	} else if (framework === 'core') {
		add('framework', 'ok', 'Detected core (XML + TypeScript) — no framework adapter required');
	} else {
		try {
			adapterPkg = adapterOf(framework, adapters);
			add('framework', 'ok', `Detected ${framework} with adapter ${adapterPkg.name}@${adapterPkg.version}`);
		} catch (err) {
			add('framework', 'error', (err as Error).message);
		}
	}

	const stubModules = pluginStubs(projectDir);
	for (const platform of platforms) {
		const opts = releaseOptions(projectDir, platform);
		const contract = checkContract({
			app: projectDir,
			platform,
			adapter: adapterPkg,
			allowCoreMismatch: opts.allowCoreMismatch === true,
			allowUntestedFrameworks: opts.allowUntestedFrameworks === true,
		});
		for (const w of contract.warnings) add(`contract:${platform}`, 'warn', w);
		for (const e of contract.errors) add(`contract:${platform}`, 'error', e);

		const stubs = stubbedPlugins(projectDir, platform, stubModules);
		for (const e of stubs.errors) add(`plugins:${platform}`, 'error', e);
		if (stubs.stubbed.length) {
			add(`plugins:${platform}`, 'warn', `Stubbed binary plugins (${platform}): ${stubs.stubbed.join(', ')}`);
		}
		try {
			const stubSet = new Set(stubs.stubbed);
			const prodPlugins = productionPlugins(projectDir, platform, stubSet);
			const bindings = appBindings(projectDir, platform, stubSet);
			const unbound = unboundEnginePlugins(projectDir, platform, bindings, stubSet);
			const sourceOverrides = Object.keys((opts.pluginSources ?? {}) as Record<string, string>).length;
			plugins.push({
				platform,
				total: prodPlugins.length,
				bindings: bindings.length,
				stubbed: stubs.stubbed.length,
				sourceOverrides,
			});
			for (const e of unbound) add(`plugins:${platform}`, 'error', e);
			if (!stubs.errors.length && !unbound.length) {
				const parts = [`${prodPlugins.length} plugin${prodPlugins.length === 1 ? '' : 's'}`];
				if (bindings.length) parts.push(`${bindings.length} native binding${bindings.length === 1 ? '' : 's'}`);
				if (stubs.stubbed.length) parts.push(`${stubs.stubbed.length} stubbed`);
				if (sourceOverrides) parts.push(`${sourceOverrides} source override${sourceOverrides === 1 ? '' : 's'}`);
				add(`plugins:${platform}`, 'ok', `Plugins (${platform}) ready (${parts.join(', ')})`);
			}
		} catch (err) {
			add(`plugins:${platform}`, 'error', (err as Error).message);
		}
	}

	let preflightSummary: DoctorPreflightSummary | undefined;
	if (options.preflight !== false) {
		preflightSummary = runAppPreflight(projectDir, files);
		if (!preflightSummary.findings.length) {
			add('preflight', 'ok', `Preflight source scan clean (${preflightSummary.filesScanned} file${preflightSummary.filesScanned === 1 ? '' : 's'} scanned)`);
		} else {
			const groups = Object.entries(preflightSummary.byId)
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([id, n]) => `${id} (${n})`)
				.join(', ');
			add('preflight', 'error', `Preflight found ${preflightSummary.findings.length} unsupported construct${preflightSummary.findings.length === 1 ? '' : 's'} across ${preflightSummary.filesScanned} files: ${groups}`);
			for (const f of preflightSummary.findings.slice(0, 10)) {
				const rel = relative(projectDir, f.file).replace(/\\/g, '/');
				add('preflight', 'error', `${rel}:${f.line} [${f.id}] ${f.what} — ${f.hint}`);
			}
			if (preflightSummary.findings.length > 10) {
				add('preflight', 'error', `... and ${preflightSummary.findings.length - 10} more preflight finding(s)`);
			}
		}
	}

	const errors = checks.filter((c) => c.status === 'error').length;
	const warnings = checks.filter((c) => c.status === 'warn').length;
	return {
		compilerVersion: version,
		projectDir,
		framework,
		readiness: readinessOf(errors, warnings),
		checks,
		plugins,
		...(preflightSummary ? { preflight: preflightSummary } : {}),
		errors,
		warnings,
	};
}

function main(): void {
	const parsed = parseArgs({
		options: {
			platform: { type: 'string' },
			json: { type: 'boolean' },
			'no-preflight': { type: 'boolean' },
			help: { type: 'boolean' },
		},
		allowPositionals: true,
	});
	if (parsed.values.help) {
		console.log('ns-compiled-doctor [app folder] [--platform ios|android|both] [--no-preflight] [--json]');
		process.exit(0);
	}
	const rawPlatform = (parsed.values.platform ?? 'both').toLowerCase();
	if (rawPlatform !== 'ios' && rawPlatform !== 'android' && rawPlatform !== 'both') {
		console.error(`error: --platform ${rawPlatform}: expected ios, android, or both`);
		process.exit(2);
	}
	const platforms: readonly ('ios' | 'android')[] = rawPlatform === 'both' ? ['ios', 'android'] : [rawPlatform];
	const report = runDoctor(parsed.positionals[0] ?? process.cwd(), platforms, { preflight: !parsed.values['no-preflight'] });
	if (parsed.values.json) {
		console.log(JSON.stringify(report, null, 2));
	} else {
		console.log(`@nstudio/nativescript-compiler ${report.compilerVersion}`);
		if (report.projectDir) console.log(`Project: ${report.projectDir}`);
		for (const item of report.checks) {
			const icon = item.status === 'ok' ? '✓' : item.status === 'warn' ? '!' : '✗';
			console.log(`  ${icon} [${item.category}] ${item.message}`);
		}
		const verdict = report.readiness === 'ready' ? 'READY' : report.readiness === 'ready-with-warnings' ? 'READY WITH WARNINGS' : 'BLOCKED';
		console.log(`\nReadiness: ${verdict} (${report.errors} error(s), ${report.warnings} warning(s))`);
	}
	process.exit(report.errors > 0 ? 1 : 0);
}

const isEntry = process.argv[1] && /(?:^|[\\/])(?:doctor\.(?:ts|js)|ns-compiled-doctor\.js)$/.test(process.argv[1]);
if (isEntry) main();
