import assert from "node:assert/strict";
import net from "node:net";
import { HttpWebFetchBackend } from "../../dist/web/providers/http-fetch.js";

// The proxy test must never open a real external socket, even if proxy routing regresses.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options.host === "bypass.example.org") {
    // Exercise the real NO_PROXY decision without ever connecting to the destination.
    assert.equal(typeof options.lookup, "function");
    options.lookup(options.host, { all: true }, error => this.destroy(error ?? new Error("Unvalidated direct socket")));
    return this;
  }
  assert.equal(options.host, "127.0.0.1", "The trial must reach the mock proxy only");
  return connect.apply(this, args);
};
const lookups = [];
const resolver = {
  async resolve(host) {
    lookups.push(host);
    if (host === "fixture.example.org") throw new Error("Public DNS unavailable");
    return [{ address: "10.0.0.1", family: 4 }];
  },
};
const backend = new HttpWebFetchBackend({ resolver }, ["task-service"]);
for (const scheme of ["http", "https"]) {
  const spec = await backend.resolve({ url: scheme + "://fixture.example.org/verification" });
  assert.equal(spec.proxyDns, true);
  assert.equal((await backend.request(spec)).statusCode, 200);
}
const restricted = new HttpWebFetchBackend({ resolver }, "public-only");
const publicSpec = await restricted.resolve({ url: "http://fixture.example.org/restricted" });
assert.equal((await restricted.request(publicSpec)).statusCode, 200);
assert.equal(restricted.policy.taskServices, undefined);
await assert.rejects(restricted.resolve({ url: "http://localhost/" }), /not public/);
await assert.rejects(restricted.resolve({ url: "http://task-service/" }), /not public/);
assert.deepEqual(lookups, []);
const bypass = await backend.resolve({ url: "http://bypass.example.org/" });
await assert.rejects(backend.request(bypass), /non-public/);
assert.deepEqual(lookups, ["bypass.example.org"]);
const service = await backend.resolve({ url: "http://task-service/" });
assert.deepEqual(service.addresses, [{ address: "10.0.0.1", family: 4 }]);
assert.equal(service.proxyDns, undefined);
await assert.rejects(backend.resolve({ url: "http://10.0.0.1/" }), /non-public/);
await assert.rejects(backend.resolve({ url: "http://metadata.internal/" }), /not public/);
await assert.rejects(new HttpWebFetchBackend({ resolver }).resolve({ url: "https://fixture.example.org/" }), /DNS unavailable/);
