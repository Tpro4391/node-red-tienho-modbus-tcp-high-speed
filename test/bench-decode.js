// Measures the CPU cost of decoding one full read (125 registers) per data type.
// Usage: node test/bench-decode.js
"use strict";
const datatypes = require("../lib/datatypes");

const buf = Buffer.alloc(250);
for (let i = 0; i < buf.length; i++) buf[i] = (i * 37) & 0xff;
const N = 20000;

let sink = 0;
function bench(name, fn) {
    for (let i = 0; i < 2000; i++) sink += fn().length; // warm-up
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < N; i++) {
        const r = fn();
        sink += r.length + (typeof r[r.length - 1] === "number" ? 1 : 0);
    }
    const us = Number(process.hrtime.bigint() - t0) / 1000 / N;
    console.log(name.padEnd(34) + us.toFixed(2).padStart(7) + " µs / read of 125 registers");
}

bench("raw UINT16 data (default 'data')", () => {
    const a = new Array(125);
    for (let i = 0; i < 125; i++) a[i] = buf.readUInt16BE(i * 2);
    return a;
});
const q = (type, order, extra) => () => datatypes.decode(type === "UINT64" || type === "INT64" || type === "FLOAT64" ? buf.slice(0, 248) : (type === "STRING" ? buf : buf.slice(0, 248)), Object.assign({ type, order }, extra));
bench("INT16", q("INT16", "ABCD"));
bench("FLOAT32 ABCD", q("FLOAT32", "ABCD"));
bench("FLOAT32 CDAB (word swap)", q("FLOAT32", "CDAB"));
bench("FLOAT32 + scale + precision", q("FLOAT32", "ABCD", { scale: 0.1, precision: 2 }));
bench("UINT32 DCBA", q("UINT32", "DCBA"));
bench("INT64", q("INT64", "ABCD"));
bench("FLOAT64", q("FLOAT64", "ABCD"));
bench("STRING", q("STRING", "ABCD"));
if (sink === 42) console.log(""); // keep results alive
