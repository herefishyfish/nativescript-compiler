#!/usr/bin/env bash
# e2e-app.sh <ts|ng|vue|svelte|octane|solid|react> <ios|android> <work dir>
# Creates the template app with the nativescript CLI, installs the compiler under test, compiles it with
# `ns compile`, and writes `path` (the .app or .apk) and `id` (its bundle id) to $GITHUB_OUTPUT.
# Reads COMPILER, CORE and NS_CLI (npm versions or dist-tags). Bash 3.2 compatible (macOS runners).
set -euo pipefail

template=$1
platform=$2
work=$3
repo=$(cd "$(dirname "$0")/../.." && pwd)
adapter=""
case "$template" in
  ts)
    name=sample
    create_args=("--ts")
    ;;
  ng)
    name=sampleng
    create_args=("--ng")
    adapter="@nstudio/nativescript-compiler-angular"
    ;;
  vue)
    name=samplevue
    create_args=("--vue")
    adapter="@nstudio/nativescript-compiler-vue"
    ;;
  svelte)
    name=samplesvelte
    create_args=("--template" "@nativescript/template-blank-svelte")
    adapter="@nstudio/nativescript-compiler-svelte"
    ;;
  octane)
    name=sampleoctane
    create_args=("--ts")
    adapter="@nstudio/nativescript-compiler-octane"
    ;;
  solid)
    name=samplesolid
    create_args=("--template" "@nativescript/template-blank-solid-ts")
    adapter="@nstudio/nativescript-compiler-solid"
    ;;
  react)
    name=samplereact
    create_args=("--template" "@nativescript/template-blank-react")
    adapter="@nstudio/nativescript-compiler-react"
    ;;
  *) echo "unknown template '$template'" >&2; exit 2 ;;
esac
case "$platform" in ios | android) ;; *) echo "unknown platform '$platform'" >&2; exit 2 ;; esac
: "${COMPILER:?}" "${CORE:?}" "${NS_CLI:?}"

mkdir -p "$work"
cd "$work"
log="$work/$name-$platform.log"

npx --yes "nativescript@$NS_CLI" create "$name" "${create_args[@]}" --no-git > "$log" 2>&1 || { cat "$log"; exit 1; }
cd "$name"

# Drop template package.json overrides that pin @nativescript/core (or svelte 4) to older versions.
node -e "
const fs = require('fs');
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
if (pkg.overrides) {
  delete pkg.overrides['@nativescript/core'];
  if (process.argv[1] === 'svelte') delete pkg.overrides.svelte;
  if (Object.keys(pkg.overrides).length === 0) delete pkg.overrides;
}
if (process.argv[1] === 'svelte' && pkg.devDependencies) {
  delete pkg.devDependencies['svelte-loader'];
  delete pkg.devDependencies['svelte-preprocess'];
  delete pkg.devDependencies['@nativescript-community/svelte-native-preprocessor'];
}
fs.writeFileSync('package.json', JSON.stringify(pkg, null, 2) + '\n');
" "$template"

deps=("@nativescript/core@$CORE")
if [ -n "${PACKED_DIR:-}" ]; then
  compiler_tgz=$(ls -t "$PACKED_DIR"/nstudio-nativescript-compiler-[0-9]*.tgz 2>/dev/null | head -n 1)
  [ -n "$compiler_tgz" ] || { echo "no compiler tarball in $PACKED_DIR" >&2; exit 1; }
  dev=("nativescript@$NS_CLI" "$compiler_tgz")
  if [ -n "$adapter" ]; then
    adapter_slug=${adapter#@nstudio/nativescript-compiler-}
    adapter_tgz=$(ls -t "$PACKED_DIR"/nstudio-nativescript-compiler-"$adapter_slug"-[0-9]*.tgz 2>/dev/null | head -n 1)
    [ -n "$adapter_tgz" ] || { echo "no $adapter_slug adapter tarball in $PACKED_DIR" >&2; exit 1; }
    dev+=("$adapter_tgz")
  fi
else
  dev=("nativescript@$NS_CLI" "@nstudio/nativescript-compiler@$COMPILER")
  if [ -n "$adapter" ]; then dev+=("$adapter@$COMPILER"); fi
fi

if [ "$template" = svelte ]; then
  deps+=("@nativescript-community/svelte-native@rc")
  dev+=("svelte@^5.59.0")
  rm -f svelte.config.js
  cp "$repo/e2e/fixtures/svelte5/Home.svelte" app/components/Home.svelte
elif [ "$template" = octane ]; then
  deps+=("@nativescript-community/octane" "octane")
  rm -f app/app-root.xml app/main-page.xml app/main-page.ts app/main-view-model.ts
  cp "$repo/e2e/fixtures/octane/app/app.ts" app/app.ts
  cp "$repo/e2e/fixtures/octane/app/Home.tsx" app/Home.tsx
  cp "$repo/e2e/fixtures/octane/tsconfig.json" tsconfig.json
fi

npm_flags=(--no-audit --no-fund)
case "$template" in
  vue | svelte | octane | solid | react) npm_flags+=(--legacy-peer-deps) ;;
esac
npm install "${npm_flags[@]}" "${deps[@]}" >> "$log" 2>&1 || { tail -40 "$log"; exit 1; }
npm install "${npm_flags[@]}" -D "${dev[@]}" >> "$log" 2>&1 || { tail -40 "$log"; exit 1; }
{
  echo "installed:"
  node -e "
const pkgs = ['@nativescript/core', '@nstudio/nativescript-compiler', 'nativescript'];
if (process.argv[1]) pkgs.push(process.argv[1]);
console.log(pkgs.map(p => p + '@' + require(p + '/package.json').version).join(', '));
" "$adapter"
} | tee -a "$log"

id=$(node -e "const s=require('fs').readFileSync('nativescript.config.ts','utf8');const m=/id:\s*['\"]([^'\"]+)['\"]/.exec(s);if(!m)process.exit(1);console.log(m[1])")

ext_spec="${compiler_tgz:-@nstudio/nativescript-compiler@$COMPILER}"
npx ns extension install "$ext_spec" >> "$log" 2>&1 || { tail -80 "$log"; exit 1; }
npx ns compile "$platform" >> "$log" 2>&1 || { tail -80 "$log"; exit 1; }

if [ "$platform" = ios ]; then
  path="$PWD/platforms/compiled/ios/build/Build/Products/Release-iphonesimulator/$name.app"
else
  path="$PWD/platforms/compiled/android/build/outputs/apk/release/$name-release.apk"
fi
[ -e "$path" ] || { echo "no build at $path" >&2; tail -40 "$log"; exit 1; }
echo "built $path ($id)"
echo "path=$path" >> "$GITHUB_OUTPUT"
echo "id=$id" >> "$GITHUB_OUTPUT"
