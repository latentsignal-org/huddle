import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { boardCli } from "./runtime.mjs";

/**
 * The Board CLI to run: the one bundled with the active runtime, started with
 * this Node. `VB_BIN` is an explicit override and must name an executable.
 */
export function resolveVbCommand() {
  const override = process.env.VB_BIN;
  if (override) {
    try {
      fs.accessSync(override, fs.constants.X_OK);
    } catch {
      throw new Error(`VB_BIN is set to ${override}, which is not an executable file. Unset VB_BIN to use the bundled Board.`);
    }
    return { cmd: override, prefixArgs: [] };
  }
  return { cmd: process.execPath, prefixArgs: [boardCli().script] };
}

/**
 * Runs a synchronous `vb` command and returns `{ status, stdout, stderr }`.
 */
export function runVb(args, options = {}) {
  const {
    url,
    profile,
    cwd = process.cwd(),
    input = undefined,
    json = false,
    allowFailure = false,
    timeoutMs = 30_000,
  } = options;

  const { cmd, prefixArgs } = resolveVbCommand();
  const finalArgs = [...prefixArgs, ...args];
  if (json && !finalArgs.includes("--json")) finalArgs.push("--json");
  if (url && !finalArgs.includes("--url")) finalArgs.push("--url", url);
  if (profile && !finalArgs.includes("--as")) finalArgs.push("--as", profile);

  const res = spawnSync(cmd, finalArgs, {
    cwd,
    input,
    encoding: "utf8",
    timeout: timeoutMs,
    env: { ...process.env },
  });

  if (res.error) {
    throw new Error(`Failed to execute vb (${cmd}): ${res.error.message}`);
  }
  if (!allowFailure && res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    throw new Error(`vb ${args.join(" ")} failed (exit ${res.status}): ${detail}`);
  }

  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

/**
 * Runs `vb` with `--json` and parses stdout as JSON.
 */
export function runVbJson(args, options = {}) {
  const res = runVb(args, { ...options, json: true });
  const text = res.stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Failed to parse JSON from vb ${args.join(" ")}: ${err.message}\nRaw:\n${text}`);
  }
}

/**
 * Spawns an asynchronous `vb` command (used by `board-watch` for concurrent waits).
 */
export function spawnVb(args, options = {}) {
  const { url, profile, cwd = process.cwd(), json = false } = options;
  const { cmd, prefixArgs } = resolveVbCommand();
  const finalArgs = [...prefixArgs, ...args];
  if (json && !finalArgs.includes("--json")) finalArgs.push("--json");
  if (url && !finalArgs.includes("--url")) finalArgs.push("--url", url);
  if (profile && !finalArgs.includes("--as")) finalArgs.push("--as", profile);

  return spawn(cmd, finalArgs, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env },
  });
}

/**
 * Checks whether a local Vercel Board HTTP API is responding at `url`.
 */
export async function probeBoardHealth(boardUrl, timeoutMs = 1500) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Git and Board subprocesses can block the event loop past the server's
    // keep-alive timeout. A health check needs a fresh connection in that case.
    const res = await fetch(boardUrl, { signal: controller.signal, headers: { connection: "close" } });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && typeof data.version === "string") {
      return data;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
