import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { channels, layout, openChannels } from "../lib/channels.mjs";
import { fixture } from "./fixture.mjs";

test("each interrupted provision resumes using the saved head and posting keys", async (t) => {
  const f = await fixture({ prepare: false });
  t.after(f.cleanup);
  const base = { mode: "swarm", round: "r1", workers: ["a", "b"], project: "test", ...layout("swarm", "r1", ["a", "b"]) };
  for (let interrupt = 1; interrupt <= 9; interrupt++) {
    const dir = path.join(f.base, "round-" + interrupt);
    let cfg = { ...base, dir };
    const file = path.join(dir, "config.json");
    const roots = new Map();
    let attempts = 0;
    const call = (command, ...args) => {
      let result;
      if (command === "read") result = { cursor: String(10 + roots.size) };
      if (command === "post") {
        const saved = JSON.parse(fs.readFileSync(file, "utf8"));
        assert.equal(saved.openingCursor, "10");
        const key = args.at(-1);
        if (!roots.has(key)) roots.set(key, { message: { id: String(11 + roots.size) } });
        result = roots.get(key);
      }
      if (++attempts === interrupt) throw Error("response lost");
      return result;
    };
    const provision = () => openChannels(cfg, { id: "test", name: "sample", inspector: "local/" }, call, () => "hello", "handoffs");
    assert.throws(provision, /response lost/);
    if (fs.existsSync(file)) cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    provision();
    assert.equal(roots.size, 3);
    assert.deepEqual(cfg.threads, { user: "11", welcome: "12", handoffs: "13" });
    assert.equal(cfg.openingCursor, "10");
  }
  assert.throws(() => channels({ ...base, talk: "wrong" }), /Unexpected talk/);
});

test("stock Board keeps independent round channels under one project user channel", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const one = f.round;
  assert.equal(one.layout, 2);
  assert.ok(BigInt(one.openingCursor) < BigInt(one.threads.user));
  assert.equal(f.board(f.root, "read").threads[0].message.text.includes("activity?thread=" + one.threads.user), true);
  const result = f.raw(f.root, ["new", "--swarm", "--agents", "ada,bo", "--confirm"]);
  assert.equal(result.status, 0, result.stderr);
  const two = JSON.parse(fs.readFileSync(path.join(f.root, ".board/swarm/r2/config.json"), "utf8"));
  assert.deepEqual(channels(two), ["user", "swarm/r2/talk", "swarm/r2/handoffs", "swarm/r2/tasks/bo"]);
  const user = f.vb(null, "read", "user");
  assert.deepEqual(user.threads.map(({ message }) => message.id), [one.threads.user, two.threads.user]);
  assert.ok(BigInt(two.openingCursor) >= BigInt(one.threads.welcome));
});
