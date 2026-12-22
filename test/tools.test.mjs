import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fixture } from "./fixture.mjs";
import { homePath, showDiscovery } from "../lib/interactive.mjs";
import { assignmentsFor, discover, discoveryRows, display, preferences, projectBase, savePreferences, suggestedTeam } from "../lib/tools.mjs";

test("discovery skips broken, inaccessible and non-file candidates and never spawns a tool", async (t) => {
  const f = await fixture({ prepare: false });
  t.after(f.cleanup);
  const later = path.join(f.base, "later");
  fs.mkdirSync(later);
  fs.mkdirSync(path.join(f.bin, "claude"));
  fs.symlinkSync("broken", path.join(f.bin, "codex"));
  fs.writeFileSync(path.join(f.bin, "pi"), "not executable", { mode: 0o600 });
  for (const id of ["claude", "codex", "pi", "gemini"]) {
    fs.writeFileSync(path.join(later, id), "#!/bin/sh\ntouch '" + f.base + "/ran'\n", { mode: 0o700 });
  }
  const options = { search: [f.bin, later].join(path.delimiter), handlers: { agy: "wrong", antigravity: "Agent" } };
  const found = discover({}, options);
  assert.deepEqual(found.map((t) => Boolean(t.file)), [true, true, false, true, true]);
  assert.deepEqual(suggestedTeam(found), ["claude", "codex", "gemini"]);
  assert.deepEqual(suggestedTeam(found, "desktop"), ["agy", "claude", "codex"]);
  assert.deepEqual(discoveryRows(found), [["CLI agents", ["Claude Code,", "Codex,", "Gemini CLI,", "Pi"]],
    ["Not found", ["Antigravity"]], ["Desktop apps", ["Antigravity"]]]);
  assert.equal(display("a\r\u001b\u202e"), "a\\u000d\\u001b\\u202e");
  assert.equal(fs.existsSync(path.join(f.base, "ran")), false);
  const bad = discover({ paths: { codex: path.join(f.bin, "codex") } }, options);
  assert.equal(bad[1].file, null);
  assert.match(bad[1].warning, /manually/);
  assert.equal(fs.existsSync(path.join(f.root, ".board")), false);
  const seats = ["facilitator", "reviewer", "codex", "agy"];
  const assignments = { reviewer: { tool: "codex", interface: "cli" } };
  const team = assignmentsFor(seats, { tools: found, assignments, settings: { mappings: { reviewer: { tool: "pi", interface: "manual" } } } });
  assert.equal(team.facilitator.tool, null);
  assert.deepEqual(team.reviewer, team.codex);
  assert.equal(team.agy.interface, "desktop");
  assert.equal(assignmentsFor(seats, { tools: found, interactive: true }).facilitator.tool, "claude");
});

test("personal defaults require explicit save and do not combine similarly named projects", async (t) => {
  const f = await fixture({ prepare: false });
  t.after(f.cleanup);
  const file = path.join(f.home, "config.json");
  assert.deepEqual(preferences(file).settings, {});
  assert.equal(fs.existsSync(file), false);
  const settings = { members: ["one", "two"], worktreesBase: f.home, interface: "manual" };
  savePreferences(settings, file);
  assert.deepEqual(preferences(file).settings, settings);
  assert.throws(() => savePreferences({ ...settings, execute: "do things" }, file), /Unknown/);
  fs.writeFileSync(file, "truncated");
  assert.match(preferences(file).warning, /invalid/);
  const other = path.join(f.home, path.basename(f.root).toUpperCase());
  fs.mkdirSync(other);
  assert.notEqual(projectBase(f.root, settings).toLowerCase(), projectBase(other, settings).toLowerCase());
  const link = path.join(f.base, "link");
  fs.symlinkSync(f.root, link);
  assert.equal(projectBase(f.root, settings), projectBase(link, settings));
});

test("the welcome block aligns labels, leaves out empty rows and wraps under its own column", () => {
  const tools = (file, handler) => discover({}, { search: "", handlers: {} }).map((t) => ({ ...t, file, handler }));
  const shown = (list, columns, plain = false) => {
    const out = [];
    showDiscovery({ plain, info: (text) => out.push(text) }, list, columns, "/work/a project");
    return out;
  };
  assert.deepEqual(shown(tools("/bin/x", null), 80), ["Project     /work/a project\nCLI agents  Claude Code, Codex, Antigravity, Gemini CLI, Pi"]);
  assert.deepEqual(shown(tools("/bin/x", "/App"), 40)[0].split("\n"), [
    "Project       /work/a project",
    "CLI agents    Claude Code, Codex,", "              Antigravity,", "              Gemini CLI, Pi",
    "Desktop apps  Claude Code, Codex,", "              Antigravity,", "              Gemini CLI, Pi"]);
  const none = shown(tools(null, null), 200)[0];
  assert.match(none, /CLI agents  None found\. Install one/);
  assert.doesNotMatch(none, /Not found|Desktop apps/);
  assert.deepEqual(shown(tools("/bin/x", null), 40, true), ["Project: /work/a project", "CLI agents: Claude Code, Codex, Antigravity, Gemini CLI, Pi"]);
  const long = [];
  showDiscovery({ info: (text) => long.push(text) }, tools("/bin/x", null), 40, "/" + "x".repeat(70));
  assert.ok(long[0].split("\n").every((line) => line.length <= 35));
  assert.equal(long[0].split("CLI agents")[0].replace("Project", "").replace(/\s/g, ""), "/" + "x".repeat(70));
});

test("only paths inside the home folder are shortened", () => {
  assert.equal(homePath("/no/home/work/app", "/no/home"), "~/work/app");
  assert.equal(homePath("/no/home", "/no/home"), "~");
  assert.equal(homePath("/no/home/..app", "/no/home"), "~/..app");
  assert.equal(homePath("/no/homework", "/no/home"), "/no/homework");
  assert.equal(homePath("/srv/app", "/"), "/srv/app");
});
