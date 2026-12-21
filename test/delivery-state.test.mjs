import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { fixture } from "./fixture.mjs";
import { readJson, writeJson } from "../lib/project.mjs";
import { acquire, acknowledge, checkpoint, dispatch, EXPIRY, PROCESSING_MS, health, heartbeat, inbox, readDelivery, release } from "../lib/delivery.mjs";

async function boxes(t) {
  const f = await fixture({ prepare: false });
  t.after(f.cleanup);
  const cfg = { layout: 2, project: "sample", round: "r2", mode: "council", roots: { ada: f.root, bo: f.base }, openingCursor: "5" };
  return [inbox(cfg, "ada"), inbox(cfg, "bo")];
}
const page = (n) => ({ cursor: String(n), items: [{ messageId: String(n), sender: "bo", eventCursor: String(n) }] });

test("a stale or PID-reused owner cannot print, checkpoint, refresh or release a live successor", async (t) => {
  const [box] = await boxes(t);
  const a = acquire(box, "listen", "test");
  assert.throws(() => acquire(box, "wait", "test"), /already has/);
  const b = acquire(box, "wait", "test", { now: Date.now() + EXPIRY + 1 });
  assert.throws(() => checkpoint(box, a.token, page(6)), /Lost/);
  assert.throws(() => heartbeat(box, a.token), /Lost/);
  assert.throws(() => dispatch(box, a.token, null, () => assert.fail()), /Lost/);
  release(box, a.token);
  assert.equal(readJson(box.lease).token, b.token);
  writeJson(box.lease, { ...b, started: "different", heartbeat: new Date().toISOString() });
  const c = acquire(box, "chunk", "test");
  heartbeat(box, c.token, true);
  assert.equal(health(box).status, "listening");
  heartbeat(box, c.token, false);
  assert.equal(health(box).status, "stale");
  assert.throws(() => acquire(box, "wait", "test"), /already has/);
  release(box, c.token);
  assert.equal(health(box).status, "not_listening");
});

test("an interrupted write leaves the same batch, while a concurrent ack affects just its own batch", async (t) => {
  const [box, other] = await boxes(t);
  const { token } = acquire(box, "listen", "test");
  assert.equal(checkpoint(box, token, page(6), { closed: () => true }), null);
  assert.equal(fs.existsSync(box.file), false);
  const one = checkpoint(box, token, page(6)).pending[0];
  assert.throws(() => dispatch(box, token, one.batchId, () => { throw Error("pipe"); }), /pipe/);
  assert.deepEqual(readDelivery(box).emitted, {});
  assert.equal(checkpoint(box, token, page(6)).pending.length, 1);
  assert.throws(() => checkpoint(box, token, page(5)), /regressed/);
  release(box, token);
  const b = acquire(box, "chunk", "test");
  dispatch(box, b.token, one.batchId, (saved) => assert.deepEqual(saved, one));
  const two = checkpoint(box, b.token, page(8)).pending[1];
  assert.throws(() => acknowledge(other, one.batchId), /Unknown batch/);
  const ack = acknowledge(box, two.batchId);
  assert.equal(dispatch(box, b.token, two.batchId, () => assert.fail()), false);
  checkpoint(box, b.token, { cursor: "9", items: [] });
  assert.deepEqual(acknowledge(box, two.batchId), ack);
  assert.deepEqual(readDelivery(box).pending.map((batch) => batch.batchId), [one.batchId]);
  assert.deepEqual(Object.keys(readDelivery(box).emitted), ["6"]);
  acknowledge(box, one.batchId);
  assert.deepEqual(readDelivery(box).pending, []);
  release(box, b.token);
});

test("processing bridges one-shot delivery and reattachment for a bounded interval", async (t) => {
  const [box] = await boxes(t);
  const { token } = acquire(box, "wait", "agy");
  const batch = checkpoint(box, token, page(6)).pending[0];
  dispatch(box, token, batch.batchId, () => {});
  release(box, token);
  const sent = Date.parse(readDelivery(box).pending[0].emittedAt);
  assert.equal(health(box, sent + 20000).status, "processing");
  assert.equal(health(box).active, false);
  const next = acquire(box, "chunk", "codex");
  dispatch(box, next.token, batch.batchId, () => {});
  release(box, next.token);
  assert.equal(health(box, sent + PROCESSING_MS).status, "not_listening");
  const ack = acknowledge(box, batch.batchId);
  assert.equal(health(box).status, "processing");
  assert.equal(health(box).pending, 0);
  assert.equal(health(box, Date.parse(ack.at) + PROCESSING_MS).status, "not_listening");
  const stream = acquire(box, "listen", "claude");
  const [more] = checkpoint(box, stream.token, page(7)).pending;
  dispatch(box, stream.token, more.batchId, () => {});
  release(box, stream.token);
  assert.equal(health(box).status, "not_listening");
});
