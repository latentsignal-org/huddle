import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { health, inbox } from "../lib/delivery.mjs";
import { facilitatorHandoff } from "../lib/run.mjs";
import { watchProcess } from "./fixture.mjs";
import { launchFixture, codex } from "./launch-fixture.mjs";
import { ok, reviewDecision, stop } from "./helpers.mjs";

const enter = (expect, send = "\n") => ({ expect, send });
const steps = [enter("What would you like to do?"), enter("What would you like the Council to help you decide?"),
  enter("Continue with this team"), enter("Set up this project?", "1\n")];
const trio = { claude: "argv", codex: "argv", gemini: "argv" };
const rich = { TERM: "xterm-256color", NO_COLOR: "1", ACCESSIBLE: "0" };
const status = (f) => JSON.parse(ok(f.cli(["status", "--json"], {}, f.kit)).stdout);

test("blank first run without a global command hands off once, then home follows the user, team and decision", async (t) => {
  const f = await launchFixture(t, { prepare: false, cli: trio });
  const first = await f.pty([], { steps: [...steps, enter("Run facilitator in this terminal")] });
  assert.equal(first.exit, 0, first.output);
  assert.match(first.output, /CLI found · claude, codex, gemini/);
  assert.match(first.output, /After you approve the brief, open 2 more tabs/);
  assert.match(first.output, /\.board\/board run in each tab/);
  assert.match(first.output, /npx @latentsignal\/huddle · Return home/);
  assert.match(first.output, /reply in user → #\d+/);
  assert.doesNotMatch(first.output, /Which agent should run/);
  assert.deepEqual(f.starts().map((a) => a.profile), ["facilitator"]);
  const c = f.round;
  assert.deepEqual(c.seats, ["codex", "gemini"]);
  assert.equal(c.briefStatus, "awaiting_user");
  assert.equal(fs.existsSync(path.join(c.dir, "brief.md")), false);
  const b = f.board;
  b(f.root, "check");
  const after = await f.pty([], { env: rich, steps: [enter("Return to the facilitator chat", "\x1b")] });
  assert.equal(after.exit, 0, after.output);
  assert.doesNotMatch(after.output, /CLI found/);
  assert.equal(f.starts().length, 1);
  ok(f.raw(f.root, ["brief", "-"], { input: "# Approve this revised design\n" }));
  const ready = status(f);
  assert.equal(ready.commands.cli, ".board/board");
  assert.deepEqual(ready.launch.filter((s) => s.manualCli).map((s) => s.seat), c.seats);
  const open = await f.pty([], { steps: [enter("Run codex in this terminal", "\x1b\n")] });
  assert.ok(open.output.includes(ready.next));
  assert.equal(f.starts().length, 1);
  const streams = [];
  try {
    for (const name of ["facilitator", ...c.seats]) {
      if (name !== "facilitator") {
        const run = await f.pty(["run"], { local: true, steps: [enter("Which agent should run")] });
        assert.equal(run.exit, 0, run.output);
        b(c.roots[name], "check");
      }
      const stream = watchProcess(f.start(c.roots[name], ["listen"]));
      streams.push(stream);
      await stream.wait(() => health(inbox(c, name)).status === "listening");
    }
    assert.deepEqual(f.starts().map((s) => s.profile), ["facilitator", ...c.seats]);
    assert.equal(status(f).launch.some((s) => s.manualCli), false);
    const active = await f.pty([], { steps: [enter("View Council status", "\x1b\n")] });
    assert.match(active.output, /facilitator can open position/);
    const q = b(c.roots.codex, "post", "--question", "Is CSV required?").threadId;
    const question = await f.pty([], { steps: [enter("View question #" + q)] });
    assert.match(question.output, /Is CSV required\?/);
    assert.match(question.output, /Reply in http:\/\/127\.0\.0\.1/);
    b(f.root, "reply", q, "--answer", "Yes, CSV.");
    b(f.root, "advance", "position", "Start");
  } finally { for (const s of streams) await s.stop(); }
  const stale = await f.pty([], { steps: [enter("recover the session", "\x1b\n")] });
  assert.equal(stale.exit, 0, stale.output);
  for (const [stage, next] of [["position", "evaluation"], ["evaluation", "review"], ["review", "rebuttal"], ["rebuttal", "decision"]]) {
    for (const name of c.seats) {
      const file = path.join(c.roots[name], ".board/council/r1/private", stage + ".md");
      const other = c.seats.find((s) => s !== name);
      fs.writeFileSync(file, "## Recommendation\n" + stage + "\n## Evidence\nObserved\n## Counterexample\n### " +
        other + "\nEdge case\n## Reopen\nRun another trial\n");
      b(c.roots[name], "seal", stage, file);
    }
    b(f.root, "advance", next, "Continue");
  }
  for (const name of c.seats) {
    const root = c.roots[name];
    b(root, "ack", reviewDecision(root, b).batchId);
  }
  b(f.root, "advance", "closed", "Choose CSV.\nDissent recorded. Reopen after a pilot.");
  const closed = await f.pty([], { steps: [enter("View the decision")] });
  assert.match(closed.output, /Dissent recorded\. Reopen after a pilot/);
  assert.doesNotMatch(closed.output, /Choose one CLI|Run .* in this terminal|disconnected|recover the session|No check-in/);
  assert.equal(f.starts().length, 3);
  assert.doesNotMatch(ok(f.cli([])).stdout, /What would you like to do|CLI found/);
});

test("rich setup starts just the explicit facilitator, and setup-only or canceled handoff leaves a usable round", async (t) => {
  const f = await launchFixture(t, { prepare: false, cli: trio });
  fs.symlinkSync(f.huddle, path.join(f.bin, "huddle"));
  const enterKey = (text) => enter(text, "\r");
  const result = await f.pty([], { env: rich, cols: 118, steps: [
    enterKey("What would you like to do?"), enterKey("What would you like the Council"), enterKey("Choose your team"),
    enter("Set up this project?", "\x1b[B"), enterKey("● Set up and start Council"), enterKey("Run facilitator in this terminal"),
  ] });
  assert.equal(result.exit, 0, result.output);
  assert.match(result.output, /Run huddle run in each tab/);
  assert.equal(result.terminal_restored, true);
  assert.equal(f.starts().length, 1);
  const next = await f.pty(["new"], { local: true, steps: [enter("What would you like to do?"), enter("What would you like the Council"),
    enter("Continue with this team"), enter("Open this round?", "1\n"), enter("Finish setup", "3\n")] });
  assert.equal(next.exit, 0, next.output);
  assert.match(next.output, /Return with huddle/);
  assert.equal(f.project.current, "r2");
  assert.equal(f.starts().length, 1);
});

test("setup only, no usable route, offline recovery and explicit config save", async (t) => {
  const f = await launchFixture(t, { prepare: false, cli: {} });
  fs.writeFileSync(path.join(f.root, "plan.md"), "# Unexpected file");
  const only = await f.pty([], { steps: [steps[0], enter("Discuss with the facilitator"), steps[2], enter("Set up this project?", "2\n")] });
  assert.equal(only.exit, 0, only.output);
  assert.equal(f.round.briefStatus, "awaiting_user");
  assert.doesNotMatch(only.output, /How would you like to start/);
  assert.deepEqual(f.starts(), []);
  const dismissed = await f.pty(["config"], { steps: [enter("Which preference", "\x1b\n")] });
  assert.equal(dismissed.exit, 0);
  assert.equal(fs.existsSync(f.config), false);
  const saved = await f.pty(["config"], { steps: [enter("Which preference", "2\n"), enter("Preferred interface", "5\n"), enter("Which preference", "6\n")] });
  assert.equal(saved.exit, 0, saved.output);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.config)), { interface: "manual" });
  stop(f.project.boardPid);
  const offline = await f.pty([], { steps: [enter("Resume the local Board", "\x1b\n")] });
  assert.match(offline.output, /Board offline/);
  assert.doesNotMatch(offline.output, /Run .* in this terminal/);
  assert.deepEqual(f.starts(), []);
});

test("facilitator counts only outstanding CLI tabs and gives separate guidance for drafts, existing and staged agents", () => {
  const member = (seat, extra) => ({ seat, role: "member", ...codex, argv: ["/bin/codex"], ...extra });
  const lines = facilitatorHandoff({ primary: "/work/a", seats: [member("ada"), member("bo", { staged: true }),
    member("cy", { busy: true }), member("di", { checkedIn: true }), member("ed", { interface: "existing", argv: null }),
    member("fi", { interface: "desktop", argv: null, launchStatus: "requested" })] }, "node .board/board.mjs").join("\n");
  assert.match(lines, /one more tab .*node \.board\/board\.mjs run .*ada/);
  assert.match(lines, /bo · Huddle is waiting/);
  assert.match(lines, /ed · Return to the existing chat/);
  assert.match(lines, /fi · Check the existing draft/);
  assert.doesNotMatch(lines, /cy ·|di ·/);
});
