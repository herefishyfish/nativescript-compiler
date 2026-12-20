package org.nativescript.kit

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/** What a lookup found, undefined included; a null `JSFound?` is a key nothing has. */
class JSFound(val value: Any?)

/**
 * `Cls.prototype` as script reaches it, for classes compiled in the kit generated from
 * core: the accessors and values `Object.defineProperty(Cls.prototype, …)` and
 * `Cls.prototype.x = v` put there, which instances of the class and of the classes
 * extending it read and write, and the class's own accessors. Each class's prototype
 * is one object, chained to its superclass's and, at the root, to `Object.prototype`.
 */
object JSPrototypes {
    // Concurrent: a worker's thread reads and fills them as the main thread does. JSObject keeps identity equality.
    private val table = ConcurrentHashMap<Class<*>, JSObject>()
    /** The class of each prototype object. */
    private val owners = ConcurrentHashMap<JSObject, Class<*>>()
    /** Accessors a class declares, put on its prototype when the prototype is first made. */
    private val declared = ConcurrentHashMap<Class<*>, MutableList<Pair<String, JSPropertyDescriptor>>>()
    private val builtins = ConcurrentHashMap<String, JSObject>()
    /** A class's static members by name, each read when script reads it (`Handler.initWithOwner`). */
    private val statics = ConcurrentHashMap<Class<*>, ConcurrentHashMap<String, () -> Any?>>()
    @Volatile internal var hasStaticName = false
    private val prototypeVersion = java.util.concurrent.atomic.AtomicInteger()

    /** The static methods and properties a class declares, for script that holds the class as a value. */
    fun declareStatics(cls: Class<*>, members: List<Pair<String, () -> Any?>>) {
        val own = statics.computeIfAbsent(cls) { ConcurrentHashMap() }
        for ((key, read) in members) {
            if (key == "name") hasStaticName = true
            own[key] = read
        }
    }

    /** A static member of a class or of a class it extends, as JavaScript's classes inherit statics; null where none has it. */
    fun staticMember(cls: Class<*>, key: String): JSFound? {
        var c: Class<*>? = cls
        while (c != null) {
            statics[c]?.get(key)?.let { return JSFound(it()) }
            c = c.superclass
        }
        return null
    }

    /** `Object.prototype`, with the methods translated code calls on any object. */
    val objectPrototype: JSObject = JSObject().also { p ->
        val key = { a: Array<out Any?> -> arg0(a).let { (jsBox(it) as? JSSymbol)?.key ?: jsToString(it) } }
        p["hasOwnProperty"] = JSMethod { self, a -> jsHasOwn(self, key(a)) }
        p["propertyIsEnumerable"] = JSMethod { self, a -> val k = key(a); jsHasOwn(self, k) && k in jsKeysOf(jsBox(self)) }
        p["isPrototypeOf"] = JSMethod { self, a ->
            val target = jsBox(self)
            var current = try { jsGetPrototypeOf(arg0(a)) } catch (_: JSException) { null }
            while (true) {
                val c = jsBox(current)
                if (c == null || c === JSNull) break
                if (c is JSObject && c === target) return@JSMethod true
                current = try { jsGetPrototypeOf(c) } catch (_: JSException) { null }
            }
            false
        }
        p["toString"] = JSMethod { self, _ -> jsObjectToString(self) }
        p["valueOf"] = JSMethod { self, _ -> self }
        for (k in listOf("hasOwnProperty", "propertyIsEnumerable", "isPrototypeOf", "toString", "valueOf")) p.defineProperty(k, JSPropertyDescriptor(enumerable = false))
        p.isPrototype = true
    }

    private fun arg0(a: Array<out Any?>): Any? = if (a.isEmpty()) null else a[0]

    private val writeLock = Any()
    private var batchDepth = 0
    private var batchDirty = false

    fun beginBatch() {
        synchronized(writeLock) { batchDepth++ }
    }

    fun endBatch() {
        synchronized(writeLock) {
            if (batchDepth > 0) batchDepth--
            if (batchDepth == 0 && batchDirty) {
                batchDirty = false
                prototypeVersion.incrementAndGet()
            }
        }
    }

    private fun bumpPrototypeVersion() {
        if (batchDepth > 0) batchDirty = true else prototypeVersion.incrementAndGet()
    }

    fun of(cls: Class<*>): JSObject = table[cls] ?: synchronized(writeLock) {
        table[cls] ?: JSObject().also { p ->
            owners[p] = cls
            p["constructor"] = cls
            p.defineProperty("constructor", JSPropertyDescriptor(enumerable = false))
            val sup = cls.superclass
            p.jsPrototype = if (sup != null && sup != Any::class.java) of(sup) else objectPrototype
            declared[cls]?.forEach { (key, d) -> try { p.defineProperty(key, d) } catch (_: JSException) {} }
            p.isPrototype = true
            for (k in p.jsSymbolKeys) JSSymbol.of(k)?.onPrototype = true
            table[cls] = p
            prototypesMade.incrementAndGet()
            bumpPrototypeVersion()
        }
    }

    /** The accessors a class declares (`get text()`, `set text(v)`): its prototype's own properties. */
    fun declare(cls: Class<*>, key: String, get: ((Any?) -> Any?)?, set: ((Any?, Any?) -> Unit)?) {
        val d = JSPropertyDescriptor(get = get, set = set, enumerable = false, configurable = true)
        synchronized(writeLock) {
            val existing = declared[cls]
            val list = existing ?: CopyOnWriteArrayList<Pair<String, JSPropertyDescriptor>>().also { declared[cls] = it }
            val at = list.indexOfFirst { it.first == key }
            if (at >= 0) list[at] = Pair(key, d) else list.add(Pair(key, d))
            table[cls]?.let { try { it.defineProperty(key, d) } catch (_: JSException) {} }
            if (existing == null) prototypesMade.incrementAndGet()
            bumpPrototypeVersion()
        }
    }

    /** The prototype a built-in kind of value has (`Array.prototype`), its own object. */
    fun builtin(name: String): JSObject = builtins[name] ?: builtins.computeIfAbsent(name) { JSObject().also { it.isPrototype = true } }

    private val customPrototypes = java.util.Collections.synchronizedMap(java.util.WeakHashMap<Any, Any?>())

    fun setPrototype(target: Any, proto: Any?) {
        customPrototypes[(target as? JSFunction)?.original ?: target] = proto
    }

    fun customPrototypeOf(target: Any): Any? = customPrototypes[(target as? JSFunction)?.original ?: target]

    /** `Object.getPrototypeOf` of a plain object: a class's prototype leads to its superclass's. */
    fun prototypeOf(o: JSObject): Any? {
        if (o === objectPrototype || o.jsNullPrototype) return jsNull
        if (customPrototypes.containsKey(o)) return customPrototypes[o]
        val superclass = owners[o]?.superclass
        if (superclass != null && superclass != Any::class.java) return of(superclass)
        return objectPrototype
    }

    /** `Object.getPrototypeOf` of a class constructor: its superclass, else `Function.prototype`. */
    fun prototypeOfClass(cls: Class<*>): Any? {
        if (customPrototypes.containsKey(cls)) return customPrototypes[cls]
        val superclass = cls.superclass
        if (superclass != null && superclass != Any::class.java) return superclass
        return builtin("Function")
    }

    /** The class whose prototype `p` is, or null for another object. */
    fun ownerOf(p: JSObject): Class<*>? = owners[p]

    /** A function put on a class's prototype under one of its methods' names (`proto.play = …`): kit methods look for replacements from now on. */
    internal fun onPrototypeWrite(p: JSObject, key: String) {
        val cls = owners[p] ?: return
        if (JSPatches.hasMethod(cls, key)) JSPatches.patched(key)
    }

    /** What a class's prototype reads for a key nothing on its chain has: the class's own method (`KeyframeAnimation.prototype.play`), or undefined. */
    internal fun methodOf(p: JSObject, key: String): Any? = owners[p]?.let { JSPatches.original(it, key) }

    /** Invalidates flat per-class caches when any prototype `JSObject` gains, loses, or redefines a property. */
    internal fun onPrototypeMutated() {
        prototypeVersion.incrementAndGet()
    }

    /** Flat per-class lookup cache: maps key -> holding `JSObject` or `MISS`, with cached getters/setters and `hasSymbols`. */
    private class FlatCache(val cls: Class<*>, val version: Int, val hasSymbols: Boolean) {
        val entries = ConcurrentHashMap<String, Any>()
        val setters = ConcurrentHashMap<String, Any>()
        val getters = ConcurrentHashMap<String, Any>()
    }
    private val MISS = Any()
    private val flatCaches = ConcurrentHashMap<Class<*>, FlatCache>()
    private val companionInitCache = ConcurrentHashMap<Class<*>, Boolean>()

    internal fun ensureCompanionInit(cls: Class<*>) {
        if (companionInitCache.containsKey(cls)) return
        val has = try {
            cls.getDeclaredField("Companion").get(null)
            true
        } catch (_: Throwable) {
            false
        }
        companionInitCache[cls] = has
    }
    /** The caches of the classes read last, compared by identity: hashing a Class on ART takes its monitor's slow path. */
    private val recentFlat = arrayOfNulls<FlatCache>(16)
    private var recentNext = 0

    private fun flatCacheFor(cls: Class<*>): FlatCache {
        val v = prototypeVersion.get()
        val recent = recentFlat
        for (i in recent.indices) {
            val c = recent[i] ?: break
            if (c.cls === cls && c.version == v) return c
        }
        return flatCacheSlow(cls, v).also { made ->
            for (i in recent.indices) {
                val c = recent[i]
                if (c == null || c.cls === cls) { recent[i] = made; return made }
            }
            recent[recentNext++ and 15] = made
        }
    }

    private fun flatCacheSlow(cls: Class<*>, v: Int): FlatCache {
        flatCaches[cls]?.let { if (it.version == v) return it }
        val chain = chainOf(cls)
        var anySym = false
        for (p in chain) if (p.hasSymbols) { anySym = true; break }
        val created = FlatCache(cls, v, anySym)
        if (prototypeVersion.get() == v) flatCaches[cls] = created
        return created
    }

    /** Whether any prototype in `cls`'s chain holds symbol key `key`. Skips map lookups when the chain has no symbols at all. */
    fun hasSymbol(cls: Class<*>, key: String): Boolean {
        if (table.isEmpty() && declared.isEmpty()) return false
        val cache = flatCacheFor(cls)
        if (!cache.hasSymbols) return false
        return holderIn(cls, key, cache) != null
    }

    /** The nearest prototype in a class's chain that has the key. */
    fun holder(cls: Class<*>, key: String): JSObject? {
        if (table.isEmpty() && declared.isEmpty()) return null
        val cache = flatCacheFor(cls)
        if (jsIsSymbolKey(key) && !cache.hasSymbols) return null
        return holderIn(cls, key, cache)
    }

    private fun holderIn(cls: Class<*>, key: String, cache: FlatCache): JSObject? {
        val hit = cache.entries[key]
        if (hit != null) return if (hit === MISS) null else hit as JSObject
        var found: JSObject? = null
        for (p in chainOf(cls)) if (p.has(key)) { found = p; break }
        cache.entries[key] = found ?: MISS
        return found
    }

    /** A class's prototypes, nearest first, as they were when `prototypesMade` was `made`. */
    private class Chain(val made: Int, val prototypes: Array<JSObject>)
    /** Counts prototypes made and classes first declaring accessors: a chain listed at an older count is listed again. */
    private val prototypesMade = java.util.concurrent.atomic.AtomicInteger()
    private val chains = ConcurrentHashMap<Class<*>, Chain>()

    private fun chainOf(cls: Class<*>): Array<JSObject> {
        val made = prototypesMade.get()
        chains[cls]?.let { if (it.made == made) return it.prototypes }
        val prototypes = ArrayList<JSObject>()
        var c: Class<*>? = cls
        while (c != null) {
            (table[c] ?: if (declared.containsKey(c)) of(c) else null)?.let { prototypes.add(it) }
            c = c.superclass
        }
        val result = prototypes.toTypedArray()
        if (prototypesMade.get() == made) chains[cls] = Chain(made, result)
        return result
    }

    /** The setter an accessor on a class's prototype chain has for a key; null where the chain holds no accessor for it. */
    @Suppress("UNCHECKED_CAST")
    fun setter(cls: Class<*>, key: String): ((Any?, Any?) -> Unit)? {
        if (table.isEmpty() && declared.isEmpty()) return null
        val cache = flatCacheFor(cls)
        if (jsIsSymbolKey(key) && !cache.hasSymbols) return null
        val hit = cache.setters[key]
        if (hit != null) return if (hit === MISS) null else hit as ((Any?, Any?) -> Unit)
        val fn = holderIn(cls, key, cache)?.setter(key)
        cache.setters[key] = fn ?: MISS
        return fn
    }

    /** What an instance without a value of its own reads for a key: its prototype chain's. */
    @Suppress("UNCHECKED_CAST")
    fun value(cls: Class<*>, key: String, receiver: Any?): Any? {
        // Every class's prototype owns `constructor = cls` in JS; when `cls` has no materialized prototype
        // yet, walking `chainOf(cls)` would otherwise skip `cls` and return a superclass's `constructor`
        // (e.g. `ButtonBase` for a `Button` whose base had `CSSType` touch `ButtonBase.prototype`).
        if (key == "constructor" && !table.containsKey(cls) && !declared.containsKey(cls)) {
            return if (receiver is JSDynamic && receiver.jsClassName == null) jsObjectBuiltin else cls
        }
        if (table.isEmpty() && declared.isEmpty()) return null
        val cache = flatCacheFor(cls)
        if (jsIsSymbolKey(key) && !cache.hasSymbols) return null
        val gHit = cache.getters[key]
        if (gHit != null) {
            return when {
                gHit === MISS -> null
                gHit is Function1<*, *> -> (gHit as (Any?) -> Any?)(receiver)
                else -> (gHit as JSObject).get(key, receiver)
            }
        }
        val h = holderIn(cls, key, cache)
        if (h == null) {
            cache.getters[key] = MISS
            return null
        }
        val getter = h.getter(key)
        if (getter != null) {
            cache.getters[key] = getter
            return getter(receiver)
        }
        cache.getters[key] = h
        return h.get(key, receiver)
    }
}

// `Class.getSimpleName` is a native call building the name each time; core reads a class's name per view (`getClass`).
private val simpleNames = java.util.concurrent.ConcurrentHashMap<Class<*>, String>()
private class SimpleNameEntry(val cls: Class<*>, val name: String)
private val recentNames = arrayOfNulls<SimpleNameEntry>(16)
private var recentNameNext = 0
private val classToString = java.util.concurrent.ConcurrentHashMap<Class<*>, JSMethod>()

internal fun jsClassName(cls: Class<*>): String {
    val recent = recentNames
    for (i in recent.indices) {
        val e = recent[i] ?: break
        if (e.cls === cls) return e.name
    }
    val name = simpleNames.computeIfAbsent(cls) { it.simpleName }
    val entry = SimpleNameEntry(cls, name)
    for (i in recent.indices) {
        val e = recent[i]
        if (e == null || e.cls === cls) { recent[i] = entry; return name }
    }
    recent[recentNameNext++ and 15] = entry
    return name
}

/** `Cls.prototype` and `Cls.member` of a class held as a value; else the Java class's own statics. */
internal fun jsClassGet(cls: Class<*>, key: String): Any? {
    if (key == "prototype") return jsTypedArrayClassPrototype(cls) ?: JSPrototypes.of(cls)
    if (key == "name" && !JSPrototypes.hasStaticName) return jsClassName(cls)
    JSPrototypes.staticMember(cls, key)?.let { return it.value }
    JSPrototypes.ensureCompanionInit(cls)
    JSPrototypes.staticMember(cls, key)?.let { return it.value }
    // A class's `name` is its own, as script declared it, before any static Java member.
    if (key == "name") return jsClassName(cls)
    // Function.prototype.toString: a class of the runtime's (`JSWeakRef`) is built in, as the platform's are.
    if (key == "toString") return classToString.computeIfAbsent(cls) { c ->
        val text = if (c.name.startsWith("org.nativescript.kit.JS")) "function ${jsClassName(c).removePrefix("JS")}() { [native code] }" else "class ${jsClassName(c)} {}"
        JSMethod { _, _ -> text }
    }
    // A nested class (`android.view.View.OnClickListener`).
    cls.classes.firstOrNull { it.simpleName == key }?.let { return it }
    return jsJavaGet(cls, key)
}

/** `Object.setPrototypeOf(target, proto)`. */
fun jsSetPrototypeOf(target: Any?, proto: Any?): Any? {
    val v = jsBox(target)
    if (v == null || v === JSNull) throw JSException(JSTypeError("Object.setPrototypeOf called on null or undefined"))
    val p = jsBox(proto)
    if (p != null && p !== JSNull && p !is JSObject && p !is JSDynamic && p !is Class<*>) throw JSException(JSTypeError("Object prototype may only be an Object or null"))
    if (v is JSObject) {
        if (p == null || p === JSNull) {
            v.jsPrototype = null
            v.jsNullPrototype = true
        } else {
            v.jsPrototype = p
            v.jsNullPrototype = false
        }
    }
    if (v is JSExpando) {
        JSSymbolData.prototypeSet(p)
        (v.jsExpando ?: JSObject.expando().also { v.jsExpando = it }).instanceProto = if (p is JSObject) p else null
    }
    JSPrototypes.setPrototype(v, if (p == null || p === JSNull) jsNull else p)
    return target
}

/** `Object.getPrototypeOf(value)`. */
fun jsGetPrototypeOf(value: Any?): Any? = when (val v = jsBox(value)) {
    null, JSNull -> throw JSException(JSTypeError("Cannot convert undefined or null to object"))
    is JSObject -> JSPrototypes.prototypeOf(v)
    is JSRecord<*> -> JSPrototypes.prototypeOf(v.obj)
    is Class<*> -> JSPrototypes.prototypeOfClass(v)
    is JSTypedArray<*, *> -> JSPrototypes.customPrototypeOf(v) ?: if (v.isPrototype) JSPrototypes.builtin("TypedArray") else jsTypedArrayPrototype(v.kind)
    is JSArray<*>, is Pair<*, *>, is Triple<*, *, *> -> JSPrototypes.builtin("Array")
    is String -> JSPrototypes.builtin("String")
    is Boolean -> JSPrototypes.builtin("Boolean")
    is JSMap<*, *> -> JSPrototypes.builtin("Map")
    is JSSet<*> -> JSPrototypes.builtin("Set")
    is JSSymbol -> JSPrototypes.builtin("Symbol")
    is JSBigInt -> JSPrototypes.builtin("BigInt")
    else -> when {
        jsNumeric(v) != null -> JSPrototypes.builtin("Number")
        JSPrototypes.customPrototypeOf(v) != null -> JSPrototypes.customPrototypeOf(v)
        jsIsFunction(v) -> JSPrototypes.builtin("Function")
        // An object literal's shape: a plain object.
        v is JSDynamic && v.jsClassName == null -> JSPrototypes.objectPrototype
        else -> JSPrototypes.of(v.javaClass)
    }
}

/** `Object.prototype.hasOwnProperty.call(object, key)`. */
fun jsHasOwn(target: Any?, key: String): Boolean = when (val v = jsBox(target)) {
    is Class<*> -> (key == "BYTES_PER_ELEMENT" || key == "prototype") && jsTypedArrayClassBytesPerElement(v) != null
    is JSError -> jsErrorOwns(v, key) || v.hasOwnProp(key) || (v as? JSExpando)?.jsExpando?.has(key) == true || key in v.jsKeys
    is JSTypedArray<*, *> -> (v.isPrototype && (v.protoProps?.has(key) == true || key == "BYTES_PER_ELEMENT" || (key == "constructor" && !v.deletedConstructor))) || key in v.jsKeys
    is JSObject -> v.has(key)
    is JSRecord<*> -> v.obj.has(key) || (v.backing?.let { jsHasOwn(it, key) } == true)
    is JSDefinable -> v.jsDefined?.has(key) == true || (v as? JSExpando)?.jsExpando?.has(key) == true || key in v.jsKeys
    is JSExpando -> v.jsExpando?.has(key) == true || key in v.jsKeys
    is JSDynamic -> key in v.jsKeys
    is JSArray<*> -> key == "length" || (jsArrayIndex(key)?.let { it < v.storage.size && v.jsHoles?.get(it.toInt()) != true } ?: (v.jsProperties?.has(key) == true))
    is String -> key == "length" || (jsArrayIndex(key)?.let { it < v.length } ?: false)
    is Function<*>, is JSFunction -> jsFunctionProperties(v, false)?.has(key) == true || (!jsFunctionIsDeleted(v, key) && (key == "length" || key == "name" || (key == "prototype" && v is JSMethod && v.constructible)))
    else -> false
}

/** `@decorator field` in a class: each decorator, the last first, is called with the class's prototype, the key and undefined. */
fun jsDecorateField(cls: Class<*>, key: String, decorators: List<Any?>) {
    for (d in decorators.asReversed()) jsCall(d, JSPrototypes.of(cls), key, null)
}

/** `@decorator class Cls {}`: each decorator, the last first, is called with what the ones before it gave. */
fun jsDecorate(cls: Class<*>, decorators: List<Any?>) {
    var target: Any? = cls
    for (d in decorators.asReversed()) {
        val result = jsCall(d, target)
        if (jsTruthy(result)) target = result
    }
    if (jsBox(target) !== cls) throw JSException(JSTypeError("A class decorator that replaces the class is not supported in a compiled app"))
}

/**
 * An instance of a class generated from core: the properties script gives it beyond the
 * fields it declares (`this[key] = v`, symbol-keyed ones included), its methods named by
 * symbols (`[prop.setNative](value)`), and what its class's prototype defines.
 */
interface JSExpando : JSDynamic, JSSymbolKeyed, JSDeletable {
    var jsExpando: JSObject?
    /** The method a class declares under the symbol whose key this is; the method takes its receiver as `this`. */
    fun jsSymbolMethod(key: String): JSMethod? = null
    /** Appends symbol keys declared as fields on this class and its superclasses (before dynamic `jsExpando` keys). */
    fun jsCollectDeclaredSymbolKeys(out: MutableList<String>) {}
    override fun jsCollectSymbolKeys(out: MutableList<String>) {
        jsCollectDeclaredSymbolKeys(out)
        jsExpando?.jsCollectSymbolKeys(out)
    }
    override val jsSymbolKeys: List<String>
        get() {
            val out = ArrayList<String>()
            jsCollectSymbolKeys(out)
            return out
        }
    override fun jsDelete(key: String): Boolean = jsExpando?.delete(key) ?: true
}

/** A subclass's keys: its base's (which end with the expando's), then its own fields', then the expando's. */
fun jsKeysBeforeExpando(inherited: List<String>, own: List<String>, expando: JSObject?): List<String> {
    val added = expando?.jsKeys
    if (added.isNullOrEmpty()) return inherited + own
    return inherited.dropLast(added.size) + own + added
}

/**
 * An object of a program class whose declared fields `Object.defineProperty` may give a descriptor (an accessor, read-only,
 * hidden): such a field's accessors defer to the descriptor kept in `jsDefined`.
 */
interface JSDefinable : JSDynamic {
    var jsDefined: JSObject?
    fun jsDefinable(key: String): Boolean
    /** Whether the definable key is one of the class's accessors, which no object has as its own until it is defined. */
    fun jsDefinableAccessor(key: String): Boolean
}

/** A definable field's value where it was given a descriptor (its getter's, run with the object as `this`), else null. */
fun jsDefinedGet(obj: JSDefinable, key: String): JSFound? {
    val own = obj.jsDefined ?: return null
    return if (own.has(key)) JSFound(own.get(key, obj)) else null
}

/** A write of a definable field given a descriptor: its setter, or its value where writable (strict code: a refused write throws). False where it has none. */
fun jsDefinedSet(obj: JSDefinable, key: String, value: Any?): Boolean {
    val own = obj.jsDefined ?: return false
    if (!own.has(key)) return false
    val setter = own.setter(key)
    if (setter != null) setter(obj, value) else own.put(key, value)
    return true
}

/** A definable field's key as `Object.keys` lists it: per its descriptor where it has one, else `declared`. */
fun jsDefinedKeys(obj: JSDefinable, key: String, declared: List<String>): List<String> {
    val own = obj.jsDefined
    if (own == null || !own.has(key)) return declared
    return if (key in own.jsKeys) listOf(key) else listOf()
}

/** A key a class does not declare as a field: a symbol-named method, the instance's own property, or its prototype's. */
fun jsExpandoGet(obj: JSExpando, key: String): Any? {
    if (jsIsSymbolKey(key)) {
        obj.jsSymbolMethod(key)?.let { return it }
        ViewMixinHooks.nativeSetterMethod(key)?.let { return it }
    }
    val own = obj.jsExpando
    if (own != null && own.has(key)) return own.get(key, obj)
    // A prototype `Object.setPrototypeOf` gave the object (masonkit's style prototypes): its chain before the class's.
    jsInstanceHolder(own, key)?.let { return it.get(key, obj) }
    val inherited = JSPrototypes.value(obj.javaClass, key, obj)
    if (inherited != null) return inherited
    if (!jsIsSymbolKey(key)) ViewMixinHooks.mixinMembers[key]?.let { return it(obj) }
    return null
}

fun jsExpandoSet(obj: JSExpando, key: String, value: Any?) {
    val own = obj.jsExpando
    if (own != null && own.has(key)) {
        val setter = own.setter(key)
        if (setter != null) setter(obj, value) else own.put(key, value)
        return
    }
    val held = jsInstanceHolder(own, key)
    if (held != null) held.setter(key)?.let { return it(obj, value) }
    else JSPrototypes.setter(obj.javaClass, key)?.let { return it(obj, value) }
    (obj.jsExpando ?: JSObject.expando().also { obj.jsExpando = it })[key] = value
    // Without a noted order the new key is last already: the expando's keys follow the fields'.
    if (obj is JSKeyOrdered && obj.jsOrder != null && !jsIsSymbolKey(key)) obj.jsKeyMade(key)
    if (obj is JSKeysMade && obj.jsMade != null && !jsIsSymbolKey(key)) jsMadeAgain(obj, key)
}

/** `key in object` for what the object does not declare as a field. */
fun jsExpandoHas(obj: JSExpando, key: String): Boolean =
    obj.jsExpando?.has(key) == true || (jsIsSymbolKey(key) && obj.jsSymbolMethod(key) != null) || jsInstanceHolder(obj.jsExpando, key) != null || JSPrototypes.holder(obj.javaClass, key) != null

/** The object of the chain of the prototype `Object.setPrototypeOf` gave a kit object (kept on its `own` expando) that has `key`. */
internal fun jsInstanceHolder(own: JSObject?, key: String): JSObject? {
    var p = jsBox(own?.instanceProto ?: return null)
    var depth = 0
    while (p is JSObject && depth++ < 64) {
        if (p.storage.containsKey(key)) return p
        p = jsBox(p.jsPrototype)
    }
    return null
}

/** A property an object was given at run time (`Object.defineProperty(this, key, …)`), which hides its class's member of that name. */
fun jsOwnProperty(target: Any?, key: String): JSFound? {
    val own = (jsBox(target) as? JSExpando)?.jsExpando ?: return null
    return if (own.has(key)) JSFound(own.get(key, target)) else null
}

/** A function value called as a method of `receiver`; `optional` is `?.()`, which an undefined or null function skips. */
fun jsCallValue(function: Any?, receiver: Any?, optional: Boolean, vararg args: Any?): Any? {
    if (optional && jsIsNullish(function)) return null
    val f = jsBox(function)
    if (f is JSMethod) return jsBox(f.call(receiver, args))
    return jsCall(f, *args)
}

/** A method found on a prototype (`super[key]`), called with `receiver` as `this`; a TypeError where there is none. */
fun jsCallFound(method: JSMethod?, receiver: Any?, vararg args: Any?): Any? {
    if (method == null) throw JSException(JSTypeError("method is not a function"))
    return jsBox(method.call(receiver, args))
}

/** Lifecycle hook registered by a plugin `applyMixins(View, [...])` class. */
data class ViewLifecycleHook(
    val initNativeView: ((Any) -> Unit)? = null,
    val disposeNativeView: ((Any) -> Unit)? = null,
)

/** Hooks installed by plugin `applyMixins(View, [...])` extensions: native view lifecycle, `[prop.setNative]`, and dynamic mixin members. */
object ViewMixinHooks {
    val lifecycleHooks: MutableList<ViewLifecycleHook> = mutableListOf()
    val nativeSetterHooks: MutableMap<String, (Any, Any?) -> Unit> = mutableMapOf()
    val mixinMembers: MutableMap<String, (Any) -> Any?> = mutableMapOf()

    fun runInitNativeView(view: Any) {
        for (hook in lifecycleHooks) hook.initNativeView?.invoke(view)
    }

    fun runDisposeNativeView(view: Any) {
        for (hook in lifecycleHooks) hook.disposeNativeView?.invoke(view)
    }

    internal fun nativeSetterMethod(key: String): JSMethod? {
        if (nativeSetterHooks.isEmpty()) return null
        val desc = JSSymbol.of(key)?.jsDescription ?: return null
        if (!desc.endsWith(":setNative")) return null
        val prop = desc.removeSuffix(":setNative")
        val setter = nativeSetterHooks[prop] ?: return null
        return JSMethod { recv, args ->
            if (recv != null) setter(recv, args.firstOrNull())
            null
        }
    }
}

/** A method field read from [receiver] for a typed shape view: binds any [JSMethod] to [receiver] so unboxing preserves `this`. */
fun jsMethodField(receiver: Any?, key: String): Any? {
    val v = jsBox(jsField(receiver, key))
    return if (v is JSMethod) JSMethod(v.name, v.length) { _, a -> v.call(receiver, a) } else v
}
