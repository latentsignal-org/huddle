import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { writeLauncher } from "../lib/launcher.mjs";
import { taskList } from "../lib/tasks.mjs";
import { BARE_PATH, HUDDLE, freePort, workspace } from "./helpers.mjs";

describe("the checkout launcher", () => {
  const ws = workspace();
  after(() => ws.cleanup());

  it("carries every Swarm task command with no vb or board-watch on PATH, through both entry points", async () => {
    const base = ws.dir();
    const project = path.join(base, "tasks-app");
    fs.mkdirSync(project);
    const port = await freePort();
    const args = ["--swarm", "--agents", "boss,maker", "--objective", "Exercise the launcher", "--port", String(port)];
    const shown = spawnSync(process.execPath, [HUDDLE, ...args], { cwd: project, encoding: "utf8" });
    assert.match(shown.stdout, /Runs on Node v\d+\S* at \//, "setup shows the Node in use");
    const setup = spawnSync(process.execPath, [HUDDLE, ...args, "--confirm"], { cwd: project, encoding: "utf8" });
    assert.equal(setup.status, 0, setup.stderr);
    const cfg = JSON.parse(fs.readFileSync(path.join(project, ".board", "swarm", "r1", "config.json"), "utf8"));
    const lead = cfg.roots.boss;
    const maker = cfg.roots.maker;

    // Nothing but the system directories on PATH: no vb, no board-watch, no node.
    // HOME stays: the local Board recognizes the user by a credential kept there.
    const env = { PATH: BARE_PATH, HOME: process.env.HOME };
    for (const tool of ["vb", "board-watch", "node"]) {
      assert.notEqual(spawnSync("/bin/sh", ["-c", "command -v " + tool], { env }).status, 0, tool + " is not on PATH");
    }
    const forms = {
      wrapper: (cwd, args, input) => spawnSync(path.join(cwd, ".board", "board"), args, { cwd, env, encoding: "utf8", input }),
      node: (cwd, args, input) => spawnSync(process.execPath, [path.join(".board", "board.mjs"), ...args], { cwd, env, encoding: "utf8", input }),
    };
    for (const [name, run] of Object.entries(forms)) {
      const board = (cwd, ...args) => {
        const res = run(cwd, args);
        assert.equal(res.status, 0, `${name}: board ${args.join(" ")}\n${res.stderr}`);
        return JSON.parse(res.stdout);
      };
      for (const flag of ["--help", "-h"]) {
        const help = run(lead, ["new", flag]);
        assert.equal(help.status, 0, help.stderr);
        assert.match(help.stdout, /Usage[\s\S]+huddle new/);
      }
      assert.equal(board(maker, "check").seat, "maker");
      const created = board(lead, "assign", "maker", `Build the ${name} piece`);
      const id = created.task.id;
      assert.match(id, /^\d+$/);
      const waiting = board(lead, "assign", "maker", "--needs", id, `Review the ${name} piece`);
      const reviewId = waiting.task.id;

      const ready = taskList(board(maker, "tasks", "--state", "ready"));
      assert.deepEqual(ready.map((t) => t.id), [id], "only the unblocked task is ready");
      assert.equal(ready[0].text.trim(), `Build the ${name} piece`);
      board(maker, "claim", id);
      assert.equal(board(maker, "heartbeat", id, "Halfway there").notePosted, true);
      const handoff = { task_id: id, agent: "maker", phase: "impl", commit_sha: cfg.baseline,
        branch: cfg.branches.maker, files_changed: ["piece.txt"], checks_passed: true,
        verification_commands: ["true"], metrics_summary: "1/1", summary: `Built the ${name} piece` };
      // Inline JSON, then a file, then standard input.
      const original = board(maker, "handoff", JSON.stringify(handoff));
      const file = path.join(base, `handoff-${name}.json`);
      fs.writeFileSync(file, JSON.stringify(handoff));
      assert.equal(board(maker, "handoff", file).message.id, original.message.id);
      const piped = run(maker, ["handoff", "-"], JSON.stringify(handoff));
      assert.equal(piped.status, 0, piped.stderr);
      assert.equal(JSON.parse(piped.stdout).message.id, original.message.id);
      // JSON longer than a file name may be is still JSON, not a path to look up.
      const long = JSON.stringify({ ...handoff, summary: "Verified on every supported runtime. ".repeat(12) });
      assert.ok(long.length > 400);
      const inline = run(maker, ["handoff", long]);
      assert.equal(inline.status, 0, inline.stderr);
      const invalid = run(maker, ["handoff", "{not json"]);
      assert.notEqual(invalid.status, 0);
      assert.match(invalid.stderr, /not valid JSON/);
      board(maker, "complete", id, "Done");

      // The dependent task became ready, and the handoffs reached the shared thread.
      assert.deepEqual(taskList(board(maker, "tasks", "--state", "ready")).map((t) => t.id), [reviewId]);
      board(maker, "claim", reviewId);
      board(maker, "complete", reviewId, "Reviewed");
      const thread = board(lead, "read", String(cfg.threads.handoffs));
      assert.equal(thread.replies.filter((r) => r.text.includes(`Built the ${name} piece`)).length, 1);
      board(maker, "post", `Progress from the ${name} form`);
      assert.match(JSON.stringify(board(lead, "read")), new RegExp(`Progress from the ${name} form`));
    }

    // A worker cannot assign, and unknown commands list what exists.
    const refused = forms.wrapper(maker, ["assign", "maker", "nope"]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /Only the lead assigns/);
    assert.match(forms.wrapper(maker, ["bogus"]).stderr, /Use check, status, read \[ID\], tasks/);
    // The Board CLI passthrough runs as this seat, and takes no other identity or address.
    const who = forms.wrapper(maker, ["vb", "whoami", "--json"]);
    assert.equal(who.status, 0, who.stderr);
    assert.equal(JSON.parse(who.stdout).profile, "maker");
    for (const own of [["--as", "boss"], ["--as=boss"], ["--url", "http://127.0.0.1:1/api/board"]]) {
      const other = forms.wrapper(maker, ["vb", "whoami", ...own]);
      assert.equal(other.status, 1);
      assert.match(other.stderr, new RegExp(`Leave out ${own[0].split("=")[0]}: this launcher fills in the Board address and this seat's profile\\.`));
    }

    // A catch-up through the launcher sees the lead's reply without any flags.
    const leadPost = forms.wrapper(lead, ["post", "Ruling for everyone"]);
    assert.equal(leadPost.status, 0, leadPost.stderr);
    const caught = forms.wrapper(maker, ["catchup"]);
    assert.equal(caught.status, 0, caught.stderr);
    assert.match(caught.stdout, /Ruling for everyone/);

    // Nothing generated refers to an environment file or a PATH tool.
    for (const agent of ["boss", "maker"]) {
      assert.ok(!fs.existsSync(path.join(cfg.roots[agent], ".env.board")));
      const prompt = fs.readFileSync(path.join(cfg.roots[agent], ".board", "swarm", "r1", "prompt.md"), "utf8");
      assert.doesNotMatch(prompt, /board-watch|\.env\.board|\bvb (tasks|reply|read|whoami)\b/);
      assert.match(prompt, /\.board\/swarm\/r1\/board/);
      for (const harness of [".claude/agents/board-liaison.md", ".codex/board-liaison.md"]) {
        assert.ok(!fs.existsSync(path.join(cfg.roots[agent], harness)), "no per-harness files are written");
      }
    }

    // A missing runtime is reported with the way to restore it.
    const runtime = JSON.parse(fs.readFileSync(path.join(maker, ".board", "context.json"), "utf8")).runtime;
    fs.renameSync(runtime, runtime + ".gone");
    const lost = forms.wrapper(maker, ["check"]);
    fs.renameSync(runtime + ".gone", runtime);
    assert.equal(lost.status, 1);
    assert.equal(lost.stdout, "");
    assert.ok(lost.stderr.includes("check read access to " + runtime));
    assert.match(lost.stderr, /runtime is missing/);
    assert.match(lost.stderr, /Run `npx @latentsignal\/huddle@\d+\.\d+\.\d+ resume` in .*tasks-app to restore it\./);
  });

  it("uses the Node that ran setup while it exists, then node from PATH, and says so on standard error only", () => {
    const dir = ws.dir();
    const entry = path.join(dir, "entry.mjs");
    fs.writeFileSync(entry, "export function main(args) { console.log(JSON.stringify({ args, node: process.execPath })); }\n");
    const realNode = fs.realpathSync(process.execPath);

    writeLauncher(dir, { entry, args: ["fixed"] });
    const recorded = spawnSync(path.join(dir, "board"), ["extra"], { env: { PATH: BARE_PATH }, encoding: "utf8" });
    assert.equal(recorded.status, 0, recorded.stderr);
    assert.deepEqual(JSON.parse(recorded.stdout), { args: ["fixed", "extra"], node: realNode });

    // The recorded Node is gone: fall back to a compatible node on PATH.
    writeLauncher(dir, { entry, args: ["fixed"], node: path.join(dir, "removed", "node") });
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.symlinkSync(realNode, path.join(bin, "node"));
    const fallback = spawnSync(path.join(dir, "board"), [], { env: { PATH: bin + path.delimiter + BARE_PATH }, encoding: "utf8" });
    assert.equal(fallback.status, 0, fallback.stderr);
    assert.equal(JSON.parse(fallback.stdout).node, realNode);

    // No Node at all: one line on standard error, nothing on standard output.
    const none = spawnSync(path.join(dir, "board"), [], { env: { PATH: BARE_PATH }, encoding: "utf8" });
    assert.equal(none.status, 1);
    assert.equal(none.stdout, "");
    assert.match(none.stderr, /Huddle needs Node 22\.18\.0 or newer/);

    // A round that already has a launcher keeps it.
    const before = fs.readFileSync(path.join(dir, "board"), "utf8");
    writeLauncher(dir, { entry, args: ["other"], keep: true });
    assert.equal(fs.readFileSync(path.join(dir, "board"), "utf8"), before);
  });

  it("gives an unsupported Node the version message on standard error", { skip: process.env.HUDDLE_OLD_NODE ? false : "set HUDDLE_OLD_NODE to a Node older than 22.18.0" }, () => {
    const dir = ws.dir();
    const entry = path.join(dir, "entry.mjs");
    fs.writeFileSync(entry, "export function main() { console.log('ran'); }\n");
    writeLauncher(dir, { entry, args: [] });
    for (const script of [path.join(dir, "board.mjs"), HUDDLE]) {
      const res = spawnSync(process.env.HUDDLE_OLD_NODE, [script], { cwd: dir, encoding: "utf8" });
      assert.equal(res.status, 1, script);
      assert.equal(res.stdout, "", script);
      assert.match(res.stderr, /^Huddle needs Node 22\.18\.0 or newer\. This is Node \d+\.\d+\.\d+/, script);
      assert.equal(res.stderr.trim().split("\n").length, 1, "one line: " + res.stderr);
    }
  });
});
