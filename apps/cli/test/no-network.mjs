// Loaded with `--import` by try-smoke.mjs: inside the `dispand` command only (not npx itself), it writes
// every connection to anything but this computer, every UDP send and every process started to
// the file `TRY_GUARD_LOG` names, and refuses the connection. Its first line, `armed`, says it ran.
import { ChildProcess } from "node:child_process";
import dgram from "node:dgram";
import { appendFileSync } from "node:fs";
import net from "node:net";
import process from "node:process";

const log = process.env.TRY_GUARD_LOG;
if (log && /[\\/]dispand(\.mjs)?$/.test(process.argv[1] ?? "")) {
  const record = (line) => appendFileSync(log, `${line}\n`);
  record("armed");
  const loopback = (host) => host === undefined || host === "localhost" || /^127\./.test(host) || host === "::1" || host === "::ffff:127.0.0.1";
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    // `net.connect` passes its arguments already normalized: `[[options, callback]]`.
    let options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (typeof options === "number" || (typeof options === "string" && /^\d+$/.test(options))) options = { port: options, host: args[1] };
    if (typeof options === "object" && options !== null && !options.path && !loopback(options.host)) {
      record(`connect ${options.host}:${options.port}`);
      throw new Error(`no-network guard: refused ${options.host}`);
    }
    return connect.apply(this, args);
  };
  const send = dgram.Socket.prototype.send;
  dgram.Socket.prototype.send = function (...args) {
    record("udp send");
    return send.apply(this, args);
  };
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    record(`spawn ${options?.file}`);
    return spawn.call(this, options);
  };
}
