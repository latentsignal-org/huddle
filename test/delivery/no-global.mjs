// Exercise the packed program through a PTY without a global Huddle or real
// assistants. The three stand-ins run check in their own assigned folders.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const driver = fileURLToPath(new URL("../pty-run.py", import.meta.url));
const enter = (expect, send = "\n") => ({ expect, send });

export function noGlobal({ base, bin, env, boards, caches }) {
  const cwd = path.join(base, "project");
  fs.mkdirSync(cwd);
  delete env.CI;
  Object.assign(env, { ACCESSIBLE: "1", TERM: "dumb", HUDDLE_TEST_LOG: path.join(base, "starts.jsonl") });
  const run = (cmd, args, input) => {
    const out = spawnSync(cmd, args, { input, env, cwd, timeout: 90000, encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr || out.error?.message);
    return out.stdout;
  };
  const pty = (argv, steps) => {
    const spec = { argv, env, cwd, clean: true, steps, cols: 120, exit_timeout: 45 };
    const out = JSON.parse(run("python3", [driver], JSON.stringify(spec)));
    assert.equal(out.missed, null, out.output);
    assert.equal(out.exit, 0, out.output);
    assert.equal(out.terminal_restored, true);
    return out.output;
  };
  const npx = ["npx", "--yes", "@latentsignal/huddle"];
  for (const name of ["claude", "codex", "pi"]) {
    fs.writeFileSync(path.join(bin, name), [
      "#!/usr/bin/env node",
      'const { execFileSync } = require("node:child_process")',
      'const fs = require("node:fs")',
      'const check = JSON.parse(execFileSync(process.execPath, [".board/board.mjs", "check"]))',
      'const data = [check.seat, process.env.BOARD_PROFILE, process.cwd(), process.argv.slice(2), process.stdin.isTTY]',
      'fs.appendFileSync(process.env.HUDDLE_TEST_LOG, JSON.stringify(data) + "\\n")',
    ].join("\n"), { mode: 0o700 });
  }
  const project = path.join(cwd, ".board/project.json");
  try {
    const setup = pty(npx, [
      enter("What would you like to do?"), enter("What would you like the Council to help you decide?"),
      enter("Continue with this team"), enter("Set up this project?", "1\n"), enter("Run facilitator in this terminal"),
    ]);
    assert.match(setup, /\.board\/board run in each tab/);
    assert.doesNotMatch(setup, /Which agent should run/);
  } finally {
    if (fs.existsSync(project)) {
      const { boardPid } = JSON.parse(fs.readFileSync(project));
      if (boardPid) boards.push(boardPid);
    }
  }
  const launcher = ".board/board";
  const status = () => JSON.parse(run(launcher, ["status", "--json"]));
  const starts = () => fs.readFileSync(env.HUDDLE_TEST_LOG, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(starts().length, 1);
  assert.equal(status().briefStatus, "awaiting_user");
  for (const dir of caches()) fs.rmSync(dir, { recursive: true, force: true });
  run(launcher, ["brief", "-"], "Revised and approved in the test chat\n");
  assert.equal(status().commands.cli, launcher);
  const manifest = JSON.parse(run(launcher, ["launch", "--json"]));
  assert.deepEqual(manifest.seats.map((s) => s.seat), ["facilitator", "codex", "pi"]);
  pty([launcher, "run"], [enter("Which agent should run")]);
  pty([launcher, "run"], [enter("Which agent should run", "\x1b\n")]);
  assert.equal(starts().length, 2);
  pty([launcher, "run", "pi"], []);
  assert.deepEqual(starts(), manifest.seats.map((s) => [s.seat, s.seat, s.cwd, s.argv.slice(1), true]));
  assert.ok(status().seats.every((s) => s.joinedAt));
  const home = pty(npx, [enter("What would you like to do?", "\x1b\n")]);
  assert.match(home, /Council r1/);
  assert.match(home, /\.board\/board status/);
  assert.equal(starts().length, 3);
}
