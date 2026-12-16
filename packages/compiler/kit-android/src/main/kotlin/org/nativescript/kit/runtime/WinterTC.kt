package org.nativescript.kit

import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.spec.MGF1ParameterSpec
import java.security.spec.RSAKeyGenParameterSpec
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.OAEPParameterSpec
import javax.crypto.spec.PSource
import javax.crypto.spec.SecretKeySpec

// The web globals NativeScript's runtime gives every app (WinterTC's minimum common API):
// atob and btoa, TextEncoder and TextDecoder, and crypto with its SubtleCrypto.

/** `DOMException`: an error the web's APIs throw, told apart by its name. `new DOMException(message, name)` constructs one. */
class JSDOMException(message: String, name: String) : JSError(message) {
    init { this.name = name }

    constructor() : this("", "Error")
    constructor(message: Any?) : this(if (jsIsNullish(message)) "" else jsToString(message), "Error")
    constructor(message: Any?, name: Any?) : this(if (jsIsNullish(message)) "" else jsToString(message), if (jsIsNullish(name)) "Error" else jsToString(name))
}

private fun domException(name: String, message: String) = JSException(JSDOMException(message, name))

private val random = SecureRandom()

// Base64

private const val BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

/** `btoa(data)`: each character a byte, so one above U+00FF has no encoding. */
fun jsBtoa(data: String): String {
    val bytes = ByteArray(data.length)
    for ((k, c) in data.withIndex()) {
        if (c.code > 0xFF) throw domException("InvalidCharacterError", "Invalid character")
        bytes[k] = c.code.toByte()
    }
    return java.util.Base64.getEncoder().encodeToString(bytes)
}

/** `atob(data)`: forgiving-base64 decode (HTML §8.3), each byte one character of the result. */
fun jsAtob(data: String): String {
    val invalid = { domException("InvalidCharacterError", "The string to be decoded is not correctly encoded.") }
    val units = StringBuilder(data.filter { it !in "\t\n\u000C\r " })
    if (units.length % 4 == 0) {
        if (units.endsWith("=")) units.setLength(units.length - 1)
        if (units.endsWith("=")) units.setLength(units.length - 1)
    }
    if (units.length % 4 == 1) throw invalid()
    val out = StringBuilder(units.length * 3 / 4)
    var buffer = 0
    var bits = 0
    for (c in units) {
        val value = BASE64.indexOf(c)
        if (value < 0) throw invalid()
        buffer = (buffer shl 6) or value
        bits += 6
        if (bits >= 8) {
            bits -= 8
            out.append(((buffer shr bits) and 0xFF).toChar())
        }
    }
    return out.toString()
}

// Text encoding

private fun bytesOf(source: JSBufferSource): ByteArray {
    val view = source.jsBytes.duplicate()
    val out = ByteArray(view.remaining())
    view.get(out)
    return out
}

private fun uint8ArrayOf(bytes: ByteArray) = JSUint8Array(JSArrayBuffer.from(ByteBuffer.wrap(bytes)))

/** `TextEncoder`: strings to UTF-8. */
class JSTextEncoder : JSDynamic {
    val encoding: String get() = "utf-8"

    fun encode(input: String? = null): JSUint8Array = uint8ArrayOf((input ?: "").toByteArray(Charsets.UTF_8))

    override fun jsGet(key: String): Any? = when (key) {
        "encoding" -> encoding
        "encode" -> JSMethod { _, a -> encode(a.getOrNull(0)?.let { if (jsIsNullish(it)) null else jsToString(it) }) }
        else -> null
    }
    override fun jsSet(key: String, value: Any?) {}
    override val jsKeys: List<String> get() = emptyList()
    override val jsClassName: String? get() = "TextEncoder"
}

/** `TextDecoder`: UTF-8 to strings, the only encoding NativeScript's runtime decodes. */
class JSTextDecoder(@Suppress("UNUSED_PARAMETER") label: String? = null, options: Any? = null) : JSDynamic {
    val fatal: Boolean = jsTruthy(jsField(options, "fatal"))
    val ignoreBOM: Boolean = jsTruthy(jsField(options, "ignoreBOM"))
    val encoding: String get() = "utf-8"

    fun decode(input: Any? = null): String {
        val value = jsBox(input)
        if (value == null || value === JSNull) return ""
        val source = value as? JSBufferSource ?: throw JSException(JSTypeError("The \"input\" argument must be an instance of ArrayBuffer or ArrayBufferView."))
        var bytes = bytesOf(source)
        if (!ignoreBOM && bytes.size >= 3 && bytes[0] == 0xEF.toByte() && bytes[1] == 0xBB.toByte() && bytes[2] == 0xBF.toByte()) bytes = bytes.copyOfRange(3, bytes.size)
        val action = if (fatal) CodingErrorAction.REPORT else CodingErrorAction.REPLACE
        val decoder = Charsets.UTF_8.newDecoder().onMalformedInput(action).onUnmappableCharacter(action)
        return try {
            decoder.decode(ByteBuffer.wrap(bytes)).toString()
        } catch (_: CharacterCodingException) {
            throw JSException(JSTypeError("The encoded data was not valid for encoding utf-8"))
        }
    }

    override fun jsGet(key: String): Any? = when (key) {
        "encoding" -> encoding
        "fatal" -> fatal
        "ignoreBOM" -> ignoreBOM
        "decode" -> JSMethod { _, a -> decode(a.getOrNull(0)) }
        else -> null
    }
    override fun jsSet(key: String, value: Any?) {}
    override val jsKeys: List<String> get() = emptyList()
    override val jsClassName: String? get() = "TextDecoder"
}

// Crypto

/** `crypto`, the global. */
val crypto = JSCrypto()

/** `Crypto`: random values and the subtle API. */
class JSCrypto : JSDynamic {
    val subtle = JSSubtleCrypto()

    fun randomUUID(): String = java.util.UUID.randomUUID().toString()

    /** Fills an integer typed array with random bytes and returns it; at most 65536 bytes a call. */
    fun <T> getRandomValues(array: T): T {
        val view = jsBox(array) as? JSArrayBufferView ?: throw JSException(JSTypeError("The \"typedArray\" argument must be an instance of ArrayBufferView."))
        val kind = (view as? JSTypedArray<*, *>)?.kind
        if (kind == null || kind == JSTypedArrayKind.FLOAT32 || kind == JSTypedArrayKind.FLOAT64) throw domException("TypeMismatchError", "The data argument must be an integer-type TypedArray")
        val bytes = view.jsBytes.duplicate()
        val count = bytes.remaining()
        if (count > 65536) throw domException("QuotaExceededError", "The ArrayBufferView's byte length ($count) exceeds the number of bytes of entropy available via this API (65536)")
        val fill = ByteArray(count)
        random.nextBytes(fill)
        bytes.put(fill)
        return array
    }

    override fun jsGet(key: String): Any? = when (key) {
        "subtle" -> subtle
        "randomUUID" -> JSMethod { _, _ -> randomUUID() }
        "getRandomValues" -> JSMethod { _, a -> getRandomValues(a.getOrNull(0)) }
        else -> null
    }
    override fun jsSet(key: String, value: Any?) {}
    override val jsKeys: List<String> get() = emptyList()
    override val jsClassName: String? get() = "Crypto"
}

/** `KeyAlgorithm`: the parameters a key was made with, a plain object to script. */
class JSKeyAlgorithm internal constructor(vararg fields: Pair<String, Any?>) : JSDynamic {
    private val fields = JSObject(*fields)

    val name: String get() = fields["name"] as? String ?: ""

    override fun jsGet(key: String): Any? = fields[key]
    override fun jsSet(key: String, value: Any?) { fields[key] = value }
    override val jsKeys: List<String> get() = fields.keys
    override val jsClassName: String? get() = null
}

/** `CryptoKey`: a secret, public or private key, which script holds without reading its bytes. */
class JSCryptoKey internal constructor(
    val type: String,
    val extractable: Boolean,
    val algorithm: JSKeyAlgorithm,
    private val usageList: List<String>,
    internal val material: Any,
    /** The canonical name of the hash the key was made for (`SHA-256`). */
    internal val hash: String,
) : JSDynamic {
    val usages: JSArray<String> get() = JSArray(ArrayList(usageList))

    internal fun allows(usage: String) = usage in usageList

    override fun jsGet(key: String): Any? = when (key) {
        "type" -> type
        "extractable" -> extractable
        "algorithm" -> algorithm
        "usages" -> usages
        else -> null
    }
    override fun jsSet(key: String, value: Any?) {}
    override val jsKeys: List<String> get() = emptyList()
    override val jsClassName: String? get() = "CryptoKey"
}

/** `CryptoKeyPair`: what generating an asymmetric key gives, a plain object to script. */
class JSCryptoKeyPair internal constructor(var publicKey: JSCryptoKey, var privateKey: JSCryptoKey) : JSDynamic {
    override fun jsGet(key: String): Any? = when (key) {
        "publicKey" -> publicKey
        "privateKey" -> privateKey
        else -> null
    }
    override fun jsSet(key: String, value: Any?) {
        when (key) {
            "publicKey" -> (value as? JSCryptoKey)?.let { publicKey = it }
            "privateKey" -> (value as? JSCryptoKey)?.let { privateKey = it }
        }
    }
    override val jsKeys: List<String> get() = listOf("publicKey", "privateKey")
    override val jsClassName: String? get() = null
}

/** `SubtleCrypto`: SHA digests, HMAC and RSA-OAEP, each settling a promise. */
class JSSubtleCrypto : JSDynamic {
    private fun <Native, T> cryptoJob(work: () -> Native, made: (Native) -> T): JSPromise<T> {
        val realm = JSRealm.current()
        if (realm.post == null) {
            return JSPromise.resolve(made(work()))
        }
        val resolvers = JSPromiseWithResolvers<T>()
        fetchExecutor.execute {
            try {
                val result = work()
                realm.later { resolvers.resolve(made(result)) }
            } catch (e: Throwable) {
                val err = jsCaught(e)
                realm.later { resolvers.reject(err) }
            }
        }
        return resolvers.promise
    }

    fun digest(algorithm: Any?, data: Any?): JSPromise<JSArrayBuffer> = settle {
        val hash = normalizedName(algorithm, HASH_NAMES)
        val input = bufferData(data, "digest", 2)
        cryptoJob({ MessageDigest.getInstance(hash).digest(input) }, ::bufferOf)
    }

    /** `generateKey` for HMAC, the overload that gives one key. */
    fun generateKey(algorithm: Any?, extractable: Boolean, keyUsages: JSArray<String>): JSPromise<JSCryptoKey> = settle {
        val name = normalizedName(algorithm, listOf("HMAC"))
        val hash = hashOf(algorithm)
        val usages = normalizedUsages(keyUsages, listOf("sign", "verify"), name)
        if (usages.isEmpty()) throw domException("SyntaxError", "Usages cannot be empty when creating a key.")
        val given = jsBox(jsField(algorithm, "length"))
        val length = if (given == null || given === JSNull) blockBits(hash) else jsToNumber(given).toInt()
        if (length <= 0) throw domException("OperationError", "Invalid key length")
        val secret = ByteArray((length + 7) / 8).also { random.nextBytes(it) }
        val described = JSKeyAlgorithm("name" to name, "length" to length.toDouble(), "hash" to JSObject("name" to hash))
        JSPromise.resolve(JSCryptoKey("secret", extractable, described, usages, secret, hash))
    }

    /** `generateKey` for RSA-OAEP, the overload that gives a key pair. */
    fun generateKeyPair(algorithm: Any?, extractable: Boolean, keyUsages: JSArray<String>): JSPromise<JSCryptoKeyPair> = settle {
        val name = normalizedName(algorithm, listOf("RSA-OAEP"))
        val hash = hashOf(algorithm)
        val usages = normalizedUsages(keyUsages, listOf("encrypt", "decrypt", "wrapKey", "unwrapKey"), name)
        val modulus = jsToNumber(jsField(algorithm, "modulusLength")).toInt()
        val exponent = jsBox(jsField(algorithm, "publicExponent")) as? JSUint8Array ?: throw JSException(JSTypeError("The \"publicExponent\" member must be a Uint8Array"))
        // As on iOS, whose Security makes RSA keys with the exponent 65537 only.
        if (bytesOf(exponent).dropWhile { it == 0.toByte() } != listOf<Byte>(1, 0, 1)) throw domException("OperationError", "Unsupported public exponent")
        if (modulus < 256 || modulus % 8 != 0) throw domException("OperationError", "Invalid key size")
        val privateUsages = usages.filter { it == "decrypt" || it == "unwrapKey" }
        if (privateUsages.isEmpty()) throw domException("SyntaxError", "Usages cannot be empty when creating a key.")
        val publicUsages = usages.filter { it == "encrypt" || it == "wrapKey" }
        val described = { JSKeyAlgorithm("name" to name, "modulusLength" to modulus.toDouble(), "publicExponent" to uint8ArrayOf(byteArrayOf(1, 0, 1)), "hash" to JSObject("name" to hash)) }
        cryptoJob(
            {
                try {
                    KeyPairGenerator.getInstance("RSA").apply { initialize(RSAKeyGenParameterSpec(modulus, RSAKeyGenParameterSpec.F4), random) }.generateKeyPair()
                } catch (e: java.security.GeneralSecurityException) {
                    throw domException("OperationError", "RSA key generation failed")
                }
            },
            { pair: KeyPair ->
                JSCryptoKeyPair(
                    JSCryptoKey("public", true, described(), publicUsages, pair.public, hash),
                    JSCryptoKey("private", extractable, described(), privateUsages, pair.private, hash),
                )
            },
        )
    }

    fun sign(algorithm: Any?, key: JSCryptoKey, data: Any?): JSPromise<JSArrayBuffer> = settle {
        val input = bufferData(data, "sign", 3)
        val secret = key.material as? ByteArray
        if (secret == null || normalizedName(algorithm, listOf("HMAC")) != key.algorithm.name || !key.allows("sign")) throw domException("InvalidAccessError", "Unable to use this key to sign")
        JSPromise.resolve(bufferOf(hmac(input, secret, key.hash)))
    }

    fun verify(algorithm: Any?, key: JSCryptoKey, signature: Any?, data: Any?): JSPromise<Boolean> = settle {
        val mac = bufferData(signature, "verify", 3)
        val input = bufferData(data, "verify", 4)
        val secret = key.material as? ByteArray
        if (secret == null || normalizedName(algorithm, listOf("HMAC")) != key.algorithm.name || !key.allows("verify")) throw domException("InvalidAccessError", "Unable to use this key to verify")
        // In constant time, which tells nothing of where a forged signature differs.
        JSPromise.resolve(MessageDigest.isEqual(hmac(input, secret, key.hash), mac))
    }

    fun encrypt(algorithm: Any?, key: JSCryptoKey, data: Any?): JSPromise<JSArrayBuffer> = rsa(algorithm, key, data, "encrypt", "public", Cipher.ENCRYPT_MODE)

    fun decrypt(algorithm: Any?, key: JSCryptoKey, data: Any?): JSPromise<JSArrayBuffer> = rsa(algorithm, key, data, "decrypt", "private", Cipher.DECRYPT_MODE)

    private fun rsa(algorithm: Any?, key: JSCryptoKey, data: Any?, operation: String, keyType: String, mode: Int): JSPromise<JSArrayBuffer> = settle {
        val input = bufferData(data, operation, 3)
        val rsaKey = key.material as? java.security.Key
        if (rsaKey == null || normalizedName(algorithm, listOf("RSA-OAEP")) != key.algorithm.name || key.type != keyType || !key.allows(operation)) {
            throw domException("InvalidAccessError", "The requested operation is not valid for the provided key")
        }
        val label = jsBox(jsField(algorithm, "label"))
        if (label != null && label !== JSNull && bufferData(label, operation, 1).isNotEmpty()) throw domException("NotSupportedError", "RSA-OAEP labels are not supported")
        // MGF1 over the key's hash, as WebCrypto has it (the JCA's "OAEPWith<hash>AndMGF1Padding" takes SHA-1 for MGF1).
        val spec = OAEPParameterSpec(key.hash, "MGF1", MGF1ParameterSpec(key.hash), PSource.PSpecified.DEFAULT)
        cryptoJob(
            {
                try {
                    Cipher.getInstance("RSA/ECB/OAEPPadding").apply { init(mode, rsaKey, spec) }.doFinal(input)
                } catch (e: java.security.GeneralSecurityException) {
                    throw domException("OperationError", "The operation failed for an operation-specific reason")
                }
            },
            ::bufferOf,
        )
    }

    override fun jsGet(key: String): Any? = null
    override fun jsSet(key: String, value: Any?) {}
    override val jsKeys: List<String> get() = emptyList()
    override val jsClassName: String? get() = "SubtleCrypto"
}

private val HASH_NAMES = listOf("SHA-1", "SHA-256", "SHA-384", "SHA-512")
private val USAGE_ORDER = listOf("encrypt", "decrypt", "sign", "verify", "deriveKey", "deriveBits", "wrapKey", "unwrapKey")

/** What a promise-returning method throws while reading its arguments rejects the promise it returns. */
private fun <T> settle(body: () -> JSPromise<T>): JSPromise<T> = try { body() } catch (e: Throwable) { JSPromise.reject(jsCaught(e)) }

private fun bufferOf(bytes: ByteArray): JSArrayBuffer = JSArrayBuffer.from(ByteBuffer.wrap(bytes))

/** An algorithm identifier (a name, or an object with one) as the canonical name it matches, case-insensitively. */
private fun normalizedName(algorithm: Any?, names: List<String>): String {
    val value = jsBox(algorithm)
    val given = value as? String ?: jsBox(jsField(value, "name"))?.takeIf { it !== JSNull }?.let { jsToString(it) }
        ?: throw JSException(JSTypeError("Algorithm: name: Missing or not a string"))
    return names.firstOrNull { it.equals(given, ignoreCase = true) } ?: throw domException("NotSupportedError", "Unrecognized algorithm name")
}

private fun hashOf(algorithm: Any?): String {
    val hash = jsBox(jsField(algorithm, "hash"))
    if (hash == null || hash === JSNull) throw JSException(JSTypeError("Algorithm: hash: Missing"))
    return normalizedName(hash, HASH_NAMES)
}

private fun normalizedUsages(usages: JSArray<String>, allowed: List<String>, name: String): List<String> {
    for (usage in usages.storage) if (usage !in allowed) throw domException("SyntaxError", "Unsupported key usage for $name key")
    return USAGE_ORDER.filter { it in usages.storage }
}

private fun bufferData(value: Any?, method: String, position: Int): ByteArray {
    val source = jsBox(value) as? JSBufferSource ?: run {
        val ordinal = listOf("1st", "2nd", "3rd", "4th")[minOf(position, 4) - 1]
        throw JSException(JSTypeError("Failed to execute '$method' on 'SubtleCrypto': $ordinal argument is not instance of ArrayBuffer, Buffer, TypedArray, or DataView."))
    }
    return bytesOf(source)
}

/** The hash's block size in bits: an HMAC key's length when none is given. */
private fun blockBits(hash: String) = if (hash == "SHA-384" || hash == "SHA-512") 1024 else 512

private fun hmac(data: ByteArray, key: ByteArray, hash: String): ByteArray {
    val algorithm = "Hmac" + hash.replace("-", "")
    return Mac.getInstance(algorithm).apply { init(SecretKeySpec(key, algorithm)) }.doFinal(data)
}

/** `FormData`: multipart/form-data key-value entries for HTTP/fetch requests. */
class FormData : JSDynamic {
    private val pairs = mutableListOf<Pair<String, Any?>>()

    fun append(name: String, value: Any?, fileName: String? = null) {
        pairs.add(name to (if (fileName != null) jsObjectOf("value" to value, "fileName" to fileName) else value))
    }

    fun set(name: String, value: Any?, fileName: String? = null) {
        pairs.removeAll { it.first == name }
        append(name, value, fileName)
    }

    fun delete(name: String) { pairs.removeAll { it.first == name } }
    fun get(name: String): Any? = pairs.firstOrNull { it.first == name }?.second
    fun getAll(name: String): JSArray<Any?> = JSArray(pairs.filter { it.first == name }.map { it.second }.toMutableList())
    fun has(name: String): Boolean = pairs.any { it.first == name }
    fun entries(): JSArray<Pair<String, Any?>> = JSArray(pairs.toMutableList())
    fun keys(): JSArray<String> = JSArray(pairs.map { it.first }.toMutableList())
    fun values(): JSArray<Any?> = JSArray(pairs.map { it.second }.toMutableList())
    fun forEach(fn: (Any?, String, FormData) -> Unit) { for ((k, v) in pairs.toList()) fn(v, k, this) }

    override val jsKeys: List<String> get() = emptyList()
    override val jsClassName: String get() = "FormData"
    override fun jsGet(key: String): Any? = when (key) {
        "append" -> jsFunction { a -> append(jsToString(a.getOrNull(0)), a.getOrNull(1), a.getOrNull(2)?.let { if (jsIsNullish(it)) null else jsToString(it) }); null }
        "set" -> jsFunction { a -> set(jsToString(a.getOrNull(0)), a.getOrNull(1), a.getOrNull(2)?.let { if (jsIsNullish(it)) null else jsToString(it) }); null }
        "delete" -> jsFunction { a -> delete(jsToString(a.getOrNull(0))); null }
        "get" -> jsFunction { a -> get(jsToString(a.getOrNull(0))) }
        "getAll" -> jsFunction { a -> getAll(jsToString(a.getOrNull(0))) }
        "has" -> jsFunction { a -> has(jsToString(a.getOrNull(0))) }
        "entries" -> jsFunction { _ -> entries() }
        "keys" -> jsFunction { _ -> keys() }
        "values" -> jsFunction { _ -> values() }
        else -> null
    }
    override fun jsSet(key: String, value: Any?) {}
    override fun jsHasMember(key: String): Boolean = false
}

private val fetchExecutor = java.util.concurrent.Executors.newCachedThreadPool { r ->
    Thread(r, "ns-io").apply { isDaemon = true }
}

/** WinterTC `fetch(input, init?)` over `java.net.HttpURLConnection`, resolving to a Response-shaped JSObject. */
fun jsFetch(input: Any?, init: Any? = null): JSPromise<Any?> = try {
    val flatInput = jsBox(input)
    val urlStr = if (flatInput is String) flatInput else jsToString(jsGetOptional(flatInput, "url") ?: flatInput)
    val opts = jsBox(init)
    val method = (jsGetOptional(opts, "method")?.let { if (jsIsNullish(it)) null else jsToString(it) }
        ?: (if (flatInput !is String) jsGetOptional(flatInput, "method")?.let { if (jsIsNullish(it)) null else jsToString(it) } else null)
        ?: "GET").uppercase()
    val rawHeaders = jsGetOptional(opts, "headers") ?: (if (flatInput !is String) jsGetOptional(flatInput, "headers") else null)
    val body = jsGetOptional(opts, "body") ?: (if (flatInput !is String) jsGetOptional(flatInput, "body") else null)
    val headerMap = linkedMapOf<String, String>()
    val boxedHeaders = jsBox(rawHeaders)
    if (boxedHeaders != null && !jsIsNullish(boxedHeaders)) {
        if (boxedHeaders is JSArray<*>) {
            for (entry in boxedHeaders.storage) {
                val e = jsBox(entry)
                val k = jsGetOptional(e, "0")
                val v = jsGetOptional(e, "1")
                if (k != null && !jsIsNullish(k)) headerMap[jsToString(k)] = if (v == null || jsIsNullish(v)) "" else jsToString(v)
            }
        } else {
            val forEachFn = jsGetOptional(boxedHeaders, "forEach")
            if (jsTypeof(forEachFn) == "function") {
                jsCallValue(forEachFn, boxedHeaders, false, jsFunction(2) { a ->
                    val v = a.getOrNull(0)
                    val k = a.getOrNull(1)
                    if (k != null && !jsIsNullish(k)) headerMap[jsToString(k)] = if (v == null || jsIsNullish(v)) "" else jsToString(v)
                    null
                })
            } else {
                for (k in jsKeysOf(boxedHeaders)) {
                    val v = jsGetOptional(boxedHeaders, k)
                    if (v != null && !jsIsNullish(v)) headerMap[k] = jsToString(v)
                }
            }
        }
    }
    val bodyBytes: ByteArray? = when {
        body == null || jsIsNullish(body) -> null
        body is String -> body.toByteArray(Charsets.UTF_8)
        body is JSBufferSource -> bytesOf(body)
        body is JSURLSearchParams -> {
            if (headerMap.keys.none { it.equals("Content-Type", ignoreCase = true) }) {
                headerMap["Content-Type"] = "application/x-www-form-urlencoded;charset=UTF-8"
            }
            body.toString().toByteArray(Charsets.UTF_8)
        }
        body is FormData -> {
            val boundary = "----NSBoundary${java.util.UUID.randomUUID().toString().replace("-", "")}"
            if (headerMap.keys.none { it.equals("Content-Type", ignoreCase = true) }) {
                headerMap["Content-Type"] = "multipart/form-data; boundary=$boundary"
            }
            val sb = StringBuilder()
            for ((k, rawV) in body.entries().storage) {
                val v = jsToString(rawV)
                sb.append("--").append(boundary).append("\r\n")
                sb.append("Content-Disposition: form-data; name=\"").append(k.replace("\"", "\\\"")).append("\"\r\n\r\n")
                sb.append(v).append("\r\n")
            }
            sb.append("--").append(boundary).append("--\r\n")
            sb.toString().toByteArray(Charsets.UTF_8)
        }
        else -> jsToString(body).toByteArray(Charsets.UTF_8)
    }
    val realm = JSRealm.current()
    val resolvers = JSPromiseWithResolvers<Any?>()
    if (_NSVerifyTrace.enabled) {
        _NSVerifyTrace.emit("network", "request", urlStr, "{\"method\":${_NSVerifyTrace.jsonString(method)}}")
    }
    fetchExecutor.execute {
        var conn: java.net.HttpURLConnection? = null
        try {
            val connUrl = java.net.URL(urlStr)
            conn = (connUrl.openConnection() as java.net.HttpURLConnection).apply {
                requestMethod = method
                instanceFollowRedirects = true
                connectTimeout = 30_000
                readTimeout = 30_000
                for ((k, v) in headerMap) setRequestProperty(k, v)
                if (bodyBytes != null && method != "GET" && method != "HEAD") {
                    doOutput = true
                    outputStream.use { it.write(bodyBytes) }
                }
            }
            val statusCode = conn.responseCode
            val statusText = conn.responseMessage ?: ""
            val finalUrl = conn.url?.toString() ?: urlStr
            if (_NSVerifyTrace.enabled) {
                _NSVerifyTrace.emit("network", "response", finalUrl, "{\"method\":${_NSVerifyTrace.jsonString(method)},\"status\":$statusCode}")
            }
            val respHeaders = linkedMapOf<String, String>()
            for ((k, vals) in conn.headerFields) {
                if (k != null && !vals.isNullOrEmpty()) respHeaders[k.lowercase()] = vals.joinToString(", ")
            }
            val stream = try {
                if (statusCode >= 400) conn.errorStream ?: conn.inputStream else conn.inputStream
            } catch (_: Throwable) {
                conn.errorStream
            }
            val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
            fun makeHeadersObj(): JSObject {
                lateinit var headersObj: JSObject
                headersObj = JSObject(
                    "get" to jsFunction(1) { a ->
                        val name = a.getOrNull(0)?.let { jsToString(it).lowercase() } ?: return@jsFunction JSNull
                        respHeaders[name] ?: JSNull
                    },
                    "has" to jsFunction(1) { a ->
                        val name = a.getOrNull(0)?.let { jsToString(it).lowercase() } ?: return@jsFunction false
                        respHeaders.containsKey(name)
                    },
                    "forEach" to jsFunction(1) { a ->
                        val cb = a.getOrNull(0)
                        for ((k, v) in respHeaders) jsCall(cb, v, k, headersObj)
                        null
                    },
                )
                return headersObj
            }
            fun makeResponse(): JSObject = JSObject(
                "ok" to (statusCode in 200..299),
                "status" to statusCode.toDouble(),
                "statusText" to statusText,
                "url" to finalUrl,
                "redirected" to (finalUrl != urlStr),
                "type" to "basic",
                "headers" to makeHeadersObj(),
                "text" to jsFunction(0) { _ -> JSPromise.resolve<Any?>(String(bytes, Charsets.UTF_8)) },
                "json" to jsFunction(0) { _ ->
                    try {
                        JSPromise.resolve<Any?>(jsJSONParse(String(bytes, Charsets.UTF_8)))
                    } catch (e: Throwable) {
                        JSPromise.reject<Any?>(jsCaught(e))
                    }
                },
                "arrayBuffer" to jsFunction(0) { _ -> JSPromise.resolve<Any?>(bufferOf(bytes.copyOf())) },
                "bytes" to jsFunction(0) { _ -> JSPromise.resolve<Any?>(uint8ArrayOf(bytes.copyOf())) },
                "clone" to jsFunction(0) { _ -> makeResponse() },
            )
            val response = makeResponse()
            realm.later { resolvers.resolve(response) }
        } catch (t: Throwable) {
            realm.later { resolvers.reject(JSError(t.message ?: t.toString())) }
        } finally {
            try { conn?.disconnect() } catch (_: Throwable) {}
        }
    }
    resolvers.promise
} catch (t: Throwable) {
    JSPromise.reject(jsCaught(t))
}

/** WinterTC `URLSearchParams`: query-string builder and reader. */
class JSURLSearchParams(init: Any? = null) : JSDynamic {
    private val entries = mutableListOf<Pair<String, String>>()

    init {
        when (val v = jsBox(init)) {
            null, JSNull -> {}
            is String -> {
                val raw = if (v.startsWith("?")) v.substring(1) else v
                if (raw.isNotEmpty()) {
                    for (part in raw.split("&")) {
                        if (part.isEmpty()) continue
                        val eq = part.indexOf('=')
                        val k = if (eq >= 0) part.substring(0, eq) else part
                        val valPart = if (eq >= 0) part.substring(eq + 1) else ""
                        val dk = k.replace('+', ' ').let { try { jsDecodeURIComponent(it) } catch (_: JSException) { it } }
                        val dv = valPart.replace('+', ' ').let { try { jsDecodeURIComponent(it) } catch (_: JSException) { it } }
                        entries.add(dk to dv)
                    }
                }
            }
            is JSURLSearchParams -> entries.addAll(v.entries)
            is JSArray<*> -> {
                for (item in v.storage) {
                    val pair = jsBox(item) as? JSArray<*> ?: continue
                    if (pair.storage.size >= 2) {
                        entries.add(jsToString(pair.storage[0]) to jsToString(pair.storage[1]))
                    }
                }
            }
            else -> {
                for (k in jsKeysOf(v)) {
                    val pv = jsGetOptional(v, k)
                    entries.add(k to jsToString(pv))
                }
            }
        }
    }

    fun append(name: String, value: Any?) { entries.add(name to jsToString(value)) }
    fun set(name: String, value: Any?) {
        val v = jsToString(value)
        val idx = entries.indexOfFirst { it.first == name }
        if (idx >= 0) {
            entries[idx] = name to v
            var i = entries.size - 1
            while (i > idx) {
                if (entries[i].first == name) entries.removeAt(i)
                i--
            }
        } else {
            entries.add(name to v)
        }
    }
    fun delete(name: String) { entries.removeAll { it.first == name } }
    fun get(name: String): String? = entries.firstOrNull { it.first == name }?.second
    fun getAll(name: String): JSArray<String> = JSArray(entries.filter { it.first == name }.map { it.second }.toMutableList())
    fun has(name: String): Boolean = entries.any { it.first == name }
    fun sort() { entries.sortBy { it.first } }
    fun keys(): JSArray<String> = JSArray(entries.map { it.first }.toMutableList())
    fun values(): JSArray<String> = JSArray(entries.map { it.second }.toMutableList())
    fun entryPairs(): JSArray<JSArray<String>> = JSArray(entries.map { JSArray(mutableListOf(it.first, it.second)) }.toMutableList())
    fun forEach(cb: Any?) { for ((k, v) in entries) jsCall(cb, v, k, this) }

    override fun toString(): String = entries.joinToString("&") { (k, v) ->
        val ek = try { jsEncodeURIComponent(k) } catch (_: JSException) { k }
        val ev = try { jsEncodeURIComponent(v) } catch (_: JSException) { v }
        "${ek.replace("%20", "+")}=${ev.replace("%20", "+")}"
    }

    override val jsKeys: List<String> get() = emptyList()
    override val jsClassName: String? get() = "URLSearchParams"
    override fun jsGet(key: String): Any? = when (key) {
        "append" -> jsFunction(2) { a -> append(jsToString(a.getOrNull(0)), a.getOrNull(1)); null }
        "set" -> jsFunction(2) { a -> set(jsToString(a.getOrNull(0)), a.getOrNull(1)); null }
        "delete" -> jsFunction(1) { a -> delete(jsToString(a.getOrNull(0))); null }
        "get" -> jsFunction(1) { a -> get(jsToString(a.getOrNull(0))) ?: JSNull }
        "getAll" -> jsFunction(1) { a -> getAll(jsToString(a.getOrNull(0))) }
        "has" -> jsFunction(1) { a -> has(jsToString(a.getOrNull(0))) }
        "sort" -> jsFunction(0) { _ -> sort(); null }
        "keys" -> jsFunction(0) { _ -> keys() }
        "values" -> jsFunction(0) { _ -> values() }
        "entries" -> jsFunction(0) { _ -> entryPairs() }
        "forEach" -> jsFunction(1) { a -> forEach(a.getOrNull(0)); null }
        "toString" -> jsFunction(0) { _ -> toString() }
        "size" -> entries.size.toDouble()
        else -> null
    }
    override fun jsSet(key: String, value: Any?) {}
}

class JSBlob(parts: Any? = null, options: Any? = null) : JSDynamic {
    private val data: ByteArray
    val type: String = jsGetOptional(options, "type")?.let { if (it == JSNull) "" else jsToString(it).lowercase() } ?: ""
    val size: Double get() = data.size.toDouble()

    init {
        val out = java.io.ByteArrayOutputStream()
        if (parts is JSArray<*>) {
            for (part in parts.storage) {
                when (val p = jsBox(part)) {
                    null, JSNull -> {}
                    is JSBlob -> out.write(p.data)
                    is JSBufferSource -> out.write(bytesOf(p))
                    else -> out.write(jsToString(p).toByteArray(Charsets.UTF_8))
                }
            }
        }
        data = out.toByteArray()
    }

    fun text(): JSPromise<String> = JSPromise.resolve(String(data, Charsets.UTF_8))
    fun arrayBuffer(): JSPromise<JSArrayBuffer> = JSPromise.resolve(bufferOf(data.copyOf()))
    fun bytes(): JSPromise<JSUint8Array> = JSPromise.resolve(uint8ArrayOf(data.copyOf()))
    fun slice(start: Double? = null, end: Double? = null, contentType: String? = null): JSBlob {
        val len = data.size
        val s = (start?.toInt() ?: 0).let { if (it < 0) (len + it).coerceAtLeast(0) else it.coerceAtMost(len) }
        val e = (end?.toInt() ?: len).let { if (it < 0) (len + it).coerceAtLeast(0) else it.coerceAtMost(len) }
        val sliced = if (e > s) data.copyOfRange(s, e) else ByteArray(0)
        return JSBlob(jsArrayOf<Any?>(uint8ArrayOf(sliced)), jsObjectOf("type" to (contentType ?: "")))
    }

    override val jsKeys: List<String> get() = listOf("size", "type")
    override val jsClassName: String? get() = "Blob"
    override fun jsGet(key: String): Any? = when (key) {
        "size" -> size
        "type" -> type
        "text" -> jsFunction(0) { _ -> text() }
        "arrayBuffer" -> jsFunction(0) { _ -> arrayBuffer() }
        "bytes" -> jsFunction(0) { _ -> bytes() }
        "slice" -> jsFunction(3) { a ->
            slice(a.getOrNull(0)?.let { jsToNumber(it) }, a.getOrNull(1)?.let { jsToNumber(it) }, a.getOrNull(2)?.let { jsToString(it) })
        }
        else -> null
    }
    override fun jsSet(key: String, value: Any?) {}
}

val jsMath: JSObject by lazy {
    jsObjectOf(
        "PI" to Math.PI,
        "E" to Math.E,
        "LN2" to kotlin.math.ln(2.0),
        "LN10" to kotlin.math.ln(10.0),
        "LOG2E" to 1.0 / kotlin.math.ln(2.0),
        "LOG10E" to kotlin.math.log10(Math.E),
        "SQRT2" to kotlin.math.sqrt(2.0),
        "SQRT1_2" to kotlin.math.sqrt(0.5),
        "floor" to jsFunction(1) { a -> Math.floor(jsToNumber(a.getOrNull(0))) },
        "ceil" to jsFunction(1) { a -> Math.ceil(jsToNumber(a.getOrNull(0))) },
        "round" to jsFunction(1) { a -> jsRound(jsToNumber(a.getOrNull(0))) },
        "trunc" to jsFunction(1) { a -> jsTrunc(jsToNumber(a.getOrNull(0))) },
        "abs" to jsFunction(1) { a -> Math.abs(jsToNumber(a.getOrNull(0))) },
        "sign" to jsFunction(1) { a -> kotlin.math.sign(jsToNumber(a.getOrNull(0))) },
        "sqrt" to jsFunction(1) { a -> Math.sqrt(jsToNumber(a.getOrNull(0))) },
        "pow" to jsFunction(2) { a -> Math.pow(jsToNumber(a.getOrNull(0)), jsToNumber(a.getOrNull(1))) },
        "min" to jsFunction(2) { a -> jsMathMin(*a.map { jsToNumber(it) }.toDoubleArray()) },
        "max" to jsFunction(2) { a -> jsMathMax(*a.map { jsToNumber(it) }.toDoubleArray()) },
        "sin" to jsFunction(1) { a -> Math.sin(jsToNumber(a.getOrNull(0))) },
        "cos" to jsFunction(1) { a -> Math.cos(jsToNumber(a.getOrNull(0))) },
        "tan" to jsFunction(1) { a -> Math.tan(jsToNumber(a.getOrNull(0))) },
        "log" to jsFunction(1) { a -> Math.log(jsToNumber(a.getOrNull(0))) },
        "exp" to jsFunction(1) { a -> Math.exp(jsToNumber(a.getOrNull(0))) },
        "random" to jsFunction(0) { _ -> Math.random() },
    )
}
