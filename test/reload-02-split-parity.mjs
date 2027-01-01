// GC-7182 test 2: the split registers the same 65 tools with exactly the same
// tools/list output as the snapshot of this build. The snapshot was regenerated on 2026-12-29 for
// Zod v4 (the fixture of master 4496e1d was drawn by Zod v3): 33 records declare `propertyNames`, three
// any-arrays declare `items: {}`, gc_work.limit its integer maximum, and the three nested plain objects
// no longer advertise `additionalProperties: false` (they strip unknown keys, as before).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { loadEntry, wire } from "./reload-harness.mjs";

const snapshot = JSON.parse(
  readFileSync(new URL("./fixtures/tools-list-zod4-20261229.json", import.meta.url), "utf8"),
);

const { listTools } = await loadEntry({ GC_MCP_RELOAD: "0" });
const result = await listTools();

assert.equal(result.tools.length, 65);
assert.deepEqual(wire(result), snapshot, "tools/list output drifted from its snapshot");

process.stdout.write(`Verified split parity for ${result.tools.length} tools.\n`);
