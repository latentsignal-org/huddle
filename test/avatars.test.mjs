import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { writeJson } from "../lib/project.mjs";
import { changeAssignments } from "../lib/launch-state.mjs";
import { fixture } from "./fixture.mjs";
import { ok } from "./helpers.mjs";

test("stock avatars use the seat's mapping on writes, independently of role and interface", async (t) => {
  const f = await fixture({ prepare: false, mode: "swarm", members: "boss,ada,bo,cy,di" });
  t.after(f.cleanup);
  const mappings = {
    boss: { tool: "claude", interface: "cli" }, ada: { tool: "codex", interface: "desktop" },
    bo: { tool: "pi", interface: "manual" }, cy: { tool: "gemini", interface: "cli" },
    di: { tool: null, interface: "existing" },
  };
  writeJson(path.join(f.home, ".config/huddle/config.json"), { mappings });
  ok(f.cli(f.setup));
  const { roots } = f.round;
  const prefix = f.project.url + "/avatars/";
  f.env.BOARD_AVATAR = prefix + "grok";
  for (const [seat, { tool }] of Object.entries(mappings)) {
    const url = ["claude", "codex", "pi"].includes(tool) ? prefix + tool : null;
    const msg = f.board(roots[seat], "post", "Hello from " + seat).message;
    assert.equal(msg.by.profile, seat);
    assert.equal(msg.author.avatar ?? null, url);
    if (url) {
      const response = await fetch(url, { redirect: "error" });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/svg+xml");
      await response.body.cancel();
    }
  }
  const task = f.board(roots.boss, "assign", "ada", "New task").task;
  assert.equal(task.author.avatar, prefix + "claude");
  changeAssignments(f.round, { ...mappings, ada: { tool: "pi", interface: "existing" } });
  const reply = f.board(roots.ada, "reply", task.id, "Checking").message;
  assert.equal(reply.author.avatar, prefix + "pi");
  assert.equal(reply.by.profile, "ada");
});
