var util          = require("util");
var buffer        = require("../buffer");
var BaseTransport = require("./transport");

function Transport(stream, options) {
	options = options || {};

	BaseTransport.call(this, stream, options);

	var transport     = this;

	this.transactionId = (typeof options.transactionId != "undefined" ? options.transactionId : 1) - 1;
	this.unitId        = (typeof options.unitId != "undefined" ? options.unitId : 1);
	this.protocol      = (typeof options.protocol != "undefined" ? options.protocol : 0);
	this.callbacks     = {};
	this.buffer        = null;

	// [patched] also react to "close" (socket destroyed / reset without a FIN), emit only once
	var closeEmitted = false;
	var emitClose = function () {
		if (closeEmitted) return;
		closeEmitted = true;
		transport.closed = true;
		transport.emit("close");
	};

	this.stream.on("end", emitClose);
	this.stream.on("close", emitClose);
}
util.inherits(Transport, BaseTransport);

Transport.prototype.wrap = function (pdu, options, next) {
	options = options || {};
	next    = next || null;

	var unitId        = (typeof options.unitId != "undefined" ? options.unitId : this.unitId);
	var transactionId = (typeof options.transactionId != "undefined" ? options.transactionId : null);
	var data          = buffer.alloc(pdu.length + 7);

	if (transactionId !== null) {
		data.writeUInt16BE(transactionId, 0);
	} else {
		this.transactionId += 1;

		if (this.transactionId > 65535) {
			this.transactionId = 1;
		}

		data.writeUInt16BE(this.transactionId, 0);
	}

	if (typeof next == "function") {
		var key = [ data.readUInt16BE(0), unitId, pdu.readUInt8(0) ].join(":");

		this.callbacks[key] = next;

		data.__callback_key = key;
	}

	data.writeUInt16BE(this.protocol, 2);
	data.writeUInt16BE(pdu.length + 1, 4);
	data.writeUInt8(unitId, 6);

	pdu.copy(data, 7);

	return data;
};

Transport.prototype.close = function (next) {
	this.closed = true;

	this.stream.end(next);
};

// [patched] fail every request that is still waiting for an answer (used when the socket is lost)
Transport.prototype.flush = function (err) {
	var callbacks = this.callbacks;
	var k;

	this.callbacks = {};

	for (k in this.retryTimer) {
		clearTimeout(this.retryTimer[k]);
	}
	this.retryTimer = {};

	for (k in callbacks) {
		if (typeof callbacks[k] != "function") continue;

		try {
			callbacks[k](err);
		} catch (e) {
			// ignore
		}
	}
};

Transport.prototype.pending = function () {
	return (this.buffer !== null && this.buffer.length);
};

Transport.prototype.unwrap = function (data) {
	this.buffer = (this.buffer === null ? data : buffer.concat([ this.buffer, data ]));

	// not enough data to see package length
	if (this.buffer.length < 6) return false;

	var length = this.buffer.readUInt16BE(4);

	// [patched] a MBAP length must be 2..254 (unit id + function code + data). Anything else means
	// the stream is out of sync: drop the buffer and let the caller reconnect instead of crashing.
	if (length < 2 || length > 254) {
		this.buffer = null;

		var err = new Error("Malformed Modbus TCP frame (length " + length + ")");
		err.code = "EBADFRAME";

		throw err;
	}

	if (this.buffer.length < length + 6) return false;

	var unwrapped = {
		transactionId : this.buffer.readUInt16BE(0),
		protocol      : this.buffer.readUInt16BE(2),
		length        : length,
		unitId        : this.buffer.readUInt8(6),
		pdu           : this.buffer.slice(7, length + 6),
		stream        : this.stream
	};
	unwrapped.__callback_key = [ unwrapped.transactionId, unwrapped.unitId, unwrapped.pdu.readUInt8(0) & 0x7F ].join(":");

	if (typeof this.callbacks[unwrapped.__callback_key] != "function") {
		// [patched] some devices / gateways answer with a different unit id (e.g. 0 -> 1, or 255).
		// Fall back to matching on transaction id + function code only.
		var prefix = unwrapped.transactionId + ":";
		var suffix = ":" + (unwrapped.pdu.readUInt8(0) & 0x7F);

		for (var k in this.callbacks) {
			if (k.indexOf(prefix) === 0 && k.slice(-suffix.length) === suffix && typeof this.callbacks[k] == "function") {
				unwrapped.__callback_key = k;
				break;
			}
		}
	}

	if (typeof this.callbacks[unwrapped.__callback_key] == "function") {
		unwrapped.callback = this.callbacks[unwrapped.__callback_key];
		delete this.callbacks[unwrapped.__callback_key];
	}

	this.buffer = (this.buffer.length > length + 6 ? this.buffer.slice(length + 6) : null);

	return unwrapped;
};

Transport.prepare = function (options) {
	return function (stream) {
		return new Transport(stream, options);
	};
};

module.exports = Transport;
