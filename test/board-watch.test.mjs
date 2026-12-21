// Presentation, closure and round checks around the one SDK feed. The
// pagination, burst and parent-loss cases live in listener.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { acquire, checkpoint, dispatch, health, inbox, readDelivery, release } from "../lib/delivery.mjs";
import { routePage } from "../lib/feed.mjs";
import { ownServer } from "../lib/board-server.mjs";
import { boardUrl, writeJson } from "../lib/project.mjs";
import { fixture, watchProcess } from "./fixture.mjs";
import { freePort, ok, stop } from "./helpers.mjs";

function drain(f, root) {
  const result = f.board(root, "catchup");
  if (result.batchId) f.board(root, "ack", result.batchId);
  return result;
}

test("ignore self and peer chatter, route intermediate mentions and thread replies, and re-arm quiet chunks", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const { ada, bo } = f.round.roots;
  drain(f, ada);
  const topic = f.board(ada, "post", "Mine").threadId;
  const peer = f.board(bo, "post", "Peer topic").threadId;
  f.board(bo, "reply", peer, "First noise");
  const quiet = f.raw(ada, ["chunk", "--chunk", "220ms"]);
  assert.equal(quiet.status, 2, quiet.stderr + quiet.stdout);
  assert.equal(JSON.parse(quiet.stdout).status, "rearm");
  f.board(bo, "reply", peer, "Question for @ada");
  f.board(bo, "reply", peer, "Later noise");
  f.board(bo, "reply", topic, "Your thread");
  f.board(f.root, "reply", peer, "Leader update");
  assert.deepEqual(drain(f, ada).events.map((e) => e.text), ["Question for @ada", "Your thread", "Leader update"]);
  assert.equal(drain(f, ada).status, "caught-up");
  const child = watchProcess(f.start(ada, ["wait", "--max-wait", "20s"]));
  try {
    await child.wait(() => health(inbox(f.round, "ada")).status === "listening");
    await pause(500);
    assert.equal(child.stdout, "");
    f.board(bo, "reply", topic, "Another reply");
    await child.wait((s) => s.done);
    assert.equal(await child.closed, 0, child.detail());
    assert.equal(JSON.parse(child.stdout).restartCommand, ".board/council/r1/board wait --max-wait 20000ms");
    assert.equal(health(inbox(f.round, "ada")).status, "processing");
    assert.deepEqual(JSON.parse(child.stdout).events.map((e) => e.text), ["Another reply"]);
  } finally { await child.stop(); }
});

test("a response racing closure can neither advance the cursor nor print a stale notification", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const box = inbox(f.round, "ada");
  const lease = acquire(box, "chunk", "unknown");
  const cursor = String(Number(box.start) + 1);
  const page = { cursor, items: [{ eventCursor: cursor, text: "arriving" }] };
  try {
    let count = 0;
    assert.equal(checkpoint(box, lease.token, page, { closed: () => ++count > 1 }), null);
    assert.equal(readDelivery(box).cursor, box.start);
    assert.equal(fs.existsSync(box.file), false);
    const [batch] = checkpoint(box, lease.token, page).pending;
    assert.equal(dispatch(box, lease.token, batch.batchId, () => assert.fail("late output"), () => true), false);
    assert.deepEqual(readDelivery(box).pending, [batch]);
  } finally { release(box, lease.token); }
});

test("cursor regression fails closed and leaves the verified checkpoint recoverable", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const { ada } = f.round.roots;
  drain(f, ada);
  const box = inbox(f.round, "ada");
  const saved = readDelivery(box);
  const bytes = fs.readFileSync(box.file);
  await assert.rejects(routePage(f.round, "ada", {}, { cursor: "0", events: [] }, saved), /regressed/);
  assert.deepEqual(fs.readFileSync(box.file), bytes);
  const wrong = { ...saved, scope: "another project" };
  writeJson(box.file, wrong);
  assert.match(f.raw(ada, ["catchup"]).stderr, /Invalid delivery checkpoint/);
  assert.deepEqual(JSON.parse(fs.readFileSync(box.file)), wrong);
  fs.writeFileSync(box.file, bytes);
  assert.equal(drain(f, ada).status, "caught-up");
});

test("a real dependency completion wakes only the assigned worker across queues", async (t) => {
  const f = await fixture({ mode: "swarm", members: "boss,ada,bo" });
  t.after(f.cleanup);
  const { boss, ada, bo } = f.round.roots;
  const first = f.board(boss, "assign", "bo", "Implement").task.id;
  const second = f.board(boss, "assign", "ada", "--needs", first, "Review").task.id;
  f.board(bo, "claim", first);
  assert.deepEqual(drain(f, ada).readyTasks, []);
  const waiting = watchProcess(f.start(ada, ["wait", "--max-wait", "15s"]));
  try {
    await waiting.wait(() => health(inbox(f.round, "ada")).status === "listening");
    assert.equal(waiting.stdout, "");
    f.board(bo, "complete", first, "Done");
    await waiting.wait((s) => s.done);
    assert.equal(await waiting.closed, 0, waiting.detail());
    const batch = JSON.parse(waiting.stdout);
    assert.deepEqual(batch.readyTasks.map((e) => e.taskId), [second]);
    assert.deepEqual(drain(f, bo).readyTasks, []);
  } finally { await waiting.stop(); }
});

test("a foreign Board cannot accept a listener, take a cursor or receive a launch check-in", async (t) => {
  const a = await fixture();
  t.after(a.cleanup);
  const b = await fixture();
  t.after(b.cleanup);
  const saved = a.project;
  const { ada } = a.round.roots;
  const box = inbox(a.round, "ada");
  const file = path.join(a.root, ".board/project.json");
  writeJson(file, { ...saved, url: boardUrl(b.project.port), port: b.project.port });
  try {
    const result = a.raw(ada, ["catchup"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cannot tell|does not recognize|ownership mismatch/);
    assert.equal(fs.existsSync(box.file), false);
    assert.equal(fs.existsSync(box.lease), false);
    assert.ok(JSON.parse(ok(a.cli(["launch", "--json"])).stdout).seats.every((s) => s.blocked));
    assert.equal(fs.existsSync(path.join(box.home, "_session.json")), false);
  } finally { writeJson(file, saved); }
});

test("a listener survives an outage and follows this project's new loopback port", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const { ada } = f.round.roots;
  const box = inbox(f.round, "ada");
  drain(f, ada);
  const stream = watchProcess(f.start(ada, ["listen"]));
  try {
    await stream.wait(() => health(box).status === "listening");
    stop(ownServer(f.root).pid);
    await stream.wait(() => health(box).status === "stale", 30000);
    assert.match(f.raw(ada, ["catchup"]).stderr, /already has a listener/);
    ok(f.cli(["resume", "--port", String(await freePort())]));
    await stream.wait(() => health(box).status === "listening" && stream.stderr.includes("reconnected"), 30000);
    const msg = f.board(f.root, "post", "After restart").threadId;
    await stream.wait(() => readDelivery(box).emitted[msg]);
    const batch = readDelivery(box).pending[0];
    f.board(ada, "ack", batch.batchId);
    await stream.stop();
    assert.equal(drain(f, ada).status, "caught-up");
  } finally { await stream.stop(); }
});

test("seal receipts reach only the facilitator and an advance wakes a waiting member", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const cfg = f.round;
  const { ada, bo } = cfg.roots;
  f.board(f.root, "advance", "position", "Start", "--allow-missing");
  for (const root of [f.root, ada, bo]) drain(f, root);
  const seal = (seat) => {
    const file = path.join(cfg.roots[seat], ".board/council/r1/private/position.md");
    fs.writeFileSync(file, "## Recommendation\n" + seat + "\n## Evidence\nObserved\n## Counterexample\nEdge case\n## Reopen\nNew data");
    return f.board(cfg.roots[seat], "seal", "position", file);
  };
  seal("ada");
  assert.equal(f.raw(f.root, ["advance", "evaluation", "Proceed"]).status, 1);
  assert.equal(drain(f, bo).status, "caught-up");
  seal("bo");
  const receipts = f.board(f.root, "status", "--json").receipts;
  assert.deepEqual(Object.keys(receipts).sort(), cfg.seats);
  const log = drain(f, f.root).items.filter((item) => item.channel === cfg.log);
  assert.deepEqual(log.map((item) => item.sender).sort(), cfg.seats);
  assert.equal(drain(f, ada).status, "caught-up");
  const waiting = watchProcess(f.start(ada, ["chunk", "--chunk", "15s"]));
  try {
    await waiting.wait(() => health(inbox(cfg, "ada")).status === "listening");
    f.board(f.root, "advance", "evaluation", "Proceed");
    await waiting.wait((s) => s.done);
    assert.equal(await waiting.closed, 0, waiting.detail());
    const out = JSON.parse(waiting.stdout);
    assert.deepEqual(out.events.map((e) => e.text), ["evaluation · Proceed"]);
    assert.deepEqual(drain(f, ada).items, out.items, "the notice is pending until acknowledged");
  } finally { await waiting.stop(); }
});
