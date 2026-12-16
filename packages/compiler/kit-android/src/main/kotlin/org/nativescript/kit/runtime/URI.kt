package org.nativescript.kit

// ECMA-262's URI functions (§19.2.6): UTF-8 percent-encoding over UTF-16 code
// units. A lone surrogate or a malformed escape throws a URIError.

private const val UNRESERVED_MARKS = "-_.!~*'()"
private const val RESERVED_AND_HASH = ";/?:@&=+$,#"

private fun isAlphaNumeric(c: Char): Boolean = c in '0'..'9' || c in 'A'..'Z' || c in 'a'..'z'

private fun asciiHexDigit(c: Char): Int = when (c) {
    in '0'..'9' -> c.code - '0'.code
    in 'A'..'F' -> c.code - 'A'.code + 10
    in 'a'..'f' -> c.code - 'a'.code + 10
    else -> -1
}

private fun encode(s: String, keep: (Char) -> Boolean): String {
    val out = StringBuilder()
    var i = 0
    while (i < s.length) {
        val c = s[i]
        if (keep(c)) { out.append(c); i++; continue }
        val scalar: Int
        if (c.isHighSurrogate()) {
            if (i + 1 >= s.length || !s[i + 1].isLowSurrogate()) throw JSException(JSURIError("URI malformed"))
            scalar = Character.toCodePoint(c, s[i + 1])
            i += 2
        } else if (c.isLowSurrogate()) {
            throw JSException(JSURIError("URI malformed"))
        } else {
            scalar = c.code
            i++
        }
        for (b in String(Character.toChars(scalar)).toByteArray(Charsets.UTF_8)) out.append('%').append(String.format("%02X", b.toInt() and 0xFF))
    }
    return out.toString()
}

private fun decode(s: String, reserved: String): String {
    val out = StringBuilder()
    fun hexByte(at: Int): Int? {
        if (at + 2 >= s.length || s[at] != '%') return null
        val hi = asciiHexDigit(s[at + 1])
        val lo = asciiHexDigit(s[at + 2])
        return if (hi < 0 || lo < 0) null else (hi shl 4) or lo
    }
    var i = 0
    while (i < s.length) {
        if (s[i] != '%') { out.append(s[i]); i++; continue }
        val first = hexByte(i) ?: throw JSException(JSURIError("URI malformed"))
        if (first < 0x80) {
            if (reserved.indexOf(first.toChar()) >= 0) out.append(s, i, i + 3) else out.append(first.toChar())
            i += 3
            continue
        }
        val count: Int
        var v: Int
        val minV: Int
        when {
            first < 0xC0 -> throw JSException(JSURIError("URI malformed"))
            first < 0xE0 -> { count = 2; v = first and 0x1F; minV = 0x80 }
            first < 0xF0 -> { count = 3; v = first and 0x0F; minV = 0x800 }
            first < 0xF8 -> { count = 4; v = first and 0x07; minV = 0x10000 }
            else -> throw JSException(JSURIError("URI malformed"))
        }
        for (k in 1 until count) {
            val b = hexByte(i + 3 * k) ?: throw JSException(JSURIError("URI malformed"))
            if (b and 0xC0 != 0x80) throw JSException(JSURIError("URI malformed"))
            v = (v shl 6) or (b and 0x3F)
        }
        if (v < minV || v > 0x10FFFF || (v in 0xD800..0xDFFF)) {
            throw JSException(JSURIError("URI malformed"))
        }
        if (v < 0x10000) {
            out.append(v.toChar())
        } else {
            val l = v - 0x10000
            out.append((0xD800 + (l ushr 10)).toChar())
            out.append((0xDC00 + (l and 0x3FF)).toChar())
        }
        i += 3 * count
    }
    return out.toString()
}

fun jsEncodeURIComponent(s: String): String = encode(s) { isAlphaNumeric(it) || UNRESERVED_MARKS.indexOf(it) >= 0 }

fun jsEncodeURI(s: String): String = encode(s) { isAlphaNumeric(it) || UNRESERVED_MARKS.indexOf(it) >= 0 || RESERVED_AND_HASH.indexOf(it) >= 0 }

fun jsDecodeURIComponent(s: String): String = decode(s, "")

fun jsDecodeURI(s: String): String = decode(s, RESERVED_AND_HASH)
