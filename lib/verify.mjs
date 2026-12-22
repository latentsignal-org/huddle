// Setup and resume may only report success after the staged copy has been seen
// working from every seat's folder.
import { execFile, spawnSync } from "node:child_process";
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
  return answer(session, spawnSync(...checkCommand(session)));
}

/**
 * Checks several seats at once. The checks only read, so their order does not
 * matter. Every started check finishes before the first problem, in the order
 * given, is thrown.
 */
export async function checkSeats(sessions, cfg, limit = 4) {
  const seen = [];
  for (let i = 0; i < sessions.length; i += limit) {
    const results = await Promise.allSettled(sessions.slice(i, i + limit).map(async (session) => {
      verifyLaunchers(session, cfg);
      return answer(session, await new Promise((resolve) => {
        const child = execFile(...checkCommand(session), (error, stdout, stderr) =>
          // A numeric code is the launcher's own exit status. Anything else means it did not run to the end.
          resolve({ stdout, stderr, status: error ? error.code : 0, error: error && typeof error.code !== "number" ? error : null }));
        child.stdin.end();
      }));
    }));
    const failed = results.find((result) => result.status === "rejected");
    if (failed) throw failed.reason;
    seen.push(...results.map((result) => result.value));
  }
  return seen;
}

const checkCommand = ({ root }) => [process.execPath, [path.join(root, ".board", "board.mjs"), "check"],
  { cwd: root, encoding: "utf8", timeout: 15000, env: { ...process.env, HUDDLE_VERIFY: "1" } }];

function answer({ root, profile, mode, round, command: pinned }, child) {
  const command = path.join(root, ".board", "board");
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
