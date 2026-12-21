// Brings a set-up project back after a restart: the same Board, data and
// sessions. Nothing about the rounds is rewritten. Generated files that have
// gone missing are put back as they were.
import fs from "node:fs";
import path from "node:path";
import { ensureBoard, ownServer, portConflict, portState, savedPortConflict } from "./board-server.mjs";
import * as council from "./council.mjs";
import { isProjectCheckout } from "./git.mjs";
import { writeLauncher } from "./launcher.mjs";
import { misplaced, readJson, writeProject } from "./project.mjs";
import { packageRoot, pkg, restoreRuntime, runtimeFault, useRuntime } from "./runtime.mjs";
import { currentRound, launchBlock } from "./setup.mjs";
import { ownershipErrors, restoreSessionFiles } from "./skills.mjs";
import * as swarm from "./swarm.mjs";
import { rexRecord, rexSummary } from "./rex.mjs";
import { checkSeat } from "./verify.mjs";

const label = (mode) => (mode === "council" ? "Council" : "Swarm");

/**
 * Puts back runtimes that are missing or have lost files. A round runs on the
 * kit that opened it, so only that same kit is copied in, and a damaged copy
 * is moved aside rather than deleted. Returns the lines to report, and throws
 * when the current round's kit cannot be restored by this package.
 */
function restoreRuntimes(project) {
  const lines = [];
  // Rounds may share a kit. It is looked at once, and restored once.
  const faults = new Map();
  for (const [round, entry] of Object.entries(project.rounds)) {
    if (!faults.has(entry.runtime)) faults.set(entry.runtime, runtimeFault(entry.runtime));
    const fault = faults.get(entry.runtime);
    if (!fault) continue;
    const version = entry.kit?.version ?? path.basename(entry.runtime);
    const restored = restoreRuntime(project.primary, entry.runtime, entry.kit);
    if (restored) {
      faults.set(entry.runtime, null);
      lines.push(`Restored Huddle ${version} to ${entry.runtime}` + (restored.kept ? ` (${fault}; the copy that was there is kept as ${restored.kept})` : ""));
      continue;
    }
    const why = `${label(entry.mode)} ${round} runs on Huddle ${version} in ${entry.runtime}, and ${fault}. ` +
      (entry.runtime === packageRoot ? "This command is running from that copy, so it cannot repair it. "
        : version === pkg.version ? `This copy of Huddle ${pkg.version} has different files, so it was not used in its place. ` : `This is Huddle ${pkg.version}. `) +
      `Run npx ${pkg.name}@${version} resume in ${project.primary} to restore it.`;
    if (round === project.current) throw new Error(why + " Nothing was changed.");
    lines.push(why);
  }
  return lines;
}

// A path can be reused after a move, and a registration can outlive a move made outside Git,
// so the checkout on disk is what says whether it is still this project's.
function checkDestination({ root, profile, mode, round }, commonDir) {
  if (!isProjectCheckout(root, commonDir)) {
    throw new Error(`The folder of ${profile} in ${round} at ${root} is no longer a worktree of this project. Restore the original checkout there before resuming.`);
  }
  const blocked = ownershipErrors(root, { pinned: path.join(".board", mode, round) });
  if (blocked.length) throw new Error(blocked[0].replace("then run setup again", "then run resume again"));
}

/**
 * Puts back launchers, prompts and session files that are gone from a round's
 * folders. Files that exist are left exactly as they are. Returns what was
 * restored and what could not be.
 */
function restoreSeats(project, now, commonDir) {
  const restored = [];
  const problems = [];
  const seats = [];
  for (const [round, entry] of Object.entries(project.rounds)) {
    const current = round === now.round;
    const cfg = current ? now.cfg : readJson(path.join(entry.dir, "config.json"));
    if (!cfg) continue;
    for (const session of (cfg.mode === "council" ? council : swarm).sessions(cfg)) {
      if (!fs.existsSync(session.root)) {
        // A folder that is gone took its work with it. Huddle does not invent a new one in its place.
        if (current) problems.push(`The folder of ${session.profile} is missing: ${session.root}. Put the worktree back (git worktree repair, or git worktree add), or open another round without ${session.profile}.`);
        continue;
      }
      try {
        checkDestination(session, commonDir);
        const pinned = path.dirname(session.command);
        const before = ["board", "board.mjs"].filter((name) => fs.existsSync(path.join(pinned, name))).length;
        writeLauncher(pinned, { entry: path.join(cfg.runtime, "bin", cfg.mode + ".mjs"), args: [cfg.dir, session.profile], primary: cfg.primary, keep: true });
        if (before < 2) restored.push(session.command);
        const saved = path.join(cfg.dir, "prompts", session.profile + ".md");
        if (!fs.existsSync(session.prompt) && fs.existsSync(saved)) {
          fs.copyFileSync(saved, session.prompt, fs.constants.COPYFILE_EXCL);
          restored.push(session.prompt);
        }
        if (current) {
          restored.push(...restoreSessionFiles(session));
          checkSeat(session, cfg);
          seats.push(session);
        }
      } catch (error) {
        problems.push(error.message);
      }
    }
  }
  return { restored, problems, seats };
}

export async function resume(located, flags = {}) {
  if (located.kind === "seat") {
    throw new Error(`Resume the project from its primary checkout: run .board/board resume in ${located.primary}.`);
  }
  const elsewhere = misplaced(located);
  if (elsewhere) throw new Error(elsewhere + " Nothing was changed.");
  if (located.kind !== "initialized") throw new Error(`There is no finished setup to resume in ${located.root}. Run setup here first.`);
  const project = located.project;
  const primary = project.primary;
  const blocked = ownershipErrors(primary, { primary: true });
  if (blocked.length) throw new Error(blocked[0].replace("then run setup again", "then run resume again") + " Nothing was changed.");
  const lines = restoreRuntimes(project);
  const now = currentRound(project);
  if (!now) throw new Error(`The records of round ${project.current} are missing from ${path.join(primary, ".board")}.`);
  // The Board runs from the project's own copy of the kit, never from a package cache.
  useRuntime(project.rounds[project.current].runtime);

  let port = project.port;
  if (flags.port !== undefined) {
    port = Number(flags.port);
    if (flags.port === true || !Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error("--port takes a number from 1024 to 65535. Nothing was changed.");
    }
    const own = ownServer(primary);
    if (own && own.port !== port) {
      throw new Error(`This project's Board is running on port ${own.port} (process ${own.pid}). Stop it before moving it to another port: kill ${own.pid}. Nothing was changed.`);
    }
    if (port !== project.port) {
      // A manually started Board or one hidden from ps still owns its data directory.
      const saved = await portState(primary, project.port);
      if (saved.state === "ours") {
        throw new Error(`This project's Board is running on port ${project.port}. Stop it before moving it to another port. Nothing was changed.`);
      }
      if (saved.unseen) throw new Error(`Cannot verify the Board on port ${project.port}. Check that this project's Board has stopped before moving it. Nothing was changed.`);
    }
  }
  const held = await portState(primary, port);
  if (held.state !== "ours" && held.state !== "free") {
    throw new Error((flags.port !== undefined || held.unseen ? portConflict(port, held) : await savedPortConflict(primary, port, held)) + " Nothing was changed.");
  }
  const board = await ensureBoard(primary, port, held);
  if (port !== project.port) {
    lines.push(`Board moved from port ${project.port} to ${port}. Every round and launcher follows.`);
    if (Object.values(project.rounds).some((entry) => entry.mode === "swarm")) {
      lines.push(`Live Swarm claims stay tied to the old address. Stop this Board and resume --port ${project.port} to use them, or wait for expiry and claim again.`);
    }
  }
  // A Board recognized by its welcome post may have no visible process.
  // Keep the last recorded PID so its file can still be recognized on restart.
  const boardPid = board.pid ?? project.boardPid;
  if (port !== project.port || project.boardPid !== boardPid) {
    Object.assign(project, { port, url: board.url, inspector: board.inspector, boardPid });
    writeProject(project);
  }

  const { restored, problems, seats } = restoreSeats(project, now, located.repo.commonDir);
  for (const file of restored) lines.push(`Restored ${file}`);
  const { mode, round, cfg } = now;
  if (cfg.layout === 2) {
    try {
      const rex = rexRecord(cfg);
      if (rex) lines.push(rexSummary(rex));
    } catch { lines.push("Rex records unavailable. Check the original panes before retrying."); }
  }
  for (const line of lines) console.log(line);
  console.log(board.started ? `Board started again on ${project.inspector}` : `Board is already running on ${project.inspector}`);
  console.log("");
  console.log(launchBlock({ mode, round, primary, lead: cfg.lead, inspector: project.inspector, talk: cfg.talk, cfg,
    state: problems.length ? "resumed · see what still needs attention below" : "resumed · reopen any agent session that was closed",
    seats: seats.filter((s) => s.root !== primary).map((s) => ({ name: s.profile, path: s.root })) }));
  if (problems.length) {
    const error = new Error(`The Board is running, and ${problems.length === 1 ? "one thing still needs" : problems.length + " things still need"} attention:\n` +
      problems.map((line) => "  " + line).join("\n"));
    error.reported = true;
    throw error;
  }
}
