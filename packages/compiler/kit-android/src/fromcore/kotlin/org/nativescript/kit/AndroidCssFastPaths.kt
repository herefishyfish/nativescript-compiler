package org.nativescript.kit

import androidx.annotation.UiThread
import java.util.WeakHashMap

/**
 * General CSS selector match and pre-parsed (CssProperty, value) plan cache for Android.
 *
 * Views sharing the same (StyleScope version, cssType, cssClasses, ancestor combinator chain)
 * without per-instance id/pseudo-class/CSS-variable/calc/animation dependencies reuse the matched
 * SelectorsMatch and pre-converted immutable property values (Color, Double, Boolean, Length/PercentLength),
 * skipping repeated selector matching, PropertyBag allocation, string parsing, and empty animation/changeMap work.
 */
@UiThread
object AndroidCssFastPaths {
    private val UNCONVERTED = Any()

    private class CssPlanEntry(
        val prop: String,
        val rawValue: Any?,
        val inStyle: Boolean,
        val styleSetter: ((Any?, Any?) -> Unit)?,
        val viewPropName: String?,
    ) {
        var convertedValue: Any? = UNCONVERTED
        val effectiveValue: Any?
            get() = if (convertedValue !== UNCONVERTED) convertedValue else rawValue
    }

    private class CssPlan(
        val match: SelectorsMatch,
        val entries: Array<CssPlanEntry>,
        val byProp: HashMap<String, CssPlanEntry>,
    ) {
        fun materializeRecord(): JSRecord<Any?> {
            val rec = JSRecord<Any?>()
            for (i in 0 until entries.size) {
                val e = entries[i]
                rec.obj.defineParsed(e.prop, e.rawValue)
            }
            return rec
        }
    }

    private val NOT_CACHEABLE = CssPlan(SelectorsMatch(), emptyArray(), HashMap(0))

    private data class CssPlanKey(
        val cssType: String,
        val classes: String,
        val ancestorSig: String,
    )

    private class ScopeCache(var version: Double) {
        val plans = HashMap<CssPlanKey, CssPlan>(32)
    }

    private val scopeCaches = WeakHashMap<StyleScope, ScopeCache>()
    private val appliedPlanOf = WeakHashMap<CssState, CssPlan>()
    private val camelCache = HashMap<String, String>(32)
    private val ancestorSb = StringBuilder(128)

    private fun camelCase(kebab: String): String {
        camelCache[kebab]?.let { return it }
        if (kebab.indexOf('-') < 0) {
            camelCache[kebab] = kebab
            return kebab
        }
        val sb = StringBuilder(kebab.length)
        var upper = false
        for (i in 0 until kebab.length) {
            val c = kebab[i]
            if (c == '-') {
                upper = true
            } else if (upper) {
                sb.append(c.uppercaseChar())
                upper = false
            } else {
                sb.append(c)
            }
        }
        val out = sb.toString()
        camelCache[kebab] = out
        return out
    }

    private fun isImmutableConverted(v: Any?): Boolean {
        if (v == null || v === JSNull) return false
        if (v is Color || v is Double || v is Boolean) return true
        if (v is JSObject && v.plainOnly) {
            val st = v._storage ?: return false
            if (st.size == 2 && st.containsKey("value") && st.containsKey("unit")) return true
        }
        return false
    }

    private fun viewIdFast(view: ViewBase): String {
        val sym = Core_ui_core_view_base_index.idProperty.key ?: return view.id
        val raw = jsGetSym(view, sym)
        return (raw as? String) ?: ""
    }

    private fun hasOnlyNormalPseudo(view: ViewBase): Boolean {
        val ps = view.cssPseudoClasses ?: return true
        val sz = ps.size
        if (sz == 0.0) return true
        if (sz == 1.0 && ps.has("normal")) return true
        return false
    }

    private fun ancestorSignature(view: ViewBase): String {
        val parent = view.parent ?: return ""
        val sb = ancestorSb
        sb.setLength(0)
        // Immediate parent verbatim (covers '>' child combinators as well as descendant combinators).
        sb.append(parent.cssType)
        val pCls = parent.cssClasses?.joinStringKeys(' ') ?: ""
        if (pCls.isNotEmpty()) {
            sb.append('.').append(pCls)
        }
        val pId = viewIdFast(parent)
        if (pId.isNotEmpty()) {
            sb.append('#').append(pId)
        }
        // Remaining ancestors in order; collapse runs of >2 identical unclassed, un-id'd ancestors.
        var anc = parent.parent
        var prevPlainType: String? = null
        var plainRun = 0
        while (anc != null) {
            val aType = anc.cssType
            val aCls = anc.cssClasses?.joinStringKeys(' ') ?: ""
            val aId = viewIdFast(anc)
            if (aCls.isEmpty() && aId.isEmpty()) {
                if (aType == prevPlainType) {
                    plainRun++
                    if (plainRun > 2) {
                        anc = anc.parent
                        continue
                    }
                } else {
                    prevPlainType = aType
                    plainRun = 1
                }
                sb.append(';').append(aType)
            } else {
                prevPlainType = null
                plainRun = 0
                sb.append(';').append(aType)
                if (aCls.isNotEmpty()) sb.append('.').append(aCls)
                if (aId.isNotEmpty()) sb.append('#').append(aId)
            }
            anc = anc.parent
        }
        return sb.toString()
    }

    private fun isEmptyChangeMap(changeMap: Any?): Boolean {
        if (changeMap == null || changeMap === JSNull) return true
        if (changeMap is JSMap<*, *>) return changeMap.size == 0.0
        return false
    }

    private fun materializeOldPlanIfAny(cssState: CssState) {
        val oldPlan = appliedPlanOf.remove(cssState)
        if (oldPlan != null && cssState._appliedPropertyValues == null) {
            cssState._appliedPropertyValues = oldPlan.materializeRecord()
        }
    }

    private fun runStandardOnLoaded(cssState: CssState) {
        materializeOldPlanIfAny(cssState)
        if (cssState._matchInvalid == true) {
            cssState.updateMatch()
        }
        cssState.subscribeForDynamicUpdates()
        cssState.updateDynamicState()
    }

    private fun runStandardOnChange(cssState: CssState, view: ViewBase) {
        materializeOldPlanIfAny(cssState)
        cssState.updateMatch()
        if (!Core_ui_styling_style_scope.changeMapsEqual(cssState._appliedChangeMap, cssState._match?.changeMap)) {
            cssState.unsubscribeFromDynamicUpdates()
            cssState.subscribeForDynamicUpdates()
        }
        cssState.updateDynamicState()
    }

    private fun buildPlan(scope: StyleScope, view: ViewBase, style: Style): CssPlan {
        val match: SelectorsMatch = scope.matchSelectors(view) ?: CssState.emptyMatch ?: SelectorsMatch()
        if (!isEmptyChangeMap(match.changeMap)) return NOT_CACHEABLE
        val selectors = match.selectors
        val selCount = selectors?.length?.toInt() ?: 0
        val animSym = Core_ui_styling_style_scope.animationsSymbol
        for (i in 0 until selCount) {
            val sel = selectors?.element(i.toDouble()) ?: continue
            if (sel.dynamic == true) return NOT_CACHEABLE
            val rs = sel.ruleset
            if (rs != null && jsGetSym(rs, animSym) != null) return NOT_CACHEABLE
        }

        if (selCount == 0) {
            return CssPlan(match, emptyArray(), HashMap(0))
        }

        val bag = jsRecord<Any?>(jsNew(style.PropertyBag))
        for (i in 0 until selCount) {
            val rs = selectors?.element(i.toDouble())?.ruleset ?: continue
            rs.expandLateShorthands()
            val decls = rs.declarations ?: continue
            val dCount = decls.length.toInt()
            for (j in 0 until dCount) {
                val d = decls.element(j.toDouble()) ?: continue
                val prop = jsConvertedStringOrNull(jsGet(d, "property")) ?: continue
                bag[prop] = jsGet(d, "value")
            }
        }

        val keys = bag.obj.keys
        if (keys.isEmpty()) {
            return CssPlan(match, emptyArray(), HashMap(0))
        }

        val entries = ArrayList<CssPlanEntry>(keys.size)
        val byProp = HashMap<String, CssPlanEntry>(keys.size * 2)
        for (i in 0 until keys.size) {
            val prop = keys[i]
            val value = bag[prop]
            if (Core_ui_core_properties_index._isCssPendingSubstitution(value)) return NOT_CACHEABLE
            if (Core_ui_core_properties_index.isCssVariable(prop)) return NOT_CACHEABLE
            if (value is String && (Core_ui_core_properties_index.isCssVariableExpression(value) || Core_ui_core_properties_index.isCssCalcExpression(value))) {
                return NOT_CACHEABLE
            }
            val inStyle = jsHasKey(style, prop)
            val setter = if (inStyle) JSPrototypes.setter(Style::class.java, "css:$prop") else null
            val viewProp = if (inStyle) null else camelCase(prop)
            val entry = CssPlanEntry(prop, value, inStyle, setter, viewProp)
            entries.add(entry)
            byProp[prop] = entry
        }

        return CssPlan(match, entries.toTypedArray(), byProp)
    }

    private fun applyEntry(view: ViewBase, style: Style, e: CssPlanEntry, captureConverted: Boolean): Boolean {
        return try {
            if (e.inStyle) {
                val setter = e.styleSetter
                if (setter != null) {
                    setter(style, e.effectiveValue)
                } else {
                    jsSet(style, "css:${e.prop}", e.effectiveValue)
                }
                if (captureConverted && e.convertedValue === UNCONVERTED && e.rawValue is String) {
                    val parsed = jsGet(style, e.prop)
                    if (isImmutableConverted(parsed)) {
                        e.convertedValue = parsed
                    }
                }
            } else {
                jsSet(view, e.viewPropName ?: camelCase(e.prop), e.rawValue)
            }
            true
        } catch (err: Throwable) {
            val ex = jsCaught(err)
            Trace.write(
                "Failed to apply property [${e.prop}] with value [${jsToStringThrowing(e.rawValue)}] to ${jsToStringThrowing(view)}. ${jsToStringThrowing(jsGet(ex, "stack"))}",
                Trace.categories.Error,
                Trace.messageType.error,
            )
            try {
                unsetEntry(view, style, e)
            } catch (_: Throwable) {}
            false
        }
    }

    private fun unsetEntry(view: ViewBase, style: Style, e: CssPlanEntry) {
        val unset = Core_ui_core_properties_property_shared.unsetValue
        if (e.inStyle) {
            val setter = e.styleSetter
            if (setter != null) setter(style, unset) else jsSet(style, "css:${e.prop}", unset)
        } else {
            jsSet(view, e.viewPropName ?: camelCase(e.prop), unset)
        }
    }

    private fun applyWithCache(cssState: CssState, view: ViewBase, isOnChange: Boolean) {
        val scope = view._styleScope
        val style = view.style
        if (scope == null || style == null || scope.hasAdjacentCombinatorSelectors || scope.hasSiblingCombinatorSelectors || viewIdFast(view).isNotEmpty() || !hasOnlyNormalPseudo(view) || style._localCssExpressions != null) {
            if (isOnChange) runStandardOnChange(cssState, view) else runStandardOnLoaded(cssState)
            return
        }

        if (!scope.isApplicationCssSelectorsLatestVersionApplied() || !scope.isLocalCssSelectorsLatestVersionApplied()) {
            scope.ensureSelectors()
        }
        val version = scope.getSelectorsVersion()
        var scopeCache = scopeCaches[scope]
        if (scopeCache == null) {
            scopeCache = ScopeCache(version)
            scopeCaches[scope] = scopeCache
        } else if (scopeCache.version != version) {
            scopeCache.plans.clear()
            scopeCache.version = version
        }

        val key = CssPlanKey(
            cssType = view.cssType,
            classes = view.cssClasses?.joinStringKeys(' ') ?: "",
            ancestorSig = ancestorSignature(view),
        )
        var plan = scopeCache.plans[key]
        val wasMiss = plan == null
        if (plan == null) {
            plan = buildPlan(scope, view, style)
            scopeCache.plans[key] = plan
        }
        if (plan === NOT_CACHEABLE) {
            if (isOnChange) runStandardOnChange(cssState, view) else runStandardOnLoaded(cssState)
            return
        }

        cssState._match = plan.match
        cssState._appliedSelectorsVersion = version
        cssState._matchInvalid = false
        if (cssState._appliedChangeMap != null && !isEmptyChangeMap(cssState._appliedChangeMap)) {
            cssState.unsubscribeFromDynamicUpdates()
        }
        cssState._appliedChangeMap = plan.match.changeMap

        val oldPlan = appliedPlanOf[cssState]
        val oldAppliedRecord = cssState._appliedPropertyValues
        val localVer = style._localValueVersion ?: 0.0
        val verifyApplied = localVer != cssState._appliedLocalValueVersion

        if (oldPlan === plan && oldAppliedRecord == null && !verifyApplied && cssState._playsKeyframeAnimations != true) {
            return
        }

        if (plan.entries.isEmpty() && oldPlan == null && oldAppliedRecord == null && cssState._playsKeyframeAnimations != true) {
            if ((style.scopedCssVariables?.size ?: 0.0) > 0.0) style.resetScopedCssVariables()
            appliedPlanOf[cssState] = plan
            cssState._appliedLocalValueVersion = localVer
            return
        }

        val canCaptureConverted = wasMiss && localVer == 0.0
        view._suspendNativeUpdates(SuspendType.Incremental)
        try {
            if (cssState._playsKeyframeAnimations == true) {
                cssState.stopKeyframeAnimations()
            }
            if ((style.scopedCssVariables?.size ?: 0.0) > 0.0) {
                style.resetScopedCssVariables()
            }
            if (oldPlan == null && oldAppliedRecord == null) {
                // Fresh initial mount: apply all entries in order.
                val entries = plan.entries
                for (i in 0 until entries.size) {
                    applyEntry(view, style, entries[i], canCaptureConverted)
                }
            } else if (oldPlan != null && oldAppliedRecord == null) {
                // Fast O(K) diff between cached oldPlan and cached newPlan.
                val oldEntries = oldPlan.entries
                for (i in 0 until oldEntries.size) {
                    val oe = oldEntries[i]
                    if (!plan.byProp.containsKey(oe.prop)) {
                        unsetEntry(view, style, oe)
                    }
                }
                val newEntries = plan.entries
                for (i in 0 until newEntries.size) {
                    val ne = newEntries[i]
                    val oe = oldPlan.byProp[ne.prop]
                    val unchanged = oe != null && jsStrictEquals(oe.rawValue, ne.rawValue) &&
                        (!verifyApplied || Core_ui_core_properties_index._isCssValueStillApplied(style, ne.prop, ne.rawValue))
                    if (!unchanged) {
                        applyEntry(view, style, ne, canCaptureConverted)
                    }
                }
            } else {
                // Transition from standard _appliedPropertyValues record into cached plan.
                val oldRec = oldAppliedRecord
                if (oldRec != null) {
                    val oldKeys = oldRec.obj.keys
                    val unset = Core_ui_core_properties_property_shared.unsetValue
                    for (i in 0 until oldKeys.size) {
                        val prop = oldKeys[i]
                        if (!plan.byProp.containsKey(prop)) {
                            if (jsHasKey(style, prop)) {
                                jsSet(style, "css:$prop", unset)
                            } else {
                                jsSet(view, camelCase(prop), unset)
                            }
                        }
                    }
                }
                val newEntries = plan.entries
                for (i in 0 until newEntries.size) {
                    val ne = newEntries[i]
                    val hadOld = oldRec != null && oldRec.has(ne.prop)
                    val unchanged = hadOld && jsStrictEquals(oldRec?.get(ne.prop), ne.rawValue) &&
                        (!verifyApplied || Core_ui_core_properties_index._isCssValueStillApplied(style, ne.prop, ne.rawValue))
                    if (!unchanged) {
                        applyEntry(view, style, ne, canCaptureConverted)
                    }
                }
                cssState._appliedPropertyValues = null
            }
            appliedPlanOf[cssState] = plan
            cssState._appliedLocalValueVersion = localVer
        } finally {
            view._resumeNativeUpdates(SuspendType.Incremental)
        }
    }

    fun onLoaded(cssState: CssState) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(cssState, jsPatchClass<CssState>(), "onLoaded")
            if (patch != null) {
                JSPatches.call(patch, cssState)
                return
            }
        }
        val view = cssState.viewRef?.get()
        if (view == null) {
            runStandardOnLoaded(cssState)
            return
        }
        applyWithCache(cssState, view, isOnChange = false)
    }

    fun onChange(cssState: CssState) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(cssState, jsPatchClass<CssState>(), "onChange")
            if (patch != null) {
                JSPatches.call(patch, cssState)
                return
            }
        }
        val view = cssState.viewRef?.get()
        if (view != null && view.isLoaded) {
            applyWithCache(cssState, view, isOnChange = true)
        } else {
            cssState._matchInvalid = true
        }
    }

    fun getAppliedPropertyValue(cssState: CssState, property: String?): Any? {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(cssState, jsPatchClass<CssState>(), "_getAppliedPropertyValue")
            if (patch != null) return JSPatches.call(patch, cssState, property)
        }
        val prop = property ?: "undefined"
        appliedPlanOf[cssState]?.let { plan ->
            return plan.byProp[prop]?.rawValue
        }
        return cssState._appliedPropertyValues?.get(prop)
    }

    fun playKeyframeAnimations(cssState: CssState, matchingSelectors: JSArray<SelectorCore>?) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(cssState, jsPatchClass<CssState>(), "playKeyframeAnimations")
            if (patch != null) {
                JSPatches.call(patch, cssState, matchingSelectors)
                return
            }
        }
        val list = matchingSelectors ?: return
        val len = list.length.toInt()
        if (len == 0) {
            cssState._playsKeyframeAnimations = false
            return
        }
        val animSym = Core_ui_styling_style_scope.animationsSymbol
        val animVarSym = Core_ui_styling_style_scope.animationVariablesSymbol
        val kfVarSym = Core_ui_styling_style_scope.keyframeVariablesSymbol
        var animations: ArrayList<KeyframeAnimation>? = null
        for (i in 0 until len) {
            val selector = list.element(i.toDouble()) ?: continue
            val ruleset = selector.ruleset ?: continue
            val rawAnims = jsGetSym(ruleset, animSym) ?: continue
            var ruleAnimations: JSArray<KeyframeAnimationInfo>? =
                jsArrayFrom(rawAnims) { jsCastCarried(it, KeyframeAnimationInfo::class.java) }
            if (jsGetSym(ruleset, animVarSym) != null) {
                ruleAnimations = cssState.resolveAnimationVariables(ruleset)
            }
            if (ruleAnimations != null) {
                val rLen = ruleAnimations.length.toInt()
                for (j in 0 until rLen) {
                    var info = ruleAnimations.element(j.toDouble()) ?: continue
                    if (jsGetSym(info, kfVarSym) != null) {
                        info = cssState.resolveKeyframeVariables(info) ?: continue
                    }
                    val anim = KeyframeAnimation.keyframeAnimationFromInfo(info)
                    if (anim != null) {
                        val out = animations ?: ArrayList<KeyframeAnimation>(2).also { animations = it }
                        out.add(anim)
                    }
                }
            }
        }
        val finalAnims = animations
        val hasAnims = finalAnims != null && finalAnims.isNotEmpty()
        cssState._playsKeyframeAnimations = hasAnims
        if (hasAnims && finalAnims != null) {
            val view = cssState.viewRef?.get()
            if (view == null) {
                Trace.write(
                    "KeyframeAnimations cannot play because \".viewRef\" is cleared",
                    Trace.categories.Animation,
                    Trace.messageType.warn,
                )
                return
            }
            for (i in 0 until finalAnims.size) {
                finalAnims[i].play(view as? View)
            }
            val jsArr = JSArray(finalAnims)
            jsFreeze(jsArr)
            cssState._appliedAnimations = jsArr
        }
    }
}
