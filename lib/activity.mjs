// Read-only activity shared by the dashboard and post --to feedback.
import fs from "node:fs";
import path from "node:path";
import { health, inbox, readDelivery, reachable } from "./delivery.mjs";
import { answerIn, directedTo, question, recipients, senderOf, swarmOutcome, userScope } from "./routing.mjs";
import { assignments, launchFacts } from "./launch-state.mjs";
import { readJoin, seatHome } from "./round.mjs";
import { readJson, readProject } from "./project.mjs";
import { readRecord } from "./state.mjs";
import { ended } from "./swarm.mjs";
import { display, executable } from "./tools.mjs";

const newer = (a, b) => BigInt(a) > BigInt(b);
const headline = (text) => display(String(text ?? "").trim().split(/\r?\n/)[0].replace(/^#+\s*/, "")).slice(0, 160);
export const stateLabel = (state) => state === "awaiting_check_in" ? "awaiting check-in" : state.replaceAll("_", " ");
export const age = (value) => value ? Math.max(0, Math.round((Date.now() - Date.parse(value)) / 1000)) : null;

export function commands(primary = process.cwd()) {
  const binary = executable("huddle");
  const global = Boolean(binary && !binary.includes("/_npx/") && !binary.includes("/node_modules/.bin/") && !binary.includes("/dlx/"));
  if (global) return { home: "huddle", cli: "huddle" };
  const base = path.join(primary, ".board", "board");
  const cli = executable(base) ? ".board/board" : fs.existsSync(base + ".mjs") ? "node .board/board.mjs" : "npx @latentsignal/huddle";
  return { home: "npx @latentsignal/huddle", cli };
}

export function recover(cfg, name, row, seat) {
  const kind = assignments(cfg)[name]?.interface;
  const cli = commands(cfg.primary).cli;
  const resume = "Resume the " + name + " chat, check for approval prompts and repeat the join instruction.";
  const context = readJson(path.join(cfg.roots[name], ".board", "context.json"));
  if (context?.round !== cfg.round || context?.profile !== name || readProject(cfg.primary)?.current !== cfg.round) {
    return "Check the original round and checkout for " + name + ". Follow its pinned prompt.";
  }
  const join = seat ? (seat.joinedAt ? seat : null) : readJoin(seatHome(cfg.roots[name], cfg.mode, cfg.round));
  const launch = seat?.launch ?? launchFacts(cfg, name);
  const last = launch.attempts.at(-1);
  if (launch.staged) return "Waiting for the foreground launch review.";
  if (last && (!join || last.at >= join.checkedAt)) {
    if (last.status === "requested") return "Awaiting check-in from " + name + ". Check the original chat for a draft or approval prompt.";
    return "Check the " + name + " launch. " + last.nextStep;
  }
  if (!join && kind !== "existing") {
    if (row?.argv) return "Start " + name + " with " + cli + " run " + name + " in " + display(cfg.primary) + ".";
    return "Open " + display(cfg.roots[name]) + " for " + name + " and paste its join instruction from " + cli + " launch.";
  }
  if (kind === "existing" || kind === "manual" || !kind) return resume + " Use the assigned folder " + display(cfg.roots[name]) + ".";
  if (!row) return resume + " Review the current options with " + cli + " launch in " + display(cfg.primary) + ".";
  if (!row.argv && row.promptDelivery !== "prefill") return resume + " " + (row.reason ?? "") +
    " Open the assigned folder " + display(cfg.roots[name]) + " and paste the join instruction.";
  const next = kind === "desktop" ? " launch --open --seat " : " run ";
  return resume + " If it has stopped, use " + cli + next + name + " from " + display(cfg.primary) + ".";
}

export function listenerFacts(cfg, seat) {
  if (cfg.layout === 2) {
    try {
      const box = inbox(cfg, seat);
      const status = health(box);
      return { ...status, heartbeatAgeSeconds: age(status.heartbeat), contactAgeSeconds: age(status.contact),
        batches: readDelivery(box).pending };
    } catch (error) {
      return { status: "unknown", error: display(error.message), pending: null, batches: null, wake: "unverified" };
    }
  }
  return { status: "unknown", pending: null, batches: null, wake: "unverified" };
}

function* threads(call, channel) {
  let before;
  do {
    const page = call("read", channel, "--limit", "200", ...(before ? ["--before", before] : []));
    yield* page.threads;
    if (page.older && page.older === before) throw Error("Board history did not advance.");
    before = page.older;
  } while (before);
}

const repliesOf = (call, row) => row.replies > 1 ? call("read", row.message.id).replies : row.last ? [row.last] : [];

function delivery(cfg, seat, id) {
  try {
    const state = readDelivery(inbox(cfg, seat));
    const emitted = state.emitted[id];
    const ack = state.acknowledged[emitted?.batchId];
    const pending = state.pending.find((batch) => batch.items.some((item) => item.messageId === id));
    return { emittedAt: emitted?.at ?? null, acknowledgedAt: ack?.at ?? null,
      delivery: ack ? "acknowledged" : emitted ? "emitted" : pending ? "pending" : "queued" };
  } catch { return { emittedAt: null, acknowledgedAt: null, delivery: "unknown" }; }
}

function request(cfg, message, replies, seat) {
  const reply = replies.find((msg) => !msg.deleted && senderOf(msg, cfg) === "participant" && msg.by.profile === seat);
  return { id: message.id, seat, postedAt: message.createdAt, ageSeconds: age(message.createdAt), replyId: reply?.id ?? null,
    repliedAt: reply?.createdAt ?? null, ...delivery(cfg, seat, message.id) };
}

export function requestFeedback(cfg, call, seat, id) {
  const listener = listenerFacts(cfg, seat);
  const outstanding = [];
  let current;
  try {
    for (const row of threads(call, cfg.talk)) {
      if (directedTo(cfg, row.message) !== seat) continue;
      const item = request(cfg, row.message, repliesOf(call, row), seat);
      if (!item.replyId) outstanding.push(item.id);
      if (item.id === id) current = item;
    }
  } catch {
    // A confirmed post must not turn into an ambiguous failure because the
    // subsequent health read failed. The original thread ID is authoritative.
    return { id, seat, listener: listener.status, outstanding: null, recovery: recover(cfg, seat), delivery: "unknown" };
  }
  return { ...current, id, seat, listener: listener.status, lastAck: listener.lastAck ?? null,
    outstanding, outstandingCount: outstanding.length, recovery: reachable(listener.status) ? null : recover(cfg, seat) };
}

export function activity(cfg, call, inspector, closed) {
  const questions = [];
  const requests = [];
  const end = cfg.mode === "swarm" ? ended(cfg) : null;
  const cutoff = cfg.mode === "swarm" ? end?.cursor :
    closed ? readRecord(path.join(cfg.dir, "_advances", "closed.json"))?.posted?.message?.id : null;
  const visible = (msg) => !msg.deleted && (!cutoff || !newer(msg.id, cutoff));
  const link = (id) => inspector + "activity?thread=" + id;
  let outcome = null;
  let lastFromUser = null;
  for (const channel of [cfg.talk, cfg.user]) {
    for (const row of threads(call, channel)) {
      const root = row.message;
      if (!visible(root) || (channel === cfg.user && !userScope(cfg, root))) continue;
      const to = directedTo(cfg, root);
      const ask = question(cfg, root);
      const isOutcome = cfg.mode === "swarm" ? swarmOutcome(cfg, root) && (!end?.outcomeId || root.id === end.outcomeId) :
        closed && root.channel === cfg.talk && root.labels?.outcome === cfg.round && senderOf(root, cfg) === "leader";
      if (isOutcome && (!outcome || newer(root.id, outcome.id))) {
        outcome = { id: root.id, text: headline(root.text.replace(/^closed · /, "")), body: root.text, link: link(root.id) };
      }
      if (!ask && !to && lastFromUser && !newer(row.last?.id ?? root.id, lastFromUser.id)) continue;
      const replies = repliesOf(call, row).filter(visible);
      if (to) requests.push(request(cfg, root, replies, to));
      if (ask && !answerIn(cfg, { message: root, replies })) {
        questions.push({ id: root.id, from: root.by.profile, owner: root.by.profile, text: headline(root.text), askedAt: root.createdAt,
          ageSeconds: age(root.createdAt), link: link(root.id), source: root.labels.source, mode: cfg.mode, round: cfg.round });
      }
      for (const msg of [root, ...replies]) {
        if (senderOf(msg, cfg) !== "user" || (lastFromUser && !newer(msg.id, lastFromUser.id))) continue;
        const audience = recipients(cfg, msg, root);
        if (!audience.length) continue;
        lastFromUser = { id: msg.id, threadId: root.id, link: link(root.id), text: headline(msg.text), at: msg.createdAt,
          recipients: audience, delivered: Object.fromEntries(audience.map((name) => [name, Boolean(delivery(cfg, name, msg.id).emittedAt)])) };
      }
    }
  }
  return { questions, requests, lastFromUser, outcome, silent: Boolean(closed) };
}
