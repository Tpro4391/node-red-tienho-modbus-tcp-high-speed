"use strict";

// Typed decoding of Modbus register data (FC 3 / FC 4).
//
// Byte order notation for a 32-bit value whose bytes are A B C D (A = most significant):
//   ABCD  big-endian, high word first (Modbus standard)       -> registers [AB] [CD]
//   CDAB  big-endian bytes, low word first ("word swap")      -> registers [CD] [AB]
//   BADC  little-endian bytes, high word first ("byte swap")  -> registers [BA] [DC]
//   DCBA  little-endian                                       -> registers [DC] [BA]
// The same rule is applied to 16-bit (only the byte swap matters) and 64-bit values.

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

function bigToJson(v) {
    // Number when it is exact, otherwise a decimal string (JSON cannot hold BigInt)
    return v <= MAX_SAFE && v >= MIN_SAFE ? Number(v) : v.toString();
}

const TYPES = {
    INT16: { regs: 1, read: (b, o) => b.readInt16BE(o) },
    UINT16: { regs: 1, read: (b, o) => b.readUInt16BE(o) },
    INT32: { regs: 2, read: (b, o) => b.readInt32BE(o) },
    UINT32: { regs: 2, read: (b, o) => b.readUInt32BE(o) },
    FLOAT32: { regs: 2, read: (b, o) => b.readFloatBE(o) },
    INT64: { regs: 4, read: (b, o) => bigToJson(b.readBigInt64BE(o)) },
    UINT64: { regs: 4, read: (b, o) => bigToJson(b.readBigUInt64BE(o)) },
    FLOAT64: { regs: 4, read: (b, o) => b.readDoubleBE(o) },
    STRING: { regs: 1, string: true }
};

const TYPE_ALIASES = {
    INT: "INT16", SHORT: "INT16", SINT16: "INT16",
    UINT: "UINT16", WORD: "UINT16", USHORT: "UINT16",
    DINT: "INT32", LONG: "INT32", SINT32: "INT32",
    UDINT: "UINT32", DWORD: "UINT32", ULONG: "UINT32",
    FLOAT: "FLOAT32", REAL: "FLOAT32", SINGLE: "FLOAT32",
    DOUBLE: "FLOAT64", LREAL: "FLOAT64",
    LINT: "INT64", ULINT: "UINT64", LWORD: "UINT64",
    ASCII: "STRING", STR: "STRING"
};

const ORDERS = {
    ABCD: { wordSwap: false, byteSwap: false },
    CDAB: { wordSwap: true, byteSwap: false },
    BADC: { wordSwap: false, byteSwap: true },
    DCBA: { wordSwap: true, byteSwap: true }
};

const ORDER_ALIASES = {
    AB: "ABCD", BE: "ABCD", BIG: "ABCD",
    BA: "BADC",
    LE: "DCBA", LITTLE: "DCBA",
    WORDSWAP: "CDAB", SWAP: "CDAB",
    BYTESWAP: "BADC"
};

// "none" / "raw" / "" -> null (no decoding). Unknown -> undefined.
function resolveType(name) {
    if (name === undefined || name === null) return null;
    const key = String(name).trim().toUpperCase();
    if (key === "" || key === "NONE" || key === "RAW") return null;
    const canonical = TYPE_ALIASES[key] || key;
    return TYPES[canonical] ? canonical : undefined;
}

function resolveOrder(name) {
    if (name === undefined || name === null || String(name).trim() === "") return "ABCD";
    const key = String(name).trim().toUpperCase().replace(/[^A-Z]/g, "");
    const canonical = ORDER_ALIASES[key] || key;
    return ORDERS[canonical] ? canonical : undefined;
}

function registersPerValue(type) {
    return TYPES[type].regs;
}

// Decode a register buffer (2 bytes per register, as received) into typed values.
// spec: { type, order, scale, precision }
function decode(buffer, spec) {
    const def = TYPES[spec.type];
    const ord = ORDERS[spec.order] || ORDERS.ABCD;

    if (def.string) {
        let bytes = buffer;
        if (ord.byteSwap) {
            bytes = Buffer.from(buffer);
            for (let i = 0; i + 1 < bytes.length; i += 2) {
                const t = bytes[i];
                bytes[i] = bytes[i + 1];
                bytes[i + 1] = t;
            }
        }
        let end = bytes.indexOf(0);
        if (end < 0) end = bytes.length;
        return [bytes.toString("latin1", 0, end)];
    }

    const width = def.regs * 2;
    const count = Math.floor(buffer.length / width);
    const out = new Array(count);
    const words = def.regs;
    const direct = !ord.byteSwap && (!ord.wordSwap || words === 1);
    const scratch = direct ? null : Buffer.allocUnsafe(width);
    const hasScale = typeof spec.scale === "number" && spec.scale !== 1;
    const hasPrecision = typeof spec.precision === "number";
    const factor = hasPrecision ? Math.pow(10, spec.precision) : 1;

    for (let i = 0; i < count; i++) {
        const base = i * width;
        let v;
        if (direct) {
            v = def.read(buffer, base);
        } else {
            for (let w = 0; w < words; w++) {
                const src = base + (ord.wordSwap ? words - 1 - w : w) * 2;
                if (ord.byteSwap) {
                    scratch[w * 2] = buffer[src + 1];
                    scratch[w * 2 + 1] = buffer[src];
                } else {
                    scratch[w * 2] = buffer[src];
                    scratch[w * 2 + 1] = buffer[src + 1];
                }
            }
            v = def.read(scratch, 0);
        }
        if (typeof v === "number") {
            if (hasScale) v = v * spec.scale;
            if (hasPrecision && Number.isFinite(v)) v = Math.round(v * factor) / factor;
        }
        out[i] = v;
    }
    return out;
}

module.exports = {
    TYPES: Object.keys(TYPES),
    ORDERS: Object.keys(ORDERS),
    resolveType: resolveType,
    resolveOrder: resolveOrder,
    registersPerValue: registersPerValue,
    decode: decode
};
