#!/usr/bin/env node
// A Swarm seat's commands for one round. The round launcher imports this file
// from the runtime the round was opened on.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { check, seatTool } from "../lib/check.mjs";
import { listen, listeningCommands } from "./board-watch.mjs";
import { fileURLToPath } from "node:url";
import { post, read, reply } from "../lib/discussion.mjs";
import { statSafe } from "../lib/project.mjs";
import { connect, roundErrorMessage, roundUrl, verifyCheckout } from "../lib/round.mjs";
import { closedStatus, ended, load, roleOf, swarmWrite } from "../lib/swarm.mjs";
import { closeSwarm } from "../lib/swarm-close.mjs";
import { assign, changeTask, handoff, listTasks } from "../lib/tasks.mjs";
import { resolveVbCommand } from "../lib/vb.mjs";

const OBSERVER_USE = "Use check, status or read [ID].";
const WORKER_USE = "Use check, status, read [ID], tasks [--state STATE], claim ID, heartbeat ID ['note'], " +
  "handoff JSON|FILE|-, complete ID ['result'], post [--question] 'text', reply ID 'text', catchup, wait or chunk.";
const LEAD_USE = "Use check, status, read [ID], tasks [--state STATE], assign WORKER [--needs ID[,ID]] 'brief'|FILE|-, " +
  "handoff JSON|FILE|-, post [--question|--outcome] 'text', close, reply ID 'text', catchup, wait or chunk.";

function text(value, what) {
  if (value === "-") return fs.readFileSync(0, "utf8");
  if (typeof value !== "string" || !value.trim()) throw Error("Expected " + what);
  if (!value.includes("\n") && statSafe(value)?.isFile()) {
    return fs.readFileSync(value, "utf8");
  }
  return value;
}

export async function run([dir, seat, action = "check", ...args]) {
  const cfg = load(dir);
  if (!Object.hasOwn(cfg.roots, seat)) throw Error("Invalid swarm configuration: no seat " + seat);
  const role = roleOf(cfg, seat);
  const url = roundUrl(cfg);
  if (action === "status") {
    const { pinnedStatus } = await import("../lib/status.mjs");
    return pinnedStatus(cfg, seat, args);
  }
  if (cfg.layout === 2 && !["check", "read", "tasks"].includes(action)) seatTool(cfg, seat);
  if (listeningCommands.includes(action)) {
    if (role === "observer") throw Error("The primary checkout observes and cannot listen. Use status or read.");
    return listen(cfg, seat, action, args);
  }
  if (cfg.layout === 2 && !["check", "read", "tasks"].includes(action)) verifyCheckout(cfg, seat);
  if (action === "close") {
    if (role !== "lead") throw Error("Only the Swarm lead can close this round.");
    if (args.length) throw Error("Use close without arguments.");
    const prior = ended(cfg);
    return closedStatus(prior ?? closeSwarm(cfg, seat, connect(cfg, seat)));
  }
  const call = connect(cfg, seat);
  const queue = cfg.queues[seat] ?? null;
  const usage = role === "lead" ? LEAD_USE : role === "worker" ? WORKER_USE : OBSERVER_USE;
  const requireOpen = (what) => {
    if (role === "observer") throw Error("The primary checkout observes and does not " + what + ". " + OBSERVER_USE);
    const over = ended(cfg);
    if (over) {
      const reason = over.by ? "ended when " + over.by + " opened" : "was closed by " + over.closedBy;
      throw Error(`Swarm ${cfg.round} ${reason}, so it does not ${what} any more. Its tasks and discussion stay readable with status, tasks and read. ` +
        "The current round is the one .board/board check names.");
    }
  };
  const member = (what, write) => swarmWrite(cfg.dir, () => {
    requireOpen(what);
    return write();
  });
  switch (action) {
    case "check": {
      const over = ended(cfg);
      return check(cfg, seat, role, args, { queue, ended: over?.by,
        ...(over?.closedBy ? { phase: "closed", closedBy: over.closedBy, closedAt: over.at, outcomeId: over.outcomeId } : {}) });
    }
    case "read": return read(cfg, call, args);
    case "tasks": {
      if (args.length && (args.length !== 2 || args[0] !== "--state")) throw Error("Use tasks [--state STATE]");
      return listTasks(cfg, call, role === "worker" ? seat : null, args[1]);
    }
    case "claim": case "complete": case "release": case "heartbeat":
    case "block": case "unblock": case "reassign": {
      return member(action + " tasks", () => changeTask(cfg, call, seat, action, args));
    }
    case "handoff": {
      requireOpen("hand off work");
      if (args.length !== 1) throw Error("Use handoff JSON, FILE or -.");
      let payload;
      try {
        // JSON given inline is read as it is, whatever its length. Anything else names a file or standard input.
        const given = args[0];
        payload = JSON.parse(typeof given === "string" && /^\s*[{[]/.test(given) ? given : text(given, "handoff JSON, a file holding it, or - for standard input"));
      } catch (error) {
        throw Error("The handoff is not valid JSON: " + error.message);
      }
      return member("hand off work", () => handoff(cfg, call, seat, payload));
    }
    case "post": case "reply":
      return member("post", () => action === "post" ? post(cfg, seat, args, call) : reply(cfg, seat, args, call));
    case "assign": {
      if (role !== "lead") throw Error("Only the lead assigns tasks");
      requireOpen("assign tasks");
      const worker = args.shift();
      const needs = [];
      let request = null;
      while (args.length > 1) {
        const option = args.shift();
        if (option === "--needs") needs.push(...args.shift().split(","));
        else if (option === "--request-id" && request === null) request = args.shift();
        else throw Error("Use assign WORKER [--needs ID[,ID]] 'brief'|FILE|-");
      }
      const brief = text(args[0], "a task brief, a file holding it, or - for standard input");
      return member("assign tasks", () => assign(cfg, call, url, worker, needs, brief, request));
    }
    case "vb": {
      requireOpen("run raw Board commands");
      // The bundled Board CLI with this seat's address and profile filled in.
      const own = args.find((arg) => /^--(url|as)(=|$)/.test(arg));
      if (own) throw Error(`Leave out ${own.split("=")[0]}: this launcher fills in the Board address and this seat's profile.`);
      if (args[0] !== "whoami" || args.length > 2 || (args.length === 2 && args[1] !== "--json")) {
        throw Error("Use the round's read, tasks and task commands. Only vb whoami [--json] is available here.");
      }
      const { cmd, prefixArgs } = resolveVbCommand();
      const child = spawnSync(cmd, [...prefixArgs, ...args, "--url", url, "--as", seat], { stdio: "inherit" });
      if (child.error) throw child.error;
      process.exitCode = child.status ?? 1;
      return undefined;
    }
    default: throw Error(usage);
  }
}

export async function main(argv) {
  try {
    const result = await run(argv);
    if (result) console.log(JSON.stringify(result));
  } catch (error) {
    console.error(roundErrorMessage(error, argv[0]));
    process.exitCode = 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
