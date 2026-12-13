import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { archiveClasses, newer } from '../kotlin/native/classfiles.ts';
import type { PluginSource } from './source.ts';
import { cacheDir, gradleWrapper, KIT_ANDROID } from '../driver/paths.ts';
import { byName, compareText } from '../program/order.ts';
import { appResourcesDir } from '../targets/resources.ts';

/**
 * The Android code plugins ship in `platforms/android`, built as the
 * NativeScript CLI builds it: the plugin's manifest, `java/` and `res/` as an
 * Android library, `<short name>.aar` (the package's name after its scope,
 * `-` as `_`), which stands in for a shipped AAR of that name. Any other AAR
 * or jar it ships is linked as it is. A built AAR is cached by a hash of the
 * plugin's `platforms/android` and the toolchain.
 *
 * `include.gradle` is read, not applied: the app's build takes the
 * dependencies, repositories and minimum SDK it declares, and anything else
 * in it stops the build. Its `dependencies` and `repositories` blocks are
 * applied as they are to the plugin's own library build, with `-PtempBuild`
 * and `USER_PROJECT_ROOT` (the app) as the CLI sets them.
 */
export interface PluginNativeAndroid {
	/** The AARs and jars the app links (absolute). */
	archives: string[];
	/** The Maven dependencies the plugins declare, as the app declares them. */
	dependencies: { configuration: 'implementation' | 'compileOnly' | 'runtimeOnly' | 'annotationProcessor'; coords: string; platform?: boolean; excludes?: DependencyExclude[] }[];
	/** Maven repositories the plugins declare beyond Google's and Maven Central. */
	repositories: string[];
	/** The app's minimum SDK: the kit's, or the highest a plugin asks for. */
	minSdk: number;
	/** Dependency constraints the plugins declare. */
	constraints: { configuration: 'implementation' | 'compileOnly' | 'runtimeOnly' | 'annotationProcessor'; coords: string }[];
	/** Packaging excludes and pick-firsts the plugins declare. */
	packaging: { excludes: string[]; pickFirsts: string[] };
	/** R8 rules keeping every class the plugins ship: the app's code reaches them by name. */
	keepRules: string[];
	/** Modules the plugins exclude from every configuration. */
	excludes: DependencyExclude[];
	/** Buildscript classpath dependencies from plugins' `buildscript.gradle`. */
	buildscriptClasspath: string[];
	/** Buildscript repositories beyond Google's and Maven Central. */
	buildscriptRepositories: string[];
	/** Gradle plugins applied by plugins' `include.gradle` (e.g. `com.google.gms.google-services`). */
	plugins: string[];
}

export interface AndroidPluginOptions {
	app: string;
	cache?: string;
	say?: (message: string) => void;
}

/** What the plugin libraries are built with: the generated app's (targets/android/build.ts). */
const AGP = '8.12.1',
	KOTLIN = '2.2.20',
	COMPILE_SDK = 36,
	KIT_MIN_SDK = 24;
const RECIPE = `agp ${AGP}, kotlin ${KOTLIN}, compileSdk ${COMPILE_SDK}, jvm 17, 1`;
const DEFAULT_CACHE = cacheDir('android-plugins');
const GRADLE_CACHE = join(homedir(), '.gradle', 'caches', 'modules-2', 'files-2.1');
const kit = KIT_ANDROID;

/** Read by the NativeScript runtime's metadata generator, IDE metadata, ProGuard/R8, license docs, and the CLI's livesync. */
const IGNORED = /^(native-api-usage\.json|sync|\.DS_Store|proguard-rules\.pro|consumer-rules\.pro|LICENSE(?:\.txt)?|NOTICE(?:\.txt)?|.*\.md|.*\.iml)$/i;

interface Library {
	source: PluginSource;
	namespace: string;
	manifest: string;
	sourceSets: string[];
	include: IncludeGradle | null;
	aar: string;
}

/** Transitive NativeScript plugin dependencies (e.g. `@triniwiz/nativescript-masonkit` -> `@nativescript/font-manager`) that ship `platforms/android`. */
function withTransitiveNativeAndroid(sources: PluginSource[], app?: string): PluginSource[] {
	const seen = new Set(sources.map((s) => s.name));
	const queue = [...sources];
	const out = [...sources];
	const resolveDep = (fromDir: string, dep: string): string | null => {
		for (let dir = fromDir; ; dir = dirname(dir)) {
			const candidate = join(dir, 'node_modules', ...dep.split('/'));
			if (existsSync(join(candidate, 'package.json'))) return candidate;
			if (dirname(dir) === dir) return null;
		}
	};
	// Direct NativeScript Android plugins referenced from native Kotlin/Java in App_Resources/Android/src/main/java
	// (e.g. `@nativescript/widgets` for `import org.nativescript.widgets.AppWidgetProvider`) even when not imported in TS.
	if (app) {
		const appJava = join(appResourcesDir(app), 'Android', 'src', 'main', 'java');
		const appPkgPath = join(app, 'package.json');
		if (existsSync(appPkgPath)) {
			const imported = new Set<string>();
			if (existsSync(appJava)) {
				const scanJava = (d: string) => {
					for (const e of readdirSync(d, { withFileTypes: true })) {
						const p = join(d, e.name);
						if (e.isDirectory()) scanJava(p);
						else if (/\.(?:kt|java)$/.test(e.name)) {
							for (const m of readFileSync(p, 'utf8').matchAll(/^\s*import\s+([a-zA-Z_][\w.]*)/gm)) imported.add(m[1]);
						}
					}
				};
				scanJava(appJava);
			}
			// Companion native-only sub-plugins (e.g. `@nativescript/mlkit-barcode-scanning` & `@nativescript/mlkit-text-recognition`
			// paired with `@nativescript/mlkit-core`, sharing a repo or `-core` prefix and loaded via `Class.forName` at runtime).
			const corePrefixes = new Set<string>();
			const sourceRepos = new Set<string>();
			for (const s of sources) {
				if (s.name.endsWith('-core')) corePrefixes.add(s.name.slice(0, -'-core'.length) + '-');
				try {
					const r = JSON.parse(readFileSync(join(s.dir, 'package.json'), 'utf8')).repository;
					const url = typeof r === 'string' ? r : r?.url;
					if (url) sourceRepos.add(url.replace(/^git\+|\.git$/g, ''));
				} catch {}
			}
			try {
				const deps = Object.keys(JSON.parse(readFileSync(appPkgPath, 'utf8')).dependencies ?? {});
				for (const dep of deps) {
					if (seen.has(dep) || dep === '@nativescript/core') continue;
					const depDir = resolveDep(app, dep);
					const platDir = depDir ? join(depDir, 'platforms', 'android') : null;
					if (!depDir || !platDir || !existsSync(platDir)) continue;
					let depPkg: { version?: string; nativescript?: unknown; repository?: string | { url?: string } } = {};
					try {
						depPkg = JSON.parse(readFileSync(join(depDir, 'package.json'), 'utf8'));
					} catch {}
					const depRepo = (typeof depPkg.repository === 'string' ? depPkg.repository : depPkg.repository?.url)?.replace(/^git\+|\.git$/g, '');
					const isCompanionPlugin = !!depPkg.nativescript && (([...corePrefixes].some((p) => dep.startsWith(p))) || (!!depRepo && sourceRepos.has(depRepo)));
					const providesImported =
						imported.size > 0 &&
						(() => {
							const checkDir = (d: string): boolean => {
								for (const e of readdirSync(d, { withFileTypes: true })) {
									const p = join(d, e.name);
									if (e.isDirectory()) {
										if (e.name !== '.gradle' && checkDir(p)) return true;
									} else if (/\.(?:aar|jar)$/.test(e.name)) {
										const classes = archiveClasses(p);
										if (classes.some((c) => imported.has(c.replace(/\//g, '.')))) return true;
									} else if (/\.(?:kt|java)$/.test(e.name)) {
										const txt = readFileSync(p, 'utf8');
										const pkg = /^\s*package\s+([a-zA-Z_][\w.]*)/m.exec(txt)?.[1];
										const cls = /\b(?:class|interface|object)\s+([A-Z]\w*)/.exec(txt)?.[1];
										if (pkg && cls && imported.has(`${pkg}.${cls}`)) return true;
									}
								}
								return false;
							};
							return checkDir(platDir);
						})();
					if (isCompanionPlugin || providesImported) {
						seen.add(dep);
						const added: PluginSource = { ...(sources[0] ?? ({} as PluginSource)), name: dep, version: depPkg.version ?? '0.0.0', dir: depDir };
						out.push(added);
						queue.push(added);
					}
				}
			} catch {}
		}
	}
	while (queue.length) {
		const cur = queue.shift()!;
		const pkgPath = join(cur.dir, 'package.json');
		if (!existsSync(pkgPath)) continue;
		let deps: Record<string, string> | undefined;
		try {
			deps = JSON.parse(readFileSync(pkgPath, 'utf8')).dependencies;
		} catch {
			continue;
		}
		for (const dep of Object.keys(deps ?? {})) {
			if (seen.has(dep) || dep === '@nativescript/core') continue;
			const depDir = resolveDep(cur.dir, dep);
			if (!depDir || !existsSync(join(depDir, 'platforms', 'android'))) continue;
			seen.add(dep);
			let version = '0.0.0';
			try {
				version = JSON.parse(readFileSync(join(depDir, 'package.json'), 'utf8')).version ?? version;
			} catch {}
			const added: PluginSource = { ...cur, name: dep, version, dir: depDir };
			out.push(added);
			queue.push(added);
		}
	}
	return out;
}

export function pluginNativeAndroid(sources: PluginSource[], options: AndroidPluginOptions): PluginNativeAndroid {
	const cache = options.cache ?? DEFAULT_CACHE;
	const errors: string[] = [];
	const archives: string[] = [];
	const includes: IncludeGradle[] = [];
	const buildscripts: BuildscriptGradle[] = [];
	const libraries: Library[] = [];
	// Plugins that only declare dependencies: built as empty libraries once, for Gradle to fetch what the translation reads classes from.
	const fetches: Library[] = [];
	for (const source of withTransitiveNativeAndroid(sources, options.app).sort((a, b) => compareText(a.name, b.name))) {
		const dir = join(source.dir, 'platforms', 'android');
		if (!existsSync(dir)) continue;
		const fail = (file: string, why: string) => errors.push(`${source.name}@${source.version}: ${relative(source.dir, file)}: ${why}`);
		const short = source.name.split('/').pop()!.replace(/-/g, '_');
		const replaced = join(dir, `${short}.aar`);
		let manifest: string | null = null,
			includeFile: string | null = null,
			buildscriptFile: string | null = null;
		const sourceSets: string[] = [],
			shipped: string[] = [];
		const walk = (d: string) => {
			for (const f of readdirSync(d).sort()) {
				const p = join(d, f);
				const top = d === dir;
				if (statSync(p).isDirectory()) {
					if (f === '.gradle') continue;
					if (f === 'java' || f === 'res') sourceSets.push(p);
					else if (f === 'assets' || f === 'jniLibs' || f === 'cpp') fail(p, `${f}/ is not supported yet`);
					else walk(p);
				} else if (IGNORED.test(f)) continue;
				else if (top && f === 'AndroidManifest.xml') manifest = p;
				else if (top && f === 'include.gradle') includeFile = p;
				else if (top && f === 'buildscript.gradle') buildscriptFile = p;
				else if (/\.(aar|jar)$/.test(f)) shipped.push(p);
				else if (/^(rootbuildscript|include-settings|before-plugins)\.gradle$/.test(f)) fail(p, 'is not supported yet');
				else if (f.endsWith('.so')) fail(p, 'native libraries are not supported yet');
				else fail(p, 'not a file the build knows what to do with');
			}
		};
		walk(dir);
		if (buildscriptFile) {
			try {
				buildscripts.push(parseBuildscriptGradle(readFileSync(buildscriptFile, 'utf8')));
			} catch (e) {
				fail(buildscriptFile, (e as Error).message);
			}
		}
		let include: IncludeGradle | null = null;
		if (includeFile) {
			try {
				include = parseIncludeGradle(readFileSync(includeFile, 'utf8'));
				includes.push(include);
			} catch (e) {
				fail(includeFile, (e as Error).message);
			}
		}
		// The CLI builds a library only from a manifest or sources; without either, a shipped AAR of its name is the plugin's.
		if (!manifest && !sourceSets.length) {
			archives.push(...shipped);
			if (include?.dependencies.some((d) => !inGradleCache(d.coords))) {
				fetches.push({ source, namespace: `org.nativescript.${short}`, manifest: '<manifest xmlns:android="http://schemas.android.com/apk/res/android"/>\n', sourceSets: [], include, aar: join(cache, '.fetched', `${short}.aar`) });
			}
			continue;
		}
		archives.push(...shipped.filter((a) => a !== replaced));
		const manifestText = manifest ? readFileSync(manifest, 'utf8') : '<manifest xmlns:android="http://schemas.android.com/apk/res/android"/>\n';
		const namespace = /<manifest\b[^>]*?\spackage\s*=\s*"([^"]+)"/.exec(manifestText)?.[1] ?? `org.nativescript.${short}`;
		const key = libraryHash(dir, replaced);
		const aar = join(cache, `${source.name.replace(/^@/, '').replace(/\//g, '+')}@${source.version}-${key}`, `${short}.aar`);
		libraries.push({ source, namespace, manifest: manifestText.replace(/(<manifest\b[^>]*?)\s+package\s*=\s*"[^"]*"/, '$1'), sourceSets, include, aar });
	}
	if (errors.length) throw new Error(`plugins' Android code that cannot be built yet:\n  ${errors.join('\n  ')}`);

	const dependencies = dedupePlatformDeps(includes.flatMap((i) => i.dependencies));
	const sharedDeps = [...new Map(dependencies.filter((d) => d.configuration !== 'annotationProcessor').map((d) => [`${d.platform ? 'p:' : ''}${d.coords}`, d])).values()];
	const sharedRepos = [...new Set(includes.flatMap((i) => i.repositories))];
	// A cached AAR is rebuilt when a dependency it declares is not in Gradle's cache: the translation reads its classes from there.
	const stale = libraries.filter((l) => !existsSync(l.aar) || l.include?.dependencies.some((d) => !inGradleCache(d.coords)));
	const cachedArchives = [...archives, ...libraries.filter((l) => !stale.includes(l) && existsSync(l.aar)).map((l) => l.aar)];
	if (stale.length || fetches.length) buildLibraries([...stale, ...fetches], options, sharedDeps, sharedRepos, cachedArchives);
	const builtNames = new Set(libraries.map((l) => basename(l.aar)));
	const seenShipped = new Set<string>();
	const dedupedArchives = archives.filter((a) => {
		const name = basename(a);
		if (builtNames.has(name) || seenShipped.has(name)) return false;
		seenShipped.add(name);
		return true;
	});
	dedupedArchives.push(...libraries.map((l) => l.aar));

	return {
		archives: dedupedArchives,
		dependencies,
		repositories: [...new Set(includes.flatMap((i) => i.repositories))],
		minSdk: Math.max(KIT_MIN_SDK, ...includes.map((i) => i.minSdk ?? 0)),
		constraints: [...new Map(includes.flatMap((i) => i.constraints).map((d) => [`${d.configuration} ${d.coords}`, d])).values()],
		packaging: { excludes: [...new Set(includes.flatMap((i) => i.packaging.excludes))], pickFirsts: [...new Set(includes.flatMap((i) => i.packaging.pickFirsts))] },
		excludes: [...new Map(includes.flatMap((i) => i.excludes).map((e) => [`${e.group ?? ''}:${e.module ?? ''}`, e])).values()],
		keepRules: topPackages(dedupedArchives.flatMap(archiveClasses)).map(keepRule),
		buildscriptClasspath: highestVersionPerArtifact(buildscripts.flatMap((b) => b.classpath)),
		buildscriptRepositories: [...new Set(buildscripts.flatMap((b) => b.repositories))],
		plugins: [...new Set(includes.flatMap((i) => i.plugins))],
	};
}

/** Deduplicates dependencies, picking the highest version when multiple plugins declare the same `platform(...)` BOM. */
function dedupePlatformDeps(deps: PluginNativeAndroid['dependencies']): PluginNativeAndroid['dependencies'] {
	const bom = new Map<string, PluginNativeAndroid['dependencies'][number]>();
	const rest = new Map<string, PluginNativeAndroid['dependencies'][number]>();
	for (const d of deps) {
		if (d.platform) {
			const [group, artifact, version] = d.coords.split(':');
			const key = `${d.configuration} ${group}:${artifact}`;
			const prev = bom.get(key);
			const prevVer = prev?.coords.split(':')[2];
			if (!prev || (version && (!prevVer || newer(version, prevVer)))) bom.set(key, d);
		} else {
			const key = `${d.configuration} ${d.coords}`;
			const prev = rest.get(key);
			if (!prev) rest.set(key, d);
			else if (d.excludes?.length) rest.set(key, { ...prev, excludes: [...(prev.excludes ?? []), ...d.excludes] });
		}
	}
	return [...bom.values(), ...rest.values()];
}

function highestVersionPerArtifact(coordsList: string[]): string[] {
	const best = new Map<string, string>();
	for (const coords of coordsList) {
		const [group, artifact, version] = coords.split(':');
		const key = `${group}:${artifact}`;
		const prev = best.get(key);
		const prevVer = prev?.split(':')[2];
		if (!prev || (version && (!prevVer || newer(version, prevVer)))) best.set(key, coords);
	}
	return [...best.values()];
}

function keepRule(p: string): string {
	return p.endsWith('/') ? `-keep class ${p.slice(0, -1).replace(/\//g, '.')}.** { *; }` : `-keep class ${p} { *; }`;
}

/** The outermost packages holding the classes (`com/a/` for `com/a/X` and `com/a/b/Y`), and classes of the default package. */
function topPackages(classes: string[]): string[] {
	const packages = [...new Set(classes.map((c) => (c.includes('/') ? c.slice(0, c.lastIndexOf('/') + 1) : c)))].sort();
	return packages.filter((p) => !packages.some((q) => q !== p && q.endsWith('/') && p.startsWith(q)));
}

function libraryHash(dir: string, replaced: string): string {
	const h = createHash('sha256').update(RECIPE).update('\0');
	const files = readdirSync(dir, { recursive: true, withFileTypes: true })
		.sort(byName)
		.filter((e) => e.isFile())
		.map((e) => join(e.parentPath, e.name))
		.filter((f) => f !== replaced && !relative(dir, f).split(/[/\\]/).includes('.gradle'))
		.sort();
	for (const f of files) h.update(relative(dir, f)).update('\0').update(readFileSync(f)).update('\0');
	return h.digest('hex').slice(0, 16);
}

function inGradleCache(coords: string): boolean {
	const [group, artifact, version] = coords.split(':');
	if (!version) return existsSync(join(GRADLE_CACHE, group, artifact));
	return /[+\[\]()]/.test(version) || existsSync(join(GRADLE_CACHE, group, artifact, version));
}

/** One Gradle build of every library not in the cache, a subproject each, with the kit's wrapper. */
function buildLibraries(libraries: Library[], options: AndroidPluginOptions, sharedDeps: PluginNativeAndroid['dependencies'] = [], sharedRepos: string[] = [], sharedArchives: string[] = []) {
	const cache = options.cache ?? DEFAULT_CACHE;
	mkdirSync(cache, { recursive: true });
	const root = mkdtempSync(join(cache, '.build-'));
	try {
		const q = (s: string) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
		// Extract classes.jar from prebuilt/cached sibling plugin AARs (and keep plain jars) so plugin libraries
		// that compile against another plugin's native classes (e.g. ui-label -> text) resolve them via compileOnly.
		const depJars: string[] = [];
		const depJarDir = join(root, '.dep-jars');
		for (const archive of [...new Set(sharedArchives)]) {
			if (!existsSync(archive)) continue;
			if (archive.endsWith('.jar')) {
				depJars.push(archive);
			} else if (archive.endsWith('.aar')) {
				mkdirSync(depJarDir, { recursive: true });
				const outJar = join(depJarDir, `dep-${depJars.length}.jar`);
				try {
					const bytes = execFileSync('unzip', ['-p', archive, 'classes.jar'], { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
					if (bytes.length) {
						writeFileSync(outJar, bytes);
						depJars.push(outJar);
					}
				} catch {
					// AAR without classes.jar (resources-only)
				}
			}
		}
		const pkgDepsOf = (dir: string): Set<string> => {
			const out = new Set<string>();
			const p = join(dir, 'package.json');
			if (!existsSync(p)) return out;
			try {
				const pkg = JSON.parse(readFileSync(p, 'utf8'));
				for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
					if (pkg[field] && typeof pkg[field] === 'object') for (const k of Object.keys(pkg[field])) out.add(k);
				}
			} catch {
				// ignore malformed package.json
			}
			return out;
		};
		const indexByName = new Map<string, number>();
		libraries.forEach((l, i) => indexByName.set(l.source.name, i));
		writeFileSync(
			join(root, 'settings.gradle'),
			`pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
    plugins {
        id 'com.android.library' version '${AGP}'
        id 'org.jetbrains.kotlin.android' version '${KOTLIN}'
        id 'org.jetbrains.kotlin.plugin.parcelize' version '${KOTLIN}'
    }
}
rootProject.name = 'ns-compiled-plugins'
${libraries.map((_, i) => `include ':p${i}'\n`).join('')}`,
		);
		const needsJetifier = sharedDeps.some((d) => d.coords.startsWith('com.android.support:'));
		writeFileSync(join(root, 'gradle.properties'), `org.gradle.jvmargs=-Xmx4g -Dfile.encoding=UTF-8\nandroid.useAndroidX=true\n${needsJetifier ? 'android.enableJetifier=true\n' : ''}`);
		libraries.forEach((l, i) => {
			const project = join(root, `p${i}`);
			const main = join(project, 'src', 'main');
			mkdirSync(main, { recursive: true });
			writeFileSync(join(main, 'AndroidManifest.xml'), l.manifest);
			for (const set of l.sourceSets) cpSync(set, join(main, set.split(/[/\\]/).pop()!), { recursive: true });
			const siblingProjects = [...pkgDepsOf(l.source.dir)]
				.map((name) => indexByName.get(name))
				.filter((j): j is number => j !== undefined && j !== i);
			const depLines = [
				...sharedDeps.map((d) => `    implementation ${d.platform ? `platform(${q(d.coords)})` : q(d.coords)}`),
				...siblingProjects.map((j) => `    compileOnly project(':p${j}')`),
				...(depJars.length ? [`    compileOnly files(${depJars.map(q).join(', ')})`] : []),
			];
			writeFileSync(
				join(project, 'build.gradle'),
				`${l.include?.imports.join('\n') ?? ''}
plugins {
    id 'com.android.library'
    id 'org.jetbrains.kotlin.android'
    id 'org.jetbrains.kotlin.plugin.parcelize'
}

ext.USER_PROJECT_ROOT = ${q(resolve(options.app))}

android {
    namespace ${q(l.namespace)}
    compileSdk ${COMPILE_SDK}
    compileOptions {
        sourceCompatibility JavaVersion.VERSION_17
        targetCompatibility JavaVersion.VERSION_17
    }
}

kotlin {
    compilerOptions { jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17 }
}

repositories {
    google()
    mavenCentral()
${sharedRepos.map((r) => `    maven { url = ${q(r)} }`).join('\n')}
}

${depLines.length ? `dependencies {\n${depLines.join('\n')}\n}\n` : ''}
${l.include?.libraryBlocks.join('\n\n') ?? ''}
`,
			);
		});
		options.say?.(`building the Android code of ${libraries.map((l) => `${l.source.name}@${l.source.version}`).join(', ')}`);
		try {
			const gw = gradleWrapper(['-p', root, 'assembleRelease', '-PtempBuild=true', '--quiet'], kit);
			execFileSync(gw.command, gw.args, { stdio: 'inherit' });
		} catch {
			throw new Error(`the Android code of ${libraries.map((l, i) => `${l.source.name} (:p${i})`).join(', ')} did not build (Gradle's output is above)`);
		}
		libraries.forEach((l, i) => {
			const built = join(root, `p${i}`, 'build', 'outputs', 'aar', `p${i}-release.aar`);
			if (!existsSync(built)) throw new Error(`${l.source.name}: its Android library built no AAR at ${built}`);
			mkdirSync(dirname(l.aar), { recursive: true });
			cpSync(built, l.aar + '.tmp');
			renameSync(l.aar + '.tmp', l.aar);
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------- include.gradle

export interface IncludeGradle {
	dependencies: PluginNativeAndroid['dependencies'];
	/** Repository URLs beyond Google's and Maven Central. */
	repositories: string[];
	minSdk: number | null;
	/** `dependencies { constraints { … } }`: versions the app's resolution must respect. */
	constraints: PluginNativeAndroid['dependencies'];
	/** `android { packagingOptions { exclude …; pickFirst … } }`. */
	packaging: { excludes: string[]; pickFirsts: string[] };
	/** `configurations { all*.exclude group: …, module: … }`: modules no configuration resolves. */
	excludes: DependencyExclude[];
	/** Gradle plugin IDs applied via `apply plugin: '…'` (top-level or inside `if (!project.hasProperty("tempBuild"))`). */
	plugins: string[];
	/** Its `import` lines and its `dependencies` and `repositories` blocks as written, for the plugin's own build. */
	imports: string[];
	libraryBlocks: string[];
}

export interface BuildscriptGradle {
	classpath: string[];
	repositories: string[];
}

export interface DependencyExclude {
	group?: string;
	module?: string;
}

interface Token {
	kind: 'id' | 'str' | 'num' | 'punct' | 'nl' | 'end';
	text: string;
	line: number;
	start: number;
	end: number;
	interpolated?: boolean;
}

const CONFIGURATIONS: Record<string, PluginNativeAndroid['dependencies'][number]['configuration']> = { implementation: 'implementation', api: 'implementation', compileOnly: 'compileOnly', runtimeOnly: 'runtimeOnly', annotationProcessor: 'annotationProcessor' };
const KNOWN_REPOSITORIES = new Set(['google', 'mavenCentral', 'jcenter', 'mavenLocal']);

/** Reads `platforms/android/buildscript.gradle`: `repositories { … }` and `dependencies { classpath '…' }`. */
export function parseBuildscriptGradle(text: string): BuildscriptGradle {
	const tokens = lex(text);
	const lines = text.split('\n');
	let i = 0;
	const out: BuildscriptGradle = { classpath: [], repositories: [] };
	const peek = (k = 0) => tokens[Math.min(i + k, tokens.length - 1)];
	const is = (t: Token, kind: Token['kind'], text?: string) => t.kind === kind && (text === undefined || t.text === text);
	const unsupported = (t: Token): never => {
		throw new Error(`line ${t.line}: \`${lines[t.line - 1].trim()}\` is not supported in buildscript.gradle yet`);
	};
	const expect = (kind: Token['kind'], text?: string) => {
		const t = peek();
		if (!is(t, kind, text)) unsupported(t);
		i++;
		return t;
	};
	const skipBreaks = () => {
		while (is(peek(), 'nl') || is(peek(), 'punct', ';')) i++;
	};
	const endOfStatement = () => {
		const t = peek();
		if (!(is(t, 'nl') || is(t, 'punct', ';') || is(t, 'punct', '}') || is(t, 'end'))) unsupported(t);
	};
	const stringArgument = () => {
		if (is(peek(), 'punct', '(')) {
			i++;
			const s = expect('str').text;
			expect('punct', ')');
			return s;
		}
		return expect('str').text;
	};
	const blockOf = (name: string) => is(peek(), 'id', name) && nextSignificant(tokens, i + 1)?.text === '{';
	const statements = (statement: (t: Token) => void) => {
		skipBreaks();
		expect('punct', '{');
		for (;;) {
			skipBreaks();
			const t = peek();
			if (is(t, 'punct', '}')) {
				i++;
				return;
			}
			if (is(t, 'end')) unsupported(t);
			statement(t);
			endOfStatement();
		}
	};
	for (;;) {
		skipBreaks();
		const t = peek();
		if (is(t, 'end')) break;
		if (blockOf('repositories')) {
			i++;
			statements((s) => {
				if (is(s, 'id') && KNOWN_REPOSITORIES.has(s.text)) {
					i++;
					expect('punct', '(');
					expect('punct', ')');
					return;
				}
				if (!is(s, 'id', 'maven')) unsupported(s);
				i++;
				let url: string | null = null;
				statements((m) => {
					if (!is(m, 'id', 'url') || url) unsupported(m);
					i++;
					if (is(peek(), 'punct', '=')) i++;
					if (is(peek(), 'id', 'uri')) i++;
					url = stringArgument();
				});
				if (!url) unsupported(s);
				out.repositories.push(url!);
			});
		} else if (blockOf('dependencies')) {
			i++;
			statements((s) => {
				if (!is(s, 'id', 'classpath')) unsupported(s);
				i++;
				const coords = stringArgument();
				if (!/^[\w.-]+:[\w.-]+:[^:\s]+$/.test(coords)) unsupported(s);
				out.classpath.push(coords);
			});
		} else {
			unsupported(t);
		}
	}
	return out;
}

/**
 * The parts of an include.gradle the app's build takes: `dependencies` of
 * `implementation`/`api`/`compileOnly`/`runtimeOnly` coordinates, `repositories`
 * (`google()`, `mavenCentral()`, `maven { url … }`) and
 * `android { defaultConfig { minSdkVersion N } }`. A branch on
 * `project.hasProperty("tempBuild")` is the plugin's own build's, and skipped.
 * Anything else throws, naming its line.
 */
export function parseIncludeGradle(text: string): IncludeGradle {
	const tokens = lex(text);
	const lines = text.split('\n');
	let i = 0;
	const out: IncludeGradle = { dependencies: [], repositories: [], minSdk: null, constraints: [], packaging: { excludes: [], pickFirsts: [] }, excludes: [], plugins: [], imports: [], libraryBlocks: [] };
	const peek = (k = 0) => tokens[Math.min(i + k, tokens.length - 1)];
	const is = (t: Token, kind: Token['kind'], text?: string) => t.kind === kind && (text === undefined || t.text === text);
	const unsupported = (t: Token): never => {
		throw new Error(`line ${t.line}: \`${lines[t.line - 1].trim()}\` would change the app's build; only dependencies (and their constraints and excludes), repositories, minSdkVersion, multiDexEnabled and packagingOptions are read from include.gradle so far`);
	};
	const expect = (kind: Token['kind'], text?: string) => {
		const t = peek();
		if (!is(t, kind, text)) unsupported(t);
		i++;
		return t;
	};
	const skipBreaks = () => {
		while (is(peek(), 'nl') || is(peek(), 'punct', ';')) i++;
	};
	const endOfStatement = () => {
		const t = peek();
		if (!(is(t, 'nl') || is(t, 'punct', ';') || is(t, 'punct', '}') || is(t, 'end'))) unsupported(t);
	};
	/** Past the block opening at the current `{`; returns its closing brace. */
	const skipBlock = (): Token => {
		expect('punct', '{');
		for (let depth = 1; ; i++) {
			const t = peek();
			if (is(t, 'end')) unsupported(t);
			if (is(t, 'punct', '{')) depth++;
			if (is(t, 'punct', '}') && --depth === 0) {
				i++;
				return t;
			}
		}
	};
	const blockOf = (name: string) => is(peek(), 'id', name) && nextSignificant(tokens, i + 1)?.text === '{';
	const tempBuildBranch = () => {
		const want = ['if', '(', 'project', '.', 'hasProperty', '(', null, ')', ')'];
		if (!want.every((w, k) => (w === null ? is(peek(k), 'str') && peek(k).text === 'tempBuild' : peek(k).text === w))) return false;
		i += want.length;
		skipBreaks();
		skipBlock();
		let k = i;
		while (is(tokens[k], 'nl')) k++;
		if (is(tokens[k], 'id', 'else')) unsupported(tokens[k]);
		return true;
	};
	/** `if (!project.hasProperty("tempBuild")) { … }`: runs for the app's build (not the plugin's tempBuild); parse its body. */
	const notTempBuildBranch = (statement: (t: Token) => void) => {
		const want = ['if', '(', '!', 'project', '.', 'hasProperty', '(', null, ')', ')'];
		if (!want.every((w, k) => (w === null ? is(peek(k), 'str') && peek(k).text === 'tempBuild' : peek(k).text === w))) return false;
		i += want.length;
		statements(statement);
		let k = i;
		while (is(tokens[k], 'nl')) k++;
		if (is(tokens[k], 'id', 'else')) unsupported(tokens[k]);
		return true;
	};
	/** `if (project.hasProperty("x")) { … }` inside `dependencies`: optional override when the app passes `-Px`; skipped without `-Px`. */
	const optionalPropertyOverride = () => {
		const want = ['if', '(', 'project', '.', 'hasProperty', '(', null, ')', ')'];
		if (!want.every((w, k) => (w === null ? is(peek(k), 'str') : peek(k).text === w))) return false;
		i += want.length;
		skipBreaks();
		skipBlock();
		let k = i;
		while (is(tokens[k], 'nl')) k++;
		if (is(tokens[k], 'id', 'else')) unsupported(tokens[k]);
		return true;
	};
	/** `apply plugin: 'com.google.gms.google-services'` or `apply(plugin: '…')`. */
	const applyPlugin = () => {
		expect('id', 'apply');
		const paren = is(peek(), 'punct', '(');
		if (paren) i++;
		expect('id', 'plugin');
		expect('punct', ':');
		out.plugins.push(literal(expect('str')));
		if (paren) expect('punct', ')');
	};
	/** Statements up to the closing brace of a block whose `{` is next, each handled by `statement`. */
	const statements = (statement: (t: Token) => void): Token => {
		skipBreaks();
		expect('punct', '{');
		for (;;) {
			skipBreaks();
			const t = peek();
			if (is(t, 'punct', '}')) {
				i++;
				return t;
			}
			if (is(t, 'end')) unsupported(t);
			if (!tempBuildBranch()) {
				statement(t);
				endOfStatement();
			}
		}
	};
	/** `def x = "default"`, `def x = project.hasProperty('x') ? project.x : 'default'`, or `def x = { -> project.hasProperty('x') ? x : 'default' }`. */
	const defaults = new Map<string, string>();
	const literal = (t: Token) => {
		if (t.kind !== 'str') unsupported(t);
		if (!t.interpolated) return t.text;
		return t.text.replace(/\$(?:\{(\w+)(?:\(\))?\}|(\w+))/g, (_, braced, bare) => defaults.get(braced ?? bare) ?? unsupported(t));
	};
	const definition = () => {
		expect('id', 'def');
		const name = expect('id').text;
		expect('punct', '=');
		// Plain literal: `def room_version = "2.5.2"`
		if (is(peek(), 'str')) {
			defaults.set(name, stringArgument());
			return;
		}
		// Zero-arg closure: `def computeX = { -> project.hasProperty("x") ? x : "default" }`
		const closure = is(peek(), 'punct', '{');
		if (closure) {
			i++;
			skipBreaks();
			if (is(peek(), 'punct', '-') && is(peek(1), 'punct', '>')) {
				i += 2;
				skipBreaks();
			}
		}
		for (const w of ['project', '.', 'hasProperty']) expect(is(peek(), 'id') ? 'id' : 'punct', w);
		const property = stringArgument();
		expect('punct', '?');
		if (is(peek(), 'id', 'project') && is(peek(1), 'punct', '.')) {
			i += 2;
			if (is(peek(), 'id', 'property')) {
				i++;
				if (stringArgument() !== property) unsupported(peek());
			} else if (expect('id').text !== property) unsupported(peek());
		} else if (expect('id').text !== property) {
			unsupported(peek());
		}
		expect('punct', ':');
		defaults.set(name, stringArgument());
		if (closure) {
			skipBreaks();
			expect('punct', '}');
		}
	};
	const stringArgument = () => {
		if (is(peek(), 'punct', '(')) {
			i++;
			const s = literal(expect('str'));
			expect('punct', ')');
			return s;
		}
		return literal(expect('str'));
	};

	for (;;) {
		skipBreaks();
		const t = peek();
		if (is(t, 'end')) break;
		if (is(t, 'id', 'import')) {
			while (!is(peek(), 'nl') && !is(peek(), 'end')) i++;
			out.imports.push(text.slice(t.start, tokens[i - 1].end));
		} else if (blockOf('dependencies')) {
			i++;
			const close = statements((s) => {
				if (is(s, 'id', 'def')) {
					definition();
					return;
				}
				if (optionalPropertyOverride()) return;
				if (blockOf('constraints')) {
					i++;
					statements((c) => {
						const configuration = CONFIGURATIONS[c.text];
						if (!is(c, 'id') || !configuration) unsupported(c);
						i++;
						const coords = stringArgument();
						if (!/^[\w.-]+:[\w.-]+:[^:\s]+$/.test(coords)) unsupported(c);
						// `{ because("…") }`: documentation only.
						if (is(peek(), 'punct', '{')) skipBlock();
						out.constraints.push({ configuration, coords });
					});
					return;
				}
				const configuration = CONFIGURATIONS[s.text];
				if (!is(s, 'id') || !configuration) unsupported(s);
				i++;
				const platform = is(peek(), 'id', 'platform');
				if (platform) i++;
				const coords = stringArgument();
				if (!/^[\w.-]+:[\w.-]+(?::[^:\s]+)?$/.test(coords)) unsupported(s);
				const depExcludes: DependencyExclude[] = [];
				if (is(peek(), 'punct', '{')) {
					statements((e) => {
						if (!is(e, 'id', 'exclude')) unsupported(e);
						depExcludes.push(parseExclude());
					});
				}
				out.dependencies.push({ configuration, coords, ...(platform ? { platform: true } : {}), ...(depExcludes.length ? { excludes: depExcludes } : {}) });
			});
			out.libraryBlocks.push(text.slice(t.start, close.end));
		} else if (blockOf('allprojects')) {
			// Only repositories: what every project resolves from is what the app resolves from.
			i++;
			statements((s) => {
				if (!blockOf('repositories')) unsupported(s);
				i++;
				repositories();
			});
		} else if (blockOf('repositories')) {
			i++;
			const close = repositories();
			out.libraryBlocks.push(text.slice(t.start, close.end));
		} else if (blockOf('configurations')) {
			const close = configurations();
			out.libraryBlocks.push(text.slice(t.start, close.end));
		} else if (blockOf('android')) {
			i++;
			statements((s) => {
				if (blockOf('configurations')) {
					const close = configurations();
					out.libraryBlocks.push(text.slice(s.start, close.end));
					return;
				}
				if (blockOf('packagingOptions') || blockOf('packaging')) {
					i++;
					const addPackagingItem = (p: Token) => {
						if (is(p, 'id', 'exclude') || is(p, 'id', 'pickFirst')) {
							const list = p.text === 'exclude' ? out.packaging.excludes : out.packaging.pickFirsts;
							i++;
							list.push(stringArgument());
							return;
						}
						if (is(p, 'id', 'excludes') || is(p, 'id', 'pickFirsts')) {
							const list = p.text === 'excludes' ? out.packaging.excludes : out.packaging.pickFirsts;
							i++;
							if (is(peek(), 'punct', '+') && is(peek(1), 'punct', '=')) {
								i += 2;
								list.push(stringArgument());
								return;
							}
							if (is(peek(), 'punct', '.') && is(peek(1), 'id', 'add')) {
								i += 2;
								list.push(stringArgument());
								return;
							}
						}
						unsupported(p);
					};
					statements((p) => {
						if (blockOf('resources') || blockOf('jniLibs')) {
							i++;
							statements(addPackagingItem);
							return;
						}
						addPackagingItem(p);
					});
					return;
				}
				if (blockOf('compileOptions')) {
					i++;
					statements((c) => {
						if (!is(c, 'id', 'sourceCompatibility') && !is(c, 'id', 'targetCompatibility') && !is(c, 'id', 'encoding')) unsupported(c);
						i++;
						if (is(peek(), 'punct', '=')) i++;
						if (is(peek(), 'str') || is(peek(), 'num')) {
							i++;
							return;
						}
						// `JavaVersion.VERSION_1_8` or `JavaVersion.toVersion(...)`.
						expect('id');
						while (is(peek(), 'punct', '.')) {
							i++;
							expect('id');
						}
						if (is(peek(), 'punct', '(')) {
							i++;
							while (!is(peek(), 'punct', ')') && !is(peek(), 'end')) i++;
							expect('punct', ')');
						}
					});
					return;
				}
				if (blockOf('kotlinOptions')) {
					i++;
					statements((k) => {
						if (!is(k, 'id', 'jvmTarget') && !is(k, 'id', 'freeCompilerArgs')) unsupported(k);
						i++;
						if (is(peek(), 'punct', '=') || (is(peek(), 'punct', '+') && is(peek(1), 'punct', '='))) {
							i += is(peek(), 'punct', '+') ? 2 : 1;
						}
						if (is(peek(), 'punct', '[')) {
							i++;
							while (!is(peek(), 'punct', ']') && !is(peek(), 'end')) i++;
							expect('punct', ']');
							return;
						}
						if (is(peek(), 'str') || is(peek(), 'num')) {
							i++;
							return;
						}
						unsupported(peek());
					});
					return;
				}
				if (blockOf('buildFeatures')) {
					i++;
					statements((b) => {
						if (!is(b, 'id') || !['viewBinding', 'buildConfig', 'dataBinding', 'compose', 'aidl', 'resValues'].includes(b.text)) unsupported(b);
						i++;
						if (is(peek(), 'punct', '=')) i++;
						if (!is(peek(), 'id', 'true') && !is(peek(), 'id', 'false')) unsupported(peek());
						i++;
					});
					return;
				}
				if (blockOf('aaptOptions') || blockOf('androidResources')) {
					i++;
					statements((a) => {
						if (!is(a, 'id', 'noCompress')) unsupported(a);
						i++;
						if (is(peek(), 'punct', '=')) i++;
						if (is(peek(), 'punct', '[')) {
							i++;
							while (!is(peek(), 'punct', ']') && !is(peek(), 'end')) i++;
							expect('punct', ']');
							return;
						}
						stringArgument();
						while (is(peek(), 'punct', ',')) {
							i++;
							stringArgument();
						}
					});
					return;
				}
				if (is(s, 'id', 'flavorDimensions')) {
					i++;
					stringArgument();
					while (is(peek(), 'punct', ',')) {
						i++;
						stringArgument();
					}
					return;
				}
				if (is(s, 'id', 'compileSdk') || is(s, 'id', 'compileSdkVersion')) {
					i++;
					if (is(peek(), 'punct', '=')) i++;
					if (is(peek(), 'num') || is(peek(), 'str')) {
						i++;
						return;
					}
					unsupported(peek());
				}
				if (!is(s, 'id', 'defaultConfig')) unsupported(s);
				i++;
				statements((d) => {
					// Native multidex from minSdk 21; the kit's minimum is above it.
					if (is(d, 'id', 'multiDexEnabled')) {
						i++;
						if (is(peek(), 'punct', '=')) i++;
						expect('id', 'true');
						return;
					}
					if (is(d, 'id', 'targetSdkVersion') || is(d, 'id', 'targetSdk') || is(d, 'id', 'compileSdkVersion') || is(d, 'id', 'compileSdk')) {
						i++;
						if (is(peek(), 'punct', '=')) i++;
						const paren = is(peek(), 'punct', '(');
						if (paren) i++;
						expect('num');
						if (paren) expect('punct', ')');
						return;
					}
					if (blockOf('vectorDrawables')) {
						i++;
						statements((v) => {
							if (!is(v, 'id', 'useSupportLibrary')) unsupported(v);
							i++;
							if (is(peek(), 'punct', '=')) i++;
							if (!is(peek(), 'id', 'true') && !is(peek(), 'id', 'false')) unsupported(peek());
							i++;
						});
						return;
					}
					if (is(d, 'id', 'vectorDrawables') && is(peek(1), 'punct', '.') && is(peek(2), 'id', 'useSupportLibrary')) {
						i += 3;
						if (is(peek(), 'punct', '=')) i++;
						if (!is(peek(), 'id', 'true') && !is(peek(), 'id', 'false')) unsupported(peek());
						i++;
						return;
					}
					if (!is(d, 'id', 'minSdkVersion') && !is(d, 'id', 'minSdk')) unsupported(d);
					i++;
					if (is(peek(), 'punct', '=')) i++;
					const paren = is(peek(), 'punct', '(');
					if (paren) i++;
					out.minSdk = Math.max(out.minSdk ?? 0, Number(expect('num').text));
					if (paren) expect('punct', ')');
				});
			});
		} else if (is(t, 'id', 'apply')) {
			applyPlugin();
		} else if (notTempBuildBranch((s) => {
			if (is(s, 'id', 'apply')) {
				applyPlugin();
				return;
			}
			unsupported(s);
		})) {
			/* handled */
		} else if (!tempBuildBranch()) unsupported(t);
	}
	return out;

	/** `configurations { all*.exclude group: 'g', module: 'm' }` or `all { exclude … }`, with the `configurations` name next. */
	function configurations(): Token {
		i++;
		return statements((c) => {
			if (!is(c, 'id', 'all')) unsupported(c);
			i++;
			if (is(peek(), 'punct', '*')) {
				i++;
				expect('punct', '.');
				out.excludes.push(parseExclude());
				return;
			}
			statements((e) => {
				if (!is(e, 'id')) unsupported(e);
				out.excludes.push(parseExclude());
			});
		});
	}

	/** `exclude group: 'g', module: 'm'`, either key optional. */
	function parseExclude(): DependencyExclude {
		const start = expect('id', 'exclude');
		const paren = is(peek(), 'punct', '(');
		if (paren) i++;
		const found: DependencyExclude = {};
		for (;;) {
			const key = expect('id');
			if ((key.text !== 'group' && key.text !== 'module') || found[key.text]) unsupported(key);
			expect('punct', ':');
			found[key.text as 'group' | 'module'] = literal(expect('str'));
			if (!is(peek(), 'punct', ',')) break;
			i++;
		}
		if (paren) expect('punct', ')');
		if (!found.group && !found.module) unsupported(start);
		return found;
	}

	function repositories(): Token {
		return statements((s) => {
			if (is(s, 'id') && KNOWN_REPOSITORIES.has(s.text)) {
				i++;
				expect('punct', '(');
				expect('punct', ')');
				return;
			}
			// Local path variables and guards inside `repositories { ... }` used solely to configure `flatDir { dirs ... }`
			// (e.g. plugins locating `@nativescript/core/platforms/android` for local AAR lookup).
			if (is(s, 'id', 'def')) {
				while (!is(peek(), 'nl') && !is(peek(), 'punct', ';') && !is(peek(), 'punct', '}') && !is(peek(), 'end')) i++;
				return;
			}
			if (is(s, 'id', 'if') && is(peek(1), 'punct', '(')) {
				i += 2;
				for (let depth = 1; depth > 0; i++) {
					const t = peek();
					if (is(t, 'end')) unsupported(t);
					if (is(t, 'punct', '(')) depth++;
					else if (is(t, 'punct', ')')) depth--;
				}
				skipBreaks();
				skipBlock();
				return;
			}
			if (is(s, 'id', 'flatDir') && nextSignificant(tokens, i + 1)?.text === '{') {
				i++;
				skipBreaks();
				skipBlock();
				return;
			}
			if (!is(s, 'id', 'maven')) unsupported(s);
			i++;
			let url: string | null = null;
			statements((m) => {
				if (!is(m, 'id', 'url') || url) unsupported(m);
				i++;
				if (is(peek(), 'punct', '=')) i++;
				if (is(peek(), 'id', 'uri')) i++;
				url = stringArgument();
			});
			if (!url) unsupported(s);
			out.repositories.push(url!);
		});
	}
}

function nextSignificant(tokens: Token[], from: number): Token | undefined {
	while (tokens[from]?.kind === 'nl') from++;
	return tokens[from];
}

/** Groovy's tokens as far as include.gradle needs them: comments dropped, strings unquoted. */
function lex(text: string): Token[] {
	const tokens: Token[] = [];
	let line = 1;
	for (let i = 0; i < text.length;) {
		const c = text[i];
		const start = i;
		if (c === '\n') {
			tokens.push({ kind: 'nl', text: c, line, start, end: ++i });
			line++;
			continue;
		}
		if (/\s/.test(c)) {
			i++;
			continue;
		}
		if (text.startsWith('//', i)) {
			while (i < text.length && text[i] !== '\n') i++;
			continue;
		}
		if (text.startsWith('/*', i)) {
			const end = text.indexOf('*/', i + 2);
			i = end < 0 ? text.length : end + 2;
			line += (text.slice(start, i).match(/\n/g) ?? []).length;
			continue;
		}
		if (c === '"' || c === "'") {
			const first = line;
			const quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
			i += quote.length;
			let value = '';
			while (i < text.length && !text.startsWith(quote, i)) {
				if (text[i] === '\\') {
					value += text[i + 1] ?? '';
					i += 2;
					continue;
				}
				if (text[i] === '\n') line++;
				value += text[i++];
			}
			i += quote.length;
			tokens.push({ kind: 'str', text: value, line: first, start, end: i, interpolated: c === '"' && value.includes('$') });
			continue;
		}
		const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(i, i + 200));
		if (word) {
			i += word[0].length;
			tokens.push({ kind: 'id', text: word[0], line, start, end: i });
			continue;
		}
		const num = /^\d+/.exec(text.slice(i, i + 50));
		if (num) {
			i += num[0].length;
			tokens.push({ kind: 'num', text: num[0], line, start, end: i });
			continue;
		}
		tokens.push({ kind: 'punct', text: c, line, start, end: ++i });
	}
	tokens.push({ kind: 'end', text: '', line, start: text.length, end: text.length });
	return tokens;
}
