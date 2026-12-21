import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { render } from "../lib/status.mjs";
import { runVbJson } from "../lib/vb.mjs";
import { board, freePort, huddle, ok, project, round, workspace } from "./helpers.mjs";

/** Consumes a seat's pending events once, as its watcher would, and returns their texts and senders. */
function catchup(cwd) {
  const res = ok(spawnSync(path.join(cwd, ".board", "board"), ["catchup"], { cwd, encoding: "utf8" }), "catchup");
  const out = JSON.parse(res.stdout);
  if (out.batchId) board(cwd, "ack", out.batchId);
  return (out.events ?? []).map((event) => ({ text: event.text.split("\n")[0], from: event.from, id: event.id }));
}
const texts = (events) => events.map((event) => event.text);

describe("talking to the team", () => {
  const ws = workspace();
  after(() => ws.cleanup());

  for (const mode of ["council", "swarm"]) {
    it(`${mode}: the user reaches everyone, participants reach the leader, and status reads without consuming`, async () => {
      const dir = path.join(ws.dir(), "My Notes");
      fs.mkdirSync(dir);
      ok(huddle(dir, ["--" + mode, "--agents", mode === "council" ? "ada,bo" : "boss,ada,bo", "--objective", "Pick a sync design",
        "--port", String(await freePort()), "--confirm"]));
      const pj = project(dir);
      const cfg = round(dir, mode, "r1");
      const leader = mode === "council" ? "facilitator" : "boss";
      const seat = { leader: cfg.roots[leader], ada: cfg.roots.ada, bo: cfg.roots.bo };
      // The user posts from the inspector: no profile at all.
      const user = (target, text) => String(runVbJson(["post", target, text, "--no-sync"], { url: pj.url }).message.id);
      const status = () => ok(huddle(dir, ["status"])).stdout;
      const facts = () => JSON.parse(ok(huddle(dir, ["status", "--json"])).stdout);

      // Joining shows where to talk, and the channel opens with how to reach the team.
      const joined = board(seat.leader, "check");
      assert.equal(joined.talk, cfg.talk);
      assert.equal(joined.inspector, pj.inspector);
      for (const cwd of [seat.ada, seat.bo]) board(cwd, "check");
      const opening = catchup(seat.ada);
      assert.equal(opening.length, mode === "council" ? 3 : 2);
      assert.equal(opening[0].id, cfg.threads.user);
      assert.equal(opening[1].id, cfg.threads.welcome);
      assert.match(opening[1].text, mode === "council" ? /^# Council r1/ : /^# Swarm r1/);
      assert.equal(opening[0].from, "leader");
      assert.match(JSON.stringify(board(seat.ada, "read")), /Leader announcements and user posts reach the team/);
      // bo joined and then went quiet: it has not consumed anything yet.

      // A post by the user, with no mention, reaches every participant.
      const first = user(cfg.talk, "Please weigh battery use");
      const thread = String(board(seat.ada, "post", "Battery numbers from my device").message.id);
      const inThread = user(thread, "Use the median, not the mean");
      assert.match(status(), new RegExp(`Your last message \\(#${inThread}\\): posted, not yet delivered to ${leader}, ada, bo`));
      // The leader also hears participants. Peers only hear the user's messages.
      assert.deepEqual(catchup(seat.leader), [
        { text: "Please weigh battery use", from: "user", id: first },
        { text: "Battery numbers from my device", from: "participant", id: thread },
        { text: "Use the median, not the mean", from: "user", id: inThread },
      ]);
      assert.deepEqual(texts(catchup(seat.ada)), ["Please weigh battery use", "Use the median, not the mean"]);

      // A question for the user is listed first in status until it is answered.
      const question = String(board(seat.ada, "post", "--question", "Should offline editing work across devices?").message.id);
      let view = status();
      assert.match(view.split("\n")[1], new RegExp(`^Waiting for you: Should offline editing work across devices\\? \\(asked by ada, #${question}\\)$`));
      assert.match(view, new RegExp(`Reply in the ${mode === "council" ? "facilitator" : "lead"} chat or at ${pj.inspector} -> user`));
      assert.match(view, /Next: answer the question above/);
      // A peer's reply does not clear it. The user's answer in the inspector does.
      board(seat.bo, "reply", question, "I wondered too");
      assert.equal(facts().questions[0].id, question);
      user(question, "Yes, across devices");
      assert.deepEqual(facts().questions, []);
      assert.deepEqual(texts(catchup(seat.ada)), ["I wondered too", "Yes, across devices"], "the asker hears replies in its own thread");
      // An answer the user gave in chat is relayed by the leader, and clears the question the same way.
      const second = String(board(seat.ada, "post", "--question", "Is a server allowed?").message.id);
      board(seat.leader, "reply", second, "--answer", "The user says: yes, one small server");
      assert.deepEqual(facts().questions, []);
      assert.deepEqual(texts(catchup(seat.ada)), ["The user says: yes, one small server"]);

      // Status reports delivery from saved positions and never moves them.
      const cursorFile = path.join(seat.bo, ".board", mode, "r1", "bo.json");
      const before = fs.existsSync(cursorFile) ? fs.readFileSync(cursorFile, "utf8") : null;
      // A leader reply must not hide the user's intermediate reply in the same thread.
      const last = user(thread, "One more constraint: no accounts");
      board(seat.leader, "reply", thread, "Understood, no accounts");
      catchup(seat.leader);
      catchup(seat.ada);
      view = status();
      assert.match(view, new RegExp(`Your last message \\(#${last}\\): delivered to ${leader}, ada · posted, not yet delivered to bo`));
      assert.doesNotMatch(view, /\b(read|seen|agreed)\b/i);
      assert.equal(fs.existsSync(cursorFile) ? fs.readFileSync(cursorFile, "utf8") : null, before, "status left bo's position alone");

      // bo comes back and catches up from its own position: everything the user and the
      // leader said, including replies inside other threads, and nothing a peer said to the leader.
      const missed = catchup(seat.bo);
      assert.deepEqual(texts(missed), [
        mode === "council" ? "Council r1 · My Notes" : "Swarm r1 · My Notes",
        mode === "council" ? "# Council r1" : "# Swarm r1 · My Notes",
        ...(mode === "council" ? ["Approved brief ready · " + cfg.dir + "/brief.md"] : []),
        "Please weigh battery use",
        "Use the median, not the mean",
        "Yes, across devices",
        "The user says: yes, one small server",
        "One more constraint: no accounts",
        "Understood, no accounts",
      ]);
      assert.deepEqual(catchup(seat.bo), [], "each event is delivered once");
      const caughtUp = facts();
      assert.equal(caughtUp.lastFromUser.id, last);
      assert.deepEqual(caughtUp.lastFromUser.delivered, { [leader]: true, ada: true, bo: true });
      assert.match(render(caughtUp), new RegExp(`Your last message \\(#${last}\\): delivered to ${leader}, ada, bo\\n`));
      assert.ok(caughtUp.seats.every((seat) => seat.joinedAt), "catching up preserves check-ins");

      // A mention reaches the peer it names.
      board(seat.ada, "post", "@bo can you check my numbers?");
      assert.deepEqual(texts(catchup(seat.bo)), ["@bo can you check my numbers?"]);
      assert.deepEqual(texts(catchup(seat.leader)), ["@bo can you check my numbers?"], "the leader hears every participant");

      // A seat blocked in a wait, as agents are, is woken by the user at once, and not by a peer's unaddressed post.
      const waiting = spawn(path.join(seat.bo, ".board", "board"), ["chunk"], { cwd: seat.bo });
      let printed = "";
      waiting.stdout.on("data", (chunk) => { printed += chunk; });
      const exited = new Promise((resolve) => waiting.once("exit", resolve));
      const within = (ms) => Promise.race([exited, delay(ms, "still waiting", { ref: false })]);
      try {
        await delay(1500);
        board(seat.ada, "post", "Progress: halfway through the numbers");
        assert.equal(await within(4000), "still waiting", "a peer's progress does not wake a waiting seat");
        const sent = Date.now();
        user(thread, "Thanks, keep going");
        assert.equal(await within(15000), 0, "the user's reply in another member's thread ends the wait with exit 0");
        assert.ok(Date.now() - sent < 10000, "and does so promptly, not at the end of the interval");
        const woke = JSON.parse(printed);
        assert.equal(woke.status, "event");
        board(seat.bo, "ack", woke.batchId);
        assert.deepEqual(woke.events.map((event) => [event.text, event.from]), [["Thanks, keep going", "user"]]);
      } finally {
        waiting.kill();
      }
      assert.deepEqual(texts(catchup(seat.leader)), ["Progress: halfway through the numbers", "Thanks, keep going"]);
      assert.deepEqual(texts(catchup(seat.ada)), ["Thanks, keep going"]);

      if (mode === "council") {
        // Announced timing is recorded with the stage and shown as announced.
        board(seat.leader, "advance", "position", "Start", "--allow-missing");
        assert.match(status(), /Stage budget: 5 min, /);
        board(seat.leader, "timing", "30", "Take the time you need");
        const timing = facts();
        assert.match(render(timing), /Stage timing \(announced\): 30 min, until /);
        assert.equal(timing.minutes, 30);
        const refused = spawnSync(path.join(seat.ada, ".board", "board"), ["timing", "9", "hurry"], { cwd: seat.ada, encoding: "utf8" });
        assert.match(refused.stderr, /Only the facilitator announces timing/);
      } else {
        const denied = spawnSync(path.join(seat.ada, ".board", "board"), ["post", "--outcome", "done"], { cwd: seat.ada, encoding: "utf8" });
        assert.match(denied.stderr, /Only the lead posts the outcome/);
        board(seat.leader, "post", "--outcome", "Importer merged at abc1234; 12 of 12 checks pass; docs remain");
        assert.match(status(), /Outcome: Importer merged at abc1234; 12 of 12 checks pass; docs remain \(#\d+ in swarm\/r1\/talk\)/);
        assert.deepEqual(texts(catchup(seat.bo)), ["Importer merged at abc1234; 12 of 12 checks pass; docs remain"], "the lead's posts reach every worker");
        // Routine task traffic stays in the queue.
        const task = String(board(seat.leader, "assign", "ada", "Write the importer").task.id);
        board(seat.ada, "claim", task);
        board(seat.ada, "heartbeat", task, "Halfway");
        assert.deepEqual(catchup(seat.bo), []);
        assert.deepEqual(catchup(seat.leader), [], "a heartbeat does not wake the lead through talk");
      }
    });
  }
});
