// Both pinned launchers import this module in the foreground. Scope comes
// from the verified round and checkout, never from raw URL or channel flags.
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { parseDurationMs } from "../lib/cli-args.mjs";
import { readinessNotice } from "../lib/council.mjs";
import { acknowledge, acquire, checkpoint, dispatch, heartbeat, HEARTBEAT, inbox, readDelivery, release } from "../lib/delivery.mjs";
import { readerFor, reconcile, routePage, verifySeat } from "../lib/feed.mjs";
import { closedStatus, ended, swarmWrite } from "../lib/swarm.mjs";
import { batchText, detectedTool, outputFormat } from "../lib/text.mjs";
import { display } from "../lib/tools.mjs";

export const listeningCommands = ["listen", "wait", "chunk", "catchup", "ack"];
const WINDOW = 2000;

function output(line) {
  const data = Buffer.from(line + "\n");
  let at = 0;
  const deadline = Date.now() + 3000;
  while (at < data.length) {
    try { at += fs.writeSync(1, data, at); }
    catch (error) {
      if (error.code !== "EAGAIN" || Date.now() > deadline) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

function closure(cfg) {
  if (cfg.mode === "council") return fs.readFileSync(path.join(cfg.dir, "phase"), "utf8") === "closed" ? { status: "closed" } : null;
  const end = ended(cfg);
  return end && closedStatus(end);
}

function limit(action, args) {
  const option = action === "chunk" ? "--chunk" : "--max-wait";
  const fallback = action === "chunk" ? 480000 : action === "wait" ? 21600000 : Infinity;
  if (!args.length) return fallback;
  if (action === "catchup" || args.length !== 2 || args[0] !== option || !args[1]) throw Error("Use " + action + (action === "catchup" ? "" : " [" + option + " DURATION]"));
  const duration = parseDurationMs(args[1]);
  if (!Number.isSafeInteger(duration) || duration < 1) throw Error("Use a positive time limit.");
  return duration;
}

export function notice(batch, replayed) {
  const { items, batchId, ackCommand } = batch;
  const sample = items.slice(0, 5).map((item) => item.kind === "readiness" ? "Huddle · " + item.type : item.sender + " #" + item.messageId +
    (item.threadId === item.messageId ? "" : " in #" + item.threadId));
  if (items.length > sample.length) sample.push("+" + (items.length - sample.length) + " more, inspect status --json");
  const summary = display(items[0].text.replace(/\s+/gu, " ").trim()).slice(0, 160);
  return batchId + (replayed ? " replayed" : "") + " · " + sample.join(", ") + " · " + summary + " · " + ackCommand;
}

function asJson(batch, replayed, fields) {
  const readyTasks = batch.items.filter((item) => item.readyKey);
  return { status: "event", ...fields, batchId: batch.batchId, replayed, ackCommand: batch.ackCommand,
    items: batch.items, readyTasks, events: batch.items.filter((item) => !item.readyKey) };
}

function transient(error) {
  if ([400, 401, 403, 404, 409].includes(error.status) ||
      /ownership mismatch|identity|permission|does not recognize|cannot tell|regressed|forbidden|invalid.cursor/i.test(error.message)) return false;
  return error.status >= 500 || /ECONN|EPIPE|socket|network|fetch failed|not answering|timed out|unreachable|not reachable/i.test(error.message);
}

// The local SQLite store can back off for seconds inside a long poll. A file
// notification is only a hint to finish that wait early. Never open the database
// or treat a file change as an event. Missing hints cost latency, not delivery.
function activityHint(cfg, wake) {
  let watcher;
  let timer;
  try {
    watcher = fs.watch(path.join(cfg.primary, ".board", "local.db-wal"), { persistent: false }, () => {
      timer ??= setTimeout(() => { timer = null; wake(); }, 12);
    });
    watcher.on("error", () => watcher.close());
  } catch { /* the SDK long poll works alone */ }
  return () => { clearTimeout(timer); watcher?.close(); };
}

// Only the facilitator watches member check-ins, listener leases and acks.
// Watch the containing directories because records are replaced atomically.
// A missed hint is reconciled on the next successful Board poll.
function councilHints(cfg, wake) {
  const watchers = [];
  let timer;
  function watch(dir, names) {
    try {
      const watcher = fs.watch(dir, { persistent: false }, (_, name) => {
        if (name && !names.includes(name)) return;
        timer ??= setTimeout(() => { timer = null; wake(); }, 80);
      });
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    } catch { /* polling is sufficient when a worktree cannot be watched */ }
  }
  watch(cfg.dir, ["config.json", "_session.json", "phase"]);
  for (const member of cfg.seats) {
    const box = inbox(cfg, member);
    watch(box.home, ["_session.json", "_watch.json", path.basename(box.file)]);
  }
  return () => { clearTimeout(timer); for (const watcher of watchers) watcher.close(); };
}

// No serial queue of background processes. This process owns its parent session,
// output, lease, one pending long poll and a timer for local closure/host loss.
export async function listen(cfg, seat, action, args) {
  verifySeat(cfg, seat);
  const box = inbox(cfg, seat);
  if (action === "ack") {
    if (args.length !== 1) throw Error("Use ack BATCH.");
    if (cfg.mode === "swarm") return swarmWrite(cfg.dir, () => {
      if (ended(cfg)) throw Error("This Swarm is closed. Its saved batches are read-only.");
      return acknowledge(box, args[0]);
    });
    return acknowledge(box, args[0]);
  }
  const text = ["wait", "catchup"].includes(action) && outputFormat(args) === "text";
  const duration = limit(action, args);
  const stream = action === "listen";
  const alreadyClosed = closure(cfg);
  if (alreadyClosed) {
    output(stream || text ? "closed · " + cfg.round : JSON.stringify(alreadyClosed));
    return;
  }
  const started = Date.now();
  const deadline = started + duration;
  const parent = process.ppid;
  const { token } = acquire(box, action, detectedTool() ?? "unknown");
  const stop = new AbortController();
  const signals = ["SIGINT", "SIGHUP", "SIGTERM"];
  const terminate = () => stop.abort(Error("Listener session ended. Rejoin to recover pending work."));
  const closed = () => closure(cfg);
  const check = () => {
    if (process.ppid !== parent || process.stdout.destroyed) terminate();
    stop.signal.throwIfAborted();
  };
  let closing = null;
  let cancelHint;
  let longPoll;
  const monitor = setInterval(() => {
    try {
      check();
      closing = closed();
      if (closing) stop.abort(Error("Round closed."));
    } catch (error) { stop.abort(error); }
  }, 500);
  const pulse = setInterval(() => {
    try { heartbeat(box, token); }
    catch (error) { stop.abort(error); }
  }, HEARTBEAT);
  for (const signal of signals) process.on(signal, terminate);
  process.stdout.on("error", terminate);
  process.stdout.on("close", terminate);
  let state;
  const facilitator = cfg.layout === 2 && cfg.mode === "council" && seat === cfg.facilitator;
  const milestone = () => {
    // Missing or interrupted local records cannot establish readiness.
    // Keep Board delivery alive so the facilitator can still receive help.
    try { return readinessNotice(cfg, state.lastReadiness); }
    catch { return null; }
  };
  const stopHints = facilitator && councilHints(cfg, () => {
    if (longPoll && milestone()) longPoll.abort();
  });
  const fields = () => ({ profile: seat, elapsedSec: Math.round((Date.now() - started) / 1000), cursors: state.cursors });
  const say = (obj) => dispatch(box, token, null, () => output(stream ? "closed · " + cfg.round : text ? display(obj.status + " · " + cfg.round) : JSON.stringify(obj)));
  const sent = new Set();
  let windowStart = 0;
  let count = 0;
  let merge = null;
  const emit = (batch, replayed) => {
    check();
    if (sent.has(batch.batchId)) return false;
    const written = dispatch(box, token, batch.batchId, (saved) => {
      if (stream) return output(notice(saved, replayed));
      const restartCommand = action === "catchup" ? null : box.command + " " + action +
        (args.length ? " " + args[0] + " " + duration + "ms" : "") + (text ? " --format text" : "");
      output(text ? batchText(saved, replayed, restartCommand) : JSON.stringify(asJson(saved, replayed, { ...fields(), restartCommand })));
    }, closed);
    if (written) {
      sent.add(batch.batchId);
      count += batch.items.length;
    }
    return written;
  };
  try {
    if ((closing = closed())) return void say(closing);
    state = readDelivery(box);
    const recovered = new Set(state.pending.map((b) => b.batchId));
    let reader = null;
    let outage = false;
    let backoff = 250;
    let drain = true;
    let scanAt = Infinity;
    while (true) {
      check();
      if ((closing = closed())) return void say(closing);
      try {
        if (!reader) {
          reader = await readerFor(cfg, seat);
          cancelHint?.();
          cancelHint = activityHint(cfg, () => longPoll?.abort());
          check();
          // Identity alone cannot prove the saved cursor still works. Publish
          // healthy contact only after the first verified feed response.
          heartbeat(box, token);
          drain = true;
          if (cfg.workers?.includes(seat)) scanAt = 0;
          for (const batch of state.pending) {
            if (emit(batch, recovered.has(batch.batchId)) && !stream) return;
          }
          merge = null;
        }
        const now = Date.now();
        if (now >= windowStart + WINDOW) {
          if (merge && stream) {
            const batch = state.pending.find((b) => b.batchId === merge);
            if (batch) emit(batch, false);
            merge = null;
          }
          windowStart = now;
          count = 0;
        }
        const leaseAt = Math.min(Infinity, ...Object.values(state.deadlines));
        const rescan = now >= scanAt || now >= leaseAt;
        // A committed local phase can become available without another
        // Board post (for example after a lost response). Only while a notice
        // is held, recheck its publication after a short, bounded long poll.
        const publication = state.deferred?.length ? now + 2000 : Infinity;
        const remaining = Math.min(deadline, scanAt, leaseAt, publication, merge && stream ? windowStart + WINDOW : Infinity) - now;
        const waiting = !drain && action !== "catchup" && remaining > 0;
        const wait = waiting ? Math.min(20, Math.ceil(remaining / 1000)) : 0;
        const timeout = AbortSignal.timeout(waiting ? Math.min(25000, remaining) : 10000);
        let response;
        longPoll = waiting ? new AbortController() : null;
        try {
          const signals = [stop.signal, timeout];
          if (longPoll) signals.push(longPoll.signal);
          response = await reader.poll({ after: state.cursor, wait }, AbortSignal.any(signals));
        } catch (error) {
          if (longPoll?.signal.aborted) { drain = true; continue; }
          if (!timeout.aborted || stop.signal.aborted) throw error;
          if (!waiting || remaining > 25000) throw Error("Board poll timed out.");
          drain = true;
          continue;
        } finally { longPoll = null; }
        check();
        const page = await routePage(cfg, seat, reader, response, state);
        const advanced = BigInt(page.cursor) > BigInt(state.cursor);
        // A separate deadline check also catches expirations without a new event.
        if (rescan && !advanced) {
          await reconcile(cfg, seat, reader, page);
          scanAt = Infinity;
        }
        check();
        if (advanced || rescan || page.items.length) {
          const saved = checkpoint(box, token, page, { closed, merge });
          if (!saved) continue;
          state = saved;
          if (sent.size > state.pending.length) {
            const pending = new Set(state.pending.map((b) => b.batchId));
            for (const id of sent) if (!pending.has(id)) sent.delete(id);
          }
        } else heartbeat(box, token, true);
        if (facilitator && !advanced) {
          const readiness = milestone();
          if (readiness) {
            const saved = checkpoint(box, token, { cursor: state.cursor, items: [], readiness }, { closed });
            if (!saved) continue;
            state = saved;
          }
        }
        if (outage) console.error("Board reconnected for " + seat + ".");
        outage = false;
        backoff = 250;
        const pending = state.pending.filter((b) => !sent.has(b.batchId));
        if (pending.length) {
          if (stream) {
            for (const batch of pending) {
              if (count >= 5 && Date.now() < windowStart + WINDOW) merge = batch.batchId;
              else emit(batch, false);
            }
          } else {
            merge = pending[0].batchId;
            if (!advanced && emit(pending[0], false)) return;
          }
        }
        if (advanced) { drain = true; continue; }
        drain = false;
        if ((closing = closed())) return void say(closing);
        if (action === "catchup") return void say({ status: "caught-up", ...fields(), events: [], readyTasks: [] });
        if (Date.now() >= deadline) {
          if (merge) {
            const batch = state.pending.find((b) => b.batchId === merge);
            if (batch) emit(batch, false);
          }
          const rearm = action === "chunk";
          if (!stream) say({ status: rearm ? "rearm" : "timeout", ...fields() });
          else console.error("Listener time limit reached. Rejoin to continue.");
          process.exitCode = rearm ? 2 : 1;
          return;
        }
      } catch (error) {
        check();
        if (!transient(error) || error.code === "EPIPE" || action === "catchup" || Date.now() >= deadline) throw error;
        if (!outage) console.error("Lost contact with the local Board for " + seat + ". Retrying.");
        heartbeat(box, token, false);
        reader = null;
        outage = true;
        await pause(Math.min(backoff, Math.max(0, deadline - Date.now())), null, { signal: stop.signal });
        backoff = Math.min(5000, backoff * 2);
      }
    }
  } catch (error) {
    if (closing) return void say(closing);
    throw error;
  } finally {
    if (stopHints) stopHints();
    cancelHint?.();
    clearInterval(monitor);
    clearInterval(pulse);
    for (const signal of signals) process.removeListener(signal, terminate);
    process.stdout.removeListener("error", terminate);
    process.stdout.removeListener("close", terminate);
    release(box, token);
  }
}
