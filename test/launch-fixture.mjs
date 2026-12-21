// Exercise both unmodified entry points using an isolated package copy.
// Its registry certifies only this fixture's fake agents. Production has no
// environment variable or per-project switch to opt into unverified routes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { kitFiles } from "../lib/runtime.mjs";
import { writeJson } from "../lib/project.mjs";
import { fakeAgent, fixture } from "./fixture.mjs";
import { freePort, KIT, ok } from "./helpers.mjs";

export async function launchFixture(t, { members = "ada,bo", mode = "council", args, prepare = true, mappings,
  cli = { codex: "argv", claude: "argv", gemini: "argv", agy: "argv", pi: "paste" } } = {}) {
  const f = await fixture({ members, prepare: false, mode, args });
  t.after(f.cleanup);
  const kit = path.join(f.base, "fixture-kit");
  for (const file of kitFiles()) {
    fs.mkdirSync(path.dirname(path.join(kit, file)), { recursive: true });
    fs.copyFileSync(path.join(KIT, file), path.join(kit, file));
  }
  fs.cpSync(path.join(KIT, "node_modules"), path.join(kit, "node_modules"), { recursive: true, verbatimSymlinks: true });
  // Independent UI suites preview the same default port concurrently.
  // Only the disposable copy starts its free-port search elsewhere.
  const server = path.join(kit, "lib/board-server.mjs");
  fs.writeFileSync(server, fs.readFileSync(server, "utf8").replace("start = 4100", "start = " + await freePort()));
  fs.appendFileSync(path.join(kit, "lib/tools.mjs"), "\nverified.cli = " + JSON.stringify(cli) + ";\nurlHandlers = () => ({});\n");
  const huddle = path.join(kit, "bin/huddle.mjs");
  f.env.TERM = "dumb";
  f.env.ACCESSIBLE = "1";
  for (const name of Object.keys(cli)) fakeAgent(f, name);
  const config = path.join(f.home, ".config/huddle/config.json");
  if (mappings) writeJson(config, { mappings });
  if (prepare) ok(f.cli(f.setup, {}, kit));
  const starts = () => fs.existsSync(f.env.HUDDLE_TEST_LOG) ?
    fs.readFileSync(f.env.HUDDLE_TEST_LOG, "utf8").trim().split("\n").map((s) => JSON.parse(s)) : [];
  const pty = (args, { steps = [], local = false, cwd = f.root, env = {}, ...spec } = {}) => new Promise((resolve, reject) => {
    const argv = local ? [path.join(cwd, ".board/board"), ...args] : [process.execPath, huddle, ...args];
    const child = spawn("python3", [path.join(KIT, "test/pty-run.py")]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (buf) => { stdout += buf; });
    child.stderr.on("data", (buf) => { stderr += buf; });
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        assert.equal(code, 0, stderr);
        const result = JSON.parse(stdout);
        assert.equal(result.missed, null, result.output);
        resolve(result);
      } catch (e) { reject(e); }
    });
    child.stdin.end(JSON.stringify({ clean: true, cwd, argv, steps, env: { ...f.env, ...env }, ...spec }));
  });
  return Object.assign(f, { kit, huddle, starts, pty, config });
}

export const codex = { tool: "codex", interface: "cli" };
