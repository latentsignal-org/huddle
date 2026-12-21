// What Council and Swarm rounds share: where a seat keeps its files, how a
// command reaches the Board, and how a seat waits.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { boardIsOurs } from "./board-server.mjs";
import { principal } from "./identity.mjs";
import { inspectGitRepo } from "./git.mjs";
import { boardUrl, readJson, readProject, roundDir, writeJson } from "./project.mjs";
import { locked, readRecord } from "./state.mjs";
import { runVbJson } from "./vb.mjs";

/** A seat's own directory for one round, inside its checkout. */
export const seatHome = (root, mode, round) => path.join(root, ".board", mode, round);

/** Writes a file once. A second write must carry the same bytes. */
export function immutable(file, data) {
  if (fs.existsSync(file)) {
    if (!fs.readFileSync(file).equals(Buffer.from(data))) throw Error("Existing round material differs: " + file);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + "." + randomUUID() + ".tmp";
    try {
      fs.writeFileSync(tmp, data, { flag: "wx", mode: 0o600, flush: true });
      fs.linkSync(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
}

/** Writes a file the first time only, so a continued setup keeps what the round started with. */
export function once(file, make) {
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, make(), { flag: "wx", mode: 0o600 });
}

/** The Board address of a round. Rounds read it from the project, so a restart on another port reaches every round. */
export function roundUrl(cfg) {
  const url = readProject(cfg.primary)?.url;
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+\/api\/board$/.test(url)) {
    throw Error("No local Board address is recorded for this project in " + cfg.primary + "/.board/project.json");
  }
  return url;
}

// A pinned launcher may outlive the current round. Its original checkout,
// project and branch must still match before it acts on behalf of this seat.
export function verifyCheckout(cfg, seat, { cwd = process.cwd(), setup = false, branch = true } = {}) {
  const project = readProject(cfg.primary);
  const entry = project?.rounds?.[cfg.round];
  const preparing = setup && project?.pending?.round === cfg.round && project.pending.mode === cfg.mode;
  const root = cfg.roots[seat];
  const repo = inspectGitRepo(cwd);
  if (!project || project.id !== cfg.project || project.primary !== cfg.primary ||
      cfg.dir !== roundDir(cfg.primary, cfg.mode, cfg.round) || project.url !== boardUrl(project.port) ||
      (!preparing && (entry?.mode !== cfg.mode || entry.dir !== cfg.dir || entry.runtime !== cfg.runtime)) ||
      !root || !repo.isRepo || repo.repoRoot !== root || fs.realpathSync(cwd) !== root ||
      repo.commonDir !== inspectGitRepo(cfg.primary).commonDir ||
      (branch && seat !== "observer" && cfg.branches?.[seat] !== repo.branch)) {
    throw Error("Cannot verify " + seat + " in " + cfg.round + ". Check the original project, round, checkout and branch with status. " +
      "Run from " + root + " with read access to Git metadata in " + cfg.primary + "/.git and project records in " + cfg.primary + "/.board.");
  }
  return project;
}

export function roundErrorMessage(error, dir) {
  if (["EACCES", "EPERM", "EROFS"].includes(error.code) && error.path?.startsWith(dir + path.sep)) {
    return error.message + ". Check sandbox access to " + dir +
      " for shared round records and locks. Repeat the seat check in its assigned folder before retrying.";
  }
  return error.message;
}

/** Returns a function that runs one Board command as the profile, after checking who answers. */
export function connect(cfg, profile) {
  const url = roundUrl(cfg);
  const call = (...args) => runVbJson(args, { url, profile, round: cfg });
  let who;
  try {
    who = call("whoami");
  } catch (error) {
    if (/no_project/.test(error.message)) {
      throw Error(`The Board at ${url} does not recognize this user. It identifies you by a credential under your home directory, so run this as the user who ran setup, with HOME unchanged.`);
    }
    if (/ECONNREFUSED|fetch failed|unreachable|not reachable|connect/i.test(error.message)) {
      throw Error(`The Board at ${url} is not answering. Check this agent's loopback access to that address. If the Board stopped, start it again with .board/board resume in ${cfg.primary}.`);
    }
    throw error;
  }
  if (!boardIsOurs(cfg.primary, Number(new URL(url).port), cfg)) {
    const ready = readProject(cfg.primary)?.state === "ready";
    throw Error(`A Board answers at ${url}, but Huddle cannot tell that it is this project's, so nothing was sent to it. ` +
      (ready ? `Run .board/board resume in ${cfg.primary}; it says how to move this project's Board to a free port.`
        : `Stop that Board, or run setup again in ${cfg.primary} with --port and a free port.`));
  }
  if (who.board !== url || who.profile !== profile || who.source !== "vb serve" ||
      who.principal !== principal) {
    throw Error(`${url} answered as ${who.profile ?? "nobody"} on ${who.board ?? "another board"} (${who.source ?? "unknown source"}), not as ${profile} on this project's local Board.`);
  }
  return call;
}

// The watcher keeps its positions in <seat>.json beside this file. A seat's name never starts with an underscore.
const joinFile = (home) => path.join(home, "_session.json");

/** Records that a seat's session checked in. Status only reads this. */
export function recordJoin(home, details = {}) {
  // Setup runs a check of its own to prove the launcher works. That is not a participant joining.
  if (process.env.HUDDLE_VERIFY) return;
  const now = new Date().toISOString();
  locked(home, "join", () => {
    const saved = readRecord(joinFile(home), {});
    writeJson(joinFile(home), { ...saved, ...details, joinedAt: saved.joinedAt ?? now, checkedAt: now });
  });
}

export const readJoin = (home) => readJson(joinFile(home));

/** A seat's saved watcher positions. Reading them never moves them. */
export function cursors(home, profile) {
  return readJson(path.join(home, profile.toLowerCase().replace(/[^a-z0-9._-]+/g, "_") + ".json"))?.cursors ?? {};
}

export { senderOf } from "./routing.mjs";

/** One quoted message, as post and reply take it. */
export function message(args) {
  if (args.length !== 1 || !args[0].trim() || args[0].startsWith("-")) throw Error("Expected one quoted message that does not begin with a dash");
  return args[0];
}

export function threadId(value) {
  if (!/^\d+$/.test(String(value ?? ""))) throw Error("Expected a task or thread ID");
  return String(value);
}
