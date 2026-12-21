import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readProject } from "./project.mjs";

// Match fileClaims in the bundled @vercel/board. An external CLI owns its
// own storage contract. Never inspect, change or clean up other claim files.
export function claimStore() {
  if (process.env.VB_BIN) return null;
  return path.resolve(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "board", "claims");
}

// This hint only applies to access checks that run before any task mutation.
export function approvalHint(error) {
  if (!["EACCES", "EPERM", "ERR_ACCESS_DENIED"].includes(error.code)) return "";
  return " If the sandbox blocked this command, request one-time approval for the exact command if available. Stop if refused.";
}

export function checkClaimStore() {
  const dir = claimStore();
  if (!dir) return;
  const nonce = randomUUID();
  const tmp = path.join(dir, ".huddle-" + nonce + ".tmp");
  const target = tmp + ".saved";
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = fs.openSync(tmp, "wx", 0o600);
    let owned = tmp;
    try {
      try { fs.writeFileSync(fd, nonce); }
      finally { fs.closeSync(fd); }
      fs.renameSync(tmp, target);
      owned = target;
      if (fs.readFileSync(target, "utf8") !== nonce) throw Error("Claim storage read-back failed.");
    } finally { fs.unlinkSync(owned); }
  } catch (error) {
    throw Error("Cannot save Board claims in " + dir + " (" + (error.code ?? error.message) +
      "). No claim was requested." + approvalHint(error) + " Check the worker's HOME and XDG_CONFIG_HOME and verify this directory is writable.");
  }
}

export function accessGuide(cfg, worker = cfg.mode === "swarm") {
  const store = worker && claimStore();
  const url = readProject(cfg.primary)?.url;
  const board = /^http:\/\/127\.0\.0\.1:\d+\/api\/board$/.test(url) ? "Board at " + url : "project's loopback Board";
  return "Agent access · work in the assigned checkout, read the project's Git metadata and runtime in " + cfg.runtime +
    ", write round state in " + cfg.dir + " and connect to the " + board + "." +
    (store ? " Swarm workers also need read/write access to " + store + "." : "") +
    " Check the agent pane for approval prompts. Huddle leaves permissions unchanged.";
}
