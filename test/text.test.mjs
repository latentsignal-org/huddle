import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { fixture } from "./fixture.mjs";
import { KIT, ok } from "./helpers.mjs";
import { detectedTool, humanLines, ref, wantsLinks } from "../lib/text.mjs";

test("listener host detection treats missing or conflicting markers as unknown", () => {
  assert.equal(detectedTool({}), null);
  assert.equal(detectedTool({ AI_AGENT: "true" }), null);
  assert.equal(detectedTool({ CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "cli" }), "claude");
  assert.equal(detectedTool({ CODEX_THREAD_ID: "123", AGY_AGENT: "1" }), null);
  assert.equal(detectedTool({ GEMINI_CLI: "1" }), "gemini");
  assert.equal(detectedTool({ PI_CODING_AGENT: "1" }), "pi");
});

test("terminal links are restricted to verified local numeric IDs and human TTY output", () => {
  const inspector = "http://127.0.0.1:5151/";
  const [line] = humanLines([["A #42 ", ref("9", "5"), "\x1b]8;;evil"]], inspector, true);
  assert.equal(line, "A #42 \x1b]8;;" + inspector + "activity?thread=5\x1b\\#9\x1b]8;;\x1b\\\\u001b]8;;evil");
  for (const base of ["https://example.invalid/", inspector + "\x07", null]) {
    assert.deepEqual(humanLines([[ref("9", "5")]], base, true), ["#9"]);
  }
  assert.equal(wantsLinks({ isTTY: false }, { TERM: "xterm" }), false);
  for (const flag of ["NO_COLOR", "HUDDLE_NO_LINKS", "BOARD_PROFILE", "CODEX_THREAD_ID", "CLAUDECODE", "GEMINI_CLI", "CI"]) {
    assert.equal(wantsLinks({ isTTY: true }, { TERM: "xterm", [flag]: "" }), false);
  }
});

test("text reads link replies to their root and text waits retain every reference and receipt", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const { ada } = f.round.roots;
  const id = f.round.threads.user;
  const reply = f.vb(null, "reply", id, "Try #42 in code\n    return 5;").message;
  const inspector = f.project.inspector;
  const args = ["read", reply.id, "--format", "text"];
  const text = ok(f.raw(ada, args)).stdout;
  assert.ok(text.includes("Try #42 in code\n    return 5;"));
  assert.doesNotMatch(text, /\x1b/);
  assert.equal(f.board(ada, "read", reply.id).message.id, id);
  const pty = (cwd, command, env = {}) => {
    const spec = { argv: [".board/board", ...command], clean: true, steps: [], cwd, env: { ...f.env, TERM: "xterm", ...env } };
    const res = f.command(cwd, "python3", [path.join(KIT, "test/pty-run.py")], { input: JSON.stringify(spec) });
    const out = JSON.parse(ok(res).stdout);
    assert.equal(out.exit, 0, out.output);
    return out.output;
  };
  const link = "\x1b]8;;" + inspector + "activity?thread=" + id + "\x1b\\";
  for (const [cwd, command] of [[ada, args], [f.root, ["status"]], [f.root, ["launch"]]]) {
    const shown = pty(cwd, command);
    assert.ok(shown.includes(link), shown);
    if (command[0] !== "launch") assert.ok(shown.includes(link + "#" + reply.id));
    assert.ok(!shown.includes(link + "#42"));
  }
  for (const env of [{ NO_COLOR: "1" }, { HUDDLE_NO_LINKS: "1" }, { BOARD_PROFILE: "ada" }]) {
    assert.doesNotMatch(pty(ada, args, env), /\x1b/);
  }
  assert.doesNotMatch(pty(ada, ["read", id]), /\x1b/);
  assert.doesNotMatch(pty(f.root, ["launch", "--json"]), /\x1b/);
  const first = pty(ada, ["wait", "--format", "text", "--max-wait", "5s"]);
  const saved = f.board(ada, "catchup");
  assert.equal(saved.replayed, true);
  for (const item of saved.items) {
    assert.ok(first.includes("#" + item.messageId));
    assert.ok(first.includes("cursor " + item.eventCursor));
  }
  assert.ok(first.includes(saved.ackCommand));
  assert.ok(first.includes(".board/council/r1/board wait --max-wait 5000ms --format text"));
  assert.equal(saved.restartCommand, null);
  assert.doesNotMatch(first, /\x1b/);
  const retry = ok(f.raw(ada, ["catchup", "--format", "text"])).stdout;
  assert.ok(retry.includes(saved.ackCommand));
  assert.match(retry, /replayed/);
  f.board(ada, "ack", saved.batchId);
  assert.match(ok(f.raw(ada, ["catchup", "--format", "text"])).stdout, /^caught-up/);
  for (const bad of [["read", "--format", "other"], ["catchup", "--format"], ["listen", "--format", "text"],
    ["wait", "--format", "text", "--format", "json"]]) assert.equal(f.raw(ada, bad).status, 1);
});
