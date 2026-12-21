import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { it } from "node:test";
import { alive, locked, operation, owner, readRecord } from "../lib/state.mjs";
import { KIT, workspace } from "./helpers.mjs";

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

it("keeps a live lock across process locales and time zones", t => {
  const ws = workspace();
  t.after(() => ws.cleanup());
  const dir = ws.dir();
  const probe = `
    import assert from "node:assert/strict";
    import { locked, alive } from "./lib/state.mjs";
    assert.ok(alive(JSON.parse(process.argv[2])));
    assert.throws(() => locked(process.argv[1], "busy", () => {}, 0), /busy/);
  `;
  locked(dir, "busy", () => {
    for (const TZ of ["UTC", "Pacific/Honolulu"]) {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", probe, dir, JSON.stringify(owner())],
        { cwd: KIT, env: { ...process.env, TZ, LC_ALL: "en_GB.UTF-8" }, encoding: "utf8" });
      assert.equal(child.status, 0, child.stderr);
    }
  });
});
