import assert from "node:assert/strict";
import net from "node:net";
import { join } from "node:path";

// Loaded only in the isolated Node processes of the gateway test. Map the
// internal service to loopback below TLS, preserving SNI, Host and proxy routing.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (!options.path) {
    assert.equal(options.host, "wish-model-gateway");
    assert.equal(Number(options.port), 8443);
    assert.equal(process.env.NO_PROXY, "wish-model-gateway");
    assert.equal(process.env.no_proxy, "wish-model-gateway");
    assert.equal(process.env.NODE_EXTRA_CA_CERTS, join(process.env.HOME, "ca.pem"));
    assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, "0");
    assert.ok(!process.env.WISH_DEEPSEEK_SEARCH_API_KEY);
    options.host = "127.0.0.1";
    options.port = Number(process.env.TEST_GATEWAY_PORT);
  }
  return connect.apply(this, args);
};
