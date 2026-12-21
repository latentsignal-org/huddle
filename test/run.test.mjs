import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { JOIN } from "../lib/setup.mjs";
import { invocation } from "../lib/tools.mjs";
import { launchFixture, codex } from "./launch-fixture.mjs";
import { ok } from "./helpers.mjs";

test("literal invocations stay interactive or fall back to paste", () => {
  const join = "quoted ! $(false) \n text";
  for (const id of ["codex", "claude", "gemini", "agy", "pi"]) {
    const tool = { id, file: "/full path/" + id };
    assert.deepEqual(invocation(tool, "argv", join), [tool.file, ...(id === "codex" ? ["--no-daemon"] : ["gemini", "agy"].includes(id) ? ["-i"] : []), join]);
    assert.deepEqual(invocation(tool, "paste", join), [tool.file]);
    assert.equal(invocation(tool, null, join), null);
  }
});

test("primary and project entry points give one child its own TTY, identity, path, prompt and exit code", async (t) => {
  const f = await launchFixture(t, { args: ["--defer-brief", "--worktrees-dir", "../team & + # 安"],
    mappings: { facilitator: codex, ada: codex, bo: { tool: "gemini", interface: "cli" } } });
  const env = { BOARD_PROFILE: "other", BOARD_URL: "https://example.invalid", HUDDLE_VERIFY: "1", TEST_READ: "1" };
  const first = await f.pty(["run"], { env, steps: [{ expect: "Enter a number [1]", send: "\n" },
    { expect: "First turn", send: "hello\n" }] });
  assert.equal(first.exit, 0, first.output);
  assert.ok(first.terminal_restored);
  assert.match(first.output, /Next turn hello/);
  assert.match(first.output, /After you approve the brief, open 2 more tabs/);
  const second = await f.pty(["run", "ada"], { local: true, env: { TEST_EXIT: "17" } });
  assert.equal(second.exit, 17, second.output);
  assert.doesNotMatch(second.output, /Which agent/);
  const third = await f.pty(["run"], { local: true, steps: [{ expect: "Enter a number [3]", send: "\n" }] });
  assert.equal(third.exit, 0, third.output);
  assert.deepEqual(f.starts(), ["facilitator", "ada", "bo"].map((profile) => ({
    cwd: f.round.roots[profile], args: profile === "bo" ? ["-i", JOIN] : ["--no-daemon", JOIN], profile, url: f.project.url, tty: true,
  })));
  const status = f.board(f.root, "status", "--json");
  assert.deepEqual(status.seats.map((s) => [s.joinedAt, s.launch.attempts.at(-1).status]),
    [[null, "requested"], [null, "failed"], [null, "requested"]]);
  assert.match(first.output, /approval prompts/);
  assert.deepEqual(status.seats.map((s) => s.state), ["awaiting_check_in", "check_launch", "awaiting_check_in"]);
  assert.match(status.seats[0].recovery, /original chat/);
  const cancel = await f.pty(["run"], { steps: [{ expect: "Enter a number [4]", send: "\n" }] });
  assert.equal(cancel.exit, 0);
  assert.equal(f.starts().length, 3);
  const retry = await f.pty(["run", "ada"], { steps: [{ expect: "Retry just ada", send: "1\n" }] });
  assert.equal(retry.exit, 0, retry.output);
  assert.deepEqual(f.starts().map((a) => a.profile), ["facilitator", "ada", "bo", "ada"]);
  assert.equal(f.board(f.root, "status", "--json").seats[1].launch.attempts.length, 2);
});

test("rich and plain picker require a choice, skip unavailable tools and fence a changed seat", async (t) => {
  const f = await launchFixture(t, { mappings: { ada: codex, bo: { tool: "pi", interface: "desktop" } } });
  const rich = { TERM: "xterm-256color", ACCESSIBLE: "0", NO_COLOR: "1" };
  const cancel = await f.pty(["run"], { env: rich, steps: [{ expect: "Which agent", send: "\x1b" }] });
  assert.equal(cancel.exit, 0, cancel.output);
  assert.ok(cancel.terminal_restored);
  assert.deepEqual(f.starts(), []);
  assert.equal(fs.existsSync(path.join(f.round.dir, "_launch")), false);
  const one = await f.pty(["run"], { steps: [{ expect: "Enter a number [2]", send: "3\n" },
    { expect: "unavailable", send: "\x1b\n" }] });
  assert.equal(one.exit, 0, one.output);
  assert.deepEqual(f.starts(), []);
  assert.equal((await f.pty(["run", "bo"])).exit, 1);
  const late = f.pty(["run"], { steps: [{ expect: "Which agent", send: "\n", delay: 3 }] });
  await new Promise((resolve) => setTimeout(resolve, 1300));
  f.board(f.round.roots.ada, "check");
  const result = await late;
  assert.equal(result.exit, 1, result.output);
  assert.match(result.output, /changed since review|already/);
  assert.deepEqual(f.starts(), []);
  fs.unlinkSync(path.join(f.bin, "codex"));
  const none = await f.pty(["run"]);
  assert.match(none.output, /No CLI agent/);
  assert.equal(none.exit, 0);
  assert.equal((await f.pty(["run", "ada"])).exit, 1);
});

test("two terminals race for one Swarm lead. Interrupt reaches only the winning child", async (t) => {
  const f = await launchFixture(t, { mode: "swarm", members: "pi,bo" });
  const step = { expect: "Enter a number [1]", send: "\n", delay: 1.5 };
  const a = f.pty(["run"], { steps: [step, { expect: "Interactive child ready", send: "\x03", delay: 1.8 }], env: { TEST_WAIT: "1", TEST_COUNT_INT: "1" } });
  const b = f.pty(["run"], { local: true, steps: [{ ...step, delay: 2.0 }] });
  const [winner, loser] = await Promise.all([a, b]);
  assert.equal(winner.exit, 130, winner.output);
  assert.equal(winner.output.match(/Child interrupted/g)?.length, 1, winner.output);
  assert.equal(loser.exit, 1, loser.output);
  assert.doesNotMatch(winner.output, /observer/);
  assert.match(winner.output, /Paste this/);
  assert.equal(f.starts().length, 1);
  assert.deepEqual(f.starts()[0].args, []);
  assert.equal(f.starts()[0].profile, "pi");
  assert.equal(f.starts()[0].cwd, f.round.roots.pi);
  assert.equal(JSON.parse(ok(f.cli(["launch", "--json"])).stdout).seats[0].launchStatus, "failed");
});

test("a missing or replaced launcher blocks the selected seat before verification can run it", async (t) => {
  const f = await launchFixture(t, { mappings: { ada: codex } });
  const entry = path.join(f.round.roots.ada, ".board/board.mjs");
  const marker = path.join(f.home, "ran");
  fs.appendFileSync(entry, "\nfs.writeFileSync(" + JSON.stringify(marker) + ", 'unexpected');\n");
  const out = await f.pty(["run", "ada"]);
  assert.equal(out.exit, 1);
  assert.match(out.output, /Restore the original checkout and launcher/);
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(f.starts(), []);
  const status = f.board(f.root, "status", "--json");
  assert.match(status.next, /Restore the original checkout and launcher for ada/);
  assert.doesNotMatch(status.seats.find((s) => s.name === "ada").recovery, /run ada/);
});

test("named launches in an agent shell default to cancel and a missing interpreter reports a failed start", async (t) => {
  const f = await launchFixture(t, { mappings: { ada: codex } });
  const cancelled = await f.pty(["run", "ada"], { env: { CODEX_THREAD_ID: "fixture" },
    steps: [{ expect: "Enter a number [2]", send: "\n" }] });
  assert.equal(cancelled.exit, 0, cancelled.output);
  assert.deepEqual(f.starts(), []);
  fs.writeFileSync(path.join(f.bin, "codex"), "#!/no/such/interpreter\n");
  const failed = await f.pty(["run", "ada"]);
  assert.equal(failed.exit, 1, failed.output);
  assert.match(failed.output, /Could not start the CLI/);
  const row = f.board(f.root, "status", "--json").seats.find((s) => s.name === "ada");
  assert.deepEqual(row.launch.attempts.map((a) => a.status), ["failed"]);
});
