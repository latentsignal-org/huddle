// One read-only SDK handle. Routing a page may require the verified root of
// a reply or the resulting state of a task. It never requires another waiter.
import { announcementReady } from "./council.mjs";
import { channels } from "./channels.mjs";
import { connect, roundUrl, verifyCheckout } from "./round.mjs";
import { actor, leader, principal, recipients, roster, senderOf } from "./routing.mjs";
import { assignee, belongs, evidence, taskState } from "./tasks.mjs";

export function verifySeat(cfg, seat, cwd = process.cwd()) {
  if (!roster(cfg).includes(seat)) throw Error("Only a participant can consume this round's events.");
  verifyCheckout(cfg, seat, { cwd });
  return roundUrl(cfg);
}

export async function readerFor(cfg, seat) {
  const url = verifySeat(cfg, seat);
  connect(cfg, seat);
  process.env.BOARD_URL = url;
  const { board } = await import("@vercel/board");
  const allowed = channels(cfg).filter((channel) => channel !== cfg.log || seat === cfg.facilitator);
  const can = Object.fromEntries(allowed.map((channel) => [channel, ["read"]]));
  const reader = board().as(seat, { can });
  const who = await reader.me();
  if (who.profile !== seat || who.principal !== principal || who.actor !== actor(seat) ||
      !who.can || Object.keys(who.can).length !== allowed.length || !allowed.every((ch) => who.can[ch]?.join(",") === "read")) {
    throw Error("Board identity or read scope mismatch for " + seat + ". Verify the local profile and restore the original Board.");
  }
  const welcome = (await reader.thread(cfg.threads.welcome, { limit: 1 })).message;
  if (welcome.channel !== cfg.talk || welcome.labels?.project !== cfg.project || welcome.labels?.welcome !== cfg.round ||
      senderOf(welcome, cfg) !== "leader") throw Error("Board ownership mismatch. Resume the original project before listening.");
  return reader;
}

const leadEvents = new Set(["task.blocked", "task.failed", "task.completed", "task.assigned"]);

function itemFor(cfg, event, message, intent) {
  const from = senderOf(message, cfg);
  return { eventCursor: String(event.cursor), messageId: String(message.id), threadId: String(message.re ?? message.id),
    sender: from === "user" ? "user" : message.by?.profile ?? "Board", recipients: intent, from,
    kind: message.re ? "reply" : "channel", id: String(message.id), channel: message.channel, type: event.type,
    author: message.author?.handle ?? message.by?.profile ?? "unknown", createdAt: event.createdAt,
    labels: message.labels ?? {}, blocks: message.blocks ?? [], text: message.text ?? "" };
}

function taskItem(cfg, event, msg, target) {
  const item = itemFor(cfg, event, msg, [target]);
  const by = event.payload?.by;
  const sender = by?.actor === actor(by?.profile) && by.principal === principal ? by.profile : "Board";
  return { ...item, kind: "task", taskId: item.id, sender, queue: msg.channel, state: taskState(msg.task),
    assignee: assignee(cfg, msg.task), from: sender === cfg.lead ? "leader" : sender === "Board" ? "board" : "participant" };
}

// Stock Board folds an expired lease into ready state even before it writes the
// expiry event. Use the claim epoch to avoid waking twice for the same expiry.
function observe(cfg, seat, page, msg, event) {
  if (!belongs(cfg, msg)) return;
  const id = msg.id;
  const task = msg.task;
  const state = taskState(task);
  const mine = assignee(cfg, task) === seat;
  if (state === "claimed" && mine) page.deadlines[id] = Date.parse(task.claim.until);
  else delete page.deadlines[id];
  if (state !== "ready" || !mine) {
    delete page.ready[id];
    return;
  }
  const expired = event?.type === "task.expired" || task.state === "claimed" || msg.labels["board.task"] === "claimed";
  const marker = [id, task.epoch, expired ? "expiry" : msg.version].join("/");
  if (page.ready[id] === marker) return;
  // Any task mutation can return work to ready, including removing the
  // final dependency. The current Board state and assignee are authoritative.
  page.ready[id] = marker;
  const notice = taskItem(cfg, event ?? { type: expired ? "task.expired" : "task.ready", cursor: String(msg.version), createdAt: msg.createdAt }, msg, seat);
  page.items.push({ ...notice, readyKey: marker, reconciled: !event });
}

export async function reconcile(cfg, seat, reader, page) {
  if (!cfg.workers?.includes(seat)) return;
  const seen = new Set();
  for (const channel of Object.values(cfg.queues)) {
    let after;
    for (;;) {
      const rows = await reader.tasks.list({ channel, label: { round: cfg.round }, state: "open", limit: 100, ...(after ? { after } : {}) });
      for (const { message } of rows.tasks) {
        seen.add(message.id);
        observe(cfg, seat, page, message);
      }
      if (rows.tasks.length < 100) break;
      if (!rows.cursor || rows.cursor === after) throw Error("Board task cursor did not advance.");
      after = rows.cursor;
    }
  }
  for (const name of ["ready", "deadlines"]) {
    for (const id of Object.keys(page[name])) if (!seen.has(id)) delete page[name][id];
  }
}

export async function routePage(cfg, seat, reader, response, state) {
  if (!/^\d+$/.test(response.cursor) || BigInt(response.cursor) < BigInt(state.cursor)) throw Error("Board cursor regressed. Check the original local Board.");
  const page = { cursor: String(response.cursor), items: [], ready: { ...state.ready }, deadlines: { ...state.deadlines } };
  const roots = new Map();
  async function find(id) {
    if (!roots.has(id)) roots.set(id, (await reader.thread(id, { limit: 1 })).message);
    return roots.get(id);
  }
  const taskEvents = new Map();
  for (const event of response.events) {
    if (BigInt(event.cursor) <= BigInt(state.cursor)) continue;
    const msg = event.message;
    if (!msg || msg.deleted) continue;
    if (event.type.startsWith("task.") && belongs(cfg, msg)) {
      taskEvents.set(msg.id, event);
      if (seat === cfg.lead && leadEvents.has(event.type)) {
        const item = taskItem(cfg, event, msg, seat);
        if (item.sender !== seat) page.items.push(item);
      }
      continue;
    }
    if (event.type !== "message.posted") continue;
    if (msg.channel === cfg.handoffs) {
      const blocks = evidence(cfg, msg);
      if (!blocks.length || msg.by.profile === seat) continue;
      if (seat !== cfg.lead && !blocks.some((b) => b.task_id === "integration")) continue;
      const item = itemFor(cfg, event, msg, [seat]);
      page.items.push({ ...item, kind: "handoff", taskId: blocks[0].task_id, text: blocks[0].summary });
      continue;
    }
    if (![cfg.talk, cfg.user, cfg.log].includes(msg.channel)) continue;
    if (!msg.re) roots.set(msg.id, msg);
    const root = msg.re ? await find(msg.re) : msg;
    const intent = recipients(cfg, msg, root);
    if (intent.includes(seat)) page.items.push(itemFor(cfg, event, msg, intent));
  }
  // A queue transition may already be obsolete by the time a page arrives.
  // Do not invite a worker to act on a blocked, claimed or reassigned task.
  if (seat !== leader(cfg)) {
    for (const [id, event] of taskEvents) observe(cfg, seat, page, await find(id), event);
  }
  if (cfg.mode === "council") {
    page.deferred = [];
    const notices = [...(state.deferred ?? []), ...page.items];
    page.items = [];
    for (const item of notices) {
      if (announcementReady(cfg, item)) page.items.push(item);
      else page.deferred.push(item);
    }
  }
  page.items.sort((a, b) => Number(BigInt(a.eventCursor) - BigInt(b.eventCursor)));
  return page;
}
