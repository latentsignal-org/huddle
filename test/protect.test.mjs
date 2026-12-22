// What setup must never do: write without consent, replace a file that is not
// its own, or put two seats in one folder. Each refusal is checked against the
// folder, the repository and the port as they were before.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { interactive } from "../lib/interactive.mjs";
import { locate } from "../lib/project.mjs";
import { apply, plan } from "../lib/setup.mjs";
import { board, freePort, git, huddle, listing, ok, project, round, workspace } from "./helpers.mjs";

const QUESTION = "How should we support offline editing?";

function listening(port) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

describe("what setup never does", () => {
  const ws = workspace();
  after(() => ws.cleanup());
  const folder = (name = "My Notes") => {
    const dir = path.join(ws.dir(), name);
    fs.mkdirSync(dir);
    return dir;
  };
  const repo = (name) => {
    const dir = folder(name);
    git(dir, "init", "-b", "main");
    fs.writeFileSync(path.join(dir, "app.js"), "one\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-m", "first");
    return dir;
  };
  /** Everything a refusal must leave alone in a repository: its files outside .git, byte for byte, and its refs, index and worktrees. */
  const snapshot = (dir) => {
    const files = {};
    const walk = (at) => {
      for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
        const full = path.join(at, entry.name);
        if (entry.name === ".git") continue;
        if (entry.isSymbolicLink()) files[path.relative(dir, full)] = "-> " + fs.readlinkSync(full);
        else if (entry.isDirectory()) walk(full);
        else files[path.relative(dir, full)] = fs.readFileSync(full, "utf8");
      }
    };
    walk(path.dirname(dir));
    return { files, status: git(dir, "status", "--short"), refs: git(dir, "for-each-ref"), worktrees: git(dir, "worktree", "list") };
  };

  it("writes only on a bare --confirm, for setup and for another round", async () => {
    const dir = folder();
    const parent = path.dirname(dir);
    const port = await freePort();
    const setup = ["--swarm", "--agents", "boss,ada", "--port", String(port)];
    const before = listing(parent);
    const untouched = async (what) => {
      assert.deepEqual(listing(parent), before, what);
      assert.equal(await listening(port), false, what + ": no Board was started");
    };
    const noValue = (name) => new RegExp(`^huddle: --${name} takes no value\\. Give --${name} by itself, or leave it out\\. Nothing was changed\\.\\n$`);
    const refused = [
      [["--confirm=false"], noValue("confirm")],
      [["--confirm=true"], noValue("confirm")],
      [["--confirm="], noValue("confirm")],
      [["--confirm", "false"], /^huddle: Unknown command false\. Run huddle --help for the list\. Nothing was changed\.\n$/],
      [["--confirm", "true"], /^huddle: Unknown command true\. /],
      // An unset variable in a script, and a dash too few: neither is a yes.
      [["--confirm", ""], /^huddle: An empty argument \(""\) was given\. Nothing was changed\.\n$/],
      [["-confirm"], /^huddle: Unknown option -confirm\. Options are written with two dashes: --confirm\. Nothing was changed\.\n$/],
    ];

    // Left out or negated, the command previews.
    for (const form of [[], ["--no-confirm"]]) {
      const res = ok(huddle(dir, [...setup, ...form]));
      assert.match(res.stdout, /Nothing was changed\. Run the same command with --confirm to set this up\./, form.join(" "));
      await untouched("setup " + form.join(" "));
    }
    // A value is never a yes, whatever the value says and however it is attached.
    for (const [form, pattern] of refused) {
      const res = huddle(dir, [...setup, ...form]);
      assert.equal(res.status, 1, form.join(" "));
      assert.match(res.stderr, pattern, form.join(" "));
      assert.equal(res.stdout, "", form.join(" "));
      await untouched("setup " + form.join(" "));
    }
    // The other switches take no value either, so none of them swallows the word after it.
    assert.match(huddle(dir, ["--swarm=false", "--agents", "boss,ada", "--confirm"]).stderr, noValue("swarm"));
    await untouched("--swarm=false");

    ok(huddle(dir, [...setup, "--confirm"]));
    assert.equal(await listening(port), true);
    assert.equal(project(dir).current, "r1");

    // The same holds for another round, through the package and through the project's own launcher.
    const state = () => ({
      project: fs.readFileSync(path.join(dir, ".board", "project.json"), "utf8"),
      context: fs.readFileSync(path.join(dir, ".board", "context.json"), "utf8"),
      rounds: [fs.readdirSync(path.join(dir, ".board", "swarm")), fs.existsSync(path.join(dir, ".board", "council"))],
      refs: git(dir, "for-each-ref"), worktrees: git(dir, "worktree", "list"),
    });
    const settled = state();
    const next = ["new", "--council", "--objective", QUESTION];
    const launcher = (args) => spawnSync(path.join(dir, ".board", "board"), args, { cwd: dir, encoding: "utf8" });
    for (const run of [(args) => huddle(dir, args), launcher]) {
      for (const form of [[], ["--no-confirm"]]) {
        assert.match(ok(run([...next, ...form])).stdout, /Nothing was changed\. Run the same command with --confirm to open this round\./);
        assert.deepEqual(state(), settled, "new " + form.join(" "));
      }
      for (const [form] of refused) {
        const res = run([...next, ...form]);
        assert.equal(res.status, 1, "new " + form.join(" "));
        assert.match(res.stderr, /Nothing was changed\.\n$/, "new " + form.join(" "));
        assert.deepEqual(state(), settled, "new " + form.join(" "));
      }
    }
    ok(launcher([...next, "--confirm"]));
    assert.equal(project(dir).current, "r2");
  });

  it("refuses to write where something of the user's already is, before changing anything", async () => {
    const port = String(await freePort());
    const args = ["--council", "--agents", "ada,bo", "--objective", QUESTION, "--port", port];
    const at = (dir, rel) => path.join(dir, rel).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const put = (dir, rel, text) => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    };
    const cases = {
      "a tracked project.json with local edits": (dir) => {
        put(dir, ".board/project.json", '{"my_board":true}\n');
        git(dir, "add", "-f", ".board/project.json");
        git(dir, "commit", "-m", "my board");
        put(dir, ".board/project.json", '{"my_board":true,"edited":1}\n');
        return new RegExp(`${at(dir, ".board/project.json")} is tracked by Git, and Huddle keeps its own files there\\. Move it elsewhere in the repository, or stop tracking it \\(git rm -r --cached \\.board/project\\.json\\)`);
      },
      "an untracked project.json that is someone else's": (dir) => {
        put(dir, ".board/project.json", '{"name":"another tool"}\n');
        return new RegExp(`${at(dir, ".board/project.json")} exists and was not written by Huddle\\. Move it aside, then run setup again\\.`);
      },
      "a project.json that is not JSON": (dir) => {
        put(dir, ".board/project.json", "{ not json\n");
        return new RegExp(`${at(dir, ".board/project.json")} exists and was not written by Huddle`);
      },
      "a launcher of the user's own": (dir) => {
        put(dir, ".board/board", "#!/bin/sh\necho mine\n");
        return new RegExp(`${at(dir, ".board/board")} exists and was not written by Huddle`);
      },
      "tracked files where the runtime goes": (dir) => {
        put(dir, ".board/runtime/notes.md", "kept\n");
        git(dir, "add", "-f", ".board/runtime/notes.md");
        git(dir, "commit", "-m", "notes");
        return new RegExp(`${at(dir, ".board/runtime")} is tracked by Git, and Huddle keeps its own files there`);
      },
      "a file where the round records go": (dir) => {
        put(dir, ".board/council", "a file\n");
        return new RegExp(`${at(dir, ".board/council")} exists and was not written by Huddle`);
      },
      "an untracked directory from another tool": (dir) => {
        put(dir, ".board/council/notes.md", "mine\n");
        return new RegExp(`${at(dir, ".board/council")} exists and was not written by Huddle`);
      },
      "an unrelated log": (dir) => {
        put(dir, ".board/serve.log", "mine\n");
        return new RegExp(`${at(dir, ".board/serve.log")} exists and was not written by Huddle`);
      },
      "a tracked Board process record": (dir) => {
        put(dir, ".board/serve.pid", "999999999\n");
        git(dir, "add", "-f", ".board/serve.pid");
        git(dir, "commit", "-m", "pid");
        return new RegExp(`${at(dir, ".board/serve.pid")} is tracked by Git, and Huddle keeps its own files there`);
      },
      "an untracked PID from another program": (dir) => {
        put(dir, ".board/serve.pid", "999999999\n");
        return new RegExp(`${at(dir, ".board/serve.pid")} exists and was not written by Huddle`);
      },
      "a Board log that is a link to a file elsewhere": (dir) => {
        put(path.dirname(dir), "my.log", "mine\n");
        fs.mkdirSync(path.join(dir, ".board"));
        fs.symlinkSync(path.join(path.dirname(dir), "my.log"), path.join(dir, ".board", "serve.log"));
        return new RegExp(`${at(dir, ".board/serve.log")} is a symbolic link\\. Replace it with a real directory or file`);
      },
      "a .board that is a link": (dir) => {
        fs.mkdirSync(path.join(path.dirname(dir), "elsewhere"));
        fs.symlinkSync(path.join(path.dirname(dir), "elsewhere"), path.join(dir, ".board"));
        return new RegExp(`${at(dir, ".board")} is a symbolic link\\. Replace it with a real directory or file`);
      },
    };
    for (const [what, prepare] of Object.entries(cases)) {
      const dir = repo();
      const pattern = prepare(dir);
      const before = snapshot(dir);
      const res = huddle(dir, [...args, "--confirm"]);
      assert.equal(res.status, 1, what);
      assert.match(res.stderr, pattern, what);
      assert.match(res.stderr, /Nothing was changed\.\n$/, what);
      assert.deepEqual(snapshot(dir), before, what);
      assert.equal(await listening(Number(port)), false, what);
    }

    // The same in a folder that is not a repository yet: no repository is made around the file.
    const plain = folder();
    put(plain, ".board/project.json", '{"name":"another tool"}\n');
    const before = listing(path.dirname(plain));
    const res = huddle(plain, [...args, "--confirm"]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /project\.json exists and was not written by Huddle/);
    assert.deepEqual(listing(path.dirname(plain)), before);

    // A project that is set up is held to the same rule when its Board is started again.
    const live = repo("Live");
    ok(huddle(live, [...args, "--confirm"]));
    const pid = project(live).boardPid;
    process.kill(pid);
    for (let i = 0; i < 100 && (await listening(Number(port))); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    put(path.dirname(live), "my.log", "mine\n");
    fs.rmSync(path.join(live, ".board", "serve.log"));
    fs.symlinkSync(path.join(path.dirname(live), "my.log"), path.join(live, ".board", "serve.log"));
    const again = spawnSync(path.join(live, ".board", "board"), ["resume"], { cwd: live, encoding: "utf8" });
    assert.equal(again.status, 1);
    assert.match(again.stderr, new RegExp(`${at(live, ".board/serve.log")} is a symbolic link\\. .* then run resume again\\. Nothing was changed\\.`));
    assert.equal(fs.readFileSync(path.join(path.dirname(live), "my.log"), "utf8"), "mine\n", "nothing was appended through the link");
    assert.equal(await listening(Number(port)), false);

    // In the conversation the same problem is shown instead of the preview, and there is nothing to confirm.
    const io = { input: new PassThrough(), output: new PassThrough(), plain: true };
    let shown = "";
    io.output.on("data", (chunk) => { shown += chunk; });
    const asked = interactive(locate(plain), io);
    io.input.write("1\n" + QUESTION + "\n2\nada bo\n1\n");
    for (let i = 0; i < 200 && !shown.includes("That cannot be set up as it stands."); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.match(shown, /project\.json exists and was not written by Huddle/);
    assert.doesNotMatch(shown, /Set up this project\?|Set up only/);
    io.input.write("2\n");
    assert.equal(await asked, null);
    assert.deepEqual(listing(path.dirname(plain)), before);
  });

  it("refuses a link added to a reused worktree after preview", async () => {
    const dir = repo("demo");
    const root = path.join(path.dirname(dir), "worktree/demo/ada");
    git(dir, "worktree", "add", "-b", "demo-ada", root);
    const options = { mode: "swarm", members: ["ada", "bo"], port: await freePort() };
    const preview = await plan(locate(dir), options);
    assert.deepEqual(preview.errors, []);

    const outside = path.join(path.dirname(dir), "outside");
    fs.mkdirSync(outside);
    const pinned = path.join(root, ".board", "swarm", preview.round);
    fs.mkdirSync(path.dirname(pinned), { recursive: true });
    fs.symlinkSync(outside, pinned);
    await assert.rejects(apply(preview), /swarm\/r1 is a symbolic link.*\nNothing was changed/);
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  it("gives every seat a folder of its own, and checks each seat's launcher before reporting ready", async () => {
    // A member named like the project, with worktrees beside it, would land in the project folder itself.
    const dir = repo("demo");
    const before = snapshot(dir);
    const port = String(await freePort());
    const shared = huddle(dir, ["--council", "--agents", "demo,beta", "--worktrees-dir", "..", "--objective", QUESTION, "--port", port, "--confirm"]);
    assert.equal(shared.status, 1);
    assert.match(shared.stderr, new RegExp(`demo's worktree would be ${dir}, which is the project folder itself\\. Choose another worktree folder, or another name for demo\\.`));
    assert.deepEqual(snapshot(dir), before);
    // The same place reached through a link is still the same place.
    fs.symlinkSync(path.dirname(dir), path.join(path.dirname(dir), "alias"));
    const linked = huddle(dir, ["--council", "--agents", "demo,beta", "--worktrees-dir", "../alias", "--objective", QUESTION, "--port", port, "--confirm"]);
    assert.equal(linked.status, 1);
    assert.match(linked.stderr, /demo's worktree would be .*alias\/demo, which is the project folder itself/);
    fs.unlinkSync(path.join(path.dirname(dir), "alias"));
    assert.deepEqual(snapshot(dir), before);

    // With folders of their own, each seat's launcher answers as that seat, in its folder, for this round.
    ok(huddle(dir, ["--council", "--agents", "demo,beta", "--objective", QUESTION, "--port", port, "--confirm"]));
    const cfg = round(dir, "council", "r1");
    assert.notEqual(cfg.roots.demo, dir);
    for (const [seat, root] of Object.entries(cfg.roots)) {
      const check = board(root, "check");
      assert.deepEqual([check.seat, check.round, check.command], [seat, "r1", path.join(root, ".board", "council", "r1", "board")]);
    }
  });

  it("takes only names every participant can join with, and never changes a lead that was named", async () => {
    const dir = folder();
    const parent = path.dirname(dir);
    const before = listing(parent);
    const port = String(await freePort());
    const refuse = (args, pattern) => {
      const res = huddle(dir, [...args, ...(args.some((arg) => arg.startsWith("--port")) ? [] : ["--port", port]), "--confirm"]);
      assert.equal(res.status, 1, args.join(" "));
      assert.match(res.stderr, pattern, args.join(" "));
      assert.match(res.stderr, /Nothing was changed\.\n$/, args.join(" "));
      assert.deepEqual(listing(parent), before, args.join(" "));
    };
    // The Board takes a profile of letters, digits and hyphens that starts with a letter. Each of these is otherwise a valid setup.
    const unusable = (name) => new RegExp(`"${name}" is not a usable name\\. Use lowercase letters, digits and hyphens, starting with a letter\\.`);
    for (const name of ["code_review", "1abc", "a.b", "-ada"]) refuse(["--council", `--agents=ada,${name}`, "--objective", QUESTION], unusable(name));
    // A lead outside the team is an error on its own, not a silent change of lead.
    refuse(["--swarm", "--agents", "ada,bo", "--lead", "cy"], /The lead "cy" must be one of the team: ada, bo\./);
    refuse(["--swarm", "--agents", "ada,bo,ada"], /"ada" is listed twice/);
    // An empty value is not a request for the default.
    refuse(["--council", "--agents", "ada,bo", "--objective", QUESTION, "--agents", "a,b"], /Give --agents only once/);
    for (const key of ["worktrees-dir", "plan", "agents", "round", "port"]) {
      const members = key === "agents" ? [] : ["--agents", "ada,bo"];
      refuse(["--council", ...members, "--objective", QUESTION, `--${key}`, ""], new RegExp(`--${key} needs a value\\.`));
      refuse(["--council", ...members, "--objective", QUESTION, `--${key}=`], new RegExp(`--${key} needs a value\\.`));
    }

    // Typed names are checked as typed: a name given twice is said, not dropped.
    const io = { input: new PassThrough(), output: new PassThrough(), plain: true };
    let shown = "";
    io.output.on("data", (chunk) => { shown += chunk; });
    const asked = interactive(locate(dir), io);
    io.input.write("2\n\n2\nada, bo, ada\n");
    for (let i = 0; i < 200 && !shown.includes("listed twice"); i += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    assert.match(shown, /"ada" is listed twice\. Each participant needs its own name\./);
    io.input.end();
    assert.equal(await asked, null);
    assert.deepEqual(listing(parent), before);

    // Names the rule accepts do join: hyphens and digits, with the named lead leading.
    ok(huddle(dir, ["--swarm", "--agents", "code-review,ab9,ada", "--lead", "ab9", "--port", port, "--confirm"]));
    const cfg = round(dir, "swarm", "r1");
    assert.deepEqual([cfg.lead, cfg.workers], ["ab9", ["code-review", "ada"]]);
    for (const seat of ["ab9", "code-review", "ada"]) assert.equal(board(cfg.roots[seat], "check").seat, seat);

    // A participant may be called session: the record that it joined and its watcher's positions are separate files.
    const other = folder("Other");
    ok(huddle(other, ["--council", "--agents", "session,bo", "--objective", QUESTION, "--port", String(await freePort()), "--confirm"]));
    const seat = round(other, "council", "r1").roots.session;
    const joined = () => JSON.parse(ok(huddle(other, ["status", "--json"])).stdout).seats.find((s) => s.name === "session").joinedAt;
    board(seat, "check");
    const at = joined();
    assert.ok(at);
    ok(spawnSync(path.join(seat, ".board", "board"), ["catchup"], { cwd: seat, encoding: "utf8" }));
    assert.equal(joined(), at, "catching up does not overwrite the join record");
    const home = path.join(seat, ".board", "council", "r1");
    assert.ok(fs.existsSync(path.join(home, "_session.json")) && fs.existsSync(path.join(home, "session.json")));
    assert.ok(JSON.parse(fs.readFileSync(path.join(home, "session.json"), "utf8")).cursors, "the watcher's positions are its own");
  });

  it("does not follow a stopped setup's records to the place the folder was moved from", async () => {
    const old = repo("Old Place");
    const args = ["--council", "--agents", "ada,bo", "--objective", QUESTION, "--port", String(await freePort())];
    // The Board cannot start, so setup stops with its records and worktrees made and the round not opened.
    const broken = huddle(old, [...args, "--confirm"], { env: { ...process.env, VB_BIN: "/usr/bin/false" } });
    assert.equal(broken.status, 1);
    assert.equal(project(old).state, "setting-up");
    // The folder is renamed, and something unrelated takes the old name.
    const moved = path.join(path.dirname(old), "New Place");
    fs.renameSync(old, moved);
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, "unrelated.txt"), "someone else's\n");
    const before = [listing(old), snapshot(moved)];
    const refusal = new RegExp(`project\\.json describes a project at ${old.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, not at ${moved.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\. This folder was moved or copied after setup`);
    for (const form of [args, [...args, "--confirm"], ["status"], ["resume"]]) {
      const res = huddle(moved, form);
      assert.equal(res.status, 1, form.join(" "));
      assert.match(res.stderr, refusal, form.join(" "));
      assert.deepEqual([listing(old), snapshot(moved)], before, form.join(" "));
    }
  });

  it("shows the question of the brief it will copy when a stopped setup is continued with another file", async () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "brief.md"), "# Original\n");
    fs.mkdirSync(path.join(dir, "nested"));
    fs.writeFileSync(path.join(dir, "nested", "brief.md"), "# Different\n");
    const args = ["--council", "--agents", "ada,bo", "--plan", "./brief.md", "--port", String(await freePort())];
    // The Board cannot start, so setup stops before the round is opened.
    const broken = huddle(dir, [...args, "--confirm"], { env: { ...process.env, VB_BIN: "/usr/bin/false" } });
    assert.equal(broken.status, 1);
    assert.equal(project(dir).pending.plan, path.join(dir, "brief.md"), "the brief is remembered by its full path");

    // The same words from another folder name another file. The preview says so and shows that file's question.
    const moved = ok(huddle(path.join(dir, "nested"), args)).stdout;
    assert.match(moved, new RegExp(`That run used the brief ${path.join(dir, "brief.md")}\\. This one uses ${path.join(dir, "nested", "brief.md")}\\.`));
    assert.match(moved, new RegExp(`Share a copy of ${path.join(dir, "nested", "brief.md")} as the approved round brief`));
    assert.match(moved, /Question +Different/);
    assert.doesNotMatch(moved, /Original/);
    // A question given in place of the brief replaces it too.
    const asked = ok(huddle(dir, ["--council", "--agents", "ada,bo", "--objective", QUESTION])).stdout;
    assert.match(asked, new RegExp("Question +" + QUESTION.replace("?", "\\?")));
    assert.doesNotMatch(asked, /a copy of/i);

    // Repeated where it was first run, it continues with the original.
    const same = ok(huddle(dir, args)).stdout;
    assert.match(same, /Question +Original/);
    assert.doesNotMatch(same, /That run used the brief/);
    // The saved brief is read again each time, so an edit made before retrying is what the preview shows and what is copied.
    fs.writeFileSync(path.join(dir, "brief.md"), "# Revised\n");
    for (const retry of [args, ["--council", "--agents", "ada,bo"], ["--council"]]) {
      const shown = ok(huddle(dir, retry)).stdout;
      assert.match(shown, /Question +Revised/, retry.join(" "));
      assert.doesNotMatch(shown, /Original/, retry.join(" "));
    }
    fs.writeFileSync(path.join(dir, "brief.md"), "# Original\n");
    ok(huddle(dir, [...args, "--confirm"]));
    assert.equal(round(dir, "council", "r1").objective, "Original");
    assert.equal(fs.readFileSync(path.join(dir, ".board/council/r1/brief.md"), "utf8"), "# Original\n");
  });
});
