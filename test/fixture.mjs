import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
// A disposable primary checkout, isolated credentials, and real pinned launchers.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { boardCli } from "../lib/runtime.mjs";
import { KIT, freePort, ok, project, round, workspace } from "./helpers.mjs";

export async function fixture({ kit = KIT, mode = "council", members = "ada,bo", prepare = true, args = ["--objective", "Compare designs"] } = {}) {
  const ws = workspace();
  const base = ws.dir("huddle-fixture-");
  const root = path.join(base, "Test project");
  const home = path.join(base, "home");
  const bin = path.join(base, "bin");
  for (const dir of [root, home, bin]) fs.mkdirSync(dir);
  const env = {
    HOME: home, PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter),
    LANG: "en_US.UTF-8", TMPDIR: base, GIT_CONFIG_NOSYSTEM: "1",
    HUDDLE_TEST_LOG: path.join(base, "starts.jsonl"),
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const command = (cwd, cmd, args, options = {}) => spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout: 30000, ...options });
  const cli = (args, options = {}, source = kit) => command(root, process.execPath, [path.join(source, "bin/huddle.mjs"), ...args], options);
  const launcher = (cwd) => path.join(cwd, ".board", "board");
  const raw = (cwd, args, options) => command(cwd, launcher(cwd), args, options);
  const board = (cwd, ...args) => {
    const text = ok(raw(cwd, args), args.join(" ")).stdout.trim();
    try { return JSON.parse(text); }
    catch { return JSON.parse(text.split("\n")[0]); } // v0.1 seal also emitted a catch-up
  };
  const start = (cwd, args) => spawn(launcher(cwd), args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const fake = (name, body) => {
    const file = path.join(bin, name);
    fs.writeFileSync(file, "#!/usr/bin/env node\n" + body, { mode: 0o700 });
    return file;
  };
  const vb = (profile, ...args) => {
    const result = command(root, process.execPath, [boardCli().script, ...args, "--url", project(root).url,
      ...(profile ? ["--as", profile] : []), "--json"]);
    return JSON.parse(ok(result, args[0]).stdout);
  };
  const sdk = (script) => {
    const boot = 'import { board } from "@vercel/board"; const api = board(); const cfg = ' + JSON.stringify(round(root, mode, "r1")) + ';\n';
    const result = command(KIT, process.execPath, ["--input-type=module", "-e", boot + script],
      { env: { ...env, BOARD_URL: project(root).url }, timeout: 60000 });
    return ok(result, "fixture SDK").stdout;
  };
  const setup = ["--" + mode, "--agents", members, "--port", String(await freePort()), ...args, "--confirm"];
  try {
    if (prepare) ok(cli(setup), "setup");
    return {
      root, base, home, bin, env, fake, raw, cli, start, board, setup, command, vb, sdk,
      get project() { return project(root); },
      get round() { return round(root, mode, "r1"); },
      cleanup: () => ws.cleanup(),
    };
  } catch (error) {
    ws.cleanup();
    throw error;
  }
}

export function fakeAgent(f, name = "codex") {
  return f.fake(name, [
    'const fs = require("node:fs")',
    'const { BOARD_PROFILE: profile, BOARD_URL: url, HUDDLE_TEST_LOG: log } = process.env',
    'fs.appendFileSync(log, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2), profile, url, tty: !!process.stdin.isTTY }) + "\\n")',
    'if (process.env.TEST_COUNT_INT) process.on("SIGINT", () => { console.log("Child interrupted"); setTimeout(() => process.exit(130), 300) })',
    'if (process.env.TEST_WAIT) { console.log("Interactive child ready"); process.stdin.resume() }',
    'if (process.env.TEST_READ) { console.log("First turn"); process.stdin.once("data", (data) => { console.log("Next turn " + data.toString().trim()); process.stdin.pause() }) }',
    'process.exitCode = Number(process.env.TEST_EXIT || 0)',
  ].join("\n"));
}

export async function eventually(check, timeout = 10000, detail = () => "") {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const found = check();
    if (found) return found;
    await pause(25);
  }
  assert.fail("Condition unmet after " + timeout + " ms. " + detail());
}

export function watchProcess(child) {
  const stream = { child, stdout: "", stderr: "", done: false };
  child.stdout?.on("data", (chunk) => { stream.stdout += chunk; });
  child.stderr?.on("data", (chunk) => { stream.stderr += chunk; });
  stream.closed = new Promise((resolve) => child.once("close", (code) => { stream.done = true; resolve(code); }));
  stream.detail = () => JSON.stringify([stream.stdout, stream.stderr, child.exitCode, child.signalCode]);
  stream.wait = (check, timeout) => eventually(() => check(stream), timeout, stream.detail);
  stream.stop = async (signal = "SIGTERM") => {
    if (!stream.done) child.kill(signal);
    await stream.wait((s) => s.done);
  };
  return stream;
}
