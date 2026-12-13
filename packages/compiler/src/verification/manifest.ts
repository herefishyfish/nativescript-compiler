// Verification provenance, integrity manifest, and explicit reviewed divergence tracking.
// Prevents stale baselines, deleted recordings, tampered fixtures, and silently accepted regressions.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANIFEST_SCHEMA_VERSION = 1 as const;

export type DivergenceScope = 'visual' | 'layout' | 'accessibility' | 'behavioral' | 'performance' | 'runtime';

export interface AcceptedDivergence {
	id: string;
	scope: DivergenceScope;
	/** Pattern or identifier (e.g. 'home/cards', 'network:POST https://...', or '*'). */
	target: string;
	/** Required human-reviewable justification explaining why this divergence is accepted. */
	reason: string;
	approvedBy?: string;
	approvedAt?: string;
	/** Optional ISO-8601 expiration timestamp; expired entries fail integrity checks. */
	expiresAt?: string;
}

export interface VerificationProvenance {
	appCommit?: string;
	lockfileHash?: string;
	compilerVersion?: string;
	coreVersion?: string;
	kitVersion?: string;
	framework?: string;
	frameworkVersion?: string;
	pluginVersions?: Record<string, string>;
	platform: 'ios' | 'android';
	sdkVersion?: string;
	osVersion?: string;
	device?: string;
	recordingSchemaVersion: number;
	/** SHA-256 hashes of required verification artifacts (recordings, verify.json, fixtures), keyed by relative path. */
	artifactHashes: Record<string, string>;
}

export interface VerificationManifest {
	schemaVersion: number;
	createdAt: string;
	provenance: VerificationProvenance;
	requiredArtifacts: string[];
	acceptedDivergences: AcceptedDivergence[];
}

export interface ManifestIssue {
	kind:
		| 'schema-mismatch'
		| 'missing-artifact'
		| 'artifact-hash-mismatch'
		| 'stale-baseline'
		| 'expired-divergence'
		| 'unjustified-divergence';
	severity: 'incomplete' | 'fail';
	field?: string;
	detail: string;
}

export interface ManifestValidationResult {
	valid: boolean;
	outcome: 'pass' | 'fail' | 'incomplete';
	issues: ManifestIssue[];
}

export function hashFileSha256(filePath: string): string {
	return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function readJsonSafe(filePath: string): Record<string, any> | null {
	if (!existsSync(filePath)) return null;
	try {
		return JSON.parse(readFileSync(filePath, 'utf8'));
	} catch {
		return null;
	}
}

function gitHeadCommit(dir: string): string | undefined {
	try {
		const out = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
		return out || undefined;
	} catch {
		return undefined;
	}
}

function compilerPackageVersion(): string | undefined {
	try {
		const pkgPath = fileURLToPath(new URL('../../package.json', import.meta.url));
		return readJsonSafe(pkgPath)?.version;
	} catch {
		return undefined;
	}
}

export interface CollectProvenanceOptions {
	appDir?: string;
	platform: 'ios' | 'android';
	device?: string;
	sdkVersion?: string;
	osVersion?: string;
	recordingSchemaVersion?: number;
	/** Paths to required recordings, step scripts, or state fixtures to hash. */
	artifacts?: readonly string[];
	/** Base directory for relativizing artifact paths in the manifest. */
	baseDir?: string;
}

/** Collects current workspace, compiler, dependency, platform, and artifact hash provenance. */
export function collectProvenance(opts: CollectProvenanceOptions): VerificationProvenance {
	const baseDir = resolve(opts.baseDir ?? opts.appDir ?? process.cwd());
	const appDir = opts.appDir ? resolve(opts.appDir) : undefined;
	const appPkg = appDir ? readJsonSafe(join(appDir, 'package.json')) : null;
	const deps: Record<string, string> = { ...(appPkg?.dependencies ?? {}), ...(appPkg?.devDependencies ?? {}) };

	let lockfileHash: string | undefined;
	if (appDir) {
		for (const lockName of ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb']) {
			const lockPath = join(appDir, lockName);
			if (existsSync(lockPath)) {
				lockfileHash = hashFileSha256(lockPath);
				break;
			}
		}
	}

	let framework: string | undefined;
	let frameworkVersion: string | undefined;
	const frameworkCandidates: Array<[string, string]> = [
		['angular', '@nativescript/angular'],
		['angular', '@angular/core'],
		['vue', 'nativescript-vue'],
		['react', 'react-nativescript'],
		['solid', '@nativescript-community/solid-js'],
		['solid', 'solid-js'],
		['svelte', '@nativescript-community/svelte-native'],
		['svelte', 'svelte-native'],
		['octane', '@nstudio/nativescript-compiler-octane'],
		['effect-ui', '@nstudio/nativescript-effect-ui'],
	];
	for (const [name, dep] of frameworkCandidates) {
		if (deps[dep]) {
			framework = name;
			frameworkVersion = deps[dep];
			break;
		}
	}

	const pluginVersions: Record<string, string> = {};
	for (const key of Object.keys(deps).sort()) {
		if (key.startsWith('@nativescript/') || key.startsWith('nativescript-') || key.startsWith('@nstudio/')) {
			pluginVersions[key] = String(deps[key]);
		}
	}

	const artifactHashes: Record<string, string> = {};
	for (const rawPath of opts.artifacts ?? []) {
		const abs = resolve(baseDir, rawPath);
		const rel = relative(baseDir, abs).split('\\').join('/');
		if (existsSync(abs)) {
			artifactHashes[rel] = hashFileSha256(abs);
		}
	}

	const corePkg = appDir ? readJsonSafe(join(appDir, 'node_modules', '@nativescript', 'core', 'package.json')) : null;
	const coreVersion = corePkg?.version ?? deps['@nativescript/core'];

	return {
		...(appDir ? { appCommit: gitHeadCommit(appDir) } : {}),
		...(lockfileHash ? { lockfileHash } : {}),
		...(compilerPackageVersion() ? { compilerVersion: compilerPackageVersion() } : {}),
		...(coreVersion ? { coreVersion: String(coreVersion) } : {}),
		...(framework ? { framework, frameworkVersion } : {}),
		...(Object.keys(pluginVersions).length ? { pluginVersions } : {}),
		platform: opts.platform,
		...(opts.sdkVersion ? { sdkVersion: opts.sdkVersion } : {}),
		...(opts.osVersion ? { osVersion: opts.osVersion } : {}),
		...(opts.device ? { device: opts.device } : {}),
		recordingSchemaVersion: opts.recordingSchemaVersion ?? 1,
		artifactHashes,
	};
}

/** Builds a new VerificationManifest from collected provenance and required artifacts. */
export function createVerificationManifest(
	provenance: VerificationProvenance,
	requiredArtifacts: readonly string[] = Object.keys(provenance.artifactHashes),
	acceptedDivergences: readonly AcceptedDivergence[] = [],
): VerificationManifest {
	return {
		schemaVersion: MANIFEST_SCHEMA_VERSION,
		createdAt: new Date().toISOString(),
		provenance,
		requiredArtifacts: [...new Set(requiredArtifacts)].sort(),
		acceptedDivergences: [...acceptedDivergences],
	};
}

export function writeVerificationManifest(filePath: string, manifest: VerificationManifest): void {
	writeFileSync(filePath, JSON.stringify(manifest, null, 2) + '\n');
}

export function readVerificationManifest(filePath: string): VerificationManifest {
	return JSON.parse(readFileSync(filePath, 'utf8')) as VerificationManifest;
}

export interface ValidateManifestOptions {
	/** Base directory for resolving requiredArtifacts paths. */
	baseDir?: string;
	/** Optional current provenance to check for stale baselines (commit/lockfile/compiler/core drift). */
	current?: Partial<VerificationProvenance>;
	/** Treat provenance drift (commit/lockfile/compiler/core change) as stale baseline failure (default: true when `current` is provided). */
	failOnDrift?: boolean;
	/** Reference clock for evaluating accepted divergence expirations (default: Date.now()). */
	nowMs?: number;
}

/**
 * Validates manifest integrity:
 * - schema version matches
 * - every required artifact/recording exists on disk and matches its recorded SHA-256 hash
 * - baseline provenance has not silently drifted (compiler/core/lockfile/platform)
 * - every accepted divergence has a non-empty justification and has not expired
 */
export function validateManifestIntegrity(manifest: VerificationManifest, opts: ValidateManifestOptions = {}): ManifestValidationResult {
	const issues: ManifestIssue[] = [];
	const baseDir = opts.baseDir ? resolve(opts.baseDir) : undefined;
	const nowMs = opts.nowMs ?? Date.now();

	if (manifest.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
		issues.push({
			kind: 'schema-mismatch',
			severity: 'fail',
			field: 'schemaVersion',
			detail: `Unsupported manifest schemaVersion ${manifest.schemaVersion} (expected ${MANIFEST_SCHEMA_VERSION})`,
		});
	}

	// Verify all required artifacts exist and match their recorded SHA-256 hashes.
	const allTracked = [...new Set([...(manifest.requiredArtifacts ?? []), ...Object.keys(manifest.provenance?.artifactHashes ?? {})])].sort();
	for (const rel of allTracked) {
		const expectedHash = manifest.provenance?.artifactHashes?.[rel];
		if (!baseDir) {
			if (!expectedHash) {
				issues.push({
					kind: 'missing-artifact',
					severity: 'incomplete',
					field: rel,
					detail: `Required verification artifact "${rel}" has no recorded hash`,
				});
			}
			continue;
		}
		const abs = resolve(baseDir, rel);
		if (!existsSync(abs)) {
			issues.push({
				kind: 'missing-artifact',
				severity: 'incomplete',
				field: rel,
				detail: `Required verification artifact "${rel}" is missing (deleted or moved)`,
			});
			continue;
		}
		if (expectedHash) {
			const actualHash = hashFileSha256(abs);
			if (actualHash !== expectedHash) {
				issues.push({
					kind: 'artifact-hash-mismatch',
					severity: 'fail',
					field: rel,
					detail: `Artifact "${rel}" hash mismatch (expected ${expectedHash.slice(0, 12)}, got ${actualHash.slice(0, 12)})`,
				});
			}
		}
	}

	// Check provenance drift against current run.
	if (opts.current && opts.failOnDrift !== false) {
		const driftFields: Array<keyof Pick<VerificationProvenance, 'platform' | 'compilerVersion' | 'coreVersion' | 'kitVersion' | 'lockfileHash' | 'recordingSchemaVersion'>> = [
			'platform',
			'compilerVersion',
			'coreVersion',
			'kitVersion',
			'lockfileHash',
			'recordingSchemaVersion',
		];
		for (const field of driftFields) {
			const recorded = manifest.provenance?.[field];
			const actual = opts.current[field];
			if (recorded !== undefined && actual !== undefined && recorded !== actual) {
				issues.push({
					kind: 'stale-baseline',
					severity: 'fail',
					field,
					detail: `Baseline provenance drifted on ${field}: manifest has ${JSON.stringify(recorded)}, current run has ${JSON.stringify(actual)}`,
				});
			}
		}
	}

	// Validate accepted divergences so regressions can never be silently waived without reason or past expiry.
	for (const div of manifest.acceptedDivergences ?? []) {
		if (!div.reason || div.reason.trim().length < 5) {
			issues.push({
				kind: 'unjustified-divergence',
				severity: 'fail',
				field: div.id,
				detail: `Accepted divergence "${div.id}" lacks a meaningful review justification`,
			});
		}
		if (div.expiresAt) {
			const exp = Date.parse(div.expiresAt);
			if (Number.isNaN(exp) || exp < nowMs) {
				issues.push({
					kind: 'expired-divergence',
					severity: 'fail',
					field: div.id,
					detail: `Accepted divergence "${div.id}" expired at ${div.expiresAt}`,
				});
			}
		}
	}

	const hasFail = issues.some((i) => i.severity === 'fail');
	const hasIncomplete = issues.some((i) => i.severity === 'incomplete');
	const outcome: 'pass' | 'fail' | 'incomplete' = hasIncomplete && !hasFail ? 'incomplete' : hasFail ? 'fail' : 'pass';
	return {
		valid: issues.length === 0,
		outcome,
		issues,
	};
}

/** Finds an active, valid AcceptedDivergence matching a scope and target identifier. */
export function findAcceptedDivergence(
	divergences: readonly AcceptedDivergence[] | undefined,
	scope: DivergenceScope,
	target: string,
	nowMs = Date.now(),
): AcceptedDivergence | undefined {
	if (!divergences?.length) return undefined;
	for (const d of divergences) {
		if (d.scope !== scope) continue;
		if (!d.reason || d.reason.trim().length < 5) continue;
		if (d.expiresAt) {
			const exp = Date.parse(d.expiresAt);
			if (Number.isNaN(exp) || exp < nowMs) continue;
		}
		if (d.target === '*' || d.target === target) return d;
	}
	return undefined;
}
