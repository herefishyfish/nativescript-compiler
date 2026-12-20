package org.nativescript.kit

import java.lang.ref.WeakReference

/** SameValueZero for collection keys: strings by code units, numbers by value with NaN equal to NaN and -0 to +0, objects (tuples and data classes too) by identity. */
private fun jsSameKey(a: Any?, b: Any?): Boolean {
    if (a === b) return true
    if (a == null || b == null) return false
    if (a is String) return b is String && a == b
    if (a is Double && b is Double) {
        val x: Double = a
        val y: Double = b
        return x == y || (x.isNaN() && y.isNaN())
    }
    return jsSameOtherKey(a, b)
}

/** jsSameKey past strings and numbers, kept apart so the common keys' path stays small enough to inline. */
private fun jsSameOtherKey(a: Any, b: Any): Boolean {
    if (a is JSNullish<*> || b is JSNullish<*>) return a is JSNullish<*> && b is JSNullish<*> && jsSameKey(a.jsAny, b.jsAny)
    val x = jsIdentity(a) ?: return false
    val y = jsIdentity(b) ?: return false
    if (x === y) return true
    if (x.isFunctionKey() || y.isFunctionKey()) return jsSameFunction(jsKeyFunction(x), jsKeyFunction(y))
    if (x is Boolean && y is Boolean) return x == y
    if (x is JSBigInt || y is JSBigInt) return x == y
    val m = jsNumeric(x)
    val n = jsNumeric(y)
    if (m != null || n != null) return m != null && n != null && (m == n || (m.isNaN() && n.isNaN()))
    return false
}

private fun Any.isFunctionKey(): Boolean = this is JSAdapted || this is JSFunction || this is kotlin.reflect.KCallable<*>

/** The function a key stands for: an adapter's or an untyped wrapper's original. References to one function are equal, not identical. */
private fun jsKeyFunction(f: Any): Any {
    var g = f
    while (true) g = when (g) { is JSAdapted -> g.original; is JSFunction -> g.original ?: return g; else -> return g }
}

/** A hash agreeing with jsSameKey. */
private fun jsKeyHash(key: Any?): Int = when (key) {
    null -> 0
    is String -> key.hashCode()
    is Double -> { val d: Double = key; if (d == 0.0) 0 else d.hashCode() }
    else -> jsOtherKeyHash(key)
}

private fun jsOtherKeyHash(key: Any): Int = when (key) {
    is JSNullish<*> -> jsKeyHash(key.jsAny)
    is JSAdapted, is JSFunction, is kotlin.reflect.KCallable<*> -> jsKeyFunction(key).let { if (it is kotlin.reflect.KCallable<*>) it.hashCode() else System.identityHashCode(it) }
    is Boolean, is JSBigInt -> key.hashCode()
    else -> jsNumeric(key)?.let { if (it == 0.0) 0 else it.hashCode() } ?: System.identityHashCode(jsIdentity(key))
}

internal class JSCollectionCursor {
    var position = 0
    var done = false
}

/**
 * Insertion-ordered entries with tombstones in parallel arrays, indexed by chained hashing as V8's OrderedHashTable
 * is: a bucket holds its newest entry, `chain` each entry's older neighbour. Iteration follows JavaScript when the
 * collection changes underneath it: added entries are visited, deleted ones not yet reached are skipped, and after
 * `clear()` iteration resumes from the start of whatever is added next.
 */
internal class JSOrderedTable(private val withValues: Boolean) {
    // Empty until the first entry: most of core's maps and sets (a style's CSS variables, a state's change map) stay empty,
    // and five arrays of eight each cost a view a few hundred bytes apiece.
    private var keys: Array<Any?> = NO_VALUES
    private var values: Array<Any?> = NO_VALUES
    private var hashes = NO_INTS
    private var chain = NO_INTS
    private var buckets = NO_INTS
    private var shift = 32
    /** Entries used, tombstones included. */
    private var used = 0
    var live = 0
        private set
    private var cursors: ArrayList<WeakReference<JSCollectionCursor>>? = null

    private fun bucket(hash: Int): Int = (hash * -0x61c88647) ushr shift

    /** The entry holding `key`, or -1. */
    fun find(key: Any?): Int {
        if (live == 0) return -1
        val hash = jsKeyHash(key)
        var e = buckets[bucket(hash)]
        while (e >= 0) {
            if (hashes[e] == hash && jsSameKey(keys[e], key)) return e
            e = chain[e]
        }
        return -1
    }

    fun key(entry: Int): Any? = keys[entry]
    fun value(entry: Int): Any? = values[entry]
    fun setValue(entry: Int, value: Any?) { values[entry] = value }

    /** Adds `key`, which the table does not hold. */
    fun append(key: Any?, value: Any?) {
        if (used == keys.size) {
            if (keys.isEmpty()) allocateInitial() else rebuild()
        }
        val hash = jsKeyHash(key)
        val e = used++
        keys[e] = key
        if (withValues) values[e] = value
        hashes[e] = hash
        val b = bucket(hash)
        chain[e] = buckets[b]
        buckets[b] = e
        live++
    }

    private fun allocateInitial() {
        keys = arrayOfNulls(INITIAL_CAPACITY)
        if (withValues) values = arrayOfNulls(INITIAL_CAPACITY)
        hashes = IntArray(INITIAL_CAPACITY)
        chain = IntArray(INITIAL_CAPACITY)
        buckets = IntArray(INITIAL_CAPACITY).also { it.fill(-1) }
        shift = 32 - Integer.numberOfTrailingZeros(INITIAL_CAPACITY)
    }

    fun remove(key: Any?): Boolean {
        val e = find(key)
        if (e < 0) return false
        // The entry stays in its chain, matching nothing.
        keys[e] = DELETED
        if (withValues) values[e] = null
        live--
        return true
    }

    fun removeAll() {
        if (used == 0) return
        keys = NO_VALUES
        if (withValues) values = NO_VALUES
        hashes = NO_INTS
        chain = NO_INTS
        buckets = NO_INTS
        shift = 32
        used = 0
        live = 0
        cursors?.let { for (weak in it) weak.get()?.position = 0 }
    }

    fun makeCursor(): JSCollectionCursor {
        val cursor = JSCollectionCursor()
        val list = cursors ?: ArrayList<WeakReference<JSCollectionCursor>>(2).also { cursors = it }
        if (list.size >= 8) list.removeAll { it.get() == null }
        list.add(WeakReference(cursor))
        return cursor
    }

    /** The next live entry for `cursor`, or -1 when it is done. */
    fun next(cursor: JSCollectionCursor): Int {
        if (cursor.done) return -1
        while (cursor.position < used) {
            val e = cursor.position++
            if (keys[e] !== DELETED) return e
        }
        cursor.done = true
        // A finished iteration needs no repositioning: dropped now, not at the next GC.
        cursors?.let { list ->
            for (i in list.indices.reversed()) if (list[i].get().let { it == null || it === cursor }) list.removeAt(i)
        }
        return -1
    }

    /** Full: twice the room, or the same room without tombstones when they are most of it. Cursors keep their place. */
    private fun rebuild() {
        val capacity = if (live * 2 <= keys.size && keys.size >= 16) keys.size else keys.size * 2
        val newKeys = arrayOfNulls<Any?>(capacity)
        val newValues: Array<Any?> = if (withValues) arrayOfNulls(capacity) else NO_VALUES
        val newHashes = IntArray(capacity)
        val remap = IntArray(used + 1)
        var n = 0
        for (e in 0 until used) {
            remap[e] = n
            if (keys[e] === DELETED) continue
            newKeys[n] = keys[e]
            if (withValues) newValues[n] = values[e]
            newHashes[n] = hashes[e]
            n++
        }
        remap[used] = n
        cursors?.let { list ->
            list.removeAll { it.get() == null }
            for (weak in list) weak.get()?.let { it.position = remap[minOf(it.position, used)] }
        }
        keys = newKeys
        values = newValues
        hashes = newHashes
        chain = IntArray(capacity)
        buckets = IntArray(capacity).also { it.fill(-1) }
        shift = 32 - Integer.numberOfTrailingZeros(capacity)
        used = n
        for (e in 0 until n) {
            val b = bucket(hashes[e])
            chain[e] = buckets[b]
            buckets[b] = e
        }
    }

    /** The live entries' indices, in order. */
    val entries: List<Int> get() = if (live == 0) emptyList() else (0 until used).filter { keys[it] !== DELETED }

    /** Zero-allocation string signature for string-keyed sets (fast path for 0 or 1 live entry). */
    fun joinStringKeys(sep: Char, reusableSb: StringBuilder? = null): String {
        if (live == 0) return ""
        if (live == 1) {
            for (i in 0 until used) {
                val k = keys[i]
                if (k !== DELETED) return (k as? String) ?: ""
            }
            return ""
        }
        val sb = if (reusableSb != null) {
            reusableSb.setLength(0)
            reusableSb
        } else {
            StringBuilder(live * 12)
        }
        var first = true
        for (i in 0 until used) {
            val k = keys[i]
            if (k === DELETED) continue
            if (!first) sb.append(sep) else first = false
            sb.append(k as? String ?: "")
        }
        return sb.toString()
    }

    fun anyStringKeyIn(set: HashSet<String>): Boolean {
        if (live == 0) return false
        for (i in 0 until used) {
            val k = keys[i]
            if (k !== DELETED && k is String && set.contains(k)) return true
        }
        return false
    }

    fun stringKeyBitmask(bits: HashMap<String, Int>): Int {
        if (live == 0) return 0
        var mask = 0
        for (i in 0 until used) {
            val k = keys[i]
            if (k !== DELETED && k is String) {
                val b = bits[k]
                if (b != null) mask = mask or b
            }
        }
        return mask
    }

    private companion object {
        const val INITIAL_CAPACITY = 4
        val NO_VALUES = arrayOfNulls<Any?>(0)
        val NO_INTS = IntArray(0)
        /** A deleted entry's key: no key is it. */
        val DELETED = Any()
    }
}

/** A key as the collection stores it: -0 as +0. A boxed Double's `==` tells them apart, so the comparison is on the primitive. */
@Suppress("UNCHECKED_CAST")
private fun <K> jsNormalizedKey(key: K): K {
    if (key !is Double) return key
    val d: Double = key
    return if (d == 0.0) 0.0 as K else key
}

/** A JavaScript `Map`: insertion-ordered, reference semantics, SameValueZero keys. */
@Suppress("UNCHECKED_CAST")
open class JSMap<K, V>() : Iterable<Pair<K, V>>, JSReactiveConvertible {
    private var _table: JSOrderedTable? = null
    var jsTracker: JSTracker? = null

    private fun ensureTable(): JSOrderedTable = _table ?: JSOrderedTable(withValues = true).also { _table = it }

    constructor(entries: Iterable<Pair<K, V>>) : this() {
        for ((k, v) in entries) set(k, v)
    }

    open fun get(key: K): V? {
        val tracker = jsTracker
        val t = _table
        if (t == null) {
            tracker?.track()
            return null
        }
        val e = t.find(key)
        if (tracker == null) return if (e < 0) null else t.value(e) as V
        tracker.track()
        val v = if (e < 0) null else t.value(e) as V
        jsReactiveAny(v)
        return v
    }

    open fun set(key: K, value: V): JSMap<K, V> {
        val t = ensureTable()
        val e = t.find(key)
        if (e >= 0) {
            if (jsSameValue(t.value(e), value)) return this
            t.setValue(e, value)
        } else t.append(jsNormalizedKey(key), value)
        jsTracker?.trigger()
        return this
    }

    open fun has(key: K): Boolean {
        jsTracker?.track()
        val t = _table ?: return false
        return t.find(key) >= 0
    }

    open fun delete(key: K): Boolean {
        val t = _table ?: return false
        val removed = t.remove(key)
        if (removed) jsTracker?.trigger()
        return removed
    }

    open fun clear() {
        val t = _table ?: return
        if (t.live == 0) return
        t.removeAll()
        jsTracker?.trigger()
    }

    val size: Double get() { jsTracker?.track(); return (_table?.live ?: 0).toDouble() }

    /** Zero-allocation key signature for string sets (used by CSS selector plan caching). */
    internal fun joinStringKeys(sep: Char): String = _table?.joinStringKeys(sep) ?: ""

    fun forEach(f: (V) -> Unit) {
        val t = _table ?: return
        if (t.live == 0) return
        val cursor = t.makeCursor()
        while (true) { val e = t.next(cursor); if (e < 0) break; f(t.value(e) as V) }
    }

    fun forEach(f: (V, K, JSMap<K, V>) -> Unit) {
        val t = _table ?: return
        if (t.live == 0) return
        val cursor = t.makeCursor()
        while (true) { val e = t.next(cursor); if (e < 0) break; f(t.value(e) as V, t.key(e) as K, this) }
    }

    fun forEach(f: (V, K) -> Unit) {
        val t = _table ?: return
        if (t.live == 0) return
        val cursor = t.makeCursor()
        while (true) { val e = t.next(cursor); if (e < 0) break; f(t.value(e) as V, t.key(e) as K) }
    }

    fun keys(): JSIterator<K> {
        jsTracker?.track()
        val t = ensureTable()
        val cursor = t.makeCursor()
        return JSIterator { val e = t.next(cursor); if (e < 0) JSIterator.END else t.key(e) }
    }

    fun values(): JSIterator<V> {
        jsTracker?.track()
        val t = ensureTable()
        val cursor = t.makeCursor()
        return JSIterator { val e = t.next(cursor); if (e < 0) JSIterator.END else t.value(e) }
    }

    fun entries(): JSIterator<Pair<K, V>> {
        jsTracker?.track()
        val t = ensureTable()
        val cursor = t.makeCursor()
        return JSIterator { val e = t.next(cursor); if (e < 0) JSIterator.END else Pair(t.key(e) as K, t.value(e) as V) }
    }

    override fun iterator(): Iterator<Pair<K, V>> = entries()

    val jsEntries: List<Pair<Any?, Any?>> get() {
        val t = _table ?: return emptyList()
        return t.entries.map { Pair(t.key(it), t.value(it)) }
    }

    override fun jsMakeReactive() {
        if (jsTracker == null) jsTracker = JSTracker()
    }

    override fun toString(): String = jsInspect(this)
}

/** A JavaScript `Set`: insertion-ordered, reference semantics, SameValueZero values. */
@Suppress("UNCHECKED_CAST")
open class JSSet<T>() : Iterable<T>, JSReactiveConvertible {
    // Lazy table + 1-element inline slot: 0- and 1-element sets (e.g. cssPseudoClasses={"normal"},
    // single-class cssClasses) allocate zero backing tables, arrays, or hash maps.
    private var _table: JSOrderedTable? = null
    private var hasSingle = false
    private var singleElem: Any? = null
    var jsTracker: JSTracker? = null

    private fun ensureTable(): JSOrderedTable {
        _table?.let { return it }
        val t = JSOrderedTable(withValues = false)
        if (hasSingle) {
            t.append(singleElem, null)
            hasSingle = false
            singleElem = null
        }
        _table = t
        return t
    }

    constructor(values: Iterable<T>) : this() {
        for (v in values) add(v)
    }

    open fun add(value: T): JSSet<T> {
        val t = _table
        if (t == null) {
            if (!hasSingle) {
                hasSingle = true
                singleElem = jsNormalizedKey(value)
                jsTracker?.trigger()
                return this
            }
            if (jsSameValueZero(singleElem, value)) return this
            ensureTable().append(jsNormalizedKey(value), null)
            jsTracker?.trigger()
            return this
        }
        if (t.find(value) >= 0) return this
        t.append(jsNormalizedKey(value), null)
        jsTracker?.trigger()
        return this
    }

    open fun has(value: T): Boolean {
        jsTracker?.track()
        val t = _table
        if (t == null) return hasSingle && jsSameValueZero(singleElem, value)
        return t.find(value) >= 0
    }

    open fun delete(value: T): Boolean {
        val t = _table
        if (t == null) {
            if (!hasSingle || !jsSameValueZero(singleElem, value)) return false
            hasSingle = false
            singleElem = null
            jsTracker?.trigger()
            return true
        }
        val removed = t.remove(value)
        if (removed) jsTracker?.trigger()
        return removed
    }

    open fun clear() {
        val t = _table
        if (t == null) {
            if (!hasSingle) return
            hasSingle = false
            singleElem = null
            jsTracker?.trigger()
            return
        }
        if (t.live == 0) return
        t.removeAll()
        jsTracker?.trigger()
    }

    val size: Double get() {
        jsTracker?.track()
        val t = _table
        return if (t == null) (if (hasSingle) 1.0 else 0.0) else t.live.toDouble()
    }

    /** Zero-allocation key signature for string sets (used by CSS selector plan caching). */
    internal fun joinStringKeys(sep: Char, reusableSb: StringBuilder? = null): String {
        val t = _table
        if (t == null) return if (hasSingle) (singleElem as? String) ?: "" else ""
        return t.joinStringKeys(sep, reusableSb)
    }

    internal fun anyStringIn(set: HashSet<String>): Boolean {
        val t = _table
        if (t == null) return hasSingle && singleElem is String && set.contains(singleElem as String)
        return t.anyStringKeyIn(set)
    }

    internal fun stringBitmask(bits: HashMap<String, Int>): Int {
        val t = _table
        if (t == null) {
            if (!hasSingle || singleElem !is String) return 0
            return bits[singleElem as String] ?: 0
        }
        return t.stringKeyBitmask(bits)
    }

    fun forEach(f: (T) -> Unit) {
        if (_table == null && !hasSingle) return
        val t = ensureTable()
        if (t.live == 0) return
        val cursor = t.makeCursor()
        while (true) { val e = t.next(cursor); if (e < 0) break; f(t.key(e) as T) }
    }

    fun forEach(f: (T, T, JSSet<T>) -> Unit) {
        if (_table == null && !hasSingle) return
        val t = ensureTable()
        if (t.live == 0) return
        val cursor = t.makeCursor()
        while (true) { val e = t.next(cursor); if (e < 0) break; val v = t.key(e) as T; f(v, v, this) }
    }

    fun forEach(f: (T, T) -> Unit) {
        if (_table == null && !hasSingle) return
        val t = ensureTable()
        if (t.live == 0) return
        val cursor = t.makeCursor()
        while (true) { val e = t.next(cursor); if (e < 0) break; val v = t.key(e) as T; f(v, v) }
    }

    fun values(): JSIterator<T> {
        jsTracker?.track()
        val t = ensureTable()
        val cursor = t.makeCursor()
        return JSIterator { val e = t.next(cursor); if (e < 0) JSIterator.END else t.key(e) }
    }

    fun keys(): JSIterator<T> = values()

    fun entries(): JSIterator<Pair<T, T>> {
        jsTracker?.track()
        val t = ensureTable()
        val cursor = t.makeCursor()
        return JSIterator { val e = t.next(cursor); if (e < 0) JSIterator.END else (t.key(e) as T).let { Pair(it, it) } }
    }

    override fun iterator(): Iterator<T> = values()

    val jsValues: List<Any?> get() {
        val t = _table
        if (t == null) return if (hasSingle) listOf(singleElem) else emptyList()
        return t.entries.map { t.key(it) }
    }

    override fun jsMakeReactive() {
        if (jsTracker == null) jsTracker = JSTracker()
    }

    override fun toString(): String = jsInspect(this)
}

/**
 * An object used as a dictionary (`Record<string, V>`, `{ [key: string]: V }`): JavaScript's
 * key order (integer-like keys ascending, then insertion order) and reference semantics.
 */
class JSRecord<V>(internal var _obj: JSObject? = null) : JSDynamic, JSReactiveConvertible {
    internal var backing: JSDynamic? = null

    val obj: JSObject get() = _obj ?: JSObject().also { _obj = it }

    constructor(entries: List<Pair<String, V>>) : this(if (entries.isEmpty()) null else JSObject.ofSized((entries.size * 4) / 3 + 2)) {
        if (entries.isNotEmpty()) {
            val o = obj
            for (i in 0 until entries.size) {
                val e = entries[i]
                o.defineParsed(e.first, e.second)
            }
        }
    }

    @Suppress("UNCHECKED_CAST")
    operator fun get(key: String): V? {
        val o = _obj
        if (o != null && (o.has(key) || backing == null)) return o.jsGet(key) as V?
        return backing?.jsGet(key) as V?
    }

    operator fun set(key: String, value: V?) {
        obj[key] = value
        backing?.jsSet(key, value)
    }

    fun delete(key: String): Boolean = _obj?.delete(key) ?: true
    fun has(key: String): Boolean = _obj?.has(key) ?: false

    val keys: JSArray<String> get() {
        val o = _obj ?: return JSArray(ArrayList(0))
        return JSArray(o.jsKeys)
    }
    @Suppress("UNCHECKED_CAST")
    val values: JSArray<V> get() {
        val o = _obj ?: return JSArray(ArrayList(0))
        return JSArray(o.jsKeys.map { o[it] as V })
    }
    @Suppress("UNCHECKED_CAST")
    val entries: JSArray<Pair<String, V>> get() {
        val o = _obj ?: return JSArray(ArrayList(0))
        return JSArray(o.jsKeys.map { Pair(it, o[it] as V) })
    }

    override fun jsGet(key: String): Any? {
        val o = _obj
        if (o != null && (o.has(key) || backing == null)) return o.jsGet(key)
        return backing?.jsGet(key)
    }
    override fun jsSet(key: String, value: Any?) {
        obj.jsSet(key, value)
        backing?.jsSet(key, value)
    }
    override val jsKeys: List<String> get() = _obj?.jsKeys ?: emptyList()
    override val jsClassName: String? get() = null

    override fun jsMakeReactive() = obj.jsMakeReactive()

    override fun toString(): String = jsInspect(this)

    companion object {
        fun <V> of(k0: String, v0: V): JSRecord<V> =
            JSRecord(JSObject.ofSized(4).apply { defineParsed(k0, v0) })

        fun <V> of(k0: String, v0: V, k1: String, v1: V): JSRecord<V> =
            JSRecord(JSObject.ofSized(4).apply { defineParsed(k0, v0); defineParsed(k1, v1) })

        fun <V> of(k0: String, v0: V, k1: String, v1: V, k2: String, v2: V): JSRecord<V> =
            JSRecord(JSObject.ofSized(8).apply { defineParsed(k0, v0); defineParsed(k1, v1); defineParsed(k2, v2) })

        fun <V> of(k0: String, v0: V, k1: String, v1: V, k2: String, v2: V, k3: String, v3: V): JSRecord<V> =
            JSRecord(JSObject.ofSized(8).apply { defineParsed(k0, v0); defineParsed(k1, v1); defineParsed(k2, v2); defineParsed(k3, v3) })
    }
}

/**
 * An untyped value read as a dictionary (`Record<string, V>`): a plain object is
 * shared, so writes through either show in both; another object's own keys are copied
 * and its dynamic lookup (methods, getters) stays reachable as a fallback.
 */
@Suppress("UNCHECKED_CAST")
fun <V> jsRecordOrNull(value: Any?): JSRecord<V>? = when (value) {
    null, Unit, JSNull -> null
    is JSRecord<*> -> value as JSRecord<V>
    is JSObject -> JSRecord(value)
    is JSDynamic -> JSRecord<V>().also { r -> r.backing = value; for (k in value.jsKeys) r.obj[k] = value.jsGet(k) }
    else -> throw JSException(JSTypeError("${jsTypeof(value)} is not an object"))
}

fun <V> jsRecord(value: Any?): JSRecord<V> = jsRecordOrNull(value) ?: throw JSException(JSTypeError("Cannot convert undefined or null to object"))

/** An untyped value read as a dictionary of objects the program types: a copy, each entry read as one (as `jsArrayFrom` reads an array). */
fun <V> jsRecordFrom(value: Any?, element: (Any?) -> V): JSRecord<V> =
    JSRecord<V>().also { r -> val from = jsRecord<Any?>(value); for (k in from.jsKeys) r.obj[k] = element(from.obj[k]) }
