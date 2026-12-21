import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { health, inbox } from "../lib/delivery.mjs";
import { progress } from "../lib/status-watch.mjs";
import { fixture, watchProcess } from "./fixture.mjs";
import { ok } from "./helpers.mjs";

test("progress separates launch latency, an unknown host, work and an actual tool mismatch", () => {
  const f = {
    mode: "council", round: "r1", phase: "kickoff", board: { online: true },
    rex: { sessionLabel: "Local QA", windowLabel: "Council r1" },
    questions: [{ id: "123", text: "Keep both?\x1b[2J", link: "http://127.0.0.1:4100/activity?thread=123" }],
    next: "Answer the question above.",
    seats: [
      { name: "a", state: "awaiting_check_in", waitingSeconds: 15 },
      { name: "b", state: "listening", joinedAt: 1, listener: { active: true, host: "unknown" } },
      { name: "c", state: "working", joinedAt: 1, work: { label: "received review 34s ago" } },
      { name: "d", state: "tool_mismatch" },
    ].map((s) => ({ assignment: { tool: "agy" }, listener: {}, ...s })),
  };
  const text = progress(f);
  assert.match(text, /Local QA · Council r1/);
  assert.match(text, /a · agy · awaiting check-in · 15s/);
  assert.match(text, /b · agy · joined · listening · host unverified/);
  assert.match(text, /c · agy · joined · working · received review 34s ago · listener paused/);
  assert.match(text, /d · agy · tool mismatch/);
  assert.match(text, /Waiting for you · #123 · Keep both\?.*thread=123/);
  assert.doesNotMatch(text, /\x1b/);
});

test("watch follows check-ins without taking a listener and Ctrl+C leaves the team running", async (t) => {
  const f = await fixture();
  const { ada } = f.round.roots;
  const view = watchProcess(f.start(f.root, ["status", "--watch"]));
  let listener;
  t.after(async () => { await view.stop(); await listener?.stop(); f.cleanup(); });
  await view.wait((s) => s.stdout.includes("Ctrl+C"));
  assert.match(view.stdout, /ada .*awaiting first join/);
  const box = inbox(f.round, "ada");
  assert.equal(fs.existsSync(box.lease), false);
  assert.equal(fs.existsSync(box.file), false);
  f.board(ada, "check");
  listener = watchProcess(f.start(ada, ["listen"]));
  await view.wait((s) => /ada .*joined · listening/.test(s.stdout), 15000);
  await view.stop("SIGINT");
  assert.equal(await view.closed, 0, view.detail());
  assert.equal(health(box).status, "listening");
  assert.doesNotMatch(view.stdout, /\x1b/);
  assert.match(f.cli(["status", "--watch", "--json"]).stderr, /Use huddle status/);
  assert.match(f.raw(f.root, ["status", "--json", "--watch"]).stderr, /Use huddle status/);
});

test("watch stops on Swarm closure and a fresh watch shows the saved outcome", async (t) => {
  const f = await fixture({ mode: "swarm", members: "boss,ada" });
  const { boss } = f.round.roots;
  const view = watchProcess(f.start(f.root, ["status", "--watch"]));
  t.after(async () => { await view.stop(); f.cleanup(); });
  await view.wait((s) => s.stdout.includes("Swarm r1 · open"));
  f.board(boss, "post", "--outcome", "Nothing needed");
  f.board(boss, "close");
  await view.wait((s) => s.done, 15000);
  assert.equal(await view.closed, 0, view.detail());
  assert.match(view.stdout, /Swarm r1 · closed[\s\S]*Outcome #\d+/);
  const result = ok(f.cli(["status", "--watch"], { timeout: 10000 })).stdout;
  assert.match(result, /ada .*closed/);
  assert.doesNotMatch(result, /disconnected|resume the .*chat/i);
});
