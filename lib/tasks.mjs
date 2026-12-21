import path from "node:path";
import fs from "node:fs";
import { checkClaimStore } from "./access.mjs";
import { sha } from "./evidence.mjs";
import { post, readThread } from "./discussion.mjs";
import { readJson, writeJson } from "./project.mjs";
import { threadId } from "./round.mjs";
import { actor, answerIn, principal, senderOf } from "./routing.mjs";
import { locked, operation, readRecord } from "./state.mjs";
import { runVbJson } from "./vb.mjs";

/** Flatten Board thread summaries for status and the watcher. */
export function taskList({ tasks }) {
  return tasks.map(({ message }) => ({
    id: message.id,
    channel: message.channel,
    text: message.text,
    state: message.task.state,
    labels: message.labels,
    author: message.author?.handle ?? message.by?.profile ?? "unknown",
  }));
}

export function assignee(cfg, task) {
  return cfg.workers.find((seat) => actor(seat) === task?.for) ?? null;
}

export function belongs(cfg, msg) {
  return msg?.task && !msg.re && msg.labels?.round === cfg.round && Object.values(cfg.queues).includes(msg.channel) &&
    (cfg.layout !== 2 || (senderOf(msg, cfg) === "leader" && msg.task.owner === principal));
}

export function taskState(task, now = Date.now()) {
  if (task.state !== "claimed") return task.state;
  const until = Date.parse(task.claim?.until);
  if (!Number.isFinite(until)) throw Error("Invalid Board claim deadline. Check the task before resuming.");
  return until <= now ? "ready" : "claimed";
}

export function loadTask(cfg, call, id, seat = null, need = null) {
  id = threadId(id);
  const msg = call("read", id).message;
  if (msg.id !== id) throw Error("Use the task ID, not a reply ID.");
  if (!msg.labels?.round) throw Error("Task " + id + " has no round label.");
  if (msg.labels.round !== cfg.round) throw Error("Task " + id + " belongs to Swarm " + msg.labels.round + ", not to Swarm " + cfg.round + ".");
  if (!belongs(cfg, msg)) throw Error("Task " + id + " is outside the verified queues of Swarm " + cfg.round + ".");
  const task = msg.task;
  if (seat) {
    const worker = assignee(cfg, task);
    // A reassignment changes the assignee immediately, but leaves the old
    // lease in place. Its holder may only surrender that lease.
    if (need === "release" && taskState(task) === "claimed" && task.claim.actor === actor(seat)) return msg;
    if (seat !== worker) throw Error("Task " + id + " is assigned to " + (worker ?? "no worker") + ". Check tasks before acting as " + seat + ".");
    if (need === "ready" && taskState(task) !== "ready") throw Error("Task " + id + " is " + taskState(task) + ". Claim only ready work.");
    if (["claim", "release"].includes(need) && (taskState(task) !== "claimed" || task.claim?.actor !== actor(seat))) {
      throw Error("Task " + id + " requires a live claim by " + seat + ". Check tasks and claim it when ready.");
    }
  }
  return msg;
}

// A changed assignment need not move the thread. Read every recorded queue.
export function listTasks(cfg, call, seat = null, state = "open") {
  if (!["open", "all", "ready", "claimed", "waiting", "blocked", "completed", "failed", "canceled"].includes(state)) throw Error("Unknown task state.");
  const tasks = [];
  for (const queue of Object.values(cfg.queues)) {
    let after;
    for (;;) {
      const page = call("tasks", queue, "--label", "round=" + cfg.round, "--state", state, "--limit", "100",
        ...(after ? ["--after", after] : []));
      for (const thread of page.tasks) {
        const msg = thread.message;
        if (belongs(cfg, msg) && (!seat || assignee(cfg, msg.task) === seat)) tasks.push(thread);
      }
      if (page.tasks.length < 100) break;
      if (!page.cursor || page.cursor === after) throw Error("Task listing has stopped advancing.");
      after = page.cursor;
    }
  }
  return { tasks };
}

export function assign(cfg, call, url, worker, needs, brief, request = null) {
  if (!cfg.workers.includes(worker)) throw Error("Expected a worker: " + cfg.workers.join(", "));
  for (const id of needs) loadTask(cfg, call, id);
  return operation(cfg.dir, "assign", { worker, needs, brief }, (key) => runVbJson([
    "tasks", "create", cfg.queues[worker], "-", "--for", worker, "--label", "round=" + cfg.round,
    ...needs.flatMap((id) => ["--needs", id]), "--idempotency-key", key, "--no-sync",
  ], { url, profile: cfg.lead, input: brief, round: cfg }), request);
}

const completion = (cfg, id, epoch) => path.join(cfg.dir, "_completions", id + "-" + epoch + ".json");

// Only report a worker's observation for the same live lease. Status may run
// under different permissions and must never infer that a claim file exists.
const issueFile = (cfg, id, epoch) => path.join(cfg.dir, "_claim-issues", id + "-" + epoch + ".json");

export function leaseFacts(cfg, msg, state) {
  const { task, id } = msg;
  const needs = (task.needs ?? []).map(String);
  const holder = state === "claimed" ? cfg.workers.find((name) => actor(name) === task.claim.actor) ?? null : null;
  const issue = holder && readJson(issueFile(cfg, id, task.epoch));
  const current = issue && issue.seat === holder && issue.until === task.claim.until;
  return { needs, holder, claimIssue: current ? issue.reason : null };
}

function claimProblem(cfg, seat, msg, reason) {
  const { id, task } = msg;
  const { until } = task.claim;
  try { writeJson(issueFile(cfg, id, task.epoch), { seat, until, reason }); }
  catch { /* The agent still needs the recovery steps if shared writes fail. */ }
  const assigned = assignee(cfg, task) === seat;
  return Error("Board shows task #" + id + " claimed by " + seat + " until " + until +
    ", but local ownership is unconfirmed. Stop work and tell the lead. Restore the original Board port, HOME and XDG_CONFIG_HOME. " +
    (assigned ? "Run heartbeat " + id + " to verify ownership. If proof is missing, wait for expiry and claim again only if still assigned and ready."
      : "This task was reassigned. Release the old claim if possible or wait for expiry."));
}

export function changeTask(cfg, board, seat, verb, args) {
  const [value, note, flag, kind] = args;
  const id = threadId(value);
  const ownerOnly = ["unblock", "reassign"].includes(verb);
  if (!ownerOnly && !["claim", "release", "heartbeat", "complete", "block"].includes(verb)) throw Error("Unsupported task command.");
  if (ownerOnly && seat !== cfg.lead) throw Error("Only the lead may " + verb + " a task.");
  if (verb === "block") {
    if (flag !== "--kind" || args.length !== 4 || !["needs_input", "awaiting_approval"].includes(kind) || !note?.trim() || note.startsWith("-")) {
      throw Error("Use block ID 'question' --kind needs_input|awaiting_approval.");
    }
  } else if (args.length > (["complete", "heartbeat", "reassign"].includes(verb) ? 2 : 1) ||
      note?.startsWith("-")) throw Error("Invalid " + verb + " arguments.");
  return locked(cfg.dir, "task-" + id, () => {
    const need = verb === "claim" ? "ready" : verb === "block" ? null : verb === "release" ? "release" : "claim";
    const msg = loadTask(cfg, board, id, ownerOnly ? null : seat, need);
    if (verb === "claim") {
      checkClaimStore();
      try {
        const result = board("tasks", "claim", id);
        if (result?.task?.id !== id || !result.claim?.until) throw Error("Missing Board claim receipt for task #" + id + ".");
        return result;
      } catch (error) {
        // Board can grant a lease before its CLI saves the proof. A failed
        // command must never be retried blindly or treated as a usable claim.
        let latest;
        try { latest = loadTask(cfg, board, id); }
        catch { throw Error("Unknown claim outcome for task #" + id + ". Stop work and verify status with the lead before retrying."); }
        if (taskState(latest.task) === "claimed" && latest.task.claim.actor === actor(seat)) {
          throw claimProblem(cfg, seat, latest, "claim_unconfirmed");
        }
        throw error;
      }
    }
    const call = (...argv) => {
      try { return board(...argv); }
      catch (error) {
        if (msg.task.claim?.actor === actor(seat) && /claim_not_held|You hold no claim/.test(error.message)) {
          throw claimProblem(cfg, seat, msg, "proof_unavailable");
        }
        throw error;
      }
    };
    const file = path.join(cfg.dir, "_blocks", id + "-" + msg.task.epoch + ".json");
    if (verb === "block") {
      const saved = readRecord(file);
      if (saved && (saved.seat !== seat || saved.kind !== kind || saved.note !== note)) {
        throw Error("Retry task " + id + " with its original question and kind.");
      }
      if (!saved || msg.task.state !== "blocked") {
        loadTask(cfg, call, id, seat, "claim");
        writeJson(file, { seat, kind, note });
        call("tasks", "block", id, note, "--kind", kind);
      } else if (msg.task.blocked?.kind !== kind || msg.task.blocked?.reason !== note) {
        throw Error("The recorded block differs from the Board. Check task " + id + ".");
      }
      const question = post(cfg, seat, ["--question", "--source", id, "--request-id", "block-" + id + "-" + msg.task.epoch, note], call);
      writeJson(file, { seat, kind, note, question: question.threadId });
      return { status: "blocked", taskId: id, question: question.threadId, kind };
    }
    if (verb === "unblock") {
      const block = readRecord(file);
      if (msg.task.state === "blocked" && block && !block.question) {
        throw Error("Ask " + block.seat + " to retry block " + id + " with the original question and kind to finish posting it.");
      }
      if (msg.task.state !== "blocked" || !block?.question || !answerIn(cfg, readThread(cfg, call, block.question))) {
        throw Error("Task " + id + " needs a verified answer before the lead can unblock it.");
      }
    }
    if (verb === "reassign") {
      if (!cfg.workers.includes(note)) throw Error("Expected a worker in this round.");
      return call("tasks", "assign", id, note);
    }
    if (verb === "heartbeat") {
      call("tasks", "renew", id);
      try { fs.unlinkSync(issueFile(cfg, id, msg.task.epoch)); } catch { /* A new deadline also supersedes the report. */ }
      if (note) call("reply", id, note, "--no-sync");
      return { status: "renewed", taskId: id, profile: seat, notePosted: Boolean(note) };
    }
    const result = call("tasks", verb, id, ...(note ? [note] : []));
    // A completed task no longer exposes its claimant. Keep a receipt only
    // after Board accepts the claim, scoped to this task and lease epoch.
    if (verb === "complete") writeJson(completion(cfg, id, msg.task.epoch), { seat });
    return result;
  });
}

export function handoff(cfg, call, seat, payload) {
  if (payload?.agent !== seat || payload.branch !== cfg.branches[seat] || !payload.commit_sha) {
    throw Error("A handoff needs your agent, assigned branch and commit SHA or none.");
  }
  if (seat === cfg.lead && (payload.task_id !== "integration" || payload.phase !== "integration")) {
    throw Error('For a lead handoff use task_id "integration" and phase "integration". Put worker task IDs in the summary.');
  }
  let epoch = "integration";
  if (payload.task_id === "integration") {
    if (seat !== cfg.lead || payload.phase !== "integration") throw Error("Only the lead reports integration.");
  } else {
    const { id, task } = loadTask(cfg, call, payload.task_id, seat);
    epoch = task.epoch;
    const finished = task.state === "completed" && readRecord(completion(cfg, id, epoch))?.seat === seat;
    if (!finished && (taskState(task) !== "claimed" || task.claim.actor !== actor(seat))) {
      throw Error("A handoff requires a live claim or your recorded completion for this task.");
    }
  }
  return operation(cfg.dir, "handoff:" + seat, payload, (key) => call("reply", cfg.threads.handoffs,
    "--schema", "handoff@1", JSON.stringify(payload), "--no-sync", "--idempotency-key", key), sha(JSON.stringify([epoch, payload])));
}

export function evidence(cfg, message) {
  if (message.channel !== cfg.handoffs || message.re !== cfg.threads.handoffs || !["leader", "participant"].includes(senderOf(message, cfg))) return [];
  return (message.blocks ?? []).filter((b) => b.schema === "handoff" && b.version === 1 &&
    b.data?.agent === message.by.profile && b.data.branch === cfg.branches[b.data.agent] && b.data.commit_sha &&
    (/^\d+$/.test(b.data.task_id) || (b.data.task_id === "integration" && b.data.agent === cfg.lead && b.data.phase === "integration")))
    .map((block) => ({ ...block.data, messageId: message.id }));
}

export function handoffs(cfg, call) {
  const thread = readThread(cfg, call, cfg.threads.handoffs);
  return thread.replies.flatMap((msg) => evidence(cfg, msg));
}
