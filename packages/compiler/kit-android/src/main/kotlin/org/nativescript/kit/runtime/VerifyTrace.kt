package org.nativescript.kit

import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Thread-safe, zero-overhead-when-disabled behavioral verification trace emitter (`NS_VERIFY_EVENT <json>`).
 * Enabled only in `--verify-trace` verification builds via `_NSVerifyTrace.enable(...)`.
 * Uses a pluggable log sink so `kit-android/runtime` compiles cleanly on both Android and host JVM tests.
 */
object _NSVerifyTrace {
    private val enabledFlag = AtomicBoolean(false)
    private val seqCounter = AtomicInteger(0)
    @Volatile private var sink: (String) -> Unit = { println(it) }
    @Volatile private var routeHandler: ((String) -> Unit)? = null

    @JvmStatic
    val enabled: Boolean
        get() = enabledFlag.get()

    /** Activates native verification tracing, installs the platform log sink, and sets `globalThis.__NS_VERIFY__ = true`. */
    @JvmStatic
    fun enable(logSink: ((String) -> Unit)? = null) {
        if (logSink != null) sink = logSink
        enabledFlag.set(true)
        jsGlobalThis.jsSet("__NS_VERIFY__", true)
    }

    /** Disables verification tracing (primarily for tests). */
    @JvmStatic
    fun disable() {
        enabledFlag.set(false)
        jsGlobalThis.jsSet("__NS_VERIFY__", false)
    }

    /** Registers the active router's handler for in-session `ns-verify://route/<path>` deep-route sweeps. */
    @JvmStatic
    fun registerRouteHandler(handler: (String) -> Unit) {
        routeHandler = handler
    }

    /** Dispatches a `ns-verify://route/<path>` verification URL to the registered router handler. */
    @JvmStatic
    fun handleRouteUrl(rawUrl: String, prefix: String = "ns-verify://route"): Boolean {
        if (!rawUrl.startsWith(prefix)) return false
        val suffix = rawUrl.removePrefix(prefix)
        val routePath = if (suffix.startsWith("/")) suffix else "/$suffix"
        emit("navigation", "verify-route", routePath)
        routeHandler?.invoke(routePath)
        return true
    }

    /** Emits a single-line `NS_VERIFY_EVENT <json>` record when verification tracing is enabled. */
    @JvmStatic
    fun emit(channel: String, action: String, target: String? = null, payloadJson: String? = null) {
        if (!enabledFlag.get()) return
        val seq = seqCounter.incrementAndGet()
        val sb = StringBuilder(128)
        sb.append("NS_VERIFY_EVENT {\"v\":1,\"seq\":").append(seq)
        sb.append(",\"channel\":\"").append(escapeJson(channel)).append('"')
        sb.append(",\"action\":\"").append(escapeJson(action)).append('"')
        if (!target.isNullOrEmpty()) {
            sb.append(",\"target\":\"").append(escapeJson(target)).append('"')
        }
        if (!payloadJson.isNullOrEmpty()) {
            sb.append(",\"payload\":").append(payloadJson)
        }
        sb.append('}')
        sink(sb.toString())
    }

    @JvmStatic
    fun jsonString(value: String): String = "\"${escapeJson(value)}\""

    private fun escapeJson(s: String): String {
        val sb = StringBuilder(s.length)
        for (ch in s) {
            when {
                ch == '\\' -> sb.append("\\\\")
                ch == '"' -> sb.append("\\\"")
                ch == '\n' -> sb.append("\\n")
                ch == '\r' -> sb.append("\\r")
                ch == '\t' -> sb.append("\\t")
                ch == '\b' -> sb.append("\\b")
                ch == '\u000C' -> sb.append("\\f")
                ch.code < 0x20 -> {
                    val hex = ch.code.toString(16)
                    sb.append("\\u")
                    repeat(4 - hex.length) { sb.append('0') }
                    sb.append(hex)
                }
                else -> sb.append(ch)
            }
        }
        return sb.toString()
    }
}
