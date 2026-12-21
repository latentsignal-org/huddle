// V04. Live Swarm wake-ups with periodic scans disabled, including a real
// minimum-length Board lease and an intervening restart.
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { ownServer } from "../lib/board-server.mjs";
import { health, inbox, readDelivery } from "../lib/delivery.mjs";
import { fixture, watchProcess } from "./fixture.mjs";
import { freePort, ok, stop } from "./helpers.mjs";

const f = await fixture({ mode: "swarm", members: "boss,ada,bo" });
const cfg = f.round;
const { boss, ada, bo } = cfg.roots;
const box = inbox(cfg, "bo");
const start = () => watchProcess(f.start(bo, ["listen"]));
const b = f.board;
let stream;
try {
  const first = b(boss, "assign", "ada", "Build").task.id;
  const waiting = b(boss, "assign", "bo", "--needs", first, "Waiting").task.id;
  const task = b(boss, "assign", "bo", "--needs", first, "Review").task.id;
  b(ada, "claim", first);
  const opening = b(bo, "catchup");
  assert.deepEqual(opening.readyTasks, []);
  b(bo, "ack", opening.batchId);
  stream = start();
  await stream.wait(() => health(box).status === "listening");
  await pause(800);
  async function expectReady(reason, action, id = task) {
    const before = Date.now();
    action();
    const batch = await stream.wait(() => readDelivery(box).pending.find((batch) =>
      batch.emittedAt && batch.items.some((item) => item.readyKey && item.taskId === id)), 10000);
    const elapsedMs = Date.now() - before;
    const found = batch.items.filter((i) => i.taskId === id);
    assert.equal(found.length, 1);
    assert.equal(found[0].assignee, "bo");
    assert.equal(found[0].state, "ready");
    console.log(JSON.stringify({ reason, id, type: found[0].type, cursor: found[0].eventCursor, elapsedMs, batch: batch.batchId }));
    b(bo, "ack", batch.batchId);
    assert.ok(elapsedMs < 2000, reason + " exceeded 2 seconds");
  }
  await expectReady("dependency removed", () => f.vb("boss", "tasks", "needs", waiting, "--none"), waiting);
  b(bo, "claim", waiting);
  b(bo, "complete", waiting);
  await expectReady("cross-queue dependency", () => b(ada, "complete", first));
  b(bo, "claim", task);
  await expectReady("release", () => b(bo, "release", task));
  b(bo, "claim", task);
  f.vb("bo", "tasks", "fail", task, "Need retry");
  await expectReady("reopen", () => f.vb("boss", "tasks", "reopen", task));
  b(bo, "claim", task);
  const blocked = b(bo, "block", task, "Proceed?", "--kind", "awaiting_approval");
  b(boss, "reply", blocked.question, "--answer", "Yes");
  await stream.wait(() => readDelivery(box).pending.some((batch) => batch.emittedAt && batch.items.some((i) => i.threadId === blocked.question)));
  assert.ok(!readDelivery(box).pending.some((batch) => batch.items.some((i) => i.readyKey)));
  for (const batch of readDelivery(box).pending) b(bo, "ack", batch.batchId);
  await expectReady("unblock", () => b(boss, "unblock", task));
  b(boss, "reassign", task, "ada");
  await expectReady("reassignment", () => b(boss, "reassign", task, "bo"));
  const claimed = f.vb("bo", "tasks", "claim", task, "--lease", "30s");
  const deadline = Date.parse(claimed.claim.until);
  await stream.wait(() => readDelivery(box).deadlines[task] === deadline);
  stop(ownServer(f.root).pid);
  await stream.wait(() => health(box).status === "stale");
  ok(f.cli(["resume", "--port", String(await freePort())]));
  await stream.wait(() => health(box).status === "listening");
  await pause(Math.max(0, deadline - Date.now() - 100));
  await expectReady("lease expiry after restart", () => {});
  b(bo, "claim", task);
  b(bo, "complete", task);
  const changes = b(boss, "catchup").items.filter((i) => i.kind === "task").map((i) => i.type);
  for (const event of ["task.blocked", "task.failed", "task.completed"]) assert.ok(changes.includes(event), event);
  assert.ok(!changes.includes("task.assigned"), "lead must not receive its own reassignment");
  await pause(500);
  assert.deepEqual(readDelivery(box).pending, []);
  console.log("PASS V04 · no safety scan");
} finally {
  await stream?.stop();
  f.cleanup();
}
