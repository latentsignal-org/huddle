// Coming back to a project: status, resume, another round, and the kit
// versions that rounds run on.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { commandLine, ensureBoard, portConflict } from "../lib/board-server.mjs";
import { interactive } from "../lib/interactive.mjs";
import { locate } from "../lib/project.mjs";
import { kitFiles, pkg, runtimeFault } from "../lib/runtime.mjs";
import { probeBoardHealth, resolveVbCommand, runVbJson } from "../lib/vb.mjs";
import { KIT, board, freePort, git, huddle, listing, ok, project, round, stop, workspace } from "./helpers.mjs";

const QUESTION = "Which sync design should we build?";
// The version is the owner's to choose, so nothing here spells it out.
const V = pkg.version.replaceAll(".", "\\.");
const quoted = (text) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
const launcher = (cwd, args, command = ".board/board") => spawnSync(path.join(cwd, command), args, { cwd, encoding: "utf8" });
const catchup = (cwd) => {
  const result = JSON.parse(ok(launcher(cwd, ["catchup"]), "catchup").stdout);
  if (result.batchId) board(cwd, "ack", result.batchId);
  return result.events.map((event) => event.text.split("\n")[0]);
};

async function down(url) {
  for (let i = 0; i < 50 && (await probeBoardHealth(url, 300)); i += 1) await sleep(100);
  assert.equal(await probeBoardHealth(url, 300), null, "the Board stopped");
}

/** A digest of every file under a directory, for "byte-for-byte unchanged" checks. */
function treeDigest(root, { skip = [] } = {}) {
  const hash = createHash("sha256");
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (!skip.includes(entry.name)) hash.update(path.relative(root, full) + "\0").update(fs.readFileSync(full));
    }
  };
  walk(root);
  return hash.digest("hex");
}

describe("coming back", () => {
  const ws = workspace();
  const extra = [];
  after(() => {
    for (const pid of extra) stop(pid);
    ws.cleanup();
  });
  const folder = () => {
    const dir = path.join(ws.dir(), "My Notes");
    fs.mkdirSync(dir);
    return dir;
  };

  it("resumes after a restart with nothing lost, and never talks to another project's Board", async () => {
    const dir = folder();
    const port = await freePort();
    ok(huddle(dir, ["--council", "--agents", "ada,bo", "--objective", QUESTION, "--port", String(port), "--confirm"]));
    const pj = project(dir);
    const cfg = round(dir, "council", "r1");
    const seats = [dir, cfg.roots.ada, cfg.roots.bo];
    for (const cwd of seats) board(cwd, "check");
    board(dir, "advance", "position", "Start", "--allow-missing");
    const report = path.join(cfg.roots.ada, ".board/council/r1/private/position.md");
    fs.writeFileSync(report, "## Recommendation\nCount\n## Evidence\nSmoke test\n## Counterexample\nEmoji\n## Reopen\nOther languages");
    board(cfg.roots.ada, "seal", "position", report);
    for (const cwd of seats) catchup(cwd);
    const facts = () => JSON.parse(ok(huddle(dir, ["status", "--json"])).stdout);
    const cursors = () => seats.map((cwd) => fs.readFileSync(path.join(cwd, ".board/council/r1", cwd === dir ? "facilitator.json" : path.basename(cwd) + ".json"), "utf8"));
    const before = { facts: facts(), cursors: cursors(), receipt: fs.readFileSync(path.join(cfg.roots.ada, ".board/council/r1/private/position.sealed.md"), "utf8") };
    assert.deepEqual(before.facts.submitted, { ada: true, bo: false });

    // The bare command, online: status, and nothing written, however often it runs.
    const still = listing(dir).filter((line) => !line.startsWith(".board/board.db") && !/serve\.log/.test(line));
    const bare = ok(huddle(dir, []));
    assert.match(bare.stdout, /^Council r1 · position · Board online\n/);
    const stable = (text) => text.replace(/until .*\n/, "").replace(/Snapshot · .*? · /, "Snapshot · ");
    assert.equal(stable(ok(huddle(dir, [])).stdout), stable(bare.stdout));
    assert.deepEqual(listing(dir).filter((line) => !line.startsWith(".board/board.db") && !/serve\.log/.test(line)), still);

    // The computer restarts: the Board is gone.
    stop(pj.boardPid);
    await down(pj.url);
    const offline = ok(huddle(dir, ["status"])).stdout;
    assert.match(offline, /^Council r1 · position · Board offline \(showing saved records\)\n/);
    assert.match(offline, new RegExp(`Next: start the Board again: run \\.board/board resume in ${dir}`));
    assert.match(offline, /ada joined · bo joined/);
    assert.equal(facts().submitted, null, "what only the Board knows is not guessed");
    const unreachable = launcher(cfg.roots.ada, ["read"]);
    assert.equal(unreachable.status, 1);
    assert.ok(unreachable.stderr.includes(pj.url + " is not answering."));
    assert.match(unreachable.stderr, /loopback access/);
    assert.ok(unreachable.stderr.includes("start it again with .board/board resume in " + dir));
    assert.match(launcher(cfg.roots.ada, ["resume"]).stderr, new RegExp(`Resume the project from its primary checkout: run \\.board/board resume in ${dir}`));

    // Resume from the project's own launcher: no package needed.
    const resumed = ok(launcher(dir, ["resume"]));
    assert.match(resumed.stdout, new RegExp(`^Board started again on ${pj.inspector}\\n\\nCouncil r1 resumed · reopen any agent session that was closed\\n`));
    assert.match(resumed.stdout, /ada\s+.*worktree\/My Notes\/ada\n/);
    const back = facts();
    assert.equal(back.phase, "position");
    assert.deepEqual(back.submitted, { ada: true, bo: false });
    assert.equal(back.due, before.facts.due, "the stage clock did not restart");
    assert.deepEqual(cursors(), before.cursors, "saved positions are byte-for-byte the same");
    assert.equal(fs.readFileSync(path.join(cfg.roots.ada, ".board/council/r1/private/position.sealed.md"), "utf8"), before.receipt);
    runVbJson(["post", cfg.talk, "Back after the restart", "--no-sync"], { url: pj.url });
    for (const cwd of seats) assert.deepEqual(catchup(cwd), ["Back after the restart"], "nothing old is delivered again");

    // While this project's Board is down, another project takes its port.
    stop(project(dir).boardPid);
    await down(pj.url);
    const other = folder();
    ok(huddle(other, ["--swarm", "--agents", "ada,bo", "--port", String(port), "--confirm"]));
    const theirs = () => JSON.stringify(runVbJson(["read", "swarm/r1/talk", "--limit", "50"], { url: pj.url }).threads);
    const untouched = theirs();
    const view = ok(huddle(dir, ["status"])).stdout;
    assert.match(view, /^Council r1 · position · Board not running; its port is held by another project's Board \(showing saved records\)\n/);
    const refused = launcher(cfg.roots.ada, ["post", "hello from the wrong project"]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /A Board answers at .* but Huddle cannot tell that it is this project's, so nothing was sent to it\. Run \.board\/board resume in /);
    const blocked = launcher(dir, ["resume"]);
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, new RegExp(`Port ${port}, which this project's Board uses, is now held by a Board that belongs to another project\\. Nothing was posted to it\\.\\n` +
      `Stop that program, or move this project's Board: run \\.board/board resume --port \\d+ in ${dir}\\. Nothing was changed\\.`));
    const round2 = launcher(dir, ["new", "--swarm", "--confirm"]);
    assert.equal(round2.status, 1);
    assert.match(round2.stderr, /is now held by a Board that belongs to another project/);
    assert.equal(project(dir).current, "r1");
    assert.equal(theirs(), untouched, "the other project's Board received nothing");

    // Moving to the suggested port brings every seat along, pinned launchers included.
    const free = /resume --port (\d+)/.exec(blocked.stderr)[1];
    const failed = huddle(dir, ["resume", "--port", free], { env: { ...process.env, VB_BIN: "/usr/bin/false" } });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /The Board could not start/);
    assert.equal(project(dir).port, port, "a failed move leaves the project on its saved port");
    // A record that is read-only is replaced, not edited in place.
    fs.chmodSync(path.join(dir, ".board", "serve.pid"), 0o400);
    const moved = ok(launcher(dir, ["resume", "--port", free]));
    assert.match(moved.stdout, new RegExp(`^Board moved from port ${port} to ${free}\\. Every round and launcher follows\\.\\nBoard started again on http://127\\.0\\.0\\.1:${free}/\\n`));
    assert.equal(board(cfg.roots.ada, "check").url, `http://127.0.0.1:${free}/api/board`);
    assert.equal(JSON.parse(ok(launcher(cfg.roots.bo, ["check"], ".board/council/r1/board")).stdout).url, `http://127.0.0.1:${free}/api/board`);
    assert.deepEqual(facts().submitted, { ada: true, bo: false });
    assert.match(launcher(dir, ["resume", "--port", String(port)]).stderr, new RegExp(`This project's Board is running on port ${free} \\(process \\d+\\)\\. Stop it before moving it`));
    assert.match(launcher(dir, ["resume", "--port", "80"]).stderr, /--port takes a number from 1024 to 65535/);

    // A Board for this project that someone started by hand is still recognized, by the project's own welcome post.
    const mine = project(dir);
    stop(mine.boardPid);
    await down(mine.url);
    const { cmd, prefixArgs } = resolveVbCommand();
    const manual = spawn(cmd, [...prefixArgs, "serve", "--port", free, "--no-open", "--dir", path.join(dir, ".board")], { cwd: ws.dir(), detached: true, stdio: "ignore" });
    manual.unref();
    extra.push(manual.pid);
    for (let i = 0; i < 100 && !(await probeBoardHealth(mine.url, 300)); i += 1) await sleep(100);
    assert.match(ok(huddle(dir, ["status"])).stdout, /^Council r1 · position · Board online\n/);
    assert.equal(board(cfg.roots.ada, "check").seat, "ada");
    assert.match(ok(launcher(dir, ["resume"])).stdout, /^Board is already running on /);
    const duplicate = launcher(dir, ["resume", "--port", String(await freePort())]);
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, new RegExp(`This project's Board is running on port ${free}\\. Stop it before moving it`));
    assert.equal(project(dir).port, Number(free), "a manually started Board also prevents a second server");
  });

  it("repairs what has gone missing piece by piece, and says what it could not", async () => {
    const dir = folder();
    ok(huddle(dir, ["--council", "--agents", "ada,bo", "--objective", QUESTION, "--port", String(await freePort()), "--confirm"]));
    const cfg = round(dir, "council", "r1");
    const { ada, bo } = cfg.roots;
    const facts = () => JSON.parse(ok(huddle(dir, ["status", "--json"])).stdout);
    // ada has joined and submitted, so there is something to lose.
    board(ada, "check");
    board(dir, "advance", "position", "Start", "--allow-missing");
    const report = path.join(ada, ".board/council/r1/private/position.md");
    fs.writeFileSync(report, "## Recommendation\nCount\n## Evidence\nSmoke test\n## Counterexample\nEmoji\n## Reopen\nOther languages");
    board(ada, "seal", "position", report);
    const kept = () => {
      const now = facts();
      assert.deepEqual([now.round, now.phase, now.submitted.ada, Boolean(now.seats.find((seat) => seat.name === "ada").joinedAt)], ["r1", "position", true, true]);
    };
    kept();

    // One seat's pinned launcher is gone: its command says so, resume puts it back, and only reports success once that seat answers.
    const pinned = path.join(ada, ".board/council/r1/board.mjs");
    fs.renameSync(pinned, pinned + ".aside");
    const broken = launcher(ada, ["check"]);
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, new RegExp(`This folder's session launcher is missing: ${quoted(pinned)}\\. Run \\.board/board resume in ${quoted(dir)}\\.`));
    const first = ok(launcher(dir, ["resume"])).stdout;
    assert.match(first, new RegExp(`^Restored ${quoted(path.join(ada, ".board/council/r1/board"))}\\nBoard is already running on `));
    assert.equal(board(ada, "check").seat, "ada");
    // The checkout's own launcher and context come back the same way.
    for (const name of ["board", "board.mjs", "context.json"]) fs.rmSync(path.join(bo, ".board", name));
    const second = ok(launcher(dir, ["resume"])).stdout;
    for (const name of ["board", "board.mjs", "context.json"]) assert.match(second, new RegExp(`Restored ${quoted(path.join(bo, ".board", name))}\\n`));
    const joined = board(bo, "check");
    assert.deepEqual([joined.seat, joined.round], ["bo", "r1"]);
    assert.doesNotMatch(ok(launcher(dir, ["resume"])).stdout, /Restored/, "a whole project has nothing put back");

    // One file of the staged kit is gone. The launcher names the version; that version restores the kit and keeps what was there.
    const runtime = cfg.runtime;
    assert.equal(runtimeFault(runtime), null);
    fs.rmSync(path.join(runtime, "bin", "session.mjs"));
    assert.equal(runtimeFault(runtime), "bin/session.mjs is missing");
    const lost = launcher(dir, ["status"]);
    assert.equal(lost.status, 1);
    assert.match(lost.stderr, new RegExp("Huddle's runtime is missing: .*session\\.mjs\\nRun `npx @latentsignal/huddle@" + V + " resume`"));
    const third = ok(huddle(dir, ["resume"])).stdout;
    const aside = new RegExp(`^Restored Huddle ${V} to ${quoted(runtime)} \\(bin/session\\.mjs is missing; the copy that was there is kept as (${quoted(runtime)}\\.damaged-\\d{14})\\)\\n`).exec(third);
    assert.ok(aside, third);
    assert.ok(fs.existsSync(path.join(aside[1], "bin", "council.mjs")) && !fs.existsSync(path.join(aside[1], "bin", "session.mjs")), "the damaged copy is moved aside whole");
    assert.equal(runtimeFault(runtime), null);
    assert.equal(board(ada, "check").seat, "ada");

    // Its bundled Board is gone. The project's own launcher runs from that copy and cannot repair it, and says what will.
    fs.rmSync(path.join(runtime, "node_modules"), { recursive: true });
    const stuck = launcher(dir, ["resume"]);
    assert.equal(stuck.status, 1);
    assert.match(stuck.stderr, new RegExp(`Council r1 runs on Huddle ${V} in ${quoted(runtime)}, and its bundled Board is missing\\. This command is running from that copy, so it cannot repair it\\. ` +
      `Run npx @latentsignal/huddle@${V} resume in ${quoted(dir)} to restore it\\. Nothing was changed\\.`));
    assert.match(ok(huddle(dir, ["resume"])).stdout, new RegExp(`^Restored Huddle ${V} to ${quoted(runtime)} \\(its bundled Board is missing; `));

    // A folder that is gone is not invented again. Resume still brings the Board back and names what needs the user.
    fs.rmSync(bo, { recursive: true });
    const partial = launcher(dir, ["resume"]);
    assert.equal(partial.status, 1);
    assert.match(partial.stdout, /Council r1 resumed · see what still needs attention below/);
    assert.match(partial.stderr, new RegExp(`The Board is running, and one thing still needs attention:\\n  The folder of bo is missing: ${quoted(bo)}\\. Put the worktree back`));
    assert.ok(!fs.existsSync(bo));
    kept();
  });

  it("never restores a current or earlier seat into another repository or through a link", async () => {
    const dir = folder();
    ok(huddle(dir, ["--swarm", "--agents", "boss,ada,bo", "--port", String(await freePort()), "--confirm"]));
    const { ada, bo, boss } = round(dir, "swarm", "r1").roots;
    ok(huddle(dir, ["new", "--council", "--agents", "boss,ada,cy", "--objective", QUESTION, "--confirm"]));
    const { cy } = round(dir, "council", "r2").roots;

    // Git knows about the move of the retired seat, but the current seat still has a stale registration.
    git(dir, "worktree", "move", bo, bo + "-moved");
    fs.renameSync(ada, ada + "-moved");
    for (const root of [bo, ada]) {
      fs.mkdirSync(root);
      git(root, "init", "-b", "unrelated");
    }
    const pinned = path.join(boss, ".board/council/r2");
    fs.renameSync(pinned, pinned + "-saved");
    const outside = ws.dir();
    fs.symlinkSync(outside, pinned);
    fs.writeFileSync(path.join(cy, ".board/board"), "#!/bin/sh\ntouch called\n");

    const res = launcher(dir, ["resume"]);
    assert.equal(res.status, 1, res.stdout);
    for (const root of [bo, ada]) {
      assert.match(res.stderr, new RegExp(quoted(root) + ".*worktree"));
      assert.ok(!fs.existsSync(path.join(root, ".board")));
    }
    assert.match(res.stderr, /is a symbolic link/);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.match(res.stderr, /was not written by Huddle/);
    assert.ok(!fs.existsSync(path.join(cy, "called")), "verification must not execute a replacement launcher");
  });

  it("recognizes its own Board where processes cannot be listed, and still refuses another project's", async () => {
    // A ps that answers nothing, ahead of the real one: what a sandbox or a minimal image gives. /proc, where there is one, still answers.
    const bin = ws.dir("huddle-nops-");
    fs.writeFileSync(path.join(bin, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH };
    const dir = folder();
    const port = await freePort();
    const setup = huddle(dir, ["--swarm", "--agents", "boss,ada", "--port", String(port), "--confirm"], { env });
    assert.equal(setup.status, 0, setup.stderr);
    assert.match(setup.stdout, /^Swarm r1 ready/);
    const cfg = round(dir, "swarm", "r1");
    const run = (cwd, args) => spawnSync(path.join(cwd, ".board", "board"), args, { cwd, encoding: "utf8", env });
    assert.equal(JSON.parse(ok(run(cfg.roots.ada, ["check"])).stdout).seat, "ada");
    assert.equal(ok(run(cfg.roots.boss, ["post", "Plan: parser first"])).status, 0);
    assert.match(ok(run(dir, ["status"])).stdout, /^Swarm r1 · no tasks yet · Board online\n/);
    assert.match(ok(run(dir, ["resume"])).stdout, /^Board is already running on /);
    const alternate = await freePort();
    const duplicate = run(dir, ["resume", "--port", String(alternate)]);
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, new RegExp(`This project's Board is running on port ${port}`));
    assert.equal(project(dir).port, port);
    assert.equal(await probeBoardHealth(`http://127.0.0.1:${alternate}/api/board`), null);
    assert.match(ok(huddle(dir, ["new", "--council", "--objective", QUESTION, "--confirm"], { env })).stdout, /^Council r2 ready/);

    // Another project asking for the same port is still told it is not its Board, before anything is written or sent.
    const other = folder();
    const before = listing(path.dirname(other));
    const taken = huddle(other, ["--swarm", "--agents", "boss,ada", "--port", String(port), "--confirm"], { env });
    assert.equal(taken.status, 1);
    assert.match(taken.stderr, new RegExp(`Port ${port} is held by a Board that belongs to another project\\. Nothing was posted to it\\.`));
    assert.deepEqual(listing(path.dirname(other)), before);
    // A Board that an earlier run of this project recorded, and that cannot be looked at, is named with what to do.
    assert.match(portConflict(4100, { state: "foreign", unseen: 4242 }),
      /Huddle cannot tell is this project's: this system does not let it look at process 4242, which an earlier run recorded\. Nothing was posted to it\. If that process is this project's Board, stop it \(kill 4242\)/);
  });

  it("checks Board health on fresh connections across synchronous setup steps", async (t) => {
    const sockets = new Set();
    const server = createServer((request, response) => {
      sockets.add(request.socket);
      response.end(JSON.stringify({ version: "local" }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const url = `http://127.0.0.1:${server.address().port}/api/board`;
    for (let i = 0; i < 3; i++) {
      assert.equal((await probeBoardHealth(url))?.version, "local");
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(sockets.size, 3, "a pooled socket may have expired while Git was running");
  });

  it("stops a Board it started when the process cannot be recorded", async () => {
    const dir = folder();
    // Something that cannot be replaced sits where the record goes.
    fs.mkdirSync(path.join(dir, ".board", "serve.pid", "kept"), { recursive: true });
    const port = await freePort();
    await assert.rejects(ensureBoard(dir, port), /serve\.pid/);
    await down(`http://127.0.0.1:${port}/api/board`);
    assert.deepEqual(fs.readdirSync(path.join(dir, ".board")).filter((name) => name.startsWith("serve.pid")), ["serve.pid"]);
  });

  it("reads a process's command line from /proc where there is one, and from ps otherwise", () => {
    // Linux images without procps, or with BusyBox ps, still have /proc; fields there are separated by NUL.
    const proc = ws.dir("huddle-proc-");
    fs.mkdirSync(path.join(proc, "4242"));
    fs.writeFileSync(path.join(proc, "4242", "cmdline"), ["node", "/kit/cli.mjs", "serve", "--port", "4100", "--dir", "/tmp/My Notes/.board", "--no-open", ""].join("\0"));
    const line = commandLine(4242, proc);
    assert.equal(line, "node /kit/cli.mjs serve --port 4100 --dir /tmp/My Notes/.board --no-open");
    assert.ok(line.includes(" serve ") && line.includes("--dir /tmp/My Notes/.board") && /--port (\d+)/.exec(line)[1] === "4100");
    // No such entry: ps answers for a live process, and a dead one has no command line.
    assert.match(commandLine(process.pid, proc), /node/);
    assert.equal(commandLine(2 ** 22 + 7, proc), "");
  });

  it("opens another round on the project's own copy of the kit, and keeps every earlier round on the kit that opened it", async () => {
    // A package directory that can disappear, as a package-manager cache does.
    const copyKit = (change) => {
      const kit = path.join(ws.dir("huddle-kit-"), "huddle");
      for (const rel of kitFiles()) {
        fs.mkdirSync(path.dirname(path.join(kit, rel)), { recursive: true });
        fs.copyFileSync(path.join(KIT, rel), path.join(kit, rel));
      }
      fs.cpSync(path.join(KIT, "node_modules"), path.join(kit, "node_modules"), { recursive: true, verbatimSymlinks: true });
      if (change) fs.appendFileSync(path.join(kit, "lib", "names.mjs"), "\n// " + change + "\n");
      return kit;
    };
    const run = (kit, cwd, args) => spawnSync(process.execPath, [path.join(kit, "bin", "huddle.mjs"), ...args], { cwd, encoding: "utf8" });

    const dir = folder();
    fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
    git(dir, "init", "-b", "main");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "start");
    const first = copyKit();
    ok(run(first, dir, ["--council", "--agents", "ada,bo,cy", "--objective", QUESTION, "--port", String(await freePort()), "--confirm"]));
    const r1 = round(dir, "council", "r1");
    const runtimes = path.join(dir, ".board", "runtime");
    assert.deepEqual(fs.readdirSync(runtimes), [pkg.version]);
    const firstDigest = treeDigest(r1.runtime);
    // The record of when a copy was made is the one file a restored kit does not share with the original.
    const firstFiles = treeDigest(r1.runtime, { skip: [".huddle-runtime.json"] });

    // The package goes away and the computer restarts.
    fs.rmSync(path.dirname(first), { recursive: true });
    stop(project(dir).boardPid);
    await down(project(dir).url);
    assert.match(ok(launcher(dir, ["resume"])).stdout, /^Board started again on /);

    // Work happened since the round opened. Each worktree stands differently against the new baseline.
    fs.writeFileSync(path.join(dir, "notes.md"), "decided\n");
    git(dir, "add", "notes.md");
    git(dir, "commit", "-m", "record the decision");
    const baseline = git(dir, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(r1.roots.bo, "scratch.txt"), "wip\n");
    fs.writeFileSync(path.join(r1.roots.cy, "idea.txt"), "idea\n");
    git(r1.roots.cy, "add", "-A");
    git(r1.roots.cy, "commit", "-m", "an idea");
    const heads = () => Object.fromEntries(["ada", "bo", "cy"].map((seat) => [seat, git(r1.roots[seat], "rev-parse", "HEAD")]));
    const start = heads();

    // The preview says what happens to each worktree, and changes nothing.
    const args = ["new", "--swarm", "--agents", "ada,bo,cy,dee", "--objective", "Build the sync engine"];
    const saved = fs.readFileSync(path.join(dir, ".board", "project.json"), "utf8");
    const preview = ok(launcher(dir, args)).stdout;
    const wt = (seat) => path.join(path.dirname(r1.roots.ada), seat).replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(preview, /^Swarm r2 · .*My Notes\n\nCouncil r1 is at the kickoff stage and is not closed\. It stays open, and its participants reach it with \.board\/council\/r1\/board in their folders\.\n/);
    assert.match(preview, /In the project folder and each worktree below, \.board\/board switches to r2\./);
    assert.match(preview, new RegExp(`No commit is made\\. The round's baseline is main @ ${baseline.slice(0, 10)}, where this folder is now\\.`));
    assert.match(preview, new RegExp("Leave worktree " + wt("ada") + " .*for open round r1"));
    assert.match(preview, new RegExp(`Leave worktree ${wt("bo")} \\(branch my-notes-bo\\) as it is, at ${start.bo.slice(0, 10)}: it has uncommitted changes`));
    assert.match(preview, new RegExp(`Leave worktree ${wt("cy")} \\(branch my-notes-cy\\) as it is, at ${start.cy.slice(0, 10)}: 1 commit on it is not in the baseline\\. ` +
      `To start the round from that work, cancel, merge my-notes-cy into main, and run this again\\.`));
    assert.match(preview, new RegExp(`Create branch my-notes-dee and worktree ${wt("dee")}`));
    assert.match(preview, /Keep using this project's Board at /);
    assert.match(preview, /Lead: ada · Workers: bo, cy, dee/);
    assert.match(preview, /Nothing was changed\. Run the same command with --confirm to open this round\.\n$/);
    assert.equal(fs.readFileSync(path.join(dir, ".board", "project.json"), "utf8"), saved);
    assert.deepEqual(heads(), start);
    assert.ok(!fs.existsSync(path.join(dir, ".board", "swarm")) && !fs.existsSync(path.join(path.dirname(r1.roots.ada), "dee")));

    // In a terminal the same round is offered with the current choices filled in, and Cancel leaves it alone.
    const io = { input: new PassThrough(), output: new PassThrough(), plain: true };
    let shown = "";
    io.output.on("data", (chunk) => { shown += chunk; });
    const asked = interactive(locate(dir), io, { fresh: true });
    const answer = async (expect, text) => {
      for (let i = 0; i < 200 && !shown.includes(expect); i += 1) await sleep(25);
      assert.ok(shown.includes(expect), `"${expect}" did not appear in:\n${shown}`);
      shown = shown.slice(shown.indexOf(expect) + expect.length);
      if (text) io.input.write(text);
    };
    await answer("Another round in My Notes. Current round · r1.");
    await answer("Enter a number [1]: ", "2\n");
    await answer("What should the team build?", "Build the sync engine\n");
    await answer("Choose your team", "\n");
    // The lead is suggested and shown, not asked.
    await answer("Leave worktree");
    await answer("Lead: ada · Workers: bo, cy");
    await answer("Open this round?", "\n");
    assert.equal(await asked, null);
    assert.equal(fs.readFileSync(path.join(dir, ".board", "project.json"), "utf8"), saved);

    // Opening it: from the checkout's own launcher, with no package anywhere.
    const opened = ok(launcher(dir, [...args, "--confirm"]));
    assert.match(opened.stdout, /^Swarm r2 ready · waiting for participants\n/);
    assert.match(opened.stderr, new RegExp("Worktree " + wt("ada") + " left as it is .*open round r1"));
    assert.match(opened.stderr, new RegExp(`Worktree ${wt("bo")} left as it is at ${start.bo.slice(0, 10)}: it has uncommitted changes`));
    assert.match(opened.stderr, new RegExp(`Worktree ${wt("cy")} left as it is at ${start.cy.slice(0, 10)}: 1 commit on it is not in the baseline`));
    assert.deepEqual(heads(), start, "an open Council still owns all three Git checkouts");
    assert.equal(fs.readFileSync(path.join(r1.roots.bo, "scratch.txt"), "utf8"), "wip\n");
    const r2 = round(dir, "swarm", "r2");
    assert.equal(r2.baseline, baseline);
    assert.equal(r2.runtime, r1.runtime, "the staged kit serves the new round");
    assert.deepEqual(fs.readdirSync(runtimes), [pkg.version]);
    assert.match(fs.readFileSync(path.join(r2.roots.dee, ".board/swarm/r2/prompt.md"), "utf8"), /post --question 'text'/, "prompts come from the staged kit");
    assert.deepEqual([board(r2.roots.ada, "check").role, board(r2.roots.dee, "check").role, board(dir, "check").role], ["lead", "worker", "observer"]);
    // The first round is still there, for the same seats, through its own launcher.
    const pinned = (cwd, id = "council/r1") => JSON.parse(ok(launcher(cwd, ["check"], `.board/${id}/board`)).stdout);
    const original = pinned(r1.roots.ada);
    assert.deepEqual([original.round, original.seat, pinned(dir).seat], ["r1", "ada", "facilitator"]);
    const status = ok(launcher(dir, ["status"])).stdout;
    assert.match(status, /^Swarm r2 · no tasks yet · Board online\n/);
    assert.match(status, /Earlier rounds: Council r1\n/);

    // A newer copy of the kit opens the next round. It is staged beside the first, which is not touched.
    const second = copyKit("a later release");
    // The first attempt is cut short after the kit is staged. The same command then finishes the same round.
    const r3args = ["new", "--council", "--agents", "ada,bo", "--objective", "Was it worth it?", "--confirm"];
    const cut = spawnSync(process.execPath, [path.join(second, "bin", "huddle.mjs"), ...r3args], { cwd: dir, encoding: "utf8", env: { ...process.env, VB_BIN: "/usr/bin/false" } });
    assert.equal(cut.status, 1);
    assert.match(cut.stderr, /Setup stopped: [\s\S]*Finished before that: [\s\S]*run the same command again\. It continues from here\./);
    assert.equal(project(dir).current, "r2", "the project stays on its round until the next one is verified");
    assert.match(ok(launcher(dir, ["status"])).stdout, /^Swarm r2 · /);
    const third = ok(run(second, dir, r3args));
    assert.match(third.stdout, /^Council r3 ready/);
    assert.deepEqual(Object.keys(project(dir).rounds), ["r1", "r2", "r3"]);
    assert.deepEqual(fs.readdirSync(path.join(dir, ".board", "council")), ["r1", "r3"]);
    const r3 = round(dir, "council", "r3");
    assert.notEqual(r3.runtime, r1.runtime);
    assert.deepEqual(fs.readdirSync(runtimes).sort(), [pkg.version, path.basename(r3.runtime)].sort());
    assert.equal(treeDigest(r1.runtime), firstDigest, "the first kit is byte-for-byte unchanged");
    assert.match(fs.readFileSync(path.join(r3.runtime, "lib", "names.mjs"), "utf8"), /a later release/);
    assert.equal(round(dir, "council", "r1").runtime, r1.runtime);
    assert.match(fs.readFileSync(path.join(r1.roots.ada, ".board/council/r1/board.mjs"), "utf8"), new RegExp(r1.runtime.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(fs.readFileSync(path.join(r1.roots.ada, ".board/council/r3/board.mjs"), "utf8"), new RegExp(path.basename(r3.runtime)));
    assert.deepEqual([board(r1.roots.ada, "check").round, pinned(r1.roots.ada).round, pinned(r1.roots.ada, "swarm/r2").round], ["r3", "r1", "r2"]);
    assert.deepEqual(Object.fromEntries(Object.entries(project(dir).rounds).map(([id, entry]) => [id, entry.runtime])),
      { r1: r1.runtime, r2: r1.runtime, r3: r3.runtime });

    // A kit that has gone missing is named with its version, and only that same kit restores it.
    fs.rmSync(r3.runtime, { recursive: true });
    const lost = launcher(dir, ["status"]);
    assert.equal(lost.status, 1);
    assert.equal(lost.stdout, "");
    assert.match(lost.stderr, new RegExp("Huddle's runtime is missing: .*\\nRun `npx @latentsignal/huddle@" + V + " resume` in " + dir + " to restore it\\."));
    const wrong = huddle(dir, ["resume"]);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, new RegExp(`Council r3 runs on Huddle ${V} in ${quoted(r3.runtime)}, and it is missing\\. This copy of Huddle ${V} has different files, so it was not used in its place\\. ` +
      `Run npx @latentsignal/huddle@${V} resume in .* Nothing was changed\\.`));
    assert.ok(!fs.existsSync(r3.runtime));
    assert.match(ok(run(second, dir, ["resume"])).stdout, new RegExp(`^Restored Huddle ${V} to ${quoted(r3.runtime)}\\nBoard is already running on `));
    assert.equal(board(r1.roots.ada, "check").round, "r3");
    // An earlier round's kit is reported while the current round carries on, and restored by its own version.
    fs.rmSync(r1.runtime, { recursive: true });
    const partly = ok(launcher(dir, ["resume"]));
    assert.match(partly.stdout, new RegExp(`^Council r1 runs on Huddle ${V} in ${quoted(r1.runtime)}, and it is missing\\. .*\\nSwarm r2 runs on Huddle ${V} in ${quoted(r1.runtime)}, and it is missing\\. `));
    assert.match(ok(huddle(dir, ["resume"])).stdout, new RegExp(`^Restored Huddle ${V} to ${quoted(r1.runtime)}\\n`));
    assert.equal(treeDigest(r1.runtime, { skip: [".huddle-runtime.json"] }), firstFiles, "the restored kit has the files the round opened with");
    assert.equal(pinned(r1.roots.ada).round, "r1");
  });
});
