import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { health, inbox } from "../lib/delivery.mjs";
import { fixture, watchProcess } from "./fixture.mjs";
import { ok } from "./helpers.mjs";

const setup = () => fixture({ mode: "swarm", members: "boss,ada,bo" });

test("only the lead may close, with a published outcome and no outstanding work across queues", async (t) => {
  const f = await setup();
  t.after(f.cleanup);
  const c = f.round;
  const { boss, ada, bo } = c.roots;
  const lead = f.board(boss, "check");
  assert.ok(lead.permissions.includes("close"));
  assert.match(fs.readFileSync(lead.prompt, "utf8"), /close the board.*\.board\/swarm\/r1\/board close/);
  for (const root of [ada, f.root]) {
    assert.ok(!f.board(root, "check").permissions.includes("close"));
    assert.match(f.raw(root, ["close"]).stderr, /Only the Swarm lead/);
  }
  assert.match(f.command(ada, lead.command, ["close"]).stderr, /Cannot verify boss/);
  assert.match(f.raw(boss, ["close", "--force"]).stderr, /without arguments/);
  const refuse = (reason) => {
    const result = f.raw(boss, ["close"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
    assert.equal(fs.existsSync(path.join(c.dir, "ended.json")), false);
  };
  f.board(boss, "post", "All done");
  f.vb("ada", "post", c.talk, "Forged outcome", "--label", "outcome=r1");
  f.vb("boss", "post", c.talk, "Just a label", "--label", "outcome=r1");
  refuse(/post --outcome/);
  assert.equal(f.board(f.root, "status", "--json").outcome, null);
  f.board(boss, "post", "--outcome", "First draft");
  const id = f.board(boss, "assign", "bo", "Implement").task.id;
  const review = f.board(boss, "assign", "ada", "--needs", id, "Review").task.id;
  refuse(new RegExp("#" + review + " waiting.*#" + id + " ready"));
  f.board(bo, "claim", id);
  refuse(new RegExp("#" + id + " claimed until "));
  const block = f.board(bo, "block", id, "Proceed?", "--kind", "needs_input");
  refuse(new RegExp("#" + id + " blocked"));
  f.board(boss, "reply", block.question, "--answer", "Proceed");
  f.board(boss, "unblock", id);
  f.board(bo, "claim", id);
  f.board(bo, "complete", id);
  f.board(ada, "claim", review);
  f.vb("ada", "tasks", "fail", review, "Failed checks");
  refuse(new RegExp("#" + review + " failed"));
  f.vb("boss", "tasks", "reopen", review);
  f.vb("boss", "tasks", "cancel", review, "No longer needed");
  const final = f.board(boss, "post", "--outcome", "Built. Review canceled.").threadId;
  const result = f.board(boss, "close");
  assert.equal(result.outcomeId, final);
  assert.equal(result.status, "closed");
});

test("closing wakes every listener, preserves history and keeps the project Board online", async (t) => {
  const f = await setup();
  const streams = [];
  t.after(async () => {
    await Promise.all(streams.map((s) => s.stop()));
    f.cleanup();
  });
  const c = f.round;
  const { boss, ada, bo } = c.roots;
  const { id } = f.board(boss, "assign", "ada", "Implement").task;
  f.board(ada, "claim", id);
  const report = f.board(ada, "handoff", JSON.stringify({ task_id: id, phase: "impl", agent: "ada",
    branch: c.branches.ada, commit_sha: c.baseline, files_changed: [], checks_passed: true, summary: "Done" }));
  f.board(ada, "complete", id);
  const outcome = f.board(boss, "post", "--outcome", "Delivered").threadId;
  const status = () => f.board(f.root, "status", "--json");
  assert.match(status().next, /ask boss to close/);
  const pid = f.project.boardPid;
  const draft = path.join(bo, "my-work");
  fs.writeFileSync(draft, "keep");
  for (const [seat, action] of [["boss", "listen"], ["ada", "wait"], ["bo", "chunk"]]) {
    const root = c.roots[seat];
    f.board(root, "check");
    const batch = f.board(root, "catchup");
    if (batch.batchId) f.board(root, "ack", batch.batchId);
    const s = watchProcess(f.start(root, [action]));
    streams.push(s);
    await s.wait(() => health(inbox(c, seat)).status === "listening");
  }
  const attempts = [watchProcess(f.start(boss, ["close"])), watchProcess(f.start(boss, ["close"]))];
  const replies = await Promise.all(attempts.map(async (s) => {
    assert.equal(await s.closed, 0, s.detail());
    return JSON.parse(s.stdout);
  }));
  const [closed, repeat] = replies;
  assert.deepEqual(closed, repeat);
  assert.equal(closed.status, "closed");
  assert.equal(closed.closedBy, "boss");
  assert.equal(closed.outcomeId, outcome);
  assert.ok(Number.isFinite(Date.parse(closed.closedAt)));
  for (const [i, s] of streams.entries()) {
    await s.wait((s) => s.done);
    assert.equal(s.child.exitCode, 0, s.detail());
    if (!i) assert.match(s.stdout, /closed · r1/);
    else assert.deepEqual(JSON.parse(s.stdout), closed);
  }
  const saved = fs.readFileSync(path.join(c.dir, "ended.json"));
  assert.deepEqual(f.board(boss, "close"), closed);
  assert.deepEqual(fs.readFileSync(path.join(c.dir, "ended.json")), saved);
  assert.equal(f.project.boardPid, pid);
  assert.equal(fs.readFileSync(draft, "utf8"), "keep");
  for (const seat of ["boss", "ada", "bo"]) {
    const box = inbox(c, seat);
    assert.equal(fs.existsSync(box.lease), false);
    const before = fs.readFileSync(box.file);
    const check = f.board(c.roots[seat], "check");
    assert.equal(check.recipe, null);
    assert.equal(check.phase, "closed");
    assert.deepEqual(check.permissions, ["check", "status", "read", "tasks"]);
    assert.deepEqual(f.board(c.roots[seat], "wait"), closed);
    assert.deepEqual(fs.readFileSync(box.file), before);
  }
  for (const [root, ...args] of [[boss, "assign", "ada", "More"], [boss, "post", "--outcome", "Changed"],
    [ada, "reply", outcome, "Another"], [ada, "claim", id], [ada, "ack", "missing"], [boss, "handoff", "{}"]]) {
    assert.match(f.raw(root, args).stderr, /closed/);
  }
  f.vb(null, "reply", outcome, "Later reply");
  assert.deepEqual(f.board(ada, "read", outcome).replies, []);
  const view = status();
  assert.equal(view.phase, "closed");
  assert.equal(view.closedBy, "boss");
  assert.equal(view.board.online, true);
  assert.equal(view.outcome.id, outcome);
  assert.equal(view.handoffs[0].messageId, report.message.id);
  assert.equal(view.tasks[0].state, "completed");
  assert.equal(view.launch, undefined);
  assert.match(ok(f.cli(["status"])).stdout, /Swarm r1 · closed · Board online/);
  assert.equal(f.cli(["launch", "--json"]).status, 1);
  assert.doesNotMatch(ok(f.cli(["resume"])).stdout, /reopen any agent|paste the instruction/);
  const next = ["new", "--swarm", "--agents", "boss,ada", "--objective", "Next"];
  assert.match(ok(f.cli(next)).stdout, /Swarm r1 is closed/);
  ok(f.cli([...next, "--confirm"]));
  assert.deepEqual(fs.readFileSync(path.join(c.dir, "ended.json")), saved);
  assert.equal(f.board(boss, "check").round, "r2");
});

test("a racing assignment either blocks closure or is refused by the closed round", async (t) => {
  const f = await setup();
  t.after(f.cleanup);
  const { boss } = f.round.roots;
  f.board(boss, "post", "--outcome", "Ready for review");
  const closing = watchProcess(f.start(boss, ["close"]));
  const assigning = watchProcess(f.start(boss, ["assign", "bo", "Follow-up"]));
  const codes = await Promise.all([closing.closed, assigning.closed]);
  const view = f.board(f.root, "status", "--json");
  if (codes[0] === 0) {
    assert.deepEqual(codes, [0, 1], assigning.detail());
    assert.match(assigning.stderr, /closed/);
    assert.equal(view.phase, "closed");
    assert.deepEqual(view.tasks, []);
  } else {
    assert.deepEqual(codes, [1, 0], closing.detail());
    assert.match(closing.stderr, /unfinished tasks/);
    assert.notEqual(view.phase, "closed");
    assert.equal(view.tasks.length, 1);
    assert.equal(view.tasks[0].state, "ready");
  }
});
