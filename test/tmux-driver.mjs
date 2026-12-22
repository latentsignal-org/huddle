// Runs only inside the disposable tmux server started by tmux.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { launchPlan } from "../lib/launch-plan.mjs";
import { review } from "../lib/review.mjs";
import { tmuxAdapter } from "../lib/tmux.mjs";
import { executable } from "../lib/tools.mjs";

const save = (data) => fs.writeFileSync(path.join(process.env.HOME, "driver.json"), JSON.stringify(data));
try {
  const adapter = tmuxAdapter();
  assert.ok(adapter?.detect(), "expected the private calling pane");
  // A PATH with tmux but no tty cannot establish the caller's identity.
  const originalPath = process.env.PATH;
  const tools = path.join(process.env.HOME, "tools");
  fs.mkdirSync(tools);
  fs.symlinkSync(executable("tmux"), path.join(tools, "tmux"));
  const tty = executable("tty");
  process.env.PATH = tools;
  assert.equal(tmuxAdapter(), null);
  fs.symlinkSync(tty, path.join(tools, "tty"));
  assert.ok(tmuxAdapter()?.detect());
  process.env.PATH = originalPath;
  const pane = process.env.TMUX_PANE;
  process.env.TMUX_PANE = "%9999";
  assert.equal(tmuxAdapter(), null);
  assert.equal(adapter.detect(), false);
  assert.equal((await adapter.open({})).status, "failed");
  process.env.TMUX_PANE = pane;

  for (const [seat, layout] of [["codex", "tabs"], ["gemini", "splits"]]) {
    const plan = await launchPlan(process.cwd(), { discovery: { handlers: {} } });
    const ui = { show() {}, info() {}, close() {}, select({ options }) {
      assert.ok(options.some((o) => o.value === "now"));
      return "now";
    } };
    const [result] = await review(plan, { terminal: "tmux", seat, layout }, null, {
      planOptions: { discovery: { handlers: {} } }, ui,
    });
    assert.equal(result.status, "requested", result.reason);
  }
  // One adapter divides its half as a grid and leaves the caller's half alone.
  const width = (id) => Number(spawnSync(executable("tmux"), ["display-message", "-p", "-t", id, "#{pane_width}"], { encoding: "utf8" }).stdout);
  const grid = tmuxAdapter();
  for (let i = 0; i < 3; i++) {
    const { status, reason } = await grid.open({ cwd: process.cwd(), argv: ["/bin/sleep", "30"], label: "grid" + i,
      layout: "split", env: { BOARD_PROFILE: "grid", BOARD_URL: "http://127.0.0.1:1" } });
    assert.equal(status, "requested", reason);
    if (i === 0) grid.width = width(pane);
  }
  assert.equal(width(pane), grid.width);
  save({ ok: true, pane });
} catch (error) {
  save({ error: error.stack });
}
setTimeout(() => {}, 30000);
