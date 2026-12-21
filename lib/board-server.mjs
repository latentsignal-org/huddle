// The project's Board: one local server whose data lives in <primary>/.board.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { boardDir, boardUrl, inspectorUrl, readProject, readJson, roundDir } from "./project.mjs";
import { probeBoardHealth, resolveVbCommand, runVbJson } from "./vb.mjs";

const pidFile = (primary) => path.join(boardDir(primary), "serve.pid");

/**
 * A running process's command line, or "" when it cannot be read. Linux has
 * it in /proc, which is there in images that ship no ps or only BusyBox's.
 */
export function commandLine(pid, procRoot = "/proc") {
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), "cmdline"), "utf8");
    if (raw) return raw.split("\0").join(" ").trim();
  } catch {
    // No /proc here (macOS), or the process is gone.
  }
  const res = spawnSync("ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : "";
}

// Boards this process started itself. It needs no process listing to know those are the project's.
// Keyed by the real path of the project, which callers may reach through a link (/var and /private/var on macOS).
const started = new Map();
const key = (primary) => {
  try {
    return fs.realpathSync(primary);
  } catch {
    return path.resolve(primary);
  }
};

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function recordedPid(primary) {
  try {
    const pid = Number(fs.readFileSync(pidFile(primary), "utf8").trim());
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

/** The recorded server process, if it is alive and serving this project's data directory. */
export function ownServer(primary) {
  const pid = recordedPid(primary);
  if (!pid) return null;
  const mine = started.get(key(primary));
  if (mine?.pid === pid && alive(pid)) return { pid, port: mine.port };
  const line = commandLine(pid);
  if (!line.includes(" serve ") || !line.includes(`--dir ${boardDir(primary)}`)) return null;
  const port = Number(/--port (\d+)/.exec(line)?.[1]);
  return { pid, port };
}

/**
 * Whether the Board answering on a port holds this project's welcome post,
 * which carries the project's ID as a label. Only reads; any failure means no.
 * This recognizes the project's Board when it was started some other way than
 * by setup or resume, so there is no process record to go by.
 */
function carriesProject(primary, port, cfg = null) {
  const project = readProject(primary);
  if (!project?.id) return false;
  // The stored paths are authoritative, including for a pending or legacy Swarm.
  const places = new Set();
  const include = (mode, round) => {
    if (!mode || !round) return;
    const dir = roundDir(primary, mode, round);
    const saved = readJson(path.join(dir, "config.json"));
    if (saved?.project === project.id && saved.dir === dir && saved.talk) places.add(saved.talk);
  };
  if (cfg?.talk && cfg.project === project.id) places.add(cfg.talk);
  include(project.pending?.mode, project.pending?.round);
  for (const [id, entry] of Object.entries(project.rounds ?? {})) include(entry.mode, id);
  for (const talk of places) {
    try {
      const found = runVbJson(["read", talk, "--label", "project=" + project.id, "--limit", "1"], { url: boardUrl(port), timeoutMs: 5000 });
      if ((found.threads ?? []).some((t) => (t.message ?? t.root ?? t).labels?.project === project.id)) return true;
    } catch {
      // A channel that does not exist on this Board, or a Board that does not answer: not proof.
    }
  }
  return false;
}

/** Whether the Board on this port is this project's. Call it before posting anything. */
export function boardIsOurs(primary, port, cfg = null) {
  return ownServer(primary)?.port === port || carriesProject(primary, port, cfg);
}

/**
 * What holds a port:
 *   ours     this project's Board answers there
 *   foreign  a Board answers there and it is not this project's
 *   busy     something else is listening
 *   free
 */
export async function portState(primary, port) {
  const health = await probeBoardHealth(boardUrl(port));
  if (health) {
    const own = ownServer(primary);
    if (own?.port === port) return { state: "ours", version: health.version, pid: own.pid };
    if (carriesProject(primary, port)) return { state: "ours", version: health.version, pid: null };
    // A recorded process that is running but cannot be looked at may be this project's own Board from a run that stopped early.
    const pid = recordedPid(primary);
    return { state: "foreign", version: health.version, unseen: pid && alive(pid) && !commandLine(pid) ? pid : null };
  }
  const free = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
  return { state: free ? "free" : "busy" };
}

/** The first port from `start` that is free or already serves this project. */
export async function suggestPort(primary, start = 4100) {
  for (let port = start; port < start + 200 && port < 65536; port += 1) {
    const { state } = await portState(primary, port);
    if (state === "ours" || state === "free") return port;
  }
  throw new Error(`No free port between ${start} and ${start + 199}. Choose one with --port.`);
}

export function portConflict(port, held) {
  if (held.state !== "foreign") return `Port ${port} is in use by another program. Choose another port with --port.`;
  if (held.unseen) {
    return `Port ${port} is held by a Board that Huddle cannot tell is this project's: this system does not let it look at process ${held.unseen}, which an earlier run recorded. ` +
      `Nothing was posted to it. If that process is this project's Board, stop it (kill ${held.unseen}) and run the command again, or choose another port with --port.`;
  }
  return `Port ${port} is held by a Board that belongs to another project. Nothing was posted to it. Stop that Board or choose another port with --port.`;
}

/** The same conflict for a project that is already set up: its saved port was taken while its Board was down. */
export async function savedPortConflict(primary, port, held) {
  let free = null;
  try {
    free = await suggestPort(primary, port + 1);
  } catch {
    // No suggestion to make.
  }
  const who = held.state === "foreign" ? "a Board that belongs to another project" : "another program";
  return `Port ${port}, which this project's Board uses, is now held by ${who}. Nothing was posted to it.\n` +
    `Stop that program, or move this project's Board: run .board/board resume --port ${free ?? "N"} in ${primary}.`;
}

/** Starts this project's Board on the port, or confirms that it is already serving there. */
export async function ensureBoard(primary, port, held) {
  held ??= await portState(primary, port);
  const result = { port, url: boardUrl(port), inspector: inspectorUrl(port) };
  if (held.state === "ours") return { ...result, version: held.version, pid: held.pid, started: false };
  if (held.state !== "free") throw new Error(portConflict(port, held));

  const dir = boardDir(primary);
  fs.mkdirSync(dir, { recursive: true });
  const logPath = path.join(dir, "serve.log");
  const log = fs.openSync(logPath, "a");
  const { cmd, prefixArgs } = resolveVbCommand();
  const child = spawn(cmd, [...prefixArgs, "serve", "--port", String(port), "--dir", dir, "--no-open"], {
    cwd: primary,
    detached: true,
    stdio: ["ignore", log, log],
  });
  let exited = null;
  child.once("exit", (code, signal) => { exited = signal ?? code ?? 1; });
  child.once("error", (error) => { exited = error.message; });
  child.unref();
  fs.closeSync(log);
  const tail = () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").slice(-800).trim() || "(empty)" : "(no log)");
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && exited === null) {
    const health = await probeBoardHealth(result.url, 800);
    if (health && child.pid && exited === null) {
      // Replaced whole, and only once the Board answers. A Board whose process cannot be recorded is not left running.
      const tmp = pidFile(primary) + ".tmp-" + process.pid;
      try {
        fs.writeFileSync(tmp, `${child.pid}\n`, { mode: 0o600 });
        fs.renameSync(tmp, pidFile(primary));
      } catch (error) {
        child.kill();
        fs.rmSync(tmp, { force: true });
        throw error;
      }
      started.set(key(primary), { pid: child.pid, port });
      return { ...result, version: health.version, pid: child.pid, started: true };
    }
    await sleep(200);
  }
  if (exited !== null) {
    throw new Error(`The Board could not start (${cmd} ended with ${exited}).\nLast lines of ${logPath}:\n${tail()}`);
  }
  child.kill();
  throw new Error(`The Board did not answer on ${result.url} within 20 seconds.\nLast lines of ${logPath}:\n${tail()}`);
}
