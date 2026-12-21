// Setup and resume may only report success after the staged copy has been seen
// working from every seat's folder.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { entrySource, wrapperSource } from "./launcher.mjs";
import { readJson } from "./project.mjs";

// Never run an arbitrary replacement during a non-joining check. The wrapper
// may name an older Node, and its execute bit may be missing on some volumes.
function generated(command, spec) {
  const wrapper = fs.readFileSync(command, "utf8");
  const match = /^node='(.*)'$/m.exec(wrapper);
  const node = match?.[1].replaceAll("'\\''", "'");
  return node && path.isAbsolute(node) && wrapper === wrapperSource(node) &&
    fs.readFileSync(command + ".mjs", "utf8") === entrySource(spec);
}

export function verifyLaunchers(session, cfg) {
  if (cfg.layout !== 2) return;
  const { root, primary, profile, command, mode, dir } = session;
  const current = path.join(root, ".board", "board");
  const context = readJson(path.join(root, ".board", "context.json"));
  if (context?.managedBy !== "huddle" || context.runtime !== cfg.runtime ||
      Object.keys(session).some((key) => session[key] !== context[key]) ||
      ![current, current + ".mjs", command, command + ".mjs"].every((file) => fs.realpathSync(file) === file && fs.statSync(file).isFile()) ||
      !generated(current, { entry: path.join(cfg.runtime, "bin", "session.mjs"), args: [root], primary }) ||
      !generated(command, { entry: path.join(cfg.runtime, "bin", mode + ".mjs"), args: [dir, profile], primary })) {
    throw Error("Check the saved identity and generated launchers for " + profile + " before continuing.");
  }
}

/**
 * Runs a seat's own launcher and compares what answers with what was planned:
 * the profile, the round, and the pinned launcher in that seat's folder. It
 * records no join. Throws with the reason when anything differs.
 */
export function checkSeat(session, cfg) {
  verifyLaunchers(session, cfg);
  const { root, profile, mode, round, command: pinned } = session;
  const command = path.join(root, ".board", "board");
  const child = spawnSync(process.execPath, [command + ".mjs", "check"], {
    cwd: root, encoding: "utf8", timeout: 15000, env: { ...process.env, HUDDLE_VERIFY: "1" },
  });
  if (child.error || child.status !== 0) {
    const detail = (child.error?.message || child.stderr || child.stdout || "").trim();
    throw new Error(`${command} check failed: ${detail}`);
  }
  let seen;
  try {
    seen = JSON.parse(child.stdout);
  } catch {
    throw new Error(`${command} check did not answer with a session: ${child.stdout.trim().slice(0, 200)}`);
  }
  if (seen.seat !== profile || seen.mode !== mode || seen.round !== round || seen.command !== pinned) {
    throw new Error(`${command} answers as ${seen.seat} in ${seen.mode} ${seen.round} (${seen.command}), not as ${profile} in ${mode} ${round}` +
      ` (${pinned}). Two seats cannot share a folder.`);
  }
  return seen;
}
