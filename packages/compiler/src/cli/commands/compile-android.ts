import { existsSync } from 'node:fs';
import { booleanOption, defineCommand, provideProject, stringOption, type CliLogger, type CliProjectData } from '../contracts.ts';
import { androidOptionsProblem, artifactPath, buildCompileArgs, cleanCompiledBuild, compiledOutputDir, compilerBin, copyArtifact, deployAndLaunch, readCompileAndroidOptions, resolveCompilerPackage, runNodeBin } from '../runtime.ts';

// --aab, --key-store-*, --clean, --copy-to and --device are nativescript-cli's own, not declared here:
// readCompileAndroidOptions() reads them from the CLI's options service (ANDROID_CLI_WIDE_OPTIONS).
const options = {
	run: booleanOption({ description: 'Install and launch the compiled APK on an emulator or device after building.' }),
	prepareOnly: booleanOption({ description: 'Generate the Kotlin/Gradle project in platforms/compiled/android without running Gradle.' }),
	out: stringOption({ hasSensitiveValue: true, description: 'Output directory (default: platforms/compiled/android).' }),
	allErrors: booleanOption({ description: 'Report every unsupported construct instead of stopping at the first.' }),
	keepGoing: booleanOption({ description: 'Continue writing native output even when unsupported constructs are encountered.' }),
	allowUnimplementedProperties: booleanOption({ description: 'Warn instead of failing on core properties not applied by the kit.' }),
	allowCoreMismatch: booleanOption({ description: 'Warn instead of failing when @nativescript/core differs from the kit version.' }),
	allowPluginMismatch: booleanOption({ description: 'Warn instead of failing when a plugin source differs from its published package.' }),
	allowUntestedFrameworks: booleanOption({ description: 'Warn instead of failing when framework versions are outside the adapter range.' }),
	noSourceLines: booleanOption({ description: 'Omit original source-line comments from generated native files.' }),
	xmlStrict: booleanOption({ description: 'Fail on unknown XML elements or attributes instead of falling back.' }),
	skipToolchainCheck: booleanOption({ description: 'Skip JDK and Android SDK validation.' }),
};

export const compileAndroidCommand = defineCommand({
	name: 'compile|android',
	description: 'Compiles the project to native Kotlin and builds an Android release without a JavaScript runtime.',
	options,
	params: 'none',
	providers: [provideProject()],
	canExecute(context) {
		const problem = androidOptionsProblem(readCompileAndroidOptions(context));
		if (problem) {
			context.fail(problem, { help: false });
		}
		return true;
	},
	async run(context) {
		const projectData = context.injector.get<CliProjectData>('projectData');
		const logger = context.injector.get<CliLogger>('logger', { optional: true });
		const opts = readCompileAndroidOptions(context);
		const outDir = compiledOutputDir(projectData, 'android', opts.out);

		if (opts.clean) {
			cleanCompiledBuild(outDir);
		}

		const compilerPkg = resolveCompilerPackage(projectData.projectDir);
		const bin = compilerBin(compilerPkg, 'ns-compiled');
		const args = buildCompileArgs('android', projectData, opts, outDir);

		logger?.info(`Compiling ${projectData.projectName} for Android (native Kotlin)...`);
		const exitCode = await runNodeBin(bin, args, projectData.projectDir);
		if (exitCode !== 0) {
			context.fail(`Native Android compilation failed (exit code ${exitCode}).`, { help: false });
		}

		if (opts.prepareOnly) {
			logger?.info(`Prepared native Android project at ${outDir}`);
			return;
		}

		const built = artifactPath('android', outDir, projectData.projectName, opts);
		if (opts.copyTo) {
			if (!existsSync(built)) {
				context.fail(`Expected compiled Android output at ${built}, but it was not found.`, { help: false });
			}
			const copied = copyArtifact(built, opts.copyTo, projectData.projectDir);
			logger?.info(`Copied compiled Android output to ${copied}`);
		}

		if (opts.run) {
			const installApk = artifactPath('android', outDir, projectData.projectName, { aab: false });
			if (!existsSync(installApk)) {
				context.fail(`Expected compiled Android APK at ${installApk}, but it was not found.`, { help: false });
			}
			await deployAndLaunch(context, 'android', projectData, installApk, opts.device);
		}
	},
});

export default compileAndroidCommand;
