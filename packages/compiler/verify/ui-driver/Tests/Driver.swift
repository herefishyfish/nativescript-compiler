import XCTest

/// Drives the simulator for the comparison tools: taps, double taps, presses, drags, swipes
/// and typing at screen points (points of the device's screen, not pixels), whatever app is in front.
/// Commands are JSON files `cmd-<n>.json` in `DRIVER_DIR`; each is answered with
/// `done-<n>` holding "ok" or the error. `{"op":"stop"}` ends the session.
final class Driver: XCTestCase {
    func testServe() throws {
        guard let dir = ProcessInfo.processInfo.environment["DRIVER_DIR"] else { throw XCTSkip("DRIVER_DIR is not set") }
        let files = FileManager.default
        // SpringBoard covers the whole screen, so its coordinates are the screen's.
        let screen = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let origin = screen.coordinate(withNormalizedOffset: .zero)
        let point = { (x: Any?, y: Any?) in origin.withOffset(CGVector(dx: (x as? Double) ?? 0, dy: (y as? Double) ?? 0)) }
        try "ready".write(toFile: dir + "/ready", atomically: true, encoding: .utf8)
        while true {
            let pending = ((try? files.contentsOfDirectory(atPath: dir)) ?? []).filter { $0.hasPrefix("cmd-") && $0.hasSuffix(".json") }.sorted()
            for name in pending {
                let path = dir + "/" + name
                guard let data = files.contents(atPath: path), let command = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }
                try? files.removeItem(atPath: path)
                let id = name.dropFirst(4).dropLast(5)
                var result = "ok"
                switch command["op"] as? String {
                case "tap":
                    let at = point(command["x"], command["y"])
                    if let hold = command["duration"] as? Double, hold > 0.2 { at.press(forDuration: hold) } else { at.tap() }
                case "taps":
                    let at = point(command["x"], command["y"])
                    let count = (command["count"] as? Int) ?? 2
                    if count == 2 { at.doubleTap() } else { for _ in 0..<count { at.tap() } }
                case "drag":
                    // Moves at the speed the duration gives and holds still at the end, so the last move arrives before the touch lifts.
                    let from = point(command["x"], command["y"]), to = point(command["toX"], command["toY"])
                    let dx = ((command["toX"] as? Double) ?? 0) - ((command["x"] as? Double) ?? 0), dy = ((command["toY"] as? Double) ?? 0) - ((command["y"] as? Double) ?? 0)
                    let velocity = XCUIGestureVelocity((dx * dx + dy * dy).squareRoot() / max((command["duration"] as? Double) ?? 0.5, 0.05))
                    from.press(forDuration: 0.05, thenDragTo: to, withVelocity: velocity, thenHoldForDuration: (command["hold"] as? Double) ?? 0.3)
                case "swipe":
                    point(command["x"], command["y"]).press(forDuration: (command["hold"] as? Double) ?? 0.05, thenDragTo: point(command["toX"], command["toY"]))
                case "type":
                    guard let bundle = command["app"] as? String, let text = command["text"] as? String else { result = "type needs app and text"; break }
                    XCUIApplication(bundleIdentifier: bundle).typeText(text)
                case "tree":
                    guard let bundle = command["app"] as? String, let outPath = command["out"] as? String else { result = "tree needs app and out"; break }
                    let app = XCUIApplication(bundleIdentifier: bundle)
                    do {
                        let snap = try app.snapshot()
                        let data = try JSONSerialization.data(withJSONObject: Driver.serialize(snap))
                        try data.write(to: URL(fileURLWithPath: outPath))
                    } catch {
                        result = "tree failed: \(error.localizedDescription)"
                    }
                case "dismissAlert":
                    let scope = (command["scope"] as? String) ?? "system"
                    let requested = (command["button"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                    let explicit = (requested != nil && !requested!.isEmpty && requested != "auto") ? [requested!] : nil
                    let preferred = explicit ?? ["Ask App Not to Track", "Not Now", "Allow While Using App", "Allow Once", "Allow", "OK", "Continue", "Don’t Allow", "Don't Allow", "Cancel"]
                    let strictSystemLabels = explicit ?? ["Ask App Not to Track", "Allow While Using App", "Allow Once", "Don’t Allow", "Don't Allow", "Allow", "Not Now"]
                    var tapFrame: CGRect? = nil
                    // 1. SpringBoard system alerts (ATT, push, location, camera/mic, permissions).
                    // Snapshot-based lookup avoids XCUITest wait-for-idle hangs when the app animates continuously.
                    if let sbSnap = try? screen.snapshot() {
                        tapFrame = Driver.findAlertButton(in: sbSnap, preferred: preferred, allowFirstFallback: explicit == nil, containerOnly: true)
                            ?? Driver.findAlertButton(in: sbSnap, preferred: strictSystemLabels, allowFirstFallback: false, containerOnly: false)
                    }
                    // 2. Target app AutoFill sheets or (when scope == "any") in-app alerts/sheets.
                    if tapFrame == nil, let bundle = command["app"] as? String {
                        if let appSnap = try? XCUIApplication(bundleIdentifier: bundle).snapshot() {
                            tapFrame = Driver.findAppAlertButton(in: appSnap, preferred: preferred, scope: scope, allowFirstFallback: explicit == nil)
                        }
                    }
                    if let frame = tapFrame {
                        point(Double(frame.midX), Double(frame.midY)).tap()
                        result = "ok:dismissed"
                    }
                case "stop":
                    try? "ok".write(toFile: "\(dir)/done-\(id)", atomically: true, encoding: .utf8)
                    return
                default:
                    result = "unknown op \(command["op"] ?? "nil")"
                }
                try? result.write(toFile: "\(dir)/done-\(id)", atomically: true, encoding: .utf8)
            }
            usleep(20_000)
        }
    }

    private static func elementTypeName(_ type: XCUIElement.ElementType) -> String {
        switch type {
        case .application: return "Application"
        case .window: return "Window"
        case .other: return "Other"
        case .staticText: return "StaticText"
        case .button: return "Button"
        case .image: return "Image"
        case .textField: return "TextField"
        case .secureTextField: return "SecureTextField"
        case .textView: return "TextView"
        case .scrollView: return "ScrollView"
        case .table: return "Table"
        case .cell: return "Cell"
        case .collectionView: return "CollectionView"
        case .navigationBar: return "NavigationBar"
        case .tabBar: return "TabBar"
        case .switch: return "Switch"
        case .slider: return "Slider"
        case .segmentedControl: return "SegmentedControl"
        case .searchField: return "SearchField"
        case .webView: return "WebView"
        case .link: return "Link"
        case .statusBar: return "StatusBar"
        case .keyboard: return "Keyboard"
        case .sheet: return "Sheet"
        case .alert: return "Alert"
        default: return "Element(\(type.rawValue))"
        }
    }

    private static func serialize(_ snap: XCUIElementSnapshot) -> [String: Any] {
        let f = snap.frame
        var obj: [String: Any] = [
            "type": elementTypeName(snap.elementType),
            "frame": [
                "x": (f.origin.x * 10).rounded() / 10,
                "y": (f.origin.y * 10).rounded() / 10,
                "width": (f.size.width * 10).rounded() / 10,
                "height": (f.size.height * 10).rounded() / 10,
            ],
        ]
        let label = !snap.label.isEmpty ? snap.label : snap.title
        if !label.isEmpty { obj["label"] = label }
        if !snap.identifier.isEmpty { obj["identifier"] = snap.identifier }
        if let val = snap.value as? String, !val.isEmpty { obj["value"] = val }
        if !snap.children.isEmpty {
            obj["children"] = snap.children.map { serialize($0) }
        }
        return obj
    }

    private static func buttonLabel(_ snap: XCUIElementSnapshot) -> String {
        let direct = (!snap.label.isEmpty ? snap.label : snap.title).trimmingCharacters(in: .whitespacesAndNewlines)
        if !direct.isEmpty { return direct }
        for child in snap.children {
            let nested = buttonLabel(child)
            if !nested.isEmpty { return nested }
        }
        return ""
    }

    private static func collectButtons(in snap: XCUIElementSnapshot, out: inout [(label: String, frame: CGRect)]) {
        if snap.elementType == .button {
            let f = snap.frame
            if f.size.width >= 20 && f.size.height >= 20 && f.midY > 60 {
                out.append((buttonLabel(snap), f))
            }
        }
        for child in snap.children {
            collectButtons(in: child, out: &out)
        }
    }

    private static func matchButton(in snap: XCUIElementSnapshot, preferred: [String], allowFirstFallback: Bool) -> CGRect? {
        var buttons: [(label: String, frame: CGRect)] = []
        collectButtons(in: snap, out: &buttons)
        if buttons.isEmpty { return nil }
        for target in preferred {
            if let hit = buttons.first(where: { $0.label.caseInsensitiveCompare(target) == .orderedSame }) {
                return hit.frame
            }
        }
        return allowFirstFallback ? buttons[0].frame : nil
    }

    private static func findAlertButton(in snap: XCUIElementSnapshot, preferred: [String], allowFirstFallback: Bool, containerOnly: Bool) -> CGRect? {
        if !containerOnly {
            return matchButton(in: snap, preferred: preferred, allowFirstFallback: allowFirstFallback)
        }
        if snap.elementType == .alert || snap.elementType == .sheet || snap.elementType == .dialog {
            if let frame = matchButton(in: snap, preferred: preferred, allowFirstFallback: allowFirstFallback) {
                return frame
            }
        }
        for child in snap.children {
            if let frame = findAlertButton(in: child, preferred: preferred, allowFirstFallback: allowFirstFallback, containerOnly: true) {
                return frame
            }
        }
        return nil
    }

    private static func findAppAlertButton(in snap: XCUIElementSnapshot, preferred: [String], scope: String, allowFirstFallback: Bool) -> CGRect? {
        if snap.elementType == .sheet || snap.elementType == .alert || snap.elementType == .dialog {
            let isSystemSheet = scope == "any" || buttonLabel(snap).localizedCaseInsensitiveContains("Save Password")
            if isSystemSheet, let frame = matchButton(in: snap, preferred: preferred, allowFirstFallback: allowFirstFallback && scope == "any") {
                return frame
            }
        }
        for child in snap.children {
            if let frame = findAppAlertButton(in: child, preferred: preferred, scope: scope, allowFirstFallback: allowFirstFallback) {
                return frame
            }
        }
        return nil
    }
}
