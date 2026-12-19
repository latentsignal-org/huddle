// Where the kit's own files live, and the durable copy a project runs from.
//
// The package may sit in a package-manager cache that is evicted at any time.
// Setup copies it into <primary>/.board/runtime/<version>/ and from then on
// every launcher, watcher and Board process resolves from that copy.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const NODE_MIN = "22.18.0";
export const packageRoot = fs.realpathSync(fileURLToPath(new URL("..", import.meta.url)));
export const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));

const MARKER = ".huddle-runtime.json";
let active = packageRoot;

/** The directory launchers and child processes are resolved from. */
export const runtimeRoot = () => active;
export const runtimeFile = (...parts) => path.join(active, ...parts);

/** The Board CLI script inside a runtime, read from Board's own package.json. */
export function boardCli(root = active) {
  const dir = path.join(root, "node_modules", "@vercel", "board");
  const metaPath = path.join(dir, "package.json");
  if (!fs.existsSync(metaPath)) {
    throw new Error(`The Board is missing from ${root}. Run npx ${pkg.name}@${pkg.version} resume in the project's primary checkout to restore the runtime.`);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  const rel = typeof meta.bin === "string" ? meta.bin : meta.bin?.vb;
  if (!rel) throw new Error(`@vercel/board ${meta.version} declares no vb executable`);
  return { script: path.join(dir, rel), version: meta.version };
}

function walk(root, rel, out) {
  const abs = path.join(root, rel);
  const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const name of fs.readdirSync(abs).sort()) walk(root, path.join(rel, name), out);
  } else if (stat.isFile()) {
    out.push(rel);
  }
}

/** The kit's own files, as the package allowlist names them. */
export function kitFiles(root = packageRoot) {
  const out = ["package.json"];
  for (const entry of pkg.files ?? []) walk(root, entry.replace(/\/+$/, ""), out);
  return out.sort();
}

export function kitDigest(root = packageRoot) {
  const hash = createHash("sha256");
  for (const rel of kitFiles(root)) {
    hash.update(rel.split(path.sep).join("/") + "\0");
    hash.update(createHash("sha256").update(fs.readFileSync(path.join(root, rel))).digest());
  }
  return hash.digest("hex");
}

function readMarker(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, MARKER), "utf8"));
  } catch {
    return null;
  }
}

/** What a staged runtime directory holds: { name, version, digest, files, stagedAt }, or null. */
export const runtimeInfo = (dir) => readMarker(dir);

/** What is wrong with a staged runtime, in words, or null when every file it was staged with is there. */
export function runtimeFault(dir) {
  if (!fs.existsSync(dir)) return "it is missing";
  const marker = readMarker(dir);
  if (!Array.isArray(marker?.files)) return "it was not copied completely";
  const gone = marker.files.filter((rel) => !fs.existsSync(path.join(dir, rel)));
  if (gone.length) return `${gone[0]}${gone.length > 1 ? " and " + (gone.length - 1) + " more of its files are" : " is"} missing`;
  try {
    if (!fs.existsSync(boardCli(dir).script)) return "its bundled Board is incomplete";
  } catch {
    return "its bundled Board is missing";
  }
  if (!fs.existsSync(path.join(dir, "node_modules", "@clack", "prompts", "package.json"))) return "its bundled prompts are missing";
  return null;
}

/** The staged runtime a project already holds for this package, if any. */
export function stagedRuntime(primary) {
  const base = path.join(primary, ".board", "runtime");
  const digest = kitDigest();
  for (const name of [pkg.version, `${pkg.version}-${digest.slice(0, 8)}`]) {
    const dir = path.join(base, name);
    if (readMarker(dir)?.digest === digest) return dir;
  }
  return null;
}

/** Use a runtime that is already on disk, such as the one a round was opened with. */
export function useRuntime(dir) {
  active = dir;
  return dir;
}

/**
 * Puts a runtime directory that is missing or damaged back, when this package
 * is the one it held: the same version and the
 * same files. A damaged copy is moved aside, never deleted. Returns
 * { dir, kept } or null when this package cannot stand in.
 */
export function restoreRuntime(primary, dir, recorded) {
  const base = path.join(fs.realpathSync(primary), ".board", "runtime");
  // A copy cannot repair itself: its own files are the ones in question.
  if (path.dirname(dir) !== base || dir === packageRoot) return null;
  const digest = kitDigest();
  if (recorded?.version !== pkg.version || recorded.digest !== digest) return null;
  let kept = null;
  if (fs.existsSync(dir)) {
    kept = `${dir}.damaged-${new Date().toISOString().replace(/[^0-9]/g, "").slice(0, 14)}`;
    fs.renameSync(dir, kept);
  }
  copyKit(base, dir, digest);
  return { dir, kept };
}

/**
 * Copies this package into the project. A published version always lands in
 * runtime/<version>. A source checkout whose files have changed since the last
 * copy gets its own directory, so a stale copy is never reused or overwritten.
 * Nothing already staged is deleted.
 */
export function stageRuntime(primary) {
  const base = path.join(fs.realpathSync(primary), ".board", "runtime");
  // Already running from this project's staged copy.
  if (path.dirname(packageRoot) === base && readMarker(packageRoot)) return useRuntime(packageRoot);

  const existing = stagedRuntime(primary);
  if (existing) {
    boardCli(existing);
    return useRuntime(existing);
  }

  const digest = kitDigest();
  let target = path.join(base, pkg.version);
  if (fs.existsSync(target)) target = path.join(base, `${pkg.version}-${digest.slice(0, 8)}`);
  copyKit(base, target, digest);
  return useRuntime(target);
}

function copyKit(base, target, digest) {
  fs.mkdirSync(base, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(base, ".staging-"));
  try {
    // Symlinks are skipped: node_modules/.bin holds links that would point
    // back into the cache this copy exists to replace.
    const filter = (src) =>
      ![".bin", ".package-lock.json"].includes(path.basename(src)) && !fs.lstatSync(src).isSymbolicLink();
    const files = kitFiles();
    for (const rel of files) {
      const dest = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(packageRoot, rel), dest);
    }
    const modules = path.join(packageRoot, "node_modules");
    if (!fs.existsSync(path.join(modules, "@vercel", "board", "package.json"))) {
      throw new Error(
        `The package at ${packageRoot} does not contain its bundled Board. Reinstall @latentsignal/huddle and run setup again.`
      );
    }
    fs.cpSync(modules, path.join(tmp, "node_modules"), { recursive: true, filter });
    boardCli(tmp);
    fs.writeFileSync(
      path.join(tmp, MARKER),
      JSON.stringify({ name: pkg.name, version: pkg.version, digest, stagedAt: new Date().toISOString(),
        files: files.map((rel) => rel.split(path.sep).join("/")) }, null, 2) + "\n"
    );
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
