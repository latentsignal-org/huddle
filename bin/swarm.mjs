#!/usr/bin/env node
// A Swarm seat's commands for one round. The round launcher imports this file
// from the runtime the round was opened on.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { filterMentionWarnings } from "../lib/mentions.mjs";
import { readProject, statSafe } from "../lib/project.mjs";
import { connect, marked, message, recordJoin, roundUrl, threadId, watch } from "../lib/round.mjs";
import { ended, endedFile, home, load, readSwarm, roleOf, taskLabel } from "../lib/swarm.mjs";
import { taskList } from "../lib/tasks.mjs";
import { resolveVbCommand, runVbJson } from "../lib/vb.mjs";

const OBSERVER_USE = "Use check, status or read [ID].";
const WORKER_USE = "Use check, status, read [ID], tasks [--state STATE], claim ID, heartbeat ID ['note'], " +
  "handoff JSON|FILE|-, complete ID ['result'], post [--question] 'text', reply ID 'text', catchup, wait or chunk.";
const LEAD_USE = "Use check, status, read [ID], tasks [--state STATE], assign WORKER [--needs ID[,ID]] 'brief'|FILE|-, " +
  "handoff JSON|FILE|-, post [--question|--outcome] 'text', reply ID 'text', catchup, wait or chunk.";

function text(value, what) {
  if (value === "-") return fs.readFileSync(0, "utf8");
  if (typeof value !== "string" || !value.trim()) throw Error("Expected " + what);
  if (!value.includes("\n") && statSafe(value)?.isFile()) {
    return fs.readFileSync(value, "utf8");
  }
  return value;
}

export function run([dir, seat, action = "check", ...args]) {
  const cfg = load(dir);
  if (!Object.hasOwn(cfg.roots, seat)) throw Error("Invalid swarm configuration: no seat " + seat);
  const role = roleOf(cfg, seat);
  const url = roundUrl(cfg);
  const call = connect(cfg, seat);
  const local = home(cfg.roots[seat], cfg.round);
  const queue = cfg.queues[seat] ?? null;
  const usage = role === "lead" ? LEAD_USE : role === "worker" ? WORKER_USE : OBSERVER_USE;
  const label = taskLabel(cfg);
  const over = ended(cfg);
  // Anything that changes the session needs a seat in it, and a round that has not ended.
  const member = (what) => {
    if (role === "observer") throw Error("The primary checkout observes and does not " + what + ". " + OBSERVER_USE);
    if (over) {
      throw Error(`Swarm ${cfg.round} ended when ${over.by} opened, so it does not ${what} any more. Its tasks and discussion stay readable with status, tasks and read. ` +
        "The current round is the one .board/board check names.");
    }
  };
  // A task is changed only by the round it belongs to, and a worker only changes tasks in its own queue.
  const own = (value, mine = role === "worker") => {
    const id = threadId(value);
    const task = call("read", id).message;
    const queues = mine ? [queue] : Object.values(cfg.queues);
    if (!queues.includes(task.channel)) {
      throw Error(mine ? `Task ${id} is in ${task.channel}, not in your queue ${queue}.` : `Thread ${id} is in ${task.channel}, which is not one of this round's queues.`);
    }
    if (!task.labels?.round) throw Error(`Task ${id} has no round label.`);
    if (task.labels.round !== cfg.round) throw Error(`Task ${id} belongs to Swarm ${task.labels.round}, not to Swarm ${cfg.round}.`);
    return id;
  };
  const inSession = (id) => readSwarm(cfg, call, threadId(id));
  switch (action) {
    case "check":
      recordJoin(local);
      return { mode: "swarm", seat, role, round: cfg.round, command: local + "/board", prompt: local + "/prompt.md",
        talk: cfg.talk, inspector: readProject(cfg.primary)?.inspector ?? null, queue, url, source: "vb serve", dir,
        ...(over ? { ended: over.by } : {}) };
    case "status": {
      const queues = role === "worker" ? [queue] : Object.values(cfg.queues);
      const tasks = {};
      for (const q of queues) tasks[q] = taskList(call("tasks", q, "--state", "open", "--label", label)).map(({ id, state, text: t }) => ({ id, state, title: t.split(/\r?\n/)[0].slice(0, 80) }));
      return { round: cfg.round, role, lead: cfg.lead, workers: cfg.workers, objective: cfg.objective, tasks, ...(over ? { ended: over.by } : {}) };
    }
    case "read": return args.length ? inSession(args[0]) : readSwarm(cfg, call);
    case "tasks": {
      if (args.length && (args.length !== 2 || args[0] !== "--state")) throw Error("Use tasks [--state STATE]");
      // Only this round's tasks: the queues also hold those of other rounds.
      const lists = (queue ? [queue] : Object.values(cfg.queues)).map((q) => call("tasks", q, "--state", args[1] ?? "open", "--label", label));
      return lists.length === 1 ? lists[0] : { tasks: lists.flatMap((list) => list.tasks ?? []) };
    }
    case "claim": member("claim tasks"); return call("tasks", "claim", own(args[0]));
    case "complete": member("complete tasks"); return call("tasks", "complete", own(args[0]), ...(args[1] ? [args[1]] : []));
    case "heartbeat": {
      member("hold tasks");
      const id = own(args[0]);
      call("tasks", "renew", id);
      if (args[1]) call("reply", id, args[1]);
      return { status: "renewed", taskId: id, profile: seat, notePosted: Boolean(args[1]) };
    }
    case "handoff": {
      member("hand off work");
      let payload;
      try {
        // JSON given inline is read as it is, whatever its length. Anything else names a file or standard input.
        const given = args[0];
        payload = JSON.parse(typeof given === "string" && /^\s*[{[]/.test(given) ? given : text(given, "handoff JSON, a file holding it, or - for standard input"));
      } catch (error) {
        throw Error("The handoff is not valid JSON: " + error.message);
      }
      return call("reply", String(cfg.threads.handoffs), "--schema", "handoff@1", JSON.stringify(payload));
    }
    case "post": {
      member("post");
      const { text: body, labels } = marked(args, { round: cfg.round, leader: role === "lead" });
      return filterMentionWarnings(call("post", cfg.talk, body, ...labels, "--no-sync"), body);
    }
    case "reply": {
      member("post");
      const target = String(inSession(args.shift()).message.id);
      const body = message(args);
      return filterMentionWarnings(call("post", target, body, "--no-sync"), body);
    }
    case "assign": {
      if (role !== "lead") throw Error("Only the lead assigns tasks");
      member("assign tasks");
      const worker = args.shift();
      if (!cfg.workers.includes(worker)) throw Error("Expected a worker: " + cfg.workers.join(", "));
      let needs = [];
      if (args[0] === "--needs") {
        // A task can only wait for tasks of this round: nothing else here will ever finish them.
        needs = String(args[1] ?? "").split(",").map((id) => own(id, false));
        args.splice(0, 2);
      }
      if (args.length !== 1) throw Error("Use assign WORKER [--needs ID[,ID]] 'brief'|FILE|-");
      const brief = text(args[0], "a task brief, a file holding it, or - for standard input");
      return runVbJson(["tasks", "create", cfg.queues[worker], "-", "--label", label, ...needs.flatMap((id) => ["--needs", id])],
        { url, profile: seat, input: brief });
    }
    case "vb": {
      // The bundled Board CLI with this seat's address and profile filled in.
      const own = args.find((arg) => /^--(url|as)(=|$)/.test(arg));
      if (own) throw Error(`Leave out ${own.split("=")[0]}: this launcher fills in the Board address and this seat's profile.`);
      const { cmd, prefixArgs } = resolveVbCommand();
      const child = spawnSync(cmd, [...prefixArgs, ...args, "--url", url, "--as", seat], { stdio: "inherit" });
      if (child.error) throw child.error;
      process.exitCode = child.status ?? 1;
      return undefined;
    }
    case "wait": case "chunk": case "catchup": {
      if (role === "observer") member("wait for events");
      // What is said in the shared channels now belongs to the round that followed.
      if (over) return { status: "closed", round: cfg.round, next: over.by };
      // Start at this round's welcome post; earlier rounds share the channel.
      const after = String(Math.max(0, Number(cfg.threads.welcome) - 1));
      const session = { url, profile: seat, home: local, action, after, channels: [cfg.talk], leader: cfg.lead, participants: [cfg.lead, ...cfg.workers],
        stopFile: endedFile(cfg.dir) };
      return role === "lead" ? watch({ ...session, threads: [cfg.threads.handoffs] }) : watch({ ...session, queues: [queue], taskLabel: label });
    }
    default: throw Error(usage);
  }
}

export async function main(argv) {
  try {
    const result = run(argv);
    if (result) console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
