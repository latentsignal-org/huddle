import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { health, inbox } from "../lib/delivery.mjs";
import { writeJson } from "../lib/project.mjs";
import { fixture, watchProcess } from "./fixture.mjs";
import { git, KIT, ok } from "./helpers.mjs";
import { readJoin } from "../lib/round.mjs";
import { sessions } from "../lib/council.mjs";
import { checkSeat, checkSeats } from "../lib/verify.mjs";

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
    if (method === "chunk") assert.equal(batch.restartCommand, ".board/swarm/r1/board chunk --chunk 1000ms");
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
  f.board(f.root, "check", "--tool", "claude");
  assert.match(f.raw(f.root, ["check", "--tool", "agy"]).stderr, /facilitator's folder/);
  assert.equal(readJoin(f.round.dir).tool, "claude");
  f.board(f.root, "check", "--seat", "facilitator", "--tool", "agy");
  assert.equal(readJoin(f.round.dir).tool, "agy");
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

test("a misplaced member cannot join, listen or act as facilitator, and listener host comes from the process", async (t) => {
  const f = await fixture({ members: "codex,agy", prepare: false });
  t.after(f.cleanup);
  const mappings = {
    facilitator: { tool: "claude", interface: "cli" },
    agy: { tool: "agy", interface: "cli" },
  };
  writeJson(path.join(f.home, ".config/huddle/config.json"), { mappings });
  const setup = ok(f.cli(f.setup)).stdout;
  const { dir, roots } = f.round;
  const instruction = ".board/council/r1/board check --seat agy --tool agy";
  for (const output of [setup, ok(f.cli(["launch"])).stdout, ok(f.cli(["status"])).stdout]) {
    assert.ok(output.includes(roots.agy), output);
    assert.ok(output.includes(instruction), output);
    assert.match(output, /IsDaemon false.*ackCommand.*restartCommand/);
  }
  const fresh = f.board(roots.agy, "status", "--json");
  const seat = fresh.seats.find((row) => row.name === "agy");
  assert.equal(seat.state, "awaiting_first_join");
  assert.match(seat.recovery, /Open .* and paste/);
  const agy = fresh.launch.find((row) => row.seat === "agy");
  assert.equal(agy.folder, roots.agy);
  assert.equal(agy.manualCli, false);
  assert.ok(agy.joinPrompt.includes(instruction));
  const chair = f.board(f.root, "check", "--seat", "facilitator", "--tool", "claude");
  assert.equal(chair.recipe.tool, "claude");
  const saved = readJoin(dir);
  const wrong = f.raw(f.root, ["check", "--tool", "agy"]);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /Tool mismatch.*facilitator.*claude/);
  assert.ok(wrong.stderr.includes(roots.agy));
  assert.match(f.raw(f.root, ["check", "--seat", "agy", "--tool", "agy"]).stderr, /Seat mismatch/);
  assert.match(f.raw(roots.agy, ["check", "--seat", "agy", "--seat", "agy"]).stderr, /Use check/);
  f.env.AGY_AGENT = "1";
  for (const args of [["check"], ["catchup"], ["advance", "position", "oops", "--allow-missing"]]) {
    assert.match(f.raw(f.root, args).stderr, /Tool mismatch/);
  }
  assert.equal(f.board(roots.agy, "check", "--seat", "agy").recipe.tool, "agy");
  const batch = f.board(roots.agy, "wait", "--max-wait", "5s");
  const processing = f.board(f.root, "status", "--json");
  assert.equal(processing.seats.find((row) => row.name === "agy").listener.status, "processing");
  assert.equal(processing.readiness.gaps.some((gap) => gap.name === "agy"), false);
  assert.equal(processing.launch.find((row) => row.seat === "agy").busy, true);
  // Move only this disposable seat's emission outside the processing grace period.
  const box = inbox(f.round, "agy");
  const state = JSON.parse(fs.readFileSync(box.file, "utf8"));
  state.pending.find((item) => item.batchId === batch.batchId).emittedAt = new Date(Date.now() - 60000).toISOString();
  writeJson(box.file, state);
  const delayed = f.board(f.root, "status", "--json").seats.find((row) => row.name === "agy");
  assert.equal(delayed.state, "batch_pending");
  assert.match(delayed.recovery, /approval prompts/);
  assert.doesNotMatch(delayed.recovery, /paste|launch/);
  f.board(roots.agy, "ack", batch.batchId);
  assert.equal(health(box).status, "processing");
  assert.deepEqual(readJoin(dir), saved);
  assert.equal(fs.existsSync(path.join(dir, "facilitator.json")), false);
  delete f.env.AGY_AGENT;
  // Reproduce a polluted session left by a previous client.
  writeJson(path.join(dir, "_session.json"), { ...saved, tool: "agy" });
  f.env.CLAUDECODE = "1";
  const stream = watchProcess(f.start(f.root, ["listen"]));
  try {
    await stream.wait(() => health(inbox(f.round, "facilitator")).status === "listening");
    const status = f.board(f.root, "status", "--json");
    assert.equal(status.seats[0].listener.host, "claude");
    assert.deepEqual(status.seats[0].toolMismatch, { expected: "claude", observed: "agy" });
    assert.ok(status.readiness.gaps.some((g) => g.name === "facilitator" && g.status === "tool_mismatch"));
    assert.match(ok(f.cli(["status"])).stdout, /tool mismatch.*agy.*facilitator/);
    assert.equal(f.board(f.root, "check").recipe.tool, "claude");
    assert.equal(readJoin(dir).tool, "claude");
  } finally { await stream.stop(); }
});

test("a member must be able to create the shared lock before check records a join", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const { dir, roots } = f.round;
  const home = path.join(roots.ada, ".board/council/r1");
  // Restrict writes even when running as root in CI. Exercise the seat
  // check directly so a network denial cannot mask the filesystem failure.
  const module = pathToFileURL(path.join(f.round.runtime, "lib/check.mjs"));
  const result = f.command(roots.ada, process.execPath, [
    "--permission", "--allow-fs-read=*", "--allow-fs-write=" + roots.ada, "--allow-child-process",
    "--input-type=module", "--eval", `import { check } from ${JSON.stringify(module.href)};
      import fs from "node:fs";
      const cfg = JSON.parse(fs.readFileSync(0, "utf8"));
      try { check(cfg, "ada", "member", [], { phase: "kickoff" }); }
      catch (error) { console.error(error.message); process.exitCode = 1; }`,
  ], { input: JSON.stringify(f.round) });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /shared round lock.*one-time approval.*exact command.*Stop if refused.*check --seat ada/);
  assert.ok(result.stderr.includes(dir));
  assert.equal(readJoin(home), null);
  assert.equal(f.board(roots.ada, "check").seat, "ada");
  assert.ok(readJoin(home).joinedAt);
  assert.equal(fs.readdirSync(dir).some((name) => name.startsWith("_probe-")), false);
});

test("setup's parallel seat checks answer in order and report the first bad seat without a join", async (t) => {
  const f = await fixture();
  const home = process.env.HOME;
  process.env.HOME = f.home;
  t.after(() => { process.env.HOME = home; f.cleanup(); });
  const all = sessions(f.round);
  const seen = await checkSeats(all, f.round, 2);
  assert.deepEqual(seen.map((s) => s.seat), ["facilitator", "ada", "bo"]);
  assert.deepEqual(seen, all.map((session) => checkSeat(session, f.round)));
  assert.ok(f.board(f.root, "status", "--json").seats.every((s) => !s.joinedAt));
  // Both members now fail inside their launchers, after the saved files were verified.
  for (const seat of ["ada", "bo"]) f.command(f.round.roots[seat], "git", ["checkout", "-q", "-b", "elsewhere-" + seat]);
  await assert.rejects(checkSeats(all, f.round), /ada.*check failed: Cannot verify ada in r1/);
});
