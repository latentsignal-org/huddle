// The view a user returns to. It only reads: session records on disk, and the
// Board when it answers. What comes from disk alone is labeled as saved.
import fs from "node:fs";
import path from "node:path";
import * as council from "./council.mjs";
import { FACILITATOR, OBSERVER } from "./names.mjs";
import { boardDir, misplaced, readJson } from "./project.mjs";
import { cursors, readJoin, seatHome, senderOf } from "./round.mjs";
import { ended, readSwarm, taskLabel } from "./swarm.mjs";
import { taskList } from "./tasks.mjs";
import { portState } from "./board-server.mjs";
import { runVbJson } from "./vb.mjs";

const label = (mode) => (mode === "council" ? "Council" : "Swarm");

/** Everything status knows, as plain data. `located` is a primary checkout or a seat of a set-up project. */
export async function facts(located) {
  const project = located.project;
  const round = located.kind === "seat" ? located.context.round : project.current;
  const mode = located.kind === "seat" ? located.context.mode : project.rounds[round]?.mode;
  const dir = path.join(boardDir(project.primary), mode, round);
  const cfg = readJson(path.join(dir, "config.json"));
  if (!cfg) throw new Error(`The records of ${label(mode)} ${round} are missing from ${dir}.`);
  // Only this project's own Board is read. Another program on the saved port is reported, not queried.
  const held = await portState(project.primary, project.port);
  const health = held.state === "ours" ? held : null;
  const viewer = located.kind === "seat" ? located.context.profile : mode === "council" ? FACILITATOR : OBSERVER;
  const call = (...args) => runVbJson(args, { url: project.url, profile: viewer });

  const names = mode === "council" ? [cfg.facilitator, ...cfg.seats] : [cfg.lead, ...cfg.workers];
  const seats = names.map((name) => ({
    name,
    role: mode === "council" ? (name === cfg.facilitator ? "facilitator" : "member") : name === cfg.lead ? "lead" : "worker",
    folder: cfg.roots[name],
    joinedAt: readJoin(seatHome(cfg.roots[name], mode, round))?.joinedAt ?? null,
  }));
  const out = {
    project: project.name, primary: project.primary, mode, round,
    board: { url: project.url, inspector: project.inspector, online: Boolean(health), version: health?.version ?? null,
      conflict: held.state === "foreign" || held.state === "busy" ? held.state : null },
    talk: cfg.talk, objective: cfg.objective, seats,
    // The project's current round, when this folder's session is another one: its seat was left out of the round that followed.
    current: round === project.current ? null : { round: project.current, mode: project.rounds[project.current]?.mode },
    earlier: Object.entries(project.rounds).filter(([id]) => id !== round && id !== project.current).map(([id, entry]) => ({ round: id, mode: entry.mode })),
    node: { version: process.version, path: fs.realpathSync(process.execPath) },
    here: located.kind === "seat" ? { seat: located.context.profile, role: located.context.role, folder: located.root } : null,
  };

  if (mode === "council") {
    const phase = council.current(cfg);
    out.phase = phase;
    Object.assign(out, council.timing(cfg, phase));
    out.submitted = null;
    if (health && phase !== "closed" && phase !== "decision") {
      try {
        const receipts = council.receipts(cfg, phase, call);
        out.submitted = Object.fromEntries(cfg.seats.map((seat) => [seat, Boolean(receipts[seat])]));
      } catch {
        out.submitted = null;
      }
    }
  } else {
    out.lead = cfg.lead;
    out.ended = ended(cfg)?.by ?? null;
    out.tasks = null;
    if (health) {
      try {
        out.tasks = Object.values(cfg.queues).flatMap((queue) => taskList(call("tasks", queue, "--state", "all", "--label", taskLabel(cfg))))
          .map(({ id, state, channel, text }) => ({ id, state, queue: channel, title: text.split(/\r?\n/)[0].slice(0, 80) }));
      } catch {
        out.tasks = null;
      }
    }
  }
  Object.assign(out, { questions: null, lastFromUser: null, outcome: null });
  if (health) {
    try {
      Object.assign(out, conversation(cfg, mode, round, names, call));
    } catch {
      // The Board answered its health check but not this read; show what the records support.
    }
  }
  out.next = nextAction(out);
  return out;
}

const later = (a, b) => BigInt(a) > BigInt(b);
const headline = (text) => {
  const line = String(text ?? "").split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
  return line.length > 120 ? line.slice(0, 117) + "..." : line;
};

/**
 * What the talk channel shows: questions still waiting for the user, the
 * user's latest message and which seats' watchers have passed it, and the
 * outcome. Positions are read from each seat's saved cursor and never moved.
 */
function conversation(cfg, mode, round, names, call) {
  const read = (target, ...filters) => mode === "swarm" ? readSwarm(cfg, call, target, ...filters)
    : call("read", target, ...(target === cfg.talk ? ["--limit", "200"] : []), ...filters);
  const page = read(cfg.talk);
  const recent = page.threads;
  // Most discussions fit in one page. Only search by label when older threads might be missing.
  const tagged = (label) => {
    if (!page.older && recent.length < 200) return recent;
    const threads = [];
    let before = null;
    do {
      const data = read(cfg.talk, "--label", label, ...(before ? ["--before", before] : []));
      threads.push(...data.threads);
      before = data.older;
    } while (before);
    return threads;
  };
  const replies = (t) => t.replies > 1 ? read(String(t.message.id)).replies : t.last ? [t.last] : [];

  // A question is open until the user, the facilitator or the lead replies to it. Old ones do not fall off a page.
  const questions = tagged("question=open")
    .filter((t) => t.message.labels?.question === "open" && !replies(t).some((reply) => senderOf(reply, cfg) !== "participant"))
    .map((t) => ({ id: String(t.message.id), from: t.message.by?.profile ?? "user", text: headline(t.message.text), askedAt: t.message.createdAt ?? null }));
  const closing = tagged("outcome=" + round).findLast((t) => t.message.labels?.outcome === round);
  const outcome = closing ? { id: String(closing.message.id), text: headline(closing.message.text.replace(/^closed · /, "")) } : null;

  // The user's latest message is found on its own, whoever has read it: threads are walked from the
  // most recently active, and a thread is opened only while it could still hold something newer.
  const newest = (t) => t.last?.id ?? t.message.id;
  recent.sort((a, b) => (later(newest(a), newest(b)) ? -1 : 1));
  let latest = null;
  const offer = (message) => {
    if (message && senderOf(message, cfg) === "user" && (!latest || later(message.id, latest.id))) latest = message;
  };
  for (const t of recent) {
    if (latest && !later(newest(t), latest.id)) break;
    offer(t.message);
    offer(t.last);
    // The last reply is someone else's: an earlier reply in the thread may still be the user's.
    if (t.replies > 1 && senderOf(t.last, cfg) !== "user") for (const reply of replies(t)) offer(reply);
  }

  // Delivery is a separate question: which seats' watchers have passed that message.
  let lastFromUser = null;
  if (latest) {
    const position = Object.fromEntries(names.map((name) =>
      [name, cursors(seatHome(cfg.roots[name], mode, round), name)["channel:" + cfg.talk] ?? null]));
    lastFromUser = {
      id: String(latest.id), text: headline(latest.text), at: latest.createdAt ?? null,
      delivered: Object.fromEntries(names.map((name) => [name, position[name] !== null && !later(latest.id, position[name])])),
    };
  }
  return { questions, lastFromUser, outcome };
}

function nextAction(f) {
  if (!f.board.online) return `start the Board again: run .board/board resume in ${f.primary}`;
  if (f.ended) return `nothing in this round: it ended when ${f.ended} opened. For the project's current round, run .board/board status in ${f.primary}`;
  if (f.questions?.length) return f.questions.length === 1 ? "answer the question above" : "answer the questions above";
  const another = `open another round with .board/board new in ${f.primary}`;
  if (f.mode === "council" && f.phase === "closed") return `read the outcome in ${f.talk}, or ${another}`;
  if (f.mode === "swarm" && f.outcome) return `read the outcome in ${f.talk}, or ${another}`;
  const absent = f.seats.filter((seat) => !seat.joinedAt);
  if (absent.length) {
    return `open an agent session for ${absent.map((s) => s.name).join(", ")} and give it the join instruction (.board/board resume lists the folders)`;
  }
  if (f.mode === "council") {
    if (f.phase === "decision") return "the facilitator writes the decision and closes the round";
    const waiting = Object.entries(f.submitted ?? {}).filter(([, sealed]) => !sealed).map(([seat]) => seat);
    if (f.submitted && !waiting.length) return "the facilitator releases this stage and advances the round";
    return waiting.length ? `wait for ${waiting.join(" and ")}` : "wait for the members";
  }
  if (!f.objective && !f.tasks?.length) return `tell the lead what to build, in its chat or in ${f.talk}`;
  const open = (f.tasks ?? []).filter((t) => !["done", "completed", "canceled", "cancelled"].includes(t.state));
  if (f.tasks && !f.tasks.length) return "wait for the lead to assign the first tasks";
  return open.length ? `wait for ${open.length === 1 ? "1 open task" : open.length + " open tasks"}` : "ask the lead for the outcome, or give it the next goal";
}

export function render(f) {
  const lines = [];
  const stage = f.mode === "council" ? f.phase : f.tasks ? tally(f.tasks) : "tasks not shown";
  const board = f.board.online ? "online"
    : f.board.conflict ? `not running; its port is held by ${f.board.conflict === "foreign" ? "another project's Board" : "another program"} (showing saved records)`
      : "offline (showing saved records)";
  lines.push(`${label(f.mode)} ${f.round} · ${stage} · Board ${board}`);
  if (f.here) lines.push(`This folder is ${f.here.seat}'s seat (${f.here.role}). Project-wide commands run from ${f.primary}.`);
  if (f.ended) lines.push(`${label(f.mode)} ${f.round} ended when ${f.ended} opened. Its records are shown here as they were left.`);
  if (f.current) lines.push(`The project's current round is ${label(f.current.mode)} ${f.current.round}. This folder has no seat in it.`);
  for (const q of f.questions ?? []) lines.push(`Waiting for you: ${q.text} (asked by ${q.from}, #${q.id})`);
  if (!f.questions?.length && f.objective) lines.push(`${f.mode === "council" ? "Question" : "Goal"}: ${f.objective}`);
  if (f.outcome) lines.push(`Outcome: ${f.outcome.text} (#${f.outcome.id} in ${f.talk})`);
  lines.push(`Reply in the ${f.mode === "council" ? "facilitator" : "lead"} chat or at ${f.board.inspector} -> ${f.talk}`);
  if (f.lastFromUser) {
    const got = Object.entries(f.lastFromUser.delivered).filter(([, yes]) => yes).map(([seat]) => seat);
    const not = Object.entries(f.lastFromUser.delivered).filter(([, yes]) => !yes).map(([seat]) => seat);
    // Delivered means a seat's watcher has passed the message. It says nothing about reading or agreeing.
    lines.push(`Your last message (#${f.lastFromUser.id}): ` + [got.length ? `delivered to ${got.join(", ")}` : null,
      not.length ? `posted, not yet delivered to ${not.join(", ")}` : null].filter(Boolean).join(" · "));
  }
  if (f.mode === "council" && f.due && f.phase !== "closed") {
    lines.push(`Stage ${f.announced ? "timing (announced)" : "budget"}: ${f.minutes} min, ${f.overdue ? "passed" : "until"} ${new Date(f.due).toLocaleTimeString()} (advisory)`);
  }
  if (f.mode === "council" && f.submitted) {
    lines.push(Object.entries(f.submitted).map(([seat, sealed]) => `${seat} ${sealed ? "submitted" : "pending"}`).join(" · "));
  }
  lines.push(f.seats.map((s) => `${s.name} ${s.joinedAt ? "joined" : "not joined yet"}`).join(" · "));
  if (f.earlier.length) lines.push(`Earlier rounds: ${f.earlier.map((r) => `${label(r.mode)} ${r.round}`).join(", ")}`);
  lines.push(`Next: ${f.next}`);
  lines.push(`Node ${f.node.version} (${f.node.path})`);
  return lines.join("\n");
}

function tally(tasks) {
  if (!tasks.length) return "no tasks yet";
  const counts = {};
  for (const task of tasks) counts[task.state] = (counts[task.state] ?? 0) + 1;
  return Object.entries(counts).map(([state, n]) => `${n} ${state}`).join(", ");
}

/** Prints status for a set-up project. Returns false when there is nothing to show. */
export async function printStatus(located, { json = false } = {}) {
  if (located.kind !== "initialized" && located.kind !== "seat") return false;
  // Records that name another folder describe that folder's project, not this one.
  const elsewhere = misplaced(located);
  if (elsewhere) throw new Error(elsewhere);
  const f = await facts(located);
  console.log(json ? JSON.stringify(f, null, 2) : render(f));
  return true;
}
