import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { ensureBoard } from "../lib/board-server.mjs";
import { newProject, writeProject } from "../lib/project.mjs";
import { runVb, runVbJson } from "../lib/vb.mjs";
import { KIT, freePort, workspace } from "./helpers.mjs";

const WATCH_BIN = path.join(KIT, "bin", "board-watch.mjs");

function runWatchAsync(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WATCH_BIN, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("Board watcher", () => {
  const ws = workspace();
  const tempDir = ws.dir();
  const stateDir = path.join(tempDir, ".board", "state");
  let boardUrl;
  let threadId;

  before(async () => {
    const port = await freePort();
    writeProject(newProject({ primary: tempDir, port }));
    boardUrl = (await ensureBoard(tempDir, port)).url;
    const posted = runVbJson(["post", "work/decisions", "Root decisions thread"], {
      cwd: tempDir,
      url: boardUrl,
      profile: "gemini-lead",
    });
    threadId = String(posted.message?.id ?? posted.id);
  });

  after(() => ws.cleanup());

  it("exits 2 (rearm) on quiet chunk in --mode chunk, ignores self-messages, and wakes on external reply", async () => {
    // Post a self-authored message as claude — claude's watcher must ignore it and exit 2 on quiet chunk
    runVb(["reply", threadId, "Self note from claude"], {
      cwd: tempDir,
      url: boardUrl,
      profile: "claude",
    });

    const chunkRes = await runWatchAsync(
      [
        "wait",
        "--mode",
        "chunk",
        "--chunk",
        "1s",
        "--url",
        boardUrl,
        "--as",
        "claude",
        "--state-dir",
        stateDir,
        "--re",
        threadId,
      ],
      tempDir
    );
    assert.equal(chunkRes.code, 2, `Expected exit 2 (rearm), got ${chunkRes.code}: ${chunkRes.stderr}`);
    const rearmPayload = JSON.parse(chunkRes.stdout);
    assert.equal(rearmPayload.status, "rearm");

    // Now post an external message from gemini-lead — claude's watcher must immediately catch up and exit 0
    runVb(["reply", threadId, "Lead ruling: adopt pure-Rust C-ABI"], {
      cwd: tempDir,
      url: boardUrl,
      profile: "gemini-lead",
    });

    const wakeRes = await runWatchAsync(
      [
        "wait",
        "--mode",
        "chunk",
        "--chunk",
        "5s",
        "--url",
        boardUrl,
        "--as",
        "claude",
        "--state-dir",
        stateDir,
        "--re",
        threadId,
      ],
      tempDir
    );
    assert.equal(wakeRes.code, 0, wakeRes.stderr);
    const eventPayload = JSON.parse(wakeRes.stdout);
    assert.equal(eventPayload.status, "event");
    assert.equal(eventPayload.events.length, 1);
    assert.match(eventPayload.events[0].text, /pure-Rust C-ABI/);
  });

  it("discards both the response and cursor if the round closes during a read", () => {
    const cwd = ws.dir();
    const vb = path.join(cwd, "closing-board");
    fs.writeFileSync(vb, `#!/bin/sh
echo '{"round":"r1","by":"r2"}' > ended.json
echo '{"cursor":"2","threads":[{"message":{"id":"2","text":"Welcome to r2"}}]}'
`, { mode: 0o700 });
    const before = JSON.stringify({ cursors: { "channel:work/talk": "1" } });
    fs.writeFileSync(path.join(cwd, "cursor.json"), before);
    const res = spawnSync(process.execPath, [WATCH_BIN, "wait", "--once", "--as", "maker", "--url", boardUrl,
      "--channel", "work/talk", "--stop-file", "ended.json", "--state-file", "cursor.json"],
      { cwd, encoding: "utf8", env: { ...process.env, VB_BIN: vb } });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), { status: "closed", round: "r1", next: "r2" });
    assert.equal(fs.readFileSync(path.join(cwd, "cursor.json"), "utf8"), before);
  });

  it("auto-rearms seamlessly across multiple quiet chunks in --mode loop until an external reply arrives", async () => {
    // Seed codex cursor past messages from test 1 so codex genuinely blocks across >2 quiet 1s chunks
    const existing = runVbJson(["read", threadId], { cwd: tempDir, url: boardUrl, profile: "codex" });
    const latestId = String(existing.replies.at(-1)?.id ?? threadId);

    // Start loop watcher with 1s chunks and 15s max-wait; post reply after 2.3s (spanning >2 chunk boundaries!)
    const started = Date.now();
    const watchPromise = runWatchAsync(
      [
        "wait",
        "--mode",
        "loop",
        "--chunk",
        "1s",
        "--max-wait",
        "15s",
        "--after",
        latestId,
        "--url",
        boardUrl,
        "--as",
        "codex",
        "--state-dir",
        stateDir,
        "--re",
        threadId,
      ],
      tempDir
    );

    await new Promise((r) => setTimeout(r, 2300));
    runVb(["reply", threadId, "Late ruling arriving past multiple chunks"], {
      cwd: tempDir,
      url: boardUrl,
      profile: "gemini-lead",
    });

    const res = await watchPromise;
    assert.equal(res.code, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.status, "event");
    assert.ok(Date.now() - started >= 2000, "Watcher should have waited past 2+ quiet 1s chunks");
    assert.ok(data.events.some((e) => e.text.includes("Late ruling arriving past multiple chunks")));
  });

  it("wakes a worker immediately when a --needs dependency completes in another channel and unblocks its queue task", async () => {
    // Create task T1 in work/codex and dependent task T2 in work/claude (--needs T1)
    const t1 = runVbJson(["tasks", "create", "work/codex", "Build engine"], {
      cwd: tempDir,
      url: boardUrl,
      profile: "gemini-lead",
    });
    const t1Id = String(t1.task?.id ?? t1.id);

    const t2 = runVbJson(["tasks", "create", "work/claude", "Review engine", "--needs", t1Id], {
      cwd: tempDir,
      url: boardUrl,
      profile: "gemini-lead",
    });
    const t2Id = String(t2.task?.id ?? t2.id);

    // Start claude watching work/claude while T2 is still `waiting`
    const watchPromise = runWatchAsync(
      [
        "wait",
        "--mode",
        "loop",
        "--chunk",
        "5s",
        "--poll-interval",
        "150ms",
        "--max-wait",
        "15s",
        "--url",
        boardUrl,
        "--as",
        "claude",
        "--state-dir",
        stateDir,
        "--queue",
        "work/claude",
      ],
      tempDir
    );

    // Completing the first task unblocks the second.
    await new Promise((r) => setTimeout(r, 400));
    runVb(["tasks", "claim", t1Id], { cwd: tempDir, url: boardUrl, profile: "codex" });

    runVb(["tasks", "complete", t1Id, "Engine done"], { cwd: tempDir, url: boardUrl, profile: "codex" });

    const res = await watchPromise;
    assert.equal(res.code, 0, res.stderr);
    const data = JSON.parse(res.stdout);
    assert.equal(data.status, "event");
    assert.ok(data.readyTasks.some((t) => t.id === t2Id), `Expected ready task #${t2Id}, got ${JSON.stringify(data.readyTasks)}`);
  });

  it("performs incremental --after thread reads and auto-recovers when persisted cursors are stale from a wiped board", async () => {
    // 1. Fresh thread with two sequential replies to verify incremental --after catch-up
    const root = runVbJson(["post", "work/decisions", "Incremental test root"], {
      cwd: tempDir,
      url: boardUrl,
      profile: "gemini-lead",
    });
    const incThreadId = String(root.message?.id ?? root.id);
    const incStateFile = path.join(stateDir, "incremental-tester.json");

    runVb(["reply", incThreadId, "First incremental update"], {
      cwd: tempDir,
      url: boardUrl,
      profile: "gemini-lead",
    });

    const first = await runWatchAsync(
      [
        "wait",
        "--mode",
        "chunk",
        "--chunk",
        "2s",
        "--url",
        boardUrl,
        "--as",
        "claude",
        "--state-file",
        incStateFile,
        "--re",
        incThreadId,
      ],
      tempDir
    );
    assert.equal(first.code, 0, first.stderr);
    const firstData = JSON.parse(first.stdout);
    assert.equal(firstData.events.length, 1);
    assert.match(firstData.events[0].text, /First incremental update/);
    const cursorAfterFirst = firstData.cursors[`re:${incThreadId}`];
    assert.equal(cursorAfterFirst, firstData.events[0].id);

    // Second reply should be fetched incrementally via `--after <cursorAfterFirst>` without re-delivering the first
    runVb(["reply", incThreadId, "Second incremental update"], {
      cwd: tempDir,
      url: boardUrl,
      profile: "gemini-lead",
    });

    const second = await runWatchAsync(
      [
        "wait",
        "--mode",
        "chunk",
        "--chunk",
        "2s",
        "--url",
        boardUrl,
        "--as",
        "claude",
        "--state-file",
        incStateFile,
        "--re",
        incThreadId,
      ],
      tempDir
    );
    assert.equal(second.code, 0, second.stderr);
    const secondData = JSON.parse(second.stdout);
    assert.equal(secondData.events.length, 1);
    assert.match(secondData.events[0].text, /Second incremental update/);

    // 2. Simulate a wiped/reset board by pre-populating stale high cursors ("999999")
    const staleStateFile = path.join(stateDir, "stale-reset-tester.json");
    fs.mkdirSync(path.dirname(staleStateFile), { recursive: true });
    fs.writeFileSync(
      staleStateFile,
      JSON.stringify(
        {
          cursors: {
            [`re:${incThreadId}`]: "999999",
            "channel:work/decisions": "999999",
            "queue:work/claude": "999999",
          },
          updatedAt: new Date().toISOString(),
        },
        null,
        2
      ) + "\n",
      "utf8"
    );

    const recovered = await runWatchAsync(
      [
        "wait",
        "--mode",
        "chunk",
        "--chunk",
        "2s",
        "--url",
        boardUrl,
        "--as",
        "claude",
        "--state-file",
        staleStateFile,
        "--re",
        incThreadId,
        "--channel",
        "work/decisions",
        "--queue",
        "work/claude",
      ],
      tempDir
    );
    assert.equal(recovered.code, 0, `Stale cursor recovery failed: ${recovered.stderr}`);
    const recoveredData = JSON.parse(recovered.stdout);
    assert.equal(recoveredData.status, "event");
    assert.ok(
      recoveredData.events.some((e) => e.text.includes("Second incremental update")),
      "Should recover replies from fresh board after clamping stale cursor 999999"
    );

    // Persisted cursors must be clamped strictly below 999999
    const saved = JSON.parse(fs.readFileSync(staleStateFile, "utf8"));
    assert.ok(Number(saved.cursors[`re:${incThreadId}`]) < 999999);
    assert.ok(Number(saved.cursors["channel:work/decisions"]) < 999999);
    if (saved.cursors["queue:work/claude"]) {
      assert.ok(Number(saved.cursors["queue:work/claude"]) < 999999);
    }
  });

  it("follows intermediate mentions, facilitator posts and replies on my roots exactly once", async () => {
    const channel = "council/test/research";
    const post = (profile, msg, target = channel) =>
      runVbJson(["post", target, msg, "--no-sync"], { cwd: tempDir, url: boardUrl, profile }).message.id;
    const other = String(post("claude", "ready"));
    post("claude", "one @codex", other);
    post("claude", "noise", other);
    post("lead", "advance");
    const mine = String(post("codex", "my note"));
    post("gemini", "question", mine);
    const args = ["wait", "--once", "--after", "0", "--url", boardUrl, "--as", "codex",
      "--state-dir", stateDir, "--channel", channel, "--leader", "lead", "--follow-replies"];
    const check = async expected => {
      const result = await runWatchAsync(args, tempDir);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).events.map(e => e.text), expected);
    };
    await check(["one @codex", "advance", "question"]);
    await check([]);
    post("lead", "late", other);
    post("claude", "later noise", other);
    await check(["late"]);
  });

  it("releases real board receipts only after all seats seal and wakes a waiting member", async () => {
    const dir = path.join(tempDir, "demo");
    const cfg = { dir, round: "test", talk: "council/test/talk", log: "council/test/log", seats: ["a","b"],
      primary: tempDir, facilitator: "moderator",
      roots: { moderator: tempDir, a: dir + "/a", b: dir + "/b" } };
    for (const root of Object.values(cfg.roots))
      fs.mkdirSync(path.join(root, ".board/council/test/private"), { recursive: true });
    fs.writeFileSync(dir + "/config.json", JSON.stringify(cfg));
    fs.writeFileSync(dir + "/phase", "position");
    const args = [path.join(KIT, "bin/council.mjs"), dir];
    const run = (...cmd) => {
      const res = spawnSync(process.execPath,[...args,...cmd],{ cwd: tempDir, encoding:"utf8" });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout.split("\n")[0]);
    };
    const id = String(run("moderator","post","Hello").message.id);
    run("a","reply",id,"Acknowledged");
    for (const seat of cfg.seats) {
      fs.writeFileSync(dir + "/draft", "## Recommendation\n" + seat + "\n## Evidence\nRun\n## Counterexample\nEdge case\n## Reopen\nNew data");
      run(seat,"seal","position",dir + "/draft");
    }
    assert.deepEqual(Object.keys(run("moderator","status").receipts).sort(), cfg.seats);
    // Receipts went to the log, not to the channel people talk in.
    assert.deepEqual(runVbJson(["read", cfg.talk], { url: boardUrl, profile: "a" }).threads.map(t => t.message.text), ["Hello"]);
    const watch = runWatchAsync(["wait","--channel",cfg.talk,"--as","a","--url",boardUrl,
      "--state-dir",cfg.roots.a + "/.board/council/test","--follow-replies","--leader","moderator",
      "--mode","chunk","--chunk","4s"],tempDir);
    run("moderator","advance","evaluation","Proceed");
    const result = await watch;
    assert.equal(result.code,0,result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).events.map(e => e.text),["evaluation · Proceed"]);
  });
});
