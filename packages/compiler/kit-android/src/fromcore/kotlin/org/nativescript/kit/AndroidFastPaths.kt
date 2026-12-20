package org.nativescript.kit

import android.content.Context
import android.graphics.BlurMaskFilter
import android.graphics.Canvas
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.view.View as AndroidView
import android.view.ViewGroup
import androidx.annotation.UiThread
import org.nativescript.widgets.BorderDrawable
import org.nativescript.widgets.BoxShadowDrawable
import org.nativescript.widgets.FlexboxLayout as NativeFlexboxLayout
import org.nativescript.widgets.Utils

private const val CACHED_DRAWABLE_TAG = 0x6e730002
private val NO_ORIGINAL_DRAWABLE = Any()
private const val SHADOW_BLUR_MULTIPLIER = 0.8660254f // sqrt(3) / 2

/**
 * FlexboxLayout subclass that defers child order sorting to onMeasure instead of
 * re-allocating and sorting all N children on every addView() call (O(N^2 log N) -> O(N log N)).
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

/**
 * Lightweight Drawable for straight-edge (zero border-radius) solid backgrounds with non-uniform
 * per-side border widths or colors. Uses 1 Paint and up to 4 drawRect calls (zero Path/Skia handles,
 * avoiding BorderDrawable's 26-object overhead on table rows, dividers, and accented cards).
 */
private class EdgeBorderDrawable : Drawable() {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    var bgColor: Int = 0
    var topW: Float = 0f
    var rightW: Float = 0f
    var bottomW: Float = 0f
    var leftW: Float = 0f
    var topColor: Int = 0
    var rightColor: Int = 0
    var bottomColor: Int = 0
    var leftColor: Int = 0

    override fun draw(canvas: Canvas) {
        val b = bounds
        val l = b.left.toFloat()
        val t = b.top.toFloat()
        val r = b.right.toFloat()
        val bt = b.bottom.toFloat()
        if (bgColor != 0) {
            paint.color = bgColor
            canvas.drawRect(l, t, r, bt, paint)
        }
        if (topW > 0f && topColor != 0) {
            paint.color = topColor
            canvas.drawRect(l, t, r, t + topW, paint)
        }
        if (bottomW > 0f && bottomColor != 0) {
            paint.color = bottomColor
            canvas.drawRect(l, bt - bottomW, r, bt, paint)
        }
        if (leftW > 0f && leftColor != 0) {
            paint.color = leftColor
            canvas.drawRect(l, t, l + leftW, bt, paint)
        }
        if (rightW > 0f && rightColor != 0) {
            paint.color = rightColor
            canvas.drawRect(r - rightW, t, r, bt, paint)
        }
    }

    override fun setAlpha(alpha: Int) {
        paint.alpha = alpha
    }

    override fun setColorFilter(colorFilter: ColorFilter?) {
        paint.colorFilter = colorFilter
    }

    @Deprecated("Deprecated in Java")
    override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
}

/**
 * Lightweight box-shadow wrapper for GradientDrawable / EdgeBorderDrawable that preserves rounded
 * corner clipping without allocating BorderDrawable, LayerDrawable, or per-shadow ShapeDrawables.
 */
private class FastBoxShadowDrawable(
    val wrapped: Drawable,
    private val cornerRadii: FloatArray?,
    private val values: IntArray,
) : Drawable() {
    private val clipPath = Path()
    private val clipRect = RectF()
    private val shadowRect = RectF()
    private val shadowPath = Path()
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val filters = arrayOfNulls<BlurMaskFilter>(values.size / 6)

    init {
        var idx = 0
        var i = 0
        while (i + 5 < values.size) {
            val blur = values[i + 2] * SHADOW_BLUR_MULTIPLIER
            if (blur > 0f) {
                filters[idx] = BlurMaskFilter(blur, BlurMaskFilter.Blur.NORMAL)
            }
            idx++
            i += 6
        }
    }

    override fun onBoundsChange(bounds: Rect) {
        super.onBoundsChange(bounds)
        wrapped.bounds = bounds
    }

    override fun draw(canvas: Canvas) {
        val b = bounds
        clipRect.set(b)
        clipPath.reset()
        val radii = cornerRadii
        if (radii != null) {
            clipPath.addRoundRect(clipRect, radii, Path.Direction.CW)
        } else {
            clipPath.addRect(clipRect, Path.Direction.CW)
        }

        canvas.save()
        Utils.clipCanvasOutPath(canvas, clipPath)
        var idx = 0
        var i = 0
        while (i + 5 < values.size) {
            val shadowColor = values[i]
            val spread = values[i + 1].toFloat()
            val offsetX = values[i + 3].toFloat()
            val offsetY = values[i + 4].toFloat()
            paint.color = shadowColor
            paint.maskFilter = filters[idx]
            shadowRect.set(
                b.left - spread + offsetX,
                b.top - spread + offsetY,
                b.right + spread + offsetX,
                b.bottom + spread + offsetY,
            )
            if (radii != null) {
                shadowPath.reset()
                shadowPath.addRoundRect(shadowRect, radii, Path.Direction.CW)
                canvas.drawPath(shadowPath, paint)
            } else {
                canvas.drawRect(shadowRect, paint)
            }
            idx++
            i += 6
        }
        canvas.restore()
        wrapped.draw(canvas)
    }

    override fun setAlpha(alpha: Int) {
        paint.alpha = alpha
        wrapped.alpha = alpha
    }

    override fun setColorFilter(colorFilter: ColorFilter?) {
        paint.colorFilter = colorFilter
        wrapped.colorFilter = colorFilter
    }

    @Deprecated("Deprecated in Java")
    override fun getOpacity(): Int = PixelFormat.TRANSLUCENT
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

    private fun orientationForAngle(angleDeg: Double): GradientDrawable.Orientation? {
        val rounded = Math.round(angleDeg)
        if (Math.abs(angleDeg - rounded) > 1e-3) return null
        val norm = ((rounded.toInt() % 360) + 360) % 360
        return when (norm) {
            0 -> GradientDrawable.Orientation.BOTTOM_TOP
            45 -> GradientDrawable.Orientation.BL_TR
            90 -> GradientDrawable.Orientation.LEFT_RIGHT
            135 -> GradientDrawable.Orientation.TL_BR
            180 -> GradientDrawable.Orientation.TOP_BOTTOM
            225 -> GradientDrawable.Orientation.TR_BL
            270 -> GradientDrawable.Orientation.RIGHT_LEFT
            315 -> GradientDrawable.Orientation.BR_TL
            else -> null
        }
    }

    /** Extracts (orientation, [c0, c1]) for a 2-stop un-offset CSS linear-gradient on an 8-way angle, else null. */
    private fun trySimpleLinearGradient(img: Any?): Pair<GradientDrawable.Orientation, IntArray>? {
        val lg = img as? LinearGradient ?: return null
        val stops = lg.colorStops?.storage ?: return null
        if (stops.size != 2) return null
        val orientation = orientationForAngle(Math.toDegrees(lg.angle ?: Math.PI)) ?: return null
        val s0 = stops[0] ?: return null
        val s1 = stops[1] ?: return null
        if (jsGet(s0, "offset") != null || jsGet(s1, "offset") != null) return null
        val c0 = (jsGet(s0, "color") as? Color)?.android?.toLong()?.toInt() ?: return null
        val c1 = (jsGet(s1, "color") as? Color)?.android?.toLong()?.toInt() ?: return null
        return Pair(orientation, intArrayOf(c0, c1))
    }

    /** Packs CSSBoxShadow[] directly into the 6-int stride array expected by BoxShadowDrawable / FastBoxShadowDrawable. */
    private fun packBoxShadows(boxShadows: JSArray<Any?>?): IntArray? {
        val storage = boxShadows?.storage ?: return null
        val n = storage.size
        if (n == 0) return null
        val out = IntArray(n * 6)
        for (i in 0 until n) {
            val s = storage[i] ?: continue
            val base = i * 6
            out[base] = (jsGet(s, "color") as? Color)?.android?.toLong()?.toInt() ?: 0
            out[base + 1] = jsConvertedNumberOrZero(jsGet(s, "spreadRadius")).toLong().toInt()
            out[base + 2] = jsConvertedNumberOrZero(jsGet(s, "blurRadius")).toLong().toInt()
            out[base + 3] = jsConvertedNumberOrZero(jsGet(s, "offsetX")).toLong().toInt()
            out[base + 4] = jsConvertedNumberOrZero(jsGet(s, "offsetY")).toLong().toInt()
            out[base + 5] = if (jsTruthy(jsGet(s, "inset"))) 1 else 0
        }
        return out
    }

    private fun applyBoxShadowWrapper(
        nativeView: AndroidView,
        inner: Drawable,
        hasBorderRadius: Boolean,
        tl: Double,
        tr: Double,
        br: Double,
        bl: Double,
        boxShadows: JSArray<Any?>?,
    ) {
        val packed = packBoxShadows(boxShadows)
        if (packed == null) {
            if (nativeView.background !== inner) nativeView.background = inner
            return
        }
        val radii = if (hasBorderRadius) {
            floatArrayOf(
                tl.toFloat(), tl.toFloat(),
                tr.toFloat(), tr.toFloat(),
                br.toFloat(), br.toFloat(),
                bl.toFloat(), bl.toFloat(),
            )
        } else null
        nativeView.background = FastBoxShadowDrawable(inner, radii, packed)
        val parent = nativeView.parent as? ViewGroup
        if (parent != null) {
            parent.clipChildren = false
            parent.clipToPadding = false
        }
    }

    /**
     * Hardware-accelerated background & border application for Android Views.
     * Covers solid colors, border radii, uniform borders, straight-edge non-uniform borders
     * (EdgeBorderDrawable), 2-stop 8-way linear gradients (GradientDrawable), and box-shadows
     * (FastBoxShadowDrawable) without allocating BorderDrawable's 26 objects + Skia paths.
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
        val existingRaw = nativeView.background
        val existing = when (existingRaw) {
            is FastBoxShadowDrawable -> existingRaw.wrapped
            is BoxShadowDrawable -> existingRaw.wrappedDrawable
            else -> existingRaw
        }

        var cachedTag = nativeView.getTag(CACHED_DRAWABLE_TAG)
        if (cachedTag == null && existing != null &&
            existing !is ColorDrawable && existing !is BorderDrawable &&
            existing !is GradientDrawable && existing !is EdgeBorderDrawable
        ) {
            cachedTag = existing
            nativeView.setTag(CACHED_DRAWABLE_TAG, existing)
        } else if (cachedTag == null) {
            cachedTag = NO_ORIGINAL_DRAWABLE
        }
        val originalDrawable = if (cachedTag === NO_ORIGINAL_DRAWABLE) null else cachedTag as? Drawable

        val clearFlags = background.clearFlags.toLong().toInt()
        if ((clearFlags and BackgroundClearFlags.CLEAR_BOX_SHADOW.toLong().toInt()) != 0 && existingRaw != null) {
            nativeView.background = originalDrawable
        }

        val img = background.image
        val hasImage = img != null && (img !is String || (img.isNotEmpty() && img != "none"))
        val simpleGradient = if (hasImage) trySimpleLinearGradient(img) else null
        val hasComplexImage = hasImage && simpleGradient == null
        val clip = background.clipPath
        val hasClip = clip != null && (clip !is String || clip.isNotEmpty())
        val hasBoxShadows = background.hasBoxShadows()
        val isRound = background.cornerShape == CoreTypes.CornerShape.round

        val btw = background.borderTopWidth
        val brw = background.borderRightWidth
        val bbw = background.borderBottomWidth
        val blw = background.borderLeftWidth
        val hasBorderWidth = btw > 0.0 || brw > 0.0 || bbw > 0.0 || blw > 0.0
        val uniformBorder = !hasBorderWidth || (btw == brw && btw == bbw && btw == blw && isUniformBorderColor(background))

        val tl = background.borderTopLeftRadius
        val tr = background.borderTopRightRadius
        val br = background.borderBottomRightRadius
        val bl = background.borderBottomLeftRadius
        val hasBorderRadius = tl > 0.0 || tr > 0.0 || br > 0.0 || bl > 0.0
        val bgColor = background.color

        val canUseGradientFastPath = !hasComplexImage && !hasClip && isRound && uniformBorder
        val canUseEdgeBorderFastPath = !hasImage && !hasClip && isRound && hasBorderWidth && !uniformBorder && !hasBorderRadius

        if (canUseGradientFastPath) {
            if (simpleGradient == null && !hasBorderWidth && !hasBorderRadius && bgColor == null && !hasBoxShadows) {
                if (nativeView.background !== originalDrawable) {
                    nativeView.background = originalDrawable
                }
            } else if (simpleGradient == null && !hasBorderWidth && !hasBorderRadius && !hasBoxShadows && bgColor != null && !view.needsNativeDrawableFill) {
                val argb = bgColor.android.toLong().toInt()
                if (existingRaw !is ColorDrawable || existingRaw.color != argb) {
                    nativeView.setBackgroundColor(argb)
                }
            } else if (simpleGradient != null || !view.needsNativeDrawableFill || hasBorderWidth || hasBorderRadius || hasBoxShadows) {
                val gd: GradientDrawable = if (simpleGradient != null) {
                    GradientDrawable(simpleGradient.first, simpleGradient.second).also {
                        it.shape = GradientDrawable.RECTANGLE
                    }
                } else {
                    (existing as? GradientDrawable)?.also {
                        it.setColor(bgColor?.android?.toLong()?.toInt() ?: 0)
                    } ?: GradientDrawable().also {
                        it.shape = GradientDrawable.RECTANGLE
                        it.setColor(bgColor?.android?.toLong()?.toInt() ?: 0)
                    }
                }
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
                if (hasBoxShadows) {
                    applyBoxShadowWrapper(nativeView, gd, hasBorderRadius, tl, tr, br, bl, background.getBoxShadows_())
                } else if (nativeView.background !== gd) {
                    nativeView.background = gd
                }
            } else {
                view._applyBackground(background, existing is BorderDrawable, true, existing)
            }
        } else if (canUseEdgeBorderFastPath) {
            val ed = (existing as? EdgeBorderDrawable) ?: EdgeBorderDrawable()
            ed.bgColor = bgColor?.android?.toLong()?.toInt() ?: 0
            ed.topW = btw.toFloat()
            ed.rightW = brw.toFloat()
            ed.bottomW = bbw.toFloat()
            ed.leftW = blw.toFloat()
            ed.topColor = background.borderTopColor?.android?.toLong()?.toInt() ?: -16777216
            ed.rightColor = background.borderRightColor?.android?.toLong()?.toInt() ?: -16777216
            ed.bottomColor = background.borderBottomColor?.android?.toLong()?.toInt() ?: -16777216
            ed.leftColor = background.borderLeftColor?.android?.toLong()?.toInt() ?: -16777216
            ed.invalidateSelf()
            if (hasBoxShadows) {
                applyBoxShadowWrapper(nativeView, ed, false, 0.0, 0.0, 0.0, 0.0, background.getBoxShadows_())
            } else if (nativeView.background !== ed) {
                nativeView.background = ed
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
        "flex-start" -> 0
        "flex-end" -> 1
        "center" -> 2
        "baseline" -> 3
        "stretch" -> 4
        else -> -1
    }

    /** Typed direct FlexboxLayout._updateNativeLayoutParams (eliminates jsGet/jsSet reflection on LayoutParams). */
    fun flexboxUpdateNativeLayoutParams(layout: FlexboxLayout, child: View?) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(layout, jsPatchClass<FlexboxLayout>(), "_updateNativeLayoutParams")
            if (patch != null) {
                JSPatches.call(patch, layout, child)
                return
            }
        }
        if (child == null) return
        val nativeChild = (child.nativeViewProtected as? AndroidView) ?: return
        val lp = nativeChild.layoutParams as? NativeFlexboxLayout.LayoutParams ?: return
        val style = child.style
        if (style != null) {
            val st = style.jsExpando?._storage
            if (st != null && st.isNotEmpty()) {
                val orderKey = Core_ui_layouts_flexbox_layout_flexbox_layout_common.orderProperty.key
                val order = if (orderKey != null) jsConvertedNumberOrNull(st[orderKey.key])?.toInt() ?: 1 else 1
                val flexGrowKey = Core_ui_layouts_flexbox_layout_flexbox_layout_common.flexGrowProperty.key
                val flexGrow = if (flexGrowKey != null) jsConvertedNumberOrNull(st[flexGrowKey.key])?.toFloat() ?: 0f else 0f
                val flexShrinkKey = Core_ui_layouts_flexbox_layout_flexbox_layout_common.flexShrinkProperty.key
                val flexShrink = if (flexShrinkKey != null) jsConvertedNumberOrNull(st[flexShrinkKey.key])?.toFloat() ?: 1f else 1f
                val wrapBeforeKey = Core_ui_layouts_flexbox_layout_flexbox_layout_common.flexWrapBeforeProperty.key
                val wrapBefore = if (wrapBeforeKey != null) jsTruthy(st[wrapBeforeKey.key]) else false
                val alignSelfKey = Core_ui_layouts_flexbox_layout_flexbox_layout_common.alignSelfProperty.key
                val alignSelf = if (alignSelfKey != null) alignSelfToInt(st[alignSelfKey.key] as? String) else -1
                if (lp.order != order || lp.flexGrow != flexGrow || lp.flexShrink != flexShrink ||
                    lp.wrapBefore != wrapBefore || lp.alignSelf != alignSelf
                ) {
                    lp.order = order
                    lp.flexGrow = flexGrow
                    lp.flexShrink = flexShrink
                    lp.wrapBefore = wrapBefore
                    lp.alignSelf = alignSelf
                    nativeChild.layoutParams = lp
                }
            }
        }
    }
}
