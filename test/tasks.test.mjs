import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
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
  const reassigned = Object.values(status().tasks).flat().find((task) => task.id === second.id);
  assert.equal(reassigned.holder, "ada");
  assert.equal(reassigned.assignee, "bo");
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
  const wrong = { ...data, agent: "boss", branch: c.branches.boss };
  assert.match(f.raw(boss, ["handoff", JSON.stringify(wrong)]).stderr, /task_id "integration" and phase "integration"/);
  const prompt = fs.readFileSync(b(boss, "check").prompt, "utf8");
  const example = JSON.parse(prompt.match(/ handoff '(\{.*\})'/)[1]);
  b(boss, "handoff", JSON.stringify({ ...example, commit_sha: c.baseline }));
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
  // Drop only the successful claim response, keeping the original proof.
  f.env.VB_BIN = f.fake("silent-vb", `
    const args = process.argv.slice(2);
    const drop = args[0] === "tasks" && args[1] === "claim";
    const out = require("node:child_process").spawnSync(process.execPath,
      [${JSON.stringify(boardCli().script)}, ...args], { stdio: drop ? "ignore" : "inherit" });
    process.exitCode = out.status ?? 1;
  `);
  assert.match(f.raw(ada, ["claim", id]).stderr, /local ownership is unconfirmed/);
  delete f.env.VB_BIN;
  assert.equal(f.board(boss, "status", "--json").tasks[0].claimIssue, "claim_unconfirmed");
  stop(f.project.boardPid);
  assert.match(ok(f.cli(["resume", "--port", String(next)])).stdout, /Live Swarm claims/);
  assert.match(f.raw(ada, ["heartbeat", id]).stderr, /original Board port/);
  assert.equal(f.board(boss, "status", "--json").tasks[0].claimIssue, "proof_unavailable");
  stop(f.project.boardPid);
  ok(f.cli(["resume", "--port", String(original)]));
  f.board(ada, "heartbeat", id);
  assert.equal(f.board(boss, "status", "--json").tasks[0].claimIssue, null);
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

test("workers probe claim storage before joining and before taking a lease", async (t) => {
  const f = await fixture({ mode: "swarm", members: "boss,ada,bo" });
  t.after(f.cleanup);
  const { boss, ada } = f.round.roots;
  const store = path.join(f.home, ".config/board/claims");
  const launch = ok(f.cli(["launch"])).stdout;
  assert.ok(launch.includes(store) && launch.includes(f.project.url));
  assert.match(launch, /approval prompts.*permissions unchanged/);
  // A sandboxed write is different from a broken configuration. Exercise
  // the installed probe under Node's permission model, even when CI is root.
  const access = pathToFileURL(path.join(f.round.runtime, "lib/access.mjs"));
  const blocked = f.command(ada, process.execPath, ["--permission", "--allow-fs-read=*", "--input-type=module", "--eval",
    `import { checkClaimStore } from ${JSON.stringify(access.href)};
     try { checkClaimStore(); } catch (error) { console.error(error.message); process.exitCode = 1; }`]);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /No claim was requested.*one-time approval.*exact command.*Stop if refused/);
  assert.ok(blocked.stderr.includes(store));
  assert.ok(!fs.existsSync(store));
  fs.writeFileSync(store, "denied", { flag: "wx" });
  const failed = f.raw(ada, ["check"]);
  assert.match(failed.stderr, /Cannot save Board claims.*No claim was requested/);
  assert.ok(failed.stderr.includes(store));
  assert.doesNotMatch(failed.stderr, /one-time approval/);
  f.board(boss, "check");
  f.board(f.root, "check");
  const status = () => f.board(boss, "status", "--json");
  assert.equal(status().seats.find((s) => s.name === "ada").joinedAt, null);
  const { id } = f.board(boss, "assign", "ada", "Build").task;
  fs.unlinkSync(store);
  fs.mkdirSync(store);
  fs.writeFileSync(path.join(store, "existing"), "keep");
  f.board(ada, "check");
  assert.deepEqual(fs.readdirSync(store), ["existing"]);
  const xdg = path.join(f.home, "custom");
  fs.renameSync(path.join(f.home, ".config"), xdg);
  f.env.XDG_CONFIG_HOME = xdg;
  const custom = path.join(xdg, "board/claims");
  fs.renameSync(custom, custom + ".saved");
  fs.writeFileSync(custom, "denied");
  assert.match(f.raw(ada, ["claim", id]).stderr, /custom\/board\/claims.*No claim was requested/);
  assert.equal(status().tasks[0].state, "ready");
  assert.equal(fs.readFileSync(custom, "utf8"), "denied");
  fs.unlinkSync(custom);
  f.board(ada, "claim", id);
  f.board(ada, "release", id);
});

test("a failed claim after grant preserves fencing and explains both downstream waits until reclaim", async (t) => {
  const f = await fixture({ mode: "swarm", members: "boss,ada,bo" });
  t.after(f.cleanup);
  const { boss, ada, bo } = f.round.roots;
  const { id } = f.board(boss, "assign", "ada", "Build").task;
  const dependents = ["Test", "Review"].map((title) => f.board(boss, "assign", "bo", "--needs", id, title).task.id);
  // External CLI uses the shortest supported lease. The server grants it
  // before the real CLI discovers that local persistence is impossible.
  const store = path.join(f.home, ".config/board/claims");
  fs.writeFileSync(store, "denied", { flag: "wx" });
  f.env.VB_BIN = f.fake("test-vb", `
    const args = process.argv.slice(2);
    if (args[0] === "tasks" && args[1] === "claim") args.push("--lease", "30s");
    const result = require("node:child_process").spawnSync(process.execPath,
      [${JSON.stringify(boardCli().script)}, ...args], { stdio: "inherit" });
    process.exitCode = result.status ?? 1;
  `);
  f.board(ada, "check");
  const failure = f.raw(ada, ["claim", id]);
  delete f.env.VB_BIN;
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /claimed by ada until .*Stop work.*heartbeat.*expiry/);
  assert.doesNotMatch(failure.stdout + failure.stderr, /token/i);
  fs.unlinkSync(store);
  const status = () => f.board(boss, "status", "--json");
  const initial = status();
  const task = initial.tasks.find((row) => row.id === id);
  assert.equal(task.claimIssue, "claim_unconfirmed");
  assert.ok(failure.stderr.includes(task.claim.until));
  assert.match(initial.next, /check ada's claim/);
  for (const dependent of dependents) {
    const row = initial.tasks.find((row) => row.id === dependent);
    assert.deepEqual(row.needs, [id]);
    assert.deepEqual(row.waitingFor, [id]);
    assert.equal(row.state, "waiting");
  }
  const view = ok(f.cli(["status"])).stdout;
  assert.ok(view.includes("#" + id + " claimed by ada until " + task.claim.until));
  assert.equal(view.split("bo waiting for #" + id).length, 3);
  assert.match(f.raw(ada, ["complete", id]).stderr, /local ownership is unconfirmed/);
  assert.equal(f.raw(bo, ["claim", dependents[0]]).status, 1);
  const remaining = Date.parse(task.claim.until) - Date.now();
  assert.ok(remaining <= 31000);
  await pause(Math.max(0, remaining + 150));
  assert.equal(status().tasks.find((row) => row.id === id).claimIssue, null);
  f.board(ada, "claim", id);
  f.board(ada, "complete", id);
  assert.equal(f.raw(ada, ["complete", id]).status, 1);
  const final = status();
  for (const dependent of dependents) {
    const row = final.tasks.find((task) => task.id === dependent);
    assert.deepEqual(row.waitingFor, []);
    assert.equal(row.state, "ready");
  }
});
