import fs from "node:fs";
import { sha } from "./evidence.mjs";
import path from "node:path";
import { ensureIgnoreEntries, runGit } from "./git.mjs";
import { ENTRY_MARK, WRAPPER_MARK, writeLauncher } from "./launcher.mjs";
import { readJson, readProject } from "./project.mjs";
import { runtimeFile, runtimeRoot } from "./runtime.mjs";

const hosts = [".agents", ".claude", ".gemini"].map((name) => name + "/skills/swarm-board");
const skillFiles = hosts.flatMap((dir) => [dir + "/SKILL.md", dir + "/scripts/board"]);
skillFiles.push(hosts[0] + "/agents/openai.yaml");
const sessionFiles = [".board/board", ".board/board.mjs", ".board/context.json"];
// What Huddle keeps in the primary checkout besides the launcher. The Board's own data shares .board with these.
const projectFolders = [".board/runtime", ".board/council", ".board/swarm"];
const projectPaths = [".board/project.json", ...projectFolders, ".board/serve.pid", ".board/serve.log"];
export const FALLBACK_SKILL = ".agents/skills/swarm-board/SKILL.md";
const SKILL_SCRIPT = '#!/bin/sh\nexec .board/board "$@"\n';

function skillContent(rel) {
  if (rel.endsWith("/scripts/board")) return Buffer.from(SKILL_SCRIPT);
  const part = rel.split("/swarm-board/")[1];
  return fs.readFileSync(runtimeFile("skills", "swarm-board", part));
}

function writeLocal(root, rel, data, executable = false) {
  const target = path.join(root, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = target + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, data, { flag: "wx", mode: executable ? 0o700 : 0o600 });
  fs.renameSync(tmp, target);
}

function refuseSymlinks(root, rel) {
  let p = root;
  const target = path.join(root, rel);
  for (const part of rel.split("/")) {
    p = path.join(p, part);
    const stat = fs.lstatSync(p, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) {
      throw Error(`${p} is a symbolic link. Replace it with a real directory or file, then run setup again.`);
    }
    if (p !== target && stat && !stat.isDirectory()) throw Error(`${p} is not a directory. Move it aside, then run setup again.`);
  }
  return p;
}

function sessionFileIsOurs(rel, file) {
  if (rel === ".board/context.json") return readJson(file)?.managedBy === "huddle";
  return fs.readFileSync(file, "utf8").startsWith(rel.endsWith("/board") ? WRAPPER_MARK : ENTRY_MARK);
}

/**
 * Why setup cannot write its own files in a checkout: something that is not
 * Huddle's is already at one of those paths. Reads only. Setup asks this
 * before it shows the preview and again before its first write.
 */
export function ownershipErrors(root, { primary = false, isRepo = true, pinned = null } = {}) {
  const errors = [];
  const project = primary && readProject(root);
  const paths = [...sessionFiles, ...(primary ? projectPaths : [])];
  if (pinned) paths.push(...["board", "board.mjs", "prompt.md"].map((name) => path.join(pinned, name)));
  const tracked = isRepo
    ? runGit(["ls-files", "-z", "--", ...paths], { cwd: root, allowFailure: true, raw: true }).stdout.split("\0").filter(Boolean)
    : [];
  function check(rel) {
    let p;
    try {
      p = refuseSymlinks(root, rel);
    } catch (error) {
      errors.push(error.message);
      return;
    }
    if (tracked.some((file) => file === rel || file.startsWith(rel + "/"))) {
      errors.push(`${p} is tracked by Git, and Huddle keeps its own files there. Move it elsewhere in the repository, or stop tracking it (git rm -r --cached ${rel}), then run setup again.`);
      return;
    }
    const stat = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!stat) return;
    const ours = rel === ".board/serve.pid" ? project?.boardPid && stat.isFile() && fs.readFileSync(p, "utf8") === `${project.boardPid}\n`
      : projectPaths.includes(rel) ? project && (projectFolders.includes(rel) ? stat.isDirectory() : stat.isFile())
      : stat.isFile() && (rel.endsWith("/prompt.md") || sessionFileIsOurs(rel, p));
    if (!ours) errors.push(`${p} exists and was not written by Huddle. Move it aside, then run setup again.`);
  }
  paths.forEach(check);
  return errors;
}

// Only released, byte-identical payloads are safe to upgrade. Never include local edits.
const shippedSkills = new Set([
  "5824c6dff62cc76d463dff6e803c2d90038df4c82aaf4ce5c26a56d42227a8f8", // v0.1.0
]);
export function kitOwns(rel, body) {
  return skillFiles.includes(rel) && (body.equals(skillContent(rel)) ||
    (rel.endsWith("/SKILL.md") && shippedSkills.has(sha(body))));
}

/**
 * Installs the skill, the checkout launcher and the session context in each
 * checkout. The context changes with each round; the skill holds no profile
 * or channel. Returns the skill files that belong to the user and were kept.
 */
export function installSkills(repo, sessions) {
  const entry = runtimeFile("bin", "session.mjs");
  const payload = new Map(skillFiles.map((rel) => [rel, skillContent(rel)]));
  const kept = [];
  const plan = [];
  for (const session of sessions) {
    const { root } = session;
    const tracked = new Set(
      runGit(["ls-files", "--", ...skillFiles], { cwd: root }).stdout.split(/\r?\n/).filter(Boolean)
    );
    const blocked = ownershipErrors(root);
    if (blocked.length) throw Error(blocked[0]);
    const write = [];
    for (const rel of skillFiles) {
      const p = refuseSymlinks(root, rel);
      const body = fs.existsSync(p) ? fs.readFileSync(p) : null;
      const ours = body === null || kitOwns(rel, body);
      if (ours && !tracked.has(rel)) write.push(rel);
      else kept.push(p);
    }
    plan.push({ session, write });
  }

  ensureIgnoreEntries(path.join(repo.commonDir, "info", "exclude"), skillFiles.map((f) => "/" + f));
  for (const { session, write } of plan) {
    const { root } = session;
    for (const rel of write) writeLocal(root, rel, payload.get(rel), rel.endsWith("/board"));
    writeLauncher(path.join(root, ".board"), { entry, args: [root], primary: repo.repoRoot });
    writeLocal(
      root,
      ".board/context.json",
      JSON.stringify({ managedBy: "huddle", runtime: runtimeRoot(), ...session }, null, 2) + "\n"
    );
  }
  return kept;
}

/**
 * Puts a checkout's launcher and session context back where they are missing,
 * as resume does. What is there is left alone. Returns the files written.
 */
export function restoreSessionFiles(session) {
  const { root } = session;
  const dir = path.join(root, ".board");
  const written = [];
  const missing = ["board", "board.mjs"].filter((name) => !fs.existsSync(path.join(dir, name)));
  if (missing.length) {
    writeLauncher(dir, { entry: runtimeFile("bin", "session.mjs"), args: [root], primary: session.primary, keep: true });
    written.push(...missing.map((name) => path.join(dir, name)));
  }
  if (!fs.existsSync(path.join(dir, "context.json"))) {
    writeLocal(root, ".board/context.json", JSON.stringify({ managedBy: "huddle", runtime: runtimeRoot(), ...session }, null, 2) + "\n");
    written.push(path.join(dir, "context.json"));
  }
  return written;
}

/** What to tell the user when their own skill files were left in place. */
export function keptSkillNote(kept) {
  if (!kept.length) return "";
  return [
    "Kept your own skill files:",
    ...kept.map((p) => "  " + p),
    `An agent that does not find the swarm-board skill can read ${FALLBACK_SKILL} and run .board/board check.`,
  ].join("\n");
}
