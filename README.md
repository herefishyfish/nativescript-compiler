# @nstudio/nativescript-compiler

NativeScript CLI plugin (`ns compile`) and framework adapters that compile NativeScript apps (TypeScript, `@nativescript/core`, framework templates, and plugins) directly to native **Swift** (iOS) and **Kotlin** (Android) — with **no JavaScript runtime** in the release binary.

[Why NativeScript](#why-nativescript-makes-this-possible) · [Packages](#packages) · [Quick Start](#quick-start-end-users) · [Examples](#examples) · [Crash Traces](#crash-traces) · [Verification](#verification-ns-compile-verify) · [Speed & Footprint](#speed-and-footprint-compiled-vs-js-v8-release) · [Correctness & test262](#correctness-node-parity--ecma-262-test262-coverage) · [Documentation](#documentation) · [Local Development](#local-development)

---

## Why NativeScript Makes This Possible

Ahead-of-time (AOT) compilation of JavaScript and TypeScript has a substantial history spanning research into sound gradual typing ([TS*](https://www.microsoft.com/en-us/research/publication/gradual-typing-embedded-securely-in-javascript/), [Safe TypeScript](https://www.microsoft.com/en-us/research/publication/safe-efficient-gradual-typing-typescript/), [StrongScript](https://doi.org/10.4230/LIPIcs.ECOOP.2015.76)), native compilation ([Static TypeScript](https://www.microsoft.com/en-us/research/publication/static-typescript/), **Hopc**), and modern compiler implementations ([Static Hermes](https://github.com/facebook/hermes), [Bun AOT](https://bun.com/blog/bun-v1.5), [AssemblyScript](https://github.com/AssemblyScript/assemblyscript), [Porffor](https://github.com/CanadaHonk/porffor), [scriptc](https://github.com/vercel-labs/scriptc), [Perry](https://github.com/PerryTS/perry)).

Two persistent architectural challenges arise when applying native compilation to existing JavaScript and TypeScript applications:

1. **The unsoundness wall:** TypeScript's intentionally unsound type system allows runtime values to differ from their static annotations. Dynamic property access, structural typing, type assertions, and JavaScript's object model complicate translation into statically typed native representations. Preserving JavaScript behavior efficiently requires semantic analysis, specialized representations, runtime checks, and explicit handling of unsupported constructs. Excessive dynamic checking and boxing can substantially reduce the performance advantages of native compilation.

2. **The platform-boundary wall:** Many cross-platform JavaScript frameworks expose native capabilities through framework-specific interfaces, plugin APIs, generated bindings, or runtime interoperability layers. Compiling application logic alone does not necessarily eliminate these dependencies. Compiling an entire native application requires addressing both its language semantics and its interaction with the underlying platform.

NativeScript is particularly well positioned to address both challenges because of architectural decisions dating back to its origins:

- **1:1 typed native platform APIs directly in TypeScript (`@nativescript/types-ios` & `@nativescript/types-android`):** NativeScript exposes extensive Apple SDK (`UIKit`, `Foundation`, `CoreGraphics`, `Metal`) and Android SDK (`android.*`, `java.*`, `androidx.*`) APIs directly in TypeScript through machine-generated declarations derived from native SDKs. These declarations, together with native SDK metadata, provide the compiler with platform-specific type information for resolving supported native classes, selectors, overloads, structs, enums, and protocols at compile time. Supported native API calls translate directly into Swift or Kotlin without requiring an intermediary JavaScript-to-native bridge.

- **NativeScript itself compiles natively:** Rather than compiling only application logic, the compiler translates NativeScript core, supported framework integrations, plugins, and application code into Swift and Kotlin. This includes the application infrastructure responsible for views, layout, CSS, gestures, navigation, and platform interaction. The resulting applications use native platform execution and memory-management infrastructure without embedding a JavaScript execution engine.

- **Whole-program semantic analysis with explicit runtime guardrails:** Building on established compiler and sound-typing techniques, a shared semantic front (`packages/compiler/src/semantics/`) analyzes value representations, `null`/`undefined` distinctions, and object shapes across both backends. Rather than relying solely on TypeScript annotations as runtime guarantees, the compiler combines semantic analysis, targeted runtime checks, representation-aware conversions, and native support libraries to preserve JavaScript behavior. Fundamental limitations, intentional exclusions (such as `Proxy`), and outstanding implementation gaps are explicitly documented in [LIMITS.md](packages/compiler/docs/LIMITS.md).

- **Native toolchains & differential verification against Node.js (V8):** Emitting Swift and Kotlin source enables direct integration with standard Xcode and Android build toolchains, including native optimization, code shrinking, signing, debugging, and crash symbolication mapped back to the original TypeScript source. Rather than introducing a new language with different semantics, the compiler targets JavaScript-compatible behavior for supported programs, continuously verified against Node.js across over 1,100 differential TypeScript cases, `wtfjs` edge cases, selected `tc39/test262` conformance tests (with a fast PR canary and sharded nightly ratchet), real-world library idioms, and type-violation fuzzing.

See [ARCHITECTURE.md](packages/compiler/docs/ARCHITECTURE.md#related-work-and-why-swift-and-kotlin-source) for a deeper comparison with related AOT compilers.

## Packages

| Package | Path | Description |
| --- | --- | --- |
| `@nstudio/nativescript-compiler` | `packages/compiler` | CLI extension (`ns compile ios\|android\|verify\|retrace\|doctor`), Swift/Kotlin compiler, runtime kits, and public APIs (`adapter-api`, `binding-api`, `verification`, `config`) |
| `@nstudio/nativescript-compiler-angular` | `packages/angular` | Angular 22 adapter (templates, signals, DI, routing, forms) |
| `@nstudio/nativescript-compiler-vue` | `packages/vue` | Vue 3 SFC adapter (`<script setup>`, reactivity, slots) |
| `@nstudio/nativescript-compiler-svelte` | `packages/svelte` | Svelte 4 & Svelte 5 runes adapter |
| `@nstudio/nativescript-compiler-react` | `packages/react` | React TSX adapter (hooks, reconciler) |
| `@nstudio/nativescript-compiler-solid` | `packages/solid` | Solid JSX adapter (signals, effects, control flow) |
| `@nstudio/nativescript-compiler-octane` | `packages/octane` | Octane adapter |
| `@nstudio/nativescript-compiler-effect-ui` | `packages/effect-ui` | Effect UI (`@effect/ui` + Effect v4) adapter |
| `@nstudio/nativescript-compiler-stubs-nativescript-ui` | `packages/stubs-nativescript-ui` | Optional no-op stand-ins for closed-source `nativescript-ui-*` plugins (`private`) |
| `@triniwiz/compiled-nativescript-canvas` | `packages/nativescript-canvas` | Native Swift & Kotlin/JNI binding package for `@nativescript/canvas` (`private`) |

## Quick Start (End Users)

**Prerequisites:** Node.js `>= 20.17.0`, NativeScript CLI `>= 9.2.0` (`npm install -g nativescript@next`), Xcode 26+ (iOS), and JDK 17+ with Android SDK (Android).

```sh
# 1. Install the NativeScript CLI extension
ns extension install @nstudio/nativescript-compiler        # or @nstudio/nativescript-compiler@alpha

# 2. Pin @nativescript/core in your project to the exact version the compiler's kits were built from
#    (currently 9.2.0-next.*; replace @nstudio/nativescript-compiler with @nstudio/nativescript-compiler@alpha if using alpha)
npm install --save-exact @nativescript/core@$(npm view @nstudio/nativescript-compiler 'peerDependencies.@nativescript/core')

# 3. (Framework apps only) Install the matching adapter at the same version/tag as the compiler
npm install --save-dev @nstudio/nativescript-compiler-angular   # or -vue, -svelte, -react, -solid, -octane, -effect-ui

# 4. Check environment, kits, core version parity, and plugins
ns compile doctor

# 5. Build and run native Swift (iOS) or Kotlin (Android) releases
ns compile ios --run
ns compile android --run

# 6. Verify visual, layout, accessibility, behavioral, and launch parity vs the JS release
ns compile verify ios --strict
```

> **`@nativescript/core` version requirement:** Each `@nstudio/nativescript-compiler` release bundles pre-generated Swift and Kotlin kits (`NativeScriptKit`) compiled from a specific `@nativescript/core` release, while the native widgets (`TNSWidgets`, `widgets-release.aar`) come from your project's installed `@nativescript/core`. Because the two must match, `ns compile` enforces exact version parity:
> - During the `9.2.0` prerelease cycle, kits target `@nativescript/core` `next` releases (`9.2.0-next.*`), not `9.1.x`.
> - **Pin the exact version** rather than floating on `@nativescript/core@next` — `@nativescript/core@next` can move ahead of `@nstudio/nativescript-compiler@latest` (and may only match `@nstudio/nativescript-compiler@alpha`).
> - To find the exact `@nativescript/core` version for any compiler release or tag, run `npm view @nstudio/nativescript-compiler@<tag-or-version> 'peerDependencies.@nativescript/core'`, check the [GitHub Release notes](https://github.com/nstudio/nativescript-compiler/releases), or run `ns compile doctor` (which prints the exact `@nativescript/core@<version>` to install on mismatch).
> - To bypass the check at your own risk (warning instead of error), set `release: { allowCoreMismatch: true }` in `nativescript.config.ts`.

For `nativescript.config.ts` autocompletion on `release`, `ios.release`, and `android.release`:

```ts
import { NativeScriptConfig } from '@nativescript/core';
import '@nstudio/nativescript-compiler/config';
```

## Examples

Apps built with NativeScript and compiled directly to native Swift and Kotlin (with no JavaScript runtime) shipping on the App Store and Google Play:

| App | iOS | Android |
| --- | --- | --- |
| **OpenJS Foundation** | [App Store](https://apps.apple.com/us/app/openjs-foundation/id6792399541) | [Google Play](https://play.google.com/store/apps/details?id=org.openjsf.app) |
| **Guitar Pocketbook** | [App Store](https://apps.apple.com/us/app/guitar-pocketbook/id6814297918) | [Google Play](https://play.google.com/store/apps/details?id=io.nstudio.guitarpocketbook) |

## Crash Traces

Even though compiled releases ship **no JavaScript runtime**, every translated statement still maps back to the exact `.ts`, `.vue`, `.tsx`, `.svelte`, or HTML template file and line it came from (`--no-source-lines` disables emission). Release crash traces — in Xcode/Instruments, TestFlight `.ips` reports, Google Play Console, Firebase Crashlytics, and Sentry — resolve directly back to your original TypeScript source lines.

### iOS (Swift `#sourceLocation` & `.dSYM`)

![iOS Swift TypeScript source maps via #sourceLocation and dSYM](docs/assets/source-maps-ios-swift.png)

<details>
<summary><strong>How iOS TypeScript source mapping &amp; symbolication work</strong></summary>

1. **Compiler-emitted `#sourceLocation` directives:** Every translated statement in generated `.swift` files is preceded by `#sourceLocation(file: "<path>", line: <n>)` (and reset with `#sourceLocation()` around compiler-synthesized glue). `swiftc` bakes those TypeScript paths and line numbers directly into the Release `.dSYM` (DWARF debug info), so Xcode's debugger, Instruments, `fatalError`, and TestFlight crash logs report `.ts` files and lines natively.
2. **Inlined frames preserved in Release builds:** Release Swift builds pass `-Xllvm -mergefunc-preserve-debug-info` so LLVM's function-merging pass does not collapse near-identical functions onto a single misleading line number.
3. **Retracing stripped store crashes:** A stripped App Store binary logs frames as `at <compiled> (MyApp+0x3a8c70)` in `error.stack` and in `.ips` crash reports. `ns compile retrace` runs `atos -i` once against the build's `.xcarchive` or `.app.dSYM`, expanding inlined frames innermost-first and verifying the `.ips` image UUID against the archive:

```sh
ns compile retrace platforms/compiled/ios < trace.txt
ns compile retrace MyApp.xcarchive MyApp-2026-11-12-101500.ips
```

```text
Uncaught TypeError: Cannot read properties of undefined (reading 'name')
    at hostInitials(_:) (crash-demo.ts:7)
    at logMeetingHosts(_:) (crash-demo.ts:12)
```

> **Tip:** Archive each store release's `.xcarchive` (or `.app.dSYM`) — crash reports resolve only against the matching build UUID.

</details>

### Android (Kotlin `source-lines.json` & Composed R8 `mapping.txt`)

![Android Kotlin TypeScript source maps via source-lines.json and composed R8 mapping.txt](docs/assets/source-maps-android-kotlin.png)

<details>
<summary><strong>How Android TypeScript source mapping &amp; R8 composition work</strong></summary>

1. **Generated `source-lines.json` line table:** Because Kotlin has no `#sourceLocation` directive, the compiler writes `source-lines.json` alongside the generated Gradle project (and the generated `@nativescript/core` kit carries its own `source-lines.json`), mapping every generated Kotlin line to `[kotlinLine, "src/app/...", tsLine]`. Component virtual classes match script code by identifiers/literals and template bindings by expression (`src/program/source-lines.ts`).
2. **Automatic R8 `mapping.txt` composition:** Crash reporters only read R8's ProGuard/R8 mapping file, so the Android release build automatically composes R8's output with both line tables (`src/targets/android/compose-mapping.ts`):
   - Preserves R8's `pg_map_id` (referenced by DEX source files) and recomputes `pg_map_hash` (SHA-256).
   - Emits `# {"id":"sourceFile","fileName":"crash-demo.ts"}` per class and splits R8 line ranges (including inlined frames and their callers) wherever the underlying `.ts` line changes.
   - Keeps R8's original Kotlin mapping beside it as `mapping-kotlin.txt`.
   - Ships the composed `mapping.txt` inside the `.aab` automatically — **Google Play Console** displays `.ts` lines with no manual upload, and the **Crashlytics** / **Sentry** Gradle plugins upload it automatically like any standard R8 mapping.
3. **Retracing logs & Gradle build errors locally:**

```sh
# Retrace an Android crash or logcat stack trace to .ts lines
adb logcat -d -s System.err AndroidRuntime | ns compile retrace platforms/compiled/android

# Manually compose mapping.txt in place (if built without auto-composition)
ns compile retrace --compose-mapping platforms/compiled/android

# Rewrite Kotlin/Gradle build-log errors back to original .ts file & line
ns compile retrace --build-log platforms/compiled/android gradle.log
```

```text
    at org.nativescript.kit.ErrorsKt.jsCannotRead(Errors.kt:175)
    at org.nativescript.crashng.Crash_demoKt.hostInitials(crash-demo.ts:7)
    at org.nativescript.crashng.Crash_demoKt$logMeetingHosts$1.invoke(crash-demo.ts:12)
    at org.nativescript.kit.JSArray.map(Array.kt:445)
    at org.nativescript.crashng.Crash_demoKt.logMeetingHosts(crash-demo.ts:12)
```

For full technical details, see [REFERENCE.md](packages/compiler/docs/REFERENCE.md#source-lines-and-stack-traces) and [compile-retrace.md](packages/compiler/docs/cli/compile-retrace.md).

</details>

## Verification (`ns compile verify`)

`ns compile verify` builds both the JavaScript release and the compiled native release, runs both through identical interaction workflows on an iOS simulator or Android emulator, and fails closed with three explicit verdicts (`pass`, `fail`, or `incomplete` when required evidence is missing or unparseable):

- **Visual, layout & accessibility parity:** pixel-level screenshot diffing with diff heatmaps and region clustering (`--tolerance`, `--max-diff-percent`, `--channel-tolerance`), native UI layout-tree and accessibility attribute parity with ephemeral simulator UUID normalization (`--max-missing-nodes`, `--max-extra-nodes`, `--max-layout-shift`, `--max-layout-resize`, `--max-a11y-mismatches`), and `--reduce-motion` to disable ambient OS animations for deterministic screenshots.
- **Route discovery, route sweeps & coverage:** static route discovery (`ns compile verify routes [--json]`) across Angular `Routes` trees (`loadChildren`, named outlets, guards, enums, `:param` segments) and NativeScript XML pages, in-session route sweeps (`--routes`, `["navigate", "/path"]` over the built-in `--verify-trace` `ns-verify://route/<path>` bridge), and automatic `route-manifest.json` / `route-coverage.json` reporting.
- **Deterministic auth, fixtures & system-dialog handling:** one-time `setup` phase in `verify.json` (e.g. sign-in before screen/route runs), `--state-fixture <path>` to seed OS permissions and `ApplicationSettings` (`UserDefaults` / `SharedPreferences`), automatic non-blocking dismissal of iOS ATT/permission/AutoFill alerts and Android runtime permission dialogs (`--no-auto-dismiss-alerts` to disable), plus explicit `waitFor`, `dismissAlert`, and `navigate` step ops.
- **Behavioral equivalence & side-effect probes:** structured `NS_VERIFY_EVENT` trace protocol with native `--verify-trace` auto-instrumentation for `AngularRouter` navigations and `HttpClient`/`fetch` requests in the Swift and Kotlin kits, secret/PII redaction and volatile-value normalizers, side-effect probes (network, storage, SQLite, lifecycle, events, workers, state), and a zero-overhead public API (`@nstudio/nativescript-compiler/verification`, including `Verification.checkpoint(...)` and `Verification.instrumentRuntime(...)` for JS baseline parity; no-op in production releases).
- **Stateful exploration, record/replay & held-out inputs:** automated safe interactive probing (`--explore <N>`, `--explore-depth <D>`, including icon-only `TabBar` buttons) emitting `exploration-graph.json` and Mermaid `.mmd` graphs with `ddmin` failure minimization, deterministic `--record` / `--replay` sessions, and `--held-out` boundary input synthesis (empty, whitespace, Unicode/RTL, long strings, special delimiters, repeated taps).
- **7-layer release certification & provenance:** `--strict`, `--require-behavioral`, `--certify` (7-layer release gate including verification that no JavaScript engine is embedded in the compiled bundle and detection of Angular `Global Error Handler` faults), provenance manifests (`--write-manifest` / `--manifest` with commit, lockfile hash, SHA-256 artifact digests, and expiring reviewed divergences), and a 22-case planted-defect mutation self-test (`ns compile verify selftest`).
- **Cold-launch / TTI budgets & auto-optimization:** repeated cold-launch and time-to-interactive comparisons (`--runs`, `--max-launch-regression-pct`, `--max-tti-regression-pct`) with `NS_VERIFY_STARTUP` module-level breakdowns, plus `--auto-optimize` to apply safe deferred-initializer profiles (`ns-compiled.profile.json`) with automatic rollback if anything regresses.

```sh
# Discover all app routes (static manifest + guard/outlet/param inventory)
ns compile verify routes

# Strict visual, layout/a11y, behavioral, and launch verification on iOS or Android
ns compile verify ios --strict --certify --reduce-motion --explore 6 --explore-depth 2
ns compile verify ios --strict --routes --state-fixture verify.fixture.json
ns compile verify android --strict --record session.json

# Run the 22-case planted-defect verification self-test
ns compile verify selftest
```

```ts
import { Verification } from '@nstudio/nativescript-compiler/verification';

// Optional: mirror --verify-trace auto-instrumentation on the JS baseline build (no-op unless tracing is enabled)
Verification.instrumentRuntime({ router, application: Application, applicationSettings: ApplicationSettings });

// No-op in ordinary production builds; emitted as NS_VERIFY_EVENT when verify tracing is active
Verification.checkpoint('checkout.submitted', { itemCount: cart.length, totalCents });
```

See [compile-verify.md](packages/compiler/docs/cli/compile-verify.md) for all flags, step ops, `verify.json` schema, and options.

## Speed and footprint: Compiled vs JS (V8) Release

Measured in alternating 5-round A/B runs (`ns compile` vs `--release --no-compiled`, built from the same TypeScript benchmark app and `@nativescript/core`) on a fresh iPhone 17 Pro simulator (iOS 26.5) and Pixel 9 emulator (Android API 36, speed-compiled via `cmd package compile -m speed`). Numbers are medians across 5 alternating runs (simulator/emulator indications, not physical-device guarantees):

| Metric | iOS JS (V8) | iOS Compiled | iOS Delta | Android JS (V8) | Android Compiled | Android Delta |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **Release package size** | 55.9 MB `.app` *(32.9 MB Frameworks, 1.4 MB JS)* | **29.9 MB `.app`** *(0.2 MB Frameworks, 0 JS)* | **−47%** | 94.5 MB APK *(92.3 MB `libNativeScript.so`)* | **2.5 MB APK** *(0 `.so`, 0 JS)* | **−97% (38× smaller)** |
| **Cold launch** | 531 ms | **493 ms** | **−7%** | 230 ms | **187 ms** | **−19%** |
| **Memory at launch** | 41.0 MB Footprint | **19.0 MB Footprint** | **−54%** | 86.8 MB PSS | **79.5 MB PSS** | **−8%** |
| **Memory after workload** | 59.0 MB Footprint | **32.0 MB Footprint** | **−46%** | 204.6 MB PSS | **80.0 MB PSS** *(flat)* | **−61% (2.6× less)** |
| **Full CPU suite (`cpu-total`)** | 6,017 ms | **4,045 ms** | **1.49× faster** | 2,113 ms | 7,346 ms | 3.48× slower *(see below)* |
| **`class-methods`** | 78.88 ms | **0.80 ms** | **99× faster** | 3.16 ms | 3.45 ms | 1.09× |
| **`nbody`** | 109.46 ms | **8.32 ms** | **13.2× faster** | 2.57 ms | 4.91 ms | 1.91× |
| **`num-sort`** | 244.06 ms | **57.61 ms** | **4.2× faster** | 194.14 ms | 320.99 ms | 1.65× |
| **`virtual-calls` / `object-literal`** | 18.9 / 39.9 ms | **4.9 / 10.4 ms** | **3.9× / 3.8× faster** | 0.8 / 3.8 ms | 3.3 / 6.7 ms | 4.1× / 1.8× |
| **`list-open` (2,000 rows)** | 63.5 ms | 109.0 ms | 1.72× | 81.7 ms | **66.5 ms** | **−19% faster** |
| **`list-jank-pct`** | 0.28% | **0.00%** | **zero jank** | 0.00% | **0.00%** | parity |
| **`views-500-to-frame`** | 83.3 ms | 167.3 ms | 2.01× | 49.9 ms | **50.1 ms** | **parity** |
| **`nav-round-trip`** | 16.0 ms | 24.9 ms | 1.56× | 84.3 ms | **85.6 ms** | **parity** |
| **`json-parse` / `json-stringify`** | 3.8 / 1.9 ms | 12.9 / 11.4 ms | 3.4× / 5.9× | 3.4 / 1.3 ms | 6.1 / 11.1 ms | 1.8× / 8.9× |

**Latest host runtime & compiler benchmarks (`tests/perf/run.ts`, 24/24 workloads passing with matching checksums on Swift & Kotlin):**
- **CSS-property & symbol hot paths (`jsGetSym`/`jsGetSymOr`/`jsSetSym`/`jsHasSym`/`jsDeleteSym`, `JSSymbolData`, `JSObject.plainOnly`, `JSReadSite`):** Swift `views-500-build` **15.10 ms → 9.70 ms** (**1.56× faster**, −35.8%) and `relayout-200` **326.6 ms → 153.0 ms** (**2.13× faster**, −53.2%); Kotlin `relayout-200` **25.2 ms → 22.3 ms** (**1.13× faster**, beating Node `--jitless` `25.3 ms` by 12%).
- **Swift compute & JSON (`-Osize -wmo -lto=llvm-full` vs Node `--jitless`, iOS reference):** `class-methods` **0.80 ms vs 80.3 ms** (**100× faster**; **7.0× faster** than Node JIT), `nbody` **9.65 ms vs 120 ms** (**12.4× faster**; **1.06×** vs Node JIT), `class-alloc` **8.90 ms vs 39.8 ms** (**4.5× faster**), `object-literal` **10.2 ms vs 42.1 ms** (**4.1× faster**), `num-sort` **60.4 ms vs 243 ms** (**4.0× faster**; **2.9× faster** than Node JIT), `virtual-calls` **6.80 ms vs 20.0 ms** (**2.9× faster**), `matmul` **40.4 ms vs 48.5 ms** (**1.20× faster**), and `json-stringify` (`JSJSONFastSerializable` + UTF-8 buffer) **24.8 ms → 4.41 ms** (**5.6× faster**).
- **Kotlin compute, collections & JSON (JVM C2 vs Node JIT):** `class-methods` **0.80 ms vs 5.64 ms** (**7.1× faster**), `nbody` **2.70 ms vs 9.20 ms** (**3.4× faster**), `map-number` **3.33 ms vs 7.30 ms** (**2.19× faster**), `obj-map-filter-reduce` **1.18 ms vs 2.25 ms** (**1.91× faster**), `set-number` **2.84 ms vs 4.24 ms** (**1.49× faster**), `map-string` **2.55 ms vs 3.60 ms** (**1.41× faster**), `closures` **4.63 ms vs 6.27 ms** (**1.35× faster**), `obj-sort` **36.7 ms vs 40.8 ms** (**1.11× faster**), and `json-stringify` (`JSJSONFastSerializable`) **11.1 ms → 2.27 ms** (**4.9× faster**, `1.26×` vs Node JIT).

**Where compiled wins today:** dropping the JavaScript engine cuts package size dramatically (**2.5 MB vs 94.5 MB** universal Android APK; **29.9 MB vs 55.9 MB** iOS `.app`), cuts memory roughly in half on iOS and by **61%** under load on Android (80 MB flat vs 205 MB), speeds up cold launch on both platforms, and — because iOS forbids JIT — runs the full iOS compute suite **1.5× faster overall** (up to **99×–103× faster** on typed class methods and **13×–16× faster** on `nbody`, with **0.00%** list jank). On Android, UI benchmarks (`list-open`, `views-500-to-frame`, `nav-round-trip`) are at parity or faster, and recent runtime fast paths (specialized `JSMap`/`JSSet`, dense `JSArray`, unboxed `DoubleArray`, and `JSJSONFastSerializable`) put Kotlin ahead of or near V8 JIT across compute, collection, and `JSON.stringify` workloads.

**Where V8 is still faster (active optimization targets):**
- **iOS dynamic CSS-property reads:** building 500 views and 200-row relayouts (already cut by ~50% via per-class `jsClassShape`, fast symbol slots in `JSObject`, cached `JSHolding.setter`, and 32-slot `jsRecentShapes`) still pay dynamic expando lookups where V8 uses inline caches. Generating typed slots for core's CSS properties is the next targeted optimization.
- **JIT-heavy string scanning, async & numeric pipelines:** V8 TurboFan JIT still leads on tight string-scanning (`string-scan-*`), `async-await` microbenchmarks, and `num-map-filter-reduce`, and the simulator/emulator A/B table above precedes the latest Kotlin `DoubleArray`, specialized `JSMap`/`JSSet`, and `JSJSONFastSerializable` fast paths.
- **`JSON.parse` (and Swift `JSON.stringify`):** V8's C++ JSON engine is currently ~2.2× faster than Kotlin on `json-parse` and ~2.3×–5.3× faster than Swift (`json-stringify`/`json-parse`), while Kotlin `json-stringify` has narrowed to `1.26×` of V8 JIT.

## Correctness, Node Parity & ECMA-262 (test262) Coverage

The compiler is continuously verified against **Node.js (V8) as the semantic oracle** across typed TypeScript programs, JavaScript edge cases (`wtfjs`), and the official `tc39/test262` conformance suite:

### 1. Differential Node Parity (Typed TypeScript — 1,103 Cases)

Every case runs under Node.js and as a compiled native binary (Swift on macOS, Kotlin on JVM), comparing stdout, stderr, and exit status:

| Suite | Swift (iOS) | Kotlin (Android) |
| --- | ---: | ---: |
| **Runnable cases matching Node** | **1,049 / 1,053 (99.6%)** *(41 declared refusals, 4 known failures)* | **993 / 995 (99.8%)** *(38 declared refusals, 2 known failures)* |
| **wtfjs edge cases (61 applicable)** | **54 / 54 runnable match Node** *(0 failures, 7 refused)* | **54 / 54 runnable match Node** *(0 failures, 7 refused)* |
| **Real-world library corpus (6 suites)** | **6 / 6 pass** *(reactive streams, schema, store, binary, AST, Intl)* | **6 / 6 pass** *(same)* |
| **Worker & runtime concurrency** | **36 / 36 worker checks pass** | **40 / 40 worker checks pass** |
| **Shared-front decision parity** | **11,255,848** decisions across 48 cases — **0** answered differently *(PR CI gated)* | *(same)* |
| **Architecture & layering gates** | **343** modules, **0** cycles · **179 / 179** semantics tests · **85 / 85** expression-parser checks | *(same)* |
| **Verification mutation self-test** | **22 / 22** planted compiler, behavioral, layout, evidence & provenance defects detected (`ns compile verify selftest`) | *(same)* |

*(2 of Swift's 4 remaining known failures are inherent UTF-16 lone-surrogate limits of Swift `String`; full details in [tests/README.md](packages/compiler/tests/README.md#the-suite-today) and [WTFJS.md](packages/compiler/tests/diff/WTFJS.md).)*

### 2. ECMA-262 `tc39/test262` Native Conformance

`test262` is untyped JavaScript mechanically adapted to TypeScript modules (`18,817` selected tests, `3,657` rejected by TypeScript's own type checker and `~2,930–3,070` intentionally refused for out-of-scope constructs like `eval`, `Proxy`, `Reflect`, and `with`). Across accepted tests, **6,455 Swift (85.3% accepted)** and **6,681 Kotlin (86.8% accepted)** official ECMAScript conformance tests pass natively with no JavaScript engine (**0 crashes or timeouts** across both backends) — with standout accepted pass rates across core built-ins:

| test262 Area | Swift Accepted Pass Rate | Kotlin Accepted Pass Rate | Notes |
| --- | ---: | ---: | --- |
| **Date** | **97.4%** *(184 pass)* | **99.5%** *(189 pass)* | — |
| **Math** | **96.1%** *(148 pass)* | **96.8%** *(149 pass)* | — |
| **Destructuring** | **95.6%** *(197 pass)* | **95.4%** *(208 pass)* | — |
| **JSON** | **92.4%** *(73 pass)* | **95.0%** *(76 pass)* | 0 compile errors on both |
| **Set** | **93.4%** *(57 pass)* | **93.4%** *(57 pass)* | 0 wrong outputs on Kotlin |
| **BigInt** | **93.3%** *(28 pass)* | **93.3%** *(28 pass)* | 0 wrong outputs on both |
| **RegExp** | **93.5%** *(244 pass)* | **92.2%** *(247 pass)* | — |
| **Array** | **91.6%** *(1,168 pass)* | **91.5%** *(1,194 pass)* | — |
| **String** | **90.2%** *(304 pass)* | **91.2%** *(309 pass)* | — |
| **Exceptions** | **90.5%** *(133 pass)* | **90.3%** *(139 pass)* | — |
| **Global functions** | **89.1%** *(229 pass)* | **94.9%** *(244 pass)* | — |
| **Number** | **88.2%** *(157 pass)* | **92.4%** *(158 pass)* | 0 compile errors on both |
| **Map** | **87.2%** *(41 pass)* | **89.4%** *(42 pass)* | — |
| **Async functions** | **88.0%** *(1,132 pass)* | **89.4%** *(1,168 pass)* | — |
| **Object** | **86.1%** *(322 pass)* | **86.9%** *(326 pass)* | — |
| **Typed arrays & buffers** | **81.9%** *(894 pass)* | **84.2%** *(909 pass)* | — |
| **Iterators & generators** | **82.4%** *(588 pass)* | **85.2%** *(628 pass)* | — |
| **Weak references** | **89.4%** *(42 pass)* | **89.4%** *(42 pass)* | 0 wrong outputs on both |

See the full per-area report and reproduction instructions in [packages/compiler/tests/test262/README.md](packages/compiler/tests/test262/README.md#results).

## Documentation

| Document | Contents |
| --- | --- |
| [CLI.md](packages/compiler/docs/CLI.md) | `ns compile` commands, `nativescript.config.ts` options, and environment variables |
| [LIMITS.md](packages/compiler/docs/LIMITS.md) | Refusal catalog (limits, intentional exclusions, gaps) and Swift/Kotlin platform differences |
| [PACKAGE-TYPES.md](packages/compiler/docs/PACKAGE-TYPES.md) | How npm packages, native plugins, patches, and binding packages compile |
| [ARCHITECTURE.md](packages/compiler/docs/ARCHITECTURE.md) | Shared semantic front, Swift/Kotlin backends, and comparison with related AOT compilers |
| [KIT.md](packages/compiler/docs/KIT.md) | `NativeScriptKit` runtime & compiled `@nativescript/core` kit structure |
| [REFERENCE.md](packages/compiler/docs/REFERENCE.md) | Source lines, stack traces, and low-level compiler details |
| [RELEASING.md](docs/RELEASING.md) | Release workflow, kit snapshots, and local E2E verification |

## Local Development

```sh
npm install
npm run typecheck
npm run test:compiler
```

### Generating Swift & Kotlin Kits from `@nativescript/core`

Point `NS_CORE_REPO` at a built checkout of `NativeScript/NativeScript`:

```sh
NS_CORE_REPO=/path/to/NativeScript npm run kit
NS_CORE_REPO=/path/to/NativeScript npm run kit:android
```

To generate from the same core as a release's `core_ref`, run `npm run core:snapshot -- <ref>`, which prints the `NS_CORE_REPO=…` commands to use. See [docs/RELEASING.md](docs/RELEASING.md#generating-kits-locally-to-match-a-release).

### Releasing

See [docs/RELEASING.md](docs/RELEASING.md) for how to publish with `publish.yml` and for the local e2e gate (`npm run e2e:local`) that must pass before the `latest` dist-tag moves.
