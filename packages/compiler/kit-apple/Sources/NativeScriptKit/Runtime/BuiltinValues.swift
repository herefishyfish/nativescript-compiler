import Foundation

// Classes held as values (`const C = TypeError`, `e.constructor`): instanceof against one, and the name script reads.

/// `value instanceof C` for a class held as a value: an instance of it or of a subclass. A value that is no class
/// (a function, which the runtime's built-in conversions are) gives false rather than JavaScript's TypeError for a
/// non-callable right-hand side.
/// `value instanceof Object`: an object or function whose prototype chain reaches Object.prototype (`Object.create(null)`'s does not).
public func jsInstanceOfObject(_ value: Any?) -> Bool {
    let v = jsIdentity(jsFlat(value))
    if v is JSPrimitiveRoot { return false }
    let kind = jsTypeof(v)
    guard kind == "object" || kind == "function", !(v is JSNull) else { return false }
    var o: Any? = v
    while let object = o as? JSObject {
        if object.jsPrototype is JSNull { return false }
        o = object.jsPrototype.flatMap { jsIdentity(jsFlat($0)) }
    }
    return true
}

public func jsInstanceOf(_ value: Any?, _ constructor: Any?) -> Bool {
    guard let c = jsFlat(constructor) else { return false }
    if let hi = try? jsGet(c, JSSymbol.hasInstance.key), jsIsFunction(hi) {
        return (try? jsTruthy(jsCallValue(hi, this: c, optional: false, [value]))) ?? false
    }
    guard let v = jsIdentity(jsFlat(value)), jsIsObject(v) else { return false }
    if jsIsClassObject(c), let cls = c as? AnyClass {
        var current: AnyClass? = type(of: v as AnyObject)
        while let k = current {
            if k === cls { return true }
            current = class_getSuperclass(k)
        }
        return false
    }
    if let proto = try? jsGet(c, "prototype"), !(proto is JSNull), jsIsObject(proto) || jsIsFunction(proto) {
        var cur: Any? = try? jsGetPrototypeOf(v)
        var hops = 0
        while let p = jsFlat(cur), !(p is JSNull), hops < 64 {
            if jsStrictEquals(p, proto) { return true }
            cur = try? jsGetPrototypeOf(p)
            hops += 1
        }
    }
    return false
}

/// The runtime's error classes by the names script knows them by.
private let jsErrorClassNames: [ObjectIdentifier: String] = [
    ObjectIdentifier(JSError.self): "Error", ObjectIdentifier(JSTypeError.self): "TypeError", ObjectIdentifier(JSRangeError.self): "RangeError",
    ObjectIdentifier(JSSyntaxError.self): "SyntaxError", ObjectIdentifier(JSReferenceError.self): "ReferenceError", ObjectIdentifier(JSEvalError.self): "EvalError", ObjectIdentifier(JSURIError.self): "URIError", ObjectIdentifier(JSAggregateError.self): "AggregateError",
]

/// `C.name` of a class held as a value: a runtime error class by its JavaScript name, a program's class by its own
/// (without the `__file` suffix that tells apart classes several modules name alike).
public func jsClassValueName(_ cls: Any.Type) -> String {
    if let name = jsErrorClassNames[ObjectIdentifier(cls)] { return name }
    let name = String(describing: cls).components(separatedBy: "<")[0]
    return name.components(separatedBy: "__")[0]
}
