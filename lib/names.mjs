// Names a participant, round or branch may take, checked before anything is written.
import { spawnSync } from "node:child_process";

export const FACILITATOR = "facilitator";
export const OBSERVER = "observer";
// A participant's name becomes a Board profile, a queue (tasks/<name>), a branch
// suffix and a folder. These would collide with channels or fixed roles.
const RESERVED = new Set([
  FACILITATOR, OBSERVER, "lead", "talk", "handoffs", "log", "human", "user", "main",
]);
// The Board takes a profile that starts with a letter and holds letters, digits and hyphens.
const NAME = /^[a-z][a-z0-9-]{0,47}$/;
const ROUND = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function nameError(name) {
  if (typeof name !== "string" || !NAME.test(name)) {
    return `"${name}" is not a usable name. Use lowercase letters, digits and hyphens, starting with a letter.`;
  }
  if (RESERVED.has(name)) return `"${name}" is reserved for the session itself. Choose another name.`;
  return null;
}

export function parseNames(text) {
  return String(text ?? "")
    .split(/[\s,]+/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

/** The reason a team cannot start, or null. */
export function teamError({ mode, members, lead }) {
  const seen = new Set();
  for (const name of members) {
    const problem = nameError(name);
    if (problem) return problem;
    if (seen.has(name)) return `"${name}" is listed twice. Each participant needs its own name.`;
    seen.add(name);
  }
  if (mode === "council") {
    return members.length < 2 ? "A Council needs at least two members. The facilitator is the session in this folder and does not vote." : null;
  }
  if (!lead || !seen.has(lead)) return `The lead "${lead ?? ""}" must be one of the team: ${members.join(", ")}.`;
  return members.length < 2 ? "A Swarm needs a lead and at least one worker." : null;
}

export function roundError(round) {
  return typeof round === "string" && ROUND.test(round)
    ? null
    : `"${round}" is not a usable round name. Use lowercase letters, digits, hyphens or underscores.`;
}

/** A branch-safe form of a folder name: "My Notes" becomes "my-notes". */
export function slugify(folder) {
  const slug = String(folder)
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[-.]+|[-.]+$/g, "");
  return slug || "project";
}

export function branchError(branch, cwd) {
  const res = spawnSync("git", ["check-ref-format", "--branch", branch], { cwd, encoding: "utf8" });
  return res.status === 0 ? null : `"${branch}" is not a valid Git branch name.`;
}
