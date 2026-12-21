// One approved review owns the layout. Never infer a target from focus, or
// write into an existing terminal. Rex starts each command as a literal argv.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readJoin, seatHome } from "./round.mjs";
import { locked, readRecord } from "./state.mjs";
import { writeJson } from "./project.mjs";
import { display, executable, invocation } from "./tools.mjs";

const bundled = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
const child = fileURLToPath(new URL("terminal-child.mjs", import.meta.url));
const fileFor = (cfg) => path.join(cfg.dir, "_launch", "_rex.json");
const fallback = "Use --terminal tmux in tmux, or launch individual agents with run.";
const valid = (id, kind) => typeof id === "string" && id.startsWith(kind + ":") &&
  /^(session|window|block|client):[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);

// A hint for the menus only. Verify against the local server during review.
export function rexHint(layout, { platform = process.platform, env = process.env } = {}) {
  return platform === "darwin" && layout !== "manual" && Boolean(env.REX_BLOCK);
}

export function rexRecord(cfg) {
  const missing = Symbol();
  const record = readRecord(fileFor(cfg), missing);
  if (record === missing) return null;
  const seat = (name) => typeof name === "string" && Object.hasOwn(cfg.roots, name);
  const invalid = "Invalid Rex launch record. Inspect the existing panes before retrying.";
  if (!record || (record.pending !== undefined && !seat(record.pending))) throw Error(invalid);
  if (record.pending && Object.keys(record).length === 1) return { pending: record.pending };
  const { sessionId, windowId, blocks, pending, sessionLabel, windowLabel } = record;
  if (!valid(sessionId, "session") || !valid(windowId, "window") || !blocks || Array.isArray(blocks) || !Object.keys(blocks).length ||
      new Set(Object.values(blocks)).size !== Object.keys(blocks).length ||
      [sessionLabel, windowLabel].some((label) => label !== undefined && (typeof label !== "string" || !label)) ||
      !Object.entries(blocks).every(([name, id]) => seat(name) && valid(id, "block"))) throw Error(invalid);
  return { sessionId, windowId, blocks, ...(sessionLabel && { sessionLabel }), ...(windowLabel && { windowLabel }), ...(pending && { pending }) };
}

const target = (session, tab) => "Rex · ⌘K → " + display(session) + " · tab " + display(tab);

export function rexSummary(record) {
  if (record.pending) return "Rex · unconfirmed launch for " + display(record.pending) + ". Inspect Rex before retrying.";
  return target(record.sessionLabel || record.sessionId, record.windowLabel || record.windowId) +
    " · recorded window " + display(record.windowId) + " · " + Object.keys(record.blocks).map(display).join(", ");
}

// Split each current pane once before subdividing the next level. Four
// seats give A | B, then C below A and D below B.
export function rexSplit(blocks) {
  const level = Math.floor(Math.log2(blocks.length));
  return { anchor: blocks[blocks.length - 2 ** level], direction: level % 2 ? "below" : "right" };
}

// Prefer the sibling left by the missing pane. Never split a pane that
// wasn't recorded for this round, even if the user added one to its tab.
export function replacementSplit(blocks, missing, live) {
  const index = blocks.indexOf(missing);
  for (let i = blocks.length - 1; i > 0; i--) {
    const { anchor, direction } = rexSplit(blocks.slice(0, i));
    if (i === index && live.has(anchor)) return { anchor, direction };
    if (anchor === missing && live.has(blocks[i])) {
      return { anchor: blocks[i], direction: direction === "below" ? "above" : "left" };
    }
  }
  const anchor = blocks.find((id) => live.has(id));
  if (!anchor) throw Error("No confirmed sibling pane remains in the Rex tab. Inspect Rex before retrying.");
  return { anchor, direction: "below" };
}

function activate(file) {
  if (file === bundled) spawnSync("/usr/bin/open", ["-a", "/Applications/Rex.app"], { timeout: 3000, stdio: "ignore" });
}

function identity(file) {
  const { dev, ino, size, mtimeMs } = fs.statSync(file);
  return [dev, ino, size, mtimeMs].join(":");
}

export function rexAdapter(cfg, { platform = process.platform, env = process.env, timeout = 10000, seat, foreground = activate } = {}) {
  const file = env.HUDDLE_REX_BIN ?? bundled;
  if (platform !== "darwin" || !path.isAbsolute(file) || !executable(file)) {
    throw Error("Rex requires macOS and the Rex app. Set HUDDLE_REX_BIN to an absolute executable path if needed. " + fallback);
  }
  const binary = identity(file);
  // This project's local paths and Board URL must never go to a remote host.
  const local = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("REX_")));
  const caller = env.REX_BLOCK;
  if (caller && valid(caller, "block")) local.REX_BLOCK = caller;
  function run(...args) {
    if (identity(file) !== binary) throw Error("The Rex executable changed. Review the launch again.");
    return spawnSync(file, ["--autostart=false", "--timeout=4s", ...args], {
      env: local, timeout: 5000, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
  }
  function json(...args) {
    const result = run(...args);
    if (result.status === 0) {
      try { return JSON.parse(result.stdout); } catch { /* unconfirmed request */ }
    }
    throw Error("Rex did not confirm " + args[0] + ". Check the Rex app before retrying.");
  }
  function location() {
    const who = json("whoami", "--json");
    if (!who || typeof who !== "object" || Array.isArray(who) ||
        (caller && (!valid(caller, "block") || who.block_id !== caller || !valid(who.session_id, "session")))) {
      throw Error("Cannot verify the calling Rex block.");
    }
    return caller ? who.session_id : null;
  }
  let parent;
  try { parent = location(); }
  catch { throw Error("Cannot verify a running local Rex server or calling pane. Open Rex and try again. " + fallback); }
  function all(kind) {
    const live = run(kind, "ls", "--all", "--quiet", "--short=false");
    const ids = live.stdout?.trim().split(/\s+/).filter(Boolean);
    if (live.status !== 0 || !ids?.every((id) => valid(id, kind))) throw Error("Cannot verify the previous Rex " + kind + ". Check Rex before retrying.");
    return new Set(ids);
  }
  function available(old) {
    if (!old) return null;
    if (old.pending) throw Error("An earlier Rex launch is unconfirmed. Check Rex and status before starting individual agents.");
    const open = all("window").has(old.windowId);
    if (open && seat && !Object.hasOwn(old.blocks, seat)) {
      throw Error("No recorded Rex pane for " + seat + " in this tab. Use launch to see its individual start instructions.");
    }
    if (open && !seat) {
      throw Error("This round already has a Rex window. " + rexSummary(old) +
        ". To replace a closed pane, use launch --open --terminal rex --seat NAME.");
    }
    // A pane can move to a different window or session. Verify its absence
    // server-wide, then positively identify a sibling in the original tab.
    const active = all("block");
    const ids = Object.values(old.blocks);
    if (!open) {
      if (ids.some((id) => active.has(id))) throw Error("A recorded Rex pane moved to another tab. Check Rex before retrying.");
      return null;
    }
    if (active.has(old.blocks[seat])) throw Error("The Rex pane for " + seat + " still exists. Return to it before retrying. " + rexSummary(old));
    const { blocks } = json("block", "ls", "-s", old.sessionId, "-w", old.windowId, "--json");
    if (!Array.isArray(blocks) || !blocks.every((b) => valid(b?.block_id, "block") && b.window_id === old.windowId && active.has(b.block_id))) {
      throw Error("Cannot verify the recorded Rex tab. Check Rex before retrying.");
    }
    return replacementSplit(ids, old.blocks[seat], new Set(blocks.map((b) => b.block_id)));
  }
  const previous = rexRecord(cfg);
  const replacement = available(previous);
  const title = (cfg.mode === "council" ? "Council " : "Swarm ") + cfg.round;
  const name = "Huddle · " + path.basename(cfg.primary) + " · " + title;
  const session = replacement ? previous.sessionId : parent;
  let sessionLabel = replacement ? previous.sessionLabel ?? session : session ?? name;
  const windowLabel = replacement ? previous.windowLabel ?? title : title;
  if (session) {
    try {
      const label = json("ls", "--json").sessions.find((s) => s.session_id === session)?.label;
      if (typeof label === "string" && label) sessionLabel = label;
    } catch { /* a full ID still identifies the session */ }
  }
  const destination = target(sessionLabel, windowLabel);
  function reveal(record) {
    // Visibility is best effort. A client may decline Remote Control or have
    // several local windows. Don't enable it or guess a client by focus.
    try {
      foreground(file);
      const apps = json("client", "ls", "--json").clients.filter((c) =>
        c.info?.kind === "app" && c.info.platform === "macos" && c.connection_state === "connected" &&
        c.principal?.kind === "peer" && c.principal.transport === "unix" && valid(c.client_id, "client"));
      if (apps.length === 1 && run("-C", apps[0].client_id, "do", "session.select",
        "session_id=" + record.sessionId, "window_id=" + record.windowId).status === 0) return "";
    } catch { /* the pane is already running */ }
    return record.sessionId === parent ? "Select the " + display(windowLabel) + " tab in Rex. " : "Select " + display(sessionLabel) + " in Rex. ";
  }
  const started = new Map();
  const blocks = [];
  let record, stopped = false;
  function create({ cwd, argv, env: childEnv }, row) {
    if (location() !== parent) throw Error("The calling Rex session changed.");
    const first = !record;
    const current = rexRecord(cfg);
    if (!isDeepStrictEqual(current, first ? previous : record)) throw Error("The recorded Rex window changed. Review the launch again.");
    if (first && !isDeepStrictEqual(available(current), replacement)) throw Error("The Rex layout changed. Review the launch again.");
    if (replacement) {
      if (!first || row.seat !== seat) throw Error("Only the reviewed Rex pane can be replaced.");
      record = { ...current, sessionLabel, windowLabel };
    }
    const label = row.seat === row.role ? row.seat : row.seat + " · " + row.role;
    const command = ["--cwd", cwd, "--shell=none", "--env", "PATH", "--json", "--",
      process.execPath, child, cwd, label, childEnv.BOARD_PROFILE, childEnv.BOARD_URL, ...argv];
    const at = new Date().toISOString();
    const recordFile = fileFor(cfg);
    writeJson(recordFile, { ...record, pending: row.seat });
    let block, hint = "";
    if (first && !replacement) {
      const result = parent ? json("window", "new", "-s", parent, title, ...command)
        : json("new", name, "--window", title, ...command);
      const window = parent ? result : result.initial_windows?.[0];
      const sessionId = parent ?? result.session_id;
      block = window?.block_ids?.[0];
      if (!valid(sessionId, "session") || !valid(window?.window_id, "window") || !valid(block, "block")) {
        throw Error("Rex returned incomplete session IDs.");
      }
      record = { sessionId, windowId: window.window_id, sessionLabel, windowLabel, blocks: {} };
    } else {
      const { anchor, direction } = replacement || rexSplit(blocks);
      const result = json("split", "-s", record.sessionId, "-b", anchor,
        "--split=" + direction, "--focus=false", "--label", label, ...command);
      block = result.block_ids?.[0];
      if (result.anchor_id !== anchor || !valid(block, "block") || Object.values(record.blocks).includes(block)) throw Error("Rex did not confirm the requested split.");
    }
    blocks.push(block);
    record.blocks[row.seat] = block;
    writeJson(recordFile, record);
    started.set(row.seat, { cwd, at });
    if (first) {
      if (!replacement && run("block", "rename", block, label).status !== 0) hint = "Rex could not label the first pane. ";
      hint += reveal(record);
    }
    return { status: "requested", reason: hint + "Rex · " + title + " · " + label };
  }
  return {
    name: "rex", stopOnFailure: true, capabilities: { splits: true }, destination, inside: Boolean(parent), replacing: replacement ? seat : null,
    // Explicitly reviewed CLI seats only. Agy accepts an interactive startup
    // argument. Gemini still needs a single manual paste after folder trust.
    command(row, tools) {
      if (row.interface !== "cli" || row.tool !== "agy" || row.promptDelivery !== "paste" || !row.detected || row.blocked) return null;
      return invocation(tools.find((tool) => tool.id === "agy"), "argv", row.joinPrompt);
    },
    open(request, row) {
      if (stopped) return { status: "failed", reason: "Skipped after an unconfirmed Rex launch." };
      try {
        return locked(cfg.dir, "rex", () => create(request, row), 15000);
      } catch (error) {
        stopped = true;
        return { status: "uncertain", reason: error.message, nextStep: "Inspect Rex before starting any missing seats." };
      }
    },
    async report(ui, signal) {
      if (!started.size) return;
      ui.info(destination);
      const deadline = Date.now() + timeout;
      const pending = new Map(started);
      started.clear();
      do {
        for (const [seat, { cwd, at }] of pending) {
          const join = readJoin(seatHome(cwd, cfg.mode, cfg.round));
          if (join?.checkedAt >= at) pending.delete(seat);
        }
        if (!pending.size || Date.now() >= deadline) break;
        await pause(Math.min(250, deadline - Date.now()), null, { signal });
      } while (true);
      ui.info(pending.size ? "Rex · awaiting check-in from " + [...pending.keys()].join(", ") +
        ". Check these panes for trust, permission or manual join prompts." : "Rex · all launched seats checked in.");
      ui.info("Follow check-ins and listeners with .board/board status --watch. Ctrl+C stops the view.");
    },
  };
}
