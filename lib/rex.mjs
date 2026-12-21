// One approved review owns the layout. Never infer a target from focus, or
// write into an existing terminal. Rex starts each command as a literal argv.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readJoin, seatHome } from "./round.mjs";
import { locked, readRecord } from "./state.mjs";
import { writeJson } from "./project.mjs";
import { display, executable, invocation } from "./tools.mjs";

const bundled = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex";
const child = fileURLToPath(new URL("terminal-child.mjs", import.meta.url));
const fileFor = (cfg) => path.join(cfg.dir, "_launch", "_rex.json");
const fallback = "Use --terminal tmux in tmux, or launch individual agents with run.";
const valid = (id, kind) => typeof id === "string" && id.startsWith(kind + ":") &&
  /^(session|window|block):[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);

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
  const { sessionId, windowId, blocks, pending } = record;
  if (!valid(sessionId, "session") || !valid(windowId, "window") || !blocks || !Object.keys(blocks).length ||
      !Object.entries(blocks).every(([name, id]) => seat(name) && valid(id, "block"))) throw Error(invalid);
  return { sessionId, windowId, blocks, ...(pending && { pending }) };
}

export function rexSummary(record) {
  if (record.pending) return "Rex · unconfirmed launch for " + display(record.pending) + ". Inspect Rex before retrying.";
  return "Rex · recorded window " + display(record.windowId) + " · " + Object.keys(record.blocks).map(display).join(", ") + ". Check existing panes before restarting.";
}

// Split each current pane once before subdividing the next level. Four
// seats give A | B, then C below A and D below B.
export function rexSplit(blocks) {
  const level = Math.floor(Math.log2(blocks.length));
  return { anchor: blocks[blocks.length - 2 ** level], direction: level % 2 ? "below" : "right" };
}

function identity(file) {
  const { dev, ino, size, mtimeMs } = fs.statSync(file);
  return [dev, ino, size, mtimeMs].join(":");
}

export function rexAdapter(cfg, { platform = process.platform, env = process.env, timeout = 10000 } = {}) {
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
  function available() {
    const old = rexRecord(cfg);
    if (!old) return;
    if (old.pending) throw Error("An earlier Rex launch is unconfirmed. Check Rex and status before starting individual agents.");
    const live = run("window", "ls", "--all", "--quiet", "--short=false");
    const ids = live.stdout?.trim().split(/\s+/).filter(Boolean);
    if (live.status !== 0 || !ids?.every((id) => valid(id, "window"))) throw Error("Cannot verify the previous Rex window. Check Rex before retrying.");
    if (ids.includes(old.windowId)) throw Error("This round already has a Rex window " + old.windowId + ". Return to it or start missing agents individually.");
  }
  available();
  const title = (cfg.mode === "council" ? "Council " : "Swarm ") + cfg.round;
  const name = "Huddle · " + path.basename(cfg.primary) + " · " + title;
  const started = new Map();
  const blocks = [];
  let record, stopped = false;
  function create({ cwd, argv, env: seat }, row) {
    if (location() !== parent) throw Error("The calling Rex session changed.");
    const first = !record;
    if (first) available();
    else if (rexRecord(cfg)?.windowId !== record.windowId) throw Error("The recorded Rex window changed.");
    const label = row.seat === row.role ? row.seat : row.seat + " · " + row.role;
    const command = ["--cwd", cwd, "--shell=none", "--env", "PATH", "--json", "--",
      process.execPath, child, cwd, label, seat.BOARD_PROFILE, seat.BOARD_URL, ...argv];
    const at = new Date().toISOString();
    const file = fileFor(cfg);
    writeJson(file, { ...record, pending: row.seat });
    let block, hint = "";
    if (first) {
      const result = parent ? json("window", "new", "-s", parent, title, ...command)
        : json("new", name, "--window", title, ...command);
      const window = parent ? result : result.initial_windows?.[0];
      const sessionId = parent ?? result.session_id;
      block = window?.block_ids?.[0];
      if (!valid(sessionId, "session") || !valid(window?.window_id, "window") || !valid(block, "block")) {
        throw Error("Rex returned incomplete session IDs.");
      }
      record = { sessionId, windowId: window.window_id, blocks: {} };
    } else {
      const { anchor, direction } = rexSplit(blocks);
      const result = json("split", "-s", record.sessionId, "-b", anchor,
        "--split=" + direction, "--focus=false", "--label", label, ...command);
      block = result.block_ids?.[0];
      if (result.anchor_id !== anchor || !valid(block, "block") || blocks.includes(block)) throw Error("Rex did not confirm the requested split.");
    }
    blocks.push(block);
    record.blocks[row.seat] = block;
    writeJson(file, record);
    started.set(row.seat, { cwd, at });
    if (first) {
      if (run("block", "rename", block, label).status !== 0) hint = "Rex could not label the first pane. ";
      if (!parent && run("do", "session.select", "session_id=" + record.sessionId).status !== 0) {
        hint += "Select " + name + " in Rex. ";
      }
    }
    return { status: "requested", reason: hint + "Rex · " + title + " · " + label };
  }
  return {
    name: "rex", stopOnFailure: true, capabilities: { splits: true }, title, inside: Boolean(parent),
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
      const deadline = Date.now() + timeout;
      const pending = new Map(started);
      do {
        for (const [seat, { cwd, at }] of pending) {
          const join = readJoin(seatHome(cwd, cfg.mode, cfg.round));
          if (join?.checkedAt >= at) pending.delete(seat);
        }
        if (!pending.size || Date.now() >= deadline) break;
        await pause(Math.min(250, deadline - Date.now()), null, { signal });
      } while (true);
      ui.info(pending.size ? "Rex · awaiting check-in from " + [...pending.keys()].join(", ") +
        ". Check these panes for trust, permission or manual join prompts. Run status to refresh." : "Rex · all launched seats checked in.");
    },
  };
}
