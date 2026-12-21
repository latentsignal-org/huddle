// Short, synchronous critical sections for local state shared by different launchers.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJson } from "./project.mjs";
import { sha } from "./evidence.mjs";

// Missing is distinct from corrupt. Never recover a damaged cursor as a fresh join.
export function readRecord(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw Error("Cannot read " + file + ". Preserve this file and recover the saved state. " + error.message);
  }
}

export function processStart(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return null;
  try {
    const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] || null;
  } catch {
    const ps = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
      encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    });
    return ps.status === 0 ? ps.stdout.trim() || null : null;
  }
}

export function alive({ pid, started }) {
  if (!Number.isSafeInteger(pid) || pid < 2) return false;
  try { process.kill(pid, 0); }
  catch (error) { return error.code !== "ESRCH"; }
  const current = started && processStart(pid);
  return !current || current === started;
}

let ownStart;
export function owner() {
  ownStart ??= processStart(process.pid);
  return { pid: process.pid, started: ownStart, token: randomUUID() };
}

// Rename a non-empty directory into place. Another process cannot replace it while
// our unique marker exists. A racing cleaner can only unlink the old owner's marker.
function release(dir, token) {
  try { fs.unlinkSync(path.join(dir, token)); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  try { fs.rmdirSync(dir); }
  catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) throw error; }
}

export function locked(dir, name, fn, timeout = 5000) {
  const lock = path.join(dir, "_" + name + ".lock");
  const me = owner();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = fs.mkdtempSync(lock + "-");
  const deadline = Date.now() + timeout;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  let held = false;
  try {
    fs.writeFileSync(path.join(tmp, me.token), JSON.stringify(me), { flag: "wx", mode: 0o600 });
    while (!held) {
      try {
        fs.renameSync(tmp, lock);
        held = true;
      } catch (error) {
        if (!["EEXIST", "ENOTEMPTY"].includes(error.code)) throw error;
        try {
          const [token] = fs.readdirSync(lock);
          if (!token) continue;
          const other = readRecord(path.join(lock, token));
          if (!other) continue;
          if (other.token === token && !alive(other)) {
            release(lock, token);
            continue;
          }
        } catch (readError) {
          if (readError.code === "ENOENT") continue;
          throw readError;
        }
        if (Date.now() >= deadline) throw Error(name + " is busy. Retry after the current operation finishes.");
        Atomics.wait(signal, 0, 0, 15);
      }
    }
    const result = fn();
    if (result?.then) throw Error("A state lock must be synchronous");
    return result;
  } finally {
    release(held ? lock : tmp, me.token);
  }
}

// A failed call keeps the original operation key, even if Board accepted the
// write before its response was lost. Explicit IDs also deduplicate completed calls.
export function operation(dir, kind, payload, send, id = null) {
  const fingerprint = sha(JSON.stringify([kind, payload]));
  const slot = sha(JSON.stringify([kind, id ?? fingerprint]));
  const file = path.join(dir, "_operations", slot + ".json");
  return locked(dir, "write", () => {
    let record = readRecord(file);
    if (record && record.fingerprint !== fingerprint) throw Error("This request ID was already used for different content.");
    if (record?.done) return record.result;
    if (!record) {
      record = { key: randomUUID(), fingerprint };
      writeJson(file, record);
    }
    const result = send(record.key);
    if (id !== null) writeJson(file, { ...record, done: true, result });
    else fs.unlinkSync(file);
    return result;
  });
}
