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

    private class ExpandedCssEntry(
        val propObj: Any,
        val cssName: String,
        val setter: ((Any?, Any?) -> Unit)?,
        val value: Any?,
    )

    private class BgLonghandWrite(
        val key: JSSymbol,
        val sourceKey: JSSymbol,
        val value: Any?,
    )

    private class CssPlanEntry(
        val prop: String,
        val rawValue: Any?,
        val inStyle: Boolean,
        val styleSetter: ((Any?, Any?) -> Unit)?,
        val viewPropName: String?,
        val expanded: Array<ExpandedCssEntry>?,
    ) {
        var convertedValue: Any? = UNCONVERTED
        val effectiveValue: Any?
            get() = if (convertedValue !== UNCONVERTED) convertedValue else rawValue
    }

    /**
     * Pre-computed Style expando + effective padding/border snapshot for fresh initial mounts
     * running under SuspendType.Loaded (before native setters flush). Replays all CSS declarations
     * into a single pre-sized JSObject expando with zero CssProperty closures, zero equality/parser
     * calls, zero getEffectivePaddingShorthand() string allocs, and zero Background/Font clones.
     */
    private class StyleSnapshot(
        val expKeys: Array<String>,
        val expVals: Array<Any?>,
        val finalLocalVer: Double,
        val hasEffPadT: Boolean,
        val effPadT: Double,
        val hasEffPadR: Boolean,
        val effPadR: Double,
        val hasEffPadB: Boolean,
        val effPadB: Double,
        val hasEffPadL: Boolean,
        val effPadL: Double,
        val hasEffBorderT: Boolean,
        val effBorderT: Double,
        val hasEffBorderR: Boolean,
        val effBorderR: Double,
        val hasEffBorderB: Boolean,
        val effBorderB: Double,
        val hasEffBorderL: Boolean,
        val effBorderL: Double,
        val writesFontInternal: Boolean,
        val writesBgInternal: Boolean,
    )

    private val NOT_SNAPSHOTABLE = StyleSnapshot(
        emptyArray(), emptyArray(), 0.0,
        false, 0.0, false, 0.0, false, 0.0, false, 0.0,
        false, 0.0, false, 0.0, false, 0.0, false, 0.0,
        false, false,
    )

    private class CssPlan(
        val match: SelectorsMatch,
        val entries: Array<CssPlanEntry>,
        val byProp: HashMap<String, CssPlanEntry>,
        val canCoalesceBg: Boolean,
        val allInStyle: Boolean,
    ) {
        var prebuiltBg: Background? = null
        var bgWrites: Array<BgLonghandWrite>? = null
        var nonBgEntries: Array<CssPlanEntry>? = null
        var hasBorderTopW = false
        var hasBorderRightW = false
        var hasBorderBottomW = false
        var hasBorderLeftW = false
        var styleSnapshot: StyleSnapshot? = null

        fun materializeRecord(): JSRecord<Any?> {
            val rec = JSRecord<Any?>()
            for (i in 0 until entries.size) {
                val e = entries[i]
                rec.obj.defineParsed(e.prop, e.rawValue)
            }
            return rec
        }
    }

    private val NOT_CACHEABLE = CssPlan(SelectorsMatch(), emptyArray(), HashMap(0), false, false)

    private fun isSnapshotSafeValue(v: Any?): Boolean {
        if (v == null || v === JSNull) return true
        if (v is Double || v is Boolean || v is String || v is Color || v is Background ||
            v is Font || v is LinearGradient
        ) return true
        if (v === Core_ui_core_properties_property_shared.unsetValue) return true
        if (v is JSObject && v.plainOnly) {
            val st = v._storage ?: return false
            if (st.size == 2 && st.containsKey("value") && st.containsKey("unit")) return true
        }
        return false
    }

    private fun captureStyleSnapshot(
        view: ViewBase,
        style: Style,
        preMap: HashMap<String, Any?>?,
    ): StyleSnapshot {
        val exp = style.jsExpando ?: return NOT_SNAPSHOTABLE
        val st = exp._storage ?: return NOT_SNAPSHOTABLE
        val nk = exp.namedKeys
        val n = nk.size
        if (n == 0) return NOT_SNAPSHOTABLE
        val outKeys = ArrayList<String>(n)
        val outVals = ArrayList<Any?>(n)
        val fontIntKey = Core_ui_styling_style_properties.fontInternalProperty.key?.key
        val bgIntKey = Core_ui_styling_style_properties.backgroundInternalProperty.key?.key
        var writesFontInternal = false
        var writesBgInternal = false
        for (i in 0 until n) {
            val k = nk[i]
            val v = st[k]
            if (preMap != null && preMap.containsKey(k) && preMap[k] === v) continue
            if (!isSnapshotSafeValue(v)) return NOT_SNAPSHOTABLE
            outKeys.add(k)
            outVals.add(v)
            if (k == fontIntKey) writesFontInternal = true
            if (k == bgIntKey) writesBgInternal = true
        }
        if (outKeys.isEmpty()) return NOT_SNAPSHOTABLE
        val effPadT = view._effectivePaddingTop
        val effPadR = view._effectivePaddingRight
        val effPadB = view._effectivePaddingBottom
        val effPadL = view._effectivePaddingLeft
        val effBorderT = view.effectiveBorderTopWidth
        val effBorderR = view.effectiveBorderRightWidth
        val effBorderB = view.effectiveBorderBottomWidth
        val effBorderL = view.effectiveBorderLeftWidth
        return StyleSnapshot(
            expKeys = outKeys.toTypedArray(),
            expVals = outVals.toArray(),
            finalLocalVer = style._localValueVersion ?: 0.0,
            hasEffPadT = effPadT != null, effPadT = effPadT ?: 0.0,
            hasEffPadR = effPadR != null, effPadR = effPadR ?: 0.0,
            hasEffPadB = effPadB != null, effPadB = effPadB ?: 0.0,
            hasEffPadL = effPadL != null, effPadL = effPadL ?: 0.0,
            hasEffBorderT = effBorderT != null, effBorderT = effBorderT ?: 0.0,
            hasEffBorderR = effBorderR != null, effBorderR = effBorderR ?: 0.0,
            hasEffBorderB = effBorderB != null, effBorderB = effBorderB ?: 0.0,
            hasEffBorderL = effBorderL != null, effBorderL = effBorderL ?: 0.0,
            writesFontInternal = writesFontInternal,
            writesBgInternal = writesBgInternal,
        )
    }

    private fun replayStyleSnapshot(view: ViewBase, style: Style, snap: StyleSnapshot) {
        val existing = style.jsExpando
        if (existing == null || existing._storage?.isEmpty() != false) {
            style.jsExpando = JSObject.fromSymbolSnapshot(snap.expKeys, snap.expVals)
        } else {
            JSObject.mergeSymbolSnapshot(existing, snap.expKeys, snap.expVals)
        }
        if (snap.finalLocalVer != 0.0) {
            style._localValueVersion = snap.finalLocalVer
        }
        if (snap.hasEffPadT) view._effectivePaddingTop = snap.effPadT
        if (snap.hasEffPadR) view._effectivePaddingRight = snap.effPadR
        if (snap.hasEffPadB) view._effectivePaddingBottom = snap.effPadB
        if (snap.hasEffPadL) view._effectivePaddingLeft = snap.effPadL
        if (snap.hasEffBorderT) view.effectiveBorderTopWidth = snap.effBorderT
        if (snap.hasEffBorderR) view.effectiveBorderRightWidth = snap.effBorderR
        if (snap.hasEffBorderB) view.effectiveBorderBottomWidth = snap.effBorderB
        if (snap.hasEffBorderL) view.effectiveBorderLeftWidth = snap.effBorderL
    }

    // Lazily populated set of the 12 pure border CssProperty instances (border-*-color/width/radius).
    private var borderPropsByObj: HashMap<CssProperty, Int>? = null
    private var borderPropsByCssName: HashMap<String, CssProperty>? = null

    private fun ensureBorderPropMaps() {
        if (borderPropsByObj != null) return
        val sp = Core_ui_styling_style_properties
        val byObj = HashMap<CssProperty, Int>(24)
        val byName = HashMap<String, CssProperty>(24)
        fun reg(p: CssProperty, flag: Int) {
            byObj[p] = flag
            p.cssLocalName?.let { byName[it] = p }
        }
        reg(sp.borderTopColorProperty, 0)
        reg(sp.borderRightColorProperty, 0)
        reg(sp.borderBottomColorProperty, 0)
        reg(sp.borderLeftColorProperty, 0)
        reg(sp.borderTopWidthProperty, 1)
        reg(sp.borderRightWidthProperty, 2)
        reg(sp.borderBottomWidthProperty, 4)
        reg(sp.borderLeftWidthProperty, 8)
        reg(sp.borderTopLeftRadiusProperty, 0)
        reg(sp.borderTopRightRadiusProperty, 0)
        reg(sp.borderBottomRightRadiusProperty, 0)
        reg(sp.borderBottomLeftRadiusProperty, 0)
        borderPropsByObj = byObj
        borderPropsByCssName = byName
    }

    private fun isOtherBackgroundProp(prop: String): Boolean = when (prop) {
        "background", "background-image", "background-repeat", "background-position",
        "background-size", "box-shadow", "clip-path", "corner-shape" -> true
        else -> false
    }

    private fun hasNoStyleListeners(style: Style): Boolean {
        val obs = style._observers ?: return true
        val st = obs._obj?._storage ?: return true
        return st.isEmpty()
    }

    private class CssPlanKey(
        var cssType: String,
        var classes: String,
        var ancestorMask: Int,
        var ancestorSig: String,
    ) {
        override fun equals(other: Any?): Boolean {
            if (this === other) return true
            if (other !is CssPlanKey) return false
            return ancestorMask == other.ancestorMask &&
                cssType == other.cssType &&
                classes == other.classes &&
                ancestorSig == other.ancestorSig
        }

        override fun hashCode(): Int {
            var h = cssType.hashCode()
            h = 31 * h + classes.hashCode()
            h = 31 * h + ancestorMask
            h = 31 * h + ancestorSig.hashCode()
            return h
        }
    }

    /**
     * Stylesheet-wide combinator dependency summary built once per StyleScope version.
     * Lets applyWithCache skip ancestor traversal completely for views whose type/classes
     * cannot match any combinator subject, and reduces single-level descendant class
     * combinators (e.g. `.theme .card-title`, `.restyled .tn`) to a zero-alloc Int bitmask.
     */
    private class CombinatorIndex {
        var hasCombinators = false
        var allViewsNeedAncestors = false
        var useFullAncestorSig = false
        val targetClasses = HashSet<String>(8)
        val targetTypes = HashSet<String>(4)
        val watchedClassBits = HashMap<String, Int>(8)
        private var nextBit = 0

        fun indexScope(scope: SelectorScope?) {
            if (scope == null) return
            indexBucketMap(scope.id)
            indexBucketMap(scope.`class`)
            indexBucketMap(scope.type)
            indexSelectorList(scope.universal)
            if (scope is StyleSheetSelectorScope) {
                val mq = scope.mediaQuerySelectorScopes?.storage
                if (mq != null) {
                    for (i in 0 until mq.size) {
                        indexScope(mq[i])
                    }
                }
            }
        }

        private fun indexBucketMap(rec: JSRecord<JSArray<SelectorCore>>?) {
            val st = rec?._obj?._storage ?: return
            for (v in st.values) {
                val list = v as? JSArray<*> ?: continue
                indexSelectorList(list)
            }
        }

        private fun indexSelectorList(list: JSArray<*>?) {
            val st = list?.storage ?: return
            for (i in 0 until st.size) {
                val sel = st[i] as? SelectorCore ?: continue
                when (sel) {
                    is ComplexSelector -> indexComplex(sel)
                    is FunctionalPseudoClassSelector -> {
                        hasCombinators = true
                        allViewsNeedAncestors = true
                        useFullAncestorSig = true
                    }
                    is SimpleSelectorSequence -> {
                        val sub = sel.selectors?.storage
                        if (sub != null) {
                            for (j in 0 until sub.size) {
                                if (sub[j] is FunctionalPseudoClassSelector) {
                                    hasCombinators = true
                                    allViewsNeedAncestors = true
                                    useFullAncestorSig = true
                                    break
                                }
                            }
                        }
                    }
                }
            }
        }

        private fun indexComplex(sel: ComplexSelector) {
            hasCombinators = true
            val parts = sel.selectors?.storage
            if (parts == null || parts.size < 2) {
                allViewsNeedAncestors = true
                useFullAncestorSig = true
                return
            }
            // Subject (rightmost selector): extract a sound necessary condition for matching.
            indexSubject(parts[parts.size - 1])
            // Ancestor chain: fast zero-alloc bitmask when depth==1, plain descendant combinator,
            // and single ClassSelector ancestor (with <= 30 distinct watched ancestor classes).
            if (useFullAncestorSig) return
            if (parts.size != 2) {
                useFullAncestorSig = true
                return
            }
            val anc = parts[0]
            val subj = parts[1]
            val ancComb = anc?.combinator
            val subjComb = subj?.combinator
            if ((ancComb != null && ancComb != Combinator.descendant) ||
                (subjComb != null && subjComb != Combinator.descendant)
            ) {
                useFullAncestorSig = true
                return
            }
            if (anc is ClassSelector) {
                val cls = anc.cssClass
                if (cls == null) {
                    useFullAncestorSig = true
                    return
                }
                if (!watchedClassBits.containsKey(cls)) {
                    if (nextBit >= 30) {
                        useFullAncestorSig = true
                        return
                    }
                    watchedClassBits[cls] = 1 shl nextBit
                    nextBit++
                }
            } else {
                useFullAncestorSig = true
            }
        }

        private fun indexSubject(subj: SimpleSelector?) {
            if (allViewsNeedAncestors) return
            when (subj) {
                is ClassSelector -> {
                    val cls = subj.cssClass
                    if (cls != null) targetClasses.add(cls) else allViewsNeedAncestors = true
                }
                is TypeSelector -> {
                    val t = subj.cssType
                    if (t != null) targetTypes.add(t) else allViewsNeedAncestors = true
                }
                is IdSelector -> {
                    // applyWithCache already bails when view.id is non-empty, so an IdSelector subject cannot match.
                }
                is SimpleSelectorSequence -> {
                    val sub = subj.selectors?.storage
                    if (sub == null) {
                        allViewsNeedAncestors = true
                        return
                    }
                    var foundClass: String? = null
                    var foundType: String? = null
                    var foundId = false
                    for (i in 0 until sub.size) {
                        val s = sub[i]
                        if (s is ClassSelector && s.cssClass != null) {
                            foundClass = s.cssClass
                            break
                        } else if (s is TypeSelector && s.cssType != null && foundType == null) {
                            foundType = s.cssType
                        } else if (s is IdSelector) {
                            foundId = true
                        }
                    }
                    when {
                        foundClass != null -> targetClasses.add(foundClass)
                        foundId -> {} // unreachable when view.id is empty
                        foundType != null -> targetTypes.add(foundType)
                        else -> allViewsNeedAncestors = true
                    }
                }
                else -> allViewsNeedAncestors = true
            }
        }
    }

    private class ScopeCache(var version: Double, var combinators: CombinatorIndex) {
        val plans = HashMap<CssPlanKey, CssPlan>(32)
    }

    private val scopeCaches = WeakHashMap<StyleScope, ScopeCache>()
    private val appliedPlanOf = WeakHashMap<CssState, CssPlan>()
    private val camelCache = HashMap<String, String>(32)
    private val ancestorSb = StringBuilder(128)
    private val classSb = StringBuilder(64)
    private val probeKey = CssPlanKey("", "", 0, "")

    private fun buildCombinatorIndex(scope: StyleScope): CombinatorIndex {
        val idx = CombinatorIndex()
        idx.indexScope(Core_ui_styling_style_scope.applicationSelectorScope)
        idx.indexScope(scope._localSelectorScope)
        return idx
    }

    private fun ancestorClassMask(view: ViewBase, bits: HashMap<String, Int>): Int {
        var mask = 0
        var anc = view.parent
        while (anc != null) {
            val cls = anc.cssClasses
            if (cls != null) {
                mask = mask or cls.stringBitmask(bits)
            }
            anc = anc.parent
        }
        return mask
    }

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
        if (v is Color || v is Double || v is Boolean || v is String || v is Font || v is LinearGradient) return true
        if (v === Core_ui_core_properties_property_shared.unsetValue) return true
        if (v is JSObject && v.plainOnly) {
            val st = v._storage ?: return false
            if (st.size == 2 && st.containsKey("value") && st.containsKey("unit")) return true
        }
        return false
    }

    private fun tryExpandShorthand(prop: String, rawValue: Any?): Array<ExpandedCssEntry>? {
        if (rawValue !is String) return null
        val conv = Core_ui_core_properties_index.cssShorthandConverters.get(prop) ?: return null
        val pairs = try {
            conv(rawValue)
        } catch (_: Throwable) {
            return null
        }
        val st = pairs.storage
        val n = st.size
        if (n == 0) return null
        val out = arrayOfNulls<ExpandedCssEntry>(n)
        for (i in 0 until n) {
            val pair = st[i]
            val pObj = pair.first ?: return null
            val v = pair.second
            if (v != null && v !== JSNull && !isImmutableConverted(v)) return null
            val cssName = when (pObj) {
                is CssProperty -> pObj.cssName
                is CssAnimationProperty -> pObj.cssName
                else -> jsGet(pObj, "cssName") as? String
            } ?: return null
            val setter = JSPrototypes.setter(Style::class.java, cssName) ?: return null
            out[i] = ExpandedCssEntry(pObj, cssName, setter, v)
        }
        @Suppress("UNCHECKED_CAST")
        return out as Array<ExpandedCssEntry>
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
            return CssPlan(match, emptyArray(), HashMap(0), false, true)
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
            return CssPlan(match, emptyArray(), HashMap(0), false, true)
        }

        ensureBorderPropMaps()
        val borderByObj = borderPropsByObj ?: return NOT_CACHEABLE
        val borderByName = borderPropsByCssName ?: return NOT_CACHEABLE
        var borderLonghandCount = 0
        var hasOtherBg = false
        var allInStyle = true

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
            if (!inStyle) allInStyle = false
            val setter = if (inStyle) JSPrototypes.setter(Style::class.java, "css:$prop") else null
            val viewProp = if (inStyle) null else camelCase(prop)
            val expanded = if (inStyle) tryExpandShorthand(prop, value) else null
            if (inStyle) {
                if (isOtherBackgroundProp(prop)) {
                    hasOtherBg = true
                } else if (expanded != null) {
                    var allBorder = true
                    for (k in 0 until expanded.size) {
                        val p = expanded[k].propObj as? CssProperty
                        if (p == null || !borderByObj.containsKey(p)) {
                            allBorder = false
                            break
                        }
                    }
                    if (allBorder) borderLonghandCount += expanded.size
                } else if (borderByName.containsKey(prop)) {
                    borderLonghandCount++
                }
            }
            val entry = CssPlanEntry(prop, value, inStyle, setter, viewProp, expanded)
            entries.add(entry)
            byProp[prop] = entry
        }

        return CssPlan(match, entries.toTypedArray(), byProp, !hasOtherBg && borderLonghandCount >= 2, allInStyle)
    }

    private fun tryFinalizePrebuiltBg(plan: CssPlan, style: Style) {
        val bg = style.backgroundInternal ?: return
        if (bg === Background.default || bg.clearFlags != BackgroundClearFlags.NONE) return
        ensureBorderPropMaps()
        val borderByObj = borderPropsByObj ?: return
        val borderByName = borderPropsByCssName ?: return
        val writes = ArrayList<BgLonghandWrite>(12)
        val nonBg = ArrayList<CssPlanEntry>(plan.entries.size)
        var borderFlags = 0
        for (i in 0 until plan.entries.size) {
            val e = plan.entries[i]
            if (!e.inStyle) {
                nonBg.add(e)
                continue
            }
            val exp = e.expanded
            if (exp != null) {
                var allBorder = true
                for (k in 0 until exp.size) {
                    val p = exp[k].propObj as? CssProperty
                    if (p == null || !borderByObj.containsKey(p)) {
                        allBorder = false
                        break
                    }
                }
                if (allBorder) {
                    for (k in 0 until exp.size) {
                        val p = exp[k].propObj as CssProperty
                        val pk = p.key ?: return
                        val sk = p.sourceKey ?: return
                        val v = exp[k].value
                        if (v is String) return
                        writes.add(BgLonghandWrite(pk, sk, v))
                        borderFlags = borderFlags or (borderByObj[p] ?: 0)
                    }
                    continue
                }
            } else {
                val p = borderByName[e.prop]
                if (p != null) {
                    val pk = p.key ?: return
                    val sk = p.sourceKey ?: return
                    val v = e.effectiveValue
                    if (v is String) return
                    writes.add(BgLonghandWrite(pk, sk, v))
                    borderFlags = borderFlags or (borderByObj[p] ?: 0)
                    continue
                }
            }
            nonBg.add(e)
        }
        if (writes.size < 2) return
        plan.bgWrites = writes.toTypedArray()
        plan.nonBgEntries = nonBg.toTypedArray()
        plan.hasBorderTopW = (borderFlags and 1) != 0
        plan.hasBorderRightW = (borderFlags and 2) != 0
        plan.hasBorderBottomW = (borderFlags and 4) != 0
        plan.hasBorderLeftW = (borderFlags and 8) != 0
        plan.prebuiltBg = bg
    }

    private fun applyEntry(view: ViewBase, style: Style, e: CssPlanEntry, captureConverted: Boolean): Boolean {
        return try {
            if (e.inStyle) {
                val exp = e.expanded
                if (exp != null) {
                    for (i in 0 until exp.size) {
                        val sub = exp[i]
                        val s = sub.setter
                        if (s != null) s(style, sub.value) else jsSet(style, sub.cssName, sub.value)
                    }
                } else {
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
            scopeCache = ScopeCache(version, buildCombinatorIndex(scope))
            scopeCaches[scope] = scopeCache
        } else if (scopeCache.version != version) {
            scopeCache.plans.clear()
            scopeCache.version = version
            scopeCache.combinators = buildCombinatorIndex(scope)
        }

        val cssType = view.cssType
        val classesSet = view.cssClasses
        val classes = classesSet?.joinStringKeys(' ', classSb) ?: ""
        val comb = scopeCache.combinators
        val needsAncestors = comb.hasCombinators && (
            comb.allViewsNeedAncestors ||
                comb.targetTypes.contains(cssType) ||
                (classesSet != null && classesSet.anyStringIn(comb.targetClasses))
            )
        var ancestorMask = 0
        var ancestorSig = ""
        if (needsAncestors) {
            if (!comb.useFullAncestorSig) {
                ancestorMask = ancestorClassMask(view, comb.watchedClassBits)
            } else {
                ancestorSig = ancestorSignature(view)
            }
        }
        probeKey.cssType = cssType
        probeKey.classes = classes
        probeKey.ancestorMask = ancestorMask
        probeKey.ancestorSig = ancestorSig
        var plan = scopeCache.plans[probeKey]
        val wasMiss = plan == null
        if (plan == null) {
            plan = buildPlan(scope, view, style)
            scopeCache.plans[CssPlanKey(cssType, classes, ancestorMask, ancestorSig)] = plan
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

        // Single-pass StyleSnapshot fast path for fresh initial mounts under SuspendType.Loaded:
        // bulk-populates pre-sized style.jsExpando + effective padding/border with zero CssProperty
        // closures, zero equality/parser calls, zero padding string allocs, and zero Background/Font clones.
        val eligibleForSnap = !isOnChange && oldPlan == null && oldAppliedRecord == null && !JSPatches.any &&
            plan.allInStyle && localVer == 0.0 && cssState._playsKeyframeAnimations != true &&
            view._suspendNativeUpdatesCount == SuspendType.Loaded && view._suspendedUpdates == null &&
            (style.scopedCssVariables == null || style.scopedCssVariables?.size == 0.0) &&
            hasNoStyleListeners(style)

        val existingSnap = if (eligibleForSnap) plan.styleSnapshot else null
        if (eligibleForSnap && existingSnap != null && existingSnap !== NOT_SNAPSHOTABLE) {
            val stNow = style.jsExpando?._storage
            val fontOk = !existingSnap.writesFontInternal || stNow == null ||
                Core_ui_styling_style_properties.fontInternalProperty.key?.let { !stNow.containsKey(it.key) } != false
            val bgOk = !existingSnap.writesBgInternal || style.backgroundInternal === Background.default
            if (fontOk && bgOk) {
                replayStyleSnapshot(view, style, existingSnap)
                appliedPlanOf[cssState] = plan
                cssState._appliedLocalValueVersion = localVer
                return
            }
        }

        val shouldCaptureSnap = eligibleForSnap && existingSnap == null &&
            style.backgroundInternal === Background.default &&
            (style.jsExpando?._storage?.let { stNow ->
                Core_ui_styling_style_properties.fontInternalProperty.key?.let { !stNow.containsKey(it.key) } != false
            } != false)
        val preExpMap = if (shouldCaptureSnap) {
            style.jsExpando?._storage?.let { if (it.isNotEmpty()) HashMap(it) else null }
        } else null

        val canCaptureConverted = wasMiss && localVer == 0.0
        view._suspendNativeUpdates(SuspendType.Incremental)
        var allEntriesOk = true
        try {
            if (cssState._playsKeyframeAnimations == true) {
                cssState.stopKeyframeAnimations()
            }
            if ((style.scopedCssVariables?.size ?: 0.0) > 0.0) {
                style.resetScopedCssVariables()
            }
            if (oldPlan == null && oldAppliedRecord == null) {
                // Fresh initial mount: use coalesced prebuilt Background when safe, else apply all entries.
                val preBg = plan.prebuiltBg
                val bgWrites = plan.bgWrites
                val nonBg = plan.nonBgEntries
                if (preBg != null && bgWrites != null && nonBg != null &&
                    localVer == 0.0 && style.backgroundInternal === Background.default && hasNoStyleListeners(style)
                ) {
                    for (i in 0 until nonBg.size) {
                        if (!applyEntry(view, style, nonBg[i], false)) allEntriesOk = false
                    }
                    for (i in 0 until bgWrites.size) {
                        val w = bgWrites[i]
                        jsSetSym(style, w.sourceKey, ValueSource.Css)
                        jsSetSym(style, w.key, w.value)
                    }
                    if (plan.hasBorderTopW) view.effectiveBorderTopWidth = preBg.borderTopWidth
                    if (plan.hasBorderRightW) view.effectiveBorderRightWidth = preBg.borderRightWidth
                    if (plan.hasBorderBottomW) view.effectiveBorderBottomWidth = preBg.borderBottomWidth
                    if (plan.hasBorderLeftW) view.effectiveBorderLeftWidth = preBg.borderLeftWidth
                    style.backgroundInternal = preBg
                } else {
                    val entries = plan.entries
                    val hadDefaultBg = plan.canCoalesceBg && preBg == null && localVer == 0.0 && style.backgroundInternal === Background.default
                    for (i in 0 until entries.size) {
                        if (!applyEntry(view, style, entries[i], canCaptureConverted || hadDefaultBg)) {
                            allEntriesOk = false
                        }
                    }
                    if (hadDefaultBg && allEntriesOk) {
                        tryFinalizePrebuiltBg(plan, style)
                    }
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
        if (shouldCaptureSnap && allEntriesOk) {
            plan.styleSnapshot = captureStyleSnapshot(view, style, preExpMap)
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
        if (finalAnims != null && finalAnims.isNotEmpty()) {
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
