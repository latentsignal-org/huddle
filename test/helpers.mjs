// Shared by the tests that set up real projects against a real local Board.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { ownServer } from "../lib/board-server.mjs";
import { fileURLToPath } from "node:url";

export const KIT = fileURLToPath(new URL("..", import.meta.url));
export const HUDDLE = path.join(KIT, "bin", "huddle.mjs");
export const BARE_PATH = ["/usr/bin", "/bin"].join(path.delimiter);

export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

export function stop(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
}

/** Temporary directories, and the Boards started in them, cleaned up together. */
export function workspace() {
  const roots = [];
  return {
    dir(prefix = "huddle-test-") {
      const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), prefix));
      roots.push(dir);
      return dir;
    },
    cleanup() {
      for (const root of roots) {
        for (const pidFile of find(root, "serve.pid")) {
          const primary = path.dirname(path.dirname(pidFile));
          if (path.basename(path.dirname(pidFile)) === ".board") stop(ownServer(primary)?.pid);
        }
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  };
}

function find(root, name, depth = 4) {
  const out = [];
  if (depth < 0 || !fs.existsSync(root)) return out;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== "runtime") out.push(...find(full, name, depth - 1));
    else if (entry.name === name) out.push(full);
  }
  return out;
}

export function huddle(cwd, args, options = {}) {
  return spawnSync(process.execPath, [HUDDLE, ...args], { cwd, encoding: "utf8", ...options });
}

export function ok(res, what = "command") {
  assert.equal(res.status, 0, `${what} failed (exit ${res.status})\n${res.stdout}\n${res.stderr}`);
  return res;
}

export function git(cwd, ...args) {
  return ok(spawnSync("git", args, { cwd, encoding: "utf8" }), "git " + args.join(" ")).stdout.trim();
}

/** Runs a launcher command in a checkout and parses the first line of its JSON output. */
export function board(cwd, ...args) {
  const res = ok(spawnSync(path.join(cwd, ".board", "board"), args, { cwd, encoding: "utf8" }), ".board/board " + args.join(" "));
  return res.stdout.trim() ? JSON.parse(res.stdout.split("\n")[0]) : null;
}

// Replaying an older stream batch may take more than one catchup.
export function reviewDecision(root, run = board) {
  for (;;) {
    const batch = run(root, "catchup");
    assert.ok(batch.batchId, "expected the decision notice");
    if (batch.items.some((item) => item.labels?.phase === "decision")) return batch;
    run(root, "ack", batch.batchId);
  }
}

export const project = (primary) => JSON.parse(fs.readFileSync(path.join(primary, ".board", "project.json"), "utf8"));
export const round = (primary, mode, id) => JSON.parse(fs.readFileSync(path.join(primary, ".board", mode, id, "config.json"), "utf8"));

/** Every path under a directory with its size, for "nothing changed" checks. */
export function listing(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(path.relative(root, full) + "/");
        walk(full);
      } else out.push(path.relative(root, full) + " " + fs.lstatSync(full).size);
    }
  };
  walk(root);
  return out;
}
