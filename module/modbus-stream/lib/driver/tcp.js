var net    = require("net");
var pdu    = require("modbus-pdu");
var stream = require("../stream");

function Driver() {

}

Driver.connect = function (port, host, options) {
	if (typeof host == "object") {
		options = host;
		host    = "localhost";
	}

	port    = port || 502;
	host    = host || "localhost";
	options = options || {};

	return {
		attach : function (transport, next) {
			if (typeof options == "function") {
				next    = options;
				options = {};
			}

			// [patched] make sure the connect callback is only ever called once
			var called = false;
			var finish = function (err, conn) {
				if (called) return;
				called = true;
				return next(err, conn);
			};

			// [patched] keep the real reason (ECONNREFUSED, EHOSTUNREACH, ...) in the error message
			var connectError = function (reason) {
				var err = pdu.Exception.error("GatewayPathUnavailable");
				err.message = "GatewayPathUnavailable (" + reason + ")";
				return err;
			};

			var onError = function (error) {
				socket.destroy();
				return finish(connectError(error && error.message ? error.message : "connect error"));
			};

			var onTimeout = function () {
				// destroy here instead of end, otherwise we end up still getting the system's ETIMEDOUT onError
				socket.destroy();
				return finish(connectError("connect timeout after " + options.connectTimeout + " ms"));
			};

			var socket = net.connect(port, host, function () {
				socket.removeListener("error", onError);
				// remove this listener, otherwise it will also act as an inactivity timeout, not just connecting timeout.
				socket.removeListener("timeout", onTimeout);
				// [patched] disable the connect timeout, otherwise the socket keeps an inactivity timer armed
				socket.setTimeout(0);

				return finish(null, new stream(transport(socket, options), options));
			});

			if (typeof options.connectTimeout == "undefined") {
				options.connectTimeout = 10000; // 10 secs
			}
			if (options.connectTimeout > 0) {
				socket.setTimeout(options.connectTimeout);
			}

			socket.on("error", onError);
			socket.on("timeout", onTimeout);

			return socket;
		}
	};
};

Driver.server = function (options) {
	options = options || {};

	return {
		attach : function (transport, next) {
			if (typeof options == "function") {
				next    = options;
				options = {};
			}

			var server = net.createServer(function (socket) {
				return next(new stream(transport(socket), options));
			});

			return server;
		}
	};
};

module.exports = Driver;
