import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { it } from "node:test";
import { advance, current, home, seal } from "../lib/council.mjs";

it("requires verified submissions, withholds positions until review, and supports retries", t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "council-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cfg = { dir: base, round: "demo", talk: "council/demo/talk", log: "council/demo/log",
    facilitator: "lead", seats: ["a","b"], roots: { a: base + "/a", b: base + "/b" } };
  const threads = [];
  const call = action => action === "read" ? { threads } : "posted";
  const next = (phase, cb = call) => advance(cfg, "lead", phase, "go", cb);
  fs.writeFileSync(base + "/phase", "position");
  const send = (profile, sealed) => {
    const local = home(cfg.roots[profile], cfg.round) + "/private";
    fs.mkdirSync(local, { recursive: true });
    const f = local + "/draft";
    const peer = profile === "a" ? "b" : "a";
    fs.writeFileSync(f, "## Recommendation\n" + profile + sealed + "\n## Evidence\nTest run\n## Counterexample\n### " + peer + "\nEdge case\n## Reopen\nNew data");
    const digest = seal(cfg, profile, sealed, f);
    threads.push({ message: { by: { profile }, labels: { sealed, digest } } });
    return local + "/" + sealed + ".sealed.md";
  };
  assert.throws(() => next("review"), /next phase/);
  assert.throws(() => send("a","review"), /Unexpected/);
  assert.throws(() => advance(cfg,"a","evaluation","go", call), /facilitator/);
  const a = send("a","position");
  assert.throws(() => next("evaluation"), /Waiting for b/);
  send("b","position");
  next("evaluation");
  assert.equal(fs.existsSync(base + "/released"), false);
  send("a","evaluation");
  send("b","evaluation");
  const original = fs.readFileSync(a, "utf8");
  fs.appendFileSync(a, "\nedited");
  assert.throws(() => next("review"), /Digest mismatch/);
  assert.throws(() => seal(cfg,"a","evaluation",a), /differs/);
  fs.writeFileSync(a, original);
  assert.throws(() => next("review", action => {
    if (action === "post") throw Error("offline");
    return call(action);
  }), /offline/);
  assert.equal(current(cfg),"evaluation");
  next("review");
  assert.equal(fs.readdirSync(base + "/released/review").length, 4);
  for (const stage of ["rebuttal","decision","closed"]) {
    if (stage !== "closed") for (const seat of cfg.seats) send(seat,current(cfg));
    next(stage);
  }
  assert.equal(current(cfg),"closed");
});
