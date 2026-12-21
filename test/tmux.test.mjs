import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { JOIN } from "../lib/setup.mjs";
import { executable } from "../lib/tools.mjs";
import { fixture, eventually } from "./fixture.mjs";
import { KIT, ok } from "./helpers.mjs";

const tmux = executable("tmux");
test("installed tools and copied session hints alone cannot enable tmux", () => {
  const probe = 'import { tmuxAdapter } from "./lib/tmux.mjs"; if (tmuxAdapter()) process.exit(1);';
  for (const hints of [{}, { TMUX: "/absent,9999,0", TMUX_PANE: "%9" }]) {
    ok(spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
      cwd: KIT, env: { PATH: process.env.PATH, ...hints }, encoding: "utf8" }));
  }
});

test("isolated tmux creates a window and a split with literal arguments and keeps focus", { skip: !tmux }, async (t) => {
  const f = await fixture({ prepare: false, members: "codex,gemini",
    args: ["--worktrees-dir", "../team & + # #{pane_id} 空", "--objective", "test"] });
  let close;
  t.after(() => { try { close?.(); } finally { f.cleanup(); } });
  for (const id of ["codex", "gemini"]) f.fake(id, [
    'const fs = require("node:fs")',
    'const { BOARD_PROFILE: profile, BOARD_URL: url, TMUX_PANE: pane, HOME } = process.env',
    'const leaked = ["BOARD_OTHER","VB_TEST","HUDDLE_VERIFY"].filter((k) => k in process.env)',
    'const data = { cwd: process.cwd(), profile, url, args: process.argv.slice(2), pane, node: process.execPath, leaked }',
    'fs.writeFileSync(HOME + "/" + profile + ".json", JSON.stringify(data))',
    'setTimeout(() => {}, 30000)',
  ].join("\n"));
  ok(f.cli(f.setup));
  const socket = path.join(f.base, "t");
  const env = { ...f.env, PATH: f.env.PATH + path.delimiter + path.dirname(tmux),
    BOARD_PROFILE: "stale", BOARD_URL: "http://127.0.0.1:1", BOARD_OTHER: "stale", VB_TEST: "stale", HUDDLE_VERIFY: "1" };
  const run = (...args) => f.command(f.root, tmux, ["-f", "/dev/null", "-S", socket, ...args], { env });
  ok(run("new-session", "-d", "-s", "fixture", "-x", "144", "-y", "60", "-c", f.root,
    "--", process.execPath, path.join(KIT, "test/tmux-driver.mjs")));
  close = () => run("kill-server");
  const record = (seat) => {
    const file = path.join(f.home, seat + ".json");
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file));
  };
  const driver = await eventually(() => record("driver"), 20000);
  assert.equal(driver.ok, true, driver.error);
  const panes = () => ok(run("list-panes", "-a", "-F",
    "#{pane_id}|#{window_active}|#{pane_active}|#{window_name}|#{pane_title}")).stdout.trim().split("\n");
  const details = () => panes().join("\n");
  for (const [id, args] of [["codex", ["--no-daemon", JOIN]], ["gemini", []]]) {
    const child = await eventually(() => record(id), 5000, details);
    const { pane, ...actual } = child;
    assert.deepEqual(actual, { cwd: f.round.roots[id], profile: id, url: f.project.url, args, node: process.execPath, leaked: [] });
    const output = ok(run("capture-pane", "-p", "-S", "-", "-t", pane)).stdout;
    assert.doesNotMatch(output, /ExperimentalWarning|process\.execve/);
    assert.ok(panes().some((s) => s.startsWith(pane + "|") && s.endsWith("r1 · " + id)), details());
  }
  assert.equal(panes().length, 3, details());
  assert.ok(panes().some((s) => s.startsWith(driver.pane + "|1|1|")), details());
  assert.ok(panes().some((s) => s.startsWith(record("codex").pane + "|0|1|r1 · codex|")), details());
  assert.ok(panes().some((s) => s.startsWith(record("gemini").pane + "|1|0|")), details());
});
