package org.nativescript.kit

import java.util.concurrent.ConcurrentHashMap
import java.lang.reflect.Array as JavaArray
import java.lang.reflect.Constructor
import java.lang.reflect.Field
import java.lang.reflect.Method
import java.lang.reflect.Modifier

// JavaScript's object operations on values translated code holds untyped:
// what plugins written against loose types do with options bags, event
// payloads and the views they decorate, and with Java objects they hold as
// `any`, whose fields and methods NativeScript's runtime reaches by name.

/**
 * A function script holds untyped: called with whatever arguments it is given. `original` is the function it wraps
 * (`::fn`), where there is one: a wrapper is made wherever the function is read untyped, and they all are that function.
 */
class JSFunction(val body: (List<Any?>) -> Any?) {
    /** `fn.length`: the parameters before the first optional one, as script declares them. */
    var length = 0
    /** `fn.name`: the script-visible name of this function, when explicitly assigned. */
    var name: String? = null
        internal set
    var original: Any? = null
        internal set
    /** `original` takes its arguments packed (a rest parameter's function, or one reading `arguments`): it is this function's typed form only where a rest goes. */
    var packs = false
        internal set
    operator fun invoke(vararg args: Any?): Any? = body(args.toList())
}

fun jsFunction(body: (List<Any?>) -> Any?): JSFunction = JSFunction(body)

fun jsFunction(length: Int, body: (List<Any?>) -> Any?): JSFunction = JSFunction(body).also { it.length = length }

fun jsFunction(name: String, length: Int, body: (List<Any?>) -> Any?): JSFunction = JSFunction(body).also { it.name = name; it.length = length }

fun jsFunction(length: Int, original: Any, body: (List<Any?>) -> Any?): JSFunction = JSFunction(body).also { it.length = length; it.original = original }

fun jsFunction(length: Int, original: Any, packs: Boolean, body: (List<Any?>) -> Any?): JSFunction = JSFunction(body).also { it.length = length; it.original = original; it.packs = packs }

/** A value where a collection's element type goes, null included, as script stores it (the element type is erased). */
@Suppress("UNCHECKED_CAST")
fun <T> jsUnchecked(value: Any?): T = value as T

/**
 * `value as T` where T has type arguments or is a function type: the class is checked, as Kotlin's `as` checks it;
 * the type arguments, which neither script nor the JVM keeps, are the TypeScript declaration's.
 */
inline fun <reified T> jsAs(value: Any?): T = value as T

/** `value is T` where the value's own type already decides it in Kotlin's eyes: an unset value (null) still fails it. */
inline fun <reified T> jsIs(value: Any?): Boolean = value is T

/** As jsAs, null where `value` is not of T's class. */
inline fun <reified T> jsAsOrNull(value: Any?): T? = value as? T

// An untyped value where code declares a string, number, boolean or class: the value when it is one, else a
// TypeError. A wrong value is never converted (`jsToNumber`), which would hide the bug that put it there; JavaScript
// stores it as it is, so this is a documented difference. `name` is the field or variable it goes to.
// Not inline: each cast stays one call in the dex.

fun jsAsString(value: Any?): String = value as? String ?: throw jsNotA(value, "string")

fun jsAsString(value: Any?, name: String): String = value as? String ?: throw jsCannotAssign(value, name, "string")

fun jsAsNumber(value: Any?): Double = value as? Double ?: jsNumeric(value) ?: throw jsNotA(value, "number")

fun jsAsNumber(value: Any?, name: String): Double = value as? Double ?: jsNumeric(value) ?: throw jsCannotAssign(value, name, "number")

fun jsAsBoolean(value: Any?): Boolean = value as? Boolean ?: throw jsNotA(value, "boolean")

fun jsAsBoolean(value: Any?, name: String): Boolean = value as? Boolean ?: throw jsCannotAssign(value, name, "boolean")

// Core's own code (the kit) given another primitive where it declares a string, number or boolean (a binding's number
// for a string field) converts it as String(), Number() and Boolean() do, as JavaScript reads it where it is used; an
// empty marker (`jsEmptyMarker`) is the type's empty value ("", NaN, false). Anything else is a TypeError.

fun jsConvertedString(value: Any?): String {
    if (value is String) return value
    return if (jsIsEmptyMarker(value)) "" else jsPrimitiveString(value) ?: throw jsNotA(value, "string")
}

fun jsConvertedString(value: Any?, name: String): String {
    if (value is String) return value
    return if (jsIsEmptyMarker(value)) "" else jsPrimitiveString(value) ?: throw jsCannotAssign(value, name, "string")
}

fun jsConvertedNumber(value: Any?): Double {
    if (value is Double) return value
    return if (jsIsEmptyMarker(value)) Double.NaN else jsPrimitiveNumber(value) ?: throw jsNotA(value, "number")
}

fun jsConvertedNumber(value: Any?, name: String): Double {
    if (value is Double) return value
    return if (jsIsEmptyMarker(value)) Double.NaN else jsPrimitiveNumber(value) ?: throw jsCannotAssign(value, name, "number")
}

fun jsConvertedBoolean(value: Any?): Boolean {
    if (value is Boolean) return value
    return if (jsIsEmptyMarker(value)) false else jsPrimitiveBoolean(value) ?: throw jsNotA(value, "boolean")
}

fun jsConvertedBoolean(value: Any?, name: String): Boolean {
    if (value is Boolean) return value
    return if (jsIsEmptyMarker(value)) false else jsPrimitiveBoolean(value) ?: throw jsCannotAssign(value, name, "boolean")
}

// As the three above where the place takes undefined: undefined, null and an empty marker are null.

fun jsConvertedStringOrNull(value: Any?): String? {
    if (value is String) return value
    if (jsIsNullish(value) || jsIsEmptyMarker(value)) return null
    return jsPrimitiveString(value) ?: throw jsNotA(value, "string")
}

fun jsConvertedStringOrNull(value: Any?, name: String): String? {
    if (value is String) return value
    if (jsIsNullish(value) || jsIsEmptyMarker(value)) return null
    return jsPrimitiveString(value) ?: throw jsCannotAssign(value, name, "string")
}

fun jsConvertedNumberOrNull(value: Any?): Double? {
    if (value is Double) return value
    if (jsIsNullish(value) || jsIsEmptyMarker(value)) return null
    return jsPrimitiveNumber(value) ?: throw jsNotA(value, "number")
}

fun jsConvertedNumberOrNull(value: Any?, name: String): Double? {
    if (value is Double) return value
    if (jsIsNullish(value) || jsIsEmptyMarker(value)) return null
    return jsPrimitiveNumber(value) ?: throw jsCannotAssign(value, name, "number")
}

fun jsConvertedBooleanOrNull(value: Any?): Boolean? {
    if (value is Boolean) return value
    if (jsIsNullish(value) || jsIsEmptyMarker(value)) return null
    return jsPrimitiveBoolean(value) ?: throw jsNotA(value, "boolean")
}

fun jsConvertedBooleanOrNull(value: Any?, name: String): Boolean? {
    if (value is Boolean) return value
    if (jsIsNullish(value) || jsIsEmptyMarker(value)) return null
    return jsPrimitiveBoolean(value) ?: throw jsCannotAssign(value, name, "boolean")
}

// Where the place reads undefined as its type's zero (an argument of a method called by name): "", 0 and false.

fun jsConvertedStringOrEmpty(value: Any?): String {
    if (value is String) return value
    if (jsIsNullish(value) || jsIsEmptyMarker(value)) return ""
    return jsPrimitiveString(value) ?: throw jsNotA(value, "string")
}

fun jsConvertedNumberOrZero(value: Any?): Double {
    if (value is Double) return value
    if (jsIsNullish(value) || jsIsEmptyMarker(value)) return 0.0
    return jsPrimitiveNumber(value) ?: throw jsNotA(value, "number")
}

fun jsConvertedBooleanOrFalse(value: Any?): Boolean {
    if (value is Boolean) return value
    if (jsIsNullish(value) || jsIsEmptyMarker(value)) return false
    return jsPrimitiveBoolean(value) ?: throw jsNotA(value, "boolean")
}

private fun jsPrimitiveString(value: Any?): String? = when (value) {
    is String -> value
    is Double, is Boolean, is JSSymbol, is JSBigInt -> jsToString(value)
    else -> null
}

private fun jsPrimitiveNumber(value: Any?): Double? = when (value) {
    is JSSymbol -> throw JSException(JSTypeError("Cannot convert a Symbol value to a number"))
    is JSBigInt -> value.toDouble()
    else -> jsNumberOrNull(value)
}

private fun jsPrimitiveBoolean(value: Any?): Boolean? = when (value) {
    is JSSymbol -> true
    is JSBigInt -> !value.isZero
    else -> jsBooleanOrNull(value)
}

// Read on every checked conversion: an array replaced whole, so a read neither locks nor allocates.
@Volatile private var jsEmptyMarkers: Array<Any> = emptyArray()
private val jsEmptyMarkersLock = Any()

/** A value core makes only to be told apart by identity (`unsetValue`), which its checked converts read as an empty value. */
fun <T> jsEmptyMarker(value: T): T {
    if (value != null) synchronized(jsEmptyMarkersLock) { jsEmptyMarkers += (value as Any) }
    return value
}

private fun jsIsEmptyMarker(value: Any?): Boolean {
    if (value == null || value is String || value is Double || value is Boolean) return false
    val markers = jsEmptyMarkers
    for (m in markers) if (m === value) return true
    return false
}

private fun jsUnmarked(value: Any?): Any? = if (jsIsEmptyMarker(value)) null else value

/** `value` as an instance of `type`, JavaScript's null and undefined, and an empty marker, as null. */
fun <T : Any> jsCast(value: Any?, type: Class<T>): T? {
    if (value == null || value === JSNull || value === Unit) return null
    @Suppress("UNCHECKED_CAST")
    if (type.isInstance(value)) return value as T
    if (jsIsEmptyMarker(value)) return null
    val root = jsIdentity(value)
    @Suppress("UNCHECKED_CAST")
    if (root !== value && type.isInstance(root)) return root as T
    throw jsNotA(value, jsTypeName(type))
}

/**
 * As jsCast, where Kotlin's type has no null but core's code, unchecked for null, may give one: the null is carried
 * into the non-null type, as script carries it, and only an instance of another class is refused.
 */
fun <T : Any> jsCastCarried(value: Any?, type: Class<T>): T = jsUnchecked(jsCast(value, type))

/** As jsCast, where the declared type has no null either: undefined and null are refused too. */
fun <T : Any> jsCastPresent(value: Any?, type: Class<T>): T = jsCast(value, type) ?: throw jsNotA(value, jsTypeName(type))

/**
 * As jsCast, for a parameter whose code only reads public fields of `type`: a script object in an instance's place
 * (`{ top, right, bottom, left }` for a Rect) is read as script reads it, into a new instance holding the object's values
 * of those fields. A class with no public no-argument constructor still refuses it.
 */
fun <T : Any> jsCastReadingFields(value: Any?, type: Class<T>): T? {
    @Suppress("UNCHECKED_CAST")
    if (type.isInstance(value)) return value as T
    if (value is JSObject && !jsIsEmptyMarker(value)) jsInstanceOfFields(value, type)?.let { return it }
    return jsCast(value, type)
}

/** A class's public no-argument constructor and writable public instance fields, found once; null where it has no such constructor. */
private class JSFieldsOf(val make: java.lang.reflect.Constructor<*>, val fields: Array<java.lang.reflect.Field>)
private val jsFieldsOf = java.util.concurrent.ConcurrentHashMap<Class<*>, JSFound>()

private class JSFieldsLast(val type: Class<*>, val of: JSFieldsOf?)
/** The class read last: a map keyed by a Class hashes it, which on ART takes its monitor's slow path. */
@Volatile private var jsFieldsLast: JSFieldsLast? = null

private fun jsFieldsOf(type: Class<*>): JSFieldsOf? {
    jsFieldsLast?.let { if (it.type === type) return it.of }
    return jsFieldsFound(type).also { jsFieldsLast = JSFieldsLast(type, it) }
}

private fun jsFieldsFound(type: Class<*>): JSFieldsOf? = jsFieldsOf.getOrPut(type) {
    JSFound(try {
        // Accessible up front: ART otherwise walks the stack for the caller's access on every construction and write.
        val make = type.getConstructor().also { it.isAccessible = true }
        JSFieldsOf(make, type.fields.filter { !Modifier.isStatic(it.modifiers) && !Modifier.isFinal(it.modifiers) }.onEach { it.isAccessible = true }.toTypedArray())
    } catch (_: ReflectiveOperationException) { null } catch (_: SecurityException) { null })
}.value as JSFieldsOf?

private fun <T : Any> jsInstanceOfFields(source: JSObject, type: Class<T>): T? {
    val of = jsFieldsOf(type) ?: return null
    @Suppress("UNCHECKED_CAST")
    val made = try { of.make.newInstance() as T } catch (_: ReflectiveOperationException) { return null }
    for (f in of.fields) {
        val v = jsBox(jsGet(source, f.name)) ?: continue
        when (f.type) {
            Int::class.javaPrimitiveType -> f.setInt(made, jsToInt32(jsToNumber(v)))
            Long::class.javaPrimitiveType -> f.setLong(made, jsToNumber(v).let { if (it.isNaN()) 0L else it.toLong() })
            Float::class.javaPrimitiveType -> f.setFloat(made, jsToNumber(v).toFloat())
            Double::class.javaPrimitiveType -> f.setDouble(made, jsToNumber(v))
            Boolean::class.javaPrimitiveType -> f.setBoolean(made, jsTruthy(v))
            String::class.java -> f.set(made, if (v === JSNull) null else jsToString(v))
            else -> jsIdentity(v).let { if (v === JSNull) f.set(made, null) else if (f.type.isInstance(it)) f.set(made, it) }
        }
    }
    return made
}

/** A class as script names it: a class core declares twice is `Font__font_android` to Kotlin. */
private fun jsTypeName(type: Class<*>): String = type.simpleName.substringBefore("__")

private fun jsValueDescription(value: Any?): String = when {
    value == null || jsIsNullish(value) -> jsToString(value)
    jsTypeof(value) != "object" -> jsTypeof(value)
    value is JSArray<*> -> "an array"
    value is JSDynamic -> value.jsClassName?.let { "an instance of $it" } ?: "an object"
    else -> "an instance of " + jsTypeName(value.javaClass)
}

private fun jsArticle(type: String) = if (type.first() in "AEIOUaeiou") "an $type" else "a $type"

private fun jsNotA(value: Any?, type: String) = JSException(JSTypeError("${jsValueDescription(value)} is not ${jsArticle(type)}"))

private fun jsCannotAssign(value: Any?, name: String, type: String) = JSException(JSTypeError("Cannot assign ${jsValueDescription(value)} to '$name', ${jsArticle(type)}"))

/** An untyped value used as a property key: a symbol's own key, anything else as its string. */
fun jsPropertyKey(value: Any?): String = if (value is JSSymbol) value.key else jsToString(value)

/** `value instanceof type` of a class held in a value (a Java class an alias names, a class passed in). */
fun jsInstanceOf(value: Any?, type: Any?): Boolean {
    if (type == null || type === JSNull) return false
    val hi = try { jsGet(type, JSSymbol.hasInstance.key) } catch (_: Throwable) { null }
    if (hi != null && jsIsFunction(hi)) return jsTruthy(jsCallValue(hi, type, false, value))
    val v = jsIdentity(jsBox(value))
    if (v == null || v === JSNull) return false
    if (type is Class<*>) return type.isInstance(v)
    val proto = try { jsGet(type, "prototype") } catch (_: Throwable) { null }
    if (proto != null && proto !== JSNull && (jsTypeof(proto) == "object" || jsIsFunction(proto))) {
        var cur = try { jsGetPrototypeOf(v) } catch (_: Throwable) { null }
        var hops = 0
        while (cur != null && cur !== JSNull && hops < 64) {
            if (jsStrictEquals(cur, proto)) return true
            cur = try { jsGetPrototypeOf(cur) } catch (_: Throwable) { null }
            hops++
        }
    }
    return false
}

/** `value instanceof Object`: an object or function whose prototype chain reaches Object.prototype (`Object.create(null)`'s does not). */
fun jsInstanceOfObject(value: Any?): Boolean {
    val v = jsBox(jsIdentity(jsBox(value)))
    if (v is JSPrimitiveRoot || jsTypeof(v).let { it != "object" && it != "function" } || v === JSNull) return false
    var o: Any? = v
    while (o is JSObject) {
        if (o.jsNullPrototype) return false
        o = jsBox(jsIdentity(jsBox(o.jsPrototype)))
    }
    return true
}

/**
 * A function value taken where another signature is wanted (`() -> Unit` passed as an `(EventData) -> Unit`
 * listener): equal to every adaptation of the same function, as script compares the function itself
 * (`off(name, handler)` removing what `on(name, handler)` added).
 */
abstract class JSAdapted(val original: Any) {
    override fun equals(other: Any?): Boolean = other is JSAdapted && jsUnadapted(other) == jsUnadapted(this)
    override fun hashCode(): Int = jsUnadapted(this).hashCode()
}
/** The function an adaptation (or an adaptation of one) was made from. */
internal fun jsUnadapted(f: Any): Any { var g = f; while (g is JSAdapted) g = g.original; return g }
class JSAdapted0<R>(original: Any, private val body: () -> R) : JSAdapted(original), () -> R { override fun invoke(): R = body() }
class JSAdapted1<A, R>(original: Any, private val body: (A) -> R) : JSAdapted(original), (A) -> R { override fun invoke(a: A): R = body(a) }
class JSAdapted2<A, B, R>(original: Any, private val body: (A, B) -> R) : JSAdapted(original), (A, B) -> R { override fun invoke(a: A, b: B): R = body(a, b) }
class JSAdapted3<A, B, C, R>(original: Any, private val body: (A, B, C) -> R) : JSAdapted(original), (A, B, C) -> R { override fun invoke(a: A, b: B, c: C): R = body(a, b, c) }
class JSAdapted4<A, B, C, D, R>(original: Any, private val body: (A, B, C, D) -> R) : JSAdapted(original), (A, B, C, D) -> R { override fun invoke(a: A, b: B, c: C, d: D): R = body(a, b, c, d) }

fun <R> jsAdapt0(original: Any, body: () -> R): () -> R = JSAdapted0(original, body)
fun <A, R> jsAdapt1(original: Any, body: (A) -> R): (A) -> R = JSAdapted1(original, body)
fun <A, B, R> jsAdapt2(original: Any, body: (A, B) -> R): (A, B) -> R = JSAdapted2(original, body)
fun <A, B, C, R> jsAdapt3(original: Any, body: (A, B, C) -> R): (A, B, C) -> R = JSAdapted3(original, body)
fun <A, B, C, D, R> jsAdapt4(original: Any, body: (A, B, C, D) -> R): (A, B, C, D) -> R = JSAdapted4(original, body)

/** The function an untyped wrapper stands for (`jsFunction(n, ::f)`), so that it reads back typed as that function. */
private fun jsWrapped(f: Any?): Any? = (f as? JSFunction)?.takeUnless { it.packs }?.original ?: f

/** A non-function value wrapped in a typed Kotlin function slot (e.g. `false` from `cond && fn`), keeping its JS truthiness. */
@PublishedApi internal interface JSNonCallable { val original: Any? }
fun jsCheckCallable(f: Any?) {
    if (f is JSNonCallable) throw JSException(JSTypeError("${jsInspect(f.original)} is not a function"))
}
inline fun <R> jsWithCallable(f: Any?, body: (Any?) -> R): R {
    if (!jsIsFunction(f) && f !is Class<*> && f !is JSMethod) throw JSException(JSTypeError("${jsInspect(f)} is not a function"))
    return body(f)
}
private class JSNonCallable0(override val original: Any?) : Function0<Any?>, JSNonCallable { override fun invoke(): Any? = jsCall(original) }
private class JSNonCallable1(override val original: Any?) : Function1<Any?, Any?>, JSNonCallable { override fun invoke(a: Any?): Any? = jsCall(original, a) }
private class JSNonCallable2(override val original: Any?) : Function2<Any?, Any?, Any?>, JSNonCallable { override fun invoke(a: Any?, b: Any?): Any? = jsCall(original, a, b) }

// A function value held untyped, as the Kotlin function type its TypeScript declaration gives. A Kotlin function's
// parameter and result types are erased: the declaration is the contract, as it is in script.
@Suppress("UNCHECKED_CAST")
fun <R> jsFunction0(f: Any?): () -> R = (when {
    f is JSMethod -> JSMethodAs0(f)
    !jsIsFunction(f) && f !is Class<*> -> JSNonCallable0(f)
    else -> jsWrapped(f) as? Function0<Any?> ?: { jsCall(f) }
}) as () -> R
@Suppress("UNCHECKED_CAST")
fun <A, R> jsFunction1(f: Any?): (A) -> R = (when {
    f is JSMethod -> JSMethodAs1(f)
    !jsIsFunction(f) && f !is Class<*> -> JSNonCallable1(f)
    else -> jsWrapped(f) as? Function1<Any?, Any?> ?: { a: Any? -> jsCall(f, a) }
}) as (A) -> R
@Suppress("UNCHECKED_CAST")
fun <A, B, R> jsFunction2(f: Any?): (A, B) -> R = (when {
    f is JSMethod -> JSMethodAs2(f)
    !jsIsFunction(f) && f !is Class<*> -> JSNonCallable2(f)
    else -> jsWrapped(f) as? Function2<Any?, Any?, Any?> ?: { a: Any?, b: Any? -> jsCall(f, a, b) }
}) as (A, B) -> R
@Suppress("UNCHECKED_CAST")
fun <A, B, C, R> jsFunction3(f: Any?): (A, B, C) -> R =
    (jsWrapped(f) as? Function3<Any?, Any?, Any?, Any?> ?: { a: Any?, b: Any?, c: Any? -> jsCall(f, a, b, c) }) as (A, B, C) -> R
@Suppress("UNCHECKED_CAST")
fun <A, B, C, D, R> jsFunction4(f: Any?): (A, B, C, D) -> R =
    (jsWrapped(f) as? Function4<Any?, Any?, Any?, Any?, Any?> ?: { a: Any?, b: Any?, c: Any?, d: Any? -> jsCall(f, a, b, c, d) }) as (A, B, C, D) -> R
@Suppress("UNCHECKED_CAST")
fun <A, B, C, D, E, R> jsFunction5(f: Any?): (A, B, C, D, E) -> R =
    (jsWrapped(f) as? Function5<Any?, Any?, Any?, Any?, Any?, Any?> ?: { a: Any?, b: Any?, c: Any?, d: Any?, e: Any? -> jsCall(f, a, b, c, d, e) }) as (A, B, C, D, E) -> R
@Suppress("UNCHECKED_CAST")
fun <A, B, C, D, E, F, R> jsFunction6(f: Any?): (A, B, C, D, E, F) -> R =
    (jsWrapped(f) as? Function6<Any?, Any?, Any?, Any?, Any?, Any?, Any?> ?: { a: Any?, b: Any?, c: Any?, d: Any?, e: Any?, g: Any? -> jsCall(f, a, b, c, d, e, g) }) as (A, B, C, D, E, F) -> R
@Suppress("UNCHECKED_CAST")
fun <A, B, C, D, E, F, G, R> jsFunction7(f: Any?): (A, B, C, D, E, F, G) -> R =
    (jsWrapped(f) as? Function7<Any?, Any?, Any?, Any?, Any?, Any?, Any?, Any?> ?: { a: Any?, b: Any?, c: Any?, d: Any?, e: Any?, g: Any?, h: Any? -> jsCall(f, a, b, c, d, e, g, h) }) as (A, B, C, D, E, F, G) -> R

// A function value held untyped, as the Kotlin function type of a TypeScript signature ending in a rest parameter: its last
// parameter the arguments from there on, packed. `spread` false: the type may also be one ending in an array parameter, so
// a wrapper reads back as the function it wraps, whichever it is.
/** The function a wrapper stands for where it takes the slot's `arity` parameters, else the wrapper, which takes script's arguments. */
private fun jsPacked(f: Any?, spread: Boolean, arity: Int): Any? =
    if (f is JSFunction && (f.packs || !spread)) f.original?.takeIf { it !is Function<*> || jsFunctionArity(it) == arity } ?: f else f
@Suppress("UNCHECKED_CAST")
fun <A, R> jsRestFunction1(f: Any?, spread: Boolean = true): (A) -> R = when (val g = jsPacked(f, spread, 1)) {
    is JSFunction -> if (spread) { xs: Any? -> g(*(if (xs is JSArray<*>) xs.storage.toTypedArray() else arrayOf(xs))) } else jsFunction1<A, R>(g)
    is JSMethod -> if (spread) JSMethodRest1(g) else jsFunction1<A, R>(g)
    else -> jsFunction1<A, R>(g)
} as (A) -> R
@Suppress("UNCHECKED_CAST")
fun <A, B, R> jsRestFunction2(f: Any?, spread: Boolean = true): (A, B) -> R = when (val g = jsPacked(f, spread, 2)) {
    is JSFunction -> if (spread) { a: Any?, xs: Any? -> g(a, *(if (xs is JSArray<*>) xs.storage.toTypedArray() else arrayOf(xs))) } else jsFunction2<A, B, R>(g)
    is JSMethod -> if (spread) JSMethodRest2(g) else jsFunction2<A, B, R>(g)
    else -> jsFunction2<A, B, R>(g)
} as (A, B) -> R
@Suppress("UNCHECKED_CAST")
fun <A, B, C, R> jsRestFunction3(f: Any?, spread: Boolean = true): (A, B, C) -> R = when (val g = jsPacked(f, spread, 3)) {
    is JSFunction -> if (spread) { a: Any?, b: Any?, xs: Any? -> g(a, b, *(if (xs is JSArray<*>) xs.storage.toTypedArray() else arrayOf(xs))) } else jsFunction3<A, B, C, R>(g)
    is JSMethod -> if (spread) JSMethodRest3(g) else jsFunction3<A, B, C, R>(g)
    else -> jsFunction3<A, B, C, R>(g)
} as (A, B, C) -> R

/**
 * A method (`Object.prototype.hasOwnProperty`) held as a typed function: called as one, its `this` is undefined, and
 * `call`, `apply` and `bind` (jsCallMethod) still give it the receiver they name.
 */
interface JSMethodHolder {
    val method: JSMethod
}

private class JSMethodAs0(override val method: JSMethod) : JSMethodHolder, () -> Any? {
    override fun invoke(): Any? = method.call(null, arrayOf())
}

private class JSMethodAs1(override val method: JSMethod) : JSMethodHolder, (Any?) -> Any? {
    override fun invoke(a: Any?): Any? = method.call(null, arrayOf(a))
}

private class JSMethodAs2(override val method: JSMethod) : JSMethodHolder, (Any?, Any?) -> Any? {
    override fun invoke(a: Any?, b: Any?): Any? = method.call(null, arrayOf(a, b))
}

private class JSMethodRest1(override val method: JSMethod) : JSMethodHolder, (Any?) -> Any? {
    override fun invoke(xs: Any?): Any? = method.call(null, if (xs is JSArray<*>) xs.storage.toTypedArray() else arrayOf(xs))
}

private class JSMethodRest2(override val method: JSMethod) : JSMethodHolder, (Any?, Any?) -> Any? {
    override fun invoke(a: Any?, xs: Any?): Any? = method.call(null, arrayOf(a, *(if (xs is JSArray<*>) xs.storage.toTypedArray() else arrayOf(xs))))
}

private class JSMethodRest3(override val method: JSMethod) : JSMethodHolder, (Any?, Any?, Any?) -> Any? {
    override fun invoke(a: Any?, b: Any?, xs: Any?): Any? = method.call(null, arrayOf(a, b, *(if (xs is JSArray<*>) xs.storage.toTypedArray() else arrayOf(xs))))
}

/** `value` read by `read`, or null when it is undefined or null. */
inline fun <T> jsUnlessNullish(value: Any?, read: (Any?) -> T): T? = if (jsIsNullish(value)) null else read(value)

/** A function value held untyped, as a Kotlin function taking its `this` first: a JSMethod gets it as its receiver. */
fun jsThisFunction(f: Any?, arity: Int, hasThis: Boolean = true): Any {
    val m = when (f) {
        is JSMethod -> f
        is JSMethodHolder -> f.method
        else -> null
    }
    if (m != null) return when (arity) {
        1 -> { a: Any? -> m.call(a, arrayOf()) }
        2 -> { a: Any?, b: Any? -> m.call(a, arrayOf(b)) }
        3 -> { a: Any?, b: Any?, c: Any? -> m.call(a, arrayOf(b, c)) }
        4 -> { a: Any?, b: Any?, c: Any?, d: Any? -> m.call(a, arrayOf(b, c, d)) }
        else -> { a: Any?, b: Any?, c: Any?, d: Any?, e: Any? -> m.call(a, arrayOf(b, c, d, e)) }
    }
    if (!hasThis) return when (arity) {
        1 -> { _: Any? -> jsCall(f) }
        2 -> { _: Any?, b: Any? -> jsCall(f, b) }
        3 -> { _: Any?, b: Any?, c: Any? -> jsCall(f, b, c) }
        4 -> { _: Any?, b: Any?, c: Any?, d: Any? -> jsCall(f, b, c, d) }
        else -> { _: Any?, b: Any?, c: Any?, d: Any?, e: Any? -> jsCall(f, b, c, d, e) }
    }
    return when (arity) {
        1 -> jsFunction1<Any?, Any?>(f)
        2 -> jsFunction2<Any?, Any?, Any?>(f)
        3 -> jsFunction3<Any?, Any?, Any?, Any?>(f)
        4 -> jsFunction4<Any?, Any?, Any?, Any?, Any?>(f)
        else -> jsFunction5<Any?, Any?, Any?, Any?, Any?, Any?>(f)
    }
}

/** Argument `index` of a dynamic call; a missing one is undefined. */
fun jsArg(args: List<Any?>, index: Int): Any? = args.getOrNull(index)

/** An object that can lose an own property (`delete o.x`). */
interface JSDeletable {
    fun jsDelete(key: String): Boolean
}

private fun jsToObject(value: Any?): Any {
    if (value == null || value === Unit || value === JSNull) {
        throw JSException(JSTypeError("Cannot convert undefined or null to object"))
    }
    if (value !is String && value !is Number && value !is Boolean && value !is JSSymbol && value !is JSBigInt) return value
    val boxed = JSObject()
    boxed.defineProperty("valueOf", JSPropertyDescriptor(value = jsFunction(0) { value }, hasValue = true, enumerable = false, writable = true, configurable = true))
    boxed.defineProperty("toString", JSPropertyDescriptor(value = jsFunction(0) { jsToString(value) }, hasValue = true, enumerable = false, writable = true, configurable = true))
    if (value is String) {
        for (i in value.indices) {
            boxed.defineProperty(i.toString(), JSPropertyDescriptor(value = value[i].toString(), hasValue = true, enumerable = true, writable = false, configurable = false))
        }
        boxed.defineProperty("length", JSPropertyDescriptor(value = value.length.toDouble(), hasValue = true, enumerable = false, writable = false, configurable = false))
    }
    return boxed
}

/** `Object.assign(target, ...sources)` onto any value: each source's own enumerable string and symbol keys written in order. */
fun jsAssign(target: Any?, vararg sources: Any?): Any? {
    val to = jsToObject(target)
    for (source in sources) {
        when (source) {
            is JSDynamic -> {
                for (key in source.jsKeys.toList()) jsSet(to, key, source.jsGet(key))
                if (source is JSSymbolKeyed) for (key in source.jsSymbolKeys.toList()) jsSet(to, key, source.jsGet(key))
            }
            is JSArray<*>, is String -> for (key in jsKeysOf(source)) jsSet(to, key, jsField(source, key))
            else -> {}
        }
    }
    return to
}

/** `unescape(text)`: `%XX` and `%uXXXX` sequences as the characters they name. */
fun jsUnescape(text: String): String {
    val out = StringBuilder()
    var i = 0
    while (i < text.length) {
        val c = text[i]
        if (c == '%') {
            if (i + 6 <= text.length && text[i + 1] == 'u') {
                val code = text.substring(i + 2, i + 6).toIntOrNull(16)
                if (code != null) { out.append(code.toChar()); i += 6; continue }
            }
            if (i + 3 <= text.length) {
                val code = text.substring(i + 1, i + 3).toIntOrNull(16)
                if (code != null) { out.append(code.toChar()); i += 3; continue }
            }
        }
        out.append(c)
        i++
    }
    return out.toString()
}

/** `a || b` on untyped values. */
fun jsOr(a: Any?, b: Any?): Any? = if (jsTruthy(a)) a else b

/** A global the platform does not define (an iOS API in an Android build): reading it throws, as in JavaScript. */
fun jsUndefinedGlobal(name: String): Nothing = throw JSException(JSReferenceError("$name is not defined"))

/** `getClass(value)` from core's utils/types: the class name script sees for a value. */
fun getClass(value: Any?): String = when (value) {
    null, Unit -> "undefined"
    JSNull -> "null"
    is String -> "String"
    is Boolean -> "Boolean"
    is Double -> "Number"
    is JSArray<*> -> "Array"
    is JSDate -> "Date"
    is JSDynamic -> value.jsClassName ?: "Object"
    else -> value.javaClass.simpleName
}

// Java objects held untyped

/** Properties script added to a Java object the host cannot keep them on, by the object's identity. */
private val javaExpandos = JSWeakIdentityTable<JSObject>()

/**
 * Where the host keeps the properties script adds to a Java object of its own (an Android view, in
 * a view tag): the object's, made when `create` and none is there; null leaves them to the runtime's
 * table. Kept on the object, they go with it even when a value reaches back to it.
 */
@Volatile var jsJavaExpandoHost: ((target: Any, create: Boolean) -> JSObject?)? = null

private fun javaExpando(target: Any): JSObject? {
    jsJavaExpandoHost?.invoke(target, false)?.let { return it }
    return if (javaExpandos.isEmpty) null else javaExpandos.get(target)
}

private fun javaExpandoForWrite(target: Any): JSObject =
    jsJavaExpandoHost?.invoke(target, true) ?: javaExpandos.getOrPut(target) { JSObject() }

/** Sentinel tags for reflection overload cache keys. */
private val NULL_ARG_TAG = Any()
private val CHAR_STRING_TAG = Any()
private val NO_REFLECT_MATCH = Any()

private val JAVA_NUMBER_RANK: Map<Class<*>?, Int> = mapOf(
    Int::class.javaPrimitiveType to 0,
    Long::class.javaPrimitiveType to 1,
    Float::class.javaPrimitiveType to 2,
    Double::class.javaPrimitiveType to 3,
    Short::class.javaPrimitiveType to 4,
    Byte::class.javaPrimitiveType to 5,
)

private fun reflectArgTag(value: Any?): Any = when {
    value == null || value === JSNull || value === Unit -> NULL_ARG_TAG
    value is String && value.length == 1 -> CHAR_STRING_TAG
    else -> value.javaClass
}

private fun reflectArgKey(args: Array<out Any?>): Any = when (args.size) {
    0 -> Unit
    1 -> reflectArgTag(args[0])
    else -> List(args.size) { reflectArgTag(args[it]) }
}

private fun reflectArgKey(args: List<Any?>): Any = when (args.size) {
    0 -> Unit
    1 -> reflectArgTag(args[0])
    else -> List(args.size) { reflectArgTag(args[it]) }
}

private class CachedMethod(val method: Method, val paramTypes: Array<Class<*>>)

private class CachedCtor(val ctor: Constructor<*>, val paramTypes: Array<Class<*>>)

/** Kotlin's synthetic default-argument constructor (`Foo(a, b, mask, DefaultConstructorMarker)`). */
private class DefaultCtor(val ctor: Constructor<*>, val paramCount: Int, val maskCount: Int, val paramTypes: Array<Class<*>>)

private fun defaultCtorOf(k: Constructor<*>): DefaultCtor? {
    val types = k.parameterTypes
    val total = types.size
    if (total < 3 || types[total - 1].name != "kotlin.jvm.internal.DefaultConstructorMarker") return null
    var m = 1
    while (true) {
        val n = total - 1 - m
        if (n < 1) return null
        if ((n + 31) / 32 == m) {
            for (i in 0 until m) if (types[n + i] != Int::class.javaPrimitiveType) return null
            return DefaultCtor(k, n, m, types)
        }
        m++
    }
}

private fun defaultJvmValue(type: Class<*>): Any? = when {
    !type.isPrimitive -> null
    type == Int::class.javaPrimitiveType -> 0
    type == Double::class.javaPrimitiveType -> 0.0
    type == Boolean::class.javaPrimitiveType -> false
    type == Long::class.javaPrimitiveType -> 0L
    type == Float::class.javaPrimitiveType -> 0f
    type == Short::class.javaPrimitiveType -> 0.toShort()
    type == Byte::class.javaPrimitiveType -> 0.toByte()
    type == Char::class.javaPrimitiveType -> '\u0000'
    else -> null
}

private fun hasEnumParam(types: Array<Class<*>>): Boolean {
    for (t in types) if (t.isEnum) return true
    return false
}

/**
 * A class's public members, constructors, and resolved overloads, looked up once: `getMethods()`,
 * `getConstructors()`, and `getDeclaredMethods()` copy and sort arrays on every call, and scoring
 * overloads per invocation is too slow for hot view construction and property access.
 */
private class JavaMembers(private val cls: Class<*>) {
    val methods: Map<String, List<Method>> by lazy { cls.methods.filter { !Modifier.isStatic(it.modifiers) }.groupBy { it.name } }
    val staticMethods: Map<String, List<Method>> by lazy { cls.methods.filter { Modifier.isStatic(it.modifiers) }.groupBy { it.name } }
    val constructors: Array<Constructor<*>> by lazy { cls.constructors }
    val declaredConstructors: Array<Constructor<*>> by lazy { cls.declaredConstructors }
    val defaultConstructors: List<DefaultCtor> by lazy {
        val seen = HashSet<Constructor<*>>()
        val out = ArrayList<DefaultCtor>()
        for (k in constructors) if (seen.add(k)) defaultCtorOf(k)?.let { out.add(it) }
        for (k in declaredConstructors) if (seen.add(k)) defaultCtorOf(k)?.let { it.ctor.isAccessible = true; out.add(it) }
        out
    }
    val declaredMethodsByName: Map<String, List<Method>> by lazy {
        val map = HashMap<String, ArrayList<Method>>()
        var c: Class<*>? = cls
        while (c != null) {
            for (m in c.declaredMethods) map.getOrPut(m.name) { ArrayList() }.add(m)
            c = c.superclass
        }
        map
    }
    private val fields = ConcurrentHashMap<String, Any>()
    @Volatile private var zeroArgCtor: Any? = null
    private val ctorCache = ConcurrentHashMap<Any, Any>()
    private val methodCache = ConcurrentHashMap<Any, Any>()
    private val declaredMethodCache = ConcurrentHashMap<Any, Any>()

    fun field(name: String): Field? = fields.getOrPut(name) {
        try {
            cls.getField(name).also { try { it.isAccessible = true } catch (_: SecurityException) {} }
        } catch (_: NoSuchFieldException) { Unit }
    } as? Field

    fun resolveMethod(name: String, static: Boolean, candidates: List<Method>, args: List<Any?>): CachedMethod? {
        val cacheKey = Triple(static, name, reflectArgKey(args))
        val cached = methodCache[cacheKey]
        if (cached != null) return if (cached === NO_REFLECT_MATCH) null else cached as CachedMethod
        var best: CachedMethod? = null
        var bestScore = Int.MAX_VALUE
        var anyEnum = false
        for (m in candidates) {
            if (m.parameterCount != args.size) continue
            val types = m.parameterTypes
            if (hasEnumParam(types)) anyEnum = true
            var total = 0
            var ok = true
            for (i in types.indices) {
                val s = javaScore(args[i], types[i])
                if (s == null) { ok = false; break }
                total += s
            }
            if (ok && total < bestScore) {
                bestScore = total
                try { m.isAccessible = true } catch (_: SecurityException) {}
                best = CachedMethod(m, types)
            }
        }
        if (!anyEnum) methodCache[cacheKey] = best ?: NO_REFLECT_MATCH
        return best
    }

    fun resolveDeclaredMethod(name: String, args: Array<out Any?>): CachedMethod? {
        val cacheKey = Pair(name, reflectArgKey(args))
        val cached = declaredMethodCache[cacheKey]
        if (cached != null) return if (cached === NO_REFLECT_MATCH) null else cached as CachedMethod
        val candidates = declaredMethodsByName[name] ?: emptyList()
        var found: CachedMethod? = null
        var anyEnum = false
        for (m in candidates) {
            if (m.parameterCount != args.size) continue
            val types = m.parameterTypes
            if (hasEnumParam(types)) anyEnum = true
            var ok = true
            for (i in types.indices) {
                if (javaScore(args[i], types[i]) == null) { ok = false; break }
            }
            if (ok) {
                m.isAccessible = true
                found = CachedMethod(m, types)
                break
            }
        }
        if (!anyEnum) declaredMethodCache[cacheKey] = found ?: NO_REFLECT_MATCH
        return found
    }

    fun resolveConstructor(args: Array<out Any?>): Any? {
        if (args.isEmpty()) {
            zeroArgCtor?.let { return if (it === NO_REFLECT_MATCH) null else it }
            val resolved = pickConstructor(args)
            zeroArgCtor = resolved ?: NO_REFLECT_MATCH
            return resolved
        }
        val cacheKey = reflectArgKey(args)
        val cached = ctorCache[cacheKey]
        if (cached != null) return if (cached === NO_REFLECT_MATCH) null else cached
        var anyEnum = false
        val resolved = pickConstructor(args) { anyEnum = true }
        if (!anyEnum) ctorCache[cacheKey] = resolved ?: NO_REFLECT_MATCH
        return resolved
    }

    private fun pickConstructor(args: Array<out Any?>, onEnum: () -> Unit = {}): Any? {
        fun pickExact(ctors: Array<Constructor<*>>, makeAccessible: Boolean): CachedCtor? {
            var best: CachedCtor? = null
            var bestScore = Int.MAX_VALUE
            for (k in ctors) {
                if (k.parameterCount != args.size) continue
                val types = k.parameterTypes
                if (hasEnumParam(types)) onEnum()
                var total = 0
                var ok = true
                for (i in types.indices) {
                    val s = javaScore(args[i], types[i])
                    if (s == null) { ok = false; break }
                    total += s
                }
                if (ok && total < bestScore) {
                    bestScore = total
                    best = CachedCtor(k, types)
                }
            }
            if (best != null) {
                if (makeAccessible) best.ctor.isAccessible = true else try { best.ctor.isAccessible = true } catch (_: SecurityException) {}
            }
            return best
        }
        pickExact(constructors, false)?.let { return it }
        pickExact(declaredConstructors, true)?.let { return it }
        // Kotlin class constructor with default parameter values (synthetic `DefaultConstructorMarker` overload).
        var bestDefault: DefaultCtor? = null
        var bestScore = Int.MAX_VALUE
        for (dc in defaultConstructors) {
            if (args.size >= dc.paramCount) continue
            if (hasEnumParam(dc.paramTypes)) onEnum()
            var total = 0
            var ok = true
            for (i in args.indices) {
                val s = javaScore(args[i], dc.paramTypes[i])
                if (s == null) { ok = false; break }
                total += s
            }
            if (ok && total < bestScore) {
                bestScore = total
                bestDefault = dc
            }
        }
        return bestDefault
    }
}

private val javaMembers = ConcurrentHashMap<Class<*>, JavaMembers>()

private fun membersOf(cls: Class<*>): JavaMembers = javaMembers.getOrPut(cls) { JavaMembers(cls) }

/** A public field of the object's class, or null. */
private fun javaField(target: Any, name: String, static: Boolean): Field? {
    val cls = if (static && target is Class<*>) target else target.javaClass
    return membersOf(cls).field(name)?.takeIf { Modifier.isStatic(it.modifiers) == static }
}

private fun javaMethods(cls: Class<*>, name: String, static: Boolean): List<Method> =
    membersOf(cls).let { if (static) it.staticMethods else it.methods }[name] ?: emptyList()

/** `key in javaObject`: a public method or field of its class, or a property script added to it. */
fun jsJavaHas(target: Any, key: String): Boolean {
    val static = target is Class<*>
    val cls = if (static) target as Class<*> else target.javaClass
    if (javaExpando(target)?.has(key) == true || javaField(target, key, static) != null || javaMethods(cls, key, static).isNotEmpty()) return true
    // A class's static member script declared (`static tapEvent`): a Kotlin companion's property, its field on the class.
    if (static) {
        var c: Class<*>? = cls
        while (c != null) {
            if (c.declaredFields.any { it.name == key && Modifier.isStatic(it.modifiers) }) return true
            c = c.superclass
        }
    }
    return false
}

/** A Java method read as a value: called later with script arguments, the overload chosen and cached by arg types. */
class JavaMethodRef(private val target: Any?, private val cls: Class<*>, private val name: String, private val methods: List<Method>) {
    fun call(args: List<Any?>): Any? {
        val chosen = membersOf(cls).resolveMethod(name, target == null, methods, args)
            ?: throw JSException(JSTypeError("${cls.name}.$name: no overload takes these ${args.size} arguments"))
        return try {
            val raw = if (args.isEmpty()) {
                chosen.method.invoke(target)
            } else {
                val converted = Array(args.size) { i -> toJavaValue(args[i], chosen.paramTypes[i]) }
                chosen.method.invoke(target, *converted)
            }
            fromJavaResult(chosen.method, raw)
        } catch (e: java.lang.reflect.InvocationTargetException) {
            throw e.targetException
        }
    }
}

/**
 * A Java package read untyped (`(<any>androidx).core.view`): its classes and packages by name. A capitalized name with
 * no class is undefined, so `?.` can test a class is there; the JVM can't list packages, so any other name is one.
 */
class JSJavaPackage(val name: String) : JSDynamic {
    override fun jsGet(key: String): Any? = try { Class.forName("$name.$key") } catch (_: ClassNotFoundException) {
        if (key.firstOrNull()?.isUpperCase() == true) null else JSJavaPackage("$name.$key")
    }
    override fun jsSet(key: String, value: Any?) {}
    override val jsKeys: List<String> get() = listOf()
    override val jsClassName: String? get() = null
}

/** NativeScript's `Array.create(type, n)` called untyped: a Java array of n default elements, of a primitive by its name or of a class. */
fun jsArrayCreate(type: Any?, length: Double): Any {
    val element = when (type) {
        is Class<*> -> type
        "boolean" -> java.lang.Boolean.TYPE
        "byte" -> java.lang.Byte.TYPE
        "char" -> java.lang.Character.TYPE
        "short" -> java.lang.Short.TYPE
        "int" -> java.lang.Integer.TYPE
        "long" -> java.lang.Long.TYPE
        "float" -> java.lang.Float.TYPE
        "double" -> java.lang.Double.TYPE
        is String -> Class.forName(type)
        else -> throw JSException(JSTypeError("Array.create: ${jsTypeof(type)} is no Java type"))
    }
    return JavaArray.newInstance(element, length.toInt())
}

/** A Java method Kotlin cannot reach from where core calls it (a protected one), found and cached by reflection. */
fun jsCallDeclared(target: Any?, name: String, vararg args: Any?): Any? {
    val receiver = target ?: throw JSException(JSTypeError("Cannot read properties of undefined (reading '$name')"))
    val chosen = membersOf(receiver.javaClass).resolveDeclaredMethod(name, args)
        ?: throw JSException(JSTypeError("${receiver.javaClass.name}.$name: no method takes these ${args.size} arguments"))
    return try {
        val raw = if (args.isEmpty()) {
            chosen.method.invoke(receiver)
        } else {
            val converted = Array(args.size) { i -> toJavaValue(args[i], chosen.paramTypes[i]) }
            chosen.method.invoke(receiver, *converted)
        }
        fromJavaResult(chosen.method, raw)
    } catch (e: java.lang.reflect.InvocationTargetException) {
        throw e.targetException
    }
}

/** Sentinel returned by host fast-path hooks when a target/key is not specialized. */
@JvmField internal val JS_HOST_UNHANDLED: Any = Any()

/** Zero-arg constructor fast path registered by the Android kit (bypasses reflection for core view classes). */
internal var jsNewZeroArgHost: ((Class<*>) -> Any?)? = null

/** Direct typed Java field getter fast path registered by the Android kit (e.g. CommonLayoutParams). */
internal var jsJavaGetHost: ((Any, String) -> Any?)? = null

/** Direct typed Java field setter fast path registered by the Android kit (e.g. CommonLayoutParams). */
internal var jsJavaSetHost: ((Any, String, Any?) -> Boolean)? = null

/** `new C(args)` where `C` is a class held as a value: the constructor the arguments fit best, cached by arg types. */
fun jsNew(cls: Any?, vararg args: Any?): Any? {
    if (cls is JSConstructible) return cls.jsConstruct(args)
    if (cls is JSMethod) {
        val obj = JSObject()
        val proto = jsGet(cls, "prototype")
        if (proto != null && proto !== JSNull && (jsTypeof(proto) == "object" || jsIsFunction(proto))) jsSetPrototypeOf(obj, proto)
        if (cls.name.isNotEmpty()) obj.jsClassName = cls.name
        val result = jsBox(cls.call(obj, args))
        return if (result != null && result !== JSNull && (jsTypeof(result) == "object" || jsIsFunction(result))) result else obj
    }
    val c = cls as? Class<*> ?: throw JSException(JSTypeError("${jsTypeof(cls)} is not a constructor"))
    if (args.isEmpty()) {
        if (c === JSObject::class.java) return JSObject()
        jsNewZeroArgHost?.invoke(c)?.let { return it }
    }
    if (JSTypedArray::class.java.isAssignableFrom(c)) {
        val a0 = args.getOrNull(0)
        val a1 = args.getOrNull(1)?.let { if (it === JSNull) 0.0 else jsToNumberThrowing(it) }
        val a2 = args.getOrNull(2)?.let { if (it === JSNull) 0.0 else jsToNumberThrowing(it) }
        return when (c) {
            JSInt8Array::class.java -> if (args.isEmpty()) JSInt8Array() else JSInt8Array.from(a0, a1, a2)
            JSUint8Array::class.java -> if (args.isEmpty()) JSUint8Array() else JSUint8Array.from(a0, a1, a2)
            JSUint8ClampedArray::class.java -> if (args.isEmpty()) JSUint8ClampedArray() else JSUint8ClampedArray.from(a0, a1, a2)
            JSInt16Array::class.java -> if (args.isEmpty()) JSInt16Array() else JSInt16Array.from(a0, a1, a2)
            JSUint16Array::class.java -> if (args.isEmpty()) JSUint16Array() else JSUint16Array.from(a0, a1, a2)
            JSInt32Array::class.java -> if (args.isEmpty()) JSInt32Array() else JSInt32Array.from(a0, a1, a2)
            JSUint32Array::class.java -> if (args.isEmpty()) JSUint32Array() else JSUint32Array.from(a0, a1, a2)
            JSFloat32Array::class.java -> if (args.isEmpty()) JSFloat32Array() else JSFloat32Array.from(a0, a1, a2)
            JSFloat64Array::class.java -> if (args.isEmpty()) JSFloat64Array() else JSFloat64Array.from(a0, a1, a2)
            JSBigInt64Array::class.java -> if (args.isEmpty()) JSBigInt64Array() else JSBigInt64Array.from(a0, a1, a2)
            JSBigUint64Array::class.java -> if (args.isEmpty()) JSBigUint64Array() else JSBigUint64Array.from(a0, a1, a2)
            else -> throw JSException(JSTypeError("${c.name}: no constructor takes these ${args.size} arguments"))
        }
    }
    val chosen = membersOf(c).resolveConstructor(args)
        ?: throw JSException(JSTypeError("${c.name}: no constructor takes these ${args.size} arguments"))
    return try {
        when (chosen) {
            is CachedCtor -> if (args.isEmpty()) {
                chosen.ctor.newInstance()
            } else {
                val converted = Array(args.size) { i -> toJavaValue(args[i], chosen.paramTypes[i]) }
                chosen.ctor.newInstance(*converted)
            }
            is DefaultCtor -> {
                val all = arrayOfNulls<Any?>(chosen.paramTypes.size)
                for (i in args.indices) all[i] = toJavaValue(args[i], chosen.paramTypes[i])
                val masks = IntArray(chosen.maskCount)
                for (i in args.size until chosen.paramCount) {
                    all[i] = defaultJvmValue(chosen.paramTypes[i])
                    masks[i / 32] = masks[i / 32] or (1 shl (i % 32))
                }
                for (m in 0 until chosen.maskCount) all[chosen.paramCount + m] = masks[m]
                all[chosen.paramTypes.size - 1] = null
                chosen.ctor.newInstance(*all)
            }
            else -> throw JSException(JSTypeError("${c.name}: no constructor takes these ${args.size} arguments"))
        }
    } catch (e: java.lang.reflect.InvocationTargetException) {
        throw e.targetException
    }
}

/** `class Name extends Parent {}` inside a function where `Parent` is a runtime value. */
fun jsSubclass(parent: Any?, name: String): JSMethod {
    val fn = JSMethod(name, 0) { _, args ->
        when {
            parent === jsObjectBuiltin -> null
            else -> jsNew(parent, *args)
        }
    }
    val subProto = JSObject()
    val parentProto = try { jsGet(parent, "prototype") } catch (_: Throwable) { null }
    if (parentProto != null && parentProto !== JSNull && (jsTypeof(parentProto) == "object" || jsIsFunction(parentProto))) {
        jsSetPrototypeOf(subProto, parentProto)
    }
    jsSet(fn, "prototype", subProto)
    return fn
}

/** How well a script value fits a Java parameter type: lower is closer, null is not at all. */
private fun javaScore(value: Any?, type: Class<*>): Int? {
    return when (value) {
        // NativeScript passes null to a primitive parameter as its zero, after any overload taking an object.
        null, JSNull, Unit -> if (type.isPrimitive) 60 else 1
        is Double -> JAVA_NUMBER_RANK[type] ?: when {
            type == java.lang.Double::class.java || type == java.lang.Number::class.java -> 9
            type == Any::class.java -> 30
            // A Java enum core's code types as a number (`getNativeRenderingMode(): number`): the kit holds it by its ordinal.
            type.isEnum && value >= 0 && value.toInt() < (type.enumConstants?.size ?: 0) -> 20
            else -> null
        }
        is String -> when {
            type == String::class.java -> 0
            type == CharSequence::class.java -> 1
            type == Char::class.javaPrimitiveType && value.length == 1 -> 3
            type == Any::class.java -> 30
            else -> null
        }
        is Boolean -> when (type) {
            Boolean::class.javaPrimitiveType -> 0
            java.lang.Boolean::class.java -> 1
            Any::class.java -> 30
            else -> null
        }
        is JSArray<*> -> if (type.isArray) 5 else if (type == Any::class.java) 40 else null
        else -> if (type.isPrimitive) null else if (type.isInstance(value)) (if (type == Any::class.java) 50 else 0) else null
    }
}

/** A script value as a Java parameter of `type` takes it. */
/** A script value passed to a Java parameter of an object type: null for JavaScript's null and undefined. */
fun jsJavaArgument(value: Any?): Any? = if (value === JSNull || value === Unit) null else value

fun toJavaValue(value: Any?, type: Class<*>): Any? = when {
    (value == null || value === JSNull || value === Unit) && type.isPrimitive -> JavaArray.get(JavaArray.newInstance(type, 1), 0)
    value == null || value === JSNull || value === Unit -> null
    // Integers through Long: past Int's range a number wraps (ToInt32), as NativeScript converts it.
    value is Double && type.isPrimitive -> when (type) {
        Int::class.javaPrimitiveType -> value.toLong().toInt()
        Long::class.javaPrimitiveType -> value.toLong()
        Float::class.javaPrimitiveType -> value.toFloat()
        Short::class.javaPrimitiveType -> value.toLong().toShort()
        Byte::class.javaPrimitiveType -> value.toLong().toByte()
        Char::class.javaPrimitiveType -> value.toLong().toInt().toChar()
        else -> value
    }
    value is Double && type.isEnum -> type.enumConstants?.getOrNull(value.toInt())
    value is String && type == Char::class.javaPrimitiveType -> value[0]
    value is JSArray<*> && type.isArray -> {
        val element = type.componentType ?: Any::class.java
        val array = JavaArray.newInstance(element, value.storage.size)
        value.storage.forEachIndexed { i, v -> JavaArray.set(array, i, toJavaValue(v, element)) }
        array
    }
    else -> value
}

/**
 * What a Java method gives script: undefined from a void one, and Java's null as script's null, as NativeScript marshals it.
 * The kit's own Kotlin members hold undefined as null, so their null stays undefined.
 */
fun fromJavaResult(method: Method, value: Any?): Any? = if (method.returnType == Void.TYPE) null else fromJavaValue(value) ?: javaNull(method.declaringClass)

private fun javaNull(declaring: Class<*>): Any? = if (declaring.name.startsWith("org.nativescript.kit.")) null else JSNull

/** A Java value as script reads it: numbers are Double, a char is a string, an array is a JSArray. */
fun fromJavaValue(value: Any?): Any? = when (value) {
    null -> null
    is Int -> value.toDouble()
    is Long -> value.toDouble()
    is Float -> value.toDouble()
    is Short -> value.toDouble()
    is Byte -> value.toDouble()
    is Char -> value.toString()
    is CharSequence -> if (value is String) value else value.toString()
    is Unit -> null
    else -> if (value.javaClass.isArray) JSArray((0 until JavaArray.getLength(value)).map { fromJavaValue(JavaArray.get(value, it)) }) else value
}

/** `object.key` on a Java object script holds untyped: its public field, a method by name, or an expando. A Java array has a length and its elements. */
fun jsJavaGet(target: Any, key: String): Any? {
    jsJavaGetHost?.let { host ->
        val hit = host(target, key)
        if (hit !== JS_HOST_UNHANDLED) return hit
    }
    if (target.javaClass.isArray) {
        val length = JavaArray.getLength(target)
        return if (key == "length") length.toDouble() else jsArrayIndex(key)?.let { if (it < length) fromJavaValue(JavaArray.get(target, it.toInt())) else null }
    }
    javaExpando(target)?.let { if (it.has(key)) return it[key] }
    val static = target is Class<*>
    val cls = if (static) target as Class<*> else target.javaClass
    javaField(target, key, static)?.let { return fromJavaValue(it.get(if (static) null else target)) ?: javaNull(it.declaringClass) }
    val methods = javaMethods(cls, key, static)
    if (methods.isNotEmpty()) return JavaMethodRef(if (static) null else target, cls, key, methods)
    // A static member script declared on a base class (`ListViewBase.knownFunctions` read through ListView): a Kotlin
    // companion's property, its backing field on the declaring class, as jsJavaHas finds it.
    if (static) {
        var c: Class<*>? = cls
        while (c != null) {
            c.declaredFields.firstOrNull { it.name == key && Modifier.isStatic(it.modifiers) }?.let { f ->
                f.isAccessible = true
                return fromJavaValue(f.get(null))
            }
            c = c.superclass
        }
    }
    // A class held as a value is also a `java.lang.Class` (`Class.forName(name).getField(f)`), after its own static members.
    if (static) javaMethods(Class::class.java, key, false).takeIf { it.isNotEmpty() }?.let { return JavaMethodRef(target, Class::class.java, key, it) }
    return null
}

/** `object.key = value` on a Java object script holds untyped: its public field, else an expando. */
fun jsJavaSet(target: Any, key: String, value: Any?) {
    if (jsJavaSetHost?.invoke(target, key, value) == true) return
    if (target.javaClass.isArray) {
        val index = jsArrayIndex(key) ?: return
        if (index >= JavaArray.getLength(target)) throw JSException(JSRangeError("Index $index out of a Java array of ${JavaArray.getLength(target)}"))
        val element = target.javaClass.componentType ?: Any::class.java
        JavaArray.set(target, index.toInt(), toJavaValue(value, element))
        return
    }
    val static = target is Class<*>
    val field = javaField(target, key, static)
    if (field != null && !Modifier.isFinal(field.modifiers)) {
        field.set(if (static) null else target, toJavaValue(value, field.type))
        return
    }
    javaExpandoForWrite(target)[key] = value
}

/** A native-property decorator's getter: the native object's getter method if it has one, else the fallback. */
fun jsNativePropertyGet(native: Any?, getter: String, fallback: Any?): Any? {
    if (native == null || native === JSNull) return fallback
    val methods = javaMethods(native.javaClass, getter, false).filter { it.parameterCount == 0 }
    if (methods.isEmpty()) return fallback
    return JavaMethodRef(native, native.javaClass, getter, methods).call(emptyList())
}

/** A native-property decorator's setter: the native setter called with the value. */
fun jsNativePropertySet(native: Any?, setter: String, value: Any?) {
    if (native == null || native === JSNull) return
    val methods = javaMethods(native.javaClass, setter, false).filter { it.parameterCount == 1 }
    if (methods.isEmpty()) return
    JavaMethodRef(native, native.javaClass, setter, methods).call(listOf(value))
}

/**
 * An untyped value read as a type parameter a call instantiates with an object class: the class's object for it (its `fromJS`).
 * Read as a nullable one (`T?`), script's null is Kotlin's.
 */
inline fun <reified T> jsCastTo(value: Any?): T = if (value is T) value else if (value === JSNull && null is T) null as T else jsConvertTo(value, T::class.java) as T

fun jsConvertTo(value: Any?, cls: Class<*>): Any? {
    if (value == null || cls.isInstance(value)) return value
    if (cls == JSDate::class.java) return jsDateFrom(value)
    val companion = try { cls.getField("Companion").get(null) } catch (_: Exception) { null } ?: return value
    val fromJS = companion.javaClass.methods.firstOrNull { it.name == "fromJS" && it.parameterCount == 1 } ?: return value
    return fromJS.invoke(companion, value)
}
