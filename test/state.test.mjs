import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { alive, locked, operation, owner, readRecord } from "../lib/state.mjs";
import { workspace } from "./helpers.mjs";

it("recovers interrupted operations, distinguishes intentional repeats and refuses changed retries", t => {
  const ws = workspace();
  t.after(() => ws.cleanup());
  const dir = ws.dir();
  const sent = new Set();
  const post = key => { sent.add(key); return { id: sent.size }; };
  const drop = key => { post(key); throw Error("lost response"); };
  assert.throws(() => operation(dir, "request", "payload", drop), /lost response/);
  assert.deepEqual(operation(dir, "request", "payload", post), { id: 1 });
  assert.deepEqual(operation(dir, "request", "payload", post), { id: 2 });
  assert.deepEqual(operation(dir, "request", "payload", post, "q1"), { id: 3 });
  assert.deepEqual(operation(dir, "request", "payload", drop, "q1"), { id: 3 });
  assert.throws(() => operation(dir, "request", "changed", post, "q1"), /different content/);
  assert.equal(sent.size, 3);
});

it("keeps local writers exclusive, releases on errors, and refuses corrupt state", t => {
  const ws = workspace();
  t.after(() => ws.cleanup());
  const dir = ws.dir();
  assert.throws(() => locked(dir, "cursor", () => locked(dir, "cursor", () => {}, 0)), /busy/);
  assert.equal(locked(dir, "cursor", () => 7), 7);
  assert.equal(alive(owner()), true);
  if (owner().started) assert.equal(alive({ ...owner(), started: "reused" }), false);
  const file = path.join(dir, "cursor.json");
  assert.equal(readRecord(file), null);
  fs.writeFileSync(file, "{");
  assert.throws(() => readRecord(file), /Preserve/);
});
