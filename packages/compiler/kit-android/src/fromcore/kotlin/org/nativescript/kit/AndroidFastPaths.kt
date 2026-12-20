package org.nativescript.kit

import android.content.Context
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.view.View as AndroidView
import android.view.ViewGroup
import androidx.annotation.UiThread
import org.nativescript.widgets.BorderDrawable
import org.nativescript.widgets.FlexboxLayout as NativeFlexboxLayout

private const val CACHED_DRAWABLE_TAG = 0x6e730002
private val NO_ORIGINAL_DRAWABLE = Any()

/**
 * FlexboxLayout subclass that defers child order sorting to onMeasure instead of
 * re-allocating and sorting all N children on every addView() call (O(N^2 log N) -> O(N log N)).
 * NativeFlexboxLayout.onMeasure already checks isOrderChangedFromLastMeasurement() and rebuilds
 * mReorderedIndices once before measuring.
 */
private class FastFlexboxLayout(context: Context?) : NativeFlexboxLayout(context) {
    override fun addView(child: AndroidView?, index: Int, params: ViewGroup.LayoutParams?) {
        if (child == null) throw IllegalArgumentException("Cannot add a null child view to a ViewGroup")
        val lp = params ?: generateDefaultLayoutParams()
        val checked = if (checkLayoutParams(lp)) lp else generateLayoutParams(lp)
        addViewInLayout(child, index, checked, true)
        invalidateOrdersCache()
        if (!isLayoutRequested) {
            requestLayout()
        }
        invalidate()
    }
}

@UiThread
object AndroidFastPaths {
    private fun sameColor(a: Color?, b: Color?): Boolean {
        if (a === b) return true
        if (a == null || b == null) return false
        return a.android == b.android
    }

    private fun isUniformBorderColor(bg: Background): Boolean {
        val top = bg.borderTopColor
        return sameColor(top, bg.borderRightColor) &&
            sameColor(top, bg.borderBottomColor) &&
            sameColor(top, bg.borderLeftColor)
    }

    /**
     * Hardware-accelerated background & border application for Android Views.
     * Uses Android's GradientDrawable (HWUI rounded-rect fast path) for solid colors,
     * border radii, and uniform borders, avoiding BorderDrawable's 26-object + Canvas.drawPath
     * overhead. Falls back to View._applyBackground for images, clip-paths, box-shadows,
     * non-uniform borders, or non-round corner shapes.
     */
    fun onBackgroundOrBorderPropertyChanged(view: View) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(view, jsPatchClass<View>(), "onBackgroundOrBorderPropertyChanged")
            if (patch != null) {
                JSPatches.call(patch, view)
                return
            }
        }
        val nativeView = (view.nativeViewProtected as? AndroidView) ?: return
        val background = view.style?.backgroundInternal ?: return
        val existing = nativeView.background

        var cachedTag = nativeView.getTag(CACHED_DRAWABLE_TAG)
        if (cachedTag == null && existing != null && existing !is ColorDrawable && existing !is BorderDrawable && existing !is GradientDrawable) {
            cachedTag = existing
            nativeView.setTag(CACHED_DRAWABLE_TAG, existing)
        } else if (cachedTag == null) {
            cachedTag = NO_ORIGINAL_DRAWABLE
        }
        val originalDrawable = if (cachedTag === NO_ORIGINAL_DRAWABLE) null else cachedTag as? Drawable

        val clearFlags = background.clearFlags.toLong().toInt()
        if ((clearFlags and BackgroundClearFlags.CLEAR_BOX_SHADOW.toLong().toInt()) != 0 && existing != null) {
            nativeView.background = originalDrawable
        }

        val img = background.image
        val hasImage = img != null && (img !is String || (img.isNotEmpty() && img != "none"))
        val clip = background.clipPath
        val hasClip = clip != null && (clip !is String || clip.isNotEmpty())
        val hasBoxShadows = background.hasBoxShadows()
        val isRound = background.cornerShape == CoreTypes.CornerShape.round

        val btw = background.borderTopWidth
        val brw = background.borderRightWidth
        val bbw = background.borderBottomWidth
        val blw = background.borderLeftWidth
        val hasBorderWidth = btw > 0.0 || brw > 0.0 || bbw > 0.0 || blw > 0.0

        val tl = background.borderTopLeftRadius
        val tr = background.borderTopRightRadius
        val br = background.borderBottomRightRadius
        val bl = background.borderBottomLeftRadius
        val hasBorderRadius = tl > 0.0 || tr > 0.0 || br > 0.0 || bl > 0.0
        val bgColor = background.color

        val canUseFastPath = !hasImage && !hasClip && !hasBoxShadows && isRound &&
            (!hasBorderWidth || (btw == brw && btw == bbw && btw == blw && isUniformBorderColor(background)))

        if (canUseFastPath) {
            if (!hasBorderWidth && !hasBorderRadius && bgColor == null) {
                if (nativeView.background !== originalDrawable) {
                    nativeView.background = originalDrawable
                }
            } else if (!hasBorderWidth && !hasBorderRadius && bgColor != null && !view.needsNativeDrawableFill) {
                val argb = bgColor.android.toLong().toInt()
                if (existing !is ColorDrawable || existing.color != argb) {
                    nativeView.setBackgroundColor(argb)
                }
            } else if (!view.needsNativeDrawableFill || hasBorderWidth || hasBorderRadius) {
                val gd = (nativeView.background as? GradientDrawable) ?: GradientDrawable().also {
                    it.shape = GradientDrawable.RECTANGLE
                }
                gd.setColor(bgColor?.android?.toLong()?.toInt() ?: 0)
                if (!hasBorderRadius) {
                    gd.cornerRadius = 0f
                } else if (tl == tr && tl == br && tl == bl) {
                    gd.cornerRadius = tl.toFloat()
                } else {
                    gd.cornerRadii = floatArrayOf(
                        tl.toFloat(), tl.toFloat(),
                        tr.toFloat(), tr.toFloat(),
                        br.toFloat(), br.toFloat(),
                        bl.toFloat(), bl.toFloat(),
                    )
                }
                if (hasBorderWidth) {
                    val strokeColor = background.borderTopColor?.android?.toLong()?.toInt() ?: -16777216
                    gd.setStroke(Math.round(btw).toInt(), strokeColor)
                } else {
                    gd.setStroke(0, 0)
                }
                if (nativeView.background !== gd) {
                    nativeView.background = gd
                }
            } else {
                // needsNativeDrawableFill with color only: delegate to fallback to preserve native drawable tinting.
                view._applyBackground(background, existing is BorderDrawable, true, existing)
            }
        } else {
            val isBorderDrawable = existing is BorderDrawable
            val onlyColor = !hasBorderWidth && !hasBorderRadius && !hasBoxShadows && !hasClip && !hasImage && bgColor != null
            view._applyBackground(background, isBorderDrawable, onlyColor, existing)
            if (hasBoxShadows) {
                view._drawBoxShadow(background.getBoxShadows_())
            }
        }

        val l = Math.ceil((view.effectiveBorderLeftWidth ?: 0.0) + view.effectivePaddingLeft).toLong().toInt()
        val t = Math.ceil((view.effectiveBorderTopWidth ?: 0.0) + view.effectivePaddingTop).toLong().toInt()
        val r = Math.ceil((view.effectiveBorderRightWidth ?: 0.0) + view.effectivePaddingRight).toLong().toInt()
        val b = Math.ceil((view.effectiveBorderBottomWidth ?: 0.0) + view.effectivePaddingBottom).toLong().toInt()
        if (view._isPaddingRelative == true) {
            if (nativeView.paddingStart != l || nativeView.paddingTop != t || nativeView.paddingEnd != r || nativeView.paddingBottom != b) {
                nativeView.setPaddingRelative(l, t, r, b)
            }
        } else {
            if (nativeView.paddingLeft != l || nativeView.paddingTop != t || nativeView.paddingRight != r || nativeView.paddingBottom != b) {
                nativeView.setPadding(l, t, r, b)
            }
        }
        background.clearFlags = BackgroundClearFlags.NONE
    }

    fun flexboxCreateNativeView(layout: FlexboxLayout): Any {
        return FastFlexboxLayout(layout._context as? Context)
    }

    private fun alignSelfToInt(alignSelf: String?): Int = when (alignSelf) {
        "flex-start" -> NativeFlexboxLayout.LayoutParams.ALIGN_SELF_FLEX_START
        "flex-end" -> NativeFlexboxLayout.LayoutParams.ALIGN_SELF_FLEX_END
        "center" -> NativeFlexboxLayout.LayoutParams.ALIGN_SELF_CENTER
        "baseline" -> NativeFlexboxLayout.LayoutParams.ALIGN_SELF_BASELINE
        "stretch" -> NativeFlexboxLayout.LayoutParams.ALIGN_SELF_STRETCH
        else -> NativeFlexboxLayout.LayoutParams.ALIGN_SELF_AUTO
    }

    /** Single-pass FlexboxLayout child LayoutParams update (fuses 3 setLayoutParams calls into at most 1). */
    fun flexboxUpdateNativeLayoutParams(layout: FlexboxLayout, child: View?) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(layout, jsPatchClass<FlexboxLayout>(), "_updateNativeLayoutParams")
            if (patch != null) {
                JSPatches.call(patch, layout, child)
                return
            }
        }
        if (child == null) return
        val nativeView = (child.nativeViewProtected as? AndroidView) ?: return
        if (child._ignoreFlexMinWidthHeightReset != true) {
            if (nativeView.minimumWidth != 0) nativeView.minimumWidth = 0
            if (nativeView.minimumHeight != 0) nativeView.minimumHeight = 0
        }
        val lp = nativeView.layoutParams as? NativeFlexboxLayout.LayoutParams ?: return
        val style = child.style ?: return
        val minW = Length.toDevicePixels(child.minWidth, 0.0).toLong().toInt()
        val minH = Length.toDevicePixels(child.minHeight, 0.0).toLong().toInt()
        val order = style.order.toLong().toInt()
        val flexGrow = style.flexGrow.toFloat()
        val flexShrink = style.flexShrink.toFloat()
        val wrapBefore = style.flexWrapBefore
        val alignSelf = alignSelfToInt(style.alignSelf)

        var changed = false
        if (lp.minWidth != minW) { lp.minWidth = minW; changed = true }
        if (lp.minHeight != minH) { lp.minHeight = minH; changed = true }
        if (lp.order != order) { lp.order = order; changed = true }
        if (lp.flexGrow != flexGrow) { lp.flexGrow = flexGrow; changed = true }
        if (lp.flexShrink != flexShrink) { lp.flexShrink = flexShrink; changed = true }
        if (lp.wrapBefore != wrapBefore) { lp.wrapBefore = wrapBefore; changed = true }
        if (lp.alignSelf != alignSelf) { lp.alignSelf = alignSelf; changed = true }
        if (changed) {
            nativeView.layoutParams = lp
        }
    }
}
