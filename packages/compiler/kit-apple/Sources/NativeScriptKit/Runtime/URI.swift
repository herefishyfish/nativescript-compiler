import Foundation

// ECMA-262's URI functions (§19.2.6): UTF-8 percent-encoding over UTF-16 code
// units. A lone surrogate or a malformed escape throws a URIError.

private let unreservedMarks = Set("-_.!~*'()".utf16)
private let reservedAndHash = Set(";/?:@&=+$,#".utf16)

private func isAlphaNumeric(_ u: UInt16) -> Bool { (0x30...0x39).contains(u) || (0x41...0x5A).contains(u) || (0x61...0x7A).contains(u) }

private func asciiHexDigit(_ u: UInt16) -> UInt32? {
    if (0x30...0x39).contains(u) { return UInt32(u - 0x30) }
    if (0x41...0x46).contains(u) { return UInt32(u - 0x41 + 10) }
    if (0x61...0x66).contains(u) { return UInt32(u - 0x61 + 10) }
    return nil
}

private func encode(_ s: String, keep: (UInt16) -> Bool) throws -> String {
    let units = Array(s.utf16)
    var out = ""
    var i = 0
    while i < units.count {
        let u = units[i]
        if keep(u) { out.unicodeScalars.append(Unicode.Scalar(u)!); i += 1; continue }
        var scalar: UInt32
        if (0xD800...0xDBFF).contains(u) {
            guard i + 1 < units.count, (0xDC00...0xDFFF).contains(units[i + 1]) else { throw JSException(JSURIError("URI malformed")) }
            scalar = 0x10000 + ((UInt32(u) - 0xD800) << 10) + (UInt32(units[i + 1]) - 0xDC00)
            i += 2
        } else if (0xDC00...0xDFFF).contains(u) {
            throw JSException(JSURIError("URI malformed"))
        } else {
            scalar = UInt32(u)
            i += 1
        }
        for byte in String(Unicode.Scalar(scalar)!).utf8 { out += String(format: "%%%02X", byte) }
    }
    return out
}

private func decode(_ s: String, reserved: Set<UInt16>) throws -> String {
    let units = Array(s.utf16)
    var out: [UInt16] = []
    var i = 0
    func hexByte(_ at: Int) -> UInt32? {
        guard at + 2 < units.count, units[at] == 0x25,
              let hi = asciiHexDigit(units[at + 1]),
              let lo = asciiHexDigit(units[at + 2]) else { return nil }
        return (hi << 4) | lo
    }
    while i < units.count {
        guard units[i] == 0x25 else { out.append(units[i]); i += 1; continue }
        guard let first = hexByte(i) else { throw JSException(JSURIError("URI malformed")) }
        if first < 0x80 {
            if reserved.contains(UInt16(first)) { out.append(contentsOf: units[i...(i + 2)]) } else { out.append(UInt16(first)) }
            i += 3
            continue
        }
        let count: Int
        var v: UInt32
        let minV: UInt32
        if first < 0xC0 {
            throw JSException(JSURIError("URI malformed"))
        } else if first < 0xE0 {
            count = 2; v = first & 0x1F; minV = 0x80
        } else if first < 0xF0 {
            count = 3; v = first & 0x0F; minV = 0x800
        } else if first < 0xF8 {
            count = 4; v = first & 0x07; minV = 0x10000
        } else {
            throw JSException(JSURIError("URI malformed"))
        }
        for k in 1..<count {
            guard let b = hexByte(i + 3 * k), (b & 0xC0) == 0x80 else { throw JSException(JSURIError("URI malformed")) }
            v = (v << 6) | (b & 0x3F)
        }
        if v < minV || v > 0x10FFFF || (v >= 0xD800 && v <= 0xDFFF) {
            throw JSException(JSURIError("URI malformed"))
        }
        if v < 0x10000 {
            out.append(UInt16(v))
        } else {
            let l = v - 0x10000
            out.append(UInt16(0xD800 + (l >> 10)))
            out.append(UInt16(0xDC00 + (l & 0x3FF)))
        }
        i += 3 * count
    }
    return String(utf16CodeUnits: out, count: out.count)
}

public func jsEncodeURIComponent(_ s: String) throws -> String { try encode(s) { isAlphaNumeric($0) || unreservedMarks.contains($0) } }

public func jsEncodeURI(_ s: String) throws -> String { try encode(s) { isAlphaNumeric($0) || unreservedMarks.contains($0) || reservedAndHash.contains($0) } }

public func jsDecodeURIComponent(_ s: String) throws -> String { try decode(s, reserved: []) }

public func jsDecodeURI(_ s: String) throws -> String { try decode(s, reserved: reservedAndHash) }

/// Annex B's `unescape(string)`: each `%XX` and `%uXXXX` escape as the UTF-16 code unit it names; anything else as it is.
public func jsUnescape(_ s: String) -> String {
    let units = Array(s.utf16)
    var out: [UInt16] = []
    out.reserveCapacity(units.count)
    let hex = { (from: Int, count: Int) -> UInt16? in
        guard from + count <= units.count else { return nil }
        return UInt16(String(utf16CodeUnits: Array(units[from..<from + count]), count: count), radix: 16)
    }
    var i = 0
    while i < units.count {
        if units[i] == 0x25 {
            if i + 1 < units.count, units[i + 1] == 0x75, let v = hex(i + 2, 4) { out.append(v); i += 6; continue }
            if let v = hex(i + 1, 2) { out.append(v); i += 3; continue }
        }
        out.append(units[i])
        i += 1
    }
    return String(utf16CodeUnits: out, count: out.count)
}
