// Setup and resume may only report success after the staged copy has been seen
// working from every seat's folder.
import { spawnSync } from "node:child_process";
import path from "node:path";

/**
 * Runs a seat's own launcher and compares what answers with what was planned:
 * the profile, the round, and the pinned launcher in that seat's folder. It
 * records no join. Throws with the reason when anything differs.
 */
export function checkSeat({ root, profile, mode, round, command: pinned }) {
  const command = path.join(root, ".board", "board");
  const child = spawnSync(command, ["check"], { cwd: root, encoding: "utf8", env: { ...process.env, HUDDLE_VERIFY: "1" } });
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
}
