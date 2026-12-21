import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { it } from "node:test";
import { advance, announce, home, seal, timing } from "../lib/council.mjs";
import { digest, readTree } from "../lib/evidence.mjs";
import { filterMentionWarnings, mentionsProfile } from "../lib/mentions.mjs";

const summary = "## Recommendation\nTest a second domain\n## Evidence\nLocal run\n## Counterexample\nNames changed\n## Reopen\nNew data";
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "kit council "));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, "primary");
  const seats = ["one", "two", "three"];
  const cfg = { version: 2, dir, round: "trial", seats, roots: { lead: dir }, facilitator: "lead",
    budgets: { position: 5 }, talk: "council/trial/talk", log: "council/trial/log" };
  fs.mkdirSync(dir);
  fs.writeFileSync(dir + "/phase", "position");
  const file = dir + "/summary.md";
  fs.writeFileSync(file, summary);
  const threads = [];
  const call = action => action === "read" ? { threads } : "posted";
  const next = (stage, cb = call) => advance(cfg, "lead", stage, "go", cb);
  for (const seat of seats) {
    cfg.roots[seat] = path.join(base, seat);
    fs.mkdirSync(home(cfg.roots[seat], cfg.round) + "/private", { recursive: true });
  }
  const send = (profile, sealed, probe) => {
    const digest = seal(cfg, profile, sealed, file, probe);
    threads.push({ message: { by: { profile }, labels: { sealed, digest } } });
  };
  return { base, cfg, dir, file, next, send, call };
}

it("keeps code and package references quiet while recognizing actual local mentions", () => {
  assert(!mentionsProfile("`@worker` @scope/worker and ```js\n@worker\n```", "worker", "alice"));
  assert(mentionsProfile("hey @alice/worker.", "worker", "alice"));
  assert(mentionsProfile("@[local:user:alice+worker]", "worker", "alice"));
  const result = { warnings: ["@scope/worker", "@alice/missing", "@code", "@missing"].map(message =>
    ({ reason: "unknown_mention", message })) };
  assert.deepEqual(filterMentionWarnings(result, "@scope/worker @alice/missing `@code` @missing", "alice")
    .warnings.map(w => w.message), ["@alice/missing", "@missing"]);
  assert(!mentionsProfile("someone@worker.net @workers", "worker", "alice"));
});

it("releases nothing when an advance is refused or its notice cannot be posted, and records timing only once it is announced", t => {
  const { cfg, dir, next, send, call } = fixture(t);
  for (const seat of cfg.seats) send(seat, "position");
  next("evaluation");
  for (const seat of cfg.seats) send(seat, "evaluation");
  const released = path.join(dir, "released", "review");
  // The stage, what peers can read, and the timing status shows.
  const state = () => [fs.readFileSync(dir + "/phase", "utf8"), fs.existsSync(released), fs.existsSync(released + ".sha256"), fs.existsSync(dir + "/timing.json")];

  // A request that cannot succeed is refused before anything is released.
  for (const minutes of ["0", "soon", "1441"]) {
    assert.throws(() => advance(cfg, "lead", "review", "go", call, minutes), /whole number of minutes from 1 to 1440/);
    assert.deepEqual(state(), ["evaluation", false, false, false], "--minutes " + minutes);
  }
  assert.throws(() => advance(cfg, "lead", "rebuttal", "go", call), /Expected the next phase after evaluation/);
  assert.deepEqual(state(), ["evaluation", false, false, false]);

  // The notice cannot be posted: the stage goes back, and the release made for it is taken back with it.
  const posted = [];
  const down = (action, ...rest) => {
    if (action === "post") throw Error("the Board went away");
    return call(action, ...rest);
  };
  assert.throws(() => advance(cfg, "lead", "review", "go", down, "45"), /the Board went away/);
  assert.deepEqual(state(), ["evaluation", false, false, false]);
  assert.ok(!fs.existsSync(dir + "/advance.lock"));

  // The same request again goes through whole.
  const up = (action, ...rest) => {
    if (action === "post") posted.push(rest);
    return call(action, ...rest);
  };
  advance(cfg, "lead", "review", "go", up, "45");
  assert.deepEqual(state(), ["review", true, true, true]);
  assert.equal(fs.readdirSync(released).filter(name => name.endsWith(".md")).length, 6, "three positions and three evaluations");
  assert.equal(posted.length, 1);
  assert.match(posted[0][1], /^review · go\nTiming: 45 minutes\nShared files: /);
  assert.deepEqual([timing(cfg, "review").minutes, timing(cfg, "review").announced], [45, true]);

  // Timing that could not be announced is not shown as announced.
  assert.throws(() => announce(cfg, "review", "30", "wrap up", down), /the Board went away/);
  assert.equal(timing(cfg, "review").minutes, 45);
  announce(cfg, "review", "30", "wrap up", call);
  assert.equal(timing(cfg, "review").minutes, 30);
});

it("rejects unsafe probe entries, short reviews, and excessive reports", t => {
  const { base, cfg, file, next, send } = fixture(t);
  const unsafe = base + "/unsafe";
  fs.mkdirSync(unsafe);
  fs.symlinkSync(file, unsafe + "/link");
  assert.throws(() => readTree(unsafe), /without links/);
  assert.equal(timing(cfg, "position").overdue, false);
  fs.writeFileSync(file, "skip");
  assert.throws(() => send("one", "position"), /template/);
  fs.writeFileSync(file, summary);
  for (const seat of cfg.seats) send(seat, "position");
  next("evaluation");
  for (const seat of cfg.seats) send(seat, "evaluation");
  next("review");
  assert.throws(() => send("one", "review"), /Add a "### two" heading with what you tried and what happened/);
});

it("counts words exactly: 450 seals, 451 is told the count, the limit and where the detail goes", t => {
  const { file, send } = fixture(t);
  const count = (text) => text.trim().split(/\s+/).length;
  const padded = (total) => summary + " word".repeat(total - count(summary));
  fs.writeFileSync(file, padded(451));
  assert.equal(count(fs.readFileSync(file, "utf8")), 451);
  assert.throws(() => send("one", "position"),
    /^Error: 451 words, limit 450\. Keep the summary and move the detail into an evidence bundle: seal position FILE\.md DIR releases every file in DIR with the report\.$/);
  fs.writeFileSync(file, padded(450));
  send("one", "position");
});

it("accepts a review whose peer headings sit directly under Counterexample", t => {
  const { cfg, file, next, send } = fixture(t);
  for (const seat of cfg.seats) send(seat, "position");
  next("evaluation");
  for (const seat of cfg.seats) send(seat, "evaluation");
  next("review");
  const review = (peers) => "## Recommendation\nKeep it\n## Evidence\nLocal run\n## Counterexample\n" + peers + "## Reopen\nNew data";
  fs.writeFileSync(file, review("### two\nRenamed the inputs; it held\n### three\nEmptied the cache; it held\n"));
  send("one", "review");
  // A peer heading with nothing under it, and a section with nothing in it, are still refused.
  fs.writeFileSync(file, review("### one\n### three\nEmptied the cache; it held\n"));
  assert.throws(() => send("two", "review"), /Add a "### one" heading with what you tried/);
  fs.writeFileSync(file, review(""));
  assert.throws(() => send("two", "review"), /The section "## Counterexample" is missing or empty/);
  fs.writeFileSync(file, review("Tried both.\n\n### one\nRenamed the inputs; it held\n### three\nEmptied the cache; it held\n"));
  send("two", "review");
});

it("releases probe bundles with the reports and detects a changed release", t => {
  const { base, cfg, dir, file, next, send } = fixture(t);
  for (const seat of cfg.seats) send(seat, "position");
  next("evaluation");
  for (const seat of cfg.seats) {
    const probe = path.join(base, "probe-" + seat);
    fs.mkdirSync(probe);
    fs.writeFileSync(probe + "/run.sh", "echo " + seat + "\n", { mode: 0o755 });
    send(seat, "evaluation", probe);
  }
  next("review");
  const released = path.join(dir, "released", "review");
  assert.equal(fs.readFileSync(path.join(released, "probes", "two", "run.sh"), "utf8"), "echo two\n");
  assert.ok(fs.existsSync(path.join(released, "position-one.md")));
  assert.ok(!fs.existsSync(path.join(released, "matrix.json")), "no scoring output");
  fs.writeFileSync(file, summary + "\n### one\nTried it\n### two\nTried it\n### three\nTried it\n");
  for (const seat of cfg.seats) send(seat, "review");
  fs.chmodSync(path.join(released, "position-one.md"), 0o600);
  fs.writeFileSync(path.join(released, "position-one.md"), "tampered");
  assert.throws(() => next("rebuttal"), /Released evidence changed/);
  fs.chmodSync(released + ".sha256", 0o600);
  fs.writeFileSync(released + ".sha256", digest(readTree(released, Infinity)));
  assert.throws(() => next("rebuttal"), /Released evidence changed/);
});
