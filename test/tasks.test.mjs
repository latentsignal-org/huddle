import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture } from "./fixture.mjs";
import { freePort, ok, stop } from "./helpers.mjs";
import { changeTask, taskState } from "../lib/tasks.mjs";
import { boardCli } from "../lib/runtime.mjs";

test("work follows the assignee through dependencies, claims, human blocks and handoffs", async (t) => {
  const f = await fixture({ mode: "swarm", members: "boss,ada,bo" });
  t.after(f.cleanup);
  const c = f.round;
  const { boss, ada, bo } = c.roots;
  const b = f.board;
  const status = () => {
    const res = f.command(boss, c.roots.boss + "/.board/swarm/r1/board", ["status"]);
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  const first = b(boss, "assign", "ada", "Build").task;
  const second = b(boss, "assign", "bo", "--needs", first.id, "Review").task;
  assert.equal(second.task.state, "waiting");
  assert.equal(second.channel, "swarm/r1/tasks/bo");
  assert.ok(second.task.for.endsWith("+bo"));
  const refused = (cwd, ...args) => assert.equal(f.raw(cwd, args).status, 1, args.join(" "));
  refused(bo, "claim", second.id);
  refused(bo, "claim", first.id);
  refused(bo, "vb", "tasks", "claim", first.id);
  refused(ada, "complete", first.id);
  refused(f.root, "vb", "post", c.talk, "observer");
  b(ada, "claim", first.id);
  const data = { task_id: first.id, agent: "ada", phase: "impl", commit_sha: c.baseline, branch: c.branches.ada,
    files_changed: [], checks_passed: true, summary: "Done" };
  const handoff = b(ada, "handoff", JSON.stringify(data));
  b(boss, "reply", c.threads.handoffs, "And a later note");
  assert.equal(status().handoffs[0].messageId, handoff.message.id);
  b(ada, "complete", first.id);
  assert.deepEqual(b(bo, "tasks", "--state", "ready").tasks.map((row) => row.message.id), [second.id]);
  b(boss, "reassign", second.id, "ada");
  assert.equal(b(bo, "tasks").tasks.length, 0);
  refused(bo, "claim", second.id);
  assert.equal(b(ada, "tasks").tasks[0].message.channel, c.queues.bo);
  b(ada, "claim", second.id);
  b(boss, "reassign", second.id, "bo");
  refused(bo, "complete", second.id);
  refused(bo, "claim", second.id);
  refused(ada, "complete", second.id);
  refused(ada, "heartbeat", second.id);
  refused(ada, "handoff", JSON.stringify({ ...data, task_id: second.id }));
  b(ada, "release", second.id);
  b(bo, "claim", second.id);
  refused(ada, "release", second.id);
  b(bo, "release", second.id);
  b(boss, "reassign", second.id, "ada");
  b(ada, "claim", second.id);
  const args = [second.id, "Which version?", "--kind", "needs_input"];
  const call = (...args) => {
    const out = f.command(ada, process.execPath, [boardCli().script, ...args, "--url", f.project.url, "--as", "ada", "--json"]);
    assert.equal(out.status, 0, out.stderr);
    if (args[0] === "post") throw Error("lost question response");
    return JSON.parse(out.stdout);
  };
  assert.throws(() => changeTask(c, call, "ada", "block", args), /lost question response/);
  assert.match(f.raw(boss, ["unblock", second.id]).stderr, /Ask ada to retry block/);
  const blocked = b(ada, "block", ...args);
  assert.equal(b(ada, "block", ...args).question, blocked.question);
  assert.equal(call("read", c.user, "--label", "question=open").threads.length, 1);
  assert.equal(b(boss, "read", second.id).message.task.claim, null);
  refused(bo, "block", ...args);
  refused(boss, "unblock", second.id);
  b(boss, "reply", blocked.question, "--answer", "Use v2");
  refused(ada, "unblock", second.id);
  refused(ada, "claim", second.id);
  b(boss, "unblock", second.id);
  refused(ada, "complete", second.id);
  b(ada, "claim", second.id);
  refused(ada, "fail", second.id, "Out of time");
  f.vb("ada", "tasks", "fail", second.id, "Out of time");
  refused(boss, "reopen", second.id);
  f.vb("boss", "tasks", "reopen", second.id);
  b(ada, "claim", second.id);
  b(ada, "release", second.id);
  assert.equal(b(ada, "tasks").tasks[0].message.task.state, "ready");
  b(boss, "handoff", JSON.stringify({ ...data, task_id: "integration", phase: "integration", branch: c.branches.boss, agent: "boss" }));
  assert.deepEqual(status().handoffs.map((h) => h.task_id), [first.id, "integration"]);
});

test("a claim survives a round trip to the original Board port and its holder can finish a missing handoff", async (t) => {
  const f = await fixture({ mode: "swarm", members: "boss,ada,bo" });
  t.after(f.cleanup);
  const c = f.round;
  const { boss, ada, bo } = c.roots;
  const { id } = f.board(boss, "assign", "ada", "Build").task;
  const original = f.project.port;
  const next = await freePort();
  f.board(ada, "claim", id);
  stop(f.project.boardPid);
  assert.match(ok(f.cli(["resume", "--port", String(next)])).stdout, /Live Swarm claims/);
  assert.match(f.raw(ada, ["heartbeat", id]).stderr, /original Board port/);
  stop(f.project.boardPid);
  ok(f.cli(["resume", "--port", String(original)]));
  f.board(ada, "heartbeat", id);
  f.board(ada, "complete", id);
  const report = (agent) => JSON.stringify({ task_id: id, agent, phase: "impl", commit_sha: c.baseline,
    branch: c.branches[agent], files_changed: [], checks_passed: true, summary: "Finished" });
  assert.equal(f.raw(bo, ["handoff", report("bo")]).status, 1);
  const receipt = f.board(ada, "handoff", report("ada"));
  assert.equal(f.board(ada, "handoff", report("ada")).message.id, receipt.message.id);
});

test("a damaged claim cannot schedule a hot loop", () => {
  for (const claim of [null, {}, { until: "invalid" }])
    assert.throws(() => taskState({ state: "claimed", claim }), /Invalid Board claim deadline/);
});
