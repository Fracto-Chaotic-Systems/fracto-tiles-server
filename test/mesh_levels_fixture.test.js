import test from "node:test";
import assert from "node:assert/strict";
import { launch_service_fixture } from "@fracto/sdk/testing/ServiceFixture.js";

test("level-policy fixture retains production WAL/FULL durability across reopen", async t => {
  const fixture = await launch_service_fixture(new URL("./mesh_levels_fixture.mjs", import.meta.url), {}, t);
  const expected = { journal_mode: "wal", synchronous: 2, busy_timeout: 5000 };
  assert.deepEqual(await fixture.request("storage", { id: "A" }), expected);
  const before = await fixture.request("read", { id: "A" });
  const after = await fixture.request("reopen", { id: "A" });
  assert.equal(after.id, before.id);
  assert.notEqual(after.boot_id, before.boot_id);
  assert.deepEqual(await fixture.request("storage", { id: "A" }), expected);
});
