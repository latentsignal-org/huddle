import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { launchPlan } from "../lib/launch-plan.mjs";
import { review } from "../lib/review.mjs";
import { launchNotes, launchTeam, openCount, teamTerminal } from "../lib/team-launch.mjs";
import { assignments } from "../lib/launch-state.mjs";
import { rexAdapter, rexRecord, replacementSplit, rexSplit } from "../lib/rex.mjs";
import { writeJson } from "../lib/project.mjs";
import { JOIN, joinInstruction } from "../lib/setup.mjs";
import { CANCEL } from "../lib/ui.mjs";
import { launchFixture } from "./launch-fixture.mjs";
import { fixture } from "./fixture.mjs";
import { KIT, ok } from "./helpers.mjs";

const id = (kind, n) => kind + ":01234567-1234-7123-8123-" + String(n).padStart(12, "0");
const block = (n) => id("block", n);

// The fake Rex server starts only the requested literal argv in a disposable
// PTY. Each fake agent verifies its own seat using the real pinned launcher.
const fakeRex = `
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { LOG, PTY, REX_BLOCK, REX_SERVER, REX_CLIENT, FAIL, LIVE } = process.env;
const args = process.argv.slice(2);
const [auto, timeout, cmd, sub] = args;
const arg = (flag) => args[args.indexOf(flag) + 1];
const id = ${id.toString()};
const session_id = id("session", REX_BLOCK ? 1 : 2);
const window_id = id("window", 1);
const prior = fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").trim().split("\\n").map(JSON.parse) : [];
fs.appendFileSync(LOG, JSON.stringify({ args, REX_SERVER, REX_CLIENT }) + "\\n");
if (auto !== "--autostart=false" || !timeout.startsWith("--timeout=")) process.exit(2);
const out = (obj) => console.log(JSON.stringify(obj));
if (cmd === "whoami") {
  if (FAIL === "offline") process.exit(4);
  out({ session_id, block_id: FAIL === "caller" ? id("block", 98) : REX_BLOCK });
} else if (cmd === "ls") {
  out({ sessions: [{ session_id, label: "Local QA" }] });
} else if (cmd === "client" && sub === "ls") {
  const app = { client_id: id("client", 1), info: { kind: "app", platform: "macos" },
    principal: { kind: "peer", transport: "unix" }, connection_state: "connected" };
  const second = { ...app, client_id: id("client", 2) };
  if (FAIL !== "ambiguous") second.principal = { transport: "tcp" };
  out({ clients: [app, second, { info: { kind: "cli" } }] });
} else if (cmd === "-C") {
  process.exit(1); // Remote Control disabled
} else if (cmd === "focus") {
} else if (cmd === "block" && sub === "ls") {
  if (FAIL === "list") { console.log("???"); process.exit(0); }
  const live = LIVE || FAIL === "moved";
  const missing = fs.existsSync(LOG + ".returned") ? 0 : Number(process.env.MISSING);
  const ids = [1, 2, 3, 4].filter((n) => live && n !== missing).map((n) => id("block", n));
  if (args.includes("--all")) {
    for (const id of ids) console.log(id);
  } else if (arg("-w") === window_id && arg("-s") === session_id) {
    out({ blocks: ids.map((block_id) => ({ block_id, window_id: FAIL === "tab" ? id("window", 9) : window_id })) });
  } else process.exit(3);
} else if (cmd === "window" && sub === "ls") {
  if (LIVE) console.log(window_id);
} else if (cmd === "block" && sub === "rename") {
} else if (cmd === "do") {
  process.exit(1); // Remote Control disabled
} else if (cmd === "new" || cmd === "split" || (cmd === "window" && sub === "new")) {
  if (FAIL === cmd) { console.log("invalid response"); process.exit(0); }
  const n = 1 + prior.filter(({ args }) => args.includes("--shell=none")).length;
  const block = id("block", n);
  const argv = args.slice(args.indexOf("--") + 1);
  const cwd = arg("--cwd");
  const env = { ...process.env, REX_BLOCK: block, BOARD_PROFILE: "stale", BOARD_URL: "stale", HUDDLE_VERIFY: "1" };
  const job = spawnSync("python3", [PTY], { input: JSON.stringify({ clean: true, cwd, env, argv }), encoding: "utf8" });
  if (job.status !== 0 || JSON.parse(job.stdout).exit !== 0) {
    fs.writeFileSync(LOG + ".error", job.stderr + job.stdout);
    process.exit(1);
  }
  const window = { window_id, block_ids: [block] };
  if (cmd === "new") out({ session_id, initial_windows: [window] });
  else if (cmd === "split") out({ anchor_id: arg("-b"), block_ids: [block] });
  else out(window);
} else process.exit(2);
`;
const agent = `
const { BOARD_PROFILE: seat, BOARD_URL: url, REX_BLOCK: block, HUDDLE_TEST_LOG: log, SKIP } = process.env;
const tool = require("node:path").basename(process.argv[1]);
require("node:fs").appendFileSync(log, JSON.stringify({ seat, tool, block, url, cwd: process.cwd(), args: process.argv.slice(2) }) + "\\n");
if (SKIP !== seat) require("node:child_process").execFileSync(".board/board", ["check", "--seat", seat, "--tool", tool]);
`;

async function team(t, mode = "council", defer = false) {
  const f = await fixture({ mode, prepare: false, members: mode === "council" ? "claude,codex,agy" : "claude,agy,gemini",
    args: [...(defer ? ["--defer-brief"] : ["--objective", "Local test"]), "--worktrees-dir", "../team & $ (測試)"] });
  t.after(f.cleanup);
  for (const name of ["claude", "codex", "agy", "gemini"]) f.fake(name, agent);
  const home = process.env.HOME;
  process.env.HOME = f.home;
  t.after(() => { process.env.HOME = home; });
  writeJson(path.join(f.home, ".config/huddle/config.json"), { mappings: { facilitator: { tool: "codex", interface: "cli" } } });
  const env = { ...f.env, LOG: path.join(f.home, "rex.jsonl"), PTY: path.join(KIT, "test/pty-run.py"),
    HUDDLE_REX_BIN: f.fake("fake rex", fakeRex), REX_SERVER: "foreign", REX_CLIENT: "other" };
  ok(f.cli(f.setup));
  const planOptions = { discovery: { search: f.bin, handlers: {} } };
  const rexOptions = { env, platform: "darwin", timeout: 50 };
  const shown = [];
  const ui = { info: (line) => shown.push(line), show: (lines) => shown.push(...lines), close() {} };
  const run = async (flags = {}, answer = "now") => {
    const plan = await launchPlan(f.root, planOptions);
    ui.select = async ({ options }) => {
      const choice = typeof answer === "function" ? answer(options) : Array.isArray(answer) ? answer.shift() : answer;
      assert.ok(options.some((o) => o.value === choice), shown.join("\n"));
      return choice;
    };
    try { return await review(plan, flags, null, { ui, planOptions, rexOptions }); }
    catch (error) {
      if (fs.existsSync(env.LOG + ".error")) assert.fail(fs.readFileSync(env.LOG + ".error", "utf8"));
      throw error;
    }
  };
  const read = (file) => fs.readFileSync(file, "utf8").trim().split("\n").map(JSON.parse);
  return { f, env, ui, shown, run, rexOptions, calls: () => read(env.LOG), agents: () => read(env.HUDDLE_TEST_LOG) };
}

test("interactive setup offers native splits from Rex and opens seats only after approval", async (t) => {
  const f = await launchFixture(t, { prepare: false, cli: { claude: "argv", codex: "argv", gemini: "paste" } });
  for (const name of ["claude", "codex", "gemini"]) f.fake(name, agent);
  const env = { REX_BLOCK: block(99), HUDDLE_REX_BIN: f.fake("fake rex", fakeRex),
    LOG: path.join(f.home, "rex.jsonl"), PTY: path.join(KIT, "test/pty-run.py") };
  const mac = process.platform === "darwin";
  const result = await f.pty([], { env, cols: 120, steps: [
    { expect: "What would you like to do?", send: "\n" },
    { expect: "What should the Council", send: "Local test\n" },
    { expect: "Continue with this team", send: "\n" },
    { expect: "Set up this project?", send: mac ? "2\n" : "1\n" },
    { expect: "Show all launch options", send: "1\n" },
    { expect: mac ? "Open selected agents now" : "Show individual commands", send: mac ? "1\n" : "2\n" },
  ] });
  assert.equal(result.exit, 0, result.output);
  if (mac) {
    assert.match(result.output, /Check for Rex splits/);
    assert.match(result.output, /all launched seats checked in/);
    assert.equal(f.starts().length, 3);
  } else {
    assert.equal(fs.existsSync(env.LOG), false);
    assert.equal(f.starts().length, 0);
  }
});

test("one approval in setup opens the whole team in Rex and follows it live", { skip: process.platform !== "darwin" }, async (t) => {
  const f = await launchFixture(t, { prepare: false, cli: { claude: "argv", codex: "argv", gemini: "argv" } });
  for (const name of ["claude", "codex", "gemini"]) f.fake(name, agent);
  const env = { REX_BLOCK: block(99), HUDDLE_REX_BIN: f.fake("fake rex", fakeRex),
    LOG: path.join(f.home, "rex.jsonl"), PTY: path.join(KIT, "test/pty-run.py") };
  const steps = (last) => [{ expect: "What would you like to do?", send: "\n" }, { expect: "What should the Council", send: "\n" },
    { expect: "Continue with this team", send: "\n" }, { expect: "Enter a number [5]: ", ...last }];
  const canceled = await f.pty([], { env, cols: 120, steps: steps({ send: "\n" }) });
  assert.match(canceled.output, /1\. Set up and start all 3 agents in Rex\r?\n  2\. Set up and choose how to start/);
  assert.match(canceled.output, /If you start agents in Rex\r?\n  • Starting an agent may use paid credits/);
  assert.match(canceled.output, /Nothing was changed/);
  assert.equal(fs.existsSync(env.LOG), false, "the preview never contacts Rex");
  assert.equal(fs.existsSync(path.join(f.root, ".board")), false);
  const result = await f.pty([], { env, cols: 120, steps: [...steps({ send: "1\n" }), { expect: "Next: ", send: "\x03" }] });
  assert.equal(result.exit, 0, result.output);
  assert.match(result.output, /opening facilitator, codex, gemini in Rex/);
  assert.match(result.output, /Watching · /);
  assert.doesNotMatch(result.output, /How would you like to/);
  assert.deepEqual(f.starts().map((a) => a.seat), ["facilitator", "codex", "gemini"]);
});

test("the team launch keeps manual steps visible, falls back before any start and stops on an unconfirmed pane", async (t) => {
  const { f, env, ui, shown, rexOptions, agents } = await team(t, "swarm");
  const watched = [];
  const planOptions = { discovery: { search: f.bin, handlers: {} } };
  const go = (more = {}) => launchTeam({ cfg: f.round, assignments: assignments(f.round), open: "Rex", ...more }, null,
    { ui, planOptions, rexOptions, watch: (primary) => watched.push(primary) });
  env.REX_BLOCK = block(99);
  env.FAIL = "offline";
  assert.equal(await go(), false);
  assert.match(shown.join("\n"), /Cannot verify a running local Rex.*No agent was started/);
  delete env.FAIL;
  assert.equal(await go({ assignments: {} }), false);
  assert.match(shown.join("\n"), /The team changed after setup/);
  assert.equal(fs.existsSync(env.HUDDLE_TEST_LOG), false);
  assert.equal(await go(), true);
  assert.deepEqual(agents().map((a) => a.seat), ["claude", "agy", "gemini"]);
  assert.match(shown.join("\n"), /Paste once[\s\S]*gemini\n  Use the swarm-board skill/);
  assert.deepEqual(watched, [], "the live view would hide the paste step");
  const other = await team(t);
  Object.assign(other.env, { REX_BLOCK: block(99), FAIL: "split" });
  await assert.rejects(launchTeam({ cfg: other.f.round, assignments: assignments(other.f.round), open: "Rex" }, null,
    { ui: other.ui, planOptions: { discovery: { search: other.f.bin, handlers: {} } }, rexOptions: other.rexOptions, watch() { assert.fail("no live view"); } }), /Stopped the remaining/);
  assert.equal(other.agents().length, 1);
});

test("setup offers a team launch only for agents this terminal can open", () => {
  const cli = (tool) => ({ tool, interface: "cli" });
  const tools = ["claude", "codex", "agy", "gemini", "pi"].map((id) => ({ id, file: id === "pi" ? null : "/bin/" + id }));
  const seats = { a: cli("claude"), b: cli("agy"), c: cli("gemini"), d: cli("pi"), e: { tool: "codex", interface: "desktop" }, f: { tool: null, interface: "manual" } };
  assert.equal(openCount(seats, tools, "Rex"), 3);
  assert.equal(openCount(seats, tools, "tmux"), 2);
  const notes = launchNotes(seats, tools, "tmux").join("\n");
  assert.match(notes, /paid credits/);
  assert.match(notes, /c opens, then needs its join instruction/);
  for (const seat of ["b", "d", "e", "f"]) assert.match(notes, new RegExp(seat + " is not opened"));
  assert.equal(teamTerminal({ layout: "manual" }), null);
});

test("native Rex splits fill the first grid and subdivide every pane once per level", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map((n) => rexSplit(Array.from({ length: n }, (_, i) => i + 1))),
    [1, 1, 2, 1, 2, 3, 4].map((anchor, i) => ({ anchor, direction: i === 1 || i === 2 ? "below" : "right" })));
  assert.throws(() => rexAdapter({}, { platform: "linux" }), /macOS.*tmux/);
  assert.throws(() => rexAdapter({}, { platform: "darwin", env: { HUDDLE_REX_BIN: "relative" } }), /absolute executable/);
});

test("inside Rex a reviewed Council uses the caller's session, even with tmux hints, and checks in every seat", async (t) => {
  const { f, env, shown, run, calls, agents, rexOptions } = await team(t);
  Object.assign(env, { REX_BLOCK: block(99), TMUX: "ignored", TMUX_PANE: "%1" });
  const manifest = JSON.parse(ok(f.cli(["launch", "--json"], { env })).stdout);
  assert.equal(manifest.seats.at(-1).argv, null);
  assert.equal(fs.existsSync(env.LOG), false);
  await run({ terminal: "tmux" }, CANCEL);
  assert.equal(fs.existsSync(env.LOG), false);
  let activated = 0;
  rexOptions.foreground = () => { activated++; };
  await run({}, CANCEL);
  assert.equal(rexRecord(f.round), null);
  assert.equal(activated, 0);
  assert.ok(calls().every((c) => ["whoami", "ls"].includes(c.args[2])));
  assert.match(shown.join("\n"), /⌘K → Local QA · tab Council r1/);
  await run();
  assert.match(shown.join("\n"), /Rex · native splits in a new tab.*[\s\S]*Experimental.*[\s\S]*all launched seats checked in/);
  assert.equal(activated, 1);
  assert.match(shown.join("\n"), /Select the Council r1 tab in Rex/);
  assert.ok(calls().some((c) => c.args.includes("session.select") && c.args.includes("window_id=" + id("window", 1))));
  const logs = calls();
  assert.ok(logs.every((c) => !c.REX_SERVER && !c.REX_CLIENT && c.args[0] === "--autostart=false"));
  const commands = logs.map((c) => c.args.slice(2));
  const opens = commands.filter((a) => a.includes("--shell=none"));
  assert.equal(opens.length, 4);
  assert.deepEqual(opens[0].slice(0, 5), ["window", "new", "-s", id("session", 1), "Council r1"]);
  assert.ok(commands.some((a) => a.join(" ") === "block rename " + block(1) + " facilitator"));
  for (const [index, args] of opens.slice(1).entries()) {
    assert.deepEqual(args.slice(0, 7), ["split", "-s", id("session", 1), "-b",
      block([1, 1, 2][index]), index ? "--split=below" : "--split=right", "--focus=false"]);
  }
  const launched = agents();
  assert.deepEqual(launched.map((a) => a.seat), ["facilitator", "claude", "codex", "agy"]);
  for (const [i, row] of launched.entries()) {
    assert.equal(row.cwd, f.round.roots[row.seat]);
    assert.equal(row.url, f.project.url);
    assert.equal(row.block, block(i + 1));
    assert.deepEqual(row.args, row.tool === "agy" ? ["-i", joinInstruction(f.round, "agy", "agy")] :
      row.tool === "codex" ? ["--no-daemon", JOIN] : [JOIN]);
  }
  const status = f.board(f.root, "status", "--json");
  assert.ok(status.seats.every((s) => s.joinedAt));
  assert.equal(status.rex.blocks.agy, block(4));
  assert.equal(status.rex.sessionId, id("session", 1));
  assert.equal(status.rex.sessionLabel, "Local QA");
  assert.equal(status.rex.windowLabel, "Council r1");
  assert.doesNotMatch(JSON.stringify(status.rex), /prompt|BOARD_URL|argv/);
  env.LIVE = "yes";
  assert.throws(() => rexAdapter(f.round, rexOptions), /already has a Rex window/);
  assert.match(ok(f.cli(["resume"])).stdout, /Local QA · tab Council r1 · recorded window/);
  assert.equal(agents().length, 4);
  const { sessionId, windowId } = status.rex;
  writeJson(path.join(f.round.dir, "_launch", "_rex.json"), { sessionId, windowId, blocks: { facilitator: block(1) } });
  assert.throws(() => rexAdapter(f.round, { ...rexOptions, seat: "agy" }), /No recorded Rex pane for agy/);
  delete env.LIVE;
  assert.doesNotThrow(() => rexAdapter(f.round, rexOptions));
  writeJson(path.join(f.round.dir, "_launch", "_rex.json"), { windowId: id("window", 1) });
  assert.throws(() => rexAdapter(f.round, rexOptions), /Invalid Rex launch record/);
  assert.match(ok(f.cli(["status"])).stdout, /Rex records unavailable/);
});

test("staged Rex kickoff waits for brief approval before adding members to the facilitator tab", async (t) => {
  const { f, env, ui, run, calls, agents } = await team(t, "council", true);
  env.REX_BLOCK = block(99);
  ui.info = (line) => {
    if (!line.startsWith("Waiting for the approved brief")) return;
    assert.deepEqual(agents().map((a) => a.seat), ["facilitator"]);
    ok(f.raw(f.root, ["brief", "-"], { input: "Approved after revision\n" }));
  };
  await run({}, "stage");
  assert.equal(calls().filter((c) => c.args[2] === "window" && c.args[3] === "new").length, 1);
  assert.equal(calls().filter((c) => c.args[2] === "split").length, 3);
  assert.equal(agents().length, 4);
});

test("outside Rex a Swarm uses a new local session and reports missing check-ins without sending keys", async (t) => {
  const { f, env, shown, run, calls, agents } = await team(t, "swarm");
  env.SKIP = "gemini";
  await run({ terminal: "rex" });
  const opened = calls().find((c) => c.args[2] === "new").args;
  assert.equal(opened[opened.indexOf("--window") + 1], "Swarm r1");
  assert.equal(rexRecord(f.round).sessionId, id("session", 2));
  assert.deepEqual(calls().find((c) => c.args[2] === "-C").args.slice(2),
    ["-C", id("client", 1), "do", "session.select", "session_id=" + id("session", 2), "window_id=" + id("window", 1)]);
  assert.deepEqual(agents().map((a) => a.seat), ["claude", "agy", "gemini"]);
  assert.deepEqual(agents().at(-1).args, []);
  assert.match(shown.join("\n"), /Select Huddle.*[\s\S]*awaiting check-in from gemini/);
  assert.ok(calls().every((c) => !["send", "send-key", "capture", "kill", "skill"].includes(c.args[2])));
  const status = f.board(f.root, "status", "--json");
  assert.equal(status.seats.at(-1).joinedAt, null);
  assert.match(status.seats.at(-1).recovery, /approval prompts.*launch --open --terminal rex --seat gemini/);
});

test("Rex fails safely for stale callers, an offline server or an unconfirmed split", async (t) => {
  const { f, env, run, agents, rexOptions } = await team(t);
  env.REX_BLOCK = block(99);
  env.FAIL = "caller";
  assert.throws(() => rexAdapter(f.round, rexOptions), /Cannot verify/);
  env.FAIL = "offline";
  await assert.rejects(run({ terminal: "rex" }), /Open Rex/);
  await assert.rejects(run({ terminal: "rex", layout: "tabs" }), /native splits/);
  env.FAIL = "split";
  await assert.rejects(run({ terminal: "rex" }), /Stopped the remaining/);
  assert.equal(agents().length, 1);
  assert.equal(rexRecord(f.round).pending, "claude");
  assert.throws(() => rexAdapter(f.round, { ...rexOptions, seat: "claude" }), /unconfirmed/);
  assert.throws(() => rexAdapter(f.round, rexOptions), /unconfirmed/);
});

test("only a missing Rex pane can be replaced after review, preserving the rest of the round", async (t) => {
  const { f, env, run, calls, agents, shown } = await team(t);
  Object.assign(env, { REX_BLOCK: block(99), SKIP: "agy" });
  await run();
  const original = rexRecord(f.round);
  const one = { terminal: "rex", seat: "agy" };
  env.FAIL = "moved";
  await assert.rejects(run(one), /moved to another tab/);
  env.LIVE = "yes";
  await assert.rejects(run(one), /still exists/);
  env.MISSING = "4";
  env.FAIL = "list";
  await assert.rejects(run(one), /Cannot verify/);
  env.FAIL = "tab";
  await assert.rejects(run(one), /Cannot verify the recorded Rex tab/);
  delete env.FAIL;
  delete env.SKIP;
  await assert.rejects(run({ terminal: "rex" }), /--seat NAME/);
  await run(one, ["edit", "agy", "tool", "claude/cli", "now", CANCEL]);
  assert.equal((await launchPlan(f.root)).manifest.seats.at(-1).tool, "agy");
  assert.deepEqual(rexRecord(f.round), original);
  assert.equal(agents().length, 4);
  await run(one, ["edit", "agy", "tool", "claude/cli", "now", "retry"]);
  assert.equal(agents().at(-1).tool, "claude");
  assert.match(shown.join("\n"), /replace only the closed pane for agy/);
  const opens = calls().map((c) => c.args.slice(2)).filter((args) => args.includes("--shell=none"));
  assert.equal(opens.length, 5);
  assert.deepEqual(opens.at(-1).slice(0, 7), ["split", "-s", original.sessionId, "-b", block(2), "--split=below", "--focus=false"]);
  assert.deepEqual(rexRecord(f.round), { ...original, blocks: { ...original.blocks, agy: block(5) } });
  assert.deepEqual(agents().map((a) => a.seat), ["facilitator", "claude", "codex", "agy", "agy"]);
  assert.ok(f.board(f.root, "status", "--json").seats.every((s) => s.joinedAt));
});

test("a returned block after review prevents a duplicate and multiple app clients are left alone", async (t) => {
  const { f, env, run, calls, agents, shown } = await team(t);
  env.FAIL = "ambiguous";
  await run({ terminal: "rex" });
  assert.ok(calls().every((c) => !c.args.includes("session.select")));
  const original = rexRecord(f.round);
  env.LIVE = "yes";
  env.MISSING = "2";
  await assert.rejects(run({ terminal: "rex", seat: "claude" }, (options) => {
    if (!options.some((o) => o.value === "retry")) return "now";
    fs.writeFileSync(env.LOG + ".returned", "");
    return "retry";
  }), /Stopped the remaining/);
  assert.match(shown.join("\n"), /still exists/);
  assert.deepEqual(rexRecord(f.round), original);
  assert.equal(agents().length, 4);
});

test("a replacement uses a surviving sibling and never an unrelated Rex block", () => {
  const grid = [1, 2, 3, 4];
  assert.deepEqual(grid.map((missing) => replacementSplit(grid, missing, new Set(grid.filter((n) => n !== missing)))),
    [{ anchor: 3, direction: "above" }, { anchor: 4, direction: "above" },
      { anchor: 1, direction: "below" }, { anchor: 2, direction: "below" }]);
  assert.deepEqual(replacementSplit([1, 2], 1, new Set([2])), { anchor: 2, direction: "left" });
  assert.throws(() => replacementSplit(grid, 1, new Set([99])), /No confirmed sibling/);
});
