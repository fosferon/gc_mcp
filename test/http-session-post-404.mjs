// A POST that names a session this process does not know answers 404, so a
// client whose session died with a restart starts a new one (Streamable HTTP,
// session-based revisions). A POST that carries no id at all keeps its 400,
// and `initialize` without an id still opens a session.
//
// The 404 is checked for an id that was never issued and for a real one after
// the client terminated that session with DELETE.
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";

import { startDaemon } from "./reload-harness.mjs";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });

const port = await freePort();
const daemon = await startDaemon(() => ({ status: 200, body: { ok: true } }));

Object.assign(process.env, {
  GC_DAEMON_URL: daemon.url,
  GC_MCP_TRANSPORT: "streamable-http",
  GC_MCP_HOST: "127.0.0.1",
  GC_MCP_PORT: String(port),
  GC_MCP_PATH: "/mcp",
  GC_MCP_RELOAD: "0",
});

const url = `http://127.0.0.1:${port}/mcp`;

const headers = (sessionId) => ({
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  ...(sessionId ? { "Mcp-Session-Id": sessionId } : {}),
});

const post = (message, sessionId) =>
  fetch(url, {
    method: "POST",
    headers: headers(sessionId),
    body: JSON.stringify(message),
  });

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "gc-http-session-test", version: "1.0.0" },
  },
};
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const listTools = { jsonrpc: "2.0", id: 2, method: "tools/list" };

/** Drains a response, so the connection is free for the next request. */
const drain = (response) => response.text();

/** The message of the JSON-RPC error a non-2xx answer carries. */
async function errorOf(response) {
  assert.match(
    response.headers.get("content-type") ?? "",
    /application\/json/,
  );
  const body = await drain(response).then(JSON.parse);
  assert.equal(body.jsonrpc, "2.0");
  return body.error?.message;
}

let exitCode = 1;
try {
  const mod = await import("../dist/index.js");
  await mod.__reloadNow();

  for (let i = 0; i < 100; i += 1) {
    try {
      await drain(await post(listTools));
      break;
    } catch {
      await sleep(25);
    }
  }

  // An id this process never issued, on a request and on an initialize.
  for (const message of [listTools, initialize]) {
    const stale = await post(message, "not-a-session-this-process-issued");
    assert.equal(stale.status, 404);
    assert.equal(await errorOf(stale), "Unknown MCP session ID");
  }

  // No id at all: 400 for anything but initialize.
  const missing = await post(listTools);
  assert.equal(missing.status, 400);
  assert.equal(await errorOf(missing), "Bad Request: Missing MCP session ID");

  // initialize without an id opens a session, which then serves requests.
  const opened = await post(initialize);
  assert.equal(opened.status, 200);
  const sessionId = opened.headers.get("mcp-session-id");
  assert.ok(sessionId, "initialize answers with a session id");
  await drain(opened);
  assert.equal((await post(initialized, sessionId)).status, 202);
  const listed = await post(listTools, sessionId);
  assert.equal(listed.status, 200);
  await drain(listed);

  // The client terminates the session: its id is unknown from then on.
  const deleted = await fetch(url, {
    method: "DELETE",
    headers: headers(sessionId),
  });
  assert.equal(deleted.status, 200);
  await drain(deleted);

  const terminated = await post(listTools, sessionId);
  assert.equal(terminated.status, 404);
  assert.equal(await errorOf(terminated), "Unknown MCP session ID");

  // The GET / DELETE branch, which this fix brings the POST branch in line with.
  const got = await fetch(url, { method: "GET", headers: headers(sessionId) });
  assert.equal(got.status, 404);
  assert.equal(await errorOf(got), "Unknown MCP session ID");

  process.stdout.write(
    "Verified a POST with an unknown session id answers 404 and one without an id 400.\n",
  );
  exitCode = 0;
} catch (error) {
  console.error(error);
} finally {
  await daemon.close();
  // The HTTP listener keeps the process alive; end the test explicitly.
  process.exit(exitCode);
}
