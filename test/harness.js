// Test harness: fake Node-RED runtime + mock Modbus TCP server.
// Usage: node harness.js <path-to-modbus-tcp-ip.js> [scenario...]
"use strict";
const net = require("net");
const path = require("path");

const nodeFile = path.resolve(process.argv[2]);
const only = process.argv.slice(3);

// ---------------------------------------------------------------- mock server
function createServer(opts) {
    opts = opts || {};
    const regs = new Array(65536).fill(0).map((_, i) => i & 0xffff);
    const coils = new Array(65536).fill(0).map((_, i) => (i % 3 === 0 ? 1 : 0));
    const stats = { maxOutstanding: 0, outstanding: 0, requests: 0, writes: [], sockets: new Set() };
    const server = net.createServer((sock) => {
        stats.sockets.add(sock);
        sock.on("close", () => stats.sockets.delete(sock));
        sock.on("error", () => {});
        let buf = Buffer.alloc(0);
        sock.on("data", (d) => {
            buf = Buffer.concat([buf, d]);
            while (buf.length >= 7) {
                const len = buf.readUInt16BE(4);
                if (buf.length < 6 + len) break;
                const frame = buf.slice(0, 6 + len);
                buf = buf.slice(6 + len);
                handle(sock, frame);
            }
        });
    });
    function reply(sock, frame, pdu, unitOverride) {
        const out = Buffer.alloc(7 + pdu.length);
        frame.copy(out, 0, 0, 4);
        out.writeUInt16BE(pdu.length + 1, 4);
        out[6] = unitOverride !== undefined ? unitOverride : frame[6];
        pdu.copy(out, 7);
        if (!sock.destroyed) sock.write(out);
    }
    function handle(sock, frame) {
        stats.requests++;
        stats.outstanding++;
        stats.maxOutstanding = Math.max(stats.maxOutstanding, stats.outstanding);
        const unit = frame[6];
        const fc = frame[7];
        const p = frame.slice(8);
        const done = (pdu, u) => { stats.outstanding--; reply(sock, frame, pdu, u); };
        if (opts.silentUnits && opts.silentUnits.includes(unit)) { stats.outstanding--; return; }
        if (opts.killOnUnit === unit) { stats.outstanding--; sock.destroy(); return; }
        if (opts.garbageOnUnit === unit) { stats.outstanding--; sock.write(Buffer.from([0, 1, 0, 0, 0, 0, 1, 3])); return; }
        const u = opts.replyUnit;
        setTimeout(() => {
            const addr = p.readUInt16BE(0);
            if (addr === 9999) return done(Buffer.from([fc | 0x80, 2]), u);
            if (fc === 3 || fc === 4) {
                const q = p.readUInt16BE(2);
                const out = Buffer.alloc(2 + q * 2);
                out[0] = fc; out[1] = q * 2;
                for (let i = 0; i < q; i++) out.writeUInt16BE(regs[addr + i], 2 + i * 2);
                return done(out, u);
            }
            if (fc === 1 || fc === 2) {
                const q = p.readUInt16BE(2);
                const bc = Math.ceil(q / 8);
                const out = Buffer.alloc(2 + bc);
                out[0] = fc; out[1] = bc;
                for (let i = 0; i < q; i++) if (coils[addr + i]) out[2 + (i >> 3)] |= 1 << (i & 7);
                return done(out, u);
            }
            if (fc === 5) { coils[addr] = p[2] === 0xff ? 1 : 0; stats.writes.push({ fc, addr, value: coils[addr] }); return done(Buffer.concat([Buffer.from([fc]), p.slice(0, 4)]), u); }
            if (fc === 6) { regs[addr] = p.readUInt16BE(2); stats.writes.push({ fc, addr, value: regs[addr] }); return done(Buffer.concat([Buffer.from([fc]), p.slice(0, 4)]), u); }
            if (fc === 15 || fc === 16) {
                const q = p.readUInt16BE(2);
                const vals = [];
                for (let i = 0; i < q; i++) vals.push(fc === 16 ? p.readUInt16BE(5 + i * 2) : (p[5 + (i >> 3)] >> (i & 7)) & 1);
                vals.forEach((v, i) => { if (fc === 16) regs[addr + i] = v; else coils[addr + i] = v; });
                stats.writes.push({ fc, addr, values: vals });
                return done(Buffer.concat([Buffer.from([fc]), p.slice(0, 4)]), u);
            }
            done(Buffer.from([fc | 0x80, 1]), u);
        }, opts.delay || 2);
    }
    return new Promise((res) => server.listen(0, "127.0.0.1", () => res({ server, port: server.address().port, stats, close: () => { for (const s of stats.sockets) s.destroy(); server.close(); } })));
}

// ---------------------------------------------------------------- fake RED
function createNode(config) {
    delete require.cache[nodeFile];
    let Ctor;
    const RED = {
        nodes: {
            createNode(n, cfg) {
                n._handlers = {};
                n.on = (ev, fn) => { n._handlers[ev] = fn; };
                n.status = (s) => { n.lastStatus = s; n.statusCalls = (n.statusCalls || 0) + 1; };
                n.error = (e) => { (n.errors = n.errors || []).push(String(e)); };
                n.warn = () => {};
                n.log = () => {};
                n.debug = () => {};
                n.send = () => {};
            },
            registerType(name, c) { Ctor = c; },
        },
    };
    require(nodeFile)(RED);
    const node = {};
    Ctor.call(node, Object.assign({ ip: "127.0.0.1", logerror: false }, config));
    node.input = (payload, timeoutMs) => new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error("HANG: no output/done within " + (timeoutMs || 5000) + " ms")), timeoutMs || 5000);
        let out = null;
        const msg = { payload };
        const r = node._handlers.input(msg, (m) => { out = m; }, (err) => { clearTimeout(t); resolve({ msg: out, err }); });
        if (r && r.catch) r.catch((e) => { clearTimeout(t); reject(e); });
    });
    node.close = () => new Promise((res) => node._handlers.close(false, res));
    return node;
}

// ---------------------------------------------------------------- scenarios
const results = [];
function check(name, cond, detail) {
    results.push({ name, ok: !!cond });
    console.log((cond ? "PASS " : "FAIL ") + name + (detail !== undefined ? "  -> " + detail : ""));
}

const scenarios = {
    async fc3_read() {
        const s = await createServer();
        const n = createNode({ port: s.port });
        const { msg } = await n.input({ functioncode: 3, address: 10, quantity: 3, unitid: 1 });
        check("FC3 read ok", msg && msg.payload.status === "success" && msg.payload.buffer.equals(Buffer.from([0, 10, 0, 11, 0, 12])), JSON.stringify(msg && msg.payload));
        await n.close(); s.close();
    },
    async fc1_read() {
        const s = await createServer();
        const n = createNode({ port: s.port });
        let r;
        try { r = await n.input({ functioncode: 1, address: 0, quantity: 10, unitid: 1 }, 3000); } catch (e) { r = { error: e.message }; }
        check("FC1 read returns", r.msg && r.msg.payload.status === "success", JSON.stringify(r.error || r.msg.payload));
        if (r.msg && r.msg.payload.data) check("FC1 data decoded", JSON.stringify(r.msg.payload.data) === JSON.stringify([true, false, false, true, false, false, true, false, false, true]), JSON.stringify(r.msg.payload.data));
        await n.close(); s.close();
    },
    async writes() {
        const s = await createServer();
        const n = createNode({ port: s.port });
        let r = await n.input({ functioncode: 5, address: 7, value: "0", unitid: 1 }).catch((e) => ({ error: e.message }));
        check("FC5 string \"0\" writes OFF", s.stats.writes.length && s.stats.writes[s.stats.writes.length - 1].value === 0, JSON.stringify(s.stats.writes));
        r = await n.input({ functioncode: 6, address: 5, value: -2, unitid: 1 }).catch((e) => ({ error: e.message }));
        check("FC6 negative value handled", r.msg && r.msg.payload.status === "success" && s.stats.writes.some((w) => w.fc === 6 && w.value === 0xfffe), JSON.stringify(r.error || (r.msg && r.msg.payload)));
        r = await n.input({ functioncode: 6, address: 5, value: 70000, unitid: 1 }).catch((e) => ({ error: e.message }));
        check("FC6 out-of-range -> error result (msg still sent)", r.msg && r.msg.payload.status === "error", JSON.stringify(r.error || (r.msg && r.msg.payload)));
        r = await n.input({ functioncode: 16, address: 100, values: [1, 2, "3"], unitid: 1 }).catch((e) => ({ error: e.message }));
        check("FC16 write ok", r.msg && r.msg.payload.status === "success" && s.stats.writes.some((w) => w.fc === 16 && JSON.stringify(w.values) === "[1,2,3]"), JSON.stringify(r.error || r.msg.payload));
        r = await n.input({ functioncode: 15, address: 200, values: [true, false, "1"], unitid: 1 }).catch((e) => ({ error: e.message }));
        check("FC15 write ok", r.msg && r.msg.payload.status === "success" && s.stats.writes.some((w) => w.fc === 15 && JSON.stringify(w.values) === "[1,0,1]"), JSON.stringify(r.error || r.msg.payload));
        await n.close(); s.close();
    },
    async batch_bad_item() {
        const s = await createServer();
        const n = createNode({ port: s.port });
        const r = await n.input([{ functioncode: 3, address: 1, quantity: 1, unitid: 1 }, null, { functioncode: 6, address: 1, value: 99999, unitid: 1 }]).catch((e) => ({ error: e.message }));
        check("Batch with bad items still returns all results", r.msg && r.msg.payload.length === 3 && r.msg.payload[0].status === "success" && r.msg.payload[1].status === "error" && r.msg.payload[2].status === "error", JSON.stringify(r.error || (r.err && String(r.err)) || r.msg.payload.map((x) => x.status)));
        await n.close(); s.close();
    },
    async concurrency() {
        const s = await createServer({ delay: 10 });
        const n = createNode({ port: s.port });
        const jobs = [];
        for (let i = 0; i < 30; i++) jobs.push(n.input({ functioncode: 3, address: i, quantity: 1, unitid: 1 }));
        const rs = await Promise.all(jobs);
        const ok = rs.filter((r) => r.msg && r.msg.payload.status === "success").length;
        check("30 concurrent msgs all succeed", ok === 30, ok + "/30");
        check("Only 1 TCP connection opened", s.stats.sockets.size <= 1, "sockets=" + s.stats.sockets.size);
        check("Same device: max 1 outstanding request", s.stats.maxOutstanding === 1, "maxOutstanding=" + s.stats.maxOutstanding);
        await n.close(); s.close();
    },
    async timeout() {
        const s = await createServer({ silentUnits: [9] });
        const n = createNode({ port: s.port, responseTimeout: 300 });
        const t0 = Date.now();
        const r = await n.input([
            { functioncode: 3, address: 1, quantity: 1, unitid: 9 },
            { functioncode: 3, address: 2, quantity: 1, unitid: 9 },
            { functioncode: 3, address: 3, quantity: 1, unitid: 1 },
        ], 40000).catch((e) => ({ error: e.message }));
        const dt = Date.now() - t0;
        check("Response timeout respected (<1.5s)", dt < 1500, dt + " ms");
        check("Other unit on same gateway still read", r.msg && r.msg.payload[2].status === "success", JSON.stringify(r.error || r.msg.payload.map((x) => x.status + ":" + x.error)));
        await n.close(); s.close();
    },
    async refused() {
        const n = createNode({ port: 1 });
        const r = await n.input({ functioncode: 3, address: 1, quantity: 1, unitid: 1 }).catch((e) => ({ error: e.message }));
        check("Connection refused -> error result", r.msg && r.msg.payload.status === "error" && /Connection error/.test(r.msg.payload.error), JSON.stringify(r.error || r.msg.payload.error));
        await n.close();
    },
    async socket_killed() {
        const s = await createServer({ killOnUnit: 7 });
        const n = createNode({ port: s.port, responseTimeout: 5000 });
        const t0 = Date.now();
        const r = await n.input({ functioncode: 3, address: 1, quantity: 1, unitid: 7 }, 20000).catch((e) => ({ error: e.message }));
        const dt = Date.now() - t0;
        check("Socket dropped mid-request fails fast (<1s)", dt < 1000 && r.msg && r.msg.payload.status === "error", dt + " ms " + JSON.stringify(r.error || r.msg.payload.error));
        const r2 = await n.input({ functioncode: 3, address: 1, quantity: 1, unitid: 1 }).catch((e) => ({ error: e.message }));
        check("Reconnects after drop", r2.msg && r2.msg.payload.status === "success", JSON.stringify(r2.error || r2.msg.payload.error));
        await n.close(); s.close();
    },
    async garbage() {
        const s = await createServer({ garbageOnUnit: 5 });
        const n = createNode({ port: s.port, responseTimeout: 500 });
        let crashed = null;
        const h = (e) => { crashed = e; };
        process.once("uncaughtException", h);
        const r = await n.input({ functioncode: 3, address: 1, quantity: 1, unitid: 5 }, 5000).catch((e) => ({ error: e.message }));
        await new Promise((res) => setTimeout(res, 100));
        process.removeListener("uncaughtException", h);
        check("Malformed frame does not crash Node-RED", !crashed, crashed ? crashed.message : JSON.stringify(r.error || r.msg.payload.error));
        await n.close(); s.close();
    },
    async unit_mismatch() {
        const s = await createServer({ replyUnit: 1 });
        const n = createNode({ port: s.port, responseTimeout: 500 });
        const r = await n.input({ functioncode: 3, address: 1, quantity: 1, unitid: 0 }).catch((e) => ({ error: e.message }));
        check("Device replying with other unit id is accepted", r.msg && r.msg.payload.status === "success", JSON.stringify(r.error || r.msg.payload.error));
        await n.close(); s.close();
    },
    async exception() {
        const s = await createServer();
        const n = createNode({ port: s.port });
        const r = await n.input({ functioncode: 3, address: 9999, quantity: 1, unitid: 1 }).catch((e) => ({ error: e.message }));
        check("Modbus exception reported", r.msg && /IllegalDataAddress/.test(r.msg.payload.error), JSON.stringify(r.error || r.msg.payload.error));
        const r2 = await n.input({ functioncode: 3, address: 1, quantity: 1, unitid: 1 });
        check("Connection still usable after exception", r2.msg && r2.msg.payload.status === "success");
        await n.close(); s.close();
    },
    async decode_types() {
        const s = await createServer();
        const n = createNode({ port: s.port });
        const w = (address, values) => n.input({ functioncode: 16, address, values, unitid: 1 });
        await w(300, [0x4048, 0xf5c3]);          // 3.14f ABCD
        await w(310, [0xf5c3, 0x4048]);          // 3.14f CDAB
        await w(312, [0x4840, 0xc3f5]);          // 3.14f BADC
        await w(314, [0xc3f5, 0x4840]);          // 3.14f DCBA
        await w(320, [0xffff, 0xfffe]);          // -2 as INT32
        await w(330, [0xfffe]);                  // -2 as INT16
        await w(340, [0x4865, 0x6c6c, 0x6f00]);  // "Hello"
        await w(350, [0x6548, 0x6c6c, 0x006f]);  // "Hello" byte-swapped
        await w(360, [0xffff, 0xffff, 0xffff, 0xffff]);
        await w(370, [0x3ff8, 0, 0, 0]);         // 1.5 double
        await w(380, [0x4048, 0xf5c3, 0xc048, 0xf5c3]); // [3.14, -3.14]
        const rd = (address, quantity, extra) => n.input(Object.assign({ functioncode: 3, address, quantity, unitid: 1 }, extra)).then((r) => r.msg.payload);
        const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
        let p;
        p = await rd(300, 2, { type: "FLOAT", precision: 2 }); check("FLOAT ABCD", eq(p.values, [3.14]) && p.type === "FLOAT32", JSON.stringify(p.values));
        p = await rd(310, 2, { type: "float32", order: "CDAB", precision: 2 }); check("FLOAT CDAB (word swap)", eq(p.values, [3.14]), JSON.stringify(p.values));
        p = await rd(312, 2, { type: "REAL", order: "BADC", precision: 2 }); check("FLOAT BADC (byte swap)", eq(p.values, [3.14]), JSON.stringify(p.values));
        p = await rd(314, 2, { type: "FLOAT", order: "DCBA", precision: 2 }); check("FLOAT DCBA (little-endian)", eq(p.values, [3.14]), JSON.stringify(p.values));
        p = await rd(380, 4, { type: "FLOAT", precision: 2 }); check("FLOAT multiple values", eq(p.values, [3.14, -3.14]), JSON.stringify(p.values));
        p = await rd(320, 2, { type: "INT32" }); check("INT32", eq(p.values, [-2]), JSON.stringify(p.values));
        p = await rd(320, 2, { type: "UINT32" }); check("UINT32", eq(p.values, [4294967294]), JSON.stringify(p.values));
        p = await rd(330, 1, { type: "INT16", scale: 0.5 }); check("INT16 + scale, single value is still an array", eq(p.values, [-1]) && p.value === undefined, JSON.stringify(p.values));
        p = await rd(340, 3, { type: "STRING" }); check("STRING", eq(p.values, ["Hello"]), JSON.stringify(p.values));
        p = await rd(350, 3, { type: "STRING", order: "BADC" }); check("STRING byte-swapped", eq(p.values, ["Hello"]), JSON.stringify(p.values));
        p = await rd(360, 4, { type: "UINT64" }); check("UINT64 beyond 2^53 -> string", eq(p.values, ["18446744073709551615"]), JSON.stringify(p.values));
        p = await rd(360, 4, { type: "INT64" }); check("INT64", eq(p.values, [-1]), JSON.stringify(p.values));
        p = await rd(370, 4, { type: "DOUBLE" }); check("FLOAT64", eq(p.values, [1.5]), JSON.stringify(p.values));
        p = await rd(300, 3, { type: "FLOAT" }); check("Bad quantity for FLOAT -> error", p.status === "error" && /multiple of 2/.test(p.error), p.error);
        p = await rd(300, 2, { type: "BCD99" }); check("Unknown type -> error", p.status === "error" && /Unsupported data type/.test(p.error), p.error);
        p = await rd(300, 2, {}); check("No type -> no values, raw data kept", p.values === undefined && eq(p.data, [0x4048, 0xf5c3]), JSON.stringify(p));
        const b = await n.input([{ functioncode: 3, address: 300, quantity: 2, unitid: 1, type: "FLOAT", precision: 2 }, { functioncode: 3, address: 320, quantity: 2, unitid: 1, type: "INT32" }]);
        check("Types per item in a batch", eq(b.msg.payload.map((x) => x.values), [[3.14], [-2]]), JSON.stringify(b.msg.payload.map((x) => x.values)));
        await n.close();

        const n2 = createNode({ port: s.port, defaultType: "FLOAT32", defaultOrder: "CDAB" });
        p = (await n2.input({ functioncode: 3, address: 310, quantity: 2, unitid: 1, precision: 2 })).msg.payload;
        check("Node default type + order", eq(p.values, [3.14]), JSON.stringify(p.values));
        p = (await n2.input({ functioncode: 3, address: 310, quantity: 2, unitid: 1, type: "none" })).msg.payload;
        check("type \"none\" overrides default", p.values === undefined, JSON.stringify(p.values));
        await n2.close();

        const n3 = createNode({ port: s.port, decode: false });
        p = (await n3.input({ functioncode: 3, address: 300, quantity: 2, unitid: 1, type: "FLOAT" })).msg.payload;
        check("Decode off -> raw buffer only", p.status === "success" && p.values === undefined && p.data === undefined && p.buffer.length === 4, JSON.stringify(p));
        await n3.close();
        s.close();
    },
    async idle_close() {
        const s = await createServer();
        const n = createNode({ port: s.port, idleTimeout: 200 });
        await n.input({ functioncode: 3, address: 1, quantity: 1, unitid: 1 });
        await new Promise((res) => setTimeout(res, 500));
        check("Idle timeout closes the socket", s.stats.sockets.size === 0, "sockets=" + s.stats.sockets.size);
        const r = await n.input({ functioncode: 3, address: 1, quantity: 1, unitid: 1 });
        check("Reconnects after idle close", r.msg && r.msg.payload.status === "success");
        await n.close(); s.close();
    },
    async queue_full() {
        const s = await createServer({ delay: 20 });
        const n = createNode({ port: s.port, maxQueue: 5 });
        const jobs = [];
        for (let i = 0; i < 20; i++) jobs.push(n.input({ functioncode: 3, address: i, quantity: 1, unitid: 1 }));
        const rs = await Promise.all(jobs);
        const full = rs.filter((r) => /Queue full/.test(r.msg.payload.error || "")).length;
        const ok = rs.filter((r) => r.msg.payload.status === "success").length;
        check("Queue limit rejects overflow instead of growing", full > 0 && ok + full === 20, "ok=" + ok + " full=" + full);
        await n.close(); s.close();
    },
    async close_while_pending() {
        const s = await createServer({ delay: 300 });
        const n = createNode({ port: s.port });
        const jobs = [];
        for (let i = 0; i < 5; i++) jobs.push(n.input({ functioncode: 3, address: i, quantity: 1, unitid: 1 }, 3000));
        await new Promise((res) => setTimeout(res, 50));
        await n.close();
        const rs = await Promise.all(jobs.map((j) => j.catch((e) => ({ error: e.message }))));
        check("Redeploy with pending requests: every msg completes", rs.every((r) => r.msg), JSON.stringify(rs.map((r) => r.error || r.msg.payload.status)));
        s.close();
    },
    async throughput() {
        const s = await createServer({ delay: 0 });
        const n = createNode({ port: s.port });
        const t0 = Date.now();
        const N = 2000;
        let ok = 0;
        for (let i = 0; i < N; i++) {
            const r = await n.input({ functioncode: 3, address: i % 100, quantity: 10, unitid: 1 });
            if (r.msg.payload.status === "success") ok++;
        }
        const dt = Date.now() - t0;
        check("Throughput " + N + " sequential reads", ok === N, Math.round(N / (dt / 1000)) + " req/s, status calls=" + n.statusCalls);
        await n.close(); s.close();
    },
    async close_releases() {
        const s = await createServer();
        const n = createNode({ port: s.port, idleTimeout: 0 });
        await n.input({ functioncode: 3, address: 1, quantity: 1, unitid: 1 });
        await n.close();
        await new Promise((res) => setTimeout(res, 200));
        check("Close/redeploy releases sockets", s.stats.sockets.size === 0, "sockets=" + s.stats.sockets.size);
        s.close();
    },
};

(async () => {
    for (const [name, fn] of Object.entries(scenarios)) {
        if (only.length && !only.includes(name)) continue;
        try { await fn(); } catch (e) { check(name + " (threw)", false, e.message); }
    }
    const fail = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - fail}/${results.length} checks passed`);
    process.exit(0);
})();
