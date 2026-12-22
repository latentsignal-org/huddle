import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { questionOrFile } from "../lib/interactive.mjs";
import { locate } from "../lib/project.mjs";
import { likelyBrief } from "../lib/setup.mjs";
import { runVbJson } from "../lib/vb.mjs";
import { board, freePort, git, huddle, listing, ok, project, reviewDecision, round, workspace } from "./helpers.mjs";

const QUESTION = "How should we support offline editing?";

describe("setup from flags", () => {
  const ws = workspace();
  after(() => ws.cleanup());
  // Every project lives under a folder whose name has a space.
  const folder = () => {
    const dir = path.join(ws.dir(), "My Notes");
    fs.mkdirSync(dir);
    return dir;
  };
  const council = async (dir, extra = []) =>
    huddle(dir, ["--council", "--agents", "ada,bo", "--port", String(await freePort()), ...extra]);

  it("previews without writing, then sets up a Council in an empty folder and plays it to closed", async () => {
    const dir = folder();
    const parent = path.dirname(dir);
    const before = listing(parent);
    const port = String(await freePort());
    const args = ["--council", "--agents", "ada,bo", "--objective", QUESTION, "--port", port];

    const preview = ok(huddle(dir, args));
    assert.match(preview.stdout, /^Council r1\n\nProject +.*My Notes\n/);
    assert.match(preview.stdout, /Initialize a repository on main and make an empty first commit/);
    assert.match(preview.stdout, new RegExp("Worktrees +" + path.join(parent, "worktree", "My Notes") + "/\n[\\s\\S]*\n  ada +.* ada/ +branch my-notes-ada\n[\\s\\S]*Create worktrees and new branches for ada, bo\\."));
    assert.match(preview.stdout, /\.git\/info\/exclude/);
    assert.match(preview.stdout, new RegExp("Start a Board on http://127\\.0\\.0\\.1:" + port + "/"));
    assert.match(preview.stdout, /Runs on Node v\d+/);
    assert.match(preview.stdout, /Nothing was changed/);
    assert.deepEqual(listing(parent), before, "a preview writes nothing, in the folder or beside it");

    const setup = ok(huddle(dir, [...args, "--confirm"]));
    assert.match(setup.stdout, /^Council r1 ready · waiting for participants\n/);
    assert.match(setup.stdout, /Facilitator \(your choice of agent\)\s+.*My Notes\n/);
    assert.match(setup.stdout, /Use the swarm-board skill\. Join the active session assigned to this worktree\./);
    assert.match(setup.stdout, new RegExp("http://127\\.0\\.0\\.1:" + port + "/  ->  council/r1/talk"));
    assert.match(setup.stdout, /\.board\/board status/);
    assert.doesNotMatch(setup.stdout, /pbcopy|Prompt:/);

    assert.equal(git(dir, "log", "--format=%s"), "Initial empty commit");
    assert.equal(git(dir, "branch", "--show-current"), "main");
    const cfg = round(dir, "council", "r1");
    assert.deepEqual(cfg.seats, ["ada", "bo"]);
    assert.equal(cfg.facilitator, "facilitator");
    assert.equal(fs.readFileSync(path.join(cfg.dir, "brief.md"), "utf8"), `# Question\n\n${QUESTION}\n`);
    for (const root of Object.values(cfg.roots)) {
      assert.equal(git(root, "status", "--short"), "", "generated files are ignored in " + root);
      assert.ok(fs.existsSync(path.join(root, ".agents/skills/swarm-board/SKILL.md")));
      assert.ok(fs.existsSync(path.join(root, ".board/board.mjs")));
    }
    assert.equal(git(cfg.roots.ada, "branch", "--show-current"), "my-notes-ada");
    const pj = project(dir);
    assert.equal(pj.state, "ready");
    assert.equal(pj.current, "r1");
    assert.equal(pj.slug, "my-notes");

    // A single user channel accompanies the Council channels.
    const channels = runVbJson(["channels"], { url: pj.url, profile: "facilitator" });
    const names = (channels.channels ?? channels).map((c) => c.path).sort();
    assert.deepEqual(names, ["council/r1/log", "council/r1/talk", "user"]);

    // Joining is recorded by check, and status only reads it.
    let status = ok(huddle(dir, ["status"])).stdout;
    assert.match(status, /^Council r1 · kickoff · Board online\n/);
    assert.match(status, /facilitator not joined yet · ada not joined yet · bo not joined yet/);
    assert.equal(board(cfg.roots.ada, "check").seat, "ada");
    assert.equal(board(dir, "check").role, "facilitator");
    status = ok(huddle(dir, ["status"])).stdout;
    assert.match(status, /facilitator joined · ada joined · bo not joined yet/);
    assert.match(status, /Next: start or resume .*bo/);
    const seatView = ok(huddle(cfg.roots.ada, [])).stdout;
    assert.match(seatView, /This folder is ada's seat \(member\)\. Project-wide commands run from .*My Notes\./);
    const facts = JSON.parse(ok(huddle(dir, ["status", "--json"])).stdout);
    assert.equal(facts.phase, "kickoff");
    assert.equal(facts.submitted, null);
    assert.equal(facts.due, undefined);
    assert.equal(facts.briefStatus, "ready");
    board(dir, "advance", "position", "Proceed with missing listeners for the fixture", "--allow-missing");
    assert.deepEqual(JSON.parse(ok(huddle(dir, ["status", "--json"])).stdout).submitted, { ada: false, bo: false });
    assert.equal(facts.board.online, true);

    // Positions stay private until review; the round closes with released evidence.
    for (const [stage, next] of [["position", "evaluation"], ["evaluation", "review"], ["review", "rebuttal"], ["rebuttal", "decision"]]) {
      for (const seat of cfg.seats) {
        const cwd = cfg.roots[seat];
        const privateDir = path.join(cwd, ".board", "council", cfg.round, "private");
        const report = path.join(privateDir, stage + ".md");
        const peers = cfg.seats.filter((s) => s !== seat).map((s) => "### " + s + "\nTried punctuation").join("\n");
        fs.writeFileSync(report, "## Recommendation\nCount\n## Evidence\nSmoke test\n## Counterexample\nEmoji\n" + peers + "\n## Reopen\nOther languages");
        const bundle = path.join(privateDir, "bundle-" + stage);
        if (stage === "evaluation") {
          fs.mkdirSync(bundle);
          fs.writeFileSync(path.join(bundle, "probe.mjs"), "console.log(" + JSON.stringify(seat) + ".length)");
        }
        board(cwd, "seal", stage, report, ...(stage === "evaluation" ? [bundle] : []));
      }
      const timing = next === "evaluation" ? ["--minutes", "45"] : [];
      board(dir, "advance", next, "Continue", ...timing);
      if (next === "evaluation") assert.match(ok(huddle(dir, ["status"])).stdout, /Stage timing \(announced\): 45 min, until /);
      if (next === "review") assert.match(ok(huddle(dir, ["status"])).stdout, /Stage budget: 10 min, until /);
    }
    for (const seat of cfg.seats) {
      const root = cfg.roots[seat];
      board(root, "ack", reviewDecision(root).batchId);
    }
    board(dir, "advance", "closed", "Decided");
    const talk = board(cfg.roots.ada, "read").threads.map((t) => t.message.text);
    assert.ok(talk.some((text) => text.includes("evaluation · Continue\nTiming: 45 minutes")));
    assert.ok(!talk.some((text) => / sealed /.test(text)), "no receipts in talk");
    assert.deepEqual(fs.readdirSync(path.join(cfg.dir, "released", "review", "probes")).sort(), ["ada", "bo"]);
    assert.equal(board(cfg.roots.bo, "wait").status, "closed");
    assert.match(ok(huddle(dir, ["status"])).stdout, /^Council r1 · closed · [\s\S]*Outcome: Decided \(#\d+ in council\/r1\/talk\)/);

    // The bare command and status change nothing, with or without a terminal.
    const quiet = listing(parent);
    ok(huddle(dir, []));
    ok(huddle(dir, [], { input: "" }));
    ok(huddle(dir, ["status"]));
    assert.deepEqual(listing(parent), quiet);
  });

  it("shares a brief file from a folder that holds nothing else, without committing it", async () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "brief.md"), "# Sync engine choice\n\nCompare CRDTs with a server log.\n");
    const preview = ok(await council(dir, ["--plan", "brief.md"]));
    assert.match(preview.stdout, /Question +Sync engine choice/);
    assert.match(preview.stdout, /1 file here is not committed and will not be in them: brief\.md/);
    assert.match(preview.stdout, /Share a copy of .*My Notes\/brief\.md as the approved round brief/);
    ok(await council(dir, ["--plan", "brief.md", "--confirm"]));
    const cfg = round(dir, "council", "r1");
    assert.equal(fs.readFileSync(path.join(cfg.dir, "brief.md"), "utf8"), fs.readFileSync(path.join(dir, "brief.md"), "utf8"));
    assert.equal(git(dir, "status", "--short"), "?? brief.md", "the brief is still untracked");
    assert.equal(git(dir, "show", "--stat", "--format=", "HEAD"), "", "the first commit is empty");
    assert.deepEqual(fs.readdirSync(cfg.roots.ada).sort(), [".agents", ".board", ".claude", ".gemini", ".git"]);
  });

  it("makes an empty first commit on the current branch of a repository with none, leaving staged work staged", async () => {
    const dir = folder();
    git(dir, "init", "-b", "trunk");
    fs.writeFileSync(path.join(dir, "staged.txt"), "staged\n");
    fs.writeFileSync(path.join(dir, "loose.txt"), "loose\n");
    git(dir, "add", "staged.txt");
    const preview = ok(await council(dir, ["--objective", QUESTION]));
    assert.match(preview.stdout, /Make an empty first commit on trunk\. No existing file is added to it\./);
    assert.match(preview.stdout, /2 files here are not committed and will not be in them: loose\.txt, staged\.txt\. Staged work stays staged\./);
    ok(await council(dir, ["--objective", QUESTION, "--confirm"]));
    assert.equal(git(dir, "branch", "--show-current"), "trunk");
    assert.equal(git(dir, "show", "--stat", "--format=", "HEAD"), "");
    assert.equal(git(dir, "status", "--short"), "A  staged.txt\n?? loose.txt");
    assert.equal(git(dir, "rev-list", "--count", "HEAD"), "1");
  });

  it("reads a brief relative to the folder the command was run in, inside a repository", async () => {
    const dir = folder();
    git(dir, "init", "-b", "main");
    fs.writeFileSync(path.join(dir, "app.js"), "one\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "first");
    const sub = path.join(dir, "sub app");
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(sub, "brief.md"), "# Which cache should the sub app use?\n");
    assert.equal(locate(sub).root, dir);
    assert.equal(locate(sub).cwd, sub);
    assert.equal(likelyBrief(sub, dir), "brief.md");
    assert.equal(likelyBrief(dir), null);

    // From the subfolder, with a path as a shell user would type it. The project is still the whole repository.
    const args = ["--council", "--agents", "ada,bo", "--plan", "./brief.md", "--worktrees-dir", "../../wt", "--port", String(await freePort())];
    const preview = ok(huddle(sub, args)).stdout;
    assert.match(preview, new RegExp(`^Council r1\n\nProject +${dir}\n`));
    assert.match(preview, new RegExp(`a copy of ${path.join(sub, "brief.md")} as the approved round brief`));
    assert.match(preview, /Question +Which cache should the sub app use\?/);
    assert.match(preview, new RegExp(`Worktrees +${path.join(path.dirname(dir), "wt")}/\n[\\s\\S]*ada/ +branch my-notes-ada`));
    // The same relative path from the top of the repository names a file that is not there.
    const top = huddle(dir, args);
    assert.equal(top.status, 1);
    assert.match(top.stderr, new RegExp(`The brief ${path.join(dir, "brief.md")} does not exist`));

    // The picker suggests the brief lying in the subfolder, and takes a typed relative path the same way.
    assert.deepEqual(questionOrFile("./brief.md", locate(sub).cwd), { plan: path.join(sub, "brief.md") });
    ok(huddle(sub, [...args, "--confirm"]));
    assert.equal(fs.readFileSync(path.join(dir, ".board/council/r1/brief.md"), "utf8"), "# Which cache should the sub app use?\n");
    assert.equal(round(dir, "council", "r1").roots.ada, path.join(path.dirname(dir), "wt", "ada"));
  });

  it("starts at the current commit of a repository with staged and unstaged work, and says what worktrees will lack", async () => {
    const dir = folder();
    git(dir, "init", "-b", "main");
    fs.writeFileSync(path.join(dir, "app.js"), "one\n");
    fs.writeFileSync(path.join(dir, "notes file.md"), "one\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "first");
    const head = git(dir, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "app.js"), "two\n");
    git(dir, "add", "app.js");
    fs.writeFileSync(path.join(dir, "notes file.md"), "two\n");
    fs.writeFileSync(path.join(dir, "idée.txt"), "new\n");
    const before = git(dir, "status", "--short");

    const preview = ok(await council(dir, ["--objective", QUESTION]));
    assert.match(preview.stdout, new RegExp("Make no commit\\. Worktrees start at main @ " + head.slice(0, 10)));
    assert.match(preview.stdout, /2 changed files here are not committed and will not be in the worktrees: app\.js, notes file\.md\./);
    assert.match(preview.stdout, /1 untracked file will not be in the worktrees: idée\.txt\./);
    ok(await council(dir, ["--objective", QUESTION, "--confirm"]));
    assert.equal(git(dir, "rev-parse", "HEAD"), head, "no commit was added");
    assert.equal(git(dir, "status", "--short"), before, "local work is untouched");
    const cfg = round(dir, "council", "r1");
    assert.equal(cfg.baseline, head);
    assert.equal(fs.readFileSync(path.join(cfg.roots.bo, "app.js"), "utf8"), "one\n");
  });

  it("continues an interrupted setup without repeating anything", async () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "keep.txt"), "mine\n");
    const port = String(await freePort());
    const args = ["--council", "--agents", "ada,bo", "--objective", QUESTION, "--port", port, "--confirm"];
    // The Board cannot start: setup stops after the worktrees exist.
    const broken = huddle(dir, args, { env: { ...process.env, VB_BIN: "/usr/bin/false" } });
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /Setup stopped: /);
    assert.match(broken.stderr, /Finished before that: Git repository on main; empty first commit; Huddle [\d.]+ in .*runtime; worktrees for ada, bo\./);
    assert.match(broken.stderr, /Nothing needs to be undone\. Fix the problem above, then run the same command again\. It continues from here\./);
    assert.equal(project(dir).state, "setting-up");
    const halfway = ok(huddle(dir, ["status"], { input: "" }).status === 1 ? { status: 0 } : { status: 1, stdout: "", stderr: "status should fail before setup finishes" });
    assert.ok(halfway);
    assert.match(huddle(dir, [], { input: "" }).stdout, /Setup started in .* and did not finish\. Run the same setup command again/);

    const retry = ok(huddle(dir, args));
    assert.match(retry.stdout, /^Council r1 ready/);
    assert.equal(git(dir, "rev-list", "--count", "HEAD"), "1", "one first commit");
    assert.equal(git(dir, "worktree", "list").split("\n").length, 3, "the same two worktrees");
    assert.deepEqual(fs.readdirSync(path.join(dir, ".board", "council")), ["r1"], "one round");
    assert.equal(project(dir).state, "ready");
    assert.equal(fs.readFileSync(path.join(dir, "keep.txt"), "utf8"), "mine\n");
    // A third run does not repeat the setup, and a round ID is never reused.
    const again = huddle(dir, [...args, "--round", "r1"]);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /is already set up\. To open another round, run \.board\/board new there/);
    const reused = huddle(dir, ["new", "--council", "--objective", QUESTION, "--round", "r1", "--confirm"]);
    assert.equal(reused.status, 1);
    assert.match(reused.stderr, /Round r1 already exists/);
    assert.deepEqual(fs.readdirSync(path.join(dir, ".board", "council")), ["r1"]);
  });

  it("refuses what would fail halfway, before writing anything", async () => {
    const dir = folder();
    const parent = path.dirname(dir);
    const before = listing(parent);
    const refuse = (args, pattern, options) => {
      const res = huddle(dir, [...args, "--confirm"], options);
      assert.equal(res.status, 1, args.join(" "));
      assert.match(res.stderr, pattern, args.join(" "));
      assert.match(res.stderr, /Nothing was changed/);
      assert.equal(res.stdout, "");
    };
    refuse(["--agents", "ada,bo", "--objective", "x"], /Choose what to start: --council to compare ideas, or --swarm to build together/);
    refuse(["--council", "--agents", "ada", "--objective", "x"], /A Council needs at least two members/);
    refuse(["--council", "--agents", "ada,ada", "--objective", "x"], /"ada" is listed twice/);
    refuse(["--council", "--agents", "ada,talk", "--objective", "x"], /"talk" is reserved for the session itself/);
    refuse(["--council", "--agents", "ada,b@d", "--objective", "x"], /"b@d" is not a usable name/);
    refuse(["--council", "--agents", "ada,bo"], /A Council needs something to decide: a question \(--objective\), a brief file \(--plan\) or --defer-brief/);
    refuse(["--council", "--agents", "ada,bo", "--plan", "missing.md"], /The brief .*missing\.md does not exist/);
    refuse(["--swarm", "--agents", "ada", "--objective", "x"], /A Swarm needs a lead and at least one worker/);
    refuse(["--swarm", "--agents", "ada,bo", "--lead", "cy", "--port", "80"], /80 is not a usable port/);
    refuse(["--council", "--lead", "ada", "--agents", "ada,bo", "--objective", "x"], /--lead applies to a Swarm/);
    refuse(["--council", "--agents", "ada,bo", "--objective", "x", "--worktrees-dir", "inside"], /Worktrees cannot go inside the project folder/);
    refuse(["--council", "--agents", "ada,bo", "--objective", "x", "--colour", "red"], /Unknown option --colour/);
    refuse(["--council", "--agents", "ada,bo", "--objective", "x"], /Git does not know who you are[\s\S]*git config --global user\.name/,
      { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "", GIT_COMMITTER_NAME: "", EMAIL: "" } });
    assert.deepEqual(listing(parent), before);

    // Without a terminal the bare command explains itself and writes nothing.
    const bare = ok(huddle(dir, [], { input: "" }));
    assert.match(bare.stdout, /Huddle is not set up in .*My Notes\. Run huddle here to start\./);
    assert.match(bare.stdout, /Setup asks its questions in a terminal/);
    assert.equal(huddle(dir, ["status"]).status, 1);
    assert.deepEqual(listing(parent), before);
  });

  it("starts a Swarm directly, then opens a Council as the next round, and keeps both reachable", async () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
    const port = String(await freePort());
    const setup = ok(huddle(dir, ["--swarm", "--agents", "ada,bo,cy", "--lead", "bo", "--port", port, "--confirm"]));
    assert.match(setup.stdout, /^Swarm r1 ready · waiting for participants\n/);
    assert.match(setup.stdout, /bo \(lead\)\s+.*worktree\/My Notes\/bo\n/);
    assert.match(setup.stdout, /Talk to everyone in the lead chat or at\n\s+http:\/\/127\.0\.0\.1:\d+\/  ->  swarm\/r1\/talk/);
    const cfg = round(dir, "swarm", "r1");
    assert.equal(cfg.lead, "bo");
    assert.deepEqual(cfg.workers, ["ada", "cy"]);
    const pj = project(dir);
    const channels = runVbJson(["channels"], { url: pj.url, profile: "bo" });
    assert.deepEqual((channels.channels ?? channels).map((c) => c.path).sort(),
      ["swarm/r1/handoffs", "swarm/r1/talk", "swarm/r1/tasks/ada", "swarm/r1/tasks/cy", "user"]);

    // An open goal: the lead is told to ask, and the welcome post says so.
    assert.match(fs.readFileSync(path.join(cfg.roots.bo, ".board/swarm/r1/prompt.md"), "utf8"), /ask the user in this chat what the team should build/);
    const talk = board(cfg.roots.ada, "read");
    assert.match(JSON.stringify(talk), /The goal is open/);
    assert.equal(board(dir, "check").role, "observer");
    assert.match(ok(huddle(dir, ["status"])).stdout, /^Swarm r1 · no tasks yet · Board online\n[\s\S]*Next: open an agent session for bo, ada, cy/);
    for (const seat of ["bo", "ada", "cy"]) board(cfg.roots[seat], "check");
    assert.match(ok(huddle(dir, ["status"])).stdout, /Next: tell the lead what to build, in its chat or in swarm\/r1\/talk/);
    const observer = spawnBoard(dir, "post", "hello");
    assert.equal(observer.status, 1);
    assert.match(observer.stderr, /The primary checkout observes/);

    // A second project cannot take this project's port.
    const other = folder();
    const clash = huddle(other, ["--council", "--agents", "ada,bo", "--objective", "x", "--port", port, "--confirm"]);
    assert.equal(clash.status, 1);
    assert.match(clash.stderr, new RegExp(`Port ${port} is held by a Board that belongs to another project\\. Nothing was posted to it\\.`));
    assert.ok(!fs.existsSync(path.join(other, ".git")));

    // Round two is a Council over two of the same worktrees, on the same Board.
    // Setup is never run twice: its options point to new, and nothing changes.
    const again = huddle(dir, ["--council", "--agents", "ada,cy", "--objective", QUESTION, "--confirm"]);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /is already set up\. To open another round, run \.board\/board new there \(or huddle new with the same options\)\. Nothing was changed\./);
    assert.equal(project(dir).current, "r1");
    const customSkill = path.join(cfg.roots.ada, ".claude/skills/swarm-board/SKILL.md");
    fs.writeFileSync(customSkill, "My own instructions\n");
    const next = ok(huddle(dir, ["new", "--council", "--agents", "ada,cy", "--objective", QUESTION, "--confirm"]));
    assert.match(next.stdout, /^Council r2 ready/);
    assert.match(next.stderr, /Kept your own skill files/);
    assert.equal(fs.readFileSync(customSkill, "utf8"), "My own instructions\n");
    assert.equal(project(dir).current, "r2");
    assert.equal(project(dir).boardPid, pj.boardPid, "the same Board keeps running");
    assert.equal(board(cfg.roots.ada, "check").mode, "council");
    assert.equal(board(cfg.roots.bo, "check").mode, "swarm", "a seat outside the new round keeps its session");
    // The first round stays reachable through its own launcher.
    const pinned = JSON.parse(ok(spawnPinned(cfg.roots.ada, ".board/swarm/r1/board", "check")).stdout);
    assert.equal(pinned.round, "r1");
    assert.equal(pinned.role, "worker");
    assert.equal(git(dir, "rev-list", "--count", "HEAD"), "1");
  });
});

import { spawnSync } from "node:child_process";
function spawnBoard(cwd, ...args) {
  return spawnSync(path.join(cwd, ".board", "board"), args, { cwd, encoding: "utf8" });
}
function spawnPinned(cwd, command, ...args) {
  return spawnSync(path.join(cwd, command), args, { cwd, encoding: "utf8" });
}
