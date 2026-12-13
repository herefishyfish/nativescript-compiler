#!/usr/bin/env node
// NativeScript CLI extension contract checks for `@nstudio/nativescript-compiler`:
// - package.json declares `nativescript:extension`, lazy `nativescript.commands`, and `nativescript.docs`;
// - dist/cli/*.cjs builds cleanly and loads via synchronous require() (how ExtensibilityService loads commands);
// - every exported command carries the cross-bundle Symbol.for marker, matches its manifest key, and ships a man page;
// - project-local compiler resolution, argument building, artifact paths, and --copy-to work as specified;
// - CLI-wide options (prototype getters of the CLI's options service) reach ns-compiled;
// - an XML app is read with the app's own @nativescript/core, not one beside the installed compiler.
//   node tests/cli/extension.ts
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildDist } from '../../bin/build-dist.mjs';
import { compileAndroidCommand } from '../../src/cli/commands/compile-android.ts';
import { compileIosCommand } from '../../src/cli/commands/compile-ios.ts';
import { COMMAND_DEFINITION_MARKER, type CliCommandContext, type CliProjectData } from '../../src/cli/contracts.ts';
import { artifactPath, buildCompileArgs, copyArtifact, DOCTOR_CLI_WIDE_OPTIONS, iosOptionsProblem, readCliOptions, readCompileAndroidOptions, readCompileIosOptions, resolveCompilerPackage } from '../../src/cli/runtime.ts';
import { runDoctor } from '../../src/tools/doctor.ts';
import { expressionParser } from '../../src/xml/bindings.ts';
import { loadCoreXml, xmlCoreDir } from '../../src/xml/plan.ts';
import { check, finish } from '../release-checks/checks.ts';

const root = resolve(import.meta.dirname, '../..');
const work = mkdtempSync(join(tmpdir(), 'ns-cli-ext-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
	name: string;
	keywords?: string[];
	files?: string[];
	nativescript?: { commands?: Record<string, string>; docs?: string };
};

check(pkg.name === '@nstudio/nativescript-compiler', 'package name is @nstudio/nativescript-compiler');
check(Array.isArray(pkg.keywords) && pkg.keywords.includes('nativescript:extension'), 'package.json carries the nativescript:extension keyword');
check(!!pkg.nativescript?.commands && !Array.isArray(pkg.nativescript.commands), 'package.json declares nativescript.commands as a lazy map');
check(pkg.nativescript?.docs === './docs/cli' && pkg.files?.includes('docs/cli/') === true, 'package.json declares and ships docs/cli/');

const expectedCommands = ['compile|ios', 'compile|android', 'compile|verify', 'compile|retrace', 'compile|doctor'];
for (const name of expectedCommands) {
	check(typeof pkg.nativescript?.commands?.[name] === 'string', `manifest declares command '${name}'`);
	const docFile = join(root, 'docs', 'cli', `${name.replace(/\|/g, '-')}.md`);
	check(existsSync(docFile), `man page exists for '${name}' (${docFile})`);
}
check(existsSync(join(root, 'docs', 'cli', 'compile.md')), 'parent man page docs/cli/compile.md exists');

// Build `src/cli` into a scratch dist/ and require() each declared CJS command module synchronously.
const distRoot = join(work, 'dist');
buildDist(join(root, 'src'), distRoot, { skip: (rel) => rel !== 'cli' && !rel.startsWith('cli/'), copy: false });
const req = createRequire(import.meta.url);

for (const [cmdName, relPath] of Object.entries(pkg.nativescript?.commands ?? {})) {
	const builtPath = join(work, relPath.replace(/^\.\//, ''));
	check(existsSync(builtPath), `buildDist emits ${relPath}`);
	const loaded = req(builtPath) as { default?: Record<string | symbol, unknown> };
	const def = loaded.default ?? (loaded as Record<string | symbol, unknown>);
	check(def[COMMAND_DEFINITION_MARKER] === true, `${cmdName} exports a defineCommand definition marked with Symbol.for`);
	check(def.name === cmdName, `${cmdName} definition name matches its manifest key`);
	check(typeof def.run === 'function', `${cmdName} defines an executable run() handler`);
}

// Project-local compiler resolution prefers project node_modules over extension fallback.
const appDir = join(work, 'app');
const localPkg = join(appDir, 'node_modules', '@nstudio', 'nativescript-compiler');
mkdirSync(localPkg, { recursive: true });
writeFileSync(join(localPkg, 'package.json'), JSON.stringify({ name: '@nstudio/nativescript-compiler', version: '9.2.0' }));
check(resolveCompilerPackage(appDir, root) === localPkg, 'resolveCompilerPackage prefers project-local @nstudio/nativescript-compiler');

const emptyApp = join(work, 'no-local');
mkdirSync(emptyApp, { recursive: true });
check(resolveCompilerPackage(emptyApp, root) === root, 'resolveCompilerPackage falls back to extension root when not installed in project');

// Argument mapping and artifact path checks.
const project: CliProjectData = {
	projectDir: appDir,
	projectName: 'DemoApp',
	platformsDir: join(appDir, 'platforms'),
	projectIdentifiers: { ios: 'org.nstudio.demo', android: 'org.nstudio.demo' },
	initializeProjectData() {},
};

const iosArgs = buildCompileArgs('ios', project, { forDevice: true, teamId: 'TEAM123', exportMethod: 'app-store-connect', wholeKit: true }, join(appDir, 'platforms/compiled/ios'));
check(
	iosArgs.includes('--platform') &&
		iosArgs.includes('ios') &&
		iosArgs.includes('--build') &&
		iosArgs.includes('--device') &&
		iosArgs.includes('--team-id') &&
		iosArgs.includes('TEAM123') &&
		iosArgs.includes('--export-method') &&
		iosArgs.includes('app-store-connect') &&
		iosArgs.includes('--whole-kit'),
	'buildCompileArgs maps iOS device signing and compiler flags',
);

const androidPrepArgs = buildCompileArgs(
	'android',
	project,
	{ prepareOnly: true, aab: true, keyStorePath: 'keys/release.jks', keyStorePassword: 'pw', keyStoreAlias: 'alias', keyStoreAliasPassword: 'apw' },
	join(appDir, 'platforms/compiled/android'),
);
check(
	!androidPrepArgs.includes('--build') &&
		androidPrepArgs.includes('--aab') &&
		androidPrepArgs.includes('--key-store-path') &&
		androidPrepArgs.includes(join(appDir, 'keys/release.jks')),
	'buildCompileArgs respects --prepare-only and Android signing flags',
);

// nativescript-cli's `options` service holds parsed values in `argv` and exposes every option as a getter on its
// prototype (lib/options.ts adjustDashedOptions), so a command reading CLI-wide options must read them by name.
function cliContext(cliWide: Record<string, unknown>, own: Record<string, unknown> = {}): CliCommandContext {
	class Options {
		options = {};
		argv: Record<string, unknown> = { ...cliWide };
	}
	for (const name of Object.keys(cliWide)) {
		Object.defineProperty(Options.prototype, name, {
			configurable: true,
			get(this: Options) {
				return this.argv[name];
			},
		});
	}
	const service = new Options();
	return {
		args: [],
		params: {},
		options: own,
		injector: { get: (token: unknown) => (token === 'options' ? service : undefined) as any },
		fail: (message: string) => {
			throw new Error(message);
		},
	};
}
const failure = (run: () => unknown): string | undefined => {
	try {
		run();
	} catch (e) {
		return (e as Error).message;
	}
	return undefined;
};

const iosCtx = cliContext({ forDevice: true, provision: 'PROFILE-UUID', clean: true, copyTo: 'dist/', device: 'SIM-1' }, { wholeKit: true, prepareOnly: undefined });
const iosOpts = readCompileIosOptions(iosCtx);
check(
	iosOpts.forDevice === true && iosOpts.provision === 'PROFILE-UUID' && iosOpts.clean === true && iosOpts.copyTo === 'dist/' && iosOpts.device === 'SIM-1' && iosOpts.wholeKit === true,
	'readCompileIosOptions reads CLI-wide options exposed as prototype getters beside the command options',
);
const iosCliArgs = buildCompileArgs('ios', project, iosOpts, join(appDir, 'platforms/compiled/ios'));
check(iosCliArgs.includes('--device') && iosCliArgs[iosCliArgs.indexOf('--provision') + 1] === 'PROFILE-UUID' && iosCliArgs.includes('--whole-kit'), 'ns compile ios --for-device --provision reaches ns-compiled as --device --provision');

const androidCtx = cliContext({ aab: true, keyStorePath: 'keys/release.jks', keyStorePassword: 'pw', keyStoreAlias: 'alias', keyStoreAliasPassword: 'apw', clean: true, device: 'emulator-5554' }, { prepareOnly: true });
const androidOpts = readCompileAndroidOptions(androidCtx);
const androidCliArgs = buildCompileArgs('android', project, androidOpts, join(appDir, 'platforms/compiled/android'));
check(
	androidOpts.clean === true &&
		androidOpts.device === 'emulator-5554' &&
		androidCliArgs.includes('--aab') &&
		androidCliArgs[androidCliArgs.indexOf('--key-store-path') + 1] === join(appDir, 'keys/release.jks') &&
		androidCliArgs[androidCliArgs.indexOf('--key-store-alias-password') + 1] === 'apw' &&
		!androidCliArgs.includes('--build'),
	'ns compile android --aab --key-store-* reaches ns-compiled from CLI-wide prototype getters',
);
check(readCliOptions<{ json?: boolean }>(cliContext({ json: true }), DOCTOR_CLI_WIDE_OPTIONS).json === true, 'ns compile doctor reads the CLI-wide --json');
check(
	/--key-store-alias/.test(failure(() => compileAndroidCommand.canExecute!(cliContext({ keyStorePath: 'keys/release.jks', keyStorePassword: 'pw' }) as any)) ?? ''),
	'ns compile android refuses a CLI-wide --key-store-path without the rest of the key',
);

check(/--for-device/.test(iosOptionsProblem({ provision: 'PROFILE-UUID' }) ?? ''), 'ns compile ios refuses --provision for a simulator build');
check(/--for-device/.test(iosOptionsProblem({ teamId: 'TEAM123' }) ?? ''), 'ns compile ios refuses --team-id for a simulator build');
check(iosOptionsProblem({ provision: 'PROFILE-UUID', forDevice: true }) === undefined && iosOptionsProblem({ teamId: 'TEAM123', prepareOnly: true }) === undefined, 'ns compile ios takes --provision/--team-id with --for-device, or with --prepare-only');
check(/needs a value/.test(iosOptionsProblem({ provision: true, forDevice: true }) ?? ''), 'ns compile ios refuses --provision without a value');
if (process.platform === 'darwin') {
	check(/--for-device/.test(failure(() => compileIosCommand.canExecute!(cliContext({ provision: 'PROFILE-UUID' }) as any)) ?? ''), 'ns compile ios fails before building when a CLI-wide --provision has no device build');
}

const norm = (p: string) => p.replace(/\\/g, '/');
check(norm(artifactPath('ios', '/out', 'DemoApp', {})).endsWith('/out/build/Build/Products/Release-iphonesimulator/DemoApp.app'), 'iOS simulator artifactPath resolves .app');
check(norm(artifactPath('ios', '/out', 'DemoApp', { forDevice: true })).endsWith('/out/build/DemoApp.ipa'), 'iOS device artifactPath resolves .ipa');
check(norm(artifactPath('android', '/out', 'DemoApp', {})).endsWith('/out/build/outputs/apk/release/DemoApp-release.apk'), 'Android artifactPath resolves .apk');
check(norm(artifactPath('android', '/out', 'DemoApp', { aab: true })).endsWith('/out/build/outputs/bundle/release/DemoApp-release.aab'), 'Android --aab artifactPath resolves .aab');

const dummyApk = join(work, 'DemoApp-release.apk');
writeFileSync(dummyApk, 'apk');
const copiedDir = join(work, 'out-dir');
mkdirSync(copiedDir, { recursive: true });
const copied = copyArtifact(dummyApk, copiedDir, work);
check(copied === join(copiedDir, 'DemoApp-release.apk') && existsSync(copied), 'copyArtifact copies into a target directory preserving filename');

// An installed compiler reads an XML app with the app's own core (published layout: .js only) and that core's acorn,
// before any core checkout ($NS_CORE_REPO).
const xmlApp = join(work, 'xml-app');
const appCore = join(xmlApp, 'node_modules', '@nativescript', 'core');
const stubs: Record<string, string> = {
	'package.json': JSON.stringify({ name: '@nativescript/core', version: '9.2.0', type: 'module' }),
	'js-libs/easysax/easysax.js': 'export class EasySAXParser {}\nEasySAXParser.from = "app";\n',
	'xml/index.js': "import { EasySAXParser } from '../js-libs/easysax/easysax';\nexport class XmlParser {}\nXmlParser.from = EasySAXParser.from;\n",
	'ui/builder/binding-builder.js': 'export function getBindingOptions() { return { from: "app" }; }\n',
};
for (const [file, text] of Object.entries(stubs)) {
	mkdirSync(join(appCore, file, '..'), { recursive: true });
	writeFileSync(join(appCore, file), text);
}
mkdirSync(join(xmlApp, 'node_modules', 'acorn'), { recursive: true });
writeFileSync(join(xmlApp, 'node_modules', 'acorn', 'package.json'), JSON.stringify({ name: 'acorn', main: 'index.js' }));
writeFileSync(join(xmlApp, 'node_modules', 'acorn', 'index.js'), "exports.parse = () => ({ body: [{ type: 'ExpressionStatement', expression: { type: 'Identifier', name: 'fromAppAcorn' } }] });\n");
const checkout = join(work, 'core-checkout');
mkdirSync(join(checkout, 'packages', 'core'), { recursive: true });
writeFileSync(join(checkout, 'packages', 'core', 'package.json'), JSON.stringify({ name: '@nativescript/core' }));
const savedCoreRepo = process.env.NS_CORE_REPO;
process.env.NS_CORE_REPO = checkout;
try {
	check(xmlCoreDir(xmlApp) === appCore, "xmlCoreDir prefers the app's node_modules/@nativescript/core over $NS_CORE_REPO");
	check(xmlCoreDir(emptyApp) === join(checkout, 'packages', 'core'), 'xmlCoreDir falls back to $NS_CORE_REPO for an app without core');
	const appXml = await loadCoreXml(xmlCoreDir(xmlApp));
	check((appXml.XmlParser as unknown as { from?: string }).from === 'app' && appXml.getBindingOptions('text', 'x').from === 'app', "loadCoreXml runs the app's installed core xml and binding-builder modules");
	check(expressionParser(xmlCoreDir(xmlApp))('x')?.name === 'fromAppAcorn', "expressionParser resolves acorn from the app's core");
} finally {
	if (savedCoreRepo === undefined) delete process.env.NS_CORE_REPO;
	else process.env.NS_CORE_REPO = savedCoreRepo;
}

const doctorOutside = runDoctor(join(work, 'not-a-project'), ['ios']);
check(doctorOutside.projectDir === null && doctorOutside.checks.some((c) => c.category === 'project' && c.status === 'warn'), 'runDoctor skips project checks with a warning outside a project');

const doctorApp = join(work, 'doctor-app');
mkdirSync(join(doctorApp, 'app'), { recursive: true });
writeFileSync(join(doctorApp, 'package.json'), JSON.stringify({ name: 'doctor-app', main: 'app/app.ts', dependencies: { '@angular/core': '22.0.0' } }));
writeFileSync(join(doctorApp, 'app', 'app.ts'), '');
const savedAdaptersOverride = process.env.NS_COMPILER_ADAPTERS;
delete process.env.NS_COMPILER_ADAPTERS;
try {
	const doctorMissing = runDoctor(doctorApp, ['ios']);
	check(
		doctorMissing.framework === 'angular' &&
			doctorMissing.checks.some((c) => c.category === 'framework' && c.status === 'error' && c.message.includes('@nstudio/nativescript-compiler-angular')),
		'runDoctor detects framework and names missing @nstudio/nativescript-compiler-<framework> install command',
	);
} finally {
	if (savedAdaptersOverride === undefined) delete process.env.NS_COMPILER_ADAPTERS;
	else process.env.NS_COMPILER_ADAPTERS = savedAdaptersOverride;
}

finish('CLI extension checks');
