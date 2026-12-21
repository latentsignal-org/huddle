import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { health, inbox, readDelivery } from "../lib/delivery.mjs";
import { readRecord } from "../lib/state.mjs";
import { fixture, watchProcess } from "./fixture.mjs";

function received(f, cwd, ...args) {
  const batch = f.board(cwd, ...args);
  if (batch.batchId) f.board(cwd, "ack", batch.batchId);
  return batch;
}

test("a late join drains multiple pages, intermediate replies and filtered events without losing pending work", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const cfg = f.round;
  const { ada, bo } = cfg.roots;
  const box = inbox(cfg, "ada");
  f.sdk('const leader = api.as("facilitator"); const root = await leader.post(cfg.talk, "first");' +
    'for (let n=0;n<207;n++) await leader.reply(root.id, "part " + n);' +
    'await leader.post(cfg.log, "invisible to member");');
  const out = f.board(ada, "catchup");
  const parts = out.events.filter((row) => row.text.startsWith("part "));
  assert.equal(parts.length, 207);
  assert.equal(parts[0].threadId, parts.at(-1).threadId);
  assert.equal(parts.at(-1).text, "part 206");
  assert.ok(!out.events.some((e) => e.channel === cfg.log));
  assert.equal(new Set(out.items.map((i) => i.eventCursor)).size, out.items.length);
  assert.equal(out.replayed, false);
  assert.match(out.ackCommand, /^\.board\/council\/r1\/board ack b-/);
  f.board(ada, "read", parts[1].messageId);
  assert.equal(f.raw(bo, ["ack", out.batchId]).status, 1);
  const replay = f.board(ada, "wait");
  assert.equal(replay.batchId, out.batchId);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.items, out.items);
  const receipt = f.board(ada, "ack", out.batchId);
  assert.deepEqual(f.board(ada, "ack", out.batchId), receipt);
  const excluded = f.vb(null, "post", "user", "@facilitator urgent").message;
  const after = received(f, ada, "catchup");
  assert.equal(after.status, "caught-up");
  assert.ok(BigInt(after.cursors.feed) >= BigInt(excluded.id));
  assert.equal(readDelivery(box).emitted[excluded.id], undefined);
  const quiet = f.raw(ada, ["chunk", "--chunk", "350ms"]);
  assert.equal(quiet.status, 2, quiet.stderr);
  assert.equal(JSON.parse(quiet.stdout).status, "rearm");
  const timeout = f.raw(ada, ["wait", "--max-wait", "300ms"]);
  assert.equal(timeout.status, 1);
  assert.equal(JSON.parse(timeout.stdout).status, "timeout");
});

test("one stream owns output, batches fast posts, replays after SIGKILL and never consumes an acked effect", async (t) => {
  const f = await fixture();
  const { ada } = f.round.roots;
  const box = inbox(f.round, "ada");
  let stream;
  t.after(async () => { await stream?.stop(); f.cleanup(); });
  received(f, ada, "catchup");
  stream = watchProcess(f.start(ada, ["listen"]));
  await stream.wait(() => health(box).status === "listening");
  for (const action of ["listen", "wait", "chunk", "catchup"]) {
    const competing = f.raw(ada, [action], { timeout: 3000 });
    assert.equal(competing.status, 1, competing.stderr);
    assert.match(competing.stderr, /already has a listener/);
  }
  assert.equal(stream.stdout, "");
  f.sdk('const leader = api.as("facilitator"); for (let n=0;n<12;n++) await leader.post(cfg.talk, "burst " + n + "\\n\\u001b[31mred");');
  await stream.wait(() => readDelivery(box).pending.filter((b) => b.emittedAt).flatMap((b) => b.items).length === 12);
  const batches = readDelivery(box).pending;
  assert.ok(batches.length < 12);
  assert.equal(new Set(batches.flatMap((b) => b.items.map((i) => i.messageId))).size, 12);
  assert.doesNotMatch(stream.stdout, /\x1b/);
  assert.equal(stream.stdout.trim().split("\n").length, batches.length);
  const acked = batches.slice(1).reverse();
  for (const batch of acked) f.board(ada, "ack", batch.batchId);
  await stream.stop("SIGKILL");
  assert.equal(health(box).status, "stale");
  const replay = received(f, ada, "catchup");
  assert.equal(replay.replayed, true);
  assert.equal(replay.batchId, batches[0].batchId);
  assert.deepEqual(readDelivery(box).pending, []);
  assert.equal(f.board(ada, "catchup").status, "caught-up");
});

test("parent loss, broken output and closure stop delivery without starting a replacement", async (t) => {
  const f = await fixture({ mode: "swarm" });
  const cfg = f.round;
  const { bo, ada } = cfg.roots;
  const box = inbox(cfg, "bo");
  let stream;
  t.after(async () => { await stream?.stop(); f.cleanup(); });
  received(f, bo, "catchup");
  const parent = spawn(process.execPath, ["-e", 'const c = require("child_process").spawn(".board/board", ["listen"], {stdio:["ignore",1,2]}); c.unref(); process.stdin.resume()'],
    { cwd: bo, env: f.env, stdio: ["pipe", "pipe", "pipe"] });
  stream = watchProcess(parent);
  await stream.wait(() => health(box).status === "listening");
  const pid = readRecord(box.lease).pid;
  assert.notEqual(pid, parent.pid);
  parent.stdin.end();
  await stream.wait(() => !fs.existsSync(box.lease));
  await stream.wait((s) => s.done);
  assert.equal(health(box).status, "not_listening");
  stream = watchProcess(f.start(bo, ["listen"]));
  await stream.wait(() => health(box).status === "listening");
  stream.child.stdout.destroy();
  f.board(ada, "post", "--to", "bo", "recover this");
  await stream.wait((s) => s.done);
  const replay = received(f, bo, "catchup");
  assert.ok(replay.items.some((i) => i.text === "recover this"));
  stream = watchProcess(f.start(bo, ["listen"]));
  await stream.wait(() => health(box).status === "listening");
  const before = fs.readFileSync(box.file);
  fs.writeFileSync(path.join(cfg.dir, "ended.json"), JSON.stringify({ by: "r2", cursor: readDelivery(box).cursor }));
  f.vb("ada", "post", cfg.talk, "too late");
  assert.equal(await stream.closed, 0);
  assert.match(stream.stdout, /^closed · r1\n$/);
  assert.deepEqual(fs.readFileSync(box.file), before);
  assert.equal(fs.existsSync(box.lease), false);
  assert.equal(f.board(bo, "catchup").status, "closed");
});
