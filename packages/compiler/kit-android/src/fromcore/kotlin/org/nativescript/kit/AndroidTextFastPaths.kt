package org.nativescript.kit

import android.graphics.Typeface
import android.text.TextUtils
import android.view.Gravity
import android.view.View as AndroidView
import android.widget.TextView
import androidx.annotation.UiThread
import java.util.WeakHashMap
import org.nativescript.widgets.StyleableTextView

/**
 * Text/Label subsystem fast paths for Android:
 * - TextBase._setNativeText: direct typed TextView.setText (eliminates 5-overload Java reflection
 *   and redundant StyleableTextView.setTextStroke(0, 0, 0) + invalidate() when textStroke is unset)
 * - Label.initNativeView: avoids setSingleLine(true)+setEllipsize(END) thrash when textWrap/whiteSpace
 *   is already "normal", and caches constant StyleableTextView defaults
 * - Font.createTypeface: caches (fontFamily, fontWeight, isItalic) -> Typeface
 */
@UiThread
object AndroidTextFastPaths {
    private val viewsWithTextStroke = WeakHashMap<TextView, Boolean>()

    private data class TypefaceKey(
        val family: String,
        val weight: String,
        val isItalic: Boolean,
    )

    private val typefaceCache = HashMap<TypefaceKey, Typeface>(32)
    private var textTransformInited = false
    private var rtlSupportCached: Boolean? = null

    private class TextViewDefaults(
        val transformationMethod: android.text.method.TransformationMethod?,
        val movementMethod: android.text.method.MovementMethod?,
        val minHeight: Double,
        val maxHeight: Double,
        val minLines: Double,
        val maxLines: Double,
    )

    private var styleableDefaults: TextViewDefaults? = null

    fun labelInitNativeView(label: Label) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(label, jsPatchClass<Label>(), "initNativeView")
            if (patch != null) {
                JSPatches.call(patch, label)
                return
            }
        }
        val tv = (label.nativeTextViewProtected as? StyleableTextView) ?: return
        // Fast inline of View.initNativeView + TextBase.initNativeView + Label.initNativeView.
        if (label.needsOnLayoutChangeListener()) {
            label.setOnLayoutChangeListener()
        }
        if (label.insetListenerIsSet != true && label.needsInsetListener()) {
            label.setInsetListener()
        }
        if (!textTransformInited) {
            textTransformInited = true
            Core_ui_text_base_index.initializeTextTransformation()
        }
        tv.includeFontPadding = false
        val defs = styleableDefaults ?: TextViewDefaults(
            transformationMethod = tv.transformationMethod,
            movementMethod = tv.movementMethod,
            minHeight = tv.minHeight.toDouble(),
            maxHeight = tv.maxHeight.toDouble(),
            minLines = tv.minLines.toDouble(),
            maxLines = tv.maxLines.toDouble(),
        ).also { styleableDefaults = it }
        label._defaultTransformationMethod = defs.transformationMethod
        label._defaultMovementMethod = defs.movementMethod
        label._minHeight = defs.minHeight
        label._maxHeight = defs.maxHeight
        label._minLines = defs.minLines
        label._maxLines = defs.maxLines

        val rtl = rtlSupportCached ?: org.nativescript.kit.layout.hasRtlSupport().also { rtlSupportCached = it }
        if (rtl && label._isManualRtlTextStyleNeeded == true) {
            tv.textAlignment = AndroidView.TEXT_ALIGNMENT_VIEW_START
        }

        // Skip setSingleLine(true) + setEllipsize(END) if whiteSpace is already "normal" (textWrap = true),
        // since whiteSpaceProperty_setNative would immediately undo both.
        val wsKey = Core_ui_text_base_text_base_common.whiteSpaceProperty.key
        val ws = if (wsKey != null) label.style?.jsExpando?._storage?.get(wsKey.key) as? String else null
        if (ws != "normal") {
            val isRtl = label.direction == CoreTypes.LayoutDirection.rtl
            tv.setSingleLine(true)
            tv.ellipsize = if (isRtl) TextUtils.TruncateAt.START else TextUtils.TruncateAt.END
        }
        tv.gravity = Gravity.CENTER_VERTICAL
    }

    fun textBaseSetNativeText(tb: TextBase, reset: Boolean = false) {
        if (JSPatches.any) {
            val patch = JSPatches.replacement(tb, jsPatchClass<TextBase>(), "_setNativeText")
            if (patch != null) {
                JSPatches.call(patch, tb, reset)
                return
            }
        }
        val tv = (tb.nativeTextViewProtected as? TextView) ?: return
        if (reset) {
            tv.text = null
            return
        }

        val tbStorage = tb.jsExpando?._storage
        val ftKey = Core_ui_text_base_text_base_common.formattedTextProperty.key
        val ft = if (tbStorage != null && ftKey != null) tbStorage[ftKey.key] as? FormattedString else null

        val transformedText: CharSequence
        if (ft != null) {
            transformedText = (tb.createFormattedTextNative(ft) as? CharSequence) ?: ""
        } else {
            val textKey = Core_ui_text_base_text_base_common.textProperty.key
            val rawText = if (tbStorage != null && textKey != null) tbStorage[textKey.key] else null
            val stringValue = when (rawText) {
                null, JSNull -> ""
                is String -> rawText
                else -> jsToString(rawText)
            }
            val styleStorage = tb.style?.jsExpando?._storage
            val ttKey = Core_ui_text_base_text_base_common.textTransformProperty.key
            val tt = if (styleStorage != null && ttKey != null) styleStorage[ttKey.key] as? String else null
            transformedText = if (tt == null || tt == "initial" || tt == "none") {
                stringValue
            } else {
                Core_ui_text_base_index.getTransformedText(stringValue, tt) ?: stringValue
            }
        }

        val styleStorage = tb.style?.jsExpando?._storage
        val strokeKey = Core_ui_text_base_text_base_common.textStrokeProperty.key
        val stroke = if (styleStorage != null && strokeKey != null) styleStorage[strokeKey.key] else null
        if (stroke != null && stroke !== JSNull) {
            if (tv is StyleableTextView) {
                val widthPx = Length.toDevicePixels(jsGet(stroke, "width"), null).toLong().toInt()
                val strokeColor = jsCastCarried(jsGet(stroke, "color"), Color::class.java).android.toLong().toInt()
                val textColor = tb.style?.color?.android?.toLong()?.toInt() ?: 0
                tv.setTextStroke(widthPx, strokeColor, textColor)
                viewsWithTextStroke[tv] = true
            }
        } else if (viewsWithTextStroke.remove(tv) == true && tv is StyleableTextView) {
            tv.setTextStroke(0, 0, 0)
        }

        tv.text = transformedText
    }

    fun fontCreateTypeface(font: Font__font_android?): Typeface? {
        if (font == null) return Typeface.SANS_SERIF
        val family = font.fontFamily ?: ""
        val weightObj = font.fontWeight
        val weightStr = when (weightObj) {
            null -> "normal"
            is String -> weightObj
            is Double -> weightObj.toInt().toString()
            else -> weightObj.toString()
        }
        val italic = font.isItalic
        val key = TypefaceKey(family, weightStr, italic)
        typefaceCache[key]?.let { return it }

        val fontWeightNum = Core_ui_styling_font_common.getNumericFontWeight(weightObj).toLong().toInt()
        var result: Typeface? = null
        if (family.isNotEmpty()) {
            val fontFamilies = Core_ui_styling_font_common.parseFontFamily(family)
            if (fontFamilies != null) {
                val count = fontFamilies.length.toInt()
                for (i in 0 until count) {
                    val f = fontFamilies.element(i.toDouble()) ?: continue
                    result = when (f.lowercase()) {
                        genericFontFamilies.serif -> Typeface.create(Typeface.SERIF, fontWeightNum, italic)
                        genericFontFamilies.sansSerif, genericFontFamilies.system -> Typeface.create(Typeface.SANS_SERIF, fontWeightNum, italic)
                        genericFontFamilies.monospace -> Typeface.create(Typeface.MONOSPACE, fontWeightNum, italic)
                        else -> {
                            val loaded = Core_ui_styling_font.loadFontFromFile(f, font)
                            if (loaded != null) Typeface.create(loaded, fontWeightNum, italic) else null
                        }
                    }
                    if (result != null) break
                }
            }
        }
        val finalTf = result ?: Typeface.create(Typeface.SANS_SERIF, fontWeightNum, italic)
        typefaceCache[key] = finalTf
        return finalTf
    }
}
