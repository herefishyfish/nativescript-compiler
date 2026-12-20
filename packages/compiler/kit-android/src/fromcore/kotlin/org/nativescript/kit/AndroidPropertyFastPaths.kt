package org.nativescript.kit

import android.graphics.Rect
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.annotation.UiThread
import org.nativescript.widgets.CommonLayoutParams

/**
 * Fast paths for core view attach, property propagation, native setter flushing, and style-scope inheritance:
 * - Zero-reflection ViewBase._setupUI with per-class Rect padding cache (zero JSObject view-tag expando allocations)
 * - Batched single-setLayoutParams flush for PercentLength & alignment properties in applyAll/PendingNativeSetters
 * - O(N) ViewBase._inheritStyleScope (eliminates quadratic descendant walks)
 * - O(1) short-circuit propagateInheritableProperties and propagateInheritableCssProperties
 */
@UiThread
object AndroidPropertyFastPaths {
    private val EMPTY_ARGS: Array<Any?> = emptyArray()
    private val NULL_DEFAULT = Any()

    // Per-ViewBase-class default native padding Rect cache (replaces per-instance JSObject expando tag on Android View).
    private val defaultPaddingsByClass = HashMap<Class<*>, Rect>(32)

    // Per-(ViewBase class, getDefault symbol key) cache for class-constant Android native defaults
    // (color ColorStateList, fontSize {nativeSize} JSObject, fontInternal Typeface).
    private val classDefaultValues = HashMap<Class<*>, HashMap<String, Any>>(16)

    // Lazily resolved symbol keys for batched LayoutParams & hot View/TextBase native dispatch
    // (no concrete widget subclass references so R8 stays lean).
    private var keysInitialized = false
    private var widthKey: String? = null
    private var heightKey: String? = null
    private var maxWidthKey: String? = null
    private var maxHeightKey: String? = null
    private var marginTopKey: String? = null
    private var marginRightKey: String? = null
    private var marginBottomKey: String? = null
    private var marginLeftKey: String? = null
    private var hAlignKey: String? = null
    private var vAlignKey: String? = null
    private var bgInternalKey: String? = null
    private var paddingInternalKey: String? = null
    private var colorKey: String? = null
    private var fontSizeKey: String? = null
    private var fontInternalKey: String? = null
    private var rowKey: String? = null
    private var colKey: String? = null
    private var rowSpanKey: String? = null
    private var colSpanKey: String? = null

    private fun ensureKeys() {
        if (keysInitialized) return
        val sp = Core_ui_styling_style_properties
        widthKey = sp.widthProperty.key?.key
        heightKey = sp.heightProperty.key?.key
        maxWidthKey = sp.maxWidthProperty.key?.key
        maxHeightKey = sp.maxHeightProperty.key?.key
        marginTopKey = sp.marginTopProperty.key?.key
        marginRightKey = sp.marginRightProperty.key?.key
        marginBottomKey = sp.marginBottomProperty.key?.key
        marginLeftKey = sp.marginLeftProperty.key?.key
        hAlignKey = sp.horizontalAlignmentProperty.key?.key
        vAlignKey = sp.verticalAlignmentProperty.key?.key
        bgInternalKey = sp.backgroundInternalProperty.key?.key
        paddingInternalKey = sp.paddingInternalProperty.key?.key
        colorKey = sp.colorProperty.key?.key
        fontSizeKey = sp.fontSizeProperty.key?.key
        fontInternalKey = sp.fontInternalProperty.key?.key
        try {
            val gl = Core_ui_layouts_grid_layout_grid_layout_common
            rowKey = gl.rowProperty.key?.key
            colKey = gl.columnProperty.key?.key
            rowSpanKey = gl.rowSpanProperty.key?.key
            colSpanKey = gl.columnSpanProperty.key?.key
        } catch (_: UninitializedPropertyAccessException) {
            // GridLayout module not initialized in this app.
        }
        keysInitialized = true
    }

    private fun cachedClassDefault(view: ViewBase, getDefKey: String): Any? {
        val cls = view.javaClass
        val map = classDefaultValues[cls] ?: HashMap<String, Any>(8).also { classDefaultValues[cls] = it }
        val existing = map[getDefKey]
        if (existing != null) return if (existing === NULL_DEFAULT) null else existing
        val computed = invokeSymbol0(view, getDefKey)
        map[getDefKey] = computed ?: NULL_DEFAULT
        return computed
    }

    private fun flushDeferredPadding(view: ViewBase, nativeAndroidView: android.view.View) {
        val l = (view.effectivePaddingLeft + (view.effectiveBorderLeftWidth ?: 0.0)).toLong().toInt()
        val t = (view.effectivePaddingTop + (view.effectiveBorderTopWidth ?: 0.0)).toLong().toInt()
        val r = (view.effectivePaddingRight + (view.effectiveBorderRightWidth ?: 0.0)).toLong().toInt()
        val b = (view.effectivePaddingBottom + (view.effectiveBorderBottomWidth ?: 0.0)).toLong().toInt()
        if (nativeAndroidView.paddingLeft != l || nativeAndroidView.paddingTop != t ||
            nativeAndroidView.paddingRight != r || nativeAndroidView.paddingBottom != b
        ) {
            nativeAndroidView.setPadding(l, t, r, b)
        }
    }

    private fun tryFastDirectStyleSetter(
        view: ViewBase,
        style: Style,
        nativeAndroidView: android.view.View,
        symKey: String,
        setNativeKey: String,
        getDefault: JSSymbol?,
        defaultValueKey: JSSymbol?,
        value: Any?,
        isBgOrText: Boolean,
    ): Int {
        // Returns: 0 = not handled, 1 = handled (normal), 2 = handled backgroundInternal (also applied padding), 3 = deferred paddingInternal
        if (symKey == bgInternalKey && (view is LayoutBase || view is TextBase) && value is Background) {
            if (defaultValueKey != null && !jsHasSym(style, defaultValueKey)) {
                val defVal = if (nativeAndroidView.background == null) null
                else if (getDefault != null && !hasInstanceSymbolOverride(view, getDefault.key)) cachedClassDefault(view, getDefault.key)
                else if (getDefault != null && hasSymbolHandler(view, getDefault.key)) invokeSymbol0(view, getDefault.key)
                else null
                jsSetSym(style, defaultValueKey, defVal)
            }
            AndroidFastPaths.onBackgroundOrBorderPropertyChanged(view as View)
            return 2
        }
        if (symKey == paddingInternalKey) {
            if ((view is LayoutBase && nativeAndroidView is org.nativescript.widgets.LayoutBase) ||
                (view is TextBase && nativeAndroidView is TextView && view.javaClass.simpleName != "Button")
            ) {
                return 3
            }
        }
        if (isBgOrText && view is TextBase && nativeAndroidView is TextView) {
            when (symKey) {
                colorKey -> {
                    if (value is Color && view.formattedText == null) {
                        if (defaultValueKey != null && !jsHasSym(style, defaultValueKey) && getDefault != null) {
                            val defVal = if (!hasInstanceSymbolOverride(view, getDefault.key)) {
                                cachedClassDefault(view, getDefault.key)
                            } else {
                                invokeSymbol0(view, getDefault.key)
                            }
                            jsSetSym(style, defaultValueKey, defVal)
                        }
                        nativeAndroidView.setTextColor(value.android.toLong().toInt())
                        return 1
                    }
                }
                fontSizeKey -> {
                    if (value is Double && !value.isNaN()) {
                        if (defaultValueKey != null && !jsHasSym(style, defaultValueKey) && getDefault != null) {
                            val defVal = if (!hasInstanceSymbolOverride(view, getDefault.key)) {
                                cachedClassDefault(view, getDefault.key)
                            } else {
                                invokeSymbol0(view, getDefault.key)
                            }
                            jsSetSym(style, defaultValueKey, defVal)
                        }
                        nativeAndroidView.setTextSize(TypedValue.COMPLEX_UNIT_DIP, value.toFloat())
                        return 1
                    }
                }
                fontInternalKey -> {
                    if (value is Font__font_android && view.formattedText == null) {
                        if (defaultValueKey != null && !jsHasSym(style, defaultValueKey) && getDefault != null) {
                            val defVal = if (!hasInstanceSymbolOverride(view, getDefault.key)) {
                                cachedClassDefault(view, getDefault.key)
                            } else {
                                invokeSymbol0(view, getDefault.key)
                            }
                            jsSetSym(style, defaultValueKey, defVal)
                        }
                        val tf = value.getAndroidTypeface() as? android.graphics.Typeface
                        if (nativeAndroidView.typeface !== tf) {
                            nativeAndroidView.typeface = tf
                        }
                        return 1
                    }
                }
            }
        }
        return 0
    }

    private fun layoutRound(value: Double): Int {
        val res = Math.floor(value + 0.5)
        return when {
            res != 0.0 -> res.toLong().toInt()
            value == 0.0 -> 0
            value > 0.0 -> 1
            else -> -1
        }
    }

    private fun hasInstanceSymbolOverride(view: ViewBase, symKey: String): Boolean {
        val exp = view.jsExpando ?: return false
        return exp.hasSymbols && exp._storage?.containsKey(symKey) == true
    }

    private fun hasSymbolHandler(view: ViewBase, symKey: String): Boolean {
        if (view.jsHasDeclaredSymbol(symKey)) return true
        val exp = view.jsExpando
        if (exp != null && exp.hasSymbols && exp._storage?.containsKey(symKey) == true) return true
        if (JSPrototypes.hasSymbol(view.javaClass, symKey)) return true
        if (ViewMixinHooks.nativeSetterMethod(symKey) != null) return true
        return false
    }

    private fun invokeSymbol0(view: ViewBase, symKey: String): Any? {
        val r = view.jsInvoke(symKey, EMPTY_ARGS)
        if (r !== jsNoMethod) return jsBox(r)
        return jsCallMethod(view, symKey)
    }

    private fun invokeSymbol1(view: ViewBase, symKey: String, value: Any?) {
        val r = view.jsInvoke1(symKey, value)
        if (r !== jsNoMethod) return
        jsCallMethod(view, symKey, value)
    }

    /** Zero-reflection ViewBase._setupUI avoiding per-view JSObject defaultPaddings tags and closure allocations. */
    fun setupUI(view: ViewBase, context: Any?, atIndex: Double? = null, parentIsLoaded: Boolean? = null) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(view, jsPatchClass<ViewBase>(), "_setupUI")
            if (patch != null) {
                JSPatches.call(patch, view, context, atIndex, parentIsLoaded)
                return
            }
        }
        if (jsStrictEquals(view._context, context)) {
            if (jsTruthy(view.reusable)) {
                val p = view.parent
                if (!view._isRootView && p != null && !jsTruthy(view._isAddedToNativeVisualTree)) {
                    val nativeIndex = p._childIndexToNativeChildIndex(atIndex)
                    view._isAddedToNativeVisualTree = p._addViewToNativeVisualTree(view, nativeIndex)
                }
            }
            return
        } else if (jsTruthy(view._context)) {
            view._tearDownUI(true)
        }
        view._context = context
        var nativeView: Any? = view.nativeViewProtected
        if (!jsTruthy(nativeView)) {
            nativeView = view.createNativeView()
        }
        if (!jsStrictEquals(view._androidView, nativeView) || !jsTruthy(view.reusable)) {
            view._androidView = nativeView
            if (nativeView is android.view.View) {
                if (view._isPaddingRelative == null) {
                    view._isPaddingRelative = nativeView.isPaddingRelative
                }
                val cls = view.javaClass
                var rect = defaultPaddingsByClass[cls]
                if (rect == null) {
                    rect = Rect(
                        nativeView.paddingLeft,
                        nativeView.paddingTop,
                        nativeView.paddingRight,
                        nativeView.paddingBottom,
                    )
                    defaultPaddingsByClass[cls] = rect
                    val clsName = view.jsClassName ?: cls.simpleName
                    if (!Core_ui_core_view_base_index.DEFAULT_VIEW_PADDINGS.has(clsName)) {
                        Core_ui_core_view_base_index.DEFAULT_VIEW_PADDINGS.set(clsName, rect)
                    }
                }
                if (view is View) {
                    view._defaultPaddingTop = rect.top.toDouble()
                    view._defaultPaddingRight = rect.right.toDouble()
                    view._defaultPaddingBottom = rect.bottom.toDouble()
                    view._defaultPaddingLeft = rect.left.toDouble()
                } else {
                    view._setDefaultPaddings(rect)
                }
            } else if (jsTruthy(nativeView)) {
                val className = jsConvertedStringOrNull(jsGet(view.javaClass, "name")) ?: "undefined"
                if (view._isPaddingRelative == null) {
                    view._isPaddingRelative = jsConvertedBooleanOrNull(jsCallMethod(nativeView, "isPaddingRelative"))
                }
                var result = Core_ui_core_view_base_index.DEFAULT_VIEW_PADDINGS.get(className) ?: jsGet(nativeView, "defaultPaddings")
                if (result == null) {
                    val pad = org.nativescript.widgets.ViewHelper.getPadding(nativeView as? android.view.View) ?: JSNull
                    Core_ui_core_view_base_index.DEFAULT_VIEW_PADDINGS.set(className, pad)
                    result = pad
                }
                view._setDefaultPaddings(result)
            }
        }
        view.setNativeView_(nativeView)
        val parent = view.parent
        if (!view._isRootView && parent != null) {
            val nativeIndex = parent._childIndexToNativeChildIndex(atIndex)
            view._isAddedToNativeVisualTree = parent._addViewToNativeVisualTree(view, nativeIndex)
        }
        view._resumeNativeUpdates(SuspendType.UISetup)
        when (view) {
            is LayoutBase -> {
                val sub = view._subViews?.storage
                if (sub != null) {
                    for (i in 0 until sub.size) {
                        sub[i]._setupUI(context)
                    }
                }
            }
            is TextBase -> {
                val ft = view.formattedText
                if (ft != null) {
                    ft._setupUI(context)
                }
            }
            else -> {
                view.eachChild { child ->
                    child._setupUI(context)
                    true
                }
            }
        }
    }

    /** Linear O(N) style-scope inheritance: invalidates each view's own CssState once instead of calling _onCssStateChange (which walks descendants) at every level. */
    fun inheritStyleScope(view: ViewBase, styleScope: StyleScope?) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(view, jsPatchClass<ViewBase>(), "_inheritStyleScope")
            if (patch != null) {
                JSPatches.call(patch, view, styleScope)
                return
            }
        }
        if (view._isStyleScopeHost == true) return
        if (view._styleScope !== styleScope) {
            view._styleScope = styleScope
            view._cssState?.onChange()
            when (view) {
                is LayoutBase -> {
                    val sub = view._subViews?.storage
                    if (sub != null) {
                        for (i in 0 until sub.size) {
                            inheritStyleScope(sub[i], styleScope)
                        }
                    }
                }
                is TextBase -> {
                    val ft = view.formattedText
                    if (ft != null) inheritStyleScope(ft, styleScope)
                }
                else -> {
                    view.eachChild { child ->
                        inheritStyleScope(child, styleScope)
                        true
                    }
                }
            }
        }
    }

    /**
     * Mutates a batched LayoutParams directly for PercentLength properties (width, height, maxWidth,
     * maxHeight, marginTop/Right/Bottom/Left) matching ViewHelper.java + createNativePercentLengthProperty
     * identically, deferring setLayoutParams to a single call per flush.
     */
    private fun applyPercentLengthToLp(lp: ViewGroup.LayoutParams, kind: Int, length: Any?): Boolean {
        val autoVal = if (kind <= 3) -1 else 0
        var isPercent = false
        var px = autoVal
        var pct = 0f

        if (length == null || length === JSNull || length == "auto" || Core_ui_core_properties_property_shared.isCssWideKeyword(length)) {
            px = autoVal
        } else if (length is Double) {
            px = layoutRound(length * org.nativescript.kit.layout.getDisplayDensity())
        } else if (length is JSObject && length.plainOnly) {
            val st = length._storage
            val unit = st?.get("unit") as? String
            val rawVal = st?.get("value") as? Double
            when (unit) {
                "dip" -> px = layoutRound((rawVal ?: Double.NaN) * org.nativescript.kit.layout.getDisplayDensity())
                "px" -> px = layoutRound(rawVal ?: Double.NaN)
                "%" -> {
                    isPercent = true
                    pct = (rawVal ?: Double.NaN).toFloat()
                }
                else -> return false
            }
        } else {
            return false
        }

        when (kind) {
            0 -> if (isPercent) {
                if (lp is CommonLayoutParams) {
                    lp.widthPercent = pct
                    lp.width = if ((lp.gravity and Gravity.HORIZONTAL_GRAVITY_MASK) == Gravity.FILL_HORIZONTAL) {
                        ViewGroup.LayoutParams.MATCH_PARENT
                    } else {
                        ViewGroup.LayoutParams.WRAP_CONTENT
                    }
                }
            } else {
                lp.width = px
                if (lp is CommonLayoutParams) lp.widthPercent = -1f
            }
            1 -> if (isPercent) {
                if (lp is CommonLayoutParams) {
                    lp.heightPercent = pct
                    lp.height = if ((lp.gravity and Gravity.VERTICAL_GRAVITY_MASK) == Gravity.FILL_VERTICAL) {
                        ViewGroup.LayoutParams.MATCH_PARENT
                    } else {
                        ViewGroup.LayoutParams.WRAP_CONTENT
                    }
                }
            } else {
                lp.height = px
                if (lp is CommonLayoutParams) lp.heightPercent = -1f
            }
            2 -> if (lp is CommonLayoutParams) {
                if (isPercent) { lp.maxWidthPercent = pct; lp.maxWidth = -1 } else { lp.maxWidth = px; lp.maxWidthPercent = 0f }
            }
            3 -> if (lp is CommonLayoutParams) {
                if (isPercent) { lp.maxHeightPercent = pct; lp.maxHeight = -1 } else { lp.maxHeight = px; lp.maxHeightPercent = 0f }
            }
            4 -> if (isPercent) {
                if (lp is CommonLayoutParams) { lp.topMargin = 0; lp.topMarginPercent = pct }
            } else {
                if (lp is ViewGroup.MarginLayoutParams) lp.topMargin = px
                if (lp is CommonLayoutParams) lp.topMarginPercent = -1f
            }
            5 -> if (isPercent) {
                if (lp is CommonLayoutParams) { lp.rightMargin = 0; lp.rightMarginPercent = pct }
            } else {
                if (lp is ViewGroup.MarginLayoutParams) lp.rightMargin = px
                if (lp is CommonLayoutParams) lp.rightMarginPercent = -1f
            }
            6 -> if (isPercent) {
                if (lp is CommonLayoutParams) { lp.bottomMargin = 0; lp.bottomMarginPercent = pct }
            } else {
                if (lp is ViewGroup.MarginLayoutParams) lp.bottomMargin = px
                if (lp is CommonLayoutParams) lp.bottomMarginPercent = -1f
            }
            7 -> if (isPercent) {
                if (lp is CommonLayoutParams) { lp.leftMargin = 0; lp.leftMarginPercent = pct }
            } else {
                if (lp is ViewGroup.MarginLayoutParams) lp.leftMargin = px
                if (lp is CommonLayoutParams) lp.leftMarginPercent = -1f
            }
        }
        return true
    }

    private fun getHorizontalAlignmentFromLp(lp: ViewGroup.LayoutParams?): String {
        if (lp is FrameLayout.LayoutParams && Gravity.isHorizontal(lp.gravity)) {
            return when (lp.gravity and Gravity.HORIZONTAL_GRAVITY_MASK) {
                Gravity.LEFT -> "left"
                Gravity.CENTER -> "center"
                Gravity.RIGHT -> "right"
                Gravity.FILL_HORIZONTAL -> "stretch"
                else -> "stretch"
            }
        }
        return "stretch"
    }

    private fun getVerticalAlignmentFromLp(lp: ViewGroup.LayoutParams?): String {
        if (lp is FrameLayout.LayoutParams && Gravity.isHorizontal(lp.gravity)) {
            return when (lp.gravity and Gravity.VERTICAL_GRAVITY_MASK) {
                Gravity.TOP -> "top"
                Gravity.CENTER -> "center"
                Gravity.BOTTOM -> "bottom"
                Gravity.FILL_VERTICAL -> "stretch"
                else -> "stretch"
            }
        }
        return "stretch"
    }

    private fun applyHorizontalAlignmentToLp(view: View, lp: ViewGroup.LayoutParams, value: String?): Boolean {
        val vMask = Gravity.VERTICAL_GRAVITY_MASK
        val hBits: Int
        val negWeightVal: Float
        when (value) {
            "start" -> { hBits = if (view.direction == CoreTypes.LayoutDirection.rtl) Gravity.RIGHT else Gravity.LEFT; negWeightVal = -2f }
            "left" -> { hBits = Gravity.LEFT; negWeightVal = -2f }
            "center" -> { hBits = Gravity.CENTER_HORIZONTAL; negWeightVal = -2f }
            "right" -> { hBits = Gravity.RIGHT; negWeightVal = -2f }
            "end" -> { hBits = if (view.direction == CoreTypes.LayoutDirection.rtl) Gravity.LEFT else Gravity.RIGHT; negWeightVal = -2f }
            "stretch" -> { hBits = Gravity.FILL_HORIZONTAL; negWeightVal = -1f }
            else -> return true
        }
        return when (lp) {
            is FrameLayout.LayoutParams -> { lp.gravity = hBits or (lp.gravity and vMask); true }
            is LinearLayout.LayoutParams -> { lp.gravity = hBits or (lp.gravity and vMask); if (lp.weight < 0f) lp.weight = negWeightVal; true }
            else -> false
        }
    }

    private fun applyVerticalAlignmentToLp(lp: ViewGroup.LayoutParams, value: String?): Boolean {
        val hMask = Gravity.HORIZONTAL_GRAVITY_MASK
        val vBits: Int
        val negHeightVal: Int
        when (value) {
            "top" -> { vBits = Gravity.TOP; negHeightVal = -2 }
            "middle" -> { vBits = Gravity.CENTER_VERTICAL; negHeightVal = -2 }
            "bottom" -> { vBits = Gravity.BOTTOM; negHeightVal = -2 }
            "stretch" -> { vBits = Gravity.FILL_VERTICAL; negHeightVal = -1 }
            else -> return true
        }
        return when (lp) {
            is FrameLayout.LayoutParams -> { lp.gravity = vBits or (lp.gravity and hMask); if (lp.height < 0) lp.height = negHeightVal; true }
            is LinearLayout.LayoutParams -> { lp.gravity = vBits or (lp.gravity and hMask); if (lp.height < 0) lp.height = negHeightVal; true }
            else -> false
        }
    }

    private fun percentLengthKind(symKey: String): Int = when (symKey) {
        widthKey -> 0
        heightKey -> 1
        maxWidthKey -> 2
        maxHeightKey -> 3
        marginTopKey -> 4
        marginRightKey -> 5
        marginBottomKey -> 6
        marginLeftKey -> 7
        else -> -1
    }

    private fun gridLayoutPropKind(symKey: String): Int = when (symKey) {
        rowKey -> 0
        colKey -> 1
        rowSpanKey -> 2
        colSpanKey -> 3
        else -> -1
    }

    private fun applyGridLayoutPropToLp(lp: ViewGroup.LayoutParams, kind: Int, value: Any?): Boolean {
        if (lp !is CommonLayoutParams) return false
        val intVal = jsConvertedNumber(value).toLong().toInt()
        when (kind) {
            0 -> lp.row = intVal
            1 -> lp.column = intVal
            2 -> lp.rowSpan = intVal
            3 -> lp.columnSpan = intVal
            else -> return false
        }
        return true
    }

    /** Zero-closure, batched-LayoutParams flush of all set native properties on initial view setup. */
    fun applyAllNativeSetters(view: ViewBase?) {
        if (view == null) return
        ensureKeys()

        val nativeAndroidView = if (view is View && !JSPatches.any) view.nativeViewProtected as? android.view.View else null
        var lp: ViewGroup.LayoutParams? = null
        var lpDirty = false

        val viewExp = view.jsExpando
        if (viewExp != null && viewExp.hasSymbols) {
            val symMap = (Core_ui_core_properties_index.symbolPropertyMap as? JSObject)?._storage
            val st = viewExp._storage
            if (symMap != null && st != null) {
                val nk = viewExp.namedKeys
                val initialCount = nk.size
                for (i in 0 until initialCount) {
                    val symKey = nk[i]
                    if (!jsIsSymbolKey(symKey)) continue
                    val prop = symMap[symKey] as? Property ?: continue
                    val setNative = prop.setNative ?: continue
                    val setNativeKey = setNative.key

                    if (nativeAndroidView != null && !view.jsHasDeclaredSymbol(setNativeKey) && !hasInstanceSymbolOverride(view, setNativeKey)) {
                        val glKind = gridLayoutPropKind(symKey)
                        if (glKind >= 0) {
                            val targetLp = lp ?: (nativeAndroidView.layoutParams ?: CommonLayoutParams()).also { lp = it }
                            if (applyGridLayoutPropToLp(targetLp, glKind, st[symKey])) {
                                lpDirty = true
                                continue
                            }
                        }
                    }

                    if (lpDirty && lp != null && nativeAndroidView != null) {
                        nativeAndroidView.layoutParams = lp
                        lpDirty = false
                    }

                    if (!hasSymbolHandler(view, setNativeKey)) continue

                    val defaultKey = prop.defaultValueKey
                    if (defaultKey != null) {
                        val getDef = prop.getDefault
                        if (getDef != null && hasSymbolHandler(view, getDef.key)) {
                            val defKeyStr = defaultKey.key
                            if (!st.containsKey(defKeyStr)) {
                                jsSetSym(view, defaultKey, invokeSymbol0(view, getDef.key))
                            }
                        }
                    }
                    invokeSymbol1(view, setNativeKey, st[symKey])
                }
            }
        }

        val style = view.style
        val styleExp = style?.jsExpando
        if (style != null && styleExp != null && styleExp.hasSymbols) {
            val cssSymMap = (Core_ui_core_properties_index.cssSymbolPropertyMap as? JSObject)?._storage
            val st = styleExp._storage
            if (cssSymMap != null && st != null) {
                val nk = styleExp.namedKeys
                val initialCount = nk.size
                var paddingDirty = false
                var paddingAppliedByBg = false

                for (i in 0 until initialCount) {
                    val symKey = nk[i]
                    if (!jsIsSymbolKey(symKey)) continue
                    val rawProp = cssSymMap[symKey] ?: continue
                    val setNative: JSSymbol?
                    val getDefault: JSSymbol?
                    val defaultValueKey: JSSymbol?
                    val defaultValue: Any?
                    when (rawProp) {
                        is CssProperty -> {
                            setNative = rawProp.setNative
                            getDefault = rawProp.getDefault
                            defaultValueKey = rawProp.defaultValueKey
                            defaultValue = rawProp.defaultValue
                        }
                        is CssAnimationProperty -> {
                            setNative = rawProp.setNative
                            getDefault = rawProp.getDefault
                            defaultValueKey = rawProp.defaultValueKey
                            defaultValue = rawProp.defaultValue
                        }
                        else -> {
                            setNative = jsCast(jsGet(rawProp, "setNative"), JSSymbol::class.java)
                            getDefault = jsCast(jsGet(rawProp, "getDefault"), JSSymbol::class.java)
                            defaultValueKey = jsCast(jsGet(rawProp, "defaultValueKey"), JSSymbol::class.java)
                            defaultValue = jsGet(rawProp, "defaultValue")
                        }
                    }
                    if (setNative == null) continue
                    val setNativeKey = setNative.key

                    if (nativeAndroidView != null && !hasInstanceSymbolOverride(view, setNativeKey)) {
                        val plKind = percentLengthKind(symKey)
                        if (plKind >= 0) {
                            val targetLp = lp ?: (nativeAndroidView.layoutParams ?: CommonLayoutParams()).also { lp = it }
                            if (applyPercentLengthToLp(targetLp, plKind, st[symKey])) {
                                lpDirty = true
                                continue
                            }
                        } else if (symKey == hAlignKey) {
                            val targetLp = lp ?: (nativeAndroidView.layoutParams ?: CommonLayoutParams()).also { lp = it }
                            if (defaultValueKey != null && !st.containsKey(defaultValueKey.key)) {
                                val defAlign = getHorizontalAlignmentFromLp(lp ?: nativeAndroidView.layoutParams)
                                if (defAlign != defaultValue) jsSetSym(style, defaultValueKey, defAlign)
                            }
                            if (applyHorizontalAlignmentToLp(view as View, targetLp, st[symKey] as? String)) {
                                lpDirty = true
                                continue
                            }
                        } else if (symKey == vAlignKey) {
                            val targetLp = lp ?: (nativeAndroidView.layoutParams ?: CommonLayoutParams()).also { lp = it }
                            if (defaultValueKey != null && !st.containsKey(defaultValueKey.key)) {
                                val defAlign = getVerticalAlignmentFromLp(lp ?: nativeAndroidView.layoutParams)
                                if (defAlign != defaultValue) jsSetSym(style, defaultValueKey, defAlign)
                            }
                            if (applyVerticalAlignmentToLp(targetLp, st[symKey] as? String)) {
                                lpDirty = true
                                continue
                            }
                        } else {
                            val direct = tryFastDirectStyleSetter(
                                view, style, nativeAndroidView, symKey, setNativeKey, getDefault, defaultValueKey, st[symKey], true
                            )
                            if (direct == 1) continue
                            if (direct == 2) {
                                paddingAppliedByBg = true
                                continue
                            }
                            if (direct == 3) {
                                paddingDirty = true
                                continue
                            }
                        }
                    }

                    if (lpDirty && lp != null && nativeAndroidView != null) {
                        nativeAndroidView.layoutParams = lp
                        lpDirty = false
                    }

                    if (!hasSymbolHandler(view, setNativeKey)) continue

                    if (defaultValueKey != null && getDefault != null && hasSymbolHandler(view, getDefault.key) && !st.containsKey(defaultValueKey.key)) {
                        jsSetSym(style, defaultValueKey, invokeSymbol0(view, getDefault.key))
                    }
                    invokeSymbol1(view, setNativeKey, st[symKey])
                }

                if (paddingDirty && !paddingAppliedByBg && nativeAndroidView != null) {
                    flushDeferredPadding(view, nativeAndroidView)
                }
            }
        }
        if (lpDirty && lp != null && nativeAndroidView != null) {
            nativeAndroidView.layoutParams = lp
        }
    }

    /** Zero-closure, batched-LayoutParams/padding flush of incrementally suspended native property updates. */
    fun applyPendingNativeSetters(view: ViewBase?) {
        if (view == null) return
        val suspended = view._suspendedUpdates ?: return
        val obj = suspended._obj ?: return
        val st = obj._storage ?: return
        if (st.isEmpty()) return
        ensureKeys()

        val nk = obj.namedKeys
        val count = nk.size
        val style = view.style
        val nativeAndroidView = if (view is View && !JSPatches.any) view.nativeViewProtected as? android.view.View else null
        var lp: ViewGroup.LayoutParams? = null
        var lpDirty = false
        var paddingDirty = false
        var paddingAppliedByBg = false

        for (i in 0 until count) {
            val propertyName = nk[i]
            val rawProp = st[propertyName] ?: continue
            when (rawProp) {
                is CssProperty -> {
                    val setNative = rawProp.setNative ?: continue
                    val setNativeKey = setNative.key
                    val s = style ?: continue
                    val defKey = rawProp.defaultValueKey
                    val propKey = rawProp.key
                    val symKey = propKey?.key

                    if (nativeAndroidView != null && symKey != null && !hasInstanceSymbolOverride(view, setNativeKey)) {
                        val plKind = percentLengthKind(symKey)
                        if (plKind >= 0) {
                            val value = if (rawProp.isSet(s)) {
                                jsGetSym(s, propKey)
                            } else {
                                if (defKey != null && jsHasSym(s, defKey)) jsGetSym(s, defKey) else rawProp.defaultValue
                            }
                            val targetLp = lp ?: (nativeAndroidView.layoutParams ?: CommonLayoutParams()).also { lp = it }
                            if (applyPercentLengthToLp(targetLp, plKind, value)) {
                                lpDirty = true
                                continue
                            }
                        } else if (symKey == hAlignKey) {
                            val isSetNow = rawProp.isSet(s)
                            val targetLp = lp ?: (nativeAndroidView.layoutParams ?: CommonLayoutParams()).also { lp = it }
                            val value = if (isSetNow) {
                                if (defKey != null && !jsHasSym(s, defKey)) {
                                    val defAlign = getHorizontalAlignmentFromLp(lp ?: nativeAndroidView.layoutParams)
                                    if (defAlign != rawProp.defaultValue) jsSetSym(s, defKey, defAlign)
                                }
                                jsGetSym(s, propKey)
                            } else {
                                if (defKey != null && jsHasSym(s, defKey)) jsGetSym(s, defKey) else rawProp.defaultValue
                            }
                            if (applyHorizontalAlignmentToLp(view as View, targetLp, value as? String)) {
                                lpDirty = true
                                continue
                            }
                        } else if (symKey == vAlignKey) {
                            val isSetNow = rawProp.isSet(s)
                            val targetLp = lp ?: (nativeAndroidView.layoutParams ?: CommonLayoutParams()).also { lp = it }
                            val value = if (isSetNow) {
                                if (defKey != null && !jsHasSym(s, defKey)) {
                                    val defAlign = getVerticalAlignmentFromLp(lp ?: nativeAndroidView.layoutParams)
                                    if (defAlign != rawProp.defaultValue) jsSetSym(s, defKey, defAlign)
                                }
                                jsGetSym(s, propKey)
                            } else {
                                if (defKey != null && jsHasSym(s, defKey)) jsGetSym(s, defKey) else rawProp.defaultValue
                            }
                            if (applyVerticalAlignmentToLp(targetLp, value as? String)) {
                                lpDirty = true
                                continue
                            }
                        } else if (rawProp.isSet(s)) {
                            val value = jsGetSym(s, propKey)
                            val direct = tryFastDirectStyleSetter(
                                view, s, nativeAndroidView, symKey, setNativeKey, rawProp.getDefault, defKey, value, true
                            )
                            if (direct == 1) continue
                            if (direct == 2) {
                                paddingAppliedByBg = true
                                continue
                            }
                            if (direct == 3) {
                                paddingDirty = true
                                continue
                            }
                        }
                    }

                    if (lpDirty && lp != null && nativeAndroidView != null) {
                        nativeAndroidView.layoutParams = lp
                        lpDirty = false
                    }
                    if (!hasSymbolHandler(view, setNativeKey)) continue
                    val value: Any?
                    if (rawProp.isSet(s)) {
                        val getDef = rawProp.getDefault
                        if (defKey != null && getDef != null && hasSymbolHandler(view, getDef.key) && !jsHasSym(s, defKey)) {
                            jsSetSym(s, defKey, invokeSymbol0(view, getDef.key))
                        }
                        value = if (propKey != null) jsGetSym(s, propKey) else jsGet(s, propertyName)
                    } else {
                        value = if (defKey != null && jsHasSym(s, defKey)) jsGetSym(s, defKey) else rawProp.defaultValue
                    }
                    invokeSymbol1(view, setNativeKey, value)
                }
                is CssAnimationProperty -> {
                    val setNative = rawProp.setNative ?: continue
                    val setNativeKey = setNative.key
                    val s = style ?: continue
                    val defKey = rawProp.defaultValueKey
                    val propKey = rawProp.key
                    val symKey = propKey?.key

                    if (nativeAndroidView != null && symKey != null && !hasInstanceSymbolOverride(view, setNativeKey)) {
                        val plKind = percentLengthKind(symKey)
                        if (plKind >= 0) {
                            val value = if (rawProp.isSet(s)) {
                                jsGetSym(s, propKey)
                            } else {
                                if (defKey != null && jsHasSym(s, defKey)) jsGetSym(s, defKey) else rawProp.defaultValue
                            }
                            val targetLp = lp ?: (nativeAndroidView.layoutParams ?: CommonLayoutParams()).also { lp = it }
                            if (applyPercentLengthToLp(targetLp, plKind, value)) {
                                lpDirty = true
                                continue
                            }
                        }
                    }

                    if (lpDirty && lp != null && nativeAndroidView != null) {
                        nativeAndroidView.layoutParams = lp
                        lpDirty = false
                    }
                    if (!hasSymbolHandler(view, setNativeKey)) continue
                    val value: Any?
                    if (rawProp.isSet(s)) {
                        val getDef = rawProp.getDefault
                        if (defKey != null && getDef != null && hasSymbolHandler(view, getDef.key) && !jsHasSym(s, defKey)) {
                            jsSetSym(s, defKey, invokeSymbol0(view, getDef.key))
                        }
                        value = if (propKey != null) jsGetSym(s, propKey) else jsGet(s, propertyName)
                    } else {
                        value = if (defKey != null && jsHasSym(s, defKey)) jsGetSym(s, defKey) else rawProp.defaultValue
                    }
                    invokeSymbol1(view, setNativeKey, value)
                }
                is Property -> {
                    val setNative = rawProp.setNative ?: continue
                    val setNativeKey = setNative.key
                    val propKey = rawProp.key
                    val symKey = propKey?.key
                    if (nativeAndroidView != null && symKey != null && !view.jsHasDeclaredSymbol(setNativeKey) && !hasInstanceSymbolOverride(view, setNativeKey)) {
                        val glKind = gridLayoutPropKind(symKey)
                        if (glKind >= 0) {
                            val value = if (jsHasSym(view, propKey)) jsGetSym(view, propKey) else rawProp.defaultValue
                            val targetLp = lp ?: (nativeAndroidView.layoutParams ?: CommonLayoutParams()).also { lp = it }
                            if (applyGridLayoutPropToLp(targetLp, glKind, value)) {
                                lpDirty = true
                                continue
                            }
                        }
                    }
                    if (lpDirty && lp != null && nativeAndroidView != null) {
                        nativeAndroidView.layoutParams = lp
                        lpDirty = false
                    }
                    if (!hasSymbolHandler(view, setNativeKey)) continue
                    val defKey = rawProp.defaultValueKey
                    val value: Any?
                    if (propKey != null && jsHasSym(view, propKey)) {
                        val getDef = rawProp.getDefault
                        if (defKey != null && getDef != null && hasSymbolHandler(view, getDef.key) && !jsHasSym(view, defKey)) {
                            jsSetSym(view, defKey, invokeSymbol0(view, getDef.key))
                        }
                        value = jsGetSym(view, propKey)
                    } else {
                        value = if (defKey != null && jsHasSym(view, defKey)) jsGetSym(view, defKey) else rawProp.defaultValue
                    }
                    invokeSymbol1(view, setNativeKey, value)
                }
                else -> {
                    if (lpDirty && lp != null && nativeAndroidView != null) {
                        nativeAndroidView.layoutParams = lp
                        lpDirty = false
                    }
                    val setNative = jsCast(jsGet(rawProp, "setNative"), JSSymbol::class.java) ?: continue
                    if (!hasSymbolHandler(view, setNative.key)) continue
                    val getDef = jsCast(jsGet(rawProp, "getDefault"), JSSymbol::class.java)
                    val isStyleProp = jsConvertedBoolean(jsGet(rawProp, "isStyleProperty"))
                    val defKey = jsCast(jsGet(rawProp, "defaultValueKey"), JSSymbol::class.java)
                    val defaultVal = jsGet(rawProp, "defaultValue")
                    val target: JSExpando? = if (isStyleProp) style else view
                    val value: Any?
                    if (jsConvertedBooleanOrFalse(jsCallMethod(rawProp, "isSet", target))) {
                        if (target != null && defKey != null && getDef != null && hasSymbolHandler(view, getDef.key) && !jsHasSym(target, defKey)) {
                            jsSetSym(target, defKey, invokeSymbol0(view, getDef.key))
                        }
                        value = jsGet(target, propertyName)
                    } else {
                        value = if (target != null && defKey != null && jsHasSym(target, defKey)) jsGetSym(target, defKey) else defaultVal
                    }
                    invokeSymbol1(view, setNative.key, value)
                }
            }
        }

        if (paddingDirty && !paddingAppliedByBg && nativeAndroidView != null) {
            flushDeferredPadding(view, nativeAndroidView)
        }
        if (lpDirty && lp != null && nativeAndroidView != null) {
            nativeAndroidView.layoutParams = lp
        }
    }

    /** O(1) short-circuit propagation of inheritable view properties when parent has no symbols set. */
    fun propagateInheritableProperties(view: ViewBase?, child: ViewBase?) {
        if (view == null || child == null) return
        val parentExp = view.jsExpando
        if (parentExp == null || !parentExp.hasSymbols) return
        val parentSt = parentExp._storage ?: return
        if (parentSt.isEmpty()) return

        val props = Core_ui_core_properties_index.inheritableProperties.storage
        val childSt = child.jsExpando?._storage
        for (i in 0 until props.size) {
            val prop = props[i]
            val sourceKey = prop.sourceKey ?: continue
            val rawSrc = parentSt[sourceKey.key] ?: continue
            val valueSource = jsConvertedNumberOrZero(rawSrc)
            if (valueSource == ValueSource.Default) continue
            val childSrc = if (childSt != null) jsConvertedNumberOrZero(childSt[sourceKey.key] ?: ValueSource.Default) else ValueSource.Default
            if (childSrc <= ValueSource.Inherited) {
                val key = prop.key
                val value = if (key != null && parentSt.containsKey(key.key)) parentSt[key.key] else prop.defaultValue
                val fn = prop.setInheritedValue
                if (fn is JSMethod) {
                    fn.invoke1(child, value)
                } else {
                    jsCallMethod(fn, "call", child, value)
                }
            }
        }
    }

    /** O(1) short-circuit propagation of inheritable CSS properties when parent Style has no symbols set. */
    fun propagateInheritableCssProperties(parentStyle: Style?, childStyle: Style?) {
        if (parentStyle == null || childStyle == null) return
        val parentExp = parentStyle.jsExpando
        if (parentExp == null || !parentExp.hasSymbols) return
        val parentSt = parentExp._storage ?: return
        if (parentSt.isEmpty()) return

        val props = Core_ui_core_properties_index.inheritableCssProperties.storage
        val childSt = childStyle.jsExpando?._storage
        for (i in 0 until props.size) {
            val prop = props[i]
            val sourceKey = prop.sourceKey ?: continue
            val rawSrc = parentSt[sourceKey.key] ?: continue
            val valueSource = jsConvertedNumberOrZero(rawSrc)
            if (valueSource == ValueSource.Default) continue
            val childSrc = if (childSt != null) jsConvertedNumberOrZero(childSt[sourceKey.key] ?: ValueSource.Default) else ValueSource.Default
            if (childSrc <= ValueSource.Inherited) {
                val key = prop.key
                val value = if (key != null && parentSt.containsKey(key.key)) parentSt[key.key] else prop.defaultValue
                val fn = prop.setInheritedValue
                if (fn is JSMethod) {
                    fn.invoke1(childStyle, value)
                } else {
                    jsCallMethod(fn, "call", childStyle, value)
                }
            }
        }
    }
}
