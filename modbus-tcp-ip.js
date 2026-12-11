"use strict";

// modbus-pdu still calls util.isArray (deprecated / may be removed in future Node.js versions)
const util = require("util");
if (typeof util.isArray !== "function") {
    util.isArray = Array.isArray;
}

const modbus = require("./module/modbus-stream/lib/modbus");
const datatypes = require("./lib/datatypes");

const FC_METHOD = {
    1: "readCoils",
    2: "readDiscreteInputs",
    3: "readHoldingRegisters",
    4: "readInputRegisters",
    5: "writeSingleCoil",
    6: "writeSingleRegister",
    15: "writeMultipleCoils",
    16: "writeMultipleRegisters"
};
const READ_FC = [1, 2, 3, 4];
const WRITE_SINGLE_FC = [5, 6];
const WRITE_MULTIPLE_FC = [15, 16];
// Limits from the Modbus Application Protocol specification
const MAX_QUANTITY = { 1: 2000, 2: 2000, 3: 125, 4: 125, 15: 1968, 16: 123 };

// Internal error classes (used to decide what to skip in a batch)
const KIND_VALIDATION = "validation";
const KIND_CONNECTION = "connection";
const KIND_TIMEOUT = "timeout";
const KIND_EXCEPTION = "exception";
const KIND_QUEUE = "queue";

const STATUS_INTERVAL_MS = 500;

// ------------------------------------------------------------------ helpers

function toInt(v) {
    if (typeof v === "number") return Number.isInteger(v) ? v : NaN;
    if (typeof v === "string" && v.trim() !== "") {
        const n = Number(v.trim());
        return Number.isInteger(n) ? n : NaN;
    }
    return NaN;
}

function readOption(value, def) {
    if (value === undefined || value === null || String(value).trim() === "") return def;
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n >= 0 ? n : def;
}

// Coil value -> 0/1, or null if it cannot be interpreted safely.
// Strings are parsed strictly: "0"/"false"/"off" must switch the coil OFF.
function toCoil(v) {
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "number") return Number.isFinite(v) ? (v !== 0 ? 1 : 0) : null;
    if (typeof v === "string") {
        const s = v.trim().toLowerCase();
        if (s === "1" || s === "true" || s === "on") return 1;
        if (s === "0" || s === "false" || s === "off") return 0;
    }
    return null;
}

// Register value -> 2-byte Buffer, or null if invalid.
// Accepts -32768..65535 (negatives are written as signed 16-bit), numeric strings, or a 2-byte Buffer.
function toRegister(v) {
    if (Buffer.isBuffer(v)) return v.length === 2 ? v : null;
    const n = toInt(v);
    if (Number.isNaN(n) || n < -32768 || n > 65535) return null;
    const buf = Buffer.alloc(2);
    if (n < 0) buf.writeInt16BE(n, 0);
    else buf.writeUInt16BE(n, 0);
    return buf;
}

function fail(result, kind, message) {
    result.status = "error";
    result.error = message;
    result._kind = kind;
    return result;
}

function publicResult(result) {
    delete result._kind;
    return result;
}

module.exports = function (RED) {
    function ModbusTcpIpNode(config) {
        RED.nodes.createNode(this, config);
        const node = this;

        node.ip = (config.ip || "").trim();
        node.port = config.port;
        node.logerror = config.logerror === true || config.logerror === "true";
        node.connectTimeout = readOption(config.connectTimeout, 3000) || 3000;
        node.responseTimeout = readOption(config.responseTimeout, 2000) || 2000;
        node.idleTimeout = readOption(config.idleTimeout, 10000); // 0 = keep connection open
        node.maxQueue = readOption(config.maxQueue, 1000); // 0 = unlimited
        // Decoding: off -> only the raw buffer is returned (fastest). Old flows have no setting -> on.
        node.decode = !(config.decode === false || config.decode === "false");
        node.defaultType = datatypes.resolveType(config.defaultType) || null;
        node.defaultOrder = datatypes.resolveOrder(config.defaultOrder) || "ABCD";

        node.closing = false;
        // One entry per ip:port. All requests to the same device go through one TCP connection
        // and are executed strictly one at a time (FIFO), across all incoming messages.
        node.endpoints = new Map();

        // -------------------------------------------------------------- status (throttled)
        const statusState = { last: 0, fill: null, pending: null, timer: null };
        const applyStatus = (s) => {
            statusState.pending = null;
            statusState.last = Date.now();
            statusState.fill = s.fill;
            node.status(s);
        };
        const setStatus = (fill, text) => {
            if (node.closing) return;
            const s = { fill: fill, shape: "dot", text: String(text).slice(0, 80) };
            const now = Date.now();
            if (fill !== statusState.fill || now - statusState.last >= STATUS_INTERVAL_MS) {
                applyStatus(s);
                return;
            }
            statusState.pending = s;
            if (!statusState.timer) {
                statusState.timer = setTimeout(() => {
                    statusState.timer = null;
                    if (statusState.pending && !node.closing) applyStatus(statusState.pending);
                }, STATUS_INTERVAL_MS - (now - statusState.last));
            }
        };

        // -------------------------------------------------------------- connection handling
        const isAlive = (conn) => {
            if (!conn || !conn.transport || conn.transport.closed) return false;
            const sock = conn.transport.stream;
            return !!sock && !sock.destroyed && sock.writable;
        };

        const destroyConnection = (conn, reason) => {
            if (!conn || !conn.transport) return;
            const transport = conn.transport;
            transport.closed = true;
            if (typeof transport.flush === "function") {
                const err = new Error(reason || "Connection closed");
                err.isConnectionLost = true;
                transport.flush(err);
            }
            const sock = transport.stream;
            if (sock && !sock.destroyed) {
                try { sock.destroy(); } catch (e) { /* ignore */ }
            }
        };

        const getEndpoint = (ip, port) => {
            const key = ip + ":" + port;
            let ep = node.endpoints.get(key);
            if (!ep) {
                ep = { key: key, ip: ip, port: port, conn: null, queue: [], busy: false, idleTimer: null };
                node.endpoints.set(key, ep);
            }
            return ep;
        };

        const connect = (ep) => new Promise((resolve, reject) => {
            setStatus("yellow", "Connecting to " + ep.key);
            modbus.tcp.connect(ep.port, ep.ip, {
                debug: null,
                connectTimeout: node.connectTimeout,
                retry: node.responseTimeout, // response timeout of the underlying library
                retries: 0
            }, (err, conn) => {
                if (err) {
                    return reject(err);
                }
                if (node.closing) {
                    destroyConnection(conn, "Node is closing");
                    return reject(new Error("Node is closing"));
                }
                const sock = conn.transport.stream;
                try {
                    sock.setNoDelay(true);
                    sock.setKeepAlive(true, 10000);
                } catch (e) { /* ignore */ }

                const onGone = (error) => {
                    const reason = error ? "Connection lost: " + error.message : "Connection closed by remote device";
                    if (ep.conn === conn) {
                        ep.conn = null;
                        setStatus("red", "Disconnected: " + ep.key);
                    }
                    destroyConnection(conn, reason);
                };
                conn.on("error", (error) => {
                    if (node.logerror) node.warn("Socket error on " + ep.key + " - " + error.message);
                    onGone(error);
                });
                conn.on("close", () => onGone(null));

                ep.conn = conn;
                resolve(conn);
            });
        });

        const ensureConnection = (ep) => {
            if (isAlive(ep.conn)) return Promise.resolve(ep.conn);
            if (ep.conn) {
                destroyConnection(ep.conn, "Stale connection");
                ep.conn = null;
            }
            return connect(ep);
        };

        const removeEndpoint = (ep, reason) => {
            if (ep.idleTimer) clearTimeout(ep.idleTimer);
            ep.idleTimer = null;
            if (ep.conn) destroyConnection(ep.conn, reason);
            ep.conn = null;
            if (node.endpoints.get(ep.key) === ep) node.endpoints.delete(ep.key);
        };

        const scheduleIdle = (ep) => {
            if (ep.idleTimer) clearTimeout(ep.idleTimer);
            ep.idleTimer = null;
            if (node.idleTimeout <= 0 || node.closing) return;
            ep.idleTimer = setTimeout(() => {
                ep.idleTimer = null;
                if (!ep.busy && ep.queue.length === 0) {
                    node.debug("Connection to " + ep.key + " closed due to idle timeout");
                    removeEndpoint(ep, "Idle timeout");
                }
            }, node.idleTimeout);
        };

        // -------------------------------------------------------------- per-device FIFO queue
        // Resolves with undefined when the task ran, or with { kind, error } when it was rejected.
        const enqueue = (ep, task) => new Promise((resolve) => {
            if (node.closing) {
                return resolve({ kind: KIND_CONNECTION, error: "Node is closing" });
            }
            if (node.maxQueue > 0 && ep.queue.length >= node.maxQueue) {
                return resolve({ kind: KIND_QUEUE, error: "Queue full for " + ep.key + " (" + node.maxQueue + " pending requests) - device is slower than the request rate" });
            }
            ep.queue.push({ task: task, resolve: resolve });
            pump(ep);
        });

        const pump = (ep) => {
            if (ep.busy || ep.queue.length === 0) return;
            const job = ep.queue.shift();
            ep.busy = true;
            if (ep.idleTimer) {
                clearTimeout(ep.idleTimer);
                ep.idleTimer = null;
            }
            Promise.resolve()
                .then(job.task)
                .catch((err) => ({ kind: KIND_CONNECTION, error: "Execution error: " + (err && err.message) }))
                .then((outcome) => {
                    ep.busy = false;
                    job.resolve(outcome);
                    if (node.closing) return;
                    if (ep.queue.length > 0) pump(ep);
                    else scheduleIdle(ep);
                });
        };

        // -------------------------------------------------------------- typed decoding (FC 3/4)
        // Returns null (no decoding), { error } or { type, order, scale, precision }.
        const prepareDecode = (request, quantity) => {
            const typeRaw = request.type !== undefined ? request.type : node.defaultType;
            const type = datatypes.resolveType(typeRaw);
            if (type === null) return null;
            if (type === undefined) {
                return { error: "Unsupported data type: " + typeRaw + " (use " + datatypes.TYPES.join(", ") + ")" };
            }
            const orderRaw = request.order !== undefined ? request.order
                : (request.byteorder !== undefined ? request.byteorder : node.defaultOrder);
            const order = datatypes.resolveOrder(orderRaw);
            if (order === undefined) {
                return { error: "Unsupported byte order: " + orderRaw + " (use " + datatypes.ORDERS.join(", ") + ")" };
            }
            const regs = datatypes.registersPerValue(type);
            if (quantity % regs !== 0) {
                return { error: "Quantity must be a multiple of " + regs + " registers for " + type };
            }
            const spec = { type: type, order: order };
            if (request.scale !== undefined && request.scale !== null && request.scale !== "") {
                const scale = Number(request.scale);
                if (!Number.isFinite(scale)) return { error: "Invalid scale: " + request.scale };
                spec.scale = scale;
            }
            if (request.precision !== undefined && request.precision !== null && request.precision !== "") {
                const precision = toInt(request.precision);
                if (Number.isNaN(precision) || precision < 0 || precision > 15) {
                    return { error: "Invalid precision (0..15): " + request.precision };
                }
                spec.precision = precision;
            }
            return spec;
        };

        // -------------------------------------------------------------- request building
        // Returns { result, params } — when result._kind is set, the request is invalid.
        const prepareRequest = (request) => {
            if (!request || typeof request !== "object" || Array.isArray(request)) {
                const r = {
                    ip: node.ip, port: node.port, address: undefined, quantity: undefined, value: undefined,
                    values: undefined, unitid: undefined, functioncode: undefined, status: "error", buffer: null, error: null
                };
                return { result: fail(r, KIND_VALIDATION, "Request must be an object") };
            }

            const ipRaw = request.ip || request.modbus_ip || node.ip;
            const ip = typeof ipRaw === "string" ? ipRaw.trim() : "";
            const portRaw = request.port || request.modbus_port || node.port;
            const port = toInt(portRaw);

            const fcode = toInt(request.functioncode);
            const isRead = READ_FC.indexOf(fcode) >= 0;
            const isWriteSingle = WRITE_SINGLE_FC.indexOf(fcode) >= 0;
            const isWriteMultiple = WRITE_MULTIPLE_FC.indexOf(fcode) >= 0;

            const result = {
                ip: ip,
                port: Number.isNaN(port) ? portRaw : port,
                address: request.address,
                quantity: isRead ? request.quantity : undefined,
                value: isWriteSingle ? request.value : undefined,
                values: isWriteMultiple ? request.values : undefined,
                unitid: request.unitid,
                functioncode: request.functioncode,
                status: "error",
                buffer: null,
                error: null
            };

            if (!ip || Number.isNaN(port) || port < 1 || port > 65535) {
                return { result: fail(result, KIND_VALIDATION, "Invalid Modbus IP or PORT") };
            }
            const address = toInt(request.address);
            if (Number.isNaN(address) || address < 0 || address > 65535) {
                return { result: fail(result, KIND_VALIDATION, "Invalid Modbus Address") };
            }
            const unitid = toInt(request.unitid);
            if (Number.isNaN(unitid) || unitid < 0 || unitid > 255) {
                return { result: fail(result, KIND_VALIDATION, "Invalid Modbus Unit ID") };
            }

            const params = { address: address, extra: { unitId: unitid } };

            if (isRead) {
                const quantity = toInt(request.quantity);
                if (Number.isNaN(quantity) || quantity < 1 || quantity > MAX_QUANTITY[fcode] || address + quantity > 65536) {
                    return { result: fail(result, KIND_VALIDATION, "Invalid Modbus Quantity (1.." + MAX_QUANTITY[fcode] + ")") };
                }
                params.quantity = quantity;
                if (fcode >= 3 && node.decode) {
                    const spec = prepareDecode(request, quantity);
                    if (spec && spec.error) {
                        return { result: fail(result, KIND_VALIDATION, spec.error) };
                    }
                    if (spec) result.type = spec.type;
                    return { result: result, params: params, fcode: fcode, ip: ip, port: port, unitid: unitid, decode: spec };
                }
            } else if (fcode === 5) {
                const coil = toCoil(request.value);
                if (coil === null) {
                    return { result: fail(result, KIND_VALIDATION, "Invalid Modbus Value for write operation") };
                }
                params.value = coil;
                result.value = coil;
            } else if (fcode === 6) {
                const reg = toRegister(request.value);
                if (reg === null) {
                    return { result: fail(result, KIND_VALIDATION, "Invalid Modbus Value for write operation (-32768..65535)") };
                }
                params.value = reg;
            } else if (isWriteMultiple) {
                const values = request.values;
                if (!Array.isArray(values) || values.length === 0) {
                    return { result: fail(result, KIND_VALIDATION, "Invalid Modbus Values for write multiple operation") };
                }
                if (values.length > MAX_QUANTITY[fcode] || address + values.length > 65536) {
                    return { result: fail(result, KIND_VALIDATION, "Too many values (max " + MAX_QUANTITY[fcode] + ")") };
                }
                const conv = fcode === 15 ? toCoil : toRegister;
                const out = [];
                for (let i = 0; i < values.length; i++) {
                    const v = conv(values[i]);
                    if (v === null) {
                        return { result: fail(result, KIND_VALIDATION, "Invalid value at values[" + i + "]") };
                    }
                    out.push(v);
                }
                params.values = out;
                if (fcode === 15) result.values = out;
            } else {
                return { result: fail(result, KIND_VALIDATION, "Unsupported function code: " + request.functioncode) };
            }

            return { result: result, params: params, fcode: fcode, ip: ip, port: port, unitid: unitid };
        };

        const parseReadResponse = (prep, res) => {
            const fcode = prep.fcode;
            const quantity = prep.params.quantity;
            let data = null;
            if (res && Buffer.isBuffer(res.pdu) && res.pdu.length >= 2) {
                const byteCount = res.pdu[1];
                data = Buffer.from(res.pdu.slice(2, 2 + byteCount));
            } else if (res && res.response && Array.isArray(res.response.data) && res.response.data.every(Buffer.isBuffer)) {
                data = Buffer.concat(res.response.data);
            }
            const needed = fcode <= 2 ? Math.ceil(quantity / 8) : quantity * 2;
            if (!data || data.length < needed) {
                return "Invalid response length from device";
            }
            prep.result.buffer = data;
            if (!node.decode) return null; // raw buffer only (fastest)

            const raw = new Array(quantity);
            if (fcode <= 2) {
                for (let i = 0; i < quantity; i++) raw[i] = ((data[i >> 3] >> (i & 7)) & 1) === 1;
            } else {
                for (let i = 0; i < quantity; i++) raw[i] = data.readUInt16BE(i * 2);
            }
            prep.result.data = raw;

            if (prep.decode) {
                const typed = datatypes.decode(data.length > quantity * 2 ? data.slice(0, quantity * 2) : data, prep.decode);
                prep.result.values = typed; // always an array, even for a single value
            }
            return null;
        };

        // Runs inside the endpoint queue: exactly one request on the wire per device.
        const runRequest = (ep, prep) => ensureConnection(ep).then((conn) => new Promise((resolve) => {
            const result = prep.result;
            const start = Date.now();
            let finished = false;
            const callback = (err, res) => {
                if (finished) return; // late reply after timeout / flush
                finished = true;
                result.durationMs = Date.now() - start;
                if (err) {
                    if (err.isTimeout) {
                        fail(result, KIND_TIMEOUT, "Modbus error: Response timeout after " + node.responseTimeout + " ms (GatewayTargetDeviceFailedToRespond)");
                    } else if (err.isConnectionLost || err.code === "ECLOSED") {
                        fail(result, KIND_CONNECTION, "Connection error: " + err.message);
                    } else if (/^Gateway/.test(err.message)) {
                        fail(result, KIND_TIMEOUT, "Modbus error: " + err.message);
                    } else {
                        fail(result, KIND_EXCEPTION, "Modbus error: " + err.message);
                    }
                } else if (READ_FC.indexOf(prep.fcode) >= 0) {
                    const perr = parseReadResponse(prep, res);
                    if (perr) {
                        fail(result, KIND_EXCEPTION, "Modbus error: " + perr);
                    } else {
                        result.status = "success";
                    }
                } else {
                    result.status = "success";
                    result.buffer = Buffer.alloc(0);
                }
                resolve();
            };
            try {
                conn[FC_METHOD[prep.fcode]](prep.params, callback);
            } catch (err) {
                if (!finished) {
                    finished = true;
                    fail(result, KIND_VALIDATION, "Execution error: " + err.message);
                    resolve();
                }
            }
        }), (err) => {
            fail(prep.result, KIND_CONNECTION, "Connection error: " + (err && err.message));
            setStatus("red", "Conn Error: " + (err && err.message));
        });

        // Execute one prepared request (validation already done). Always resolves with the result.
        const execute = (prep) => {
            const ep = getEndpoint(prep.ip, prep.port);
            return enqueue(ep, () => runRequest(ep, prep)).then((rejected) => {
                if (rejected && rejected.error) fail(prep.result, rejected.kind, rejected.error);
                return prep.result;
            });
        };

        const copySkipped = (prep, source) => {
            return fail(prep.result, source._kind, source.error);
        };

        // -------------------------------------------------------------- input
        node.on("input", function (msg, send, done) {
            // Support both Node-RED <1.0 and >=1.0
            send = send || function () { node.send.apply(node, arguments); };
            done = done || function (err) { if (err) node.error(err, msg); };

            if (Array.isArray(msg.payload)) {
                const preps = msg.payload.map(prepareRequest);

                // Group by ip:port; groups run in parallel, items inside a group run in order.
                const groups = new Map();
                preps.forEach((prep) => {
                    if (prep.result._kind) return; // invalid -> already has its error
                    const key = prep.ip + ":" + prep.port;
                    if (!groups.has(key)) groups.set(key, []);
                    groups.get(key).push(prep);
                });

                const runGroup = (items) => {
                    let connectionFailure = null; // skips the rest of the device
                    const deadUnits = new Map(); // unitid -> failed result (timeout / gateway error)
                    return items.reduce((chain, prep) => chain.then(() => {
                        if (connectionFailure) return copySkipped(prep, connectionFailure);
                        if (deadUnits.has(prep.unitid)) return copySkipped(prep, deadUnits.get(prep.unitid));
                        return execute(prep).then((r) => {
                            if (r._kind === KIND_CONNECTION || r._kind === KIND_QUEUE) connectionFailure = r;
                            else if (r._kind === KIND_TIMEOUT) deadUnits.set(prep.unitid, r);
                        });
                    }), Promise.resolve());
                };

                Promise.all(Array.from(groups.values()).map(runGroup)).then(() => {
                    const results = preps.map((p) => publicResult(p.result));
                    msg.payload = results;
                    const successCount = results.filter((r) => r.status === "success").length;
                    const failCount = results.length - successCount;
                    if (failCount === 0) {
                        setStatus("green", "Success: " + successCount + "/" + results.length);
                    } else {
                        setStatus(successCount > 0 ? "yellow" : "red", "Success: " + successCount + ", Fail: " + failCount);
                        if (node.logerror) {
                            const firstErr = results.find((r) => r.status !== "success");
                            node.warn("Batch: " + failCount + "/" + results.length + " failed. First error: " + firstErr.error);
                        }
                    }
                    send(msg);
                    done();
                }).catch((err) => {
                    setStatus("red", "Execution error: " + err.message);
                    done(err);
                });
            } else if (msg.payload && typeof msg.payload === "object") {
                const prep = prepareRequest(msg.payload);
                const pending = prep.result._kind ? Promise.resolve(prep.result) : execute(prep);
                pending.then((result) => {
                    msg.payload = publicResult(result);
                    if (result.status === "success") {
                        setStatus("green", "Response Received " + result.durationMs + " ms");
                        msg.responseBuffer = { buffer: result.buffer };
                        msg.ip = result.ip;
                        msg.port = result.port;
                    } else {
                        setStatus("red", result.error);
                        if (node.logerror) {
                            node.error(result.error, msg);
                        }
                    }
                    send(msg);
                    done();
                }).catch((err) => {
                    setStatus("red", err.message);
                    done(err);
                });
            } else {
                const errMsg = "msg.payload must be an object or an array of objects";
                setStatus("red", errMsg);
                done(new Error(errMsg));
            }
        });

        // -------------------------------------------------------------- close / redeploy
        node.on("close", function (removed, done) {
            if (typeof removed === "function") {
                done = removed;
            }
            node.closing = true;
            if (statusState.timer) clearTimeout(statusState.timer);
            statusState.timer = null;
            for (const ep of Array.from(node.endpoints.values())) {
                const queued = ep.queue.splice(0);
                queued.forEach((job) => job.resolve({ kind: KIND_CONNECTION, error: "Node is closing" }));
                removeEndpoint(ep, "Node is closing");
            }
            node.endpoints.clear();
            node.status({});
            if (done) done();
        });
    }

    RED.nodes.registerType("modbus-tcp-ip", ModbusTcpIpNode);
};
