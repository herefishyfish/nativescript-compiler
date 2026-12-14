# ns compile verify

### Description

Builds both the JavaScript release and the compiled native release, runs both through identical interaction workflows on an iOS simulator or Android emulator, and verifies behavioral equivalence across visual screenshots, native UI layout & accessibility trees, observable application side effects (`NS_VERIFY_EVENT` / `Verification.checkpoint`), cold launch & TTI budgets, and recording provenance.

Verification fails closed with three explicit verdicts:
- **pass**: all required evidence was captured and matched configured thresholds.
- **fail**: evidence differed (visual diff, layout/accessibility delta, behavioral side-effect divergence, crash, runtime fault, stuck transition, or perf regression).
- **incomplete**: required evidence was missing or unparseable (missing screenshots, missing/corrupt layout trees, missing performance metrics, malformed trace lines, or missing manifest artifacts).

### Commands

Usage | Synopsis
---|---
Verify app | `$ ns compile verify [ios|android] [--steps <verify.json>] [--routes <all|unguarded|guarded|csv>] [--strict] [--certify] [--explore <N>] [--explore-depth <D>] [--record <Session>] [--replay <Session>] [--held-out]`
Discover routes | `$ ns compile verify routes [--json]`
Self-test | `$ ns compile verify selftest [--json]`

### Options

* `--steps <Path>` - Path to a `verify.json` interaction script (defaults to `verify.json` in the project root if present).
* `--out <Dir>` - Directory for captured screenshots, diff heatmaps, side-by-side comparisons, exploration graphs, and `report.json` (defaults to `platforms/compiled/verify`).
* `--device <Id>` - Target iOS simulator UDID or Android `adb` device serial.
* `--js-app <Path>` - Existing JavaScript release `.app` or `.apk` to skip rebuilding the JS release.
* `--compiled-app <Path>` - Existing compiled release `.app` or `.apk` to skip rebuilding the compiled release.
* `--strict` - Enable fail-closed structural layout, accessibility, behavioral, and evidence completeness gates.
* `--tolerance <Pixels>` - Maximum differing pixel count per shot (default: `0` when `--max-diff-percent` is unset).
* `--max-diff-percent <Pct>` - Maximum differing pixel percentage per shot (`0..100`, e.g. `0.5`).
* `--channel-tolerance <0..255>` - Maximum per-channel RGB delta ignored as anti-aliasing/subpixel noise (default: `0`).
* `--no-layout-diff` - Skip native layout-tree snapshot & diff capture alongside screenshots.
* `--max-missing-nodes <N>` - Maximum allowed missing native layout nodes per shot.
* `--max-extra-nodes <N>` - Maximum allowed extra native layout nodes per shot.
* `--max-layout-shift <Px>` - Maximum allowed element position shift (`pt` on iOS, `px` on Android).
* `--max-layout-resize <Px>` - Maximum allowed element size delta (`pt` on iOS, `px` on Android).
* `--max-a11y-mismatches <N>` - Maximum allowed accessibility attribute mismatches (label, value, identifier, missing/extra accessible elements).
* `--explore <N>` - Auto-discover and probe up to `N` safe interactive elements per screen.
* `--explore-depth <D>` - Maximum multi-step stateful exploration depth when `--explore` is enabled (default: `1`). Writes `exploration-graph.json` and `exploration-graph.mmd`.
* `--record <Path>` - Record a sanitized deterministic `VerificationSession` JSON artifact from the JS run.
* `--replay <Path>` - Replay a recorded `VerificationSession` artifact (resolving platform overrides and comparing against recorded behavioral traces).
* `--held-out` - Synthesize and execute fresh held-out boundary input scenarios (empty, whitespace, Unicode/RTL, long strings, special delimiters, repeated taps).
* `--manifest <Path>` - Validate verification provenance, required recordings, artifact SHA-256 hashes, and reviewed divergence expirations against a manifest file.
* `--write-manifest <Path>` - Emit a verification provenance manifest file capturing commit, lockfile hash, versions, and artifact hashes.
* `--require-behavioral` - Fail as `incomplete` if no `NS_VERIFY_EVENT` / `Verification.checkpoint` behavioral trace events were captured.
* `--certify` - Emit a 7-layer release certification summary and check the compiled bundle for absence of an embedded JS engine.
* `--routes <Selection>` - Synthesize an in-session route sweep from statically discovered project routes (`all`, `unguarded`, `guarded`, or comma-separated paths). Writes `route-manifest.json` and `route-coverage.json` and reports route coverage in `report.json`.
* `--route-scheme <Prefix>` - Deep-link URL prefix used by `["navigate", "/path"]` steps and `--routes` sweeps (default: `ns-verify://route`).
* `--state-fixture <Path>` - Path to a deterministic `StateFixture` JSON file applied before each build run (permissions and `ApplicationSettings` / `UserDefaults` storage keys).
* `--reduce-motion` - Enable OS Reduce Motion (iOS) / zero animator scales (Android) during verification so ambient background animations render deterministically.
* `--no-auto-dismiss-alerts` - Disable automatic dismissal of OS-level system alerts (ATT, permissions, AutoFill Save Password) after app launch.
* `--runs <N>` - Number of cold-launch & TTI measurement runs per build (default: `2`; `0` skips perf timing).
* `--max-launch-ms <Ms>` - Maximum allowed compiled cold-launch time in milliseconds.
* `--max-tti-ms <Ms>` - Maximum allowed compiled time-to-interactive (TTI) in milliseconds.
* `--max-launch-regression-pct <Pct>` - Maximum allowed compiled cold-launch regression percentage vs JS baseline (default: `15`).
* `--max-tti-regression-pct <Pct>` - Maximum allowed compiled TTI regression percentage vs JS baseline (default: `15`).
* `--keep-data` - Preserve existing app data/Keychain session across JS & compiled installs.
* `--auto-optimize` - Automatically apply safe compiler startup optimizations (`ns-compiled.profile.json` deferred initializers), recompile, re-verify, and roll back if anything regresses.
* `--allow-core-mismatch` - Warn instead of failing when `@nativescript/core` differs from the kit version.
* `--json` - Emit JSON output when running `ns compile verify selftest` or `ns compile verify routes`.
