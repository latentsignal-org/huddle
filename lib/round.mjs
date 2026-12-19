// What Council and Swarm rounds share: where a seat keeps its files, how a
// command reaches the Board, and how a seat waits.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { boardIsOurs } from "./board-server.mjs";
import { readJson, readProject, writeJson } from "./project.mjs";
import { runVbJson } from "./vb.mjs";

/** A seat's own directory for one round, inside its checkout. */
export const seatHome = (root, mode, round) => path.join(root, ".board", mode, round);

/** Writes a file once. A second write must carry the same bytes. */
export function immutable(file, data) {
  if (fs.existsSync(file)) {
    if (!fs.readFileSync(file).equals(Buffer.from(data))) throw Error("Existing round material differs: " + file);
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, data, { flag: "wx", mode: 0o600 });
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

/** Returns a function that runs one Board command as the profile, after checking who answers. */
export function connect(cfg, profile) {
  const url = roundUrl(cfg);
  const call = (...args) => runVbJson(args, { url, profile });
  let who;
  try {
    who = call("whoami");
  } catch (error) {
    if (/no_project/.test(error.message)) {
      throw Error(`The Board at ${url} does not recognize this user. It identifies you by a credential under your home directory, so run this as the user who ran setup, with HOME unchanged.`);
    }
    if (/ECONNREFUSED|fetch failed|unreachable|not reachable|connect/i.test(error.message)) {
      throw Error(`The Board at ${url} is not answering. Start it again with .board/board resume in ${cfg.primary}.`);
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
      who.principal !== "local:user:" + os.userInfo().username) {
    throw Error(`${url} answered as ${who.profile ?? "nobody"} on ${who.board ?? "another board"} (${who.source ?? "unknown source"}), not as ${profile} on this project's local Board.`);
  }
  return call;
}

// The watcher keeps its positions in <seat>.json beside this file. A seat's name never starts with an underscore.
const joinFile = (home) => path.join(home, "_session.json");

/** Records that a seat's session checked in. Status only reads this. */
export function recordJoin(home) {
  // Setup runs a check of its own to prove the launcher works. That is not a participant joining.
  if (process.env.HUDDLE_VERIFY) return;
  const now = new Date().toISOString();
  const saved = readJson(joinFile(home)) ?? {};
  writeJson(joinFile(home), { ...saved, joinedAt: saved.joinedAt ?? now, checkedAt: now });
}

export const readJoin = (home) => readJson(joinFile(home));

/**
 * Runs the watcher for a seat and passes its exit status through. The cursor
 * file lives in the seat's own round directory.
 */
export function watch({ url, profile, home, channels = [], threads = [], queues = [], taskLabel = null, stopFile = null, leader, participants, after = "0", action }) {
  const script = fileURLToPath(new URL("../bin/board-watch.mjs", import.meta.url));
  const args = ["wait", "--url", url, "--as", profile, "--state-dir", home, "--after", String(after), "--follow-replies",
    ...channels.flatMap((c) => ["--channel", c]), ...threads.flatMap((t) => ["--re", String(t)]),
    ...queues.flatMap((q) => ["--queue", q]), ...(taskLabel ? ["--task-label", taskLabel] : []), ...(stopFile ? ["--stop-file", stopFile] : []), "--leader", leader, "--participants", participants.join(","),
    "--mode", action === "chunk" ? "chunk" : "loop", ...(action === "catchup" ? ["--once"] : [])];
  const child = spawnSync(process.execPath, [script, ...args], { stdio: "inherit" });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
}

/** A seat's saved watcher positions. Reading them never moves them. */
export function cursors(home, profile) {
  return readJson(path.join(home, profile.toLowerCase().replace(/[^a-z0-9._-]+/g, "_") + ".json"))?.cursors ?? {};
}

/** The first post of a round in a channel, found by its label or made once. */
export function rootPost(call, { url, profile }, channel, labels, text, key) {
  const found = call("read", channel, "--label", labels[0], "--limit", "5").threads ?? [];
  if (found.length) return String((found[0].message ?? found[0].root ?? found[0]).id);
  const posted = runVbJson(["post", channel, "-", ...labels.flatMap((l) => ["--label", l]), "--no-sync", "--idempotency-key", key], { url, profile, input: text });
  const id = posted?.message?.id ?? posted?.id;
  if (!id) throw Error("The Board did not return an ID for the first post in " + channel);
  return String(id);
}

/** Who wrote a message, as a session sees it: one of its participants, or the user. */
export function senderOf(message, cfg) {
  const author = message?.by?.profile ?? null;
  const leader = cfg.facilitator ?? cfg.lead;
  const team = cfg.seats ? [cfg.facilitator, ...cfg.seats] : [cfg.lead, ...cfg.workers];
  if (author === null || !team.includes(author)) return "user";
  return author === leader ? "leader" : "participant";
}

/**
 * post takes one quoted message, optionally marked: --question asks the user,
 * --outcome closes a Swarm's work. Returns the text and the labels to post with.
 */
export function marked(args, { round, leader }) {
  // Options come before the text, so a message may itself begin with dashes.
  const rest = [...args];
  const labels = [];
  while (rest.length > 1 && (rest[0] === "--question" || rest[0] === "--outcome")) {
    const flag = rest.shift();
    if (flag === "--outcome" && !leader) throw Error("Only the lead posts the outcome");
    labels.push(flag === "--question" ? "question=open" : "outcome=" + round);
  }
  return { text: message(rest), labels: labels.flatMap((l) => ["--label", l]) };
}

/** One quoted message, as post and reply take it. */
export function message(args) {
  if (args.length !== 1 || !args[0].trim() || args[0].startsWith("-")) throw Error("Expected one quoted message that does not begin with a dash");
  return args[0];
}

export function threadId(value) {
  if (!/^\d+$/.test(String(value ?? ""))) throw Error("Expected a task or thread ID");
  return String(value);
}
