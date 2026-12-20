import { resolve } from 'node:path';

/**
 * The core modules compiled into NativeScriptKit, the native code a native
 * release links instead of a JavaScript runtime. A view not listed here is not
 * in the kit: an app using it stops at the compiler's property guard.
 */
export const ios = {
	compile: [
		'abortcontroller/',
		'accessibility/',
		'application-settings/',
		'application/',
		'color/',
		'connectivity/',
		'core-types/',
		'css-mediaquery/',
		'css-value/',
		'css/CSS3Parser.ts',
		'css/CSSNativeScript.ts',
		'css/cascade-layer.ts',
		'css/parser.ts',
		'css/system-classes.ts',
		'data/observable-array/',
		'data/observable/',
		'data/virtual-array/',
		'fetch/',
		'file-system/',
		'fps-meter/',
		'globals/global-utils.ts',
		'http/',
		'image-asset/',
		'image-source/',
		'js-libs/easysax/',
		'matrix/',
		'module-name-resolver/',
		'media-query-list/',
		'native-window/',
		'platform/',
		'profiling/',
		'text/',
		'trace/',
		'ui/action-bar/',
		'ui/activity-indicator/',
		'ui/animation/',
		'ui/builder/',
		'ui/button/',
		'ui/content-view/',
		'ui/core/',
		'ui/date-picker/',
		'ui/dialogs/',
		'ui/editable-text-base/',
		'ui/embedding/',
		'ui/enums/',
		'ui/frame/',
		'ui/gestures/',
		'ui/html-view/',
		'ui/image-cache/',
		'ui/image/',
		'ui/label/',
		'ui/layouts/absolute-layout/',
		'ui/layouts/dock-layout/',
		'ui/layouts/flexbox-layout/',
		'ui/layouts/grid-layout/',
		'ui/layouts/index.ts',
		'ui/layouts/layout-base-common.ts',
		'ui/layouts/layout-base.ios.ts',
		'ui/layouts/liquid-glass/',
		'ui/layouts/liquid-glass-container/',
		'ui/layouts/root-layout/',
		'ui/layouts/stack-layout/',
		'ui/layouts/wrap-layout/',
		'ui/list-picker/',
		'ui/list-view/',
		'ui/page/',
		'ui/placeholder/',
		'ui/progress/',
		'ui/proxy-view-container/',
		'ui/repeater/',
		'ui/scroll-view/',
		'ui/search-bar/',
		'ui/segmented-bar/',
		'ui/slider/',
		'ui/split-view/',
		'ui/styling/',
		'ui/switch/',
		'ui/tab-view/',
		'ui/text-base/',
		'ui/text-field/',
		'ui/text-view/',
		'ui/time-picker/',
		'ui/transition/',
		'ui/utils.ios.ts',
		'ui/web-view/',
		'utils/',
		'xhr/',
		'xml/',
	],
	/**
	 * What the kit implements instead: a core file's function, an npm package's export
	 * (`npm:<package>`, `*` for the namespace), a moot module's export (`moot:<file>`), or a file of the app's (`~/package.json`),
	 * to the kit's Swift.
	 */
	counterparts: {
		'color/color-utils.ts': { argbFromColorMix: 'ColorMix.argbFromColorMix' },
		'ui/styling/style-scope.ts': { 'CssState.onUnloaded': 'CoreLifetimes.cssStateUnloaded' },
		'ui/core/view-base/index.ts': { 'ViewBase.initNativeView': 'CoreLifetimes.viewInitNativeView', 'ViewBase.disposeNativeView': 'CoreLifetimes.viewDisposeNativeView' },
		'application/application.ios.ts': {
			installSceneDelegateDefaults: 'ApplicationDelegateClass.installSceneDelegateDefaults',
			warnAboutDelegateClass: 'ApplicationDelegateClass.warnAboutDelegateClass',
			'iOSApplication.delegate': 'ApplicationDelegateClass.delegate',
			'iOSApplication.addDelegateHandler': 'ApplicationDelegateClass.addDelegateHandler',
		},
		'application/scene-delegate-bridge.ts': { getLegacyMethod: 'ApplicationDelegateClass.getLegacyMethod' },
		// acorn is JavaScript: binding expressions are parsed by the compiler's TypeScript parser, which gives acorn's ESTree.
		'ui/core/bindable/bindable-expressions.ts': { parseExpression: 'Core_ui_core_bindable_expression_parser.parseExpressionNode' },
		'connectivity/index.ios.ts': {
			_createReachability: 'CoreConnectivity.createReachability',
			_getReachabilityFlags: 'CoreConnectivity.reachabilityFlags',
			startMonitoring: 'CoreConnectivity.startMonitoring',
			stopMonitoring: 'CoreConnectivity.stopMonitoring',
		},
		'npm:@csstools/css-calc': { calc: 'CorePackages.calc' },
		'npm:emoji-regex': { '*': 'CorePackages.emojiRegex' },
		'moot:debugger/index.ts': { '*': 'CorePackages.debugger' },
		'~/package.json': { default: 'CorePackages.appConfig' },
	},
	/** Modules a compiled app has no use for (the debugger, the inspector): what core reads from them is untyped, and using it throws. */
	moot: ['debugger/', 'wgc/', 'inspector_modules'],
	/** Functions that give back what they are given and, as decorators, leave what they decorate as it is. */
	identities: ['profile', 'zonedCallback'],
	/**
	 * References the kit holds weakly, which JavaScript's collector frees as cycles and reference counting cannot:
	 * back references up the view tree, and closures over `this` an object keeps on itself and registers only on
	 * views it is owned by (a view's CSS state, its gesture observers).
	 */
	weak: {
		fields: ['ViewBase.parent', 'ViewBase._templateParent', 'ViewCommon._modalParent', 'GesturesObserverBase._target'],
		captures: ['CssState._onDynamicStateChangeHandler', 'GesturesObserver._onTargetLoaded', 'GesturesObserver._onTargetUnloaded'],
	},
	/** npm packages compiled with core from the TypeScript they publish (relative to the package; the first is its entry). */
	packages: {
		'css-what': ['src/index.ts', 'src/parse.ts', 'src/types.ts', 'src/stringify.ts'],
	},
	/** Compiler-owned TypeScript modules compiled as part of the kit (virtual core path → source file on disk). */
	extra: {
		'ui/core/bindable/expression-parser.ts': resolve(import.meta.dirname, 'sources/expression-parser.ts'),
	} as Record<string, string>,
};

/** fetch and XMLHttpRequest, which kit-android does not compile yet. */
const iosOnly = ['fetch/', 'xhr/'];

/**
 * The core modules compiled into kit-android, from their Android files (`*.android.ts`) and the
 * shared ones beside them. The kit's views are core's own: Android views and core's
 * `org.nativescript.widgets` layouts, as NativeScript runs them.
 */
export const android = {
	compile: ios.compile.filter((m) => !iosOnly.includes(m)).map((m) => (m === 'ui/layouts/layout-base.ios.ts' ? 'ui/layouts/layout-base.android.ts' : m === 'ui/utils.ios.ts' ? 'ui/utils.android.ts' : m)),
	/** As `ios.counterparts`, to the kit's Kotlin. */
	counterparts: {
		'color/color-utils.ts': { argbFromColorMix: 'ColorMix.argbFromColorMix' },
		'data/observable/index.ts': {
			'Observable._emit': 'AndroidLifecycleFastPaths.observableEmit',
			'Observable.hasListeners': 'AndroidLifecycleFastPaths.observableHasListeners',
		},
		'ui/core/view/view-common.ts': {
			'ViewCommon.onLoaded': 'AndroidLifecycleFastPaths.viewCommonOnLoaded',
		},
		'ui/core/view/index.android.ts': {
			'View.onBackgroundOrBorderPropertyChanged': 'AndroidFastPaths.onBackgroundOrBorderPropertyChanged',
			'View.onLoaded': 'AndroidLifecycleFastPaths.viewOnLoaded',
			'View.hasGestureObservers': 'AndroidLifecycleFastPaths.viewHasGestureObservers',
		},
		'ui/layouts/flexbox-layout/index.android.ts': {
			'FlexboxLayout.createNativeView': 'AndroidFastPaths.flexboxCreateNativeView',
			'FlexboxLayout._updateNativeLayoutParams': 'AndroidFastPaths.flexboxUpdateNativeLayoutParams',
		},
		'ui/layouts/grid-layout/index.android.ts': {
			'GridLayout.initNativeView': 'AndroidLifecycleFastPaths.gridLayoutInitNativeView',
			'GridLayout._onRowAdded': 'AndroidLifecycleFastPaths.gridLayoutOnRowAdded',
			'GridLayout._onColumnAdded': 'AndroidLifecycleFastPaths.gridLayoutOnColumnAdded',
			'GridLayout.addRows': 'AndroidLifecycleFastPaths.gridLayoutAddRows',
			'GridLayout.addColumns': 'AndroidLifecycleFastPaths.gridLayoutAddColumns',
		},
		'ui/core/view-base/index.ts': {
			'ViewBase._inheritStyleScope': 'AndroidPropertyFastPaths.inheritStyleScope',
			'ViewBase._setupUI': 'AndroidPropertyFastPaths.setupUI',
			'ViewBase.callLoaded': 'AndroidLifecycleFastPaths.viewBaseCallLoaded',
			'ViewBase.onLoaded': 'AndroidLifecycleFastPaths.viewBaseOnLoaded',
		},
		'ui/text-base/index.android.ts': {
			'TextBase._setNativeText': 'AndroidTextFastPaths.textBaseSetNativeText',
			'TextBase.[fontSizeProperty.setNative]': 'AndroidTextFastPaths.textBaseSetFontSize',
		},
		'ui/label/index.android.ts': {
			'Label.createNativeView': 'AndroidTextFastPaths.labelCreateNativeView',
			'Label.initNativeView': 'AndroidTextFastPaths.labelInitNativeView',
		},
		'ui/styling/font.android.ts': { createTypeface: 'AndroidTextFastPaths.fontCreateTypeface' },
		'ui/core/properties/index.ts': {
			applyAllNativeSetters: 'AndroidPropertyFastPaths.applyAllNativeSetters',
			applyPendingNativeSetters: 'AndroidPropertyFastPaths.applyPendingNativeSetters',
			propagateInheritableProperties: 'AndroidPropertyFastPaths.propagateInheritableProperties',
			propagateInheritableCssProperties: 'AndroidPropertyFastPaths.propagateInheritableCssProperties',
		},
		'ui/styling/style-scope.ts': {
			'CssState.onLoaded': 'AndroidCssFastPaths.onLoaded',
			'CssState.onChange': 'AndroidCssFastPaths.onChange',
			'CssState.playKeyframeAnimations': 'AndroidCssFastPaths.playKeyframeAnimations',
			'CssState._getAppliedPropertyValue': 'AndroidCssFastPaths.getAppliedPropertyValue',
		},
		'ui/core/bindable/bindable-expressions.ts': { parseExpression: 'Core_ui_core_bindable_expression_parser.parseExpressionNode' },
		'npm:@csstools/css-calc': { calc: 'CorePackages.calc' },
		'npm:emoji-regex': { '*': 'CorePackages.emojiRegex' },
	} as Record<string, Record<string, string>>,
	moot: [...ios.moot, ...iosOnly],
	identities: ios.identities,
	packages: ios.packages,
	extra: ios.extra,
};
