package org.nativescript.kit

import androidx.annotation.UiThread
import org.nativescript.widgets.GridLayout as NativeGridLayout
import org.nativescript.widgets.GridUnitType as NativeGridUnitType

/**
 * Fast paths for view lifecycle (`callLoaded`, `onLoaded`, `hasGestureObservers`), `Observable` event
 * dispatch (`_emit`, `hasListeners`), and `GridLayout` native spec registration (direct typed
 * `addRow`/`addColumn` bypassing JSON serialization and `org.json.JSONArray` parsing).
 */
@UiThread
object AndroidLifecycleFastPaths {
    private val UNIT_TYPES: Array<NativeGridUnitType> = NativeGridUnitType.values()
    private val UNIT_AUTO: NativeGridUnitType = UNIT_TYPES[0]
    private val UNIT_PIXEL: NativeGridUnitType = UNIT_TYPES[1]
    private val UNIT_STAR: NativeGridUnitType = UNIT_TYPES[2]

    private fun addSpecToNative(nativeGrid: NativeGridLayout, spec: ItemSpec?, isRow: Boolean) {
        if (spec == null) return
        val unitType: NativeGridUnitType
        val valueInt: Int
        when (spec._unitType) {
            GridUnitType.AUTO -> {
                unitType = UNIT_AUTO
                valueInt = (spec._value ?: 0.0).toLong().toInt()
            }
            GridUnitType.PIXEL -> {
                unitType = UNIT_PIXEL
                valueInt = ((spec._value ?: 0.0) * org.nativescript.kit.layout.getDisplayDensity()).toLong().toInt()
            }
            GridUnitType.STAR -> {
                unitType = UNIT_STAR
                valueInt = (spec._value ?: 0.0).toLong().toInt()
            }
            else -> return
        }
        if (isRow) nativeGrid.addRow(valueInt, unitType) else nativeGrid.addColumn(valueInt, unitType)
    }

    /** Direct typed GridLayout.initNativeView avoiding `.map(toJSON)` + `JSON.stringify` + `JSONArray` parse. */
    fun gridLayoutInitNativeView(grid: GridLayout) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(grid, jsPatchClass<GridLayout>(), "initNativeView")
            if (patch != null) {
                JSPatches.call(patch, grid)
                return
            }
        }
        grid.initNativeView__View()
        val nativeGrid = (grid.nativeViewProtected as? NativeGridLayout) ?: return
        val rows = grid.rowsInternal?.storage
        if (rows != null) {
            for (i in 0 until rows.size) {
                addSpecToNative(nativeGrid, rows[i], isRow = true)
            }
        }
        val cols = grid.columnsInternal?.storage
        if (cols != null) {
            for (i in 0 until cols.size) {
                addSpecToNative(nativeGrid, cols[i], isRow = false)
            }
        }
    }

    fun gridLayoutOnRowAdded(grid: GridLayout, itemSpec: ItemSpec?) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(grid, jsPatchClass<GridLayout>(), "_onRowAdded")
            if (patch != null) {
                JSPatches.call(patch, grid, itemSpec)
                return
            }
        }
        val nativeGrid = (grid.nativeViewProtected as? NativeGridLayout) ?: return
        addSpecToNative(nativeGrid, itemSpec, isRow = true)
    }

    fun gridLayoutOnColumnAdded(grid: GridLayout, itemSpec: ItemSpec?) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(grid, jsPatchClass<GridLayout>(), "_onColumnAdded")
            if (patch != null) {
                JSPatches.call(patch, grid, itemSpec)
                return
            }
        }
        val nativeGrid = (grid.nativeViewProtected as? NativeGridLayout) ?: return
        addSpecToNative(nativeGrid, itemSpec, isRow = false)
    }

    fun gridLayoutAddRows(grid: GridLayout, itemSpecs: JSArray<ItemSpec>?) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(grid, jsPatchClass<GridLayout>(), "addRows")
            if (patch != null) {
                JSPatches.call(patch, grid, itemSpecs)
                return
            }
        }
        val list = itemSpecs?.storage ?: return
        val nativeGrid = grid.nativeViewProtected as? NativeGridLayout
        for (i in 0 until list.size) {
            val spec = list[i]
            grid._addRow(spec)
            if (nativeGrid != null) addSpecToNative(nativeGrid, spec, isRow = true)
        }
    }

    fun gridLayoutAddColumns(grid: GridLayout, itemSpecs: JSArray<ItemSpec>?) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(grid, jsPatchClass<GridLayout>(), "addColumns")
            if (patch != null) {
                JSPatches.call(patch, grid, itemSpecs)
                return
            }
        }
        val list = itemSpecs?.storage ?: return
        val nativeGrid = grid.nativeViewProtected as? NativeGridLayout
        for (i in 0 until list.size) {
            val spec = list[i]
            grid._addColumn(spec)
            if (nativeGrid != null) addSpecToNative(nativeGrid, spec, isRow = false)
        }
    }

    /** O(1) short-circuit Observable._emit avoiding EventData allocation when no local or global listeners exist. */
    fun observableEmit(obs: Observable, eventName: String?) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(obs, jsPatchClass<Observable>(), "_emit")
            if (patch != null) {
                JSPatches.call(patch, obs, eventName)
                return
            }
        }
        val key = eventName ?: "undefined"
        if (Core_data_observable_index._globalEventHandlersCount == 0.0) {
            val st = obs._observers?._obj?._storage
            if (st == null || st[key] == null) return
        }
        obs.notify(EventData(jsConvertedString(eventName, "eventName"), obs))
    }

    fun observableHasListeners(obs: Observable, eventName: String?): Boolean {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(obs, jsPatchClass<Observable>(), "hasListeners")
            if (patch != null) return jsConvertedBoolean(JSPatches.call(patch, obs, eventName))
        }
        val st = obs._observers?._obj?._storage ?: return false
        return st[eventName ?: "undefined"] != null
    }

    /** Zero-closure ViewBase.callLoaded avoiding lambda allocation and Flags string switch per view. */
    fun viewBaseCallLoaded(view: ViewBase) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(view, jsPatchClass<ViewBase>(), "callLoaded")
            if (patch != null) {
                JSPatches.call(patch, view)
                return
            }
        }
        view._onLoadedCalled = false
        view.onLoaded()
        if (!view._onLoadedCalled) {
            throw JSException(
                JSError("Super function for ${Flags.superOnLoadedCalled} wasn't called in ${jsToStringThrowing(view)}")
            )
        }
    }

    /** Zero-closure ViewBase.onLoaded using direct LayoutBase/TextBase child loops and zero-alloc _emit. */
    fun viewBaseOnLoaded(view: ViewBase) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(view, jsPatchClass<ViewBase>(), "onLoaded")
            if (patch != null) {
                JSPatches.call(patch, view)
                return
            }
        }
        view._onLoadedCalled = true
        if (view._isLoaded == true) return
        view._isLoaded = true
        val css = view._cssState
        if (css != null) {
            AndroidCssFastPaths.onLoaded(css)
        } else {
            jsCannotRead("onLoaded")
        }
        view._resumeNativeUpdates(SuspendType.Loaded)
        when (view) {
            is LayoutBase -> {
                val sub = view._subViews?.storage
                if (sub != null) {
                    for (i in 0 until sub.size) {
                        view.loadView(sub[i])
                    }
                }
            }
            is TextBase -> {
                val ft = view.formattedText
                if (ft != null) {
                    view.loadView(ft)
                }
            }
            else -> {
                view.eachChild { child ->
                    view.loadView(child)
                    true
                }
            }
        }
        observableEmit(view, "loaded")
    }

    private fun gestureStorage(view: ViewCommon): HashMap<String, Any?>? {
        return when (val g = view._gestureObservers) {
            is JSObject -> g._storage
            is JSRecord<*> -> g._obj?._storage
            else -> null
        }
    }

    /** Fast ViewCommon.onLoaded avoiding 3x listener/gesture probes and prototype statusBarStyle lookup on every view. */
    fun viewCommonOnLoaded(view: ViewCommon) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(view, jsPatchClass<ViewCommon>(), "onLoaded")
            if (patch != null) {
                JSPatches.call(patch, view)
                return
            }
        }
        if (!view.isLoaded && !view.ignoreTouchAnimation) {
            val needAnim = if (jsTruthy(view.touchAnimation)) {
                true
            } else if (TouchManager.enableGlobalTapAnimations) {
                observableHasListeners(view, "tap") ||
                    observableHasListeners(view, "tapChange") ||
                    (gestureStorage(view)?.get(js(GestureTypes.tap)) != null)
            } else {
                false
            }
            if (needAnim) {
                TouchManager.addAnimations(view as? View)
            }
        }
        viewBaseOnLoaded(view)
        val sbKey = Core_ui_core_view_view_common.statusBarStyleProperty.key
        val sb = if (sbKey != null) view.style?.jsExpando?._storage?.get(sbKey.key) as? String else null
        if (!sb.isNullOrEmpty()) {
            view.updateStatusBarStyle(sb)
        }
    }

    /** Fast View.onLoaded avoiding jsObjectKeys(_gestureObservers) allocation and redundant reflection. */
    fun viewOnLoaded(view: View) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(view, jsPatchClass<View>(), "onLoaded")
            if (patch != null) {
                JSPatches.call(patch, view)
                return
            }
        }
        view._manager = null
        view._rootManager = null
        viewCommonOnLoaded(view)
        Core_application_helpers_common._a11yUpdatePropertiesCallback?.invoke(view)
        if (view.touchListenerIsSet != true) {
            val gestSt = gestureStorage(view)
            if (gestSt != null && gestSt.isNotEmpty()) {
                view.setOnTouchListener()
            }
        }
    }

    /** Zero-allocation View.hasGestureObservers (replaces jsObjectKeys(_gestureObservers).length > 0). */
    fun viewHasGestureObservers(view: View): Boolean {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(view, jsPatchClass<View>(), "hasGestureObservers")
            if (patch != null) return jsConvertedBoolean(JSPatches.call(patch, view))
        }
        val st = gestureStorage(view)
        return st != null && st.isNotEmpty()
    }
}
