package org.nativescript.kit

import java.lang.ref.SoftReference
import java.lang.ref.WeakReference
import java.util.IdentityHashMap

/** A tagged template's strings array; translated code makes one per call site. */
fun jsTemplateObject(cooked: List<String>, raw: List<String>): JSArray<String> {
    val strings = JSArray(ArrayList(cooked))
    templateRaws[strings] = JSArray(ArrayList(raw))
    return strings
}

/** `strings.raw`. */
fun jsTemplateRaw(strings: JSArray<String>): JSArray<String> = templateRaws[strings] ?: strings

internal fun jsTemplateRawIfPresent(strings: JSArray<*>): JSArray<String>? = templateRaws[strings]

private val templateRaws = java.util.Collections.synchronizedMap(IdentityHashMap<JSArray<String>, JSArray<String>>())

/**
 * A JavaScript symbol: equal only to itself. As a property key it is `key`,
 * a string no JavaScript code spells, which `Object.keys`, `for…in` and JSON skip.
 */
class JSSymbol(val jsDescription: String?) {
    val key: String = "\u0000@@" + count.incrementAndGet()

    init {
        byKey[key] = WeakReference(this)
        if (count.get() % 256 == 0) byKey.values.removeIf { it.get() == null }
    }

    override fun toString(): String = "Symbol(${jsDescription ?: ""})"
    fun valueOf(): JSSymbol = this

    /** Classes whose objects hold this symbol's key only as plain own data, checked once each (`JSSymbolData`). */
    @JvmField internal val dataClasses: Array<Class<*>?> = arrayOfNulls(4)
    @JvmField internal var dataNext = 0
    /** A prototype has held this key: an object missing it may inherit it, so `jsGetSym` takes the general path. */
    @Volatile @JvmField internal var onPrototype = false

    companion object {
        private val count = java.util.concurrent.atomic.AtomicInteger()
        /** Weak: a symbol nothing holds any more is gone, though an object may still have a property under its key. */
        private val byKey = java.util.concurrent.ConcurrentHashMap<String, WeakReference<JSSymbol>>()
        private val registry = java.util.concurrent.ConcurrentHashMap<String, JSSymbol>()

        /** `Symbol.for(key)`: one symbol per key, program-wide. */
        fun `for`(key: String): JSSymbol = registry.computeIfAbsent(key) { JSSymbol(it) }

        /** `Symbol.keyFor(symbol)`: the key of a registered symbol. */
        fun keyFor(symbol: JSSymbol): String? = symbol.jsDescription?.takeIf { registry[it] === symbol }

        val iterator = JSSymbol("Symbol.iterator")
        val asyncIterator = JSSymbol("Symbol.asyncIterator")
        val toPrimitive = JSSymbol("Symbol.toPrimitive")
        val toStringTag = JSSymbol("Symbol.toStringTag")
        val hasInstance = JSSymbol("Symbol.hasInstance")
        val dispose = JSSymbol("Symbol.dispose")
        val asyncDispose = JSSymbol("Symbol.asyncDispose")
        val species = JSSymbol("Symbol.species")

        /** The symbol a property key stands for. */
        fun of(key: String): JSSymbol? = if (jsIsSymbolKey(key)) byKey[key]?.get() else null
    }
}

/** `Symbol(description)`. */
fun jsSymbol(description: String?): JSSymbol = JSSymbol(description)

/** Whether a property key is a symbol's. */
@Suppress("NOTHING_TO_INLINE")
inline fun jsIsSymbolKey(key: String): Boolean = key.isNotEmpty() && key[0] == '\u0000'

/**
 * The symbol keys a class declares members under, each read by `keyAt(place)`, which the front found fixed (JavaScript reads
 * them once, where the class is defined): `of` gives a key's place (the first where two are one), or -1. Until every key has
 * read without throwing, `of` reads them in order up to the key's, as comparing each in turn would.
 */
class JSKeyIndex(private val count: Int, private val keyAt: (Int) -> String) {
    @Volatile private var places: HashMap<String, Int>? = null

    fun of(key: String): Int {
        places?.let { return it[key] ?: -1 }
        var complete = true
        val built = try {
            HashMap<String, Int>(count * 2).also { m ->
                for (i in 0 until count) {
                    val k = keyAt(i)
                    if (k.isEmpty() || k == "undefined") {
                        complete = false
                        break
                    }
                    m.putIfAbsent(k, i)
                }
            }
        } catch (_: Exception) {
            complete = false
            null
        }
        if (complete && built != null) {
            places = built
            return built[key] ?: -1
        }
        for (i in 0 until count) if (keyAt(i) == key) return i
        return -1
    }
}

/** An object with symbol-keyed properties, which print after its other keys. */
interface JSSymbolKeyed {
    val jsSymbolKeys: List<String>
    /** Appends this object's own symbol keys into `out` without allocating intermediate lists. */
    fun jsCollectSymbolKeys(out: MutableList<String>) {
        out.addAll(jsSymbolKeys)
    }
}

/** `[Symbol.toPrimitive](hint)` on a class. */
interface JSToPrimitive {
    fun jsToPrimitive(hint: String): Any?
}

/** `get [Symbol.toStringTag]()` on a class. */
interface JSToStringTag {
    val jsToStringTag: String
}

/** An object's `[Symbol.toStringTag]` held as a property (an untyped literal's): Object.prototype.toString names it so. */
internal fun jsStringTag(value: Any): String? = (value as? JSDynamic)?.jsGet(JSSymbol.toStringTag.key) as? String

internal fun jsUserPrimitive(value: JSToPrimitive, hint: String): Any? = jsBox(value.jsToPrimitive(hint))

/** `Object.getOwnPropertySymbols(value)`. */
fun jsOwnPropertySymbols(value: Any?): JSArray<JSSymbol> {
    val raw = (value as? JSRecord<*>)?.obj ?: value
    if (raw is JSObject && !raw.hasSymbols) return JSArray()
    if (raw is JSExpando) {
        val exp = raw.jsExpando
        if (exp == null || !exp.hasSymbols) {
            val keys = ArrayList<String>(4)
            raw.jsCollectDeclaredSymbolKeys(keys)
            if (keys.isEmpty()) return JSArray()
            val out = ArrayList<JSSymbol>(keys.size)
            for (i in 0 until keys.size) JSSymbol.of(keys[i])?.let { out.add(it) }
            return JSArray(out)
        }
    }
    val keyed = raw as? JSSymbolKeyed ?: return JSArray()
    val keys = ArrayList<String>()
    keyed.jsCollectSymbolKeys(keys)
    if (keys.isEmpty()) return JSArray()
    val out = ArrayList<JSSymbol>(keys.size)
    for (i in 0 until keys.size) JSSymbol.of(keys[i])?.let { out.add(it) }
    return JSArray(out)
}

/** `Object.prototype.toString.call(value)`. */
fun jsObjectToString(value: Any?): String = when (val v = jsBox(value)) {
    null -> "[object Undefined]"
    JSNull -> "[object Null]"
    is JSToStringTag -> "[object ${v.jsToStringTag}]"
    is JSArray<*> -> "[object Array]"
    is String -> "[object String]"
    is Boolean -> "[object Boolean]"
    is JSError -> "[object Error]"
    is JSDate -> "[object Date]"
    is JSRegExp -> "[object RegExp]"
    is JSMap<*, *> -> "[object Map]"
    is JSSet<*> -> "[object Set]"
    is JSThenable -> "[object Promise]"
    is JSSymbol -> "[object Symbol]"
    is Function<*>, is JSFunction -> "[object Function]"
    else -> if (jsNumeric(v) != null) "[object Number]" else jsStringTag(v)?.let { "[object $it]" } ?: "[object Object]"
}

/** `new WeakRef(target)`'s target: undefined or null is V8's TypeError. */
fun <T : Any> jsWeakRefTarget(target: T?): T = target ?: throw JSException(JSTypeError("WeakRef: invalid target"))

/** App code's `new WeakRef(value)` of an untyped value: only an object can be held weakly. */
fun <T : Any> jsWeakTarget(target: T?): T {
    if (target == null || target === JSNull || target is Unit || target is Double || target is String || target is Boolean || target is JSBigInt) throw JSException(JSTypeError("WeakRef: invalid target"))
    return target
}

/**
 * NativeScript's `WeakRef`: `get()` (and the standard `deref()`) is the object while it lives. Soft, as V8 clears a
 * WeakRef only in a full collection: core holds objects this alone keeps (an Animation its AnimatorListener reaches
 * through one) and expects them while they work; ART clears a weak reference in any collection.
 */
class JSWeakRef<T : Any>(target: T?) : JSDynamic {
    private var ref: SoftReference<T>? = target?.let { SoftReference(it) }

    fun get(): T? = ref?.get()
    fun deref(): T? = ref?.get()
    fun clear() { ref = null }

    // Read untyped (`view.nsView?.get()` on a native view): by name, as release builds rename members reflection would find.
    override fun jsGet(key: String): Any? = when (key) {
        "get", "deref" -> jsFunction { ref?.get() }
        "toString" -> jsFunction { "[object WeakRef]" }
        else -> null
    }
    override fun jsInvoke(key: String, __a: Array<out Any?>): Any? = when (key) {
        "get", "deref" -> ref?.get()
        "toString" -> "[object WeakRef]"
        else -> jsNoMethod
    }
    override fun toString(): String = "[object WeakRef]"
    override fun jsSet(key: String, value: Any?) {}
    override val jsKeys: List<String> get() = emptyList()
    override val jsClassName: String? get() = "WeakRef"
}

/** A `WeakMap` or `WeakSet`, whose contents cannot be listed. */
interface JSWeakCollection : JSDynamic

/** The object (or non-registered Symbol) a weak collection's key must be; null for a primitive or registered Symbol. */
private fun weakKey(key: Any?): Any? {
    val v = jsIdentity(jsBox(key)) ?: return null
    if (v is JSSymbol) return if (JSSymbol.keyFor(v) == null) v else null
    return if (v === JSNull || v is String || v is Boolean || jsNumeric(v) != null) null else v
}

/** The slots of a key that carries its weak collections' values itself; null for one that cannot. */
private fun slotsOf(key: Any, create: Boolean): JSWeakSlots? {
    val holder = when (key) {
        is JSObject -> key
        is JSExpando -> key.jsExpando ?: if (create) JSObject().also { key.jsExpando = it } else return null
        else -> return null
    }
    return holder.weakSlots ?: if (create) synchronized(holder) { holder.weakSlots ?: JSWeakSlots().also { holder.weakSlots = it } } else null
}

/**
 * A JavaScript `WeakMap`: keys by identity, held weakly; an entry goes with its key. A plain object
 * or a script class instance keeps its own entries, so the value may reach the key; any other key's
 * entry is the map's, its value held strongly.
 */
class JSWeakMap<K, V>() : JSWeakCollection {
    private val table = JSWeakIdentityTable<Any?>()

    constructor(entries: Iterable<*>) : this() {
        @Suppress("UNCHECKED_CAST")
        for (e in entries) { val (k, v) = e as Pair<K, V>; set(k, v) }
    }

    @Suppress("UNCHECKED_CAST")
    fun get(key: K): V? {
        val k = weakKey(key) ?: return null
        slotsOf(k, false)?.let { return it.get(this) as V? }
        return if (table.isEmpty) null else table.get(k) as V?
    }

    fun has(key: K): Boolean {
        val k = weakKey(key) ?: return false
        slotsOf(k, false)?.let { return it.has(this) }
        return !table.isEmpty && table.containsKey(k)
    }

    fun set(key: K, value: V): JSWeakMap<K, V> {
        val k = weakKey(key) ?: throw JSException(JSTypeError("Invalid value used as weak map key"))
        val slots = slotsOf(k, true)
        if (slots != null) slots.set(this, value) else table.set(k, value)
        return this
    }

    fun delete(key: K): Boolean {
        val k = weakKey(key) ?: return false
        slotsOf(k, false)?.let { return it.remove(this) }
        return table.remove(k)
    }

    override fun jsGet(key: String): Any? = null
    override fun jsSet(key: String, value: Any?) {}
    override val jsKeys: List<String> get() = emptyList()
    override val jsClassName: String? get() = "WeakMap"
}

/** A JavaScript `WeakSet`: members by identity, held weakly. */
class JSWeakSet<T>() : JSWeakCollection {
    private val map = JSWeakMap<T, Boolean>()

    constructor(values: Iterable<*>) : this() {
        @Suppress("UNCHECKED_CAST")
        for (v in values) add(v as T)
    }

    fun add(value: T): JSWeakSet<T> {
        if (weakKey(value) == null) throw JSException(JSTypeError("Invalid value used in weak set"))
        map.set(value, true)
        return this
    }

    fun has(value: T): Boolean = map.has(value)
    fun delete(value: T): Boolean = map.delete(value)

    override fun jsGet(key: String): Any? = null
    override fun jsSet(key: String, value: Any?) {}
    override val jsKeys: List<String> get() = emptyList()
    override val jsClassName: String? get() = "WeakSet"
}

/** `delete object[key]`. */
fun jsDelete(target: Any?, key: String): Boolean = when (val v = jsIdentity(jsBox(target))) {
    is Class<*> -> if ((key == "BYTES_PER_ELEMENT" || key == "prototype") && jsTypedArrayClassBytesPerElement(v) != null) throw JSException(JSTypeError("Cannot delete property '$key'")) else true
    is JSObject -> if (v.delete(key)) true else throw JSException(JSTypeError("Cannot delete property '$key' of #<Object>"))
    is JSRecord<*> -> jsDelete(v.obj, key)
    is JSError -> if (v.deleteOwn(key)) true else throw JSException(JSTypeError("Cannot delete property '$key' of #<Error>"))
    is JSTypedArray<*, *> -> if (v.isPrototype) v.deleteProtoOwn(key) else true
    is JSDynamic -> when {
        jsRestriction(v) >= 2 && key in v.jsKeys -> throw JSException(JSTypeError("Cannot delete property '$key' of #<Object>"))
        v is JSDeletable -> v.jsDelete(key)
        else -> true
    }
    is JSDeletable -> v.jsDelete(key)
    is JSArray<*> -> v.jsDeleteKey(key)
    is Function<*>, is JSFunction -> jsFunctionDelete(v, key)
    else -> true
}

/** `{ ...source }` into an object literal being built: the source's own enumerable keys, symbols last. */
fun jsObjectSpread(target: JSObject, source: Any?) {
    val boxed = jsBox(source)
    if (boxed is JSArray<*> || boxed is String) {
        for (key in jsKeysOf(boxed)) target[key] = jsField(boxed, key)
        return
    }
    val dynamic = boxed as? JSDynamic ?: return
    for (key in dynamic.jsKeys) target[key] = dynamic.jsGet(key)
    if (dynamic is JSSymbolKeyed) for (key in dynamic.jsSymbolKeys) target[key] = dynamic.jsGet(key)
}

/** `const { a, ...rest } = source`: a new object of the source's own enumerable keys but those the pattern names. */
fun jsObjectRest(source: Any?, taken: List<String>): JSObject {
    jsRequireObjectCoercible(source)
    val rest = JSObject()
    jsObjectSpread(rest, source)
    for (key in taken) rest.delete(key)
    return rest
}

/** A property's slot when it is an accessor or its attributes are not all true. */
class JSPropertySlot(
    var get: ((Any?) -> Any?)? = null,
    var set: ((Any?, Any?) -> Unit)? = null,
    var rawGet: Any? = null,
    var rawSet: Any? = null,
    var isAccessor: Boolean = false,
    var enumerable: Boolean = true,
    var writable: Boolean = true,
    var configurable: Boolean = true,
) {
    val isPlain: Boolean get() = !isAccessor && enumerable && writable && configurable
}

/** A property descriptor as `Object.defineProperty` reads it. */
class JSPropertyDescriptor(
    val value: Any? = null,
    val hasValue: Boolean = false,
    val get: ((Any?) -> Any?)? = null,
    val set: ((Any?, Any?) -> Unit)? = null,
    val rawGet: Any? = null,
    val rawSet: Any? = null,
    val enumerable: Boolean? = null,
    val writable: Boolean? = null,
    val configurable: Boolean? = null,
) {
    companion object {
        /** A descriptor object script wrote (`{ value, enumerable, get() {…} }`). */
        fun of(o: Any?): JSPropertyDescriptor {
            val d = jsBox(o) as? JSDynamic ?: throw JSException(JSTypeError("Property description must be an object: ${jsToString(o)}"))
            val has = { k: String -> jsHasKey(d, k) }
            val rawG = if (has("get")) jsBox(d.jsGet("get")) else null
            val rawS = if (has("set")) jsBox(d.jsGet("set")) else null
            val getFn: ((Any?) -> Any?)? = rawG?.let { f ->
                when (f) {
                    is JSMethod -> f.call0 ?: { self: Any? -> f.call(self, JS_EMPTY_ARGS) }
                    is JSFunction -> { _: Any? -> f.body(emptyList()) }
                    is Function<*> -> { _: Any? -> jsCall(f) }
                    else -> throw JSException(JSTypeError("Getter must be a function: ${jsInspect(f)}"))
                }
            }
            val setFn: ((Any?, Any?) -> Unit)? = rawS?.let { f ->
                when (f) {
                    is JSMethod -> {
                        val c1 = f.call1
                        if (c1 != null) { self: Any?, v: Any? -> c1(self, v); Unit }
                        else { self: Any?, v: Any? -> f.call(self, arrayOf(v)); Unit }
                    }
                    is JSFunction -> { _: Any?, v: Any? -> f.body(listOf(v)); Unit }
                    is Function<*> -> { _: Any?, v: Any? -> jsCall(f, v); Unit }
                    else -> throw JSException(JSTypeError("Setter must be a function: ${jsInspect(f)}"))
                }
            }
            return JSPropertyDescriptor(
                value = if (has("value")) d.jsGet("value") else null, hasValue = has("value"),
                get = getFn,
                set = setFn,
                rawGet = rawG,
                rawSet = rawS,
                enumerable = if (has("enumerable")) jsTruthy(d.jsGet("enumerable")) else null,
                writable = if (has("writable")) jsTruthy(d.jsGet("writable")) else null,
                configurable = if (has("configurable")) jsTruthy(d.jsGet("configurable")) else null,
            )
        }
    }
}

/** A function that reads `this`: a method of an untyped object literal. `length` is script's count of its parameters. */
class JSMethod(val call: (Any?, Array<out Any?>) -> Any?) : Function<Any?> {
    var length = 0
    var name = ""
    var constructible = true
    internal var call0: ((Any?) -> Any?)? = null
    internal var call1: ((Any?, Any?) -> Any?)? = null
    constructor(length: Int, call: (Any?, Array<out Any?>) -> Any?) : this(call) { this.length = length }
    constructor(name: String, length: Int, call: (Any?, Array<out Any?>) -> Any?) : this(call) { this.name = name; this.length = length }

    fun invoke0(self: Any?): Any? {
        val c = call0
        return if (c != null) c(self) else call(self, JS_EMPTY_ARGS)
    }
    fun invoke1(self: Any?, a0: Any?): Any? {
        val c = call1
        return if (c != null) c(self, a0) else call(self, arrayOf(a0))
    }

    companion object {
        fun nullary(fn: (Any?) -> Any?): JSMethod = JSMethod { s, _ -> fn(s) }.also { it.call0 = fn }
        fun nullary(name: String, fn: (Any?) -> Any?): JSMethod = JSMethod { s, _ -> fn(s) }.also { it.call0 = fn; it.name = name; it.length = 0 }
        fun unary(fn: (Any?, Any?) -> Any?): JSMethod = JSMethod { s, a -> fn(s, if (a.isEmpty()) null else a[0]) }.also { it.call1 = fn }
        fun unary(length: Int, fn: (Any?, Any?) -> Any?): JSMethod = JSMethod { s, a -> fn(s, if (a.isEmpty()) null else a[0]) }.also { it.call1 = fn; it.length = length }
        fun unary(name: String, fn: (Any?, Any?) -> Any?): JSMethod = JSMethod { s, a -> fn(s, if (a.isEmpty()) null else a[0]) }.also { it.call1 = fn; it.name = name; it.length = 1 }
        fun binary(fn: (Any?, Any?, Any?) -> Any?): JSMethod = JSMethod { s, a ->
            fn(s, if (a.isEmpty()) null else a[0], if (a.size > 1) a[1] else null)
        }.also { it.call1 = { s, a0 -> fn(s, a0, null) } }
        fun binary(name: String, fn: (Any?, Any?, Any?) -> Any?): JSMethod = JSMethod { s, a ->
            fn(s, if (a.isEmpty()) null else a[0], if (a.size > 1) a[1] else null)
        }.also { it.call1 = { s, a0 -> fn(s, a0, null) }; it.name = name; it.length = 2 }
    }
}

/**
 * The `this` of a class's method read by name: the object it is called on when that is one of the class's, else the
 * object it was read from. Typed callbacks drop the `thisArg` script gives them, so a call without an object of the class
 * runs on the one the method was read from.
 */
@Suppress("UNCHECKED_CAST")
fun <T : Any> jsMethodReceiver(self: Any?, own: T, cls: Class<*>): T = if (cls.isInstance(self)) self as T else own

/** A method read from a prototype for an instance (`View.prototype._setMinWidthNative`): the instance is its `this`. */
fun jsBoundTo(value: Any?, receiver: Any?): Any? = if (value is JSMethod) JSFunction { args -> value.call(receiver, args.toTypedArray()) } else value

/** Whether `target` inherits from `Object.prototype` (any non-nullish value except `Object.create(null)`). */
private fun jsInheritsObjectProto(target: Any?): Boolean {
    val v = jsBox(target) ?: return false
    if (v === JSNull) return false
    if (v is JSObject && v.jsPrototype === JSNull) return false
    return true
}

/** Host fast-path dispatch hooks registered by the Android kit for hottest 0/1/2-arg dynamic calls. */
internal var jsCallMethod0Host: ((Any?, String) -> Any?)? = null
internal var jsCallMethod1Host: ((Any?, String, Any?) -> Any?)? = null
internal var jsCallMethod2Host: ((Any?, String, Any?, Any?) -> Any?)? = null

/** Zero-vararg exact-arity fast paths for `jsCallMethod` (0–3 arguments). */
fun jsCallMethod(target: Any?, key: String): Any? {
    if (key == "toString" && target is Class<*>) {
        if (target === JSWeakRef::class.java) return "function WeakRef() { [native code] }"
        return if (target.name.startsWith("org.nativescript.kit.JS")) "function ${jsClassName(target).removePrefix("JS")}() { [native code] }" else "class ${jsClassName(target)} {}"
    }
    jsCallMethod0Host?.let { host ->
        val hit = host(target, key)
        if (hit !== JS_HOST_UNHANDLED) return hit
    }
    if ((key == "bind" || key == "call" || key == "apply") && jsIsFunction(target)) return jsCallMethod(target, key, *JS_EMPTY_ARGS)
    if (target is JSDynamic) { val r = target.jsInvoke(key, JS_EMPTY_ARGS); if (r !== jsNoMethod) return jsBox(r) }
    var f = jsGet(target, key)
    if (jsBox(f) == null && jsInheritsObjectProto(target) && JSPrototypes.objectPrototype.has(key)) f = JSPrototypes.objectPrototype[key]
    if (f is JSMethod) return jsBox(f.invoke0(target))
    return jsCall(f)
}

fun jsCallMethod(target: Any?, key: String, a0: Any?): Any? {
    if (key == "forEach" && target is JSMap<*, *> && target.size == 0.0) return null
    jsCallMethod1Host?.let { host ->
        val hit = host(target, key, a0)
        if (hit !== JS_HOST_UNHANDLED) return hit
    }
    if ((key == "bind" || key == "call" || key == "apply") && jsIsFunction(target)) return jsCallMethod(target, key, *arrayOf(a0))
    if (target is JSDynamic) { val r = target.jsInvoke(key, arrayOf(a0)); if (r !== jsNoMethod) return jsBox(r) }
    var f = jsGet(target, key)
    if (jsBox(f) == null && jsInheritsObjectProto(target) && JSPrototypes.objectPrototype.has(key)) f = JSPrototypes.objectPrototype[key]
    if (f is JSMethod) return jsBox(f.invoke1(target, a0))
    return jsCall(f, a0)
}

fun jsCallMethod(target: Any?, key: String, a0: Any?, a1: Any?): Any? {
    jsCallMethod2Host?.let { host ->
        val hit = host(target, key, a0, a1)
        if (hit !== JS_HOST_UNHANDLED) return hit
    }
    if ((key == "bind" || key == "call" || key == "apply") && jsIsFunction(target)) return jsCallMethod(target, key, *arrayOf(a0, a1))
    if (target is JSDynamic) { val r = target.jsInvoke(key, arrayOf(a0, a1)); if (r !== jsNoMethod) return jsBox(r) }
    var f = jsGet(target, key)
    if (jsBox(f) == null && jsInheritsObjectProto(target) && JSPrototypes.objectPrototype.has(key)) f = JSPrototypes.objectPrototype[key]
    if (f is JSMethod) return jsBox(f.call(target, arrayOf(a0, a1)))
    return jsCall(f, a0, a1)
}

fun jsCallMethod(target: Any?, key: String, a0: Any?, a1: Any?, a2: Any?): Any? {
    if ((key == "bind" || key == "call" || key == "apply") && jsIsFunction(target)) return jsCallMethod(target, key, *arrayOf(a0, a1, a2))
    if (target is JSDynamic) { val r = target.jsInvoke(key, arrayOf(a0, a1, a2)); if (r !== jsNoMethod) return jsBox(r) }
    var f = jsGet(target, key)
    if (jsBox(f) == null && jsInheritsObjectProto(target) && JSPrototypes.objectPrototype.has(key)) f = JSPrototypes.objectPrototype[key]
    if (f is JSMethod) return jsBox(f.call(target, arrayOf(a0, a1, a2)))
    return jsCall(f, a0, a1, a2)
}

/** `object.method(args)` on an untyped object: a method sees the object as `this`. */
fun jsCallMethod(target: Any?, key: String, vararg args: Any?): Any? {
    // `fn.call(thisArg, …)`, `fn.apply(thisArg, list)` of a function value: a method sees `thisArg`, any other function ignores it.
    // `fn.bind(thisArg, …)`: a method sees `thisArg`; the arguments given come first.
    if (key == "bind" && jsIsFunction(target)) {
        val self = args.getOrNull(0)
        val given = args.drop(1)
        val orig = (target as? JSFunction)?.original
        val method = target as? JSMethod ?: (target as? JSMethodHolder)?.method ?: orig as? JSMethod ?: (orig as? JSMethodHolder)?.method
        return JSMethod { _, a -> if (method != null) jsBox(method.call(self, (given + a).toTypedArray())) else jsCall(target, *(given + a).toTypedArray()) }.also { it.constructible = false }
    }
    if ((key == "call" || key == "apply") && jsIsFunction(target)) {
        val rest = if (key == "call") args.drop(1) else (jsBox(args.getOrNull(1)) as? JSArray<*>)?.storage?.toList() ?: listOf()
        val orig = (target as? JSFunction)?.original
        val method = target as? JSMethod ?: (target as? JSMethodHolder)?.method ?: orig as? JSMethod ?: (orig as? JSMethodHolder)?.method
        return if (method != null) jsBox(method.call(args.getOrNull(0), rest.toTypedArray())) else jsCall(target, *rest.toTypedArray())
    }
    if (target is JSDynamic) { val r = target.jsInvoke(key, args); if (r !== jsNoMethod) return jsBox(r) }
    var f = jsGet(target, key)
    // What every object inherits (`hasOwnProperty`), where the object has nothing of that name.
    if (jsBox(f) == null && jsInheritsObjectProto(target) && JSPrototypes.objectPrototype.has(key)) f = JSPrototypes.objectPrototype[key]
    if (f is JSMethod) return jsBox(f.call(target, args))
    return jsCall(f, *args)
}

/** `object?.method(args)`: undefined when the object is undefined or null. */
fun jsCallMethodIfPresent(target: Any?, key: String, vararg args: Any?): Any? = if (jsIsNullish(target)) null else jsCallMethod(target, key, *args)

/** An object whose accessor properties print as `[Getter]`, `[Setter]` or `[Getter/Setter]`. */
interface JSAccessorKeyed {
    fun jsAccessorKind(key: String): String?
}

/** What inspect prints in place of an accessor's value. */
class JSInspectAccessor(val kind: String)

/** `Object.defineProperty(object, key, descriptor)`. */
fun jsDefineProperty(target: Any?, key: String, descriptor: Any?): Any? {
    val d = JSPropertyDescriptor.of(descriptor)
    val definable = jsBox(target) as? JSDefinable
    if (definable != null && definable.jsDefinable(key)) {
        val own = definable.jsDefined ?: JSObject().also { definable.jsDefined = it }
        // A declared field is an own property already; an accessor's key becomes one only now.
        if (!own.has(key) && !definable.jsDefinableAccessor(key)) own[key] = definable.jsGet(key)
        own.defineProperty(key, d)
        return target
    }
    when (val v = jsBox(target)) {
        is JSObject -> v.defineProperty(key, d)
        is JSRecord<*> -> v.obj.defineProperty(key, d)
        // A field the class declares is the field, as a typed read finds it.
        is JSExpando -> if (v.jsExpando?.has(key) != true && key in v.jsKeys) jsDefineDeclared(v, key, d) else {
            val own = v.jsExpando ?: JSObject().also { v.jsExpando = it }
            val made = !own.has(key)
            own.defineProperty(key, d)
            if (made && v is JSKeyOrdered && v.jsOrder != null && !jsIsSymbolKey(key)) v.jsKeyMade(key)
            if (made && v is JSKeysMade && v.jsMade != null && !jsIsSymbolKey(key)) jsMadeAgain(v, key)
        }
        is Function<*>, is JSFunction -> jsEnsureFunctionProperties(v).defineProperty(key, d)
        is JSError -> v.defineOwn(key, d)
        is JSArray<*> -> when {
            key == "length" -> {
                if (d.get != null || d.set != null) throw JSException(JSTypeError("Cannot redefine property: length"))
                if (d.hasValue) jsSet(v, key, d.value)
            }
            jsArrayIndex(key) != null -> {
                val idx = jsArrayIndex(key)?.toInt() ?: 0
                val existingSide = v.jsProperties?.has(key) == true
                if (existingSide || d.get != null || d.set != null || d.writable == false || d.enumerable == false || d.configurable == false) {
                    val side = v.jsProperties ?: JSObject().also { v.jsProperties = it }
                    if (!side.has(key) && idx < v.storage.size && v.jsHoles?.get(idx) != true) {
                        side[key] = v.storage[idx]
                    }
                    side.defineProperty(key, d)
                    if (idx >= v.storage.size) v.setLength(idx + 1)
                    if (d.hasValue) {
                        @Suppress("UNCHECKED_CAST") (v as JSArray<Any?>).setAt(idx, d.value)
                    }
                } else if (d.hasValue) jsSet(v, key, d.value)
            }
            else -> (v.jsProperties ?: JSObject().also { v.jsProperties = it }).defineProperty(key, d)
        }
        is JSTypedArray<*, *> -> if (jsArrayIndex(key) != null) jsDefineDeclared(v, key, d) else {
            if (key == "BYTES_PER_ELEMENT") throw JSException(JSTypeError("Cannot redefine property: BYTES_PER_ELEMENT"))
            if (key == "constructor") v.deletedConstructor = false
            (v.protoProps ?: JSObject().also { v.protoProps = it }).defineProperty(key, d)
        }
        is JSPromise<*> -> v.defineOwnProperty(key, d)
        is JSDynamic -> jsDefineDeclared(v, key, d)
        else -> throw JSException(JSTypeError("Object.defineProperty called on non-object"))
    }
    return target
}

private fun jsDefineDeclared(v: JSDynamic, key: String, d: JSPropertyDescriptor) {
    if (d.get != null || d.set != null) throw JSException(JSTypeError("Cannot define an accessor on a typed object: $key"))
    // A symbol key is in no key listing, enumerable or not.
    if (d.writable == false || (d.enumerable == false && !jsIsSymbolKey(key)) || d.configurable == false) throw JSException(JSTypeError("Cannot restrict a typed object's field: $key"))
    if (d.hasValue) v.jsSet(key, d.value)
}

/** `Object.defineProperties(object, descriptors)`. */
fun jsDefineProperties(target: Any?, descriptors: Any?): Any? {
    for (key in jsKeysOf(descriptors)) jsDefineProperty(target, key, jsGet(descriptors, key))
    for (sym in jsOwnPropertySymbols(descriptors).storage) {
        val desc = jsOwnPropertyDescriptor(descriptors, sym.key) as? JSObject
        if ((desc?.get("enumerable") as? Boolean) != false) jsDefineProperty(target, sym.key, jsGet(descriptors, sym.key))
    }
    return target
}

/** `Object.getOwnPropertyDescriptor(object, key)`. */
fun jsOwnPropertyDescriptor(target: Any?, key: String): Any? = when (val v = jsBox(target)) {
    is Class<*> -> when (key) {
        "BYTES_PER_ELEMENT" -> jsTypedArrayClassBytesPerElement(v)?.let { JSObject(listOf(Pair("value", it), Pair("writable", false), Pair("enumerable", false), Pair("configurable", false))) }
        "prototype" -> jsTypedArrayClassPrototype(v)?.let { JSObject(listOf(Pair("value", it), Pair("writable", false), Pair("enumerable", false), Pair("configurable", false))) }
        else -> null
    }
    is JSObject -> v.descriptor(key)
    is JSRecord<*> -> v.obj.descriptor(key)
    is JSError -> v.ownDescriptor(key) ?: (v as? JSExpando)?.jsExpando?.descriptor(key) ?: jsDeclaredDescriptor(v, key)
    is JSTypedArray<*, *> -> when {
        v.isPrototype && v.protoProps?.has(key) == true -> v.protoProps?.descriptor(key)
        v.isPrototype && key == "BYTES_PER_ELEMENT" -> JSObject(listOf(Pair("value", v.BYTES_PER_ELEMENT), Pair("writable", false), Pair("enumerable", false), Pair("configurable", false)))
        v.isPrototype && key == "constructor" && !v.deletedConstructor -> JSObject(listOf(Pair("value", v.javaClass), Pair("writable", true), Pair("enumerable", false), Pair("configurable", true)))
        else -> jsDeclaredDescriptor(v, key)
    }
    is JSDefinable -> v.jsDefined?.descriptor(key) ?: (if (v is JSExpando) v.jsExpando?.descriptor(key) else null) ?: jsDeclaredDescriptor(v, key)
    is JSExpando -> v.jsExpando?.descriptor(key) ?: jsDeclaredDescriptor(v, key)
    is JSArray<*> -> when {
        key == "length" -> JSObject(listOf(Pair("value", v.length), Pair("writable", jsRestriction(v) < 3), Pair("enumerable", false), Pair("configurable", false)))
        v.jsProperties?.has(key) == true -> v.jsProperties?.descriptor(key)
        else -> {
            val idx = jsArrayIndex(key)
            if (idx != null && idx < v.storage.size && v.jsHoles?.get(idx.toInt()) != true) {
                val level = jsRestriction(v)
                JSObject(listOf(Pair("value", v.storage[idx.toInt()]), Pair("writable", level < 3), Pair("enumerable", true), Pair("configurable", level < 2)))
            } else {
                null
            }
        }
    }
    is String -> when {
        key == "length" -> JSObject(listOf(Pair("value", v.length.toDouble()), Pair("writable", false), Pair("enumerable", false), Pair("configurable", false)))
        else -> {
            val idx = jsArrayIndex(key)
            if (idx != null && idx < v.length) JSObject(listOf(Pair("value", v[idx.toInt()].toString()), Pair("writable", false), Pair("enumerable", true), Pair("configurable", false))) else null
        }
    }
    is Function<*>, is JSFunction -> jsFunctionProperties(v, false)?.descriptor(key) ?: if (jsFunctionIsDeleted(v, key)) null else when (key) {
        "name" -> JSObject(listOf(Pair("value", jsFunctionGet(v, "name") ?: ""), Pair("writable", false), Pair("enumerable", false), Pair("configurable", true)))
        "length" -> JSObject(listOf(Pair("value", jsFunctionGet(v, "length") ?: 0.0), Pair("writable", false), Pair("enumerable", false), Pair("configurable", true)))
        "prototype" -> if (v is JSMethod && v.constructible) JSObject(listOf(Pair("value", jsFunctionGet(v, "prototype")), Pair("writable", true), Pair("enumerable", false), Pair("configurable", false))) else null
        else -> null
    }
    is JSDynamic -> jsDeclaredDescriptor(v, key)
    else -> null
}

/** The descriptor of a key a typed object declares: a writable, enumerable data property, as far as freezing left it. */
private fun jsDeclaredDescriptor(v: JSDynamic, key: String): JSObject? = if (key !in v.jsKeys) null else {
    val level = jsRestriction(v)
    JSObject(listOf(Pair("value", v.jsGet(key)), Pair("writable", level < 3), Pair("enumerable", true), Pair("configurable", level < 2)))
}

/** `Object.getOwnPropertyNames(value)`. */
fun jsOwnPropertyNames(value: Any?): JSArray<String> = when (val v = jsBox(value)) {
    is JSObject -> JSArray(ArrayList(v.ownPropertyNames))
    is JSRecord<*> -> JSArray(ArrayList(v.obj.ownPropertyNames))
    is JSArray<*> -> JSArray(ArrayList((0 until v.storage.size).filter { v.jsHoles?.get(it) != true }.map { it.toString() } + "length" + (v.jsProperties?.ownPropertyNames ?: emptyList())))
    is String -> JSArray(ArrayList(v.indices.map { it.toString() } + "length"))
    else -> JSArray(ArrayList(jsKeysOf(v)))
}

/** `Object.getOwnPropertyDescriptors(value)`. */
fun jsOwnPropertyDescriptors(value: Any?): JSObject {
    val v = jsBox(value)
    if (v == null || v === JSNull) throw JSException(JSTypeError("Cannot convert undefined or null to object"))
    val out = JSObject()
    for (name in jsOwnPropertyNames(v).storage) {
        jsOwnPropertyDescriptor(v, name)?.let { out.put(name, it) }
    }
    for (sym in jsOwnPropertySymbols(v).storage) {
        jsOwnPropertyDescriptor(v, sym.key)?.let { out.put(sym.key, it) }
    }
    return out
}

/** `Reflect.ownKeys(target)`. */
fun jsOwnKeys(value: Any?): JSArray<Any?> {
    val v = jsBox(value)
    if (v == null || v === JSNull || (jsTypeof(v) != "object" && !jsIsFunction(v))) {
        throw JSException(JSTypeError("Reflect.ownKeys called on non-object"))
    }
    val out = ArrayList<Any?>()
    for (name in jsOwnPropertyNames(v).storage) out.add(name)
    for (sym in jsOwnPropertySymbols(v).storage) out.add(sym)
    return JSArray(out)
}

/** `Reflect.has(target, key)`. */
fun jsReflectHas(target: Any?, key: String): Boolean {
    val v = jsBox(target)
    if (v == null || v === JSNull || (jsTypeof(v) != "object" && !jsIsFunction(v))) {
        throw JSException(JSTypeError("Reflect.has called on non-object"))
    }
    return jsHasKey(v, key)
}

/** `Reflect.deleteProperty(target, key)`. */
fun jsReflectDelete(target: Any?, key: String): Boolean {
    val v = jsBox(target)
    if (v == null || v === JSNull || (jsTypeof(v) != "object" && !jsIsFunction(v))) {
        throw JSException(JSTypeError("Reflect.deleteProperty called on non-object"))
    }
    return try { jsDelete(v, key) } catch (_: JSException) { false }
}

/** How far `Object.preventExtensions`, `seal` or `freeze` closed an object other than a plain one. */
private val restricted = JSWeakIdentityTable<Int>()

/** The classes with any restricted instance, compared by identity: an object of another class needs no table lookup. */
@Volatile private var restrictedClasses: Array<Class<*>> = emptyArray()

/** 0: open; 1: not extensible; 2: sealed; 3: frozen. */
fun jsRestriction(obj: Any): Int {
    if (restricted.isEmpty) return 0
    val cls = obj.javaClass
    for (c in restrictedClasses) if (c === cls) return restricted.get(obj) ?: 0
    return 0
}

private fun restrict(value: Any?, level: Int) {
    when (val v = jsBox(value)) {
        is JSObject -> v.restrict(level >= 2, level >= 3)
        null, JSNull, is String, is Boolean, is Double, is JSSymbol -> {}
        else -> synchronized(restricted) {
            if (restrictedClasses.none { it === v.javaClass }) restrictedClasses = restrictedClasses + v.javaClass
            restricted.set(v, maxOf(restricted.get(v) ?: 0, level))
        }
    }
}

/** `Object.freeze(value)`. */
fun <T> jsFreeze(value: T): T { restrict(value, 3); return value }

/** `Object.seal(value)` and `Object.preventExtensions(value)`. */
fun <T> jsRestrict(value: T, sealed: Boolean): T { restrict(value, if (sealed) 2 else 1); return value }

private fun level(value: Any?): Int? = when (val v = jsBox(value)) {
    is JSObject -> if (v.isFrozen) 3 else if (v.isSealed) 2 else if (v.extensible) 0 else 1
    null, JSNull, is String, is Boolean, is Double, is JSSymbol -> null
    else -> jsRestriction(v)
}

/** `Object.isFrozen(value)`: primitives are. */
fun jsIsFrozen(value: Any?): Boolean = (level(value) ?: 3) == 3
fun jsIsSealed(value: Any?): Boolean = (level(value) ?: 3) >= 2
fun jsIsExtensible(value: Any?): Boolean = (level(value) ?: 1) == 0

/** `Object.fromEntries(entries)`. */
fun <V> jsObjectFromEntries(entries: Iterable<Pair<String, V>>): JSRecord<V> {
    val record = JSRecord<V>()
    for ((k, v) in entries) record[k] = v
    return record
}

@JvmName("jsObjectFromAnyEntries")
fun <K, V> jsObjectFromEntries(entries: Iterable<Pair<K, V>>): JSRecord<V> {
    val record = JSRecord<V>()
    for ((k, v) in entries) record[jsPropertyKey(k)] = v
    return record
}

/** Null where code checked without strictNullChecks puts it in a slot Kotlin types non-null; reads of it fail as JavaScript's would. */
@Suppress("UNCHECKED_CAST")
fun <T> jsUncheckedNull(): T = null as T

/** A field declared without a value (Kotlin's `lateinit`) read by name before it is set: undefined, as script reads it. */
inline fun jsUnsetIsUndefined(read: () -> Any?): Any? = try { read() } catch (_: UninitializedPropertyAccessException) { null }

/** An app class's name as script knows it, where its Kotlin name is another. */
@Retention(AnnotationRetention.RUNTIME)
@Target(AnnotationTarget.CLASS)
annotation class JSClassName(val name: String)

fun jsConstructorName(v: Any?): String = when (v) {
    is Class<*> -> jsConstructorName(v)
    is JSFunction -> (jsFunctionGet(v, "name") as? String) ?: ""
    else -> ""
}

/** A class's name as JavaScript gives a constructor's: the library's error classes by their JavaScript names. */
fun jsConstructorName(c: Class<*>): String = when {
    c == JSError::class.java -> "Error"
    c == JSTypeError::class.java -> "TypeError"
    c == JSRangeError::class.java -> "RangeError"
    c == JSSyntaxError::class.java -> "SyntaxError"
    c == JSReferenceError::class.java -> "ReferenceError"
    c == JSEvalError::class.java -> "EvalError"
    c == JSURIError::class.java -> "URIError"
    c == JSAggregateError::class.java -> "AggregateError"
    Function::class.java.isAssignableFrom(c) || JSFunction::class.java.isAssignableFrom(c) -> "Function"
    else -> c.getAnnotation(JSClassName::class.java)?.name ?: c.simpleName
}
