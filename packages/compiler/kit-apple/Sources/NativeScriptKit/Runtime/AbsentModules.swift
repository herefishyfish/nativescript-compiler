import Foundation

/// What core reads from a module a compiled app has no use for (the XML builder, the
/// inspector, runtime module resolution): reading its members gives more of the same,
/// and calling or constructing one throws a TypeError naming it.
public final class JSMootValue: JSDynamic {
    nonisolated deinit {}
    let path: String
    /// An app's own use of Android's globals (`android.os.Build`), which on iOS are not defined: reading a member
    /// throws the ReferenceError JavaScript does, and `typeof` is "undefined".
    let undeclared: Bool

    init(_ path: String, undeclared: Bool = false) {
        self.path = path
        self.undeclared = undeclared
    }

    public subscript(jsKey key: String) -> Any? {
        get { JSMootValue("\(path).\(key)") }
        set {}
    }
    public var jsKeys: [String] { [] }
    public var jsClassName: String? { nil }

    func unavailable() -> JSException {
        undeclared ? JSException(JSReferenceError("\(path) is not defined")) : JSException(JSTypeError("\(path) is not available in a compiled app"))
    }
}

public func jsMoot(_ name: String) -> Any? { JSMootValue(name) }

/// A global only Android declares, read by an app's own code on iOS.
public func jsUndeclared(_ name: String) -> Any? { JSMootValue(name, undeclared: true) }

/// `new f(…)` on an untyped value.
public func jsConstruct(_ f: Any?, _ arguments: Any?...) throws -> Any? {
    try jsConstruct(f, spread: arguments)
}

/// `new f(...args)` on an untyped value.
public func jsConstruct(_ f: Any?, spread arguments: [Any?]) throws -> Any? {
    let flat = jsFlat(f)
    if let c = flat as? JSConstructor { return try c.make(arguments) }
    if let c = flat as? JSConstructible { return try c.jsConstruct(arguments) }
    if let c = flat as? JSConstructibleType.Type { return try c.jsConstruct(arguments) }
    #if canImport(UIKit)
    if let s = jsConstructNativeStruct(flat, arguments) { return s }
    #endif
    if let fn = flat as? JSFunctionObject, fn.constructible {
        let obj = JSObject()
        if let proto = try? jsGet(fn, "prototype"), !(proto is JSNull), jsIsObject(proto) || jsIsFunction(proto) { _ = try? jsSetPrototypeOf(obj, proto) }
        if !fn.name.isEmpty { obj.jsClassName = fn.name }
        let result = jsFlat(try fn.call(obj, arguments))
        if let result, !(result is JSNull), jsIsObject(result) || jsIsFunction(result) { return result }
        return obj
    }
    if let fn = flat as? JSMethod {
        let obj = JSObject()
        if let proto = try? jsGet(fn, "prototype"), !(proto is JSNull), jsIsObject(proto) || jsIsFunction(proto) { _ = try? jsSetPrototypeOf(obj, proto) }
        let result = jsFlat(try fn(obj, arguments))
        if let result, !(result is JSNull), jsIsObject(result) || jsIsFunction(result) { return result }
        return obj
    }
    if let moot = flat as? JSMootValue { throw moot.unavailable() }
    throw JSException(JSTypeError("\(jsInspect(f)) is not a constructor"))
}

/// `class Name extends Parent {}` inside a function where `Parent` is a runtime value.
public func jsSubclass(_ parent: Any?, _ name: String) -> JSFunctionObject {
    let fn = JSFunctionObject(name, 0, constructible: true) { _, args in
        let flat = jsFlat(parent)
        if flat is JSError.Type {
            let msg = args.first.flatMap { jsFlat($0) }.map { jsToString($0) } ?? ""
            if flat is JSTypeError.Type { return JSTypeError(msg) }
            if flat is JSRangeError.Type { return JSRangeError(msg) }
            if flat is JSSyntaxError.Type { return JSSyntaxError(msg) }
            if flat is JSReferenceError.Type { return JSReferenceError(msg) }
            if flat is JSEvalError.Type { return JSEvalError(msg) }
            if flat is JSURIError.Type { return JSURIError(msg) }
            return JSError(msg)
        }
        if flat as AnyObject === jsObjectBuiltin { return nil }
        return try jsConstruct(parent, spread: args)
    }
    let subProto = JSObject()
    if let parentProto = try? jsGet(parent, "prototype"), !(parentProto is JSNull), jsIsObject(parentProto) || jsIsFunction(parentProto) {
        _ = try? jsSetPrototypeOf(subProto, parentProto)
    }
    fn[jsKey: "prototype"] = subProto
    return fn
}

/// An object script constructs with `new` as a binding's engine object answers it (`new X()`).
public protocol JSConstructible: AnyObject {
    func jsConstruct(_ arguments: [Any?]) throws -> Any?
}

/// A class script holds as a metatype (`typeof Action`) and constructs (`new this.schedulerActionCtor(…)`).
public protocol JSConstructibleType: AnyObject {
    static func jsConstruct(_ arguments: [Any?]) throws -> Any?
}

/// A class held as a value that script constructs (`new bag.PropertyBag()`).
public final class JSConstructor {
    nonisolated deinit {}
    let make: ([Any?]) throws -> Any?
    public init(_ make: @escaping ([Any?]) throws -> Any?) { self.make = make }
}
