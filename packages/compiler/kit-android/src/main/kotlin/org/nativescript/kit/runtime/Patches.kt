package org.nativescript.kit

import java.lang.reflect.Modifier
import java.util.concurrent.ConcurrentHashMap

/**
 * Script's replacements of the kit's methods: `KeyframeAnimation.prototype.play = function (view) { … }`, keeping the
 * original read off the prototype first (`const play = proto.play`) and calling it with `play.call(this, view)`, as
 * masonkit's keyframes do. Every method the kit generates reads [any] first: an app that patches nothing pays one static
 * read per call, and one that does reaches the replacement for the classes it patched.
 */
object JSPatches {
    /** Whether script has written a function over one of a kit class's methods on its prototype. */
    @JvmField var any: Boolean = false

    /** The names script has assigned a function under on a kit class's prototype, copied on write: read without locking. */
    @Volatile private var patchedKeys: Set<String> = emptySet()

    internal fun patched(key: String) {
        if (key in patchedKeys) return
        synchronized(this) { patchedKeys = patchedKeys + key }
        any = true
    }

    /** The object and method whose original is being called (`play.call(this, view)`): its own body runs, not the replacement. */
    private val bypass = ThreadLocal<Pair<Any, String>?>()
    private val originals = ConcurrentHashMap<Class<*>, ConcurrentHashMap<String, JSFound>>()

    /**
     * The replacement script put on `self`'s prototype chain for the method `key` that `declaring` declares, or null: none,
     * one on a prototype above `declaring` (whose own method JavaScript finds first), or the original being called.
     */
    @JvmStatic
    fun replacement(self: Any, declaring: Class<*>, key: String): Any? {
        // Most methods are never patched: one set lookup, before the thread-local and the prototype chain.
        if (!patchedKeys.contains(key)) return null
        val b = bypass.get()
        if (b != null && b.first === self && b.second == key) {
            bypass.set(null)
            return null
        }
        val holder = JSPrototypes.holder(self.javaClass, key) ?: return null
        val owner = JSPrototypes.ownerOf(holder) ?: return null
        if (!declaring.isAssignableFrom(owner)) return null
        // A subclass declaring the method itself (an app class's own `_parentChanged`, registered on its prototype) ran its
        // body first and reached this one through `super`: JavaScript's super call reads the prototype above it, not its own.
        if (owner !== declaring && declares(owner, key)) return null
        val v = holder.get(key, self)
        return if (jsIsFunction(v)) v else null
    }

    // A class's instance method names, read once each: `getMethods` builds and sorts every method the class has.
    private val declared = ConcurrentHashMap<Class<*>, Set<String>>()
    private val methodNames = ConcurrentHashMap<Class<*>, Set<String>>()

    private fun instanceNames(methods: Array<java.lang.reflect.Method>): Set<String> =
        methods.filter { !Modifier.isStatic(it.modifiers) }.mapTo(HashSet()) { it.name }

    private fun declares(cls: Class<*>, key: String): Boolean =
        key in declared.computeIfAbsent(cls) { instanceNames(it.declaredMethods) }

    /** A replacement called for `self` with the method's arguments: a method sees `self` as `this`. */
    @JvmStatic
    fun call(fn: Any, self: Any, vararg args: Any?): Any? = (fn as? JSMethod ?: (fn as? JSMethodHolder)?.method)?.let { jsBox(it.call(self, args)) } ?: jsCall(fn, *args)

    /** Whether `cls` has an instance method named `key` the kit can patch. */
    internal fun hasMethod(cls: Class<*>, key: String): Boolean = original(cls, key) != null

    /** `Cls.prototype.key` of a kit method: a function running the class's own method on its `this`, the same one each read. */
    internal fun original(cls: Class<*>, key: String): JSMethod? {
        val own = originals.computeIfAbsent(cls) { ConcurrentHashMap() }
        own[key]?.let { return it.value as JSMethod? }
        val found = key in methodNames.computeIfAbsent(cls) { instanceNames(it.methods) }
        val m = if (!found) null else JSMethod { self, a ->
            if (self == null) throw JSException(JSTypeError("Cannot read properties of undefined (reading '$key')"))
            bypass.set(Pair(self, key))
            try {
                jsCallMethod(self, key, *a)
            } finally {
                // A class whose method reads no patch (an app's override) leaves it set: the next call is not the original's.
                if (bypass.get()?.first === self) bypass.set(null)
            }
        }.also { it.name = key }
        own[key] = JSFound(m)
        return m
    }
}

/** The class a kit method's patch check names, read as a type: a value of the class's name (`AndroidApplication`) does not shadow it. */
inline fun <reified T> jsPatchClass(): Class<T> = T::class.java
