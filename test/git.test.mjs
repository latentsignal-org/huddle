import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { ensureAgentWorktree, worktreeFit } from "../lib/git.mjs";
import { localChanges, locate, newProject } from "../lib/project.mjs";
import { apply, plan } from "../lib/setup.mjs";
import { branchError, nameError, roundError, slugify, teamError } from "../lib/names.mjs";
import { freePort, git, workspace } from "./helpers.mjs";

describe("worktrees and local state", () => {
  const ws = workspace();
  after(() => ws.cleanup());

  function repo() {
    const root = path.join(ws.dir(), "app");
    fs.mkdirSync(root);
    git(root, "init", "-b", "main");
    fs.writeFileSync(path.join(root, "a.txt"), "1\n");
    git(root, "add", "-A");
    git(root, "commit", "-m", "base");
    return root;
  }
  const commit = (cwd, file, text, message = "change " + file) => {
    fs.writeFileSync(path.join(cwd, file), text);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-m", message);
    return git(cwd, "rev-parse", "HEAD");
  };
  const seat = (root, name, extra = {}) =>
    ensureAgentWorktree({ repoRoot: root, worktreePath: path.join(root, "..", "wt", name), branchName: "app-" + name, baseRef: git(root, "rev-parse", "HEAD"), ...extra });

  it("moves a clean worktree to the baseline only when none of its commits would be lost", () => {
    const root = repo();
    const base = git(root, "rev-parse", "HEAD");
    const names = ["behind", "picked", "dirty", "ahead", "merged"];
    const made = Object.fromEntries(names.map((name) => [name, seat(root, name)]));
    for (const wt of Object.values(made)) assert.deepEqual([wt.created, wt.head], [true, base]);

    const picked = commit(made.picked.path, "p.txt", "p\n");
    fs.writeFileSync(path.join(made.dirty.path, "scratch.txt"), "wip\n");
    const ahead = commit(made.ahead.path, "x.txt", "x\n");
    git(made.merged.path, "merge", "--no-ff", "--no-edit", "app-picked");
    // The lead cherry-picks one worker's commit and moves on.
    commit(root, "b.txt", "2\n");
    git(root, "cherry-pick", picked);
    const head = git(root, "rev-parse", "HEAD");

    // Without the request nothing moves.
    assert.equal(seat(root, "behind").syncReason, null);
    const result = (name, extra = { sync: true }) => seat(root, name, extra);
    // The check alone reads and never moves anything.
    const fits = Object.fromEntries(names.map((name) => [name, worktreeFit(made[name].path, head)]));
    assert.deepEqual(Object.fromEntries(names.map((name) => [name, fits[name].state])),
      { behind: "behind", picked: "merged", dirty: "dirty", ahead: "ahead", merged: "ahead" });
    assert.deepEqual([fits.behind.movable, fits.picked.movable, fits.dirty.movable, fits.ahead.movable, fits.merged.movable], [true, true, false, false, false]);
    assert.equal(fits.ahead.commits, 1);
    assert.equal(git(made.behind.path, "rev-parse", "HEAD"), base);

    assert.deepEqual(pick(result("behind")), { synced: true, syncReason: "behind", head });
    assert.deepEqual(pick(result("picked")), { synced: true, syncReason: "merged", head });
    assert.equal(result("dirty").syncReason, "dirty");
    assert.equal(fs.readFileSync(path.join(made.dirty.path, "scratch.txt"), "utf8"), "wip\n");
    assert.deepEqual(pick(result("ahead")), { synced: false, syncReason: "ahead", head: ahead });
    assert.deepEqual(pick(result("merged")), { synced: false, syncReason: "ahead", head: git(made.merged.path, "rev-parse", "HEAD") });
    assert.equal(result("behind").syncReason, "current");
  });

  it("requires a new preview when a reused worktree changes branch or tip", async () => {
    const root = repo();
    const ada = seat(root, "ada");
    const middle = commit(root, "b.txt", "2\n");
    commit(root, "c.txt", "3\n");
    const project = newProject({ primary: root, name: "app", slug: "app", worktreesDir: path.dirname(ada.path), port: await freePort() });
    const preview = await plan({ ...locate(root), kind: "initialized", project },
      { fresh: true, mode: "swarm", members: ["ada", "bo"] });
    assert.deepEqual(preview.errors, []);
    assert.equal(preview.seats[0].fit.state, "behind");

    // Both replacements could fast-forward. Neither is the branch and tip the user agreed to move.
    const refused = async () => {
      const refs = git(root, "for-each-ref");
      await assert.rejects(apply(preview), /changed after the preview.*\nNothing was changed/);
      assert.equal(git(root, "for-each-ref"), refs);
      assert.equal(fs.existsSync(path.join(root, ".board")), false);
    };
    git(ada.path, "switch", "-c", "unrelated");
    await refused();
    git(ada.path, "switch", ada.branch);
    git(ada.path, "merge", "--ff-only", middle);
    await refused();
  });

  it("does not treat a stale worktree registration as permission to write in another repository", async () => {
    const root = repo();
    const ada = seat(root, "ada");
    const options = { mode: "swarm", members: ["ada", "bo"], worktreesDir: path.dirname(ada.path), port: await freePort() };
    const preview = await plan(locate(root), options);
    assert.deepEqual(preview.errors, []);
    fs.renameSync(ada.path, ada.path + "-moved");
    fs.mkdirSync(ada.path);
    git(ada.path, "init", "-b", "main");
    git(ada.path, "commit", "--allow-empty", "-m", "unrelated");
    assert.match((await plan(locate(root), options)).errors[0], /no longer a worktree of this project/);
    await assert.rejects(apply(preview), /no longer a worktree of this project.*\nNothing was changed/);
    assert.deepEqual(fs.readdirSync(ada.path), [".git"]);
    assert.equal(fs.existsSync(path.join(root, ".board")), false);
  });

  it("never moves a worktree over a file Git ignores there, unless the file holds nothing of the user's", () => {
    const root = repo();
    const start = git(root, "rev-parse", "HEAD");
    const names = ["edited", "same", "kit", "picked"];
    const made = Object.fromEntries(names.map((name) => [name, seat(root, name)]));
    // Each worktree holds a file that Git ignores locally, as setup arranges for the skill.
    fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "/skill/NOTES.md\n");
    const note = (name) => path.join(made[name].path, "skill", "NOTES.md");
    for (const name of names) fs.mkdirSync(path.dirname(note(name)));
    fs.writeFileSync(note("edited"), "my own notes\n");
    fs.writeFileSync(note("same"), "tracked text\n");
    fs.writeFileSync(note("kit"), "shipped text\n");
    fs.writeFileSync(note("picked"), "my own notes\n");
    const picked = commit(made.picked.path, "p.txt", "p\n");
    for (const name of names) assert.equal(git(made[name].path, "status", "--porcelain"), "", name + " looks clean");
    // The primary branch then starts tracking that path with other content.
    fs.mkdirSync(path.join(root, "skill"));
    fs.writeFileSync(path.join(root, "skill", "NOTES.md"), "tracked text\n");
    git(root, "add", "-f", "skill/NOTES.md");
    git(root, "commit", "-m", "track the notes");
    git(root, "cherry-pick", picked);
    const head = git(root, "rev-parse", "HEAD");
    const expendable = (rel, body) => rel === "skill/NOTES.md" && body.toString() === "shipped text\n";

    // A fast-forward and a move onto equivalent commits would both replace the file. Neither is offered.
    for (const name of ["edited", "picked"]) {
      const fit = worktreeFit(made[name].path, head, { expendable });
      assert.deepEqual([fit.state, fit.movable, fit.files], ["blocked", false, ["skill/NOTES.md"]], name);
      const moved = seat(root, name, { sync: true, expendable });
      assert.deepEqual([moved.synced, moved.syncReason, moved.files], [false, "blocked", ["skill/NOTES.md"]], name);
      assert.equal(fs.readFileSync(note(name), "utf8"), "my own notes\n", name + " keeps its file");
    }
    assert.equal(git(made.edited.path, "rev-parse", "HEAD"), start);
    assert.equal(git(made.picked.path, "rev-parse", "HEAD"), picked);
    // The same bytes as the incoming file, or text the kit shipped, lose nothing.
    assert.equal(worktreeFit(made.same.path, head, { expendable }).state, "behind");
    assert.equal(worktreeFit(made.kit.path, head, { expendable }).state, "behind");
    assert.equal(worktreeFit(made.kit.path, head).state, "blocked", "without that knowledge it stays");
    assert.deepEqual(pick(seat(root, "kit", { sync: true, expendable })), { synced: true, syncReason: "behind", head });
    assert.equal(fs.readFileSync(note("kit"), "utf8"), "tracked text\n");
    // Once the user moves the file aside, the worktree can follow.
    fs.renameSync(note("edited"), path.join(root, "..", "notes.mine"));
    assert.equal(worktreeFit(made.edited.path, head, { expendable }).state, "behind");
  });

  it("reads the names of incoming files exactly, and treats what it cannot check as a reason to stay", (t) => {
    const root = repo();
    const start = git(root, "rev-parse", "HEAD");
    const names = ["spaced", "linked", "loose", "unsure"];
    const made = Object.fromEntries(names.map((name) => [name, seat(root, name)]));
    const outside = path.join(root, "..", "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "KEEP.md"), "mine\n");
    // Ignored in each worktree: a file whose name starts with a space, and a link to a folder elsewhere.
    fs.appendFileSync(path.join(root, ".git", "info", "exclude"), "/ notes.md\n/skill\n");
    fs.writeFileSync(path.join(made.spaced.path, " notes.md"), "my own notes\n");
    fs.symlinkSync(outside, path.join(made.linked.path, "skill"));
    for (const name of names) assert.equal(git(made[name].path, "status", "--porcelain"), "", name + " looks clean");
    git(made.loose.path, "checkout", "--detach");
    // The primary branch then starts tracking both paths.
    fs.writeFileSync(path.join(root, " notes.md"), "tracked\n");
    fs.mkdirSync(path.join(root, "skill"));
    fs.writeFileSync(path.join(root, "skill", "NOTES.md"), "tracked\n");
    git(root, "add", "-f", " notes.md", "skill/NOTES.md");
    git(root, "commit", "-m", "track them");
    const head = git(root, "rev-parse", "HEAD");
    const stays = (name, state, files) => {
      const fit = worktreeFit(made[name].path, head);
      assert.deepEqual([fit.state, fit.movable, fit.files], [state, false, files], name);
      const moved = seat(root, name, { sync: true });
      assert.deepEqual([moved.synced, moved.syncReason, moved.head], [false, state, start], name);
    };

    stays("spaced", "blocked", [" notes.md"]);
    assert.equal(fs.readFileSync(path.join(made.spaced.path, " notes.md"), "utf8"), "my own notes\n");
    // The link is what would be replaced, and what it points at stays whole.
    stays("linked", "blocked", ["skill"]);
    assert.ok(fs.lstatSync(path.join(made.linked.path, "skill")).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(outside), ["KEEP.md"]);
    // A worktree that is on no branch has none to move, and no branch is invented for it.
    stays("loose", "detached", undefined);
    assert.equal(git(root, "branch", "--list", "(detached)", "*detached*"), "");
    assert.equal(git(made.loose.path, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");

    // When Git cannot say which files would come in, the answer is not "none".
    const real = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    const bin = path.join(root, "..", "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfor word in "$@"; do [ "$word" = "diff" ] && exit 128; done\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    t.after(() => { process.env.PATH = PATH; });
    process.env.PATH = bin + path.delimiter + PATH;
    stays("unsure", "unknown", undefined);
    process.env.PATH = PATH;
    assert.equal(worktreeFit(made.unsure.path, head).state, "behind");
  });

  it("reuses an existing branch where it stands and refuses one that is checked out elsewhere", () => {
    const root = repo();
    git(root, "branch", "app-kept");
    const behind = git(root, "rev-parse", "HEAD");
    commit(root, "b.txt", "2\n");
    // A branch that is only being given a worktree is never moved, whether or not a move was asked for.
    const kept = seat(root, "kept", { sync: true });
    assert.deepEqual([kept.branch, kept.head, kept.synced, kept.created], ["app-kept", behind, false, true]);
    assert.equal(git(root, "rev-parse", "app-kept"), behind);
    assert.equal(kept.branch, "app-kept");
    assert.throws(() => ensureAgentWorktree({ repoRoot: root, worktreePath: path.join(root, "..", "wt", "other"), branchName: "app-kept" }),
      /already checked out/);
  });

  it("reads local changes by exact path, including spaces, non-ASCII names and renames", () => {
    const root = repo();
    fs.writeFileSync(path.join(root, "my notes.md"), "n\n");
    fs.writeFileSync(path.join(root, "idée.txt"), "i\n");
    git(root, "mv", "a.txt", "renamed file.txt");
    fs.mkdirSync(path.join(root, "docs"));
    fs.writeFileSync(path.join(root, "docs", "plan.md"), "p\n");
    git(root, "add", "idée.txt");
    fs.appendFileSync(path.join(root, "idée.txt"), "more\n");
    const changes = localChanges(root);
    assert.deepEqual(changes.staged.sort(), ["idée.txt", "renamed file.txt"]);
    assert.deepEqual(changes.unstaged, ["idée.txt"]);
    assert.deepEqual(changes.untracked.sort(), ["docs/plan.md", "my notes.md"]);
  });

  it("classifies where a command was run", () => {
    const root = repo();
    const empty = ws.dir();
    assert.equal(locate(empty).kind, "folder");
    assert.equal(locate(root).kind, "repo");
    const wt = seat(root, "ada");
    const linked = locate(wt.path);
    assert.equal(linked.kind, "linked");
    assert.equal(linked.primary, fs.realpathSync(root));
  });

  it("derives branch-safe names and rejects names that would collide", () => {
    assert.equal(slugify("My Notes"), "my-notes");
    assert.equal(slugify("Résumé (v2)"), "re-sume-v2");
    assert.equal(slugify("..."), "project");
    assert.equal(branchError("my-notes-ada", "."), null);
    assert.match(branchError("My Notes-ada", "."), /not a valid Git branch name/);
    for (const reserved of ["talk", "handoffs", "log", "facilitator", "observer"]) assert.match(nameError(reserved), /reserved/);
    assert.match(nameError("Ada"), /not a usable name/);
    assert.equal(nameError("ada-2"), null);
    // A participant is a Board profile: letters, digits and hyphens, starting with a letter. A round ID is not.
    for (const name of ["code_review", "2fast", "a.b", "-a", ""]) assert.match(nameError(name), /Use lowercase letters, digits and hyphens, starting with a letter\./, name);
    assert.equal(roundError("2026_q4-r1"), null);
    assert.match(roundError("R1"), /not a usable round name/);
    assert.match(teamError({ mode: "swarm", members: ["ada", "bo"], lead: "cy" }), /The lead "cy" must be one of the team/);
    assert.equal(teamError({ mode: "swarm", members: ["ada", "bo"], lead: "ada" }), null);
  });
});

const pick = ({ synced, syncReason, head }) => ({ synced, syncReason, head });
