import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { notice } from "../bin/board-watch.mjs";
import { health, inbox, readDelivery } from "../lib/delivery.mjs";
import { writeJson } from "../lib/project.mjs";
import { currentWork, needsHelp } from "../lib/status.mjs";
import { batchText } from "../lib/text.mjs";
import { fixture, watchProcess } from "./fixture.mjs";
import { ok } from "./helpers.mjs";

function drain(f, root) {
  const batch = f.board(root, "catchup");
  if (batch.batchId) f.board(root, "ack", batch.batchId);
  return batch;
}

for (const deferred of [true, false]) test("facilitator wakes once on " +
  (deferred ? "approval after early joins" : "last listener after approval"), async (t) => {
  const f = await fixture({ args: deferred ? ["--defer-brief"] : ["--objective", "Compare designs"] });
  const c = f.round;
  const streams = [];
  t.after(async () => { for (const s of streams) await s.stop(); f.cleanup(); });
  const listen = async (name, args = ["listen"]) => {
    const child = watchProcess(f.start(c.roots[name], args));
    streams.push(child);
    await child.wait(() => health(inbox(c, name)).status === "listening");
    return child;
  };
  for (const root of Object.values(c.roots)) {
    f.board(root, "check");
    drain(f, root);
  }
  const box = inbox(c, c.facilitator);
  const before = readDelivery(box);
  const waiting = await listen(c.facilitator, ["wait", "--max-wait", "15s"]);
  await listen("ada");
  if (deferred) await listen("bo");
  assert.equal(waiting.stdout, "");
  assert.equal(f.raw(f.root, ["advance", "position", "early"]).status, 1);
  if (deferred) ok(f.raw(f.root, ["brief", "-"], { input: "Compare designs." }));
  else await listen("bo");
  await waiting.wait((s) => s.done);
  assert.equal(await waiting.closed, 0, waiting.detail());
  const event = JSON.parse(waiting.stdout);
  assert.deepEqual(event.items.map((i) => i.type), ["council.ready"]);
  assert.equal(event.items[0].kind, "readiness");
  assert.match(event.restartCommand, /board wait/);
  assert.doesNotMatch(notice(event, true) + batchText(event, true), /undefined|null|cursor |#\d/);
  assert.match(notice(event, true), /council.ready/);
  const saved = readDelivery(box);
  if (!deferred) assert.equal(saved.cursor, before.cursor);
  assert.deepEqual(saved.emitted, before.emitted);
  assert.equal(saved.pending.length, 1);
  const replay = f.board(f.root, "catchup");
  assert.equal(replay.replayed, true);
  assert.equal(replay.batchId, event.batchId);
  const receipt = f.board(f.root, "ack", event.batchId);
  assert.deepEqual(receipt.ids, []);
  assert.deepEqual(receipt.cursors, []);
  f.board(c.roots.bo, "check");
  assert.equal(f.board(f.root, "catchup").status, "caught-up");
  assert.deepEqual(f.board(f.root, "status", "--json").readiness.gaps, [{ name: c.facilitator, status: "not_listening" }]);
  const attached = await listen(c.facilitator);
  const status = f.board(f.root, "status", "--json");
  assert.doesNotMatch(attached.stdout, /council.ready/);
  assert.equal(status.phase, "kickoff");
  assert.equal(status.due, undefined);
  assert.equal(status.readiness.ready, true);
  for (const name of c.seats) {
    assert.ok(!readDelivery(inbox(c, name)).pending.some((b) => b.items.some((i) => i.kind === "readiness")));
  }
});

test("a working member remains distinct from a live listener and from a genuinely overdue batch", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const { ada } = f.round.roots;
  const box = inbox(f.round, "ada");
  f.board(ada, "check");
  drain(f, ada);
  f.board(f.root, "advance", "position", "Start", "--allow-missing");
  const batch = f.board(ada, "wait", "--max-wait", "5s");
  const state = readDelivery(box);
  const move = (ms) => {
    state.pending.find((item) => item.batchId === batch.batchId).emittedAt = new Date(Date.now() - ms).toISOString();
    writeJson(box.file, state);
    return f.board(f.root, "status", "--json");
  };
  const view = move(65000);
  const seat = view.seats.find((s) => s.name === "ada");
  assert.equal(seat.state, "working");
  assert.equal(seat.work.phase, "position");
  assert.equal(seat.listener.status, "not_listening");
  assert.equal(seat.recovery, undefined);
  assert.ok(view.readiness.gaps.some((g) => g.name === "ada"));
  assert.equal(needsHelp(view), undefined);
  assert.match(ok(f.cli(["status"])).stdout, /working · received position .*listener paused/);
  assert.equal(currentWork({ ...view, phase: "evaluation" }, seat), null);
  assert.equal(currentWork({ ...view, overdue: true }, seat), null);
  assert.equal(currentWork(view, { ...seat, oldestRequest: { id: "urgent" } }), null);
  assert.equal(f.board(ada, "wait").batchId, batch.batchId);
  assert.equal(needsHelp(move(190000)).state, "batch_pending");
});

test("a current Swarm claim shows work without concealing claim issues, expiry or offline state", async (t) => {
  const f = await fixture({ mode: "swarm", members: "boss,ada" });
  t.after(f.cleanup);
  const { boss, ada } = f.round.roots;
  f.board(ada, "check");
  const taskId = f.board(boss, "assign", "ada", "Work here").task.id;
  f.board(ada, "claim", taskId);
  const view = f.board(f.root, "status", "--json");
  const seat = view.seats.find((s) => s.name === "ada");
  assert.equal(seat.state, "working");
  assert.equal(seat.work.taskId, taskId);
  assert.equal(seat.listener.active, false);
  assert.equal(currentWork({ ...view, board: { online: false } }, seat), null);
  assert.equal(currentWork({ ...view, observedAt: view.tasks[0].claim.until }, seat), null);
  view.tasks[0].claimIssue = true;
  assert.equal(currentWork(view, seat), null);
  assert.equal(fs.existsSync(inbox(f.round, "ada").lease), false);
});
