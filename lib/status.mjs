// The view a user returns to. It only reads: session records on disk, and the
// Board when it answers. What comes from disk alone is labeled as saved.
import fs from "node:fs";
import path from "node:path";
import { rexRecord, rexSummary } from "./rex.mjs";
import { toolMismatch } from "./check.mjs";
import { reachable } from "./delivery.mjs";
import * as council from "./council.mjs";
import { FACILITATOR, OBSERVER } from "./names.mjs";
import { activity, age, commands, listenerFacts, recover, stateLabel } from "./activity.mjs";
import { assignments, launchFacts } from "./launch-state.mjs";
import { channels } from "./channels.mjs";
import { humanLines, ref } from "./text.mjs";
import { display } from "./tools.mjs";
import { boardDir, boardUrl, locate, misplaced, readJson } from "./project.mjs";
import { cursors, readJoin, seatHome, senderOf } from "./round.mjs";
import { ended, readSwarm, taskLabel } from "./swarm.mjs";
import { assignee, handoffs, leaseFacts, listTasks, taskList, taskState } from "./tasks.mjs";
import { portState } from "./board-server.mjs";
import { runVbJson } from "./vb.mjs";

const label = (mode) => (mode === "council" ? "Council" : "Swarm");

/** Everything status knows, as plain data. `located` is a primary checkout or a seat of a set-up project. */
export async function facts(located, { pinned, profile } = {}) {
  const project = located.project;
  const round = pinned?.round ?? (located.kind === "seat" ? located.context.round : project.current);
  const mode = project.rounds[round]?.mode;
  if (!mode || (pinned && mode !== pinned.mode)) throw Error("Unknown pinned round. Verify the original project and round.");
  const dir = path.join(boardDir(project.primary), mode, round);
  const cfg = mode === "council" && fs.existsSync(path.join(dir, "config.json")) ? council.load(dir) : readJson(path.join(dir, "config.json"));
  if (!cfg) throw new Error(`The records of ${label(mode)} ${round} are missing from ${dir}.`);
  if (cfg.project !== project.id || cfg.dir !== dir || cfg.round !== round || cfg.mode !== mode ||
      project.url !== boardUrl(project.port)) throw Error("The saved round or Board belongs to a different project. Verify its configuration.");
  channels(cfg);
  // Only this project's own Board is read. Another program on the saved port is reported, not queried.
  const held = await portState(project.primary, project.port);
  const health = held.state === "ours" ? held : null;
  const viewer = profile ?? (located.kind === "seat" ? located.context.profile : mode === "council" ? FACILITATOR : OBSERVER);
  const call = (...args) => runVbJson(args, { url: project.url, profile: viewer });

  const names = mode === "council" ? [cfg.facilitator, ...cfg.seats] : [cfg.lead, ...cfg.workers];
  const team = assignments(cfg);
  const seats = names.map((name) => {
    const joined = readJoin(seatHome(cfg.roots[name], mode, round));
    const listener = listenerFacts(cfg, name);
    if (!health && reachable(listener.status)) listener.status = "stale";
    return {
      name, role: mode === "council" ? (name === cfg.facilitator ? "facilitator" : "member") : name === cfg.lead ? "lead" : "worker",
      folder: cfg.roots[name], joinedAt: joined?.joinedAt ?? null, checkedAt: joined?.checkedAt ?? null, listener,
      checkedTool: joined?.tool ?? null, toolMismatch: toolMismatch(team[name], joined, listener),
      assignment: team[name] ?? { tool: null, interface: "manual" }, launch: launchFacts(cfg, name),
    };
  });
  const out = {
    observedAt: new Date().toISOString(), project: project.name, primary: project.primary, mode, round,
    board: { url: project.url, inspector: project.inspector, online: Boolean(health), version: health?.version ?? null,
      conflict: held.state === "foreign" || held.state === "busy" ? held.state : null },
    talk: cfg.talk, objective: cfg.objective, seats, layout: cfg.layout ?? 1,
    user: cfg.user ?? null, userThread: cfg.threads?.user ?? null, projectCurrent: project.current, requests: null,
    // The project's current round, when this folder's session is another one: its seat was left out of the round that followed.
    current: round === project.current ? null : { round: project.current, mode: project.rounds[project.current]?.mode },
    earlier: Object.entries(project.rounds).filter(([id]) => id !== round && id !== project.current).map(([id, entry]) => ({ round: id, mode: entry.mode })),
    node: { version: process.version, path: fs.realpathSync(process.execPath) },
    here: located.kind === "seat" ? { seat: located.context.profile, role: located.context.role, folder: located.root } : null,
  };

  if (cfg.layout === 2) {
    try { out.rex = rexRecord(cfg); }
    catch (error) { out.rexError = display(error.message); }
  }
  if (mode === "council") {
    const phase = council.current(cfg);
    out.phase = phase;
    out.briefStatus = cfg.briefStatus ?? "ready";
    out.briefSHA256 = cfg.briefSHA256 ?? null;
    out.brief = out.briefStatus === "ready" ? path.join(dir, "brief.md") : null;
    out.permissions = { facilitator: council.permissions(phase, true), member: council.permissions(phase, false) };
    out.memberAction = council.RULES[phase].member;
    out.readiness = cfg.layout === 2 && phase !== "closed" ? council.readiness(cfg) : null;
    if (phase === "closed" && cfg.layout === 2) {
      const closing = readJson(path.join(dir, "_advances", "closed.json"));
      out.closedAt = closing?.openedAt ?? null;
      out.outcomeId = closing?.posted?.message?.id ?? null;
    }
    if (phase === "decision" && cfg.layout === 2) {
      try { out.decision = council.decisionStatus(cfg); }
      catch (error) { out.decisionError = display(error.message); }
    }
    out.nextPhase = council.RULES[phase].next;
    if (out.nextPhase) {
      const record = readJson(path.join(dir, "_advances", out.nextPhase + ".json"));
      if (record) out.pendingAdvance = { next: out.nextPhase, notice: record.notice, minutes: record.budget, allowMissing: record.allowMissing };
    }
    try { Object.assign(out, council.timing(cfg, phase)); }
    catch (error) { out.timingError = display(error.message); }
    out.submitted = null;
    if (health && council.RULES[phase].seal) {
      try {
        const receipts = council.receipts(cfg, phase, call);
        out.receipts = receipts;
        out.submitted = Object.fromEntries(cfg.seats.map((seat) => [seat, Boolean(receipts[seat])]));
      } catch {
        out.submitted = null;
      }
    }
  } else {
    out.lead = cfg.lead;
    out.supportsClose = cfg.version >= 2;
    const end = ended(cfg);
    out.ended = end?.by ?? null;
    if (end?.closedBy) Object.assign(out, { phase: "closed", closedBy: end.closedBy, closedAt: end.at, outcomeId: end.outcomeId });
    out.tasks = null;
    if (health) {
      try {
        if (cfg.layout === 2) {
          out.tasks = listTasks(cfg, call, null, "all").tasks.map(({ message: msg }) => {
            const block = readJson(path.join(cfg.dir, "_blocks", msg.id + "-" + msg.task.epoch + ".json"));
            const state = taskState(msg.task);
            return { id: msg.id, queue: msg.channel, assignee: assignee(cfg, msg.task), state, ...leaseFacts(cfg, msg, state),
              claim: msg.task.claim, blocked: msg.task.blocked, question: block?.question ?? null, title: headline(msg.text) };
          });
          const complete = new Set(out.tasks.filter((t) => t.state === "completed").map((t) => t.id));
          for (const task of out.tasks) task.waitingFor = task.needs.filter((id) => !complete.has(id));
          out.handoffs = handoffs(cfg, call);
        } else {
          out.tasks = Object.values(cfg.queues).flatMap((queue) => taskList(call("tasks", queue, "--state", "all", "--label", taskLabel(cfg))))
            .map(({ id, state, channel, text }) => ({ id, state, queue: channel, title: headline(text) }));
        }
      } catch {
        out.tasks = null;
      }
    }
  }
  Object.assign(out, { questions: null, lastFromUser: null, outcome: null });
  if (health) {
    try {
      Object.assign(out, cfg.layout === 2 ? activity(cfg, call, project.inspector, out.ended || out.phase === "closed")
        : conversation(cfg, mode, round, names, call));
    } catch (error) {
      out.activityError = display(error.message);
      // The Board answered its health check but not this read; show what the records support.
    }
  }
  for (const seat of seats) {
    const open = out.requests?.filter((item) => item.seat === seat.name && !item.replyId) ?? [];
    seat.outstanding = open.map((request) => request.id);
    seat.oldestRequest = open.sort((a, b) => b.ageSeconds - a.ageSeconds)[0] ?? null;
  }
  out.commands = commands(project.primary);
  if (out.layout === 2 && !out.current && !out.ended && out.phase !== "closed") {
    out.userLink = project.inspector + "activity?thread=" + out.userThread;
  }
  let rows = [];
  if (out.userLink && !project.pending) {
    try {
      const { snapshot, individual } = await import("./launch-plan.mjs");
      const plan = snapshot(project.primary, out.board.online);
      rows = plan.manifest.seats;
      out.launch = rows.map((s) => ({
        seat: s.seat, interface: s.interface, tool: s.tool, folder: s.cwd, staged: s.staged, busy: s.busy,
        joinPrompt: s.blocked || s.busy || s.staged ? null : s.joinPrompt,
        manualCli: Boolean(s.argv && !s.retry && !s.busy && !s.staged), next: individual(s, out.commands.cli),
      }));
    } catch (error) {
      out.launchError = display(error.message);
    }
  }
  for (const seat of seats) {
    seat.state = out.phase === "closed" || out.ended ? "closed" : seatState(seat);
    if (cfg.layout !== 2 || out.ended || out.phase === "closed") continue;
    const row = rows.find((r) => r.seat === seat.name);
    seat.launch.blocked = row?.blocked ?? false;
    if (seat.state === "awaiting_check_in") seat.waitingSeconds = age(seat.launch.attempts.at(-1).at);
    const work = currentWork(out, seat);
    if (row?.blocked || row?.staged) {
      seat.recovery = out.launch.find((r) => r.seat === seat.name).next;
    } else if (work) {
      seat.state = "working";
      seat.work = work;
    } else if (seat.state === "batch_pending") {
      seat.recovery = "Check the " + seat.name + " chat for approval prompts. Review pending batches in status --json, acknowledge handled items and reattach the listener.";
    } else if (!reachable(seat.listener.status)) {
      seat.recovery = recover(cfg, seat.name, row, seat);
      if (row?.interface === "cli" && !row.busy && !out.rex?.pending && out.rex?.blocks?.[seat.name] &&
          seat.launch.attempts.at(-1)?.method === "adapter" && !seat.toolMismatch && !seat.listener.error) {
        seat.recovery = "Check the " + seat.name + " pane in Rex for approval prompts. Only if it closed and the agent stopped, use " +
          out.commands.cli + " launch --open --terminal rex --seat " + seat.name + " in " + display(cfg.primary) + ".";
      }
    }
  }
  out.next = project.pending && !out.current ? "continue the interrupted setup from the project folder" : nextAction(out);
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
    .filter((t) => t.message.labels?.question === "open" && !replies(t).some((reply) => ["leader", "user"].includes(senderOf(reply, cfg))))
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

// A one-shot wait can be quiet during a long submission. Use the original
// delivery time, never the time of a replay or status read. This is guidance
// only and cannot satisfy the listener or phase gates.
export function currentWork(view, seat) {
  if (!view.board.online || !seat.joinedAt || seat.listener.status !== "not_listening" ||
      seat.toolMismatch || seat.oldestRequest || awaitingCheckIn(seat)) return null;
  if (view.mode === "swarm") {
    const task = view.tasks?.find((t) => t.holder === seat.name && t.state === "claimed" &&
      !t.claimIssue && Date.parse(t.claim?.until) > Date.parse(view.observedAt));
    return task ? { taskId: task.id, until: task.claim.until, label: "holds task #" + task.id } : null;
  }
  if (seat.role !== "member" || !council.RULES[view.phase]?.minutes || view.overdue) return null;
  const last = seat.listener.lastEmission;
  if (!["wait", "chunk"].includes(last?.method)) return null;
  const batch = seat.listener.batches?.find((b) => b.batchId === last.batchId);
  const elapsed = Date.parse(view.observedAt) - Date.parse(batch?.emittedAt);
  if (!(elapsed >= 0 && elapsed < 180000)) return null;
  const item = batch.items.find((i) => i.channel === view.talk && i.from === "leader" &&
    i.labels?.round === view.round && i.labels.phase === view.phase);
  if (!item) return null;
  const seconds = Math.floor(elapsed / 1000);
  return { phase: view.phase, batchId: batch.batchId, seconds, label: "received " + view.phase + " " + seconds + "s ago" };
}

// Keep the actual lease facts separate from what the user should do.
function seatState(seat) {
  const { listener, launch } = seat;
  if (seat.toolMismatch) return "tool_mismatch";
  if (reachable(listener.status) || listener.status === "stale" || listener.error) return listener.status;
  if (listener.pending) return "batch_pending";
  if (launch.staged) return "staged";
  if (awaitingCheckIn(seat)) {
    return launch.attempts.at(-1).status === "requested" ? "awaiting_check_in" : "check_launch";
  }
  if (!seat.joinedAt) return "awaiting_first_join";
  return listener.method ? "disconnected" : "awaiting_listener";
}

export function needsHelp(f) {
  if (f.phase === "closed" || f.ended) return;
  return f.seats.find((s) => s.toolMismatch) ??
    f.seats.find((s) => s.state !== "working" && !s.launch.starting && !s.launch.staged && !reachable(s.listener.status) &&
      (s.launch.blocked || s.state === "batch_pending" || s.listener.status === "stale" || s.listener.error || s.oldestRequest ||
       (s.listener.method && s.joinedAt) || awaitingCheckIn(s)));
}

function awaitingCheckIn(seat) {
  const last = seat.launch.attempts.at(-1);
  return last && (!seat.checkedAt || last.at >= seat.checkedAt);
}

function nextAction(f) {
  if (!f.board.online) return `start the Board again: run ${f.commands.cli} resume in ${f.primary}`;
  if (f.ended) return `nothing in this round: it ended when ${f.ended} opened. For the project's current round, run ${f.commands.cli} status in ${f.primary}`;
  if (f.phase === "closed" && f.outcomeId) return `read the final outcome #${f.outcomeId} in ${f.talk}, or open another round with ${f.commands.cli} new in ${f.primary}`;
  if (f.questions?.length) return f.questions.length === 1 ? "answer the question above" : "answer the questions above";
  const another = `open another round with ${f.commands.cli} new in ${f.primary}`;
  if (f.mode === "council" && f.phase === "closed") return `read the outcome in ${f.talk}, or ${another}`;
  if (f.mode === "swarm" && f.outcome && !f.supportsClose) return `read the outcome in ${f.talk}, or ${another}`;
  if (f.mode === "swarm" && f.outcome && f.tasks?.every((task) => ["completed", "canceled"].includes(task.state))) {
    return "review the outcome in " + f.talk + ". When finished, ask " + f.lead + " to close this Swarm.";
  }
  const issue = f.tasks?.find((task) => task.claimIssue);
  if (issue) return "check " + issue.holder + "'s claim for #" + issue.id + " before working. Verify the original Board port and claim storage. The lease expires at " + issue.claim.until + ".";
  if (f.launchError) return f.launchError;
  if (f.decisionError) return f.decisionError;
  if (f.decision?.pending.length) return "wait for " + f.decision.pending.join(", ") + " to review and acknowledge decision " + (f.decision.ids.length > 1 ? "notices through " : "") + "#" + f.decision.id;
  const problem = needsHelp(f);
  if (problem) {
    if (problem.toolMismatch) return "verify the assigned tool and folder for " + problem.name + " and repeat check in the correct chat";
    const last = problem.launch.attempts.at(-1);
    if (problem.launch.blocked || problem.state === "batch_pending") return problem.recovery;
    if (awaitingCheckIn(problem) && last?.method === "desktop" && last.status !== "failed") {
      return "check the draft for " + problem.name + " and verify the folder before sending";
    }
    if (problem.state === "awaiting_check_in") return problem.recovery;
    if (awaitingCheckIn(problem) && !problem.launch.starting) return "check the " + problem.name + " session · " + last.nextStep;
    return problem.recovery ?? "check the " + problem.name + " listener in its existing session";
  }
  if (f.pendingAdvance) return "advancing to " + f.nextPhase + ". If interrupted, retry with the original notice and options";
  if (f.phase === "kickoff") {
    if (f.briefStatus === "publishing") return "Finish publishing the approved brief with the facilitator's pinned brief command and identical bytes.";
    const chair = f.seats.find((s) => s.role === "facilitator");
    if (f.briefStatus === "awaiting_user") return chair.joinedAt || chair.launch.starting ? "return to the facilitator chat and confirm the question" : "start the facilitator to discuss your goals";
    if (f.readiness?.ready) return "the facilitator can open position with advance position 'notice'";
    const pending = f.readiness.gaps.map((gap) => gap.name).filter((name) => !f.seats.some((s) =>
      s.name === name && (s.launch.staged || s.launch.starting)));
    return pending.length ? "start or resume " + pending.join(", ") + " and verify listening before opening position" :
      "wait for the approved launches to check in and verify listening before opening position";
  }
  const outstanding = f.seats.find((seat) => seat.oldestRequest && seat.recovery);
  if (outstanding) return outstanding.recovery;
  const absent = f.seats.filter((seat) => !seat.joinedAt && !seat.launch.starting && !seat.launch.staged && !awaitingCheckIn(seat));
  if (absent.length) {
    return `open an agent session for ${absent.map((s) => s.name).join(", ")} and give it the join instruction (.board/board resume lists the folders)`;
  }
  if (f.mode === "council") {
    if (f.phase === "decision") return "the facilitator reviews any dissent and closes the round";
    const waiting = Object.entries(f.submitted ?? {}).filter(([, sealed]) => !sealed).map(([seat]) => seat);
    if (f.submitted && !waiting.length) return "the facilitator releases this stage and advances the round";
    return waiting.length ? `wait for ${new Intl.ListFormat("en").format(waiting)}` : "wait for the members";
  }
  if (!f.objective && !f.tasks?.length) return `tell the lead what to build, in its chat or in ${f.talk}`;
  const open = (f.tasks ?? []).filter((t) => !["done", "completed", "canceled", "cancelled"].includes(t.state));
  if (f.tasks && !f.tasks.length) return "wait for the lead to assign the first tasks";
  return open.length ? `wait for ${open.length === 1 ? "1 open task" : open.length + " open tasks"}` : "ask the lead for the outcome, or give it the next goal";
}

export function render(f) {
  const lines = [];
  const stage = f.phase ?? (f.tasks ? tally(f.tasks) : "tasks not shown");
  const board = f.board.online ? "online"
    : f.board.conflict ? `not running; its port is held by ${f.board.conflict === "foreign" ? "another project's Board" : "another program"} (showing saved records)`
      : "offline (showing saved records)";
  lines.push(`${label(f.mode)} ${f.round} · ${stage} · Board ${board}`);
  if (f.rex) lines.push(rexSummary(f.rex));
  if (f.rexError) lines.push("Rex records unavailable · " + f.rexError);
  if (f.here) lines.push(`This folder is ${f.here.seat}'s seat (${f.here.role}). Project-wide commands run from ${f.primary}.`);
  if (f.ended) lines.push(`${label(f.mode)} ${f.round} ended when ${f.ended} opened. Its records are shown here as they were left.`);
  if (f.current) lines.push(`The project's current round is ${label(f.current.mode)} ${f.current.round}. This folder has no seat in it.`);
  if (f.closedBy) lines.push("Closed by " + f.closedBy + " at " + f.closedAt + ". Tasks and discussion are read-only.");
  if (f.phase !== "closed") for (const q of f.questions ?? []) lines.push([`Waiting for you: ${q.text} (asked by ${q.from}, `, ref(q.id), ")"]);
  if (!f.questions?.length && f.objective) lines.push(`${f.mode === "council" ? "Question" : "Goal"}: ${f.objective}`);
  if (f.outcome) lines.push([`Outcome: ${f.outcome.text} (`, ref(f.outcome.id), ` in ${f.talk})`]);
  if (f.phase === "closed") {
    if (f.outcomeId && !f.outcome) lines.push(["Final outcome ", ref(f.outcomeId), " in " + f.talk]);
  } else if (f.user) {
    for (const q of f.questions ?? []) lines.push("  " + q.ageSeconds + "s ago · " + q.link);
    lines.push("Reply in the " + (f.mode === "council" ? "facilitator" : "lead") + " chat or at " + f.board.inspector + " -> user");
    lines.push(["New posts reach all open rounds. @facilitator reaches Councils and @lead reaches Swarms. Reply to ", ref(f.userThread), " for this round."]);
  } else lines.push("Reply in the " + (f.mode === "council" ? "facilitator" : "lead") + " chat or at " + f.board.inspector + " -> " + f.talk);
  if (f.lastFromUser) {
    const got = Object.entries(f.lastFromUser.delivered).filter(([, yes]) => yes).map(([seat]) => seat);
    const not = Object.entries(f.lastFromUser.delivered).filter(([, yes]) => !yes).map(([seat]) => seat);
    // Delivery does not establish agreement or task completion.
    lines.push(["Your last message (", ref(f.lastFromUser.id, f.lastFromUser.threadId), "): ", [got.length ? `delivered to ${got.join(", ")}` : null,
      not.length ? `posted, not yet delivered to ${not.join(", ")}` : null].filter(Boolean).join(" · ")]);
  }
  if (f.mode === "council" && f.layout === 2) {
    lines.push("Brief · " + f.briefStatus.replaceAll("_", " ") + (f.brief ? " · " + f.brief : ""));
    if (f.decision) lines.push([f.decision.ids.length > 1 ? "Decision notices through " : "Decision ", ref(f.decision.id), " · " + (f.decision.pending.length ?
      "awaiting acknowledgment from " + f.decision.pending.join(", ") : "acknowledged by all members")]);
    lines.push("Members · " + f.memberAction + (f.nextPhase ? " · Facilitator → " + f.nextPhase : ""));
  }
  if (f.timingError) lines.push("Timing unavailable. " + f.timingError);
  if (f.mode === "council" && f.due && f.phase !== "closed") {
    lines.push(`Stage ${f.announced ? "timing (announced)" : "budget"}: ${f.minutes} min, ${f.overdue ? "passed" : "until"} ${new Date(f.due).toLocaleTimeString()} (advisory)`);
  }
  if (f.mode === "council" && f.submitted) {
    lines.push(Object.entries(f.submitted).map(([seat, sealed]) => `${seat} ${sealed ? "submitted" : "pending"}`).join(" · "));
  }
  if (f.layout === 2) {
    lines.push("Snapshot · " + f.observedAt + " · Run status again to refresh.");
    for (const task of f.tasks ?? []) {
      if (task.state === "claimed") lines.push(["  ", ref(task.id), " claimed by " + (task.holder ?? "unknown") + " until " + task.claim.until +
        (task.holder !== task.assignee ? " · assigned to " + task.assignee : "") +
        (task.claimIssue ? " · worker reported an unconfirmed claim" : "")]);
      if (task.waitingFor?.length) lines.push(["  ", ref(task.id), " · " + task.assignee + " waiting for " + task.waitingFor.map((id) => "#" + id).join(", ")]);
    }
  }
  if (f.phase !== "closed") lines.push(f.seats.map((s) => `${s.name} ${s.joinedAt ? "joined" : "not joined yet"}`).join(" · "));
  for (const seat of f.seats) {
    const l = seat.listener;
    if (!l || f.layout !== 2) continue;
    if (seat.state === "closed") {
      lines.push("  " + [seat.name, seat.assignment.tool, "closed"].filter(Boolean).join(" · "));
      continue;
    }
    const last = seat.launch.attempts.at(-1);
    const summary = [seat.name, seat.assignment.tool, seat.assignment.interface, stateLabel(seat.state),
      seat.work && seat.work.label + " · listener paused", seat.waitingSeconds != null ? seat.waitingSeconds + "s" : null, l.method,
      l.active && l.host ? l.host === "unknown" ? "host unverified" : "host " + l.host : null,
      seat.toolMismatch ? "tool mismatch · saw " + seat.toolMismatch.observed + " in " + seat.name + "'s folder, expected " + seat.toolMismatch.expected : null,
      seat.launch.staged ? "waiting in foreground review" : null,
      last ? [last.status, last.at, last.reason, awaitingCheckIn(seat) && last.nextStep].filter(Boolean).join(" · ") : null,
      l.heartbeat ? "heartbeat " + l.heartbeatAgeSeconds + "s ago" : null,
      l.contact ? "Board " + l.contact : null, "host wake " + l.wake,
      l.pending != null ? l.pending + " pending" : null,
      l.lastAck ? l.lastAck.ids.length ? "ack " + l.lastAck.ids.map((id) => "#" + id).join(", ") : "readiness acknowledged" : null,
      seat.oldestRequest ? "awaiting reply #" + seat.oldestRequest.id + " for " + seat.oldestRequest.ageSeconds + "s" : null];
    lines.push("  " + summary.filter(Boolean).join(" · "));
    const row = f.launch?.find((row) => row.seat === seat.name);
    if (row?.joinPrompt && !row.manualCli && !["batch_pending", "awaiting_check_in"].includes(seat.state) && (!seat.joinedAt || seat.recovery)) {
      lines.push("    " + row.folder, "    " + row.next, "    " + row.joinPrompt);
    }
  }
  if (f.launchError) lines.push("Launch unavailable · " + f.launchError);
  if (f.activityError) lines.push("Activity unavailable · " + f.activityError);
  if (f.earlier.length) lines.push(`Earlier rounds: ${f.earlier.map((r) => `${label(r.mode)} ${r.round}`).join(", ")}`);
  lines.push(`Next: ${f.next}`);
  lines.push(`Node ${f.node.version} (${f.node.path})`);
  return humanLines(lines, f.board.online && f.layout === 2 ? f.board.inspector : null).join("\n");
}

function tally(tasks) {
  if (!tasks.length) return "no tasks yet";
  const counts = {};
  for (const task of tasks) counts[task.state] = (counts[task.state] ?? 0) + 1;
  return Object.entries(counts).map(([state, n]) => `${n} ${state}`).join(", ");
}

/** Prints status for a set-up project. Returns false when there is nothing to show. */
export async function printStatus(located, { json = false, watch = false } = {}) {
  if (located.kind !== "initialized" && located.kind !== "seat") return false;
  // Records that name another folder describe that folder's project, not this one.
  const elsewhere = misplaced(located);
  if (elsewhere) throw new Error(elsewhere);
  if (watch) {
    const { watchStatus } = await import("./status-watch.mjs");
    await watchStatus(located, facts);
    return true;
  }
  const f = await facts(located);
  console.log(json ? JSON.stringify(f, null, 2) : render(f));
  return true;
}

// Pinned launchers keep their round even after a newer one takes over the project.
// --json exposes the common dashboard. Preserve the historical per-queue default.
export async function pinnedStatus(cfg, profile, args) {
  if (args.length && (args.length !== 1 || args[0] !== "--json")) throw Error("Use status [--json].");
  const located = locate(process.cwd());
  if (located.root !== cfg.roots[profile] || located.primary !== cfg.primary) throw Error("Use the assigned checkout for " + profile + ".");
  const view = await facts(located, { pinned: cfg, profile });
  if (args.length || !cfg.lead || !view.tasks) return view;
  const worker = cfg.workers.includes(profile);
  const tasks = Object.fromEntries((worker ? [cfg.queues[profile]] : Object.values(cfg.queues)).map((q) => [q, []]));
  for (const item of view.tasks) {
    if (!worker || item.assignee === profile) (tasks[item.queue] ??= []).push(item);
  }
  return { ...view, role: worker ? "worker" : profile === cfg.lead ? "lead" : "observer", workers: cfg.workers, tasks };
}
