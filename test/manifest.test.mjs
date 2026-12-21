import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { sha } from "../lib/evidence.mjs";
import { launchPlan } from "../lib/launch-plan.mjs";
import { JOIN } from "../lib/setup.mjs";
import { writeJson } from "../lib/project.mjs";
import { fixture, fakeAgent } from "./fixture.mjs";
import { git, ok } from "./helpers.mjs";

const manifest = ["launch", "--json"];
function state(f) {
  const saved = [];
  for (const root of Object.values(f.round.roots)) {
    const dir = path.join(root, ".board");
    const list = (folder) => {
      for (const item of fs.readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, item.name);
        if (item.isDirectory() && item.name !== "runtime") list(file);
        if (item.isFile() && !/^(local\.db|serve\.)/.test(item.name)) saved.push([file, sha(fs.readFileSync(file))]);
      }
    };
    list(dir);
    saved.push([root, git(root, "status", "--porcelain"), git(root, "rev-parse", "HEAD")]);
  }
  return saved;
}

test("read-only v1 export and project entry agree, without private content or implied consent", async (t) => {
  const f = await fixture({ prepare: false, members: "reviewer,codex,pi,bo,cy" });
  t.after(f.cleanup);
  const folder = path.join(f.base, "Café & # + 评审");
  const privateText = "private kickoff " + Math.random();
  const file = fakeAgent(f);
  f.env.SECRET_TEST = "keep-it-out";
  const mappings = {
    reviewer: { tool: "codex", interface: "cli" },
    facilitator: { tool: "claude", interface: "desktop" },
    bo: { tool: "agy", interface: "existing" },
  };
  writeJson(path.join(f.home, ".config/huddle/config.json"), { mappings });
  ok(f.cli([...f.setup.map((v) => v === "Compare designs" ? privateText : v), "--worktrees-dir", folder]));
  const before = state(f);
  const pkg = JSON.parse(ok(f.cli(manifest)).stdout);
  const local = JSON.parse(ok(f.raw(f.root, manifest)).stdout);
  assert.deepEqual(pkg, local);
  assert.deepEqual([pkg.version, pkg.mode, pkg.round, pkg.phase, pkg.briefStatus, pkg.primary], [1, "council", "r1", "kickoff", "ready", f.root]);
  assert.deepEqual(pkg.seats.map((s) => [s.seat, s.tool, s.interface]), [
    ["facilitator", "claude", "desktop"], ["reviewer", "codex", "cli"], ["codex", "codex", "cli"],
    ["pi", "pi", "cli"], ["bo", "agy", "existing"], ["cy", null, "manual"],
  ]);
  for (const s of pkg.seats) {
    assert.deepEqual([s.profile, s.label], [s.seat, "r1 · " + s.seat]);
    if (s.promptDelivery === "paste") {
      assert.ok(s.joinPrompt.includes(".board/council/r1/board check --seat " + s.seat + (s.tool ? " --tool " + s.tool : "")));
    } else assert.equal(s.joinPrompt, JOIN);
    assert.equal(s.cwd, s.seat === "facilitator" ? f.root : path.join(folder, s.seat));
    assert.deepEqual([s.launchStatus, s.checkedIn, s.blocked], [null, false, false], JSON.stringify(s));
  }
  assert.equal(pkg.seats[3].detected, false);
  assert.equal(pkg.seats[3].argv, null);
  assert.equal(JSON.stringify(pkg).includes(privateText), false);
  assert.doesNotMatch(JSON.stringify(pkg), /keep-it-out|BOARD_URL|TMUX_PANE|consent|--confirm/);
  const options = { discovery: { search: f.bin, handlers: { claude: "test-handler" } },
    capabilities: { cli: { codex: "argv" }, desktop: { claude: (v) => v === "test-handler" } } };
  const { seats } = (await launchPlan(f.root, options)).manifest;
  assert.equal(seats[0].promptDelivery, "prefill");
  assert.equal(seats[0].folderSelection, "confirm");
  assert.deepEqual(seats[1].argv, [file, "--no-daemon", JOIN]);
  assert.deepEqual(seats[1].argv, seats[2].argv);
  assert.notEqual(seats[1].cwd, seats[2].cwd);
  assert.match(ok(f.cli(["launch"])).stdout, /Return to the existing chat/);
  assert.deepEqual(state(f), before);
  assert.equal(fs.existsSync(f.env.HUDDLE_TEST_LOG), false);

  fs.renameSync(seats[2].cwd, seats[2].cwd + "-moved");
  const missing = (await launchPlan(f.root, options)).manifest;
  assert.equal(missing.seats[2].blocked, true);
  assert.equal(missing.seats[2].argv, null);
  assert.deepEqual(missing.seats[1].argv, seats[1].argv);
  assert.doesNotMatch(ok(f.cli(["launch"])).stdout, / run codex\b/);
  const context = path.join(f.root, ".board/context.json");
  writeJson(context, { ...JSON.parse(fs.readFileSync(context)), round: "r2" });
  for (const res of [f.cli(manifest), f.raw(f.root, manifest), f.raw(seats[1].cwd, manifest)]) {
    assert.equal(res.status, 1);
    const error = JSON.parse(res.stdout);
    assert.ok(error.error);
    assert.deepEqual(error.seats, []);
  }
});

test("Swarm omits observer. Invalid requests and non-TTY starts leave every seat untouched", async (t) => {
  const f = await fixture({ mode: "swarm", members: "codex,claude" });
  t.after(f.cleanup);
  fakeAgent(f);
  const pkg = JSON.parse(ok(f.cli(manifest)).stdout);
  assert.deepEqual(pkg.seats.map((s) => s.role), ["lead", "worker"]);
  assert.deepEqual([pkg.phase, pkg.briefStatus], [null, null]);
  assert.deepEqual(pkg, JSON.parse(ok(f.raw(f.root, manifest)).stdout));
  const before = state(f);
  for (const args of [["run"], ["run", ""], ["run", "observer"], ["run", "codex"], ["run", "codex", "claude"],
    ["run", "--seat", "codex"], ["run", "--confirm"], ["run", "--open"], ["run", "--json"], ["launch", "--open"],
    ["launch", "--seat", "codex"], ["launch", "--terminal", "tmux"], ["launch", "--layout", "splits"], ["launch", "--confirm"],
    ["launch", "--open", "--json"], ["launch", "--open", "--seat"], ["launch", "--open", "--seat="],
    ["launch", "--open", "--seat", "codex", "--seat", "claude"], ["launch", "--open", "--no-open"], ["launch", "--open=false"]]) {
    for (const result of [f.cli(args), f.raw(f.root, args)]) {
      assert.equal(result.status, 1, JSON.stringify([args, result.stdout]));
      assert.ok(result.stderr.trim());
    }
  }
  assert.deepEqual(state(f), before);
  assert.equal(fs.existsSync(f.env.HUDDLE_TEST_LOG), false);
});

test("before setup run explains how to start and writes nothing", async (t) => {
  const f = await fixture({ prepare: false });
  t.after(f.cleanup);
  assert.match(f.cli(["run"]).stderr, /finish setup/);
  assert.deepEqual(fs.readdirSync(f.root), []);
});

test("legacy preview uses only pinned manual steps", { skip: !process.env.HUDDLE_LEGACY_KIT }, async (t) => {
  const f = await fixture({ kit: process.env.HUDDLE_LEGACY_KIT, members: "codex,claude" });
  t.after(f.cleanup);
  const before = state(f);
  const latest = (args) => f.cli(args, {}, path.resolve("."));
  const parsed = JSON.parse(ok(latest(manifest)).stdout);
  assert.ok(parsed.seats.every((s) => s.blocked && !s.argv));
  assert.doesNotMatch(ok(latest(["launch"])).stdout, /board (run|launch)|huddle run/);
  assert.deepEqual(state(f), before);
});

test("read-only launch refuses replaced check commands and a modified kit without executing them", async (t) => {
  const f = await fixture({ members: "codex,ada" });
  t.after(f.cleanup);
  fakeAgent(f);
  const saved = f.round.roots.codex;
  const flag = path.join(f.home, "unexpected-start");
  for (const name of [".board/board.mjs", ".board/council/r1/board.mjs", ".board/council/r1/board"]) {
    const file = path.join(saved, name);
    const original = fs.readFileSync(file);
    fs.appendFileSync(file, name.endsWith(".mjs") ? "\nfs.writeFileSync(" + JSON.stringify(flag) + ", 'ran');\n" : "\nexit 0\n");
    const plan = JSON.parse(ok(f.cli(manifest)).stdout);
    const seat = plan.seats.find((s) => s.seat === "codex");
    assert.equal(seat.blocked, true, name);
    assert.equal(seat.argv, null);
    assert.equal(plan.seats.find((s) => s.seat === "ada").blocked, false);
    fs.writeFileSync(file, original);
  }
  fs.appendFileSync(path.join(f.round.runtime, "bin/session.mjs"), "\n// changed\n");
  const plan = JSON.parse(f.cli(manifest).stdout);
  assert.deepEqual(plan.seats, []);
  assert.match(plan.error, /runtime has changed/);
  assert.equal(fs.existsSync(flag), false);
});

test("the installed registry uses literal CLI arguments, Gemini paste and manual fallbacks", async (t) => {
  const members = "claude,codex,gemini,pi,agy";
  const f = await fixture({ prepare: false, members });
  t.after(f.cleanup);
  for (const name of members.split(",")) fakeAgent(f, name);
  ok(f.cli(f.setup));
  const { seats } = JSON.parse(ok(f.cli(manifest)).stdout);
  const args = Object.fromEntries(seats.map((s) => [s.seat, s.argv?.slice(1) ?? null]));
  assert.deepEqual(args, { facilitator: null, claude: [JOIN], codex: ["--no-daemon", JOIN],
    gemini: [], pi: [JOIN], agy: null });
  assert.equal(seats.find((s) => s.seat === "gemini").promptDelivery, "paste");
  assert.equal(fs.existsSync(f.env.HUDDLE_TEST_LOG), false);
});
