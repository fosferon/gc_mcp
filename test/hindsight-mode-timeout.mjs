// gc_recall takes the daemon's fourth recall mode, and gc_hindsight takes a
// timeout: this shim's own wait for the answer. The daemon's /gc/hindsight
// reads no timeout, so it is not forwarded. A reflect with no timeout waits
// 300 s, where every other action keeps the 15 s default.
//
// The deadlines are read off the AbortSignal each call asks for, so the fast
// suite can tell 15 s, 300 s and "no deadline" apart without waiting.
import assert from "node:assert/strict";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";

const originalConnect = McpServer.prototype.connect;
const originalSetRequestHandler = Server.prototype.setRequestHandler;
const originalFetch = globalThis.fetch;
const originalTimeout = AbortSignal.timeout;

process.env.GC_MCP_NO_AUTOSTART = "1";
process.env.GC_DAEMON_URL = "http://gc-daemon.invalid";

// The milliseconds behind each AbortSignal the shim asks for.
const deadlineOf = new WeakMap();
AbortSignal.timeout = function timeout(ms) {
  const signal = originalTimeout.call(AbortSignal, ms);
  deadlineOf.set(signal, ms);
  return signal;
};

let server = null;
let callToolHandler = null;
const seen = [];
globalThis.fetch = async (url, init = {}) => {
  // GC-6860: the delivery read after every tool call is not part of this test.
  if (String(url).endsWith("/gc/delegations/take")) {
    return new Response(JSON.stringify({ ok: true, outcomes: [] }), { status: 200 });
  }
  seen.push({
    path: new URL(String(url)).pathname,
    body: JSON.parse(init.body),
    deadlineMs: init.signal ? deadlineOf.get(init.signal) : undefined,
  });
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
};

try {
  McpServer.prototype.connect = async function () {
    server = this;
  };
  Server.prototype.setRequestHandler = function (schema, handler) {
    const literal = schema?._def?.shape?.method;
    const method = literal?.values ? [...literal.values][0] : literal?._def?.value;
    if (method === "tools/call") callToolHandler = handler;
    return originalSetRequestHandler.call(this, schema, handler);
  };
  await import("../dist/index.js");
  assert.ok(server, "server instance captured");
  assert.ok(callToolHandler, "Failed to capture tools/call handler");

  // ── the schemas ───────────────────────────────────────────────────────────
  const recall = server._registeredTools?.gc_recall;
  assert.ok(recall, "gc_recall is registered");
  assert.ok(
    recall.inputSchema.safeParse({ query: "x", hindsight: "hindsight_only" }).success,
    "gc_recall accepts the daemon's fourth mode",
  );
  assert.ok(
    !recall.inputSchema.safeParse({ query: "x", hindsight: "sometimes" }).success,
    "an unknown mode is still rejected",
  );

  const hindsight = server._registeredTools?.gc_hindsight;
  assert.ok(hindsight, "gc_hindsight is registered");
  for (const spelling of [200, "200", "none", "infinity", "infinite"]) {
    const parsed = hindsight.inputSchema.safeParse({ action: "recall", query: "x", timeout: spelling });
    assert.ok(parsed.success, `gc_hindsight accepts timeout ${JSON.stringify(spelling)}`);
  }
  assert.equal(
    hindsight.inputSchema.safeParse({ action: "recall", timeout: "200" }).data.timeout,
    200,
    "a string of digits is the number",
  );
  for (const bad of [0, -1, "soon", ""]) {
    assert.ok(
      !hindsight.inputSchema.safeParse({ action: "recall", timeout: bad }).success,
      `gc_hindsight rejects timeout ${JSON.stringify(bad)}`,
    );
  }

  // ── what reaches the daemon, and how long the shim waits ──────────────────
  const call = (name, args) =>
    callToolHandler({ method: "tools/call", params: { name, arguments: args } }, {});
  const last = () => seen.at(-1);

  await call("gc_recall", { query: "x", hindsight: "hindsight_only" });
  assert.equal(last().path, "/gc/recall");
  assert.deepEqual(last().body, { query: "x", hindsight: "hindsight_only" });

  await call("gc_hindsight", { action: "recall", query: "x" });
  assert.equal(last().path, "/gc/hindsight");
  assert.deepEqual(last().body, { action: "recall", query: "x" });
  assert.equal(last().deadlineMs, 15_000, "recall keeps the 15 s default");

  await call("gc_hindsight", { action: "reflect", query: "x" });
  assert.deepEqual(last().body, { action: "reflect", query: "x" });
  assert.equal(last().deadlineMs, 300_000, "a reflect with no timeout waits 300 s");

  for (const [spelling, seconds] of [
    [200, 200],
    ["60", 60],
  ]) {
    await call("gc_hindsight", { action: "reflect", query: "x", timeout: spelling });
    assert.deepEqual(last().body, { action: "reflect", query: "x" }, "the timeout is not forwarded");
    assert.equal(last().deadlineMs, seconds * 1000, `timeout ${JSON.stringify(spelling)} is honoured`);
  }

  for (const spelling of ["none", "infinity", "infinite"]) {
    await call("gc_hindsight", { action: "recall", query: "x", timeout: spelling });
    assert.deepEqual(last().body, { action: "recall", query: "x" }, "the timeout is not forwarded");
    assert.equal(last().deadlineMs, undefined, `timeout "${spelling}" carries no client deadline`);
  }

  process.stdout.write(
    "Verified gc_recall takes hindsight_only and gc_hindsight a timeout (reflect 300 s by default).\n",
  );
} finally {
  McpServer.prototype.connect = originalConnect;
  Server.prototype.setRequestHandler = originalSetRequestHandler;
  globalThis.fetch = originalFetch;
  AbortSignal.timeout = originalTimeout;
}
