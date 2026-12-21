// What a folder is to Huddle, and the project record kept in the primary checkout.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { inspectGitRepo } from "./git.mjs";

export const boardDir = (primary) => path.join(primary, ".board");
export const projectFile = (primary) => path.join(boardDir(primary), "project.json");
export const roundDir = (primary, mode, round) => path.join(boardDir(primary), mode, round);
export const boardUrl = (port) => `http://127.0.0.1:${port}/api/board`;
export const inspectorUrl = (port) => `http://127.0.0.1:${port}/`;

/**
 * What is at a path, or null. Text that is not a path at all (a long sentence,
 * a name with a file in the middle of it) is simply not there.
 */
export function statSafe(file) {
  try {
    return fs.statSync(file, { throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

/** A path with every link in its existing part followed, so two spellings of one place compare equal. */
export function canonical(file) {
  const rest = [];
  let at = path.resolve(file);
  while (!fs.existsSync(at) && path.dirname(at) !== at) {
    rest.unshift(path.basename(at));
    at = path.dirname(at);
  }
  return path.join(fs.realpathSync(at), ...rest);
}

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp-" + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function readProject(primary) {
  const project = readJson(projectFile(primary));
  return project?.managedBy === "huddle" ? project : null;
}

export const writeProject = (project) => writeJson(projectFile(project.primary), project);

export function newProject({ primary, name, slug, worktreesDir, port }) {
  return {
    managedBy: "huddle",
    version: 1,
    id: randomUUID(),
    name,
    slug,
    primary,
    worktreesDir,
    port,
    url: boardUrl(port),
    inspector: inspectorUrl(port),
    // "setting-up" until a first round has been opened and verified.
    state: "setting-up",
    pending: null,
    current: null,
    rounds: {},
  };
}

/**
 * Why a folder's records cannot be used where they are: they describe a
 * project somewhere else, so this folder was moved or copied. Everything
 * Huddle wrote names the old place, and writing through it would land there.
 */
export function misplaced(located) {
  const recorded = located.project?.primary;
  if (!recorded || located.kind === "seat" || located.kind === "linked") return null;
  if (canonical(recorded) === canonical(located.primary)) return null;
  return `${projectFile(located.primary)} describes a project at ${recorded}, not at ${located.primary}. This folder was moved or copied after setup, ` +
    `and its records, launchers and worktrees name the old place. Move it back to ${recorded}, or move ${boardDir(located.primary)} aside and set up here from the start.`;
}

/** Round IDs already used in either mode. */
export function usedRounds(primary) {
  const used = new Set();
  for (const sub of ["council", "swarm"]) {
    const dir = path.join(boardDir(primary), sub);
    if (!statSafe(dir)?.isDirectory()) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) used.add(entry.name);
  }
  return used;
}

export function nextRound(primary) {
  const used = usedRounds(primary);
  for (let n = 1; ; n += 1) if (!used.has("r" + n)) return "r" + n;
}

/** Local changes in a checkout, by exact path. Untracked directories are listed file by file. */
export function localChanges(root) {
  const res = spawnSync("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git status failed in ${root}: ${(res.stderr || "").trim()}`);
  const changes = { staged: [], unstaged: [], untracked: [] };
  const fields = res.stdout.split("\0");
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    const [x, y] = entry;
    const file = entry.slice(3);
    // A rename or copy is followed by the path it came from.
    if (x === "R" || x === "C" || y === "R" || y === "C") i += 1;
    if (x === "?") changes.untracked.push(file);
    else if (x !== "!") {
      if (x !== " ") changes.staged.push(file);
      if (y !== " ") changes.unstaged.push(file);
    }
  }
  return changes;
}

/**
 * Classifies the starting point:
 *   folder       not in a Git repository
 *   repo         a primary checkout that Huddle has not set up
 *   partial      a primary checkout where setup started and did not finish
 *   initialized  a primary checkout with a verified session
 *   seat         a participant's worktree in a Huddle project
 *   linked       some other linked worktree
 */
export function locate(cwd) {
  const here = fs.realpathSync(cwd);
  const repo = inspectGitRepo(here);
  if (!repo.isRepo) {
    const files = fs.readdirSync(here).filter((name) => name !== ".DS_Store").sort();
    return { kind: "folder", cwd: here, root: here, primary: here, repo, files };
  }
  if (!repo.isMainCheckout) {
    const primary = path.dirname(repo.commonDir);
    const context = readJson(path.join(repo.repoRoot, ".board", "context.json"));
    const project = readProject(primary);
    const seat = project && context?.managedBy === "huddle" && context.root === repo.repoRoot;
    return { kind: seat ? "seat" : "linked", cwd: here, root: repo.repoRoot, repo, primary, project, context };
  }
  const primary = repo.repoRoot;
  const project = readProject(primary);
  // cwd is where the command was run, which may be a folder inside the checkout. Paths the user types are relative to it.
  const base = { cwd: here, root: primary, primary, repo, changes: localChanges(primary) };
  if (project?.state === "ready") return { kind: "initialized", ...base, project };
  if (project) return { kind: "partial", ...base, project };
  return { kind: "repo", ...base };
}
