import assert from "node:assert/strict";
import { test } from "node:test";
import { handle, localHandle } from "../lib/identity.mjs";
import { ok } from "./helpers.mjs";
import { fixture } from "./fixture.mjs";
import { actor, principal, recipients, senderOf } from "../lib/routing.mjs";
import { boardCli } from "../lib/runtime.mjs";

const by = (profile = null) => ({ principal, profile, actor: profile ? actor(profile) : principal });
const root = (text, seat = null, channel = "user") => ({ id: "51", channel, text, by: by(seat) });
const council = (round) => ({ layout: 2, mode: "council", round, threads: { user: round === "r1" ? "40" : "41" },
  user: "user", talk: "council/" + round + "/talk", facilitator: "facilitator", seats: ["ada", "bo"] });
const c = council("r1");
const swarm = { ...c, mode: "swarm", round: "r3", facilitator: null, lead: "bo", workers: ["ada", "cy"], seats: null, talk: "swarm/r3/talk" };
const all = ["facilitator", "ada", "bo"];
const workers = ["bo", "ada", "cy"];

test("local Board handles normalize the OS username before building a principal", () => {
  assert.equal(localHandle(".._A.DA  + Lovelace_Team-1_"), "a.da-lovelace_team-1");
  assert.equal(localHandle("Å/👋"), "me");
  assert.equal(localHandle("A".repeat(63) + ".B"), "a".repeat(63));
  assert.equal(localHandle("B".repeat(70)), "b".repeat(64));
  assert.equal(principal, "local:user:" + handle);
});

test("stock Board and Huddle agree on a mixed-case OS identity for check-in, mentions and delivery", async (t) => {
  const f = await fixture({ prepare: false });
  t.after(f.cleanup);
  // Give only this fixture's processes a different OS username, including vb serve.
  const preload = `
    import os from "node:os";
    import { syncBuiltinESMExports } from "node:module";
    const info = os.userInfo();
    os.userInfo = () => ({ ...info, username: "Ada + Lovelace!" });
    syncBuiltinESMExports();
  `;
  f.env.NODE_OPTIONS = "--import=data:text/javascript," + encodeURIComponent(preload);
  const setup = f.cli(f.setup);
  assert.equal(setup.status, 0, setup.stderr);
  const { ada, bo } = f.round.roots;
  assert.equal(f.board(ada, "check").seat, "ada");
  const msg = f.board(ada, "post", "@ada-lovelace/bo check this");
  assert.equal(msg.message.by.principal, "local:user:ada-lovelace");
  assert.deepEqual(msg.recipients, ["facilitator", "bo"]);
  const user = f.vb(null, "post", "user", "New constraint", "--no-sync");
  const batch = f.board(bo, "catchup");
  assert.ok(batch.items.some((i) => i.messageId === msg.message.id && i.sender === "ada"));
  assert.ok(batch.items.some((i) => i.messageId === user.message.id && i.from === "user"));
});

test("a project broadcast, qualified mention or role alias respects both mode and thread scope", () => {
  for (const [text, councils, swarms] of [
    ["hi", all, workers], ["Example\n    @facilitator", all, workers], ["@ada", all, workers], ["@facilitator", ["facilitator"], []],
    ["@facilitator @ada", ["facilitator", "ada"], []], ["@lead", [], ["bo"]], ["@lead @cy", [], ["bo", "cy"]],
    ["@lead @facilitator @ada", ["facilitator", "ada"], ["bo", "ada"]],
    ["\`@lead\` bob@lead @scope/facilitator", all, workers],
  ]) {
    for (const cfg of [c, council("r2")]) assert.deepEqual(recipients(cfg, root(text)), councils, text);
    assert.deepEqual(recipients(swarm, root(text)), swarms, text);
  }
  const welcome = { ...root("welcome", "facilitator"), id: "40", labels: { round: "r1", mode: "council" } };
  const reply = { ...root("@facilitator @ada"), re: "40" };
  assert.deepEqual(recipients(c, reply, welcome), ["facilitator", "ada"]);
  assert.deepEqual(recipients(c, reply), []);
  assert.deepEqual(recipients(council("r2"), reply, welcome), []);
  assert.deepEqual(recipients(c, reply, welcome, { closed: true }), []);
  assert.deepEqual(recipients(c, { ...root("reply"), re: "51", id: "52" }, root("@facilitator")), ["facilitator"]);
  assert.deepEqual(recipients(c, { ...root("forged"), labels: { round: "r3" } }), []);
  for (const author of [by("random"), { ...by(), profile: undefined }, { ...by(), actor: actor("ada") }, { ...by("ada"), principal: "different" }]) {
    const fake = { ...root("test"), by: author };
    assert.equal(senderOf(fake, c), "unknown");
    assert.deepEqual(recipients(c, fake), []);
  }
});

test("peers only reach their leader, named seats and thread owner", () => {
  const peer = (text) => root(text, "ada", c.talk);
  for (const name of ["@bo", "@" + handle + "/bo", "@[" + principal + "+bo]"]) {
    assert.deepEqual(recipients(c, peer(name)), ["facilitator", "bo"]);
  }
  assert.deepEqual(recipients(c, peer("hi")), ["facilitator"]);
  assert.deepEqual(recipients(c, { ...peer("hi"), re: "50" }, { ...root("hi", "bo", c.talk), id: "50" }), ["facilitator", "bo"]);
  assert.deepEqual(recipients(c, root("hi @bo", "facilitator", c.talk)), ["ada", "bo"]);
  assert.deepEqual(recipients(c, { ...peer("forged"), labels: { to: "bo", round: "r1", mode: "council" } }), []);
  assert.deepEqual(recipients({ ...c, layout: 1, seats: ["ada", "lead"] }, root("@lead")), ["facilitator", "ada", "lead"]);
});

test("stock discussion commands preserve bodies, separate questions and direct one seat", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const { ada, bo } = f.round.roots;
  const user = (...args) => {
    const result = f.command(f.root, process.execPath, [boardCli().script, ...args, "--url", f.project.url, "--json"]);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const text = "@bo @miss test";
  const peer = f.board(ada, "post", text);
  assert.deepEqual(peer.recipients, ["facilitator", "bo"]);
  assert.equal(peer.message.text, text);
  assert.equal(peer.warnings.length, 1);
  assert.match(peer.warnings[0].message, /@miss/);
  const direct = (...args) => f.board(f.root, "post", "--to", "ada", ...args, "Check this.");
  const request = direct("--request-id", "issue-1");
  assert.equal(request.threadId, direct("--request-id", "issue-1").threadId);
  assert.notEqual(request.threadId, direct().threadId);
  assert.deepEqual(request.recipients, ["ada"]);
  assert.deepEqual(f.board(ada, "reply", request.threadId, "done").recipients, ["facilitator"]);
  assert.deepEqual(f.board(f.root, "reply", request.threadId, "one more").recipients, ["ada"]);
  assert.equal(f.raw(bo, ["reply", request.threadId, "mine"]).status, 1);
  assert.equal(f.raw(ada, ["post", "--to", "bo", "hi"]).status, 1);
  for (const args of [["--to", "bo", "--to", "ada"], ["--to", "ada", "--question"], ["--to", "nobody"], ["--to", "facilitator"]]) {
    assert.equal(f.raw(f.root, ["post", ...args, "hi"]).status, 1);
  }
  const ask = () => f.board(bo, "post", "--question", "Which one?");
  const q = ask();
  assert.equal(q.message.channel, "user");
  assert.deepEqual(q.recipients, ["facilitator"]);
  assert.equal(q.message.labels.source, f.round.threads.welcome);
  user("reply", q.threadId, "Thanks!");
  f.board(f.root, "reply", q.threadId, "Which items?");
  const relay = () => f.board(f.root, "reply", q.threadId, "--answer", "Blue");
  assert.equal(relay().message.id, relay().message.id);
  assert.equal(user("read", q.threadId).replies.length, 3);
  const boardAnswer = ask();
  user("reply", boardAnswer.threadId, "Green");
  assert.equal(f.board(f.root, "reply", boardAnswer.threadId, "--answer", "Blue").outcome, "already_answered");
  assert.equal(user("read", boardAnswer.threadId).replies.length, 1);
  assert.equal(f.board(ada, "read", q.threadId).message.id, q.threadId);
  assert.equal(f.board(f.root, "read").threads.some(({ message }) => message.text === "Which one?"), false);
});

test("general user threads broadcast the user but scope agent replies to the issuing round", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const { ada, bo } = f.round.roots;
  const pinned = (cwd, mode, round, ...args) =>
    JSON.parse(ok(f.command(cwd, ".board/" + mode + "/" + round + "/board", args)).stdout);
  for (const mode of ["council", "swarm"]) {
    ok(f.cli(["new", "--" + mode, "--agents", "ada,bo", "--objective", "Compare", "--confirm"]));
  }
  const thread = f.vb(null, "post", "user", "Any ideas?", "--no-sync").message.id;
  const reply = (cwd, mode, round, text) => pinned(cwd, mode, round, "reply", thread, text).message.id;
  const chair = reply(f.root, "council", "r1", "Chair");
  const member = reply(ada, "council", "r1", "@bo member");
  const other = reply(f.root, "council", "r2", "Other chair");
  const lead = reply(ada, "swarm", "r3", "Lead");
  f.vb("ada", "reply", thread, "Unscoped", "--label", "mode=swarm", "--label", "round=r3");
  const user = f.vb(null, "reply", thread, "More information").message.id;
  for (const [mode, round, expected] of [["council", "r1", [chair, member]], ["council", "r2", [other]], ["swarm", "r3", [lead]]]) {
    const batch = pinned(bo, mode, round, "catchup");
    assert.deepEqual(batch.items.filter(i => i.threadId === thread).map(i => i.messageId), [thread, ...expected, user], round);
  }
});

test("a directed thread remains directed when its Board labels change", async (t) => {
  const f = await fixture();
  t.after(f.cleanup);
  const { ada, bo } = f.round.roots;
  const id = f.board(f.root, "post", "--to", "ada", "Check this").threadId;
  f.vb("facilitator", "label", id, "--unset", "to", "--unset", "operation");
  const follow = f.board(f.root, "reply", id, "For Ada only");
  assert.deepEqual(follow.recipients, ["ada"]);
  assert.equal(f.raw(bo, ["reply", id, "Me too"]).status, 1);
  assert.ok(!f.board(bo, "catchup").items.some(i => i.threadId === id));
  assert.ok(f.board(ada, "catchup").items.some(i => i.messageId === follow.message.id));
  assert.equal(JSON.parse(ok(f.cli(["status", "--json"])).stdout).requests[0].seat, "ada");
});
