import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { interactive, questionOrFile } from "../lib/interactive.mjs";
import { locate } from "../lib/project.mjs";
import { likelyBrief, suggestedTeam, suggestions } from "../lib/setup.mjs";
import { wantsPlain } from "../lib/ui.mjs";
import { HUDDLE, KIT, freePort, git, huddle, listing, project, round, workspace } from "./helpers.mjs";

const QUESTION = "How should we support offline editing?";
const KEY = { up: "\x1b[A", down: "\x1b[B", enter: "\r", space: " ", escape: "\x1b", interrupt: "\x03" };

/** A conversation with fake streams. `say` waits for a prompt to appear, then answers it. */
function terminal({ columns = 80, raw = false } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  Object.assign(input, { isTTY: true }, raw ? { setRawMode() {} } : {});
  Object.assign(output, { isTTY: true, columns, rows: 24 });
  let seen = "";
  let mark = 0;
  output.on("data", (chunk) => (seen += chunk));
  const appears = async (text) => {
    for (let i = 0; i < 400; i += 1) {
      if (stripVTControlCharacters(seen.slice(mark)).includes(text)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`"${text}" did not appear. Since the last answer:\n${stripVTControlCharacters(seen.slice(mark))}`);
  };
  return {
    input, output,
    get raw() { return seen; },
    get text() { return stripVTControlCharacters(seen); },
    /** Waits for text since the last answer, without answering. */
    see: appears,
    async say(expect, answer) {
      await appears(expect);
      mark = seen.length;
      input.write(answer);
      await new Promise((resolve) => setTimeout(resolve, 15));
    },
    end() { input.end(); },
  };
}

describe("setup as a conversation", () => {
  const ws = workspace();
  after(() => ws.cleanup());
  // A concurrent setup can bind the suggested default while the user is at
  // the preview. Give each confirmed conversation its own ephemeral port.
  const suggest = async (here) => ({ ...await suggestions(here), port: await freePort() });
  const folder = () => {
    const dir = path.join(ws.dir(), "My Notes");
    fs.mkdirSync(dir);
    return dir;
  };

  it("asks line by line when plain, with Cancel as the default at the preview", async () => {
    const dir = folder();
    const parent = path.dirname(dir);
    const before = listing(parent);
    let t = terminal();
    let run = interactive(locate(dir), { input: t.input, output: t.output, plain: true }, { suggest });
    await t.say("Enter a number [1]: ", "\n");
    await t.say("What should the Council help you decide?", QUESTION + "\n");
    await t.say("Continue with this team", "\n");
    await t.say("Set up this project?", "\n");
    assert.equal(await run, null);
    assert.match(t.text, /^Welcome to Huddle\. Coordinate a team of coding agents\.\n/);
    assert.match(t.text, /  1\. Compare ideas \(Council\): independent answers, then peer review\n  2\. Build together \(Swarm\): a lead assigns tasks to workers\n/);
    assert.match(t.text, /Council r1\n\nProject: .*My Notes\nWorktrees: .*worktree\/My Notes\/\nQuestion: How should we/);
    assert.match(t.text, /  1\. Set up and choose how to start\n  2\. Set up only\n  3\. Edit choices\n  4\. Cancel\nEnter a number \[4\]: /);
    assert.match(t.text, /Canceled\. Nothing was changed\.\n$/);
    assert.equal(t.raw, t.text, "no color, art or cursor movement");
    assert.doesNotMatch(t.text, /o_o/);
    assert.deepEqual(listing(parent), before);

    // End of input in the middle of a question cancels instead of hanging.
    t = terminal();
    run = interactive(locate(dir), { input: t.input, output: t.output, plain: true });
    await t.say("Enter a number [1]: ", "2\n");
    await t.see("What should the team build?");
    t.end();
    assert.equal(await run, null);
    assert.match(t.text, /Canceled\. Nothing was changed\.\n$/);
    assert.deepEqual(listing(parent), before);
  });

  it("keeps earlier answers through a correction and through Edit choices, then sets up", async () => {
    const dir = folder();
    fs.mkdirSync(path.join(dir, "Über uns"));
    const brief = path.join(dir, "Über uns", "brïef notes.md");
    fs.writeFileSync(brief, "# Offline editing\n\nPick a sync design.\n");
    const t = terminal();
    const run = interactive(locate(dir), { input: t.input, output: t.output, plain: true }, { suggest });
    await t.say("Enter a number [1]: ", "1\n");
    // A wrong path is corrected in place; the mode chosen above is kept.
    await t.say("What should the Council help you decide?", "./nope.md\n");
    await t.say(`There is no file at ${path.join(dir, "nope.md")}. Correct the path, or type the question instead.`, `'${brief}'\n`);
    await t.say("Choose your team", "2\n");
    await t.say("Members (besides the facilitator) [", "ada\n");
    await t.say("A Council needs at least two members", "ada, talk\n");
    await t.say('"talk" is reserved for the session itself', "ada, bo\n");
    await t.say("Anything else to change?", "\n");
    // The preview shows the pasted path in full.
    await t.see(`Share a copy of ${brief} as the approved round brief`);
    await t.say("Enter a number [4]: ", "3\n");
    // Edit choices asks again with the current answers as defaults, and offers the suggested values too.
    await t.say("Enter a number [1]: ", "\n");
    await t.say(`[${brief}]: `, "\n");
    await t.say("Choose your team", "\n");
    await t.say("Round ID [r1]: ", "Kick Off\n");
    await t.say('"Kick Off" is not a usable round name', "kickoff\n");
    await t.say("Board port [", "\n");
    await t.say("Folder for worktrees [", "\n");
    await t.see("Council kickoff\n");
    await t.say("Enter a number [4]: ", "2\n");
    const result = await run;
    assert.match(result.block, /^Council kickoff ready · waiting for participants/);
    const cfg = round(dir, "council", "kickoff");
    assert.deepEqual(cfg.seats, ["ada", "bo"]);
    assert.equal(cfg.objective, "Offline editing");
    assert.equal(fs.readFileSync(path.join(cfg.dir, "brief.md"), "utf8"), fs.readFileSync(brief, "utf8"));
    assert.equal(git(dir, "status", "--short"), "?? \"\\303\\234ber uns/\"", "the brief was shared without being committed");
    assert.equal(project(dir).state, "ready");
  });

  it("suggests a brief that is lying in the folder and lets a Swarm's goal stay open", async () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "plan.md"), "# Build the importer\n");
    const t = terminal();
    const run = interactive(locate(dir), { input: t.input, output: t.output, plain: true }, { suggest });
    await t.say("Enter a number [1]: ", "2\n");
    await t.say("  1. Use plan.md\n  2. Type a goal, or another file's path\nEnter a number [1]: ", "2\n");
    await t.say("Press Enter to decide with the lead.", "\n");
    await t.say("Choose your team", "2\n");
    await t.say("Team [", "ada bo cy\n");
    await t.say("Who leads?", "\n");
    await t.say("Anything else to change?", "\n");
    // Four answers reach the preview. The first name leads, and the preview says so.
    await t.see("Goal: open; the lead asks you in its chat");
    await t.see("  ada (lead) · ");
    // Edit choices is where another lead is chosen.
    await t.say("Enter a number [4]: ", "3\n");
    await t.say("Enter a number [2]: ", "\n");
    await t.say("  1. Use plan.md\n  2. Type a goal, or another file's path\nEnter a number [1]: ", "2\n");
    await t.say("Press Enter to decide with the lead.", "\n");
    await t.say("Choose your team", "2\n");
    await t.say("Team [ada, bo, cy]", "\n");
    await t.say("Who leads?\n  1. ada\n  2. bo\n  3. cy\nEnter a number [1]: ", "2\n");
    await t.say("Anything else to change?", "\n");
    await t.say("Round ID [r1]: ", "\n");
    await t.say("Board port [", "\n");
    await t.say("Folder for worktrees [", "\n");
    await t.see("  bo (lead) · ");
    await t.say("Enter a number [4]: ", "2\n");
    const result = await run;
    assert.match(t.text, /Decide with the lead\n/);
    assert.match(result.block, /^Swarm r1 ready/);
    assert.equal(round(dir, "swarm", "r1").lead, "bo");
  });

  it("draws the picker with Clack, shows the keys at each step, and adapts to 40 columns", async (t) => {
    // The picker is for terminals that can draw it. Under TERM=dumb Node's own line editing stops handling
    // keys such as Backspace, which is why setup asks plainly there. This test gives the picker a capable terminal
    // whatever the test run's own environment says.
    const saved = { TERM: process.env.TERM, ACCESSIBLE: process.env.ACCESSIBLE };
    process.env.TERM = "xterm-256color";
    delete process.env.ACCESSIBLE;
    t.after(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const dir = folder();
    const parent = path.dirname(dir);
    const before = listing(parent);
    const wide = terminal({ raw: true, columns: 80 });
    let run = interactive(locate(dir), { input: wide.input, output: wide.output, plain: false });
    await wide.say("What would you like to do?", KEY.enter);
    await wide.say("What should the Council help you decide?", "Hw");
    await wide.say("Hw", "\x7fow?" + KEY.enter);
    await wide.say("Choose your team", KEY.enter);
    await wide.say("Set up this project?", KEY.enter);
    assert.equal(await run, null, "Enter at the preview takes the preselected Cancel");
    assert.match(wide.text, / \[o_o\] \[\^_\^\] \[o_o\]   Welcome to Huddle\n \/\|_\|\\ \/\|_\|\\ \/\|_\|\\   Coordinate a team of coding agents\.\n/);
    assert.match(wide.text, /● Compare ideas \(Council\) \(independent answers, then peer review\)\n│  ○ Build together \(Swarm\)\n│  ○ Cancel\n│  ↑\/↓ to navigate • Enter: confirm/);
    assert.match(wide.text, /Continue with this team/);
    assert.match(wide.text, /◇  What would you like to do\?\n│  Compare ideas \(Council\)\n/, "a finished answer collapses to one line");
    assert.match(wide.text, /◇  What should the Council[\s\S]*?│  How\?\n/);
    assert.match(wide.text, /○ Set up and choose how to start\n│  ○ Set up only\n│  ○ Edit choices\n│  ● Cancel\n/);
    assert.match(wide.text, /Canceled\. Nothing was changed\./);
    assert.equal(wide.raw.lastIndexOf("\x1b[?25h") > wide.raw.lastIndexOf("\x1b[?25l"), true, "the cursor is visible again");
    assert.deepEqual(listing(parent), before);

    const narrow = terminal({ raw: true, columns: 40 });
    run = interactive(locate(dir), { input: narrow.input, output: narrow.output, plain: false });
    await narrow.say("What would you like to do?", KEY.escape);
    assert.equal(await run, null, "Escape cancels in the picker");
    assert.doesNotMatch(narrow.text, /o_o/, "the artwork is dropped before it would wrap");
    const head = narrow.text.split("\n").slice(0, narrow.text.split("\n").findIndex((l) => l.includes("Build together")) + 1);
    for (const line of head) assert.ok(line.length <= 40, `"${line}" fits in 40 columns`);
    assert.deepEqual(head.slice(1, 3), ["Welcome to Huddle", "Coordinate a team of coding agents."]);
    assert.ok(head.includes("│  ● Compare ideas (Council)") && head.includes("│  ○ Build together (Swarm)"));
    assert.deepEqual(listing(parent), before);

    // Up twice from Cancel reaches Set up only.
    const go = terminal({ raw: true });
    run = interactive(locate(dir), { input: go.input, output: go.output, plain: false }, { suggest });
    await go.say("What would you like to do?", KEY.enter);
    await go.say("What should the Council help you decide?", QUESTION + KEY.enter);
    // Moving the cursor changes only styling, so there is nothing to wait for between keys.
    await go.say("Choose your team", KEY.down);
    await go.say("● Customize team", KEY.enter);
    await go.say("Members", KEY.down);
    await new Promise((resolve) => setTimeout(resolve, 60));
    go.input.write(KEY.down);
    await new Promise((resolve) => setTimeout(resolve, 60));
    go.input.write(KEY.space);
    // Which agents are suggested, and so which name is third in the list, depends on what is installed here.
    // Space flips the third either way.
    const found = suggestedTeam();
    const team = found.length === 3 ? found.slice(1) : found;
    const third = [...new Set([...team, "claude", "codex", "agy", "gemini", "pi"])][2];
    const suggested = team.includes(third);
    await go.say((suggested ? "◻ " : "◼ ") + third, KEY.enter);
    await go.say("Anything else to change?", KEY.enter);
    await go.say("Set up this project?", KEY.up);
    await go.say("Edit choices", KEY.up);
    await go.say("● Set up only", KEY.enter);
    const result = await run;
    assert.match(result.block, /^Council r1 ready/);
    assert.deepEqual(round(dir, "council", "r1").seats, suggested ? team.filter((name) => name !== third) : [...team, third], "Space toggled the third name");
  });

  it("returns to the preview of a setup that stopped, and finishes it", async () => {
    const dir = folder();
    const port = String(await freePort());
    const broken = huddle(dir, ["--council", "--agents", "ada,bo", "--objective", QUESTION, "--port", port, "--confirm"],
      { env: { ...process.env, VB_BIN: "/usr/bin/false" } });
    assert.equal(broken.status, 1);
    const located = locate(dir);
    assert.equal(located.kind, "partial");
    const t = terminal();
    const run = interactive(located, { input: t.input, output: t.output, plain: true });
    await t.see("Setup stopped partway last time. Your earlier choices are filled in.");
    await t.see("Continuing the setup that stopped earlier. Finished steps are not repeated.");
    await t.see("Reuse worktree ");
    await t.say("Enter a number [4]: ", "2\n");
    const result = await run;
    assert.match(result.block, /^Council r1 ready/);
    assert.deepEqual(round(dir, "council", "r1").seats, ["ada", "bo"]);
    assert.equal(git(dir, "rev-list", "--count", "HEAD"), "1");
  });

  it("tells a question from a file path", () => {
    const dir = folder();
    fs.writeFileSync(path.join(dir, "my brief.md"), "x");
    assert.deepEqual(questionOrFile("Should we use REST/GraphQL?", dir), { objective: "Should we use REST/GraphQL?" });
    assert.deepEqual(questionOrFile("my brief.md", dir), { plan: path.join(dir, "my brief.md") });
    assert.deepEqual(questionOrFile("my\\ brief.md", dir), { plan: path.join(dir, "my brief.md") });
    assert.deepEqual(questionOrFile('"' + path.join(dir, "my brief.md") + '"', dir), { plan: path.join(dir, "my brief.md") });
    assert.match(questionOrFile("docs/brief.md", dir).error, /There is no file at .*docs\/brief\.md/);
    assert.deepEqual(questionOrFile("   ", dir), {});
    // A few sentences are a question, however long, and so is text with a file's name in the middle of a path.
    const prose = "We ship a notes app that syncs through a central server. ".repeat(12) + "Should edits made offline merge automatically?";
    assert.ok(prose.length > 600);
    assert.deepEqual(questionOrFile(prose, dir), { objective: prose });
    assert.deepEqual(questionOrFile("my brief.md/or something else?", dir), { objective: "my brief.md/or something else?" });
    // A few words that end like a text file are a mistyped path, said in a way the user can correct.
    assert.match(questionOrFile("missing brief.md", dir).error, /There is no file at .*missing brief\.md\. Correct the path, or type the question instead\./);
    assert.deepEqual(questionOrFile("Which is clearer, README.md or docs/index.md?", dir), { objective: "Which is clearer, README.md or docs/index.md?" });
    assert.equal(likelyBrief(path.join(dir, "my brief.md")), null, "a file where a folder was expected is not an error");
    assert.equal(wantsPlain({ setRawMode() {} }, { ACCESSIBLE: "1" }), true);
    assert.equal(wantsPlain({ setRawMode() {} }, { TERM: "dumb" }), true);
    assert.equal(wantsPlain({ setRawMode() {} }, { ACCESSIBLE: "0", TERM: "xterm" }), false);
    assert.equal(wantsPlain({}, {}), true);
  });

  const python = spawnSync("python3", ["-c", "import pty, termios, fcntl"]).status === 0;
  const pty = (spec) => {
    const res = spawnSync("python3", [path.join(KIT, "test", "pty-run.py")], { input: JSON.stringify(spec), encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };
  it("behaves in a real terminal: resize while typing, a pasted Unicode path, cancel, plain and colorless modes",
    { skip: python ? false : "python3 with pty is not available" }, () => {
      const dir = folder();
      fs.mkdirSync(path.join(dir, "Über uns"));
      const brief = path.join(dir, "Über uns", "brïef notes.md");
      fs.writeFileSync(brief, "# Offline editing\n");
      const parent = path.dirname(dir);
      const before = listing(parent);
      const argv = [process.execPath, HUDDLE];
      const unset = ["NO_COLOR", "ACCESSIBLE", "CI", "FORCE_COLOR"];

      const run = pty({ argv, cwd: dir, cols: 80, unset, env: { TERM: "xterm-256color" }, steps: [
        { expect: "What would you like to do?", send: KEY.enter },
        { expect: "What should the Council help you decide?", send: "Über" },
        // The window shrinks to 40 columns in the middle of the answer.
        { expect: "Über", resize: 40, send: "\x15" + brief + KEY.enter },
        { expect: "Choose your team", send: KEY.enter },
        { expect: "Set up this project?", send: KEY.interrupt },
      ] });
      assert.equal(run.missed, null, run.output);
      const text = stripVTControlCharacters(run.output);
      assert.match(text, /\[o_o\] \[\^_\^\] \[o_o\]   Welcome to Huddle/);
      assert.match(run.output, /\x1b\[36m/, "the accent color is used in a color terminal");
      assert.ok(text.replace(/[\s│]/g, "").includes(`acopyof${brief}astheapprovedroundbrief`.replace(/\s/g, "")), "the pasted path reaches the preview in full");
      assert.match(text, /Canceled\. Nothing was changed\./);
      assert.equal(run.exit, 0);
      assert.equal(run.terminal_restored, true, "terminal input modes are restored");
      assert.ok(run.output.lastIndexOf("\x1b[?25h") > run.output.lastIndexOf("\x1b[?25l"), "the cursor is visible again");
      assert.deepEqual(listing(parent), before);

      const mono = pty({ argv, cwd: dir, cols: 40, unset, env: { TERM: "xterm-256color", NO_COLOR: "1" }, steps: [
        { expect: "What would you like to do?", send: KEY.escape },
      ] });
      assert.doesNotMatch(mono.output, /\x1b\[(3\d|9\d|1|2|7)m/, "NO_COLOR: no color or emphasis codes");
      assert.match(stripVTControlCharacters(mono.output), /Canceled\. Nothing was changed\./);
      assert.equal(mono.terminal_restored, true);

      const plain = pty({ argv, cwd: dir, cols: 80, unset, env: { TERM: "xterm-256color", ACCESSIBLE: "1" }, steps: [
        { expect: "Enter a number [1]: ", send: "1\n" },
        { expect: "What should the Council help you decide?", send: QUESTION + "\n" },
        { expect: "Choose your team", send: "\n" },
        { expect: "Enter a number [4]: ", send: "\x04" },
      ] });
      assert.equal(plain.missed, null, plain.output);
      assert.equal(plain.output, stripVTControlCharacters(plain.output), "ACCESSIBLE=1: no escape sequences at all");
      assert.match(plain.output, /1\. Compare ideas \(Council\)/);
      assert.match(plain.output, /Canceled\. Nothing was changed\./);
      assert.equal(plain.exit, 0);
      assert.deepEqual(listing(parent), before);

      // Redirected output gets neither welcome nor prompts.
      const piped = spawnSync(process.execPath, [HUDDLE], { cwd: dir, encoding: "utf8", input: "" });
      assert.doesNotMatch(piped.stdout + piped.stderr, /Welcome to Huddle|What would you like/);
      assert.equal(piped.stdout, stripVTControlCharacters(piped.stdout));
      const help = spawnSync(process.execPath, [HUDDLE, "--help"], { cwd: dir, encoding: "utf8" });
      assert.doesNotMatch(help.stdout, /Welcome to Huddle/);
      assert.deepEqual(listing(parent), before);
    });
});
