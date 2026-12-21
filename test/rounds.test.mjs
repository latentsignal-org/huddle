// Each new Swarm has its own discussion and queues on the project's Board. These
// tests hold two Swarm rounds against each other: a round sees and changes
// only its own tasks, a worker only its own queue, and the earlier round ends.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { readSwarm } from "../lib/swarm.mjs";
import { taskList } from "../lib/tasks.mjs";
import { runVbJson } from "../lib/vb.mjs";
import { board, freePort, huddle, ok, project, round, workspace } from "./helpers.mjs";

describe("one Swarm at a time", () => {
  const ws = workspace();
  after(() => ws.cleanup());

  it("finds the old discussion behind later pages, even if a later reply moved its welcome to the front", () => {
    const cfg = { dir: ws.dir(), talk: "work/talk", round: "r1", threads: { welcome: "1" } };
    fs.writeFileSync(path.join(cfg.dir, "ended.json"), JSON.stringify({ by: "r2", cursor: "2" }));
    const call = (_read, target, ...args) => {
      if (target === "1") return { replies: [{ id: "5", text: "r2 reply" }] };
      if (args.includes("--before")) return { threads: [{ message: { id: "2", text: "r1 decision" } }], older: null };
      return { threads: [{ message: { id: "3" } }, { message: { id: "1" }, last: { id: "5" }, replies: 1 }], older: "3.3" };
    };
    const history = readSwarm(cfg, call);
    assert.deepEqual(history.threads.map((t) => t.message.id), ["1", "2"]);
    assert.equal(history.threads[0].last, null);
  });

  it("keeps discussion and delivery as they were when a Swarm ended, even on threads that get later replies", async () => {
    const dir = path.join(ws.dir(), "Notes");
    fs.mkdirSync(dir);
    ok(huddle(dir, ["--swarm", "--agents", "boss,ada", "--objective", "Importer", "--port", String(await freePort()), "--confirm"]));
    const cfg = round(dir, "swarm", "r1");
    const { ada, boss } = cfg.roots;
    const user = (id, text) => runVbJson(["post", id, text, "--no-sync"], { url: project(dir).url }).message.id;
    const topic = board(ada, "post", "Import formats").message.id;
    const answer = user(topic, "Support JSON");
    const question = board(ada, "post", "--question", "Import CSV?").message.id;
    // The round's final messages are in a queue and the handoff thread, after its last talk post.
    const task = board(boss, "assign", "ada", "Check the format").task.id;
    board(ada, "claim", task);
    const handoff = board(ada, "handoff", JSON.stringify({ task_id: task, agent: "ada", phase: "review", commit_sha: "none",
      branch: cfg.branches.ada, files_changed: [], checks_passed: true, summary: "Format verified" })).message.id;

    // Cara is a participant only in r2. A user also adds replies to r1 threads after r1 ends.
    ok(huddle(dir, ["new", "--swarm", "--agents", "boss,cara", "--objective", "Exporter", "--confirm"]));
    const { cara } = round(dir, "swarm", "r2").roots;
    const newQuestion = board(cara, "post", "--question", "Export CSV?").message.id;
    user(topic, "Export as XML");
    user(question, "Export it too");

    const history = board(ada, "read");
    assert.doesNotMatch(JSON.stringify(history), /Export/);
    assert.equal(history.threads.find((t) => t.message.id === topic).last.id, answer);
    assert.equal(board(ada, "read", question).replies.length, 0);
    assert.deepEqual(board(ada, "read", topic).replies.map((m) => m.id), [answer]);
    assert.equal(board(ada, "read", task).message.id, task);
    assert.equal(board(ada, "read", cfg.threads.handoffs).replies.at(-1).id, handoff);
    const denied = spawnSync(path.join(ada, ".board", "board"), ["read", newQuestion], { cwd: ada, encoding: "utf8" });
    assert.equal(denied.status, 1);
    assert.match(denied.stderr, /outside Swarm r1/);
    const status = JSON.parse(ok(huddle(ada, ["status", "--json"])).stdout);
    assert.deepEqual(status.questions.map((q) => q.id), [question]);
    assert.equal(status.lastFromUser.id, answer);
    assert.deepEqual(JSON.parse(ok(huddle(dir, ["status", "--json"])).stdout).questions.map((q) => q.id), [newQuestion]);

    const file = path.join(cfg.dir, "ended.json");
    const end = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(BigInt(end.cursor) >= BigInt(handoff));
  });

  it("keeps a round's tasks to that round and a worker's to that worker, and ends the earlier Swarm", async () => {
    const dir = path.join(ws.dir(), "My Notes");
    fs.mkdirSync(dir);
    const port = String(await freePort());
    ok(huddle(dir, ["--swarm", "--agents", "boss,ada,bo,cy", "--objective", "Build the importer", "--port", port, "--confirm"]));
    const roots = round(dir, "swarm", "r1").roots;
    const run = (seat, launcher, args) => spawnSync(path.join(roots[seat], ".board", launcher), args, { cwd: roots[seat], encoding: "utf8" });
    /** The checkout launcher, which follows the current round, and the launcher pinned to the first round. */
    const now = (seat, ...args) => run(seat, "board", args);
    const first = (seat, ...args) => run(seat, "swarm/r1/board", args);
    const second = (seat, ...args) => run(seat, "swarm/r2/board", args);
    const json = (res) => {
      assert.equal(res.status, 0, res.stderr + res.stdout);
      return JSON.parse(res.stdout);
    };
    const refused = (res, pattern) => {
      assert.equal(res.status, 1, res.stdout);
      assert.match(res.stderr, pattern);
    };
    const assign = (...args) => String(json(now("boss", "assign", ...args)).task.id);
    const ids = (res) => taskList(json(res)).map((task) => task.id).sort();
    const overview = () => JSON.parse(ok(huddle(dir, ["status", "--json"])).stdout);

    // The first round leaves a ready task, a claimed one and one that waits on it.
    const ready = assign("ada", "Parse the header");
    const held = assign("ada", "Parse the rows");
    json(now("ada", "claim", held));
    const waiting = assign("bo", "--needs", held, "Review the parser");
    assert.deepEqual(ids(now("ada", "tasks", "--state", "all")), [ready, held].sort());
    assert.deepEqual(overview().tasks.map((task) => task.id).sort(), [ready, held, waiting].sort());

    // A worker changes only the tasks of its own queue, whatever ID it is given.
    for (const action of ["claim", "complete", "heartbeat"]) {
      refused(now("bo", action, ready), new RegExp(`^Task ${ready} is assigned to ada. Check tasks before acting as bo\\.\\n$`));
    }
    assert.deepEqual(ids(now("ada", "tasks", "--state", "ready")), [ready], "the task is still ada's to claim");

    // Opening a second Swarm says what happens to the first, and does it only on consent.
    const preview = ok(huddle(dir, ["new", "--swarm", "--objective", "Build the exporter"])).stdout;
    assert.match(preview, /Swarm r1 ends when this round opens\. One Swarm runs at a time\. Its tasks and discussion stay readable with \.board\/swarm\/r1\/board in its participants' folders\. Tasks it has not finished are not carried over\./);
    assert.equal(json(first("ada", "check")).ended, undefined);
    assert.deepEqual(json(now("ada", "catchup")).readyTasks.map((task) => task.id), [ready], "before the second round, the first still hands out its work");
    // cy is waiting in the first round, as agents do, and is left out of the second.
    const opening = json(now("cy", "catchup"));
    json(now("cy", "ack", opening.batchId));
    const cursor = path.join(roots.cy, ".board", "swarm", "r1", "cy.json");
    let position = JSON.parse(fs.readFileSync(cursor, "utf8"));
    const waiter = spawn(path.join(roots.cy, ".board", "swarm", "r1", "board"), ["chunk"], { cwd: roots.cy });
    let heard = "";
    waiter.stdout.on("data", (chunk) => { heard += chunk; });
    const exited = new Promise((resolve) => waiter.once("exit", resolve));
    try {
      await delay(1500);
      assert.equal(heard, "", "nothing has happened yet");

      ok(huddle(dir, ["new", "--swarm", "--agents", "boss,ada,bo", "--objective", "Build the exporter", "--confirm"]));
      assert.equal(json(now("ada", "check")).round, "r2");

      const code = await Promise.race([exited, delay(30000, "still waiting", { ref: false })]);
      assert.equal(code, 0, heard);
      assert.deepEqual(JSON.parse(heard), { status: "closed", round: "r1", next: "r2" });
      const final = JSON.parse(fs.readFileSync(cursor, "utf8"));
      assert.deepEqual(final.pending, position.pending);
      assert.deepEqual(final.emitted, position.emitted, "later welcomes cannot reach an ended Swarm");
    } finally {
      waiter.kill();
    }
    // Its folder still belongs to the first round, and status there says what that means instead of asking for its seats to be reopened.
    const left = ok(spawnSync(path.join(roots.cy, ".board", "board"), ["status"], { cwd: roots.cy, encoding: "utf8" })).stdout;
    assert.match(left, /^Swarm r1 · /);
    assert.match(left, /Swarm r1 ended when r2 opened\. Its records are shown here as they were left\./);
    assert.match(left, /The project's current round is Swarm r2\. This folder has no seat in it\./);
    assert.match(left, /Next: nothing in this round: it ended when r2 opened\./);
    assert.doesNotMatch(left, /Earlier rounds: Swarm r2|open an agent session/);

    // The second round starts with no tasks, whatever the first left in the queues they share.
    assert.deepEqual(overview().tasks, []);
    assert.deepEqual(json(second("ada", "status")).tasks, { "swarm/r2/tasks/ada": [] });
    assert.deepEqual(json(second("boss", "status")).tasks, { "swarm/r2/tasks/ada": [], "swarm/r2/tasks/bo": [] });
    // Nothing in the second round can wait for a task of the first: no one here will ever finish it.
    refused(now("boss", "assign", "ada", "--needs", ready, "Release the exporter"), new RegExp(`^Task ${ready} belongs to Swarm r1, not to Swarm r2\\.\\n$`));
    assert.deepEqual(ids(now("boss", "tasks", "--state", "all")), [], "and no blocked task was left behind");
    assert.deepEqual(ids(now("ada", "tasks", "--state", "all")), []);
    const welcome = json(now("ada", "catchup"));
    assert.deepEqual(welcome.readyTasks, []);
    assert.ok(welcome.events.length, "a new round starts with its own welcome");
    json(now("ada", "ack", welcome.batchId));
    for (const action of ["claim", "complete", "heartbeat"]) {
      refused(now("ada", action, ready), new RegExp(`^Task ${ready} belongs to Swarm r1, not to Swarm r2\\.\\n$`));
    }

    // The first round has ended. Its own launcher still reads it, changes nothing, and reports closed instead of waiting.
    assert.equal(json(first("ada", "check")).ended, "r2");
    assert.deepEqual(json(first("ada", "status")).tasks["swarm/r1/tasks/ada"].map((task) => task.id).sort(), [ready, held].sort());
    assert.deepEqual(ids(first("boss", "tasks", "--state", "all")), [ready, held, waiting].sort());
    const over = (what) => new RegExp(`^Swarm r1 ended when r2 opened, so it does not ${what} any more\\. Its tasks and discussion stay readable with status, tasks and read\\.`);
    refused(first("ada", "claim", ready), over("claim tasks"));
    refused(first("ada", "complete", held, "Done"), over("complete tasks"));
    refused(first("ada", "post", "Still here"), over("post"));
    refused(first("boss", "assign", "ada", "One more"), over("assign tasks"));
    for (const how of ["catchup", "chunk", "wait"]) {
      assert.deepEqual(json(first("ada", how)), { status: "closed", round: "r1", next: "r2" }, how);
      assert.deepEqual(json(first("boss", how)), { status: "closed", round: "r1", next: "r2" }, how);
    }

    // What the second round's lead says and assigns reaches the second round only.
    json(now("boss", "post", "Exporter plan: CSV first"));
    const mine = assign("ada", "Write the CSV writer");
    assert.deepEqual(json(first("ada", "catchup")), { status: "closed", round: "r1", next: "r2" });
    const caught = json(now("ada", "catchup"));
    assert.deepEqual(caught.readyTasks.map((task) => task.id), [mine]);
    assert.ok(caught.events.some((event) => event.text === "Exporter plan: CSV first" && event.from === "leader"));
    assert.deepEqual(json(now("bo", "catchup")).readyTasks, [], "another worker's task is not offered");
    refused(now("bo", "claim", mine), new RegExp(`^Task ${mine} is assigned to ada. Check tasks before acting as bo\\.\\n$`));

    // A task created directly on the Board without a round label belongs to no Huddle round.
    const stray = runVbJson(["tasks", "create", "swarm/r2/tasks/ada", "Created by hand", "--no-sync"],
      { profile: "boss", url: project(dir).url });
    const strayId = String(stray.task.id);
    const replay = json(now("ada", "catchup"));
    assert.equal(replay.batchId, caught.batchId);
    assert.deepEqual(replay.readyTasks.map((task) => task.id), [mine]);
    json(now("ada", "ack", replay.batchId));
    assert.deepEqual(json(now("ada", "catchup")).readyTasks, [], "the stray task cannot wake ada");
    refused(now("ada", "claim", strayId), new RegExp(`^Task ${strayId} has no round label\\.\\n$`));

    json(now("ada", "claim", mine));
    json(now("ada", "heartbeat", mine, "Halfway"));
    json(now("ada", "complete", mine, "Done"));
    assert.deepEqual(overview().tasks.map((task) => [task.id, task.queue]), [[mine, "swarm/r2/tasks/ada"]]);
  });
});
