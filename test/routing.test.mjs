import assert from "node:assert/strict";
import { test } from "node:test";
import os from "node:os";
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

test("a project broadcast, qualified mention or role alias respects both mode and thread scope", () => {
  for (const [text, councils, swarms] of [
    ["hi", all, workers], ["@ada", all, workers], ["@facilitator", ["facilitator"], []],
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
  for (const name of ["@bo", "@" + os.userInfo().username + "/bo", "@[" + principal + "+bo]"]) {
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
