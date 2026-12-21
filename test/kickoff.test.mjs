import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { advance, load, publishBrief, revise, timing } from "../lib/council.mjs";
import { health, inbox, readDelivery } from "../lib/delivery.mjs";
import { sha } from "../lib/evidence.mjs";
import { writeProject } from "../lib/project.mjs";
import { kickoffGuidance } from "../lib/setup.mjs";
import { fixture, watchProcess } from "./fixture.mjs";
import { freePort, ok, reviewDecision, stop } from "./helpers.mjs";

const status = (f) => JSON.parse(ok(f.cli(["status", "--json"])).stdout);
const report = (name, phase) => "## Recommendation\n" + phase + " " + name + "\n## Evidence\nObserved locally\n## Counterexample\n### " +
  (name === "ada" ? "bo" : "ada") + "\nEdge case\n## Reopen\nMore evidence\n";

test("a blank Council defers the brief deliberately and never starts a clock or launch at setup", async (t) => {
  const f = await fixture({ prepare: false, args: ["--defer-brief"] });
  t.after(f.cleanup);
  for (const args of [[], ["--defer-brief", "--plan", "draft"], ["--defer-brief", "--objective", "question"],
    ["--objective", " "], ["--defer-brief=false"]]) {
    assert.equal(f.cli(["--council", "--agents", "ada,bo", ...args, "--confirm"]).status, 1);
  }
  assert.equal(f.cli(["--swarm", "--defer-brief", "--confirm"]).status, 1);
  const preview = ok(f.cli(f.setup.slice(0, -1)));
  assert.match(preview.stdout, /Discuss with the facilitator/);
  assert.equal(fs.existsSync(path.join(f.root, ".board")), false);
  ok(f.cli(f.setup));
  const c = f.round;
  const chair = f.root;
  const { ada } = c.roots;
  assert.equal(c.briefStatus, "awaiting_user");
  assert.equal(c.briefSHA256, undefined);
  assert.equal(fs.existsSync(path.join(c.dir, "brief.md")), false);
  const before = status(f);
  assert.equal(before.phase, "kickoff");
  assert.equal(before.due, undefined);
  assert.equal(before.submitted, null);
  assert.ok(before.seats.every((s) => s.joinedAt === null));
  assert.ok(Number.isFinite(Date.parse(before.observedAt)));
  const fresh = before.seats.find((s) => s.name === "ada");
  assert.equal(fresh.state, "awaiting_first_join");
  assert.match(fresh.recovery, /Open .* and paste/);
  assert.match(f.raw(chair, ["revise", "Too early"]).stderr, /only during decision/);
  const member = f.board(ada, "check");
  assert.equal(member.brief, null);
  assert.ok(!member.permissions.some((p) => p.startsWith("seal")));
  const leader = f.board(chair, "check");
  assert.match(fs.readFileSync(leader.prompt, "utf8"), /What would you like the Council to help you decide, and what would a useful answer look like\?/);
  for (const [cwd, ...args] of [[ada, "brief", "-"], [chair, "brief", "-"], [chair, "brief", "missing"],
    [chair, "timing", "5", "Now"], [ada, "seal", "kickoff", "draft"], [ada, "seal", "position", "draft"],
    [chair, "advance", "position", "go", "--allow-missing"], [ada, "advance", "position", "go"]]) {
    assert.equal(f.raw(cwd, args, { input: " \n" }).status, 1, args.join(" "));
  }
  const prompt = fs.readFileSync(leader.prompt, "utf8");
  assert.match(prompt, /skip the interview/);
  assert.match(prompt, /only to the experiment or also to production/);
  assert.match(prompt, /revise 'updated decision and reason'/);
  const input = "# Confirmed\r\n\r\nRevised decision 🛠️\r\n";
  const ready = JSON.parse(ok(f.raw(chair, ["brief", "-"], { input })).stdout);
  assert.equal(ready.briefSHA256, sha(input));
  assert.equal(fs.readFileSync(ready.brief, "utf8"), input);
  assert.equal(f.board(chair, "brief", ready.brief).id, ready.id);
  assert.equal(f.raw(chair, ["brief", "-"], { input: "changed" }).status, 1);
  assert.equal(status(f).due, undefined);
  assert.match(f.raw(chair, ["advance", "position", "go"]).stderr, /Missing joins bo.*--allow-missing/);
  const announcement = f.board(chair, "advance", "position", "go", "--allow-missing");
  assert.match(announcement.message.text, /Proceeding with warning/);
  const opened = status(f);
  assert.equal(opened.minutes, 5);
  assert.equal(opened.phase, "position");
  f.board(chair, "advance", "position", "go", "--allow-missing");
  assert.equal(status(f).due, opened.due);
  assert.match(f.raw(chair, ["advance", "evaluation", "go"]).stderr, /Waiting for ada/);
  const batch = f.board(ada, "catchup");
  const pending = status(f).seats.find((s) => s.name === "ada");
  assert.equal(pending.state, "batch_pending");
  assert.match(pending.recovery, /approval prompts.*acknowledge handled items/);
  assert.equal(batch.items.filter((item) => item.labels.brief || item.labels.brief_link).length, 1);
  const file = path.join(ada, "draft");
  fs.writeFileSync(file, report("ada", "position"));
  f.board(ada, "seal", "position", file);
  assert.deepEqual(readDelivery(inbox(f.round, "ada")).pending.map((b) => b.batchId), [batch.batchId]);
  assert.equal(f.board(ada, "catchup").batchId, batch.batchId);
  assert.match(f.raw(chair, ["advance", "evaluation", "go"]).stderr, /Waiting for bo/);
  fs.appendFileSync(ready.brief, "tamper");
  assert.match(f.raw(ada, ["check"]).stderr, /pinned digest/);
  assert.match(f.cli(["status"]).stderr, /pinned digest/);
});

test("lost publication responses reconcile to one announcement and one link with fixed bytes", async (t) => {
  const f = await fixture({ args: ["--objective", "Ask me about my goals"] });
  t.after(f.cleanup);
  const c = f.round;
  assert.equal(c.setup.kind, "guidance");
  assert.equal(c.briefStatus, "awaiting_user");
  const body = Buffer.from("# Approved\n\nExact bytes\n");
  const newPort = await freePort();
  stop(f.project.boardPid);
  ok(f.cli(["resume", "--port", String(newPort)]));
  assert.notEqual(c.inspector, f.project.inspector);
  const call = (...args) => f.vb("facilitator", ...args);
  const lose = (what) => (...args) => {
    const response = call(...args);
    if (args[0] === what) throw Error("lost " + what);
    return response;
  };
  const member = c.roots.ada;
  const receive = () => {
    const batch = f.board(member, "catchup");
    if (batch.batchId) f.board(member, "ack", batch.batchId);
    return batch.events;
  };
  receive();
  for (const step of ["post", "reply"]) {
    assert.throws(() => publishBrief(c, "facilitator", body, lose(step)), /lost/);
    assert.deepEqual(receive(), [], "an uncommitted brief must not wake a member");
    const partial = status(f);
    assert.equal(partial.phase, "kickoff");
    assert.equal(partial.briefStatus, "publishing");
    assert.match(partial.next, /Finish publishing/);
    assert.throws(() => publishBrief(c, "facilitator", Buffer.from("different"), call), /differs/);
    assert.equal(f.raw(f.root, ["advance", "position", "go", "--allow-missing"]).status, 1);
  }
  publishBrief(c, "facilitator", body, call);
  assert.equal(receive().filter((item) => item.labels.brief).length, 1);
  assert.deepEqual(receive(), []);
  assert.equal(call("read", c.talk).threads.filter((row) => row.message.labels.brief).length, 1);
  const links = call("read", c.threads.user).replies;
  assert.equal(links.length, 1);
  assert.ok(links[0].text.includes(f.project.inspector + "activity?thread=" + f.round.threads.brief));
  assert.throws(() => advance(c, "facilitator", "position", "start", lose("post"), null, true), /lost/);
  f.board(f.root, "post", "--to", "ada", "Separate question");
  const before = receive();
  assert.ok(before.some((i) => i.text.includes("Separate question")));
  assert.equal(before.some((i) => i.labels.phase === "position"), false);
  assert.deepEqual(timing(c, "kickoff"), {});
  assert.equal(status(f).phase, "kickoff");
  assert.throws(() => advance(c, "facilitator", "position", "changed", call, null, true), /original/);
  const pending = call("read", c.talk).threads.find((row) => row.message.labels.phase === "position").message;
  assert.ok(!f.board(member, "read").threads.some((row) => row.message.id === pending.id));
  assert.match(f.raw(member, ["read", pending.id]).stderr, /pending/);
  const resumed = Date.now();
  advance(load(c.dir), "facilitator", "position", "start", call, null, true);
  assert.ok(Date.parse(timing(c, "position").due) >= resumed + 5 * 60000);
  assert.equal(f.board(member, "read", pending.id).message.id, pending.id);
  assert.equal(receive().filter((item) => item.labels.phase === "position").length, 1);
  assert.deepEqual(receive(), []);
  assert.equal(call("read", c.talk).threads.filter((row) => row.message.labels.phase === "position").length, 1);
  const record = path.join(c.dir, "_advances", "position.json");
  fs.renameSync(record, record + ".saved");
  assert.match(status(f).timingError, /opening record/);
  fs.writeFileSync(record, "{");
  assert.match(status(f).timingError, /Cannot read/);
});

for (const kind of ["deferred", "file"]) test(kind + " Council reaches an outcome with independent evidence and dissent", async (t) => {
  const f = await fixture({ prepare: false, args: kind === "file" ? ["--plan", "choice.md"] : ["--defer-brief"] });
  const streams = [];
  t.after(async () => { for (const stream of streams) await stream.stop(); f.cleanup(); });
  const bytes = Buffer.from("# Choose a format\r\n\r\nKeep original bytes.\r\n");
  const source = path.join(f.root, "choice.md");
  fs.writeFileSync(source, bytes);
  ok(f.cli(f.setup));
  const c = f.round;
  const b = f.board;
  if (kind === "deferred") b(f.root, "brief", source);
  assert.deepEqual(fs.readFileSync(source), bytes);
  for (const [seat, root] of Object.entries(c.roots)) {
    const check = b(root, "check");
    assert.deepEqual(fs.readFileSync(check.brief), bytes);
    assert.equal(check.baseline, c.baseline);
    const stream = watchProcess(f.start(root, ["listen"]));
    streams.push(stream);
    await stream.wait(() => health(inbox(c, seat)).status === "listening");
  }
  b(f.root, "advance", "position", "Start");
  for (const stream of streams) await stream.stop();
  for (const [phase, next] of [["position", "evaluation"], ["evaluation", "review"], ["review", "rebuttal"], ["rebuttal", "decision"]]) {
    for (const seat of c.seats) {
      const file = path.join(c.roots[seat], ".board/council/r1/private", phase + ".md");
      fs.writeFileSync(file, report(seat, phase));
      b(c.roots[seat], "seal", phase, file);
    }
    b(f.root, "advance", next, "Continue");
    if (phase === "position") assert.equal(fs.existsSync(path.join(c.dir, "released")), false);
  }
  assert.equal(f.raw(c.roots.ada, ["seal", "decision", source]).status, 1);
  const close = (input) => f.raw(f.root, ["advance", "closed", "-"], { input });
  const outcome = "Choose A. Here's ada's dissent.\nSee released/review. Reopen after the pilot.";
  assert.match(close(" \n").stderr, /notice/);
  assert.match(close(outcome).stderr, /Waiting for ada, bo to acknowledge decision/);
  const ada = reviewDecision(c.roots.ada, b);
  const bo = reviewDecision(c.roots.bo, b);
  const { decision } = status(f);
  assert.deepEqual(decision.pending, c.seats);
  assert.ok(ada.items.some((item) => item.messageId === decision.id));
  b(c.roots.ada, "post", "Dissent: coverage is incomplete.");
  b(c.roots.ada, "ack", ada.batchId);
  assert.match(close(outcome).stderr, /Waiting for bo to acknowledge/);
  assert.equal(fs.existsSync(path.join(c.dir, "_advances/closed.json")), false);
  assert.deepEqual(status(f).decision.pending, ["bo"]);
  // Clear ordinary receipts and dissent before waiting for a local ack.
  function drainFacilitator() {
    for (let i = 0; i < 20; i++) {
      const batch = b(f.root, "catchup");
      if (!batch.batchId) return;
      assert.ok(!batch.items.some((item) => item.type === "council.acknowledged"));
      b(f.root, "ack", batch.batchId);
    }
    assert.fail("facilitator inbox did not drain");
  }
  drainFacilitator();
  const waiting = watchProcess(f.start(f.root, ["chunk", "--chunk", "15s"]));
  streams.push(waiting);
  await waiting.wait(() => health(inbox(c, "facilitator")).status === "listening");
  b(c.roots.bo, "ack", bo.batchId);
  await waiting.wait((s) => s.done);
  assert.equal(await waiting.closed, 0, waiting.detail());
  const notified = JSON.parse(waiting.stdout);
  assert.equal(notified.items[0].type, "council.acknowledged");
  assert.deepEqual(b(f.root, "ack", notified.batchId).ids, []);
  if (kind === "deferred") {
    const notice = "No hosted services in production. Choose A locally.";
    assert.match(f.raw(c.roots.ada, ["revise", notice]).stderr, /Only the facilitator/);
    const due = status(f).due;
    assert.throws(() => revise(c, "facilitator", notice, (...args) => {
      f.vb("facilitator", ...args);
      throw Error("lost result");
    }), /lost result/);
    assert.match(close(outcome).stderr, /interrupted revision/);
    assert.match(f.raw(f.root, ["revise", "Different"]).stderr, /identical notice/);
    const update = JSON.parse(ok(f.raw(f.root, ["revise", "-"], { input: notice + "\n" })).stdout);
    assert.equal(b(f.root, "revise", notice).message.id, update.message.id);
    const after = status(f);
    assert.equal(after.due, due);
    assert.deepEqual(after.decision.ids, [decision.id, update.message.id]);
    assert.deepEqual(after.decision.pending, c.seats);
    for (const seat of c.seats) {
      assert.match(close(outcome).stderr, /acknowledge decision notices/);
      const batch = b(c.roots[seat], "catchup");
      assert.deepEqual(batch.items.filter((i) => i.labels.revision).map((i) => i.messageId), [update.message.id]);
      if (seat === "ada") b(c.roots.ada, "reply", update.message.id, "Dissent remains.");
      b(c.roots[seat], "ack", batch.batchId);
    }
    b(f.root, "post", "Thanks for the clarification.");
    assert.deepEqual(status(f).decision.pending, []);
    // Revisions require their own acknowledgments and a new notice.
    const events = [];
    for (let i = 0; i < 6; i++) {
      const batch = b(f.root, "catchup");
      if (!batch.batchId) break;
      events.push(...batch.items.filter((item) => item.kind === "readiness"));
      b(f.root, "ack", batch.batchId);
    }
    assert.deepEqual(events.map((item) => item.key), ["decision:" + update.message.id]);
    assert.deepEqual(fs.readFileSync(path.join(c.dir, "brief.md")), bytes);
  }
  const closed = JSON.parse(ok(close(outcome + "\n")).stdout);
  assert.equal(closed.message.text, "closed · " + outcome);
  assert.equal(b(f.root, "advance", "closed", outcome).message.id, closed.message.id);
  const result = status(f);
  assert.equal(result.phase, "closed");
  assert.equal(result.due, undefined);
  assert.match(result.outcome.body, /Reopen after/);
  assert.equal(result.outcomeId, closed.message.id);
  assert.equal(result.readiness, null);
  assert.ok(result.seats.every((s) => s.state === "closed" && !s.recovery));
  assert.equal(result.launch, undefined);
  assert.equal(b(c.roots.bo, "status", "--json").seats[0].state, "closed");
  const terminal = ok(f.cli(["status"])).stdout;
  assert.match(terminal, /facilitator · .*closed/);
  assert.doesNotMatch(terminal, /disconnected|check.in|not joined|listener paused|Reply in/);
  f.vb(null, "post", "user", "Later broadcast");
  assert.deepEqual(status(f).lastFromUser, result.lastFromUser);
  assert.equal(f.raw(f.root, ["timing", "1", "hurry"]).status, 1);
  assert.equal(b(c.roots.ada, "wait").status, "closed");
});

test("explicit scoping requests defer the brief without swallowing concrete decisions", () => {
  for (const ask of ["Interview me first", "Help me define the question.", "Please ask me about my goals first!"])
    assert.ok(kickoffGuidance(ask), ask);
  for (const ask of ["Help me decide between A and B", "Interview me first or survey users?", "Define the question for our survey"])
    assert.ok(!kickoffGuidance(ask), ask);
});

test("a retry after round creation refuses changed choices before changing Git or pending state", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const c = f.round;
  const pending = { mode: c.mode, round: c.round, members: c.seats, lead: null, assignments: c.assignments,
    objective: "Compare designs", plan: null, deferBrief: false };
  writeProject({ ...f.project, state: "setting-up", pending, current: null, rounds: {} });
  const branches = () => ok(f.command(f.root, "git", ["branch", "--list"])).stdout;
  const before = branches();
  for (const [from, to] of [["ada,bo", "ada,cy"], ["Compare designs", "Changed"]]) {
    assert.match(f.cli(f.setup.map((s) => s === from ? to : s)).stderr, /original team/);
    assert.deepEqual(f.project.pending, pending);
    assert.equal(branches(), before);
  }
  ok(f.cli(f.setup));
  assert.equal(f.project.current, c.round);
});
