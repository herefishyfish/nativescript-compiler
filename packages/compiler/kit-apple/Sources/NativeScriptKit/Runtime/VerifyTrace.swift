import Foundation

/// Thread-safe, zero-overhead-when-disabled behavioral verification trace emitter (`NS_VERIFY_EVENT <json>`).
/// Enabled only in `--verify-trace` verification builds via `_NSVerifyTrace.enable()`.
/// Underscore-prefixed so Swift's symbol graph omits it from the public kit API manifest.
public enum _NSVerifyTrace {
    nonisolated private final class State: @unchecked Sendable {
        nonisolated deinit {}
        let lock = NSLock()
        var enabled = false
        var seq = 0
        var routeHandler: (@MainActor @Sendable (String) -> Void)?
    }

    nonisolated private static let state = State()

    nonisolated public static var enabled: Bool {
        state.lock.lock()
        let v = state.enabled
        state.lock.unlock()
        return v
    }

    /// Activates native verification tracing and sets `globalThis.__NS_VERIFY__ = true` for JS/TS checkpoints.
    public static func enable() {
        state.lock.lock()
        state.enabled = true
        state.lock.unlock()
        jsGlobalThis[jsKey: "__NS_VERIFY__"] = true
    }

    /// Disables verification tracing (primarily for tests).
    public static func disable() {
        state.lock.lock()
        state.enabled = false
        state.lock.unlock()
        jsGlobalThis[jsKey: "__NS_VERIFY__"] = false
    }

    /// Registers the active router's handler for in-session `ns-verify://route/<path>` deep-route sweeps.
    nonisolated public static func registerRouteHandler(_ handler: @escaping @MainActor @Sendable (String) -> Void) {
        state.lock.lock()
        state.routeHandler = handler
        state.lock.unlock()
    }

    /// Dispatches a `ns-verify://route/<path>` verification URL to the registered router handler.
    @discardableResult
    nonisolated public static func handleRouteUrl(_ rawUrl: String, prefix: String = "ns-verify://route") -> Bool {
        guard rawUrl.hasPrefix(prefix) else { return false }
        let suffix = String(rawUrl.dropFirst(prefix.count))
        let routePath = suffix.hasPrefix("/") ? suffix : "/\(suffix)"
        emit("navigation", "verify-route", target: routePath)
        state.lock.lock()
        let handler = state.routeHandler
        state.lock.unlock()
        if let handler {
            DispatchQueue.main.async {
                handler(routePath)
            }
        }
        return true
    }

    /// Emits a single-line `NS_VERIFY_EVENT <json>` record to OSLog when verification tracing is enabled.
    nonisolated public static func emit(
        _ channel: String,
        _ action: String,
        target: String? = nil,
        payloadJson: String? = nil
    ) {
        state.lock.lock()
        if !state.enabled {
            state.lock.unlock()
            return
        }
        state.seq += 1
        let seq = state.seq
        state.lock.unlock()

        var parts = [
            "\"v\":1",
            "\"seq\":\(seq)",
            "\"channel\":\"\(escapeJson(channel))\"",
            "\"action\":\"\(escapeJson(action))\"",
        ]
        if let target, !target.isEmpty {
            parts.append("\"target\":\"\(escapeJson(target))\"")
        }
        if let payloadJson, !payloadJson.isEmpty {
            parts.append("\"payload\":\(payloadJson)")
        }
        let line = "NS_VERIFY_EVENT {\(parts.joined(separator: ","))}"
        NSLog("%@", line)
    }

    nonisolated public static func jsonString(_ value: String) -> String {
        "\"\(escapeJson(value))\""
    }

    nonisolated private static func escapeJson(_ s: String) -> String {
        var out = ""
        out.reserveCapacity(s.count)
        for scalar in s.unicodeScalars {
            switch scalar.value {
            case 0x5C: out += "\\\\"
            case 0x22: out += "\\\""
            case 0x0A: out += "\\n"
            case 0x0D: out += "\\r"
            case 0x09: out += "\\t"
            case 0x08: out += "\\b"
            case 0x0C: out += "\\f"
            case 0x00..<0x20:
                let hex = String(scalar.value, radix: 16, uppercase: false)
                out += "\\u" + String(repeating: "0", count: 4 - hex.count) + hex
            default: out.unicodeScalars.append(scalar)
            }
        }
        return out
    }
}
