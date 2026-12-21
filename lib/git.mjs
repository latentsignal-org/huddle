import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function runGit(args, options = {}) {
  // raw keeps the output byte for byte, for NUL-separated names that may begin or end with a space.
  const { cwd = process.cwd(), allowFailure = false, raw = false } = options;
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env },
  });
  if (res.error) {
    throw new Error(`git ${args.join(" ")} failed to spawn: ${res.error.message}`);
  }
  if (!allowFailure && res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (exit ${res.status}): ${(res.stderr || res.stdout).trim()}`);
  }
  return {
    status: res.status ?? 1,
    stdout: raw ? res.stdout ?? "" : (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
  };
}

// Git may return a relative common directory when called inside a checkout.
function checkoutPaths(cwd) {
  const paths = runGit(["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], { cwd, allowFailure: true });
  if (paths.status !== 0) return null;
  const [repoRoot, gitDir, commonDir] = paths.stdout.split(/\r?\n/).map((p) => fs.realpathSync(path.resolve(cwd, p)));
  return { repoRoot, gitDir, commonDir };
}

export function inspectGitRepo(cwd) {
  const paths = checkoutPaths(cwd);
  if (!paths) return { isRepo: false };
  const head = runGit(["rev-parse", "--verify", "HEAD"], { cwd, allowFailure: true });
  const branch = runGit(["symbolic-ref", "--short", "HEAD"], { cwd, allowFailure: true });
  return {
    ...paths,
    isRepo: true,
    isMainCheckout: paths.gitDir === paths.commonDir,
    hasCommits: head.status === 0,
    headSha: head.status === 0 ? head.stdout : null,
    branch: branch.status === 0 ? branch.stdout : "(detached)",
  };
}

// A worktree registration may outlive its checkout. Verify the directory on
// disk also belongs to this repository and is the root of that checkout.
export function isProjectCheckout(root, commonDir) {
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return false;
  const paths = checkoutPaths(root);
  return paths?.repoRoot === root && paths.commonDir === commonDir;
}

/**
 * Ensures each entry in `patterns` exists as its own line in `filePath`.
 * Returns true if the file was modified.
 */
export function ensureIgnoreEntries(filePath, patterns) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const missing = patterns.filter((p) => !lines.has(p));
  if (missing.length === 0) return false;

  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  const block = `${prefix}${missing.join("\n")}\n`;
  fs.appendFileSync(filePath, block, "utf8");
  return true;
}

/**
 * Lists all Git worktrees via `git worktree list --porcelain`.
 */
export function listWorktrees(repoRoot) {
  const out = runGit(["worktree", "list", "--porcelain", "-z"], { cwd: repoRoot }).stdout;
  const worktrees = [];
  let current = null;
  for (const line of out.split("\0")) {
    if (!line.trim()) {
      if (current) worktrees.push(current);
      current = null;
      continue;
    }
    const space = line.indexOf(" ");
    const key = space === -1 ? line : line.slice(0, space);
    const val = space === -1 ? "" : line.slice(space + 1);
    if (key === "worktree") {
      if (current) worktrees.push(current);
      current = { path: val, head: null, branch: null, bare: false };
    } else if (current) {
      if (key === "HEAD") current.head = val;
      else if (key === "branch") current.branch = val.replace(/^refs\/heads\//, "");
      else if (key === "bare") current.bare = true;
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

/**
 * How an existing worktree stands against a baseline. Reads only.
 *   current  already at the baseline
 *   behind   the baseline is ahead of it; a fast-forward gets there
 *   merged   every commit on it is in the baseline as an equivalent patch
 *   dirty    it has uncommitted changes
 *   ahead    it has commits the baseline lacks (`commits` says how many)
 *   blocked  moving it would overwrite files Git ignores there (`files`)
 *   detached it is not on a branch, so there is no branch to move
 *   unknown  Git could not compare it with the baseline
 * Only behind and merged can be moved without losing anything.
 *
 * Git treats an ignored file as free to replace when a checkout brings a
 * tracked file to the same path. `expendable(rel, body)` says which of those
 * files hold nothing of the user's.
 */
export function worktreeFit(wtPath, baseRef, { expendable = () => false } = {}) {
  const head = runGit(["rev-parse", "HEAD"], { cwd: wtPath }).stdout;
  const base = runGit(["rev-parse", "--verify", "--end-of-options", baseRef + "^{commit}"], { cwd: wtPath }).stdout;
  const fit = (state, extra = {}) => ({ state, head, base, movable: state === "behind" || state === "merged", ...extra });
  if (runGit(["--no-optional-locks", "status", "--porcelain"], { cwd: wtPath }).stdout) return fit("dirty");
  if (head === base) return fit("current");
  if (runGit(["symbolic-ref", "--quiet", "HEAD"], { cwd: wtPath, allowFailure: true }).status !== 0) return fit("detached");
  const clear = (state) => {
    const files = overwritten(wtPath, head, base, expendable);
    if (files === null) return fit("unknown");
    return files.length ? fit("blocked", { files }) : fit(state);
  };
  if (runGit(["merge-base", "--is-ancestor", head, base], { cwd: wtPath, allowFailure: true }).status === 0) return clear("behind");
  const merges = runGit(["rev-list", "--merges", `${base}..${head}`], { cwd: wtPath, allowFailure: true });
  const cherry = runGit(["cherry", base, head], { cwd: wtPath, allowFailure: true });
  const missing = cherry.status === 0 ? cherry.stdout.split(/\r?\n/).filter((line) => line.trim().startsWith("+")).length : null;
  if (merges.status !== 0 || merges.stdout.trim() !== "" || missing !== 0) {
    const count = runGit(["rev-list", "--count", `${base}..${head}`], { cwd: wtPath, allowFailure: true });
    return fit("ahead", { commits: missing || Number(count.stdout) || 1 });
  }
  return clear("merged");
}

/**
 * What a move of a clean worktree to `base` would replace: ignored files and
 * links at the paths the baseline adds, or above them. Anything else there
 * would show as a change. Null when Git could not say what the baseline adds.
 */
function overwritten(wtPath, head, base, expendable) {
  const added = runGit(["diff", "--name-only", "--no-renames", "-z", "--diff-filter=A", head, base], { cwd: wtPath, allowFailure: true, raw: true });
  if (added.status !== 0) return null;
  const files = new Set();
  for (const rel of added.stdout.split("\0").filter(Boolean)) {
    // A file or a link where the baseline needs a folder would be replaced too, with whatever it holds or points at.
    const parts = rel.split("/");
    let above = null;
    for (let depth = 1; depth < parts.length && !above; depth += 1) {
      const parent = parts.slice(0, depth).join("/");
      const stat = fs.lstatSync(path.join(wtPath, parent), { throwIfNoEntry: false });
      if (!stat) break;
      if (!stat.isDirectory()) above = parent;
    }
    if (above) {
      files.add(above);
      continue;
    }
    const file = path.join(wtPath, rel);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) {
      files.add(rel);
      continue;
    }
    const incoming = runGit(["rev-parse", "--verify", "--quiet", "--end-of-options", `${base}:${rel}`], { cwd: wtPath, allowFailure: true }).stdout;
    const present = runGit(["hash-object", "--no-filters", "--", file], { cwd: wtPath, allowFailure: true }).stdout;
    if (incoming && incoming === present) continue;
    if (!expendable(rel, fs.readFileSync(file))) files.add(rel);
  }
  return [...files];
}

/** Consent to reuse a checkout applies to the branch and commit shown in the preview. */
export function checkWorktree(current, preview) {
  if (current && (current.branch ?? "(detached)") === preview.branch && current.head === preview.head) return;
  throw Error(`The worktree at ${preview.path} changed after the preview. Run the command again to review its branch and commit.`);
}

/**
 * Creates (or reuses) a dedicated Git worktree and local branch for an agent.
 */
export function ensureAgentWorktree({
  repoRoot,
  worktreePath,
  branchName,
  baseRef = "HEAD",
  sync = false,
  preview = null,
  beforeChange = () => {},
  expendable,
}) {
  const existing = listWorktrees(repoRoot);
  const absTarget = path.resolve(worktreePath);

  const byPath = existing.find((w) => {
    try {
      return fs.existsSync(w.path) && fs.realpathSync(w.path) === (fs.existsSync(absTarget) ? fs.realpathSync(absTarget) : absTarget);
    } catch {
      return path.resolve(w.path) === absTarget;
    }
  });
  if (preview?.action === "reuse") checkWorktree(byPath, preview);
  else if (preview && byPath) throw Error("A checkout appeared after preview at " + absTarget);
  if (byPath) {
    const { path: wtPath, branch, head } = byPath;
    const seat = { path: wtPath, branch: branch ?? branchName, head, created: false, synced: false, syncReason: null };
    if (!sync) return seat;

    // Recheck eligibility immediately before moving a branch.
    const fit = worktreeFit(wtPath, baseRef, { expendable });
    if (preview) {
      // Recheck the *displayed* branch even when the new branch has identical bytes.
      beforeChange();
      const actual = inspectGitRepo(wtPath);
      if (!actual.isRepo || actual.branch !== preview.branch || actual.headSha !== preview.head ||
          !fit.movable || fit.head !== preview.head || fit.base !== baseRef || fit.state !== preview.fit.state) {
        throw Error("The worktree at " + wtPath + " changed after preview. Review it again before moving it.");
      }
    }
    if (fit.state === "behind") runGit(["merge", "--ff-only", fit.base], { cwd: wtPath });
    else if (fit.state === "merged") runGit(["checkout", "-B", seat.branch, fit.base], { cwd: wtPath });
    return {
      ...seat, head: fit.movable ? fit.base : fit.head, synced: fit.movable,
      syncReason: fit.state, commits: fit.commits, files: fit.files,
    };
  }

  const byBranch = existing.find((w) => w.branch === branchName);
  if (byBranch) {
    throw new Error(
      `Branch "${branchName}" is already checked out at "${byBranch.path}". Choose a different branch prefix or remove that worktree first.`
    );
  }

  fs.mkdirSync(path.dirname(absTarget), { recursive: true });
  const branchExists = runGit(["show-ref", "--verify", `refs/heads/${branchName}`], {
    cwd: repoRoot,
    allowFailure: true,
  }).status === 0;

  if (preview) {
    beforeChange();
    if (branchExists !== (preview.action === "attach") ||
        (branchExists && runGit(["rev-parse", "--verify", "refs/heads/" + branchName], { cwd: repoRoot }).stdout !== preview.head)) {
      throw Error("Branch " + branchName + " changed after preview. Review its current commit.");
    }
  }
  if (branchExists) {
    runGit(["worktree", "add", absTarget, branchName], { cwd: repoRoot });
  } else {
    runGit(["worktree", "add", "-b", branchName, absTarget, baseRef], { cwd: repoRoot });
  }

  // A branch that already existed is attached where it stands. Only a worktree that was there before is ever moved.
  const realPath = fs.realpathSync(absTarget);
  const head = runGit(["rev-parse", "HEAD"], { cwd: realPath }).stdout;
  return {
    path: realPath,
    branch: branchName,
    head,
    created: true,
    synced: false,
    syncReason: null,
  };
}
