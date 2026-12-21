import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fixture } from "./fixture.mjs";
import { git, KIT, ok } from "./helpers.mjs";
import { readJoin } from "../lib/round.mjs";

test("check distinguishes a recipe from verified wake and leaves the observer read-only", async (t) => {
  const f = await fixture({ mode: "swarm" });
  t.after(f.cleanup);
  const { bo } = f.round.roots;
  const home = path.join(bo, ".board/swarm/r1");
  assert.equal(readJoin(home), null);
  const observer = f.board(f.root, "check");
  assert.equal(observer.recipe, null);
  assert.deepEqual(observer.permissions, ["check", "status", "read"]);
  assert.equal(readJoin(f.round.dir), null);
  assert.equal(f.raw(f.root, ["listen"]).status, 1);
  for (const [tool, method] of Object.entries({ claude: "wait", codex: "chunk", agy: "wait", gemini: "wait", pi: "catchup" })) {
    const checked = f.board(bo, "check", "--tool", tool);
    assert.equal(checked.recipe.wake, "unverified");
    assert.equal(checked.recipe.command, ".board/swarm/r1/board " + method);
    assert.equal(checked.userThread, f.round.threads.user);
    assert.equal(readJoin(home).tool, tool);
    assert.equal(checked.channels.includes(f.round.queues.bo), true);
    const result = f.raw(bo, [method, ...(method === "chunk" ? ["--chunk", "1s"] : [])]);
    assert.equal(result.status, 0, result.stderr);
    const batch = JSON.parse(result.stdout);
    assert.ok(batch.items.length > 0);
  }
  assert.equal(f.raw(bo, ["check", "--tool", "unknown"]).status, 1);
});

for (const mode of ["council", "swarm"]) test("upgrade maintains original " + mode + " launchers and custom skills",
  { skip: process.env.HUDDLE_LEGACY_KIT ? false : "set HUDDLE_LEGACY_KIT to a clean v0.1.0 kit" }, async (t) => {
    const f = await fixture({ mode, kit: process.env.HUDDLE_LEGACY_KIT });
    t.after(f.cleanup);
    const old = f.round;
    const { ada, bo } = old.roots;
    const command = path.join(bo, ".board", mode, "r1", "board");
    const run = (...args) => JSON.parse(ok(f.command(bo, command, args)).stdout);
    assert.equal(run("check").recipe, undefined);
    run("catchup");
    const skill = (root) => path.join(root, ".agents/skills/swarm-board/SKILL.md");
    const original = fs.readFileSync(skill(bo));
    fs.appendFileSync(skill(ada), "\nCustom procedure\n");
    const wip = path.join(ada, "uncommitted.txt");
    fs.writeFileSync(wip, "keep");
    const files = [command, command + ".mjs", path.join(path.dirname(command), "prompt.md"),
      path.join(old.dir, "config.json"), path.join(path.dirname(command), "bo.json"), wip, skill(ada)];
    const snapshot = () => files.map((p) => fs.readFileSync(p));
    const before = snapshot();
    const next = ["new", "--council", "--agents", "ada,bo", "--objective", "Next"];
    ok(f.cli(next, {}, KIT));
    assert.deepEqual(snapshot(), before);
    ok(f.cli([...next, "--confirm"], {}, KIT));
    assert.deepEqual(snapshot(), before);
    assert.notDeepEqual(fs.readFileSync(skill(bo)), original);
    assert.equal(run("check").recipe, undefined);
    assert.equal(f.board(bo, "check", "--tool", "codex").recipe.method, "chunk");
  });

test("pinned commands cannot join, consume or post from another checkout or branch", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const { ada, bo } = f.round.roots;
  const home = path.join(ada, ".board/council/r1");
  const pinned = path.join(home, "board");
  for (const args of [["check"], ["catchup"], ["post", "unexpected"]]) {
    assert.equal(f.command(bo, pinned, args).status, 1, args.join(" "));
  }
  git(ada, "switch", "-c", "unrelated");
  for (const args of [["check"], ["catchup"], ["post", "unexpected"]]) {
    const result = f.command(ada, pinned, args);
    assert.equal(result.status, 1, args.join(" "));
    assert.match(result.stderr, /checkout and branch/);
  }
  assert.equal(readJoin(home), null);
  assert.equal(fs.existsSync(path.join(home, "ada.json")), false);
  assert.doesNotMatch(JSON.stringify(f.board(f.root, "read")), /unexpected/);
  git(ada, "switch", f.round.branches.ada);
  assert.equal(f.board(ada, "check").seat, "ada");
});
