import Foundation

// JavaScript's object operations on values translated code holds untyped:
// what plugins written against loose types do with options bags, event
// payloads and the views they decorate.

/// Argument `index` of a dynamic call; a missing one is undefined.
@inline(__always)
public func jsArg(_ arguments: [Any?], _ index: Int) -> Any? {
    index < arguments.count ? arguments[index] : nil
}

/// `delete object[key]` in strict code: a property that cannot be deleted throws a TypeError.
@discardableResult
public func jsDelete(_ object: Any?, _ key: String) throws -> Bool {
    switch jsIdentity(jsFlat(object)) {
    case let cls as AnyClass:
        if (key == "BYTES_PER_ELEMENT" || key == "prototype") && jsTypedArrayClassBytesPerElement(cls) != nil {
            throw JSException(JSTypeError("Cannot delete property '\(key)'"))
        }
        return true
    case let error as JSError:
        if !error.deleteOwn(key) { throw JSException(JSTypeError("Cannot delete property '\(key)' of #<Error>")) }
        return true
    case let view as JSArrayBufferView where view.jsElementKind != nil && jsIsTypedArrayPrototype(view as AnyObject):
        if key == "BYTES_PER_ELEMENT" { throw JSException(JSTypeError("Cannot delete property 'BYTES_PER_ELEMENT'")) }
        if key == "constructor" {
            let side = jsSideProperties(view as AnyObject, create: true)!
            _ = side.delete("constructor")
            side["__deleted_constructor"] = true
            return true
        }
        if jsSideProperties(view as AnyObject, create: false)?.delete(key) == false {
            throw JSException(JSTypeError("Cannot delete property '\(key)'"))
        }
        return true
    case let o as JSObject:
        if !o.delete(key) { throw JSException(JSTypeError("Cannot delete property '\(key)' of #<Object>")) }
        return true
    case let fn as JSFunctionObject:
        if !fn.deleteOwn(key) { throw JSException(JSTypeError("Cannot delete property '\(key)' of #<Function>")) }
        return true
    case let r as JSRecordWrapper: return try jsDelete(r.jsRecordObject, key)
    case let d as JSDynamic where jsRestriction(d) >= 2 && d.jsKeys.contains(key):
        throw JSException(JSTypeError("Cannot delete property '\(key)' of #<Object>"))
    case let d as JSDeletable: return d.jsDeleteOwn(key)
    case is JSArrayProtocol where key == "length":
        throw JSException(JSTypeError("Cannot delete property 'length' of [object Array]"))
    case let array as JSArrayProtocol:
        if let side = jsSideProperties(array, create: false), side.has(key) {
            if !side.delete(key) { throw JSException(JSTypeError("Cannot delete property '\(key)' of [object Array]")) }
        }
        if let index = jsArrayIndex(key) {
            array.jsDeleteElement(at: Int(index))
        }
        return true
    default: return true
    }
}

/// A property's slot when it is an accessor or its attributes are not all true.
struct JSPropertySlot {
    var get: ((Any?) throws -> Any?)?
    var set: ((Any?, Any?) throws -> Void)?
    var rawGet: Any?
    var rawSet: Any?
    var isAccessor = false
    var enumerable = true
    var writable = true
    var configurable = true

    var isPlain: Bool { !isAccessor && enumerable && writable && configurable }
}

/// A property descriptor as `Object.defineProperty` reads it.
public struct JSPropertyDescriptor {
    public var value: Any??
    public var get: ((Any?) throws -> Any?)?
    public var set: ((Any?, Any?) throws -> Void)?
    var rawGet: Any?
    var rawSet: Any?
    public var enumerable: Bool?
    public var writable: Bool?
    public var configurable: Bool?

    public init(value: Any?? = nil, get: ((Any?) throws -> Any?)? = nil, set: ((Any?, Any?) throws -> Void)? = nil, enumerable: Bool? = nil, writable: Bool? = nil, configurable: Bool? = nil) {
        self.value = value
        self.get = get
        self.set = set
        self.enumerable = enumerable
        self.writable = writable
        self.configurable = configurable
    }

    /// A descriptor object script wrote (`{ value, enumerable, get() {…} }`).
    public init(_ object: Any?) throws {
        guard let o = jsFlat(object) as? JSDynamic else { throw JSException(JSTypeError("Property description must be an object: \(jsToString(object))")) }
        let has = { (k: String) in jsHasKey(o, k) }
        if has("value") { value = .some(o[jsKey: "value"]) }
        if has("get"), let g = jsFlat(o[jsKey: "get"]) {
            rawGet = g
            if let method = g as? JSMethod { get = { this in try method(this, []) } }
            else if let fn = g as? JSFunction { get = { _ in try fn([]) } }
            else if let obj = g as? JSFunctionObject { get = { this in try obj.call(this, []) } }
            else { let f = jsReceiving(g); get = { this in try f(this, []) } }
        }
        if has("set"), let s = jsFlat(o[jsKey: "set"]) {
            rawSet = s
            if let method = s as? JSMethod { set = { this, v in _ = try method(this, [v]) } }
            else if let fn = s as? JSFunction { set = { _, v in _ = try fn([v]) } }
            else if let obj = s as? JSFunctionObject { set = { this, v in _ = try obj.call(this, [v]) } }
            else { let f = jsReceiving(s); set = { this, v in _ = try f(this, [v]) } }
        }
        if has("enumerable") { enumerable = jsIsTruthy(o[jsKey: "enumerable"]) }
        if has("writable") { writable = jsIsTruthy(o[jsKey: "writable"]) }
        if has("configurable") { configurable = jsIsTruthy(o[jsKey: "configurable"]) }
    }
}

/// A function value called with a receiver: a method sees it as `this`.
private func jsReceiving(_ f: Any) -> (Any?, [Any?]) throws -> Any? {
    if let object = f as? JSFunctionObject { return { this, args in try object.call(this, args) } }
    if let method = f as? JSMethod { return { this, args in try method(this, args) } }
    if let function = f as? JSFunction { return { _, args in try function(args) } }
    return { _, _ in throw JSException(JSTypeError("Getter must be a function: \(jsInspect(f))")) }
}

/// A function that reads `this`: a method of an untyped object literal.
public typealias JSMethod = (Any?, [Any?]) throws -> Any?

/// A class whose methods and accessors script reaches by name: `key in object` finds them, though they are no own keys.
public protocol JSMemberKeyed: AnyObject {
    func jsHasMember(_ key: String) -> Bool
}

/// A class's method read by name: called on an object of the class (`obj[k].call(other)`), that object is its `this`,
/// else the object it was read from. Typed callbacks drop the `thisArg` script gives them, so a call without an object
/// of the class runs on the one the method was read from.
public func jsMethodValue<T: AnyObject>(_ own: T, _ method: @escaping (T) -> JSFunctionObject) -> JSFunctionObject {
    let bound = method(own)
    return JSFunctionObject(bound.name, bound.length) { this, arguments in
        if let other = jsFlat(this) as? T, other !== own { return try method(other).call(nil, arguments) }
        return try bound.call(nil, arguments)
    }
}

/// `object.method(args)` on an untyped object: a method sees the object as `this`.
@discardableResult
public func jsCallMethod(_ object: Any?, _ key: String, _ arguments: Any?...) throws -> Any? {
    try callMethod(object, key, arguments)
}

/// `object?.key(…)`: undefined when the object is undefined or null.
@discardableResult
public func jsCallMethodIfPresent(_ object: Any?, _ key: String, _ arguments: Any?...) throws -> Any? {
    jsIsNullish(object) ? nil : try callMethod(object, key, arguments)
}

/// `object.key(...args)` on an untyped object.
@discardableResult
public func jsCallMethod(_ object: Any?, _ key: String, spread arguments: [Any?]) throws -> Any? {
    try callMethod(object, key, arguments)
}

@discardableResult
public func jsCallMethodIfPresent(_ object: Any?, _ key: String, spread arguments: [Any?]) throws -> Any? {
    jsIsNullish(object) ? nil : try callMethod(object, key, arguments)
}

private func callMethod(_ object: Any?, _ key: String, _ arguments: [Any?]) throws -> Any? {
    let flat = jsFlat(object)
    if let value = flat, let shape = jsClassShape(of: value), shape.script && !shape.function && !shape.hostObject {
        let instance = jsClassInstance(value)
        let raw: Any?
        if shape.plainObject {
            raw = try unsafeDowncast(instance, to: JSObject.self).get(key)
        } else if shape.symbolFieldsPlain && jsIsSymbolKey(key) {
            let expando = jsExpando(instance, as: shape.expandoType!)
            raw = shape.symbolPlain ? jsExpandoSymbolGet(expando, key) : jsExpandoGet(expando, key)
        } else {
            raw = jsDynamic(instance, as: shape.dynamicType!)[jsKey: key]
        }
        var f = jsFlat(raw)
        if f == nil, !shape.plainObject, let holder = JSPrototypes.holder(type(of: instance) as AnyClass, key) {
            f = jsFlat(try holder.get(key, receiver: instance))
        }
        if f == nil && JSPrototypes.objectPrototype.has(key) { f = jsFlat(JSPrototypes.objectPrototype[key]) }
        if let function = f as? JSFunctionObject { return try function.call(object, arguments) }
        if let method = f as? JSMethod { return try method(object, arguments) }
        if let function = f as? JSFunction { return try function(arguments) }
        if let moot = f as? JSMootValue { throw moot.unavailable() }
        throw JSException(JSTypeError("\(jsInspect(raw)) is not a function"))
    }
    if let f = flat as? JSFunctionObject, !f.hasOwn(key) {
        let this = arguments.first ?? nil
        switch key {
        case "call": return try f.call(this, Array(arguments.dropFirst()))
        case "apply": return try f.call(this, try jsArgumentList(arguments.count > 1 ? arguments[1] : nil))
        case "bind":
            let bound = Array(arguments.dropFirst())
            return JSFunctionObject("bound \(f.name)", max(0, f.length - bound.count)) { _, rest in try f.call(this, bound + rest) }
        default: break
        }
    }
    // `f.call(thisArg, …)` and `f.apply(thisArg, args)` on a function value.
    if key == "call" || key == "apply", let f = jsFlat(object), f is JSMethod || f is JSFunction {
        let this = arguments.first ?? nil
        let rest = key == "call" ? Array(arguments.dropFirst()) : (jsFlat(arguments.count > 1 ? arguments[1] : nil) as? JSArrayProtocol)?.jsAnyElements ?? []
        if let method = f as? JSMethod { return try method(this, rest) }
        if let function = f as? JSFunction { return try function(rest) }
    }
    // `f.bind(thisArg, …)`: a function of the rest of the arguments.
    if key == "bind", let f = jsFlat(object), f is JSMethod || f is JSFunction {
        let this = arguments.first ?? nil
        let bound = Array(arguments.dropFirst())
        if let method = f as? JSMethod { return { (rest: [Any?]) throws -> Any? in try method(this, bound + rest) } as JSFunction }
        if let function = f as? JSFunction { return { (rest: [Any?]) throws -> Any? in try function(bound + rest) } as JSFunction }
    }
    // `cls.new()` of a native class object: an instance of its plain initializer, as `[cls new]`.
    if key == "new", arguments.isEmpty, let cls = jsFlat(object) as? NSObject.Type { return cls.init() }
    if key == "toString", let cls = jsFlat(object) as? Any.Type { return jsClassString(cls) }
    if !(flat is Any.Type), let host = flat as? JSHostObject, let result = try host.jsInvoke(key, arguments) { return result }
    if let native = jsFlat(object).flatMap(jsAsNSObject) {
        if let result = try JSNativeDispatch.call?(native, key, arguments) { return result }
        if key == "alloc", arguments.isEmpty, let cls = native as? NSObject.Type { return JSNativeAllocation(cls) }
    }
    if let extended = jsFlat(object) as? JSExtendedClass, key == "new" { return extended.make() }
    if let allocation = jsFlat(object) as? JSNativeAllocation {
        if let result = try JSNativeDispatch.call?(allocation, key, arguments) { return result }
        if key == "init", arguments.isEmpty, let cls = allocation.cls as? NSObject.Type { return cls.init() }
        throw JSException(JSTypeError("\(allocation.cls).alloc().\(key) is not a function"))
    }
    var f = try jsGet(object, key)
    // What every object inherits (`hasOwnProperty`), where the object has nothing of that name.
    if jsFlat(f) == nil, let obj = jsFlat(object), !(obj is JSNull), !((obj as? JSObject)?.jsPrototype is JSNull), JSPrototypes.objectPrototype.has(key) { f = JSPrototypes.objectPrototype[key] }
    if let function = jsFlat(f) as? JSFunctionObject { return try function.call(object, arguments) }
    if let method = jsFlat(f) as? JSMethod { return try method(object, arguments) }
    if let function = jsFlat(f) as? JSFunction { return try function(arguments) }
    if let moot = jsFlat(f) as? JSMootValue { throw moot.unavailable() }
    throw JSException(JSTypeError("\(jsInspect(f)) is not a function"))
}

/// `String(cls)`: a class the program declares as its source begins, any other as the runtime prints a native one
/// (`function WeakRef() { [native code] }`).
func jsClassString(_ cls: Any.Type) -> String {
    let name = String(describing: cls).components(separatedBy: "<")[0]
    return cls is JSStaticKeyed.Type ? "class \(name) { }" : "function \(name.replacingOccurrences(of: "JS", with: "", options: .anchored))() { [native code] }"
}

/// An object a native binding implements, as an engine's host objects are: a method call
/// reaches it by name, without the method first read as a function value.
public protocol JSHostObject: JSDynamic {
    /// The named method's result, or nil when the object has no method of that name.
    func jsInvoke(_ key: String, _ arguments: [Any?]) throws -> Any??
}

/// An object whose accessor properties print as `[Getter]`, `[Setter]` or `[Getter/Setter]`.
public protocol JSAccessorKeyed: AnyObject {
    func jsAccessorKind(_ key: String) -> String?
}

/// `Object.defineProperty(object, key, descriptor)`.
@discardableResult
public func jsDefineProperty(_ object: Any?, _ key: String, _ descriptor: Any?) throws -> Any? {
    let d = try JSPropertyDescriptor(descriptor)
    switch jsFlat(object) {
    case let cls as AnyClass:
        if case .some(let v) = d.value { JSPrototypes.declareStatics(cls, [(key, { v })]) }
    case let o as JSObject: try o.defineProperty(key, d)
    case let r as JSRecordWrapper: try r.jsRecordObject.defineProperty(key, d)
    case let definable as JSDefinable where definable.jsDefinable(key):
        let own = jsSideProperties(definable, create: true)!
        // A declared field is an own property already; an accessor's key becomes one only now.
        if !own.has(key) && !definable.jsDefinableAccessor(key) { own[key] = definable[jsKey: key] }
        try own.defineProperty(key, d)
    case let expando as JSExpando where expando.jsExpando?.has(key) == true || jsIsSymbolKey(key) || !expando.jsKeys.contains(key):
        if expando.jsExpando == nil { expando.jsExpando = JSObject() }
        let made = !expando.jsExpando!.has(key)
        try expando.jsExpando!.defineProperty(key, d)
        if made, let ordered = expando as? JSKeyOrdered, ordered.jsOrder != nil, !jsIsSymbolKey(key) { ordered.jsKeyMade(key) }
        if made, let record = expando as? JSKeysMade, record.jsMade != nil, !jsIsSymbolKey(key) { jsMadeAgain(&record.jsMade, key) }
    case let function as JSFunctionObject: try function.defineOwn(key, d)
    case let error as JSError: try error.defineOwn(key, d)
    case let array as JSArrayProtocol:
        if key == "length" {
            if d.get != nil || d.set != nil { throw JSException(JSTypeError("Cannot redefine property: length")) }
            if case .some(let v) = d.value { try jsSet(array, key, v) }
        } else if let idx = jsArrayIndex(key) {
            let existingSide = jsSideProperties(array, create: false)?.has(key) == true
            if existingSide || d.get != nil || d.set != nil || d.writable == false || d.enumerable == false || d.configurable == false {
                let side = jsSideProperties(array, create: true)!
                if !side.has(key), Int(idx) < array.jsLength, array.jsHasElement(at: Int(idx)) {
                    side[key] = array.jsElement(at: Int(idx))
                }
                try side.defineProperty(key, d)
                if Int(idx) >= array.jsLength { try array.jsSetLength(Int(idx) + 1) }
                if case .some(let v) = d.value { try array.jsSetElement(v, at: Int(idx)) }
            } else if case .some(let v) = d.value {
                try jsSet(array, key, v)
            }
        } else {
            try jsSideProperties(array, create: true)!.defineProperty(key, d)
        }
    case let view as JSArrayBufferView where view.jsElementKind != nil && jsArrayIndex(key) == nil:
        if key == "BYTES_PER_ELEMENT" { throw JSException(JSTypeError("Cannot redefine property: BYTES_PER_ELEMENT")) }
        let side = jsSideProperties(view as AnyObject, create: true)!
        if key == "constructor" { _ = side.delete("__deleted_constructor") }
        try side.defineProperty(key, d)
    case let thenable as JSThenable:
        try jsSideProperties(thenable as AnyObject, create: true)!.defineProperty(key, d)
    case let dynamic as JSDynamic:
        // A field the class declares is a Swift stored property: it can take a value, not become an accessor.
        if d.get != nil || d.set != nil { throw JSException(JSTypeError("Cannot define an accessor on a typed object: \(key)")) }
        // A symbol key is in no key listing, enumerable or not.
        if d.writable == false || (d.enumerable == false && !jsIsSymbolKey(key)) || d.configurable == false { throw JSException(JSTypeError("Cannot restrict a typed object's field: \(key)")) }
        if case .some(let v) = d.value { dynamic[jsKey: key] = v }
    default: throw JSException(JSTypeError("Object.defineProperty called on non-object"))
    }
    return object
}

/// An object of a program class whose declared fields `Object.defineProperty` may give a descriptor (an accessor, read-only,
/// hidden): such a field's reads and writes go through `subscript(jsKey:)`, which defers to the descriptor kept beside the object.
@MainActor
public protocol JSDefinable: JSDynamic {
    func jsDefinable(_ key: String) -> Bool
    /// Whether the definable key is one of the class's accessors, which no object has as its own until it is defined.
    func jsDefinableAccessor(_ key: String) -> Bool
}

/// A definable field's value where it was given a descriptor (its getter's, run with the object as `this`), else nil.
public func jsDefinedGet(_ object: JSDefinable, _ key: String) -> Any?? {
    guard let own = jsSideProperties(object, create: false), own.has(key) else { return nil }
    do { return .some(try own.get(key, receiver: object)) } catch { jsReportUncaught(jsCaught(error)); return .some(nil) }
}

/// A write of a definable field given a descriptor: its setter, or its value where writable; what that throws, `jsSet` throws.
/// False where the field has no descriptor.
public func jsDefinedSet(_ object: JSDefinable, _ key: String, _ value: Any?) -> Bool {
    guard let own = jsSideProperties(object, create: false), own.has(key) else { return false }
    do {
        if let setter = own.setter(key) { try setter(object, value) } else { try own.put(key, value) }
    } catch { jsRefusedWrite = JSException(jsCaught(error)) }
    return true
}

/// A definable field's key as `Object.keys` lists it: per its descriptor where it has one, else `declared`.
public func jsDefinedKeys(_ object: JSDefinable, _ key: String, _ declared: [String]) -> [String] {
    guard let own = jsSideProperties(object, create: false), own.has(key) else { return declared }
    return own.jsKeys.contains(key) ? [key] : []
}

/// What script gives an object that has no room for it (an array's `Object.defineProperty(list, 'total', …)`, `list.tag = …`):
/// held beside the object while it lives. Weak keys compared by identity, so an object's entry goes with it.
private let jsSideTable = NSMapTable<AnyObject, JSObject>(keyOptions: [.weakMemory, .objectPointerPersonality], valueOptions: .strongMemory)

func jsSideProperties(_ object: AnyObject, create: Bool) -> JSObject? {
    if let array = object as? JSArrayProtocol, let source = array.jsViewSource { return jsSideProperties(source, create: create) }
    if let existing = jsSideTable.object(forKey: object) { return existing }
    guard create else { return nil }
    let made = JSObject()
    jsSideTable.setObject(made, forKey: object)
    return made
}

/// `Object.getOwnPropertyDescriptor(object, key)`.
public func jsOwnPropertyDescriptor(_ object: Any?, _ key: String) -> Any? {
    switch jsFlat(object) {
    case let cls as AnyClass:
        if key == "BYTES_PER_ELEMENT", let bpe = jsTypedArrayClassBytesPerElement(cls) {
            return JSObject([("value", bpe), ("writable", false), ("enumerable", false), ("configurable", false)])
        }
        if key == "prototype", let proto = jsTypedArrayClassPrototype(cls) {
            return JSObject([("value", proto), ("writable", false), ("enumerable", false), ("configurable", false)])
        }
        return nil
    case let o as JSObject: return o.descriptor(key)
    case let r as JSRecordWrapper: return r.jsRecordObject.descriptor(key)
    case let error as JSError where error.hasOwnProp(key) || jsErrorOwns(error, key): return error.ownDescriptor(key)
    case let expando as JSExpando where expando.jsExpando?.has(key) == true: return expando.jsExpando!.descriptor(key)
    case let function as JSFunctionObject: return function.ownDescriptor(key)
    case is JSFunction, is JSMethod:
        switch key {
        case "name": return JSObject([("value", ""), ("writable", false), ("enumerable", false), ("configurable", true)])
        case "length": return JSObject([("value", 0.0), ("writable", false), ("enumerable", false), ("configurable", true)])
        default: return nil
        }
    case let view as JSArrayBufferView where view.jsElementKind != nil && jsIsTypedArrayPrototype(view as AnyObject):
        if let side = jsSideProperties(view as AnyObject, create: false), side.has(key) { return side.descriptor(key) }
        if key == "BYTES_PER_ELEMENT", let kind = view.jsElementKind {
            return JSObject([("value", Double(kind.bytesPerElement)), ("writable", false), ("enumerable", false), ("configurable", false)])
        }
        if key == "constructor", let kind = view.jsElementKind {
            if jsSideProperties(view as AnyObject, create: false)?.has("__deleted_constructor") == true { return nil }
            return JSObject([("value", jsTypedArrayConstructor(kind)), ("writable", true), ("enumerable", false), ("configurable", true)])
        }
        return nil
    case let array as JSArrayProtocol:
        if key == "length" { return JSObject([("value", Double(array.jsLength)), ("writable", jsRestriction(array) < 3), ("enumerable", false), ("configurable", false)]) }
        if let side = jsSideProperties(array, create: false), side.has(key) { return side.descriptor(key) }
        if let rawIdx = jsArrayIndex(key), let idx = Int(exactly: rawIdx), idx < array.jsLength, array.jsHasElement(at: idx) {
            let level = jsRestriction(array)
            return JSObject([("value", array.jsElement(at: idx)), ("writable", level < 3), ("enumerable", true), ("configurable", level < 2)])
        }
        return nil
    case let string as String:
        let units = JSStringUnits(string)
        if key == "length" { return JSObject([("value", Double(units.count)), ("writable", false), ("enumerable", false), ("configurable", false)]) }
        if let rawIdx = jsArrayIndex(key), let idx = Int(exactly: rawIdx), idx < units.count {
            return JSObject([("value", String(decoding: [units[idx]], as: UTF16.self)), ("writable", false), ("enumerable", true), ("configurable", false)])
        }
        return nil
    case let definable as JSDefinable where jsSideProperties(definable, create: false)?.has(key) == true:
        return jsSideProperties(definable, create: false)!.descriptor(key)
    case let view as JSArrayBufferView where view.jsElementKind != nil && jsSideProperties(view as AnyObject, create: false)?.has(key) == true:
        return jsSideProperties(view as AnyObject, create: false)?.descriptor(key)
    case let thenable as JSThenable where jsSideProperties(thenable as AnyObject, create: false)?.has(key) == true:
        return jsSideProperties(thenable as AnyObject, create: false)?.descriptor(key)
    case let dynamic as JSDynamic:
        guard dynamic.jsKeys.contains(key) else { return nil }
        let level = jsRestriction(dynamic)
        return JSObject([("value", dynamic[jsKey: key]), ("writable", level < 3), ("enumerable", true), ("configurable", level < 2)])
    default: return nil
    }
}

/// `Object.getOwnPropertyNames(value)`.
public func jsOwnPropertyNames(_ value: Any?) -> JSArray<String> {
    switch jsFlat(value) {
    case let o as JSObject: return JSArray(o.ownPropertyNames)
    case let r as JSRecordWrapper: return JSArray(r.jsRecordObject.ownPropertyNames)
    case let array as JSArrayProtocol: return JSArray((0..<array.jsLength).filter(array.jsHasElement).map { String($0) } + ["length"] + (jsSideProperties(array, create: false)?.ownPropertyNames ?? []))
    case let string as String: return JSArray((0..<string.utf16.count).map { String($0) } + ["length"])
    default: return JSArray(jsKeysOf(value))
    }
}

/// `Object.defineProperties(target, descriptors)`: defines every enumerable own string and symbol property descriptor.
@discardableResult
public func jsDefineProperties(_ target: Any?, _ descriptors: Any?) throws -> Any? {
    for key in jsKeysOf(descriptors) {
        _ = try jsDefineProperty(target, key, try jsGet(descriptors, key))
    }
    for sym in jsOwnPropertySymbols(descriptors).storage {
        let desc = jsOwnPropertyDescriptor(descriptors, sym.key) as? JSObject
        if ((try desc?.get("enumerable")) as? Bool) ?? true {
            _ = try jsDefineProperty(target, sym.key, try jsGet(descriptors, sym.key))
        }
    }
    return target
}

/// `Object.getOwnPropertyDescriptors(value)`.
public func jsOwnPropertyDescriptors(_ value: Any?) throws -> JSObject {
    let flat = jsFlat(value)
    guard let v = flat, !(v is JSNull) else {
        throw JSException(JSTypeError("Cannot convert undefined or null to object"))
    }
    let out = JSObject()
    for name in jsOwnPropertyNames(v).storage {
        if let desc = jsOwnPropertyDescriptor(v, name) { try out.put(name, desc) }
    }
    for sym in jsOwnPropertySymbols(v).storage {
        if let desc = jsOwnPropertyDescriptor(v, sym.key) { try out.put(sym.key, desc) }
    }
    return out
}

/// `Reflect.ownKeys(target)`.
public func jsOwnKeys(_ value: Any?) throws -> JSArray<Any?> {
    let flat = jsFlat(value)
    guard let v = flat, !(v is JSNull), jsIsObject(v) || jsIsFunction(v) else {
        throw JSException(JSTypeError("Reflect.ownKeys called on non-object"))
    }
    var out: [Any?] = jsOwnPropertyNames(v).storage.map { $0 as Any? }
    for sym in jsOwnPropertySymbols(v).storage { out.append(sym) }
    return JSArray(out)
}

/// `Reflect.has(target, key)`.
public func jsReflectHas(_ target: Any?, _ key: String) throws -> Bool {
    let flat = jsFlat(target)
    guard let v = flat, !(v is JSNull), jsIsObject(v) || jsIsFunction(v) else {
        throw JSException(JSTypeError("Reflect.has called on non-object"))
    }
    return jsHasKey(v, key)
}

/// `Reflect.deleteProperty(target, key)`.
public func jsReflectDelete(_ target: Any?, _ key: String) throws -> Bool {
    let flat = jsFlat(target)
    guard let v = flat, !(v is JSNull), jsIsObject(v) || jsIsFunction(v) else {
        throw JSException(JSTypeError("Reflect.deleteProperty called on non-object"))
    }
    return (try? jsDelete(v, key)) ?? false
}

private var jsRestricted: [ObjectIdentifier: JSRestriction] = [:]
private var jsRestrictedPruneThreshold = 64
private let jsRestrictedLock = JSUnfairLock()
private nonisolated(unsafe) var jsHasRestrictedObjects = false

/// How far `Object.preventExtensions`, `seal` or `freeze` closed an object other than a plain one.
private final class JSRestriction {
    nonisolated deinit {}
    weak var object: AnyObject?
    var level: Int
    init(_ object: AnyObject, _ level: Int) { self.object = object; self.level = level }
}

/// 0: open; 1: not extensible; 2: sealed; 3: frozen.
@inline(__always)
func jsRestriction(_ object: AnyObject) -> Int {
    if !jsHasRestrictedObjects { return 0 }
    jsRestrictedLock.lock()
    defer { jsRestrictedLock.unlock() }
    guard !jsRestricted.isEmpty, let r = jsRestricted[ObjectIdentifier(object)], r.object === object else { return 0 }
    return r.level
}

private func jsRestrict(object v: Any?, level: Int) {
    switch jsFlat(v) {
    case let o as JSObject: o.restrict(sealed: level >= 2, frozen: level >= 3)
    case let v? where jsIsObject(v) && !(v is JSNull):
        let object = v as AnyObject
        jsRestrictedLock.lock()
        jsHasRestrictedObjects = true
        if jsRestricted.count >= jsRestrictedPruneThreshold {
            jsRestricted = jsRestricted.filter { $0.value.object != nil }
            jsRestrictedPruneThreshold = max(64, jsRestricted.count * 2)
        }
        let current = (jsRestricted[ObjectIdentifier(object)].flatMap { $0.object === object ? $0.level : nil }) ?? 0
        jsRestricted[ObjectIdentifier(object)] = JSRestriction(object, max(level, current))
        jsRestrictedLock.unlock()
    default: break
    }
}

/// `Object.freeze(value)`.
@discardableResult
public func jsFreeze<T>(_ value: T) -> T {
    jsRestrict(object: value, level: 3)
    return value
}

/// `Object.seal(value)` and `Object.preventExtensions(value)`.
@discardableResult
public func jsRestrict<T>(_ value: T, sealed: Bool) -> T {
    jsRestrict(object: value, level: sealed ? 2 : 1)
    return value
}

private func jsLevel(_ value: Any?) -> Int? {
    switch jsFlat(value) {
    case let o as JSObject: return o.isFrozen ? 3 : o.isSealed ? 2 : o.extensible ? 0 : 1
    case let v? where jsIsObject(v) && !(v is JSNull): return jsRestriction(v as AnyObject)
    default: return nil
    }
}

/// `Object.isFrozen(value)`: primitives are.
public func jsIsFrozen(_ value: Any?) -> Bool { (jsLevel(value) ?? 3) == 3 }

/// `Object.isSealed(value)`.
public func jsIsSealed(_ value: Any?) -> Bool { (jsLevel(value) ?? 3) >= 2 }

/// `Object.isExtensible(value)`.
public func jsIsExtensible(_ value: Any?) -> Bool { (jsLevel(value) ?? 1) == 0 }

/// `Object.fromEntries(entries)`.
public func jsObjectFromEntries<S: Sequence, V>(_ entries: S) -> JSRecord<V> where S.Element == (String, V) {
    let record = JSRecord<V>()
    for (k, v) in entries { record[k] = v }
    return record
}

/// `Object.fromEntries(entries)` of untyped entries: each one's `0` the key, its `1` the value.
public func jsObjectFromEntries<S: Sequence>(_ entries: S) throws -> JSRecord<Any?> {
    let record = JSRecord<Any?>()
    for entry in entries {
        guard jsFlat(entry) != nil, !(jsFlat(entry) is JSNull) else { throw JSException(JSTypeError("Iterator value \(jsToString(entry)) is not an entry object")) }
        record[jsToString(try jsGet(entry, "0"))] = try jsGet(entry, "1")
    }
    return record
}

/// An object that can lose an own property (`delete o.x`).
@MainActor
public protocol JSDeletable: AnyObject {
    func jsDeleteOwn(_ key: String) -> Bool
}

/// `Object.assign(target, ...sources)`: each source's own enumerable keys written to the target in order.
@discardableResult
public func jsObjectAssign(_ target: Any?, _ sources: Any?...) throws -> Any? {
    try jsObjectAssign(target, spread: sources)
}

/// `ToObject(value)` for `Object.assign`: throws TypeError on null/undefined, boxes primitives into a JSObject wrapper.
private func jsToObject(_ value: Any?) throws -> Any {
    guard let flat = jsFlat(value), !(flat is Void), !(flat is JSNull) else {
        throw JSException(JSTypeError("Cannot convert undefined or null to object"))
    }
    if !(flat is String) && !(flat is Double) && !(flat is Bool) && !(flat is JSSymbol) && !(flat is JSBigInt) { return flat }
    let boxed = JSObject([])
    try boxed.defineProperty("valueOf", JSPropertyDescriptor(value: .some(jsFunction("valueOf", 0) { _ in flat }), enumerable: false, writable: true, configurable: true))
    try boxed.defineProperty("toString", JSPropertyDescriptor(value: .some(jsFunction("toString", 0) { _ in jsToString(flat) }), enumerable: false, writable: true, configurable: true))
    if let s = flat as? String {
        let units = Array(s.utf16)
        for (idx, u) in units.enumerated() {
            try boxed.defineProperty(String(idx), JSPropertyDescriptor(value: .some(String(utf16CodeUnits: [u], count: 1)), enumerable: true, writable: false, configurable: false))
        }
        try boxed.defineProperty("length", JSPropertyDescriptor(value: .some(Double(units.count)), enumerable: false, writable: false, configurable: false))
    }
    return boxed
}

/// `Object.assign(target, ...sources)` with the sources spread from an array.
@discardableResult
public func jsObjectAssign(_ target: Any?, spread sources: [Any?]) throws -> Any? {
    let to = try jsToObject(target)
    for source in sources {
        let flat = jsFlat(source)
        if !(flat is AnyClass), let dynamic = flat as? JSDynamic {
            for key in dynamic.jsKeys { try jsSet(to, key, dynamic[jsKey: key]) }
            for key in (dynamic as? JSSymbolKeyed)?.jsSymbolKeys ?? [] { try jsSet(to, key, dynamic[jsKey: key]) }
        } else if let indexed = jsIndexedSource(source) {
            for key in jsKeysOf(indexed) { try jsSet(to, key, jsField(indexed, key)) }
        }
    }
    return to
}

/// An array or a string, whose own enumerable keys are its indexes (and an array's named keys) when it is spread or assigned from.
private func jsIndexedSource(_ value: Any?) -> Any? {
    let flat = jsFlat(value)
    return flat is JSArrayProtocol || flat is String ? flat : nil
}

/// `{ ...source }` into an object literal being built: the source's own enumerable keys, in order.
public func jsObjectSpread(_ target: JSObject, _ source: Any?) {
    if let indexed = jsIndexedSource(source) {
        for key in jsKeysOf(indexed) { target[key] = jsField(indexed, key) }
        return
    }
    let flat = jsFlat(source)
    guard !(flat is AnyClass), let dynamic = flat as? JSDynamic else { return }
    for key in dynamic.jsKeys { target[key] = dynamic[jsKey: key] }
    for key in (dynamic as? JSSymbolKeyed)?.jsSymbolKeys ?? [] { target[key] = dynamic[jsKey: key] }
}

/// `const { a, b, ...rest } = source`: the source's own enumerable properties but those the pattern names.
public func jsObjectRest(_ source: Any?, _ excluded: Set<String>) throws -> JSObject {
    try jsRequireObjectCoercible(source)
    let target = JSObject([])
    let flat = jsFlat(source)
    guard !(flat is AnyClass), let dynamic = flat as? JSDynamic else { return target }
    for key in dynamic.jsKeys where !excluded.contains(key) { target[key] = dynamic[jsKey: key] }
    for key in (dynamic as? JSSymbolKeyed)?.jsSymbolKeys ?? [] where !excluded.contains(key) { target[key] = dynamic[jsKey: key] }
    return target
}

/// `key in object`, for any dynamic value.
public func jsIn(_ key: String, _ object: Any?) -> Bool {
    switch jsIdentity(jsFlat(object)) {
    case is AnyClass: return false
    case let o as JSObject: return o.has(key)
    case let expando as JSExpando:
        if jsExpandoHas(expando, key) { return true }
        return !jsIsSymbolKey(key) && (expando.jsKeys.contains(key) || (expando as? JSMemberKeyed)?.jsHasMember(key) == true)
    case let d as JSDynamic:
        if jsIsSymbolKey(key) { return (d as? JSSymbolKeyed)?.jsHasSymbolKey(key) == true }
        return d.jsKeys.contains(key) || (d as? JSMemberKeyed)?.jsHasMember(key) == true || d[jsKey: key] != nil
    default: return false
    }
}

private struct JSTemplateRawEntry {
    weak var strings: JSArray<String>?
    let raw: JSArray<String>
}

/// A tagged template's strings array; translated code makes one per call site.
public func jsTemplateObject(_ cooked: [String], raw: [String]) -> JSArray<String> {
    let strings = JSArray(cooked)
    jsTemplateRawsLock.lock()
    if jsTemplateRaws.count >= jsTemplateRawsPruneThreshold {
        jsTemplateRaws = jsTemplateRaws.filter { $0.value.strings != nil }
        jsTemplateRawsPruneThreshold = max(64, jsTemplateRaws.count * 2)
    }
    jsTemplateRaws[ObjectIdentifier(strings)] = JSTemplateRawEntry(strings: strings, raw: JSArray(raw))
    jsTemplateRawsLock.unlock()
    return strings
}

/// `strings.raw`.
public func jsTemplateRaw(_ strings: JSArray<String>) -> JSArray<String> {
    jsTemplateRawIfPresent(strings) ?? strings
}

func jsTemplateRawIfPresent(_ strings: AnyObject) -> JSArray<String>? {
    jsTemplateRawsLock.lock()
    defer { jsTemplateRawsLock.unlock() }
    guard let entry = jsTemplateRaws[ObjectIdentifier(strings)], entry.strings === strings else { return nil }
    return entry.raw
}
private var jsTemplateRaws: [ObjectIdentifier: JSTemplateRawEntry] = [:]
private var jsTemplateRawsPruneThreshold = 64
private let jsTemplateRawsLock = JSUnfairLock()

/// The key order of an object literal with spreads (`{ ...a, b: 1 }`): each spread source's keys as it holds
/// them, then the literal's own, a key keeping its first position; integer keys first; only the `fields` it has.
public func jsLiteralKeyOrder(_ parts: [[String]], fields: [String]) -> [String] {
    var seen = Set<String>(), keys: [String] = []
    for key in parts.joined() where fields.contains(key) && seen.insert(key).inserted { keys.append(key) }
    let index = { (k: String) -> Bool in k.count <= 10 && (k == "0" || (k.first != "0" && k.allSatisfy(\.isNumber))) && (UInt64(k) ?? .max) < 4294967295 }
    return keys.filter(index).sorted { UInt64($0)! < UInt64($1)! } + keys.filter { !index($0) }
}
