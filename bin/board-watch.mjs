#!/usr/bin/env node
/**
 * Resilient >15m multi-source Board watcher. The checkout launcher starts it
 * (`.board/board wait`, `chunk`, `catchup`) with the seat's address, profile and
 * targets; it is not installed on PATH.
 *
 * Meant to run in the background of an agent session, so that waits of 15 minutes
 * to several hours never time out silently, never lose their position, never wake
 * on the seat's own messages, and notice at once when a `--needs` task turns `ready`.
 *
 * Exit codes for `board-watch wait`:
 *   0 — Real external event(s) or ready task(s) arrived (JSON payload printed to stdout)
 *   2 — Quiet chunk boundary reached in `--mode chunk` (cursor saved; caller should re-run immediately)
 *   1 — Max wait elapsed or fatal error
 */
import fs from "node:fs";
import path from "node:path";
import { formatVbDuration, parseArgs, parseDurationMs } from "../lib/cli-args.mjs";
import { mentionsProfile } from "../lib/mentions.mjs";
import { taskList } from "../lib/tasks.mjs";
import { runVb, runVbJson, spawnVb } from "../lib/vb.mjs";

function printHelp() {
  console.log(`board-watch — Resilient >15m Vercel Board watcher

Usage:
  board-watch wait [options]

Wait Options:
  --url <url>                 Board API URL
  --as <profile>              Agent profile name
  --re <threadId>             Watch replies in a thread (repeatable)
  --queue <channel>           Watch a task queue channel for ready tasks + new posts (repeatable)
  --task-label <key=value>    Count only ready tasks that carry this label
  --stop-file <path>          Report closed and exit 0 once this file exists, without reading further
  --channel <channel>         Watch a channel or prefix (repeatable)
  --follow-replies            Deliver every new reply in watched channels, including intermediate replies
  --leader <profile>          The facilitator or lead. With it, channel posts by other participants reach
                              you only when they mention you or answer your thread.
  --participants <a,b,c>      Everyone in the session. A post by anyone else, such as the user in the
                              inspector, reaches every participant.
  --once                      Consume current events, save cursor and exit without waiting
  --mode <loop|chunk>         loop: auto-rearm up to --max-wait (default); chunk: exit 2 after --chunk
  --chunk <duration>          Length of each internal vb wait call (default: 8m)
  --max-wait <duration>       Max total duration in --mode loop (default: 6h)
  --poll-interval <duration>  Interval for checking ready --queue tasks (default: 15s)
  --state-dir <dir>           Directory for atomic cursor files (default: .board/state)
  --state-file <path>         Explicit cursor JSON file path
  --after <id>                Seed cursor override for initial wait
  --no-ignore-self            Also wake on messages authored by --as <profile>
  -h, --help                  Show this help message

Exit Codes (wait):
  0 = event(s) or ready task(s) arrived (JSON on stdout)
  2 = quiet chunk boundary in --mode chunk (safe to re-invoke immediately)
  1 = max-wait timeout or error
`);
}

function idGt(a, b) {
  if (!a) return false;
  if (!b) return true;
  const sa = String(a);
  const sb = String(b);
  if (/^\d+$/.test(sa) && /^\d+$/.test(sb)) {
    return BigInt(sa) > BigInt(sb);
  }
  return sa !== sb && sa > sb;
}

function idMax(a, b) {
  if (!a) return b ? String(b) : null;
  if (!b) return String(a);
  return idGt(a, b) ? String(a) : String(b);
}

function isSelfMessage(msg, profile) {
  if (!profile || !msg) return false;
  const target = profile.toLowerCase();
  const byProfile = msg.by?.profile?.toLowerCase?.();
  if (byProfile && byProfile === target) return true;
  // A message that says who sent it is judged by that alone: the user's own
  // name may equal a seat's name, and the user's posts are never a seat's own.
  if (msg.by) return false;
  const authorName = msg.author?.name?.toLowerCase?.();
  if (authorName && authorName === target) return true;
  return false;
}

function readState(stateFile) {
  try {
    const raw = fs.readFileSync(stateFile, "utf8");
    const parsed = JSON.parse(raw);
    return {
      cursors: parsed.cursors && typeof parsed.cursors === "object" ? parsed.cursors : {},
      updatedAt: parsed.updatedAt ?? null,
    };
  } catch {
    return { cursors: {}, updatedAt: null };
  }
}

function writeStateAtomic(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.tmp.${process.pid}.${Date.now()}`;
  const payload = JSON.stringify(
    {
      cursors: state.cursors,
      updatedAt: new Date().toISOString(),
    },
    null,
    2
  ) + "\n";
  fs.writeFileSync(tmp, payload, "utf8");
  fs.renameSync(tmp, stateFile);
}

function tryParseJson(text) {
  const trimmed = (text ?? "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/** Who a message is from, as the session sees it: the user, the leader or another participant. */
function senderOf(msg, leader, team) {
  const author = msg.by?.profile?.toLowerCase?.() ?? null;
  if (author === null || (team && !team.has(author))) return "user";
  return leader && author === leader.toLowerCase() ? "leader" : "participant";
}

/**
 * Advance cursors past all seen messages, including self-authored ones.
 * Return unseen external events and currently ready tasks in watched queues.
 */
function catchUpOnce({ url, profile, reIds, queues, readyIn, channels, state, ignoreSelf, seedAfter, followReplies, leader, team }) {
  const events = [];
  const readyTasks = [];
  let stateChanged = false;

  // 1. Watched threads (--re) — incremental `--after` read with stale-cursor / board-reset auto-recovery
  for (const threadId of reIds) {
    const key = `re:${threadId}`;
    const hadSavedCursor = Boolean(state.cursors[key]);
    let cursor = state.cursors[key] ?? seedAfter ?? threadId;
    if (!hadSavedCursor) {
      state.cursors[key] = String(cursor);
      stateChanged = true;
    }

    let data = null;
    if (cursor) {
      const inc = runVb(["read", threadId, "--after", String(cursor)], {
        url,
        profile,
        json: true,
        allowFailure: true,
      });
      if (inc.status === 0) {
        const parsed = tryParseJson(inc.stdout);
        if (parsed) {
          const incReplies = parsed.replies ?? [];
          const incCursor = parsed.cursor ? String(parsed.cursor) : null;
          if (incReplies.length > 0 || !incCursor || !idGt(cursor, incCursor)) {
            data = parsed;
          }
        }
      }
    }

    if (!data) {
      data = runVbJson(["read", threadId], { url, profile });
      const allReplies = data?.replies ?? [];
      const rootId = String(data?.message?.id ?? threadId);
      const threadMax = String(allReplies.at(-1)?.id ?? rootId);
      if (idGt(cursor, threadMax)) {
        // Stale cursor (e.g. wiped/reset board): clamp to rootId when recovering persisted state,
        // or threadMax when a higher cross-channel --after seed was explicitly passed.
        cursor = hadSavedCursor ? rootId : threadMax;
        state.cursors[key] = cursor;
        stateChanged = true;
      }
    }

    const replies = data?.replies ?? [];
    let maxSeen = cursor;

    for (const msg of replies) {
      if (idGt(msg.id, cursor)) {
        maxSeen = idMax(maxSeen, msg.id);
        if (!ignoreSelf || !isSelfMessage(msg, profile)) {
          events.push({
            kind: "reply",
            threadId,
            channel: msg.channel ?? data?.message?.channel ?? null,
            id: String(msg.id),
            author: msg.author?.handle ?? msg.by?.profile ?? msg.by?.actor ?? "unknown",
            createdAt: msg.createdAt ?? null,
            labels: msg.labels ?? {},
            blocks: msg.blocks ?? [],
            text: msg.text ?? "",
          });
        }
      }
    }

    if (maxSeen && maxSeen !== state.cursors[key]) {
      state.cursors[key] = String(maxSeen);
      stateChanged = true;
    }
  }

  // 2. Watched task queues (--queue)
  for (const queue of queues) {
    for (const task of readyIn(queue)) {
      readyTasks.push({ queue, id: task.id, state: task.state, labels: task.labels, author: task.author, text: task.text });
    }

    // Track channel cursor so `vb wait <queue> --after <cursor>` wakes on newly posted tasks
    // and auto-recovers if the board was wiped/reset.
    const qKey = `queue:${queue}`;
    const prevCursor = state.cursors[qKey] ?? null;
    let readData = null;
    let fellBack = false;
    if (prevCursor) {
      const inc = runVb(["read", queue, "--after", String(prevCursor)], {
        url,
        profile,
        json: true,
        allowFailure: true,
      });
      if (inc.status === 0) {
        const parsed = tryParseJson(inc.stdout);
        if (parsed && (!parsed.cursor || !idGt(prevCursor, parsed.cursor))) {
          readData = parsed;
        }
      }
    }
    if (!readData) {
      fellBack = Boolean(prevCursor);
      readData = runVbJson(["read", queue], { url, profile });
    }
    const latestCursor = readData?.cursor ? String(readData.cursor) : null;
    if (latestCursor && (fellBack ? latestCursor !== prevCursor : idGt(latestCursor, prevCursor))) {
      state.cursors[qKey] = latestCursor;
      stateChanged = true;
    } else if (fellBack && !latestCursor && prevCursor) {
      delete state.cursors[qKey];
      stateChanged = true;
    }
  }

  // 3. Watched general channels (--channel)
  for (const ch of channels) {
    const key = `channel:${ch}`;
    const hadSavedCursor = Boolean(state.cursors[key]);
    let prevCursor = state.cursors[key] ?? seedAfter ?? null;
    let data = null;
    let boardReset = false;

    if (prevCursor && prevCursor !== "0") {
      const inc = runVb(["read", ch, "--after", String(prevCursor)], {
        url,
        profile,
        json: true,
        allowFailure: true,
      });
      if (inc.status === 0) {
        const parsed = tryParseJson(inc.stdout);
        if (parsed && (!parsed.cursor || !idGt(prevCursor, parsed.cursor))) {
          data = parsed;
        }
      }
    }

    if (!data) {
      data = runVbJson(["read", ch], { url, profile });
      if (prevCursor) {
        const freshCursor = data?.cursor ? String(data.cursor) : null;
        if (!freshCursor || idGt(prevCursor, freshCursor)) {
          boardReset = true;
          prevCursor = hadSavedCursor ? "0" : freshCursor;
        }
      }
    }

    // A channel page contains the root and only the last reply. Expand changed
    // threads up to this read's high water mark, leaving racing replies for next time.
    const threads = [...(data?.threads ?? [])];
    if (followReplies && prevCursor) {
      let older = data?.older;
      while (older) {
        const page = runVbJson(["read", ch, "--before", String(older)], { url, profile });
        threads.push(...page.threads);
        if (page.older === older) throw new Error("Channel pagination did not advance");
        older = page.older;
      }
    }
    let maxSeen = boardReset ? (data?.cursor ? String(data.cursor) : null) : prevCursor;
    for (const t of threads) {
      const root = t.message ?? t.root ?? t;
      const last = t.last ?? t.latest;
      let messages = [last ?? root];
      if (followReplies && prevCursor) {
        messages = [root];
        if (t.replies && (!last || idGt(last.id, prevCursor))) {
          const detail = runVbJson(["read", String(root.id)], { url, profile });
          messages.push(...(detail.replies ?? []));
        }
      }
      for (const msg of messages) {
        if (!msg?.id || (data?.cursor && idGt(msg.id, data.cursor))) continue;
        maxSeen = idMax(maxSeen, msg.id);
        if (!prevCursor || !idGt(msg.id, prevCursor) || (ignoreSelf && isSelfMessage(msg, profile))) continue;
        // The user and the leader reach everyone. Another participant reaches the leader,
        // and a seat it mentions or whose thread it answers.
        const from = senderOf(msg, leader, team);
        if (leader && profile.toLowerCase() !== leader.toLowerCase() && !isSelfMessage(root, profile)) {
          const everyone = from === "leader" || (team && from === "user");
          if (!everyone && !mentionsProfile(msg.text ?? "", profile)) continue;
        }
        events.push({
          kind: msg.re ? "reply" : "channel",
          from,
          threadId: String(root.id),
          channel: msg.channel ?? ch,
          id: String(msg.id),
          author: msg.author?.handle ?? msg.by?.profile ?? "unknown",
          createdAt: msg.createdAt ?? null,
          labels: msg.labels ?? {},
          blocks: msg.blocks ?? [],
          text: msg.text ?? "",
        });
      }
    }
    if (data?.cursor) {
      maxSeen = boardReset ? String(data.cursor) : idMax(maxSeen, data.cursor);
    }
    if (maxSeen && maxSeen !== state.cursors[key]) {
      state.cursors[key] = String(maxSeen);
      stateChanged = true;
    } else if (boardReset && !maxSeen && state.cursors[key]) {
      delete state.cursors[key];
      stateChanged = true;
    }
  }

  const unique = [...new Map(events.map(e => [e.id, e])).values()];
  unique.sort((a, b) => idGt(a.id, b.id) ? 1 : -1);
  return { events: unique, readyTasks, stateChanged };
}

/**
 * Waits for a single chunk across all watched targets using parallel `vb wait` children
 * plus a periodic `--queue` ready-task check (to catch `--needs` dependency transitions).
 */
function waitOneChunk({ url, profile, reIds, queues, readyIn, channels, state, chunkMs, pollIntervalMs }) {
  return new Promise((resolve) => {
    const children = [];
    let settled = false;
    let pollTimer = null;
    let chunkTimer = null;

    const cleanup = (reason) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (chunkTimer) clearTimeout(chunkTimer);
      for (const child of children) {
        try {
          if (!child.killed) child.kill("SIGTERM");
        } catch {
          // ignore
        }
      }
      resolve(reason);
    };

    const timeoutArg = formatVbDuration(chunkMs);

    const launchWait = (args) => {
      const child = spawnVb(["wait", ...args, "--timeout", timeoutArg], { url, profile });
      children.push(child);
      child.on("exit", (code) => {
        if (code === 0) {
          cleanup("signal");
        }
      });
      child.on("error", () => {
        // chunkTimer or sibling watchers remain active
      });
    };

    for (const threadId of reIds) {
      const after = state.cursors[`re:${threadId}`] ?? threadId;
      launchWait(["--re", threadId, "--after", String(after)]);
    }
    for (const queue of queues) {
      const after = state.cursors[`queue:${queue}`];
      const args = after ? [queue, "--after", String(after)] : [queue];
      launchWait(args);
    }
    for (const ch of channels) {
      const after = state.cursors[`channel:${ch}`];
      const args = after ? [ch, "--after", String(after)] : [ch];
      launchWait(args);
    }

    // Periodically check ready tasks in queues to catch `--needs` unblocks from other channels
    if (queues.length > 0) {
      pollTimer = setInterval(() => {
        try {
          for (const queue of queues) {
            if (readyIn(queue).length > 0) {
              cleanup("ready_task");
              return;
            }
          }
        } catch {
          // transient poll failure; retry next tick
        }
      }, pollIntervalMs);
    }

    chunkTimer = setTimeout(() => cleanup("chunk_timeout"), chunkMs + 1500);
  });
}

async function cmdWait(flags, multi) {
  const url = flags.url;
  const profile = flags.as;

  if (!url) throw new Error("Missing --url. Run the watcher through .board/board wait, which fills it in.");
  if (!profile) throw new Error("Missing --as <profile>. Run the watcher through .board/board wait, which fills it in.");

  const reIds = (multi.re ?? []).map(String);
  const queues = (multi.queue ?? []).map(String);
  const channels = (multi.channel ?? []).map(String);

  if (reIds.length === 0 && queues.length === 0 && channels.length === 0) {
    throw new Error("Specify at least one target: --re <threadId>, --queue <channel>, or --channel <channel>.");
  }

  const mode = String(flags.mode ?? "loop").toLowerCase();
  if (mode !== "loop" && mode !== "chunk") {
    throw new Error(`Invalid --mode "${mode}". Use "loop" or "chunk".`);
  }

  const chunkMs = parseDurationMs(flags.chunk, 8 * 60_000);
  const maxWaitMs = parseDurationMs(flags["max-wait"], 6 * 3_600_000);
  const pollIntervalMs = parseDurationMs(flags["poll-interval"], 15_000);
  const ignoreSelf = flags["ignore-self"] !== false;
  const seedAfter = flags.after ? String(flags.after) : null;

  const stateDir = flags["state-dir"] ?? path.join(process.cwd(), ".board", "state");
  const safeProfile = profile.toLowerCase().replace(/[^a-z0-9._-]+/g, "_");
  const stateFile = flags["state-file"] ?? path.join(stateDir, `${safeProfile}.json`);

  const state = readState(stateFile);
  const startedAt = Date.now();
  const maxDeadline = startedAt + maxWaitMs;

  // Polling and delivery must use exactly the same slice of a shared queue.
  const readyIn = (queue) => {
    const args = [queue, "--state", "ready"];
    if (flags["task-label"]) args.push("--label", String(flags["task-label"]));
    return taskList(runVbJson(["tasks", ...args], { url, profile }));
  };
  const targets = { url, profile, reIds, queues, readyIn, channels, state };
  const watch = {
    ...targets, ignoreSelf, seedAfter,
    followReplies: Boolean(flags["follow-replies"]),
    leader: flags.leader,
    team: flags.participants ? new Set(String(flags.participants).toLowerCase().split(",").filter(Boolean)) : null,
  };
  // --stop-file names a file whose appearance ends the session being watched. It is looked for before
  // anything is read, saved or printed, so a watcher that was already waiting hands nothing of what follows to its seat.
  const stopped = () => {
    if (!flags["stop-file"] || !fs.existsSync(flags["stop-file"])) return false;
    const why = tryParseJson(fs.readFileSync(flags["stop-file"], "utf8")) ?? {};
    console.log(JSON.stringify({ status: "closed", round: why.round ?? null, next: why.by ?? null }));
    return true;
  };
  let chunkExpired = false;
  while (true) {
    if (stopped()) return;
    const { events, readyTasks, stateChanged } = catchUpOnce(watch);
    // A round can end between Board reads. Discard the whole batch and its
    // cursor in that case, including the final read before a quiet rearm.
    if (stopped()) return;
    const rearm = chunkExpired && mode === "chunk";
    if (stateChanged || rearm) writeStateAtomic(stateFile, state);

    const now = Date.now();
    const result = { profile, elapsedSec: Math.round((now - startedAt) / 1000), cursors: state.cursors };
    if (events.length || readyTasks.length) {
      console.log(JSON.stringify({ status: "event", ...result, readyTasks, events }, null, 2));
      return;
    }
    if (flags.once) {
      console.log(JSON.stringify({ status: "caught-up", profile, events, readyTasks, cursors: state.cursors }));
      return;
    }
    const remainingMs = maxDeadline - now;
    if (rearm || (mode === "loop" && remainingMs <= 0)) {
      console.log(JSON.stringify({ status: rearm ? "rearm" : "timeout", ...result }));
      process.exit(rearm ? 2 : 1);
    }

    const effectiveChunkMs = mode === "loop" ? Math.min(chunkMs, Math.max(1000, remainingMs)) : chunkMs;
    const reason = await waitOneChunk({ ...targets, chunkMs: effectiveChunkMs, pollIntervalMs });
    chunkExpired = reason === "chunk_timeout";
  }
}

async function main() {
  const { flags, multi, positionals } = parseArgs(process.argv.slice(2));
  const sub = positionals[0];
  if (!sub || flags.help || flags.h) {
    printHelp();
    process.exit(sub ? 0 : 1);
  }

  if (sub !== "wait") throw new Error("Use .board/board wait, chunk or catchup.");
  await cmdWait(flags, multi);
}

main().catch((err) => {
  console.error(`board-watch error: ${err.message}`);
  process.exit(1);
});
