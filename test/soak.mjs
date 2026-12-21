// V02. Opt in with node test/soak.mjs. A seconds argument selects a short
// rehearsal. This uses a disposable local Board, not an agent subscription.
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { ownServer } from "../lib/board-server.mjs";
import { health, inbox, readDelivery } from "../lib/delivery.mjs";
import { readRecord } from "../lib/state.mjs";
import { fixture, watchProcess } from "./fixture.mjs";
import { freePort, ok, stop } from "./helpers.mjs";

const seconds = Number(process.argv[2] ?? 21600);
assert.ok(Number.isFinite(seconds) && seconds >= 30);
const f = await fixture();
const cfg = f.round;
const root = cfg.roots.ada;
const box = inbox(cfg, "ada");
const log = (event, fields = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...fields }));
const stream = watchProcess(f.start(root, ["listen"]));
const deliveries = new Map();
let start;
try {
  await stream.wait(() => health(box).status === "listening" && readDelivery(box).pending[0]?.emittedAt);
  const pid = readRecord(box.lease).pid;
  start = Date.now();
  log("start", { pid, seconds, node: process.version, kit: f.project.rounds.r1.kit, os: process.platform, arch: process.arch });
  function consume(batch) {
    assert.ok(batch.emittedAt);
    assert.equal(deliveries.has(batch.batchId), false, "repeated effect");
    const result = f.board(root, "ack", batch.batchId);
    assert.equal(result.batchId, batch.batchId);
    deliveries.set(batch.batchId, batch.items.map((i) => i.eventCursor));
    log("ack", { batch: batch.batchId, cursors: result.cursors, ids: result.ids });
  }
  for (const batch of readDelivery(box).pending) consume(batch);
  const send = async (index) => {
    const text = "Check " + index;
    const message = f.board(f.root, "post", "--to", "ada", text).threadId;
    const batch = await stream.wait(() => readDelivery(box).pending.find((b) => b.emittedAt && b.items.some((i) => i.messageId === message)), 30000);
    await stream.wait(() => stream.stdout.includes(batch.batchId));
    consume(batch);
  };
  await send("initial");
  const restartAt = start + seconds * 500;
  const end = start + seconds * 1000;
  let restarted = false;
  let check = 0;
  let checkAt = start + 600000;
  while (Date.now() < end) {
    await pause(Math.min(30000, Math.max(1, Math.min(end, checkAt, restarted ? Infinity : restartAt) - Date.now())));
    assert.equal(stream.done, false, stream.detail());
    assert.equal(readRecord(box.lease)?.pid, pid);
    assert.equal(health(box).status, "listening", stream.detail());
    if (!restarted && Date.now() >= restartAt) {
      const previous = ownServer(f.root);
      assert.ok(previous?.pid);
      log("stopping disposable Board", previous);
      stop(previous.pid);
      await stream.wait(() => stream.stderr.includes("Lost contact") && health(box).status === "stale", 30000);
      log("outage confirmed");
      await pause(1000);
      const before = Date.now();
      ok(f.cli(["resume", "--port", String(await freePort())]), "restart");
      await stream.wait(() => stream.stderr.includes("reconnected") && health(box).status === "listening", 30000);
      const elapsedMs = Date.now() - before;
      assert.ok(elapsedMs < 30000, "reconnect exceeded 30 seconds including Board startup");
      log("reconnected", { elapsedMs, port: f.project.port });
      await send("reconnected");
      restarted = true;
    }
    if (Date.now() >= checkAt) {
      await send(++check);
      checkAt += 600000;
    }
  }
  assert.ok(restarted);
  await send("final");
  assert.equal(readDelivery(box).pending.length, 0);
  assert.equal(health(box).status, "listening");
  assert.equal(stream.stdout.trim().split("\n").length, deliveries.size);
  for (const id of deliveries.keys()) assert.equal(stream.stdout.split("\n").filter((line) => line.includes(id)).length, 1);
  await stream.stop();
  assert.equal(f.board(root, "catchup").status, "caught-up");
  log("pass", { elapsedMs: Date.now() - start, deliveredOnce: deliveries.size, diagnostics: stream.stderr });
} finally {
  await stream.stop();
  f.cleanup();
}
