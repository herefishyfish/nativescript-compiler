package org.nativescript.kit

import androidx.annotation.UiThread

/**
 * Fast paths for core property propagation, native setter flushing, and style-scope inheritance:
 * - O(N) ViewBase._inheritStyleScope (eliminates quadratic descendant walks)
 * - Zero-closure, zero-array-copy applyAllNativeSetters and applyPendingNativeSetters
 * - O(1) short-circuit propagateInheritableProperties and propagateInheritableCssProperties
 */
@UiThread
object AndroidPropertyFastPaths {
    private val EMPTY_ARGS: Array<Any?> = emptyArray()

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
        val r = view.jsInvoke(symKey, arrayOf(value))
        if (r !== jsNoMethod) return
        jsCallMethod(view, symKey, value)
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
            view.eachChild { child ->
                if (child != null) inheritStyleScope(child, styleScope)
                true
            }
        }
    }

    /** Zero-closure, zero-jsOwnPropertySymbols flush of all set native properties on initial view setup. */
    fun applyAllNativeSetters(view: ViewBase?) {
        if (view == null) return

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
                    if (!hasSymbolHandler(view, setNativeKey)) continue

                    val defaultKey = prop.defaultValueKey
                    if (defaultKey != null) {
                        val defKeyStr = defaultKey.key
                        if (!st.containsKey(defKeyStr)) {
                            val getDef = prop.getDefault
                            val defVal = if (getDef != null && hasSymbolHandler(view, getDef.key)) {
                                invokeSymbol0(view, getDef.key)
                            } else {
                                prop.defaultValue
                            }
                            jsSetSym(view, defaultKey, defVal)
                        }
                    }
                    invokeSymbol1(view, setNativeKey, st[symKey])
                }
            }
        }

        val style = view.style ?: return
        val styleExp = style.jsExpando
        if (styleExp != null && styleExp.hasSymbols) {
            val cssSymMap = (Core_ui_core_properties_index.cssSymbolPropertyMap as? JSObject)?._storage
            val st = styleExp._storage
            if (cssSymMap != null && st != null) {
                val nk = styleExp.namedKeys
                val initialCount = nk.size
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
                    if (!hasSymbolHandler(view, setNativeKey)) continue

                    if (defaultValueKey != null && !st.containsKey(defaultValueKey.key)) {
                        val defVal = if (getDefault != null && hasSymbolHandler(view, getDefault.key)) {
                            invokeSymbol0(view, getDefault.key)
                        } else {
                            defaultValue
                        }
                        jsSetSym(style, defaultValueKey, defVal)
                    }
                    invokeSymbol1(view, setNativeKey, st[symKey])
                }
            }
        }
    }

    /** Zero-closure flush of incrementally suspended native property updates. */
    fun applyPendingNativeSetters(view: ViewBase?) {
        if (view == null) return
        val suspended = view._suspendedUpdates ?: return
        val obj = suspended.obj
        val st = obj._storage ?: return
        if (st.isEmpty()) return
        val nk = obj.namedKeys
        val count = nk.size
        val style = view.style

        for (i in 0 until count) {
            val propertyName = nk[i]
            val rawProp = st[propertyName] ?: continue
            when (rawProp) {
                is CssProperty -> {
                    val setNative = rawProp.setNative ?: continue
                    val setNativeKey = setNative.key
                    if (!hasSymbolHandler(view, setNativeKey)) continue
                    val s = style ?: continue
                    val defKey = rawProp.defaultValueKey
                    val propKey = rawProp.key
                    val value: Any?
                    if (rawProp.isSet(s)) {
                        if (defKey != null && !jsHasSym(s, defKey)) {
                            val getDef = rawProp.getDefault
                            val defVal = if (getDef != null && hasSymbolHandler(view, getDef.key)) {
                                invokeSymbol0(view, getDef.key)
                            } else {
                                rawProp.defaultValue
                            }
                            jsSetSym(s, defKey, defVal)
                        }
                        value = if (propKey != null) jsGetSym(s, propKey) else jsGet(s, propertyName)
                    } else {
                        value = if (defKey != null) jsGetSym(s, defKey) else rawProp.defaultValue
                    }
                    invokeSymbol1(view, setNativeKey, value)
                }
                is CssAnimationProperty -> {
                    val setNative = rawProp.setNative ?: continue
                    val setNativeKey = setNative.key
                    if (!hasSymbolHandler(view, setNativeKey)) continue
                    val s = style ?: continue
                    val defKey = rawProp.defaultValueKey
                    val propKey = rawProp.key
                    val value: Any?
                    if (rawProp.isSet(s)) {
                        if (defKey != null && !jsHasSym(s, defKey)) {
                            val getDef = rawProp.getDefault
                            val defVal = if (getDef != null && hasSymbolHandler(view, getDef.key)) {
                                invokeSymbol0(view, getDef.key)
                            } else {
                                rawProp.defaultValue
                            }
                            jsSetSym(s, defKey, defVal)
                        }
                        value = if (propKey != null) jsGetSym(s, propKey) else jsGet(s, propertyName)
                    } else {
                        value = if (defKey != null) jsGetSym(s, defKey) else rawProp.defaultValue
                    }
                    invokeSymbol1(view, setNativeKey, value)
                }
                is Property -> {
                    val setNative = rawProp.setNative ?: continue
                    val setNativeKey = setNative.key
                    if (!hasSymbolHandler(view, setNativeKey)) continue
                    val defKey = rawProp.defaultValueKey
                    val propKey = rawProp.key
                    val value: Any?
                    if (propKey != null && jsHasSym(view, propKey)) {
                        if (defKey != null && !jsHasSym(view, defKey)) {
                            val getDef = rawProp.getDefault
                            val defVal = if (getDef != null && hasSymbolHandler(view, getDef.key)) {
                                invokeSymbol0(view, getDef.key)
                            } else {
                                rawProp.defaultValue
                            }
                            jsSetSym(view, defKey, defVal)
                        }
                        value = jsGetSym(view, propKey)
                    } else {
                        value = if (defKey != null) jsGetSym(view, defKey) else rawProp.defaultValue
                    }
                    invokeSymbol1(view, setNativeKey, value)
                }
                else -> {
                    val setNative = jsCast(jsGet(rawProp, "setNative"), JSSymbol::class.java) ?: continue
                    if (!hasSymbolHandler(view, setNative.key)) continue
                    val getDef = jsCast(jsGet(rawProp, "getDefault"), JSSymbol::class.java)
                    val isStyleProp = jsConvertedBoolean(jsGet(rawProp, "isStyleProperty"))
                    val defKey = jsCast(jsGet(rawProp, "defaultValueKey"), JSSymbol::class.java)
                    val defaultVal = jsGet(rawProp, "defaultValue")
                    val target: JSExpando? = if (isStyleProp) style else view
                    val value: Any?
                    if (jsConvertedBooleanOrFalse(jsCallMethod(rawProp, "isSet", target))) {
                        if (target != null && defKey != null && !jsHasSym(target, defKey)) {
                            val defVal = if (getDef != null && hasSymbolHandler(view, getDef.key)) {
                                invokeSymbol0(view, getDef.key)
                            } else {
                                defaultVal
                            }
                            jsSetSym(target, defKey, defVal)
                        }
                        value = jsGet(target, propertyName)
                    } else {
                        value = if (target != null && defKey != null) jsGetSym(target, defKey) else defaultVal
                    }
                    invokeSymbol1(view, setNative.key, value)
                }
            }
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
                    fn.call(childStyle, arrayOf(value, ValueSource.Inherited))
                } else {
                    jsCallMethod(fn, "call", childStyle, value, ValueSource.Inherited)
                }
            }
        }
    }
}
