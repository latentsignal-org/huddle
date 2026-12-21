// A single consumer lease and a durable, explicitly acknowledged inbox per seat.
// Polling happens outside the lock. Every change re-reads the latest state inside
// it, including after a concurrent ack. A displaced owner cannot write or print.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJson } from "./project.mjs";
import { seatHome } from "./round.mjs";
import { alive, locked, owner, readRecord } from "./state.mjs";

export const HEARTBEAT = 30000;
export const EXPIRY = 90000;
const stamp = () => new Date().toISOString();
const fresh = (time, now) => Number.isFinite(Date.parse(time)) && now - Date.parse(time) < EXPIRY && Date.parse(time) <= now + 1000;

export function inbox(cfg, seat) {
  if (!Object.hasOwn(cfg.roots, seat) || !/^[a-z][a-z0-9-]*$/.test(seat) || cfg.layout !== 2) throw Error("Cannot identify this seat's inbox.");
  const home = seatHome(cfg.roots[seat], cfg.mode, cfg.round);
  const scope = [cfg.project, cfg.mode, cfg.round, seat].join("/");
  return { scope, home, seat, start: cfg.openingCursor, command: ".board/" + cfg.mode + "/" + cfg.round + "/board",
    lease: path.join(home, "_watch.json"), file: path.join(home, seat + ".json") };
}

export function readDelivery(box) {
  const state = readRecord(box.file, { version: 2, scope: box.scope, cursor: box.start, cursors: { feed: box.start },
    pending: [], deferred: [], acknowledged: {}, emitted: {}, ready: {}, deadlines: {} });
  if (state?.scope !== box.scope || Object.values(state.deadlines ?? {}).some((n) => !Number.isFinite(n)) || !Array.isArray(state.deferred ?? []) || state.version !== 2 || !Array.isArray(state.pending) || !/^\d+$/.test(state.cursor) ||
      BigInt(state.cursor) < BigInt(box.start) || !state.acknowledged || !state.emitted || !state.ready || !state.deadlines) {
    throw Error("Invalid delivery checkpoint in " + box.file + ". Preserve it and recover the original file.");
  }
  return state;
}

function readLease(box) {
  const lease = readRecord(box.lease);
  if (lease && (lease.scope !== box.scope || !lease.token || !lease.pid || !lease.heartbeat)) throw Error("Invalid listener record for " + box.seat + ".");
  return lease;
}

// One-shot consumers exit while their host handles a batch and starts the
// next wait. A replay must not extend this window indefinitely.
export const PROCESSING_MS = 30000;
export const reachable = (status) => status === "listening" || status === "processing";

function processing(state, now) {
  const last = state.lastEmission;
  if (!last || !["wait", "chunk"].includes(last.method)) return false;
  const receipt = state.acknowledged[last.batchId];
  const at = receipt?.at ?? state.pending.find((b) => b.batchId === last.batchId)?.emittedAt;
  const elapsed = now - Date.parse(at);
  return elapsed >= 0 && elapsed < PROCESSING_MS;
}

export function health(box, now = Date.now()) {
  const lease = readLease(box);
  const state = readDelivery(box);
  const active = Boolean(lease && fresh(lease.heartbeat, now) && alive(lease));
  const method = lease?.method ?? state.method ?? null;
  const contact = lease?.contact ?? state.contact ?? null;
  const listening = active && lease.connected && fresh(lease.contact, now);
  return { status: listening ? "listening" : lease ? "stale" : processing(state, now) ? "processing" : "not_listening", active,
    method, heartbeat: lease?.heartbeat ?? null, contact, host: lease?.host ?? state.host ?? null,
    wake: "unverified", pending: state.pending.length, lastAck: state.lastAck ?? null,
    oldestPending: state.pending[0]?.savedAt ?? null, lastEmission: state.lastEmission ?? null };
}

export function acquire(box, method, host, { now = Date.now() } = {}) {
  return locked(box.home, "delivery", () => {
    const previous = readLease(box);
    if (previous && fresh(previous.heartbeat, now) && alive(previous)) {
      throw Error(box.seat + " already has a listener (" + previous.method + "). Reuse the attached session or stop it before retrying.");
    }
    const state = readDelivery(box);
    const lease = { scope: box.scope, ...owner(), method, host, heartbeat: new Date(now).toISOString(), contact: state.contact ?? null, connected: false };
    writeJson(box.lease, lease);
    return lease;
  });
}

function owned(box, token, fn) {
  return locked(box.home, "delivery", () => {
    const current = readLease(box);
    if (current?.token !== token) throw Error("Lost listener ownership for " + box.seat + ". Reuse the current listener.");
    return fn(current);
  });
}

export function release(box, token) {
  return locked(box.home, "delivery", () => {
    if (readLease(box)?.token === token) fs.unlinkSync(box.lease);
  });
}

export function heartbeat(box, token, contact = null) {
  return owned(box, token, (lease) => {
    const now = stamp();
    lease.heartbeat = now;
    if (contact !== null) lease.connected = contact;
    if (contact) lease.contact = now;
    writeJson(box.lease, lease);
  });
}

// Returned cursors include ignored or filtered events. An item is never
// delivered just because the cursor has passed it.
export function checkpoint(box, token, page, { closed = () => false, merge = null } = {}) {
  return owned(box, token, (lease) => {
    if (closed()) return null;
    const state = readDelivery(box);
    if (!/^\d+$/.test(page.cursor) || BigInt(page.cursor) < BigInt(state.cursor)) {
      throw Error("Board cursor regressed for " + box.seat + ". Verify the original Board and checkpoint before resuming.");
    }
    const held = new Set(state.deferred?.map((item) => item.eventCursor));
    const seen = new Set();
    const items = page.items.filter((item) => {
      if (!/^\d+$/.test(item.eventCursor) || (!item.reconciled && BigInt(item.eventCursor) > BigInt(page.cursor))) throw Error("Invalid Board event cursor.");
      if (item.reconciled) {
        if (state.ready[item.taskId] === item.readyKey) return false;
      } else if (BigInt(item.eventCursor) <= BigInt(state.cursor) && !held.has(item.eventCursor)) return false;
      const key = item.readyKey ?? item.eventCursor;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const now = stamp();
    // Local Council notices share the inbox and replay fence, but never
    // fabricate a Board ID, advance a feed cursor or acknowledge a post.
    if (page.readiness && page.readiness.key !== state.lastReadiness) {
      items.push({ ...page.readiness, kind: "readiness", sender: "Huddle", labels: {} });
      state.lastReadiness = page.readiness.key;
    }
    state.cursor = page.cursor;
    state.cursors = { feed: page.cursor };
    if (page.deferred) state.deferred = page.deferred;
    if (page.ready) state.ready = page.ready;
    if (page.deadlines) state.deadlines = page.deadlines;
    Object.assign(state, { contact: now, method: lease.method, host: lease.host });
    if (items.length) {
      const tail = state.pending.find((b) => b.batchId === merge && !b.emittedAt);
      if (tail) tail.items.push(...items);
      else {
        const batchId = "b-" + randomUUID();
        state.pending.push({ batchId, savedAt: now, items, ackCommand: box.command + " ack " + batchId });
      }
    }
    if (closed()) return null;
    writeJson(box.file, state);
    writeJson(box.lease, { ...lease, heartbeat: now, connected: true, contact: now });
    return state;
  });
}

// Output is synchronous and fenced. A broken pipe, crash or interrupted write
// can leave a pending batch but cannot turn it into a confirmed delivery.
export function dispatch(box, token, batchId, write, closed = () => false) {
  return owned(box, token, (lease) => {
    const state = readDelivery(box);
    const batch = state.pending.find((b) => b.batchId === batchId);
    if ((batchId && !batch) || closed()) return false;
    write(batch, state);
    if (batch) {
      const now = stamp();
      batch.emittedAt ??= now;
      for (const item of batch.items) {
        if (item.kind === "readiness") continue;
        state.emitted[item.eventCursor] ??= { batchId, at: now, id: item.messageId ?? item.taskId };
      }
      state.lastEmission = { batchId, at: now, method: lease.method };
      writeJson(box.file, state);
    }
    return true;
  });
}

export function acknowledge(box, batchId) {
  if (!/^b-[a-f0-9-]{36}$/.test(batchId)) throw Error("Use ack BATCH with the exact batch ID from this seat.");
  return locked(box.home, "delivery", () => {
    const state = readDelivery(box);
    if (state.acknowledged[batchId]) return state.acknowledged[batchId];
    const index = state.pending.findIndex((batch) => batch.batchId === batchId);
    if (index < 0) throw Error("Unknown batch for " + box.seat + ". Check this round's status for pending IDs.");
    const [batch] = state.pending.splice(index, 1);
    const boardItems = batch.items.filter((i) => i.kind !== "readiness");
    const receipt = { status: "acknowledged", batchId, at: stamp(), cursors: boardItems.map((i) => i.eventCursor),
      ids: boardItems.map((i) => i.messageId ?? i.taskId) };
    state.acknowledged[batchId] = receipt;
    state.lastAck = receipt;
    writeJson(box.file, state);
    return receipt;
  });
}
