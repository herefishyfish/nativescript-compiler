package org.nativescript.kit

import java.text.Collator
import java.util.Locale

// String and Math members whose JavaScript behavior differs from Kotlin's. Kotlin strings
// index UTF-16 code units, as JavaScript's do.

private val ASCII_CHARS = Array(128) { it.toChar().toString() }

private inline fun singleChar(c: Char): String = if (c.code < 128) ASCII_CHARS[c.code] else c.toString()

private fun clampIndex(v: Double, count: Int): Int {
    val k = v.toInt()
    return if (k <= 0) 0 else if (k >= count) count else k
}

/** Compares strings by UTF-16 code units, as JavaScript's `<` does: -1, 0 or 1. */
fun jsCompare(a: String, b: String): Int = a.compareTo(b).let { if (it < 0) -1 else if (it > 0) 1 else 0 }

fun jsIncludes(s: String, search: String, position: Double? = null): Boolean = s.indexOf(search, if (position == null) 0 else clampIndex(position, s.length)) >= 0

fun jsStartsWith(s: String, search: String, position: Double? = null): Boolean = s.startsWith(search, if (position == null) 0 else clampIndex(position, s.length))

fun jsEndsWith(s: String, search: String, endPosition: Double? = null): Boolean {
    val end = if (endPosition == null) s.length else clampIndex(endPosition, s.length)
    return search.length <= end && s.regionMatches(end - search.length, search, 0, search.length)
}

fun jsIndexOf(s: String, search: String, position: Double? = null): Double {
    val start = if (position == null) 0 else clampIndex(position, s.length)
    if (search.isEmpty()) return start.toDouble()
    return s.indexOf(search, start).toDouble()
}

fun jsLastIndexOf(s: String, search: String, fromIndex: Double? = null): Double {
    var start = s.length - search.length
    // A NaN or missing position searches from the end.
    if (fromIndex != null && !fromIndex.isNaN()) start = minOf(start, maxOf(0.0, minOf(s.length.toDouble(), fromIndex)).toInt())
    return if (start < 0) -1.0 else s.lastIndexOf(search, start).toDouble()
}

/** `s.slice(start, end)`: negative indexes count from the end; out-of-range clamps. */
fun jsSlice(s: String, start: Double = 0.0, end: Double? = null): String {
    val len = s.length
    val a = if (start >= 0.0) { val k = start.toInt(); if (k >= len) len else k } else jsRelativeIndex(start, len)
    val b = if (end == null) len else if (end >= 0.0) { val k = end.toInt(); if (k >= len) len else k } else jsRelativeIndex(end, len)
    return if (a < b) s.substring(a, b) else ""
}

/** `s.substring(a, b)`: negative and NaN are 0, and the bounds swap if reversed. */
fun jsSubstring(s: String, start: Double, end: Double? = null): String {
    var a = clampIndex(start, s.length)
    var b = if (end == null) s.length else clampIndex(end, s.length)
    if (a > b) { val t = a; a = b; b = t }
    return s.substring(a, b)
}

/** `s.substr(start, length)`: a negative start counts from the end. */
fun jsSubstr(s: String, start: Double, length: Double? = null): String {
    val a = jsRelativeIndex(start, s.length)
    val n = if (length == null) s.length - a else maxOf(0.0, minOf(jsToIntegerOrInfinity(length), (s.length - a).toDouble())).toInt()
    return s.substring(a, a + n)
}

fun jsCharAt(s: String, index: Double): String {
    val i = index.toInt()
    return if (i >= 0 && i < s.length) singleChar(s[i]) else ""
}

/** `s[index]`: undefined (null) past either end or at a fractional index, where `charAt` gives "". */
fun jsCharAtOrNull(s: String, index: Double): String? {
    val i = index.toInt()
    return if (i >= 0 && i < s.length && i.toDouble() == index) singleChar(s[i]) else null
}

fun jsCharCodeAt(s: String, index: Double): Double {
    val i = index.toInt()
    return if (i >= 0 && i < s.length) s[i].code.toDouble() else Double.NaN
}

fun jsCodePointAt(s: String, index: Double): Double? {
    val i = index.toInt()
    if (i < 0 || i >= s.length) return null
    val c = s[i]
    if (!Character.isHighSurrogate(c) || i + 1 >= s.length) return c.code.toDouble()
    val lo = s[i + 1]
    return (if (Character.isLowSurrogate(lo)) Character.toCodePoint(c, lo) else c.code).toDouble()
}

fun jsStringAt(s: String, index: Double): String? {
    var i = index.toInt()
    if (i < 0) {
        if (index <= -2_147_483_648.0) return null
        i += s.length
    }
    return if (i >= 0 && i < s.length) singleChar(s[i]) else null
}

fun jsFromCharCode(vararg codes: Double): String = String(CharArray(codes.size) { (jsToUint32(codes[it]).toInt() and 0xFFFF).toChar() })

fun jsFromCodePoint(vararg points: Double): String {
    val out = StringBuilder()
    for (p in points) {
        if (p < 0 || p > 0x10FFFF || p != Math.floor(p)) throw JSException(JSRangeError("Invalid code point ${jsNumberToString(p)}"))
        out.appendCodePoint(p.toInt())
    }
    return out.toString()
}

/** What `for (const c of s)` visits: code points, a surrogate pair together. */
fun jsCodePoints(s: String): List<String> {
    val out = ArrayList<String>()
    var i = 0
    while (i < s.length) {
        val n = Character.charCount(s.codePointAt(i))
        out.add(s.substring(i, i + n))
        i += n
    }
    return out
}

/** `s.split(separator, limit)` with a string separator. */
fun jsSplit(s: String, separator: String?, limit: Double? = null): JSArray<String> {
    val max = if (limit == null) Long.MAX_VALUE else jsToUint32(limit)
    if (separator == null) return JSArray(if (max > 0) listOf(s) else emptyList())
    val parts = ArrayList<String>()
    if (max == 0L) return JSArray(parts)
    if (separator.isEmpty()) {
        for (c in s) { if (parts.size >= max) break; parts.add(c.toString()) }
        return JSArray(parts)
    }
    var start = 0
    while (parts.size < max) {
        val i = s.indexOf(separator, start)
        if (i < 0) break
        parts.add(s.substring(start, i))
        start = i + separator.length
    }
    if (parts.size < max) parts.add(s.substring(start))
    return JSArray(parts)
}

/** GetSubstitution for a string pattern: `$$`, `$&`, `` $` `` and `$'`. */
private fun substitute(template: String, matched: String, position: Int, s: String): String {
    if (!template.contains('$')) return template
    val out = StringBuilder()
    var i = 0
    while (i < template.length) {
        val c = template[i]
        if (c == '$' && i + 1 < template.length) {
            when (template[i + 1]) {
                '$' -> { out.append('$'); i += 2; continue }
                '&' -> { out.append(matched); i += 2; continue }
                '`' -> { out.append(s, 0, position); i += 2; continue }
                '\'' -> { out.append(s, minOf(s.length, position + matched.length), s.length); i += 2; continue }
            }
        }
        out.append(c)
        i++
    }
    return out.toString()
}

/** `s.replace(a, b)` with a string pattern replaces the first match only. */
fun jsReplace(s: String, pattern: String, replacement: String): String {
    val i = s.indexOf(pattern)
    if (i < 0) return s
    return s.substring(0, i) + substitute(replacement, pattern, i, s) + s.substring(i + pattern.length)
}

fun jsReplaceAll(s: String, pattern: String, replacement: String): String {
    val positions = ArrayList<Int>()
    if (pattern.isEmpty()) for (i in 0..s.length) positions.add(i)
    else {
        var i = s.indexOf(pattern)
        while (i >= 0) { positions.add(i); i = s.indexOf(pattern, i + pattern.length) }
    }
    val out = StringBuilder()
    var end = 0
    for (p in positions) {
        out.append(s, end, p)
        out.append(substitute(replacement, pattern, p, s))
        end = p + pattern.length
    }
    out.append(s, minOf(end, s.length), s.length)
    return out.toString()
}

private const val JS_MAX_STRING_LENGTH = 536_870_888.0

private fun jsPadding(s: String, length: Double, fill: String): String {
    val target = jsToIntegerOrInfinity(length)
    val have = s.length.toDouble()
    if (target <= have || fill.isEmpty()) return ""
    if (target > JS_MAX_STRING_LENGTH) throw JSException(JSRangeError("Invalid string length"))
    val missing = (target - have).toInt()
    return fill.repeat(missing / fill.length + 1).substring(0, missing)
}

fun jsPadStart(s: String, length: Double, fill: String = " "): String = jsPadding(s, length, fill) + s
fun jsPadStart(s: String, length: Double, fill: Any?): String = jsPadding(s, length, if (fill == null) " " else jsToStringThrowing(fill)) + s

fun jsPadEnd(s: String, length: Double, fill: String = " "): String = s + jsPadding(s, length, fill)
fun jsPadEnd(s: String, length: Double, fill: Any?): String = s + jsPadding(s, length, if (fill == null) " " else jsToStringThrowing(fill))

fun jsRepeat(s: String, count: Double): String {
    if (count < 0 || count.isInfinite()) throw JSException(JSRangeError("Invalid count value: ${jsNumberToString(count)}"))
    return s.repeat(jsToIntegerOrInfinity(count).toInt())
}

private fun isWhitespace(c: Char): Boolean = when (c.code) {
    0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF -> true
    in 0x2000..0x200A -> true
    else -> false
}

fun jsTrimStart(s: String): String = s.trimStart(::isWhitespace)
fun jsTrimEnd(s: String): String = s.trimEnd(::isWhitespace)
fun jsTrim(s: String): String = s.trim(::isWhitespace)

private val collator: Collator by lazy { Collator.getInstance(Locale.ENGLISH) }

fun jsLocaleCompare(a: String, b: String): Double = collator.compare(a, b).let { if (it < 0) -1.0 else if (it > 0) 1.0 else 0.0 }

/** `s.toUpperCase()`: locale-independent, as JavaScript's is. */
fun jsUpperCase(s: String): String = s.uppercase(Locale.ROOT)
fun jsLowerCase(s: String): String = s.lowercase(Locale.ROOT)

// Math and Number

/** `Math.round`: halves round toward +∞, and -0.5…-0 round to -0. */
fun jsRound(value: Double): Double {
    if (value.isNaN() || value.isInfinite()) return value
    val floor = Math.floor(value)
    val r = if (value - floor >= 0.5) floor + 1 else floor
    return if (r == 0.0 && (value < 0 || 1.0 / value < 0)) -0.0 else r
}

fun jsSign(x: Double): Double = if (x.isNaN()) Double.NaN else if (x > 0) 1.0 else if (x < 0) -1.0 else x
fun jsFround(x: Double): Double = x.toFloat().toDouble()
fun jsImul(a: Double, b: Double): Double = (jsToInt32(a) * jsToInt32(b)).toDouble()
fun jsClz32(x: Double): Double = Integer.numberOfLeadingZeros(jsToInt32(x)).toDouble()
fun jsTrunc(x: Double): Double = if (x < 0) Math.ceil(x) else Math.floor(x)

fun jsHypot(vararg values: Double): Double {
    if (values.any { it.isInfinite() }) return Double.POSITIVE_INFINITY
    if (values.any { it.isNaN() }) return Double.NaN
    return Math.sqrt(values.sumOf { it * it })
}

/** `**` and `Math.pow`: 1 ** NaN and (±1) ** ±Infinity are NaN in JavaScript. */
fun jsPow(base: Double, exponent: Double): Double {
    if (exponent.isNaN()) return Double.NaN
    if (Math.abs(base) == 1.0 && exponent.isInfinite()) return Double.NaN
    val approx = Math.pow(base, exponent)
    if (exponent != Math.rint(exponent) || Math.abs(exponent) > 64 || base == 0.0 || base.isInfinite() || base.isNaN() || approx == 0.0 || approx.isInfinite()) return approx
    return nearestPower(base, exponent.toInt(), approx)
}

/**
 * The double nearest base^n, from an approximation an ulp or two off: JavaScript engines' pow
 * rounds integer powers correctly (`10 ** -5 === 1e-5`), where the JVM's may not.
 */
private fun nearestPower(base: Double, n: Int, approx: Double): Double {
    val p = java.math.BigDecimal(Math.abs(base)).pow(Math.abs(n))
    val negative = base < 0 && n % 2 != 0
    var c = Math.abs(approx)
    val two = java.math.BigDecimal(2)
    // x against a bound m, x = p or 1/p: 1/p < m ⇔ 1 < m·p.
    val compare = { m: java.math.BigDecimal -> if (n >= 0) p.compareTo(m) else java.math.BigDecimal.ONE.compareTo(m.multiply(p)) }
    repeat(4) {
        val c0 = java.math.BigDecimal(c)
        val lo = c0.add(java.math.BigDecimal(Math.nextDown(c))).divide(two)
        val hi = c0.add(java.math.BigDecimal(Math.nextUp(c))).divide(two)
        val even = (java.lang.Double.doubleToRawLongBits(c) and 1L) == 0L
        val below = compare(lo)
        val above = compare(hi)
        c = when {
            below < 0 || (below == 0 && !even) -> Math.nextDown(c)
            above > 0 || (above == 0 && !even) -> Math.nextUp(c)
            else -> return if (negative) -c else c
        }
    }
    return if (negative) -c else c
}

/** `Math.max`: NaN wins, +0 beats -0, and no arguments is -Infinity. */
fun jsMathMax(vararg values: Double): Double {
    var out = Double.NEGATIVE_INFINITY
    for (v in values) {
        if (v.isNaN()) return Double.NaN
        if (v > out || (v == 0.0 && out == 0.0 && 1.0 / out < 0)) out = v
    }
    return out
}

fun jsMathMin(vararg values: Double): Double {
    var out = Double.POSITIVE_INFINITY
    for (v in values) {
        if (v.isNaN()) return Double.NaN
        if (v < out || (v == 0.0 && out == 0.0 && 1.0 / v < 0)) out = v
    }
    return out
}

fun jsMathMaxOf(values: Iterable<Double>): Double = jsMathMax(*values.toList().toDoubleArray())
fun jsMathMinOf(values: Iterable<Double>): Double = jsMathMin(*values.toList().toDoubleArray())

fun jsIsInteger(x: Double): Boolean = !x.isNaN() && !x.isInfinite() && Math.floor(x) == x
fun jsIsSafeInteger(x: Double): Boolean = jsIsInteger(x) && Math.abs(x) <= 9007199254740991.0
fun jsIsNaN(x: Double): Boolean = x.isNaN()
fun jsIsFinite(x: Double): Boolean = !x.isNaN() && !x.isInfinite()

/** An array's methods read by name from untyped code (`value.map(fn)` where `value` is `any`): the common read-only ones; results are untyped arrays. */
internal fun jsArrayMethod(array: JSArray<*>, key: String): JSMethod? {
    val elements = { array.storage.toList() }
    fun each(callback: Any?, thisArg: Any? = null, body: (Any?, Any?) -> Boolean) {
        if (!jsIsFunction(callback)) throw JSException(JSTypeError("${jsInspect(callback)} is not a function"))
        for ((i, element) in elements().withIndex()) if (array.jsHoles?.get(i) != true && !body(element, jsCallValue(callback, thisArg, false, element, i.toDouble(), array))) return
    }
    fun arg(args: Array<out Any?>, i: Int) = if (i < args.size) args[i] else null
    return when (key) {
        "map" -> JSMethod { _, args -> val out = ArrayList<Any?>(); each(arg(args, 0), arg(args, 1)) { _, r -> out.add(r); true }; JSArray(out) }
        "filter" -> JSMethod { _, args -> val out = ArrayList<Any?>(); each(arg(args, 0), arg(args, 1)) { e, r -> if (jsTruthy(r)) out.add(e); true }; JSArray(out) }
        "forEach" -> JSMethod { _, args -> each(arg(args, 0), arg(args, 1)) { _, _ -> true }; null }
        "find" -> JSMethod { _, args -> var found: Any? = null; each(arg(args, 0), arg(args, 1)) { e, r -> if (jsTruthy(r)) { found = e; false } else true }; found }
        "some" -> JSMethod { _, args -> var result = false; each(arg(args, 0), arg(args, 1)) { _, r -> if (jsTruthy(r)) { result = true; false } else true }; result }
        "every" -> JSMethod { _, args -> var result = true; each(arg(args, 0), arg(args, 1)) { _, r -> if (!jsTruthy(r)) { result = false; false } else true }; result }
        "includes" -> JSMethod { _, args -> elements().any { jsSameValueZero(it, arg(args, 0)) } }
        "indexOf" -> JSMethod { _, args -> elements().indexOfFirst { jsStrictEquals(it, arg(args, 0)) }.toDouble() }
        "lastIndexOf" -> JSMethod { _, args -> elements().indexOfLast { jsStrictEquals(it, arg(args, 0)) }.toDouble() }
        "findIndex" -> JSMethod { _, args -> var at = -1; var i = 0; each(arg(args, 0)) { _, r -> if (jsTruthy(r)) { at = i; false } else { i++; true } }; at.toDouble() }
        "slice" -> JSMethod { _, args -> val all = elements(); val n = all.size
            fun clamp(v: Any?, d: Int): Int = if (v == null || v === JSNull) d else jsToNumber(v).let { x -> if (x.isNaN()) 0 else if (x < 0) maxOf(0, n + x.toInt()) else minOf(n, x.toInt()) }
            val from = clamp(arg(args, 0), 0); val to = clamp(arg(args, 1), n)
            JSArray(ArrayList(if (from < to) all.subList(from, to) else emptyList())) }
        "concat" -> JSMethod { _, args -> val out = ArrayList<Any?>(elements()); for (a in args) { val b = jsBox(a); if (b is JSArray<*>) out.addAll(b.storage) else out.add(a) }; JSArray(out) }
        "push" -> JSMethod { _, args -> @Suppress("UNCHECKED_CAST") val a = array as JSArray<Any?>; a.pushAll(args.toList()) }
        "join" -> JSMethod { _, args ->
            val separator = arg(args, 0).let { if (it == null || it === JSNull) "," else jsToString(it) }
            elements().joinToString(separator) { if (it == null || it === JSNull) "" else jsToString(it) }
        }
        else -> null
    }
}

/** A string's methods read by name from untyped code (`value.split('/')` where `value` is `any`): the common ones. */
internal fun jsStringMethod(s: String, key: String): JSMethod? {
    fun arg(args: Array<out Any?>, i: Int) = if (i < args.size) args[i] else null
    fun number(args: Array<out Any?>, i: Int): Double? = arg(args, i).let { if (it == null || it === JSNull) null else jsToNumber(it) }
    return when (key) {
        "split" -> JSMethod { _, args ->
            val separator = arg(args, 0)
            if (separator is JSRegExp) jsSplit(s, separator, number(args, 1))
            else jsSplit(s, if (separator == null || separator === JSNull) null else jsToString(separator), number(args, 1))
        }
        "slice" -> JSMethod { _, args -> jsSlice(s, number(args, 0) ?: 0.0, number(args, 1)) }
        "substring" -> JSMethod { _, args -> jsSubstring(s, number(args, 0) ?: 0.0, number(args, 1)) }
        "substr" -> JSMethod { _, args -> jsSubstr(s, number(args, 0) ?: 0.0, number(args, 1)) }
        "search" -> JSMethod { _, args ->
            val pattern = arg(args, 0)
            jsSearch(s, pattern as? JSRegExp ?: JSRegExp(if (pattern == null) "(?:)" else jsToString(pattern)))
        }
        "includes" -> JSMethod { _, args -> jsIncludes(s, jsToString(arg(args, 0)), number(args, 1)) }
        "startsWith" -> JSMethod { _, args -> jsStartsWith(s, jsToString(arg(args, 0)), number(args, 1)) }
        "endsWith" -> JSMethod { _, args -> jsEndsWith(s, jsToString(arg(args, 0)), number(args, 1)) }
        "indexOf" -> JSMethod { _, args -> jsIndexOf(s, jsToString(arg(args, 0)), number(args, 1)) }
        "trim" -> JSMethod { _, _ -> jsTrim(s) }
        "toLowerCase", "toLocaleLowerCase" -> JSMethod { _, _ -> s.lowercase() }
        "toUpperCase", "toLocaleUpperCase" -> JSMethod { _, _ -> s.uppercase() }
        "toString", "valueOf" -> JSMethod { _, _ -> s }
        "replace", "replaceAll" -> JSMethod { _, args ->
            val pattern = arg(args, 0)
            val with = arg(args, 1)
            val all = key == "replaceAll"
            if (pattern is JSRegExp) {
                if (with is String) (if (all) jsReplaceAll(s, pattern, with) else jsReplace(s, pattern, with))
                else { val f = { m: JSMatch -> jsToString(jsCall(with, *(m.values.storage + listOf<Any?>(m.index, m.input)).toTypedArray())) }; if (all) jsReplaceAll(s, pattern, f) else jsReplace(s, pattern, f) }
            } else {
                val text = jsToString(pattern)
                val replacement = if (with is String) with else jsToString(jsCall(with, text))
                if (all) jsReplaceAll(s, text, replacement) else jsReplace(s, text, replacement)
            }
        }
        "match" -> JSMethod { _, args -> (arg(args, 0) as? JSRegExp)?.let { jsMatch(s, it) } }
        "charAt" -> JSMethod { _, args -> jsCharAt(s, number(args, 0) ?: 0.0) }
        "charCodeAt" -> JSMethod { _, args -> jsCharCodeAt(s, number(args, 0) ?: 0.0) }
        "codePointAt" -> JSMethod { _, args -> jsCodePointAt(s, number(args, 0) ?: 0.0) }
        "at" -> JSMethod { _, args -> jsStringAt(s, number(args, 0) ?: 0.0) }
        "concat" -> JSMethod { _, args -> s + args.joinToString("") { jsToString(it) } }
        "localeCompare" -> JSMethod { _, args -> jsLocaleCompare(s, jsToString(arg(args, 0))) }
        "normalize" -> JSMethod { _, args -> jsNormalize(s, arg(args, 0)) }
        "matchAll" -> JSMethod { _, args -> val p = arg(args, 0); jsMatchAll(s, p as? JSRegExp ?: JSRegExp(if (p == null) "(?:)" else jsToString(p), "g")) }
        "lastIndexOf" -> JSMethod { _, args -> jsLastIndexOf(s, jsToString(arg(args, 0)), number(args, 1)) }
        "trimStart" -> JSMethod { _, _ -> jsTrimStart(s) }
        "trimEnd" -> JSMethod { _, _ -> jsTrimEnd(s) }
        "padStart" -> JSMethod { _, args -> jsPadStart(s, number(args, 0) ?: 0.0, arg(args, 1)) }
        "padEnd" -> JSMethod { _, args -> jsPadEnd(s, number(args, 0) ?: 0.0, arg(args, 1)) }
        "repeat" -> JSMethod { _, args -> jsRepeat(s, number(args, 0) ?: 0.0) }
        else -> null
    }
}

/** `s.normalize(form)`: Unicode canonical/compatibility normalization (default `"NFC"`). */
fun jsNormalize(s: String, form: Any? = null): String {
    val f = when (if (form == null) "NFC" else jsToString(form)) {
        "NFC" -> java.text.Normalizer.Form.NFC
        "NFD" -> java.text.Normalizer.Form.NFD
        "NFKC" -> java.text.Normalizer.Form.NFKC
        "NFKD" -> java.text.Normalizer.Form.NFKD
        else -> throw JSException(JSRangeError("The normalization form should be one of NFC, NFD, NFKC, NFKD."))
    }
    return java.text.Normalizer.normalize(s, f)
}

/** `String.fromCharCode.apply(_, codes)`: the codes of an array-like, as numbers. */
fun jsFromCharCodeList(list: Any?): String = jsFromCharCode(*jsListNumbers(list).toDoubleArray())

/** `Math.max.apply(_, xs)`. */
fun jsMathMaxList(list: Any?): Double = jsListNumbers(list).fold(Double.NEGATIVE_INFINITY) { a, b -> if (a.isNaN() || b.isNaN()) Double.NaN else maxOf(a, b) }

/** `Math.min.apply(_, xs)`. */
fun jsMathMinList(list: Any?): Double = jsListNumbers(list).fold(Double.POSITIVE_INFINITY) { a, b -> if (a.isNaN() || b.isNaN()) Double.NaN else minOf(a, b) }

/** The elements of an array-like as numbers, as `apply` spreads them. */
fun jsListNumbers(list: Any?): List<Double> {
    if (jsIsNullish(list)) return emptyList()
    val array = jsBox(list) as? JSArray<*> ?: throw JSException(JSTypeError("CreateListFromArrayLike called on non-object"))
    return array.storage.map { jsToNumber(it) }
}
