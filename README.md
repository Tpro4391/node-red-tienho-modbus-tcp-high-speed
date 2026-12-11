# node-red-tienho-modbus-tcp-high-speed

A high-speed, robust realtime Modbus TCP/IP master node for Node-RED featuring an integrated **Connection Pool**, a **per-device request queue** and **Batch Processing** support.

This node acts as a Modbus TCP Master (Client) to read and write coils and registers. It is optimized for industrial automation where high-frequency polling and multi-device connection management are critical.

---

## Key Features in v2.4.0

*   🚀 **One connection per device**: TCP connections are cached and reused by `ip:port`. Even when many messages arrive at the same time, only one socket is opened per device. Sockets close automatically after the **Idle Timeout** (set it to `0` to keep them open for fast polling).
*   ⚡ **Per-device FIFO queue**: all requests to the **same IP:Port** are sent strictly one at a time, in arrival order — across all messages, not just inside one batch. Different devices run in parallel.
*   ⏱️ **Configurable response timeout**: a silent device fails after **Response Timeout** (default 2 s) instead of blocking the queue for 30 s.
*   🔌 **Fast failure on disconnect**: if the device drops the connection, pending requests fail immediately and the next request reconnects automatically.
*   📦 **Batch Processing (Array Input)**: pass an array of request objects in `msg.payload`. Results come back in the same order.
*   🛡️ **Smart error propagation in batches**: a connection failure skips the remaining requests to that device; a response timeout skips only the remaining requests to the same **unit ID** (other slaves behind the same gateway are still read).
*   🧱 **Back-pressure**: **Max Queue** limits pending requests per device so memory and latency cannot grow without bound when the poll rate is higher than the device can handle.
*   🎯 **Decoded data**: reads return both the raw `buffer` and a decoded `data` array (booleans for coils / inputs, 16-bit numbers for registers).
*   🔢 **Data types**: add `type` (`INT16`, `UINT32`, `FLOAT`, `DOUBLE`, `STRING`, …) with optional byte `order`, `scale` and `precision` to get ready-to-use values in `msg.payload.values`. Can be switched off for maximum throughput.
*   🧯 **Crash-safe**: malformed frames from a device or gateway can no longer crash the Node-RED process; the connection is reset instead.

---

## Installation

Run the following command in your Node-RED user directory (usually `~/.node-red`):

```bash
npm install node-red-tienho-modbus-tcp-high-speed
```

An example flow is available in Node-RED under **Import → Examples → node-red-tienho-modbus-tcp-high-speed**.

---

## Node settings

| Setting | Default | Description |
|---|---|---|
| IP / Port | `192.168.0.100` / `502` | Default device, can be overridden per request |
| Connect (ms) | `3000` | Max time to open the TCP connection |
| Response (ms) | `2000` | Max time to wait for each reply |
| Idle (ms) | `10000` | Close the socket after this idle time. `0` = keep it open |
| Max Queue | `1000` | Max pending requests per device. `0` = unlimited |
| Decode data | on | Off = reads return only the raw `buffer` (no `data`, no `values`) |
| Default type | `none` | Data type used when a request has no `type` |
| Default order | `ABCD` | Byte order used when a request has no `order` |
| Log Errors | on | Report failed requests to the Node-RED log / Catch node |

---

## Input Message Structure

### 1. Single Request Format (Object)

```json
{
    "payload": {
        "functioncode": 3,
        "address": 1000,
        "quantity": 10,
        "unitid": 1,
        "modbus_ip": "192.168.1.10",    // Optional (falls back to node config if omitted)
        "modbus_port": 502              // Optional (falls back to node config if omitted)
    }
}
```

### 2. Batch Request Format (Array)

```json
{
    "payload": [
        { "modbus_ip": "192.168.1.10", "functioncode": 3, "address": 100, "quantity": 2, "unitid": 1 },
        { "modbus_ip": "192.168.1.20", "functioncode": 3, "address": 200, "quantity": 5, "unitid": 1 }
    ]
}
```

### Modbus Function Codes Supported

#### Read Operations
*   `1`: Read Coils (FC 01) — `quantity` 1..2000
*   `2`: Read Discrete Inputs (FC 02) — `quantity` 1..2000
*   `3`: Read Holding Registers (FC 03) — `quantity` 1..125
*   `4`: Read Input Registers (FC 04) — `quantity` 1..125

#### Write Operations
*   `5`: Write Single Coil (FC 05) — `value`: `true`/`false`, `1`/`0`, `"on"`/`"off"`, `"true"`/`"false"`
*   `6`: Write Single Register (FC 06) — `value`: -32768..65535 (negative values are written as signed 16-bit), numeric strings accepted
*   `15`: Write Multiple Coils (FC 15) — `values`: array (max 1968), same rules as FC 05
*   `16`: Write Multiple Registers (FC 16) — `values`: array (max 123), same rules as FC 06

Invalid values are rejected with an error result **before** anything is sent to the device.

### Data types (FC 3 / FC 4)

Add `type` to a read request and the registers are converted for you. The result is **always an array** in `msg.payload.values`, even when there is only one value.

```json
{
    "payload": {
        "functioncode": 3,
        "address": 20,
        "quantity": 4,
        "unitid": 1,
        "type": "FLOAT",
        "order": "CDAB",
        "scale": 1,
        "precision": 2
    }
}
```
→ `msg.payload.values = [23.45, -1.5]`

| Field | Values |
|---|---|
| `type` | `INT16`, `UINT16`, `INT32`, `UINT32`, `FLOAT32` (`FLOAT`, `REAL`), `INT64`, `UINT64`, `FLOAT64` (`DOUBLE`, `LREAL`), `STRING`, `none` |
| `order` | `ABCD` big-endian (default), `CDAB` word swap, `BADC` byte swap, `DCBA` little-endian |
| `scale` | optional multiplier, e.g. `0.1` |
| `precision` | optional number of decimals to round to (0..15) |

*   `quantity` is still counted in **registers**: 2 per value for 32-bit types, 4 for 64-bit types.
*   `INT64` / `UINT64` values outside ±2^53 are returned as strings to stay exact.
*   `STRING` returns one string (stops at the first `0x00` byte); use `BADC` for devices that swap the bytes.
*   Each item of a batch can have its own `type` / `order`.

**Performance:** decoding a full 125-register read costs about 1–4 µs of CPU, while one Modbus round-trip takes milliseconds, so it does not reduce polling speed in practice. When you decode elsewhere and want the leanest output, untick **Decode data**. Run `npm run bench` to measure on your machine.

---

## Output Message Structure

Results are always assigned to `msg.payload` (an array for batch input, in request order).

### 1. Successful Read
```json
{
    "ip": "192.168.1.10",
    "port": 502,
    "address": 1000,
    "quantity": 3,
    "unitid": 1,
    "functioncode": 3,
    "status": "success",
    "buffer": [25, 218, 80, 100, 0, 7],
    "data": [6618, 20580, 7],
    "error": null,
    "durationMs": 15
}
```

For FC 1/2, `buffer` holds the packed bits as sent by the device and `data` is an array of booleans of length `quantity`.

### 2. Failed Request
```json
{
    "ip": "192.168.1.33",
    "port": 502,
    "address": 0,
    "quantity": 10,
    "unitid": 1,
    "functioncode": 3,
    "status": "error",
    "buffer": null,
    "error": "Connection error: GatewayPathUnavailable (connect ECONNREFUSED 192.168.1.33:502)"
}
```

Error messages start with:
*   `Connection error:` — could not connect, or the connection was lost
*   `Modbus error: Response timeout ...` — no reply within the Response Timeout
*   `Modbus error: <Exception>` — exception returned by the device (e.g. `IllegalDataAddress`)
*   `Queue full ...` — more pending requests than **Max Queue**
*   `Invalid ...` — the request itself is invalid

*Note: For backward compatibility with v1.x, single requests also populate `msg.responseBuffer = { buffer: rawBuffer }`, `msg.ip`, and `msg.port` on success.*

---

## Changelog

### 2.4.0
*   **New:** typed decoding for FC 3/4 with `type`, `order`, `scale`, `precision` → `msg.payload.values` (always an array).
*   **New:** node settings Decode data (on/off), Default type and Default order.
*   **New:** `npm run bench` to measure decoding cost.

### 2.3.0
*   **Fix:** FC 1/2 (read coils / discrete inputs) hung forever and dropped the connection. They now return `buffer` + decoded `data`.
*   **Fix:** a malformed frame from a device could crash the whole Node-RED process.
*   **Fix:** concurrent messages to the same device opened one socket each and could leak sockets; now exactly one connection per device.
*   **Fix:** requests to the same device from different messages were sent in parallel; they are now queued per device.
*   **Fix:** response timeout was hard-coded to 30 s; now configurable (default 2 s).
*   **Fix:** a dropped connection left pending requests waiting until timeout; they now fail immediately.
*   **Fix:** devices answering with a different unit ID (e.g. request 0 → reply 1) were never matched.
*   **Fix:** FC 5 with the string `"0"` switched the coil **ON**; strings are now parsed strictly.
*   **Fix:** FC 6/16 with negative, out-of-range or string values threw an exception and the message was lost.
*   **Fix:** one invalid item (e.g. `null`) in a batch failed the whole batch.
*   **Fix:** late replies after a timeout could call the callback twice; timed-out callbacks are now cleaned up (no memory growth).
*   **Fix:** a socket closing could remove a newer, healthy connection from the pool.
*   **New:** Response Timeout and Max Queue settings, `Idle = 0` keeps connections open.
*   **New:** TCP no-delay and keep-alive on device sockets, throttled node status updates (lower editor load at high rates).
*   **Change:** in batches, a timeout only skips the same unit ID instead of the whole IP:Port.
*   **Change:** result `value` / `values` for FC 6/16 now echo the values you sent instead of internal Buffers.

---

## Testing

```bash
npm test
```

Runs a mock Modbus TCP server and checks reads, writes, queueing, timeouts, disconnects, malformed frames and redeploy behaviour.

---

## License

This project is licensed under the MIT License.
