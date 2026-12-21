import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { dispatch } from "../lib/dispatch.mjs";
import { launchPlan, selectSeat } from "../lib/launch-plan.mjs";
import { changeAssignments, launchFacts } from "../lib/launch-state.mjs";
import { executeReview, review } from "../lib/review.mjs";
import { draftLink } from "../lib/tools.mjs";
import { JOIN } from "../lib/setup.mjs";
import { writeJson } from "../lib/project.mjs";
import { CANCEL } from "../lib/ui.mjs";
import { fixture, fakeAgent, eventually } from "./fixture.mjs";
import { ok, stop, git } from "./helpers.mjs";

const cli = { tool: "codex", interface: "cli" };
const desktop = { tool: "claude", interface: "desktop" };
const capabilities = { cli: { codex: "argv" }, desktop: { claude: () => true, codex: () => true, agy: () => true } };

async function team(t, mappings, supplied = false) {
  const f = await fixture({ prepare: false, args: ["--worktrees-dir", "../team 空 & # +",
    ...(supplied ? ["--objective", "A private query for approval"] : ["--defer-brief"])] });
  t.after(f.cleanup);
  const home = process.env.HOME;
  process.env.HOME = f.home;
  t.after(() => { process.env.HOME = home; });
  const file = fakeAgent(f);
  writeJson(path.join(f.home, ".config/huddle/config.json"), { mappings });
  ok(f.cli(f.setup));
  const planOptions = { discovery: { search: f.bin, handlers: { claude: "mock1", codex: "mock2", antigravity: "mock3" } }, capabilities };
  const again = () => launchPlan(f.root, planOptions);
  const plan = await again();
  const urls = [];
  const tabs = [];
  const shown = [];
  const choices = [];
  const deps = { planOptions, interval: 30,
    ui: { info: (line) => shown.push(line), show: (lines) => shown.push(...lines),
      select: async ({ initial, options, message }) => {
        shown.push(message);
        const next = choices.length ? choices.shift() : initial;
        assert.ok(options.some((o) => o.value === next && !o.disabled), JSON.stringify(options));
        return next;
      }, close() {} },
    open: (url) => { urls.push(url); return { status: "requested" }; },
    adapter: { name: "test", capabilities: { tabs: true, splits: true }, open: (request) => {
      tabs.push(request); return { status: "requested" };
    } },
  };
  const publish = () => ok(f.raw(f.root, ["brief", "-"], { input: "Approved after revision\n" }));
  return { f, plan, again, deps, urls, tabs, shown, choices, publish, file };
}

test("all draft templates encode values independently, including manual folder selection", () => {
  const cwd = "/private/空 & # +/agent";
  for (const [id, base, folder, arg] of [["codex", "codex://threads/new", "path", "prompt"],
    ["claude", "claude://code/new", "folder", "q"], ["agy", "antigravity://open", null, "prompt"]]) {
    const url = new URL(draftLink(id, cwd, JOIN));
    assert.equal(url.href.split("?")[0], base);
    assert.equal(url.searchParams.get(arg), JOIN);
    if (folder) assert.equal(url.searchParams.get(folder), cwd);
    assert.equal(url.searchParams.size, folder ? 2 : 1);
    assert.equal(url.hash, "");
  }
});

test("review defaults to Cancel. Approval opens one draft at a time and only verified local targets", async (t) => {
  const { f, plan, again, deps, urls, choices, shown } = await team(t,
    { facilitator: desktop, ada: desktop, bo: { tool: "agy", interface: "desktop" } }, true);
  await review(plan, {}, null, deps);
  assert.deepEqual(urls, []);
  assert.equal(fs.existsSync(path.join(f.round.dir, "_launch")), false);
  choices.push("now", CANCEL);
  await review(plan, {}, null, deps);
  assert.equal(urls.length, 2);
  assert.equal(new URL(urls[0]).searchParams.get("folder"), f.root);
  assert.equal(new URL(urls[1]).protocol, "antigravity:");
  assert.doesNotMatch(urls.join(" "), /private query|approval/);
  assert.match(shown.join("\n"), /Select folder manually/);
  assert.match(shown.join("\n"), /Worktree off/);
  const second = await again();
  assert.deepEqual(second.manifest.seats.map((s) => [s.launchStatus, s.checkedIn]), [["requested", false], [null, false], ["requested", false]]);
  choices.push("now", "replace");
  await review(second, { seat: "ada" }, null, deps);
  assert.equal(urls.length, 3);
  assert.equal(new URL(urls[2]).searchParams.get("folder"), f.round.roots.ada);
  assert.equal(new URL(urls[2]).searchParams.get("q"), JOIN);
  assert.ok((await again()).manifest.seats.every((s) => !s.checkedIn));
  const fallback = await launchPlan(f.root, { capabilities, discovery: { handlers: {}, search: "" } });
  assert.ok(fallback.manifest.seats.every((s) => !s.detected && s.promptDelivery === "paste"));
  await assert.rejects(dispatch(fallback, "ada", "desktop", { retry: true }, { ...deps, planOptions: { capabilities, discovery: { handlers: {}, search: "" } } }), /handler/);
});

test("a staged review has no listener, waits for approved bytes and skips a member who joined", async (t) => {
  const { f, plan, deps, tabs, choices, publish, file } = await team(t, { facilitator: cli, ada: cli, bo: cli });
  choices.push("stage");
  const active = review(plan, { layout: "splits" }, null, deps);
  await eventually(() => tabs.length);
  assert.equal(tabs.length, 1);
  assert.deepEqual(tabs[0], { label: "r1 · facilitator", cwd: f.root, argv: [file, "--no-daemon", JOIN], layout: "split",
    env: { BOARD_URL: f.project.url, BOARD_PROFILE: "facilitator" } });
  assert.equal(launchFacts(f.round, "ada").staged, true);
  assert.equal(fs.existsSync(path.join(f.round.dir, "_watch.json")), false);
  assert.equal(fs.existsSync(path.join(f.round.dir, "facilitator.json")), false);
  f.board(f.round.roots.bo, "check");
  publish();
  await active;
  assert.deepEqual(tabs.map((s) => s.env.BOARD_PROFILE), ["facilitator", "ada"]);
  assert.equal(launchFacts(f.round, "ada").staged, false);
  assert.equal(fs.readFileSync(path.join(f.round.dir, "phase"), "utf8"), "kickoff");
  assert.equal(fs.existsSync(path.join(f.round.dir, "timing.json")), false);
});

test("cancellation, changed assignment, and switch of current round invalidate foreground consent", async (t) => {
  const { f, plan, again, deps, tabs, publish } = await team(t, { facilitator: { tool: null, interface: "existing" }, ada: cli, bo: cli });
  const staged = (p, signal) => executeReview(p, p.manifest.seats, { staged: true }, deps.ui, { ...deps, signal });
  const waiting = () => eventually(() => launchFacts(f.round, "ada").staged);
  const cancel = new AbortController();
  const first = staged(plan, cancel.signal);
  await waiting();
  cancel.abort();
  await first;
  assert.equal(launchFacts(f.round, "ada").staged, false);
  const second = staged(plan);
  await waiting();
  changeAssignments(f.round, { ...plan.team, bo: desktop });
  await assert.rejects(second, /changed/);
  changeAssignments(f.round, plan.team);
  const third = staged(await again());
  await waiting();
  const project = f.project;
  const file = path.join(f.root, ".board/project.json");
  writeJson(file, { ...project, current: "r2" });
  await assert.rejects(third, /changed/);
  writeJson(file, project);
  publish();
  assert.deepEqual(tabs, []);
  assert.ok((await again()).manifest.seats.every((s) => !s.staged && !s.launchStatus));
});

test("launch edits are explicit, do not change defaults, and manual steps do not arm a later launch", async (t) => {
  const { f, plan, again, deps, choices, tabs, publish } = await team(t, { facilitator: cli, ada: cli, bo: cli });
  const file = path.join(f.home, ".config/huddle/config.json");
  const personal = fs.readFileSync(file);
  choices.push("edit", "bo", "existing", CANCEL);
  await review(plan, {}, null, deps);
  assert.equal(selectSeat(await again(), "bo").interface, "cli");
  choices.push("edit", "bo", "existing", "save");
  await review(plan, {}, null, deps);
  assert.equal(selectSeat(await again(), "bo").interface, "existing");
  assert.deepEqual(fs.readFileSync(file), personal);
  choices.push("steps");
  await review(await again(), {}, null, { ...deps, adapter: null });
  publish();
  assert.deepEqual(tabs, []);
});

test("open everyone now, handle failed and uncertain starts, and limit retries to one seat", async (t) => {
  const { f, plan, again, deps, tabs, urls, shown, choices } = await team(t, { facilitator: desktop, ada: cli, bo: cli });
  deps.open = (url) => { urls.push(url); return { status: "uncertain", reason: "timeout" }; };
  const open = deps.adapter.open;
  deps.adapter.open = (req) => req.env.BOARD_PROFILE === "bo" ? { status: "failed", reason: "No slot" } : open(req);
  choices.push("now");
  await review(plan, {}, null, deps);
  assert.equal(tabs.length, 1);
  assert.equal(urls.length, 1);
  assert.match(shown.join("\n"), /Status .*uncertain/);
  const after = await again();
  assert.deepEqual(after.manifest.seats.map((s) => s.launchStatus), ["uncertain", "requested", "failed"]);
  assert.equal(after.manifest.briefStatus, "awaiting_user");
  assert.equal(fs.existsSync(path.join(f.round.dir, "brief.md")), false);
  await assert.rejects(dispatch(plan, "ada", "adapter", {}, deps), /changed/);
  choices.push("now", CANCEL);
  await review(after, { seat: "bo" }, null, deps);
  assert.equal(launchFacts(f.round, "bo").attempts.length, 1);
  deps.adapter.open = open;
  choices.push("now", "retry");
  await review(after, { seat: "bo" }, null, deps);
  assert.deepEqual(tabs.map((r) => r.env.BOARD_PROFILE), ["ada", "bo"]);
  assert.equal(urls.length, 1);
});

test("stale checkout, tool, assignment and Board all prevent dispatch after review", async (t) => {
  const { f, plan, deps, tabs, file } = await team(t, { facilitator: cli, ada: cli, bo: cli });
  const attempt = () => dispatch(plan, "ada", "adapter", {}, deps);
  const dir = f.round.roots.ada;
  git(dir, "switch", "-c", "other-branch");
  await assert.rejects(attempt(), /changed|checkout/);
  git(dir, "switch", f.round.branches.ada);
  changeAssignments(f.round, { ...plan.team, ada: desktop });
  await assert.rejects(attempt(), /changed/);
  changeAssignments(f.round, plan.team);
  fs.renameSync(file, file + ".missing");
  await assert.rejects(attempt(), /changed/);
  fs.renameSync(file + ".missing", file);
  stop(f.project.boardPid);
  await eventually(() => { try { process.kill(f.project.boardPid, 0); return false; } catch { return true; } });
  await assert.rejects(attempt(), /unavailable|Board/);
  assert.deepEqual(tabs, []);
  assert.equal(launchFacts(f.round, "ada").attempts.length, 0);
});

test("a historical check-in cannot clear a newer draft for the same app", async (t) => {
  const { f, again, deps, urls } = await team(t, { facilitator: cli, ada: desktop, bo: desktop }, true);
  f.board(f.round.roots.ada, "check");
  await dispatch(await again(), "ada", "desktop", { retry: true }, deps);
  await assert.rejects(dispatch(await again(), "bo", "desktop", {}, deps), /unsent draft for ada/);
  assert.equal(urls.length, 1);
  f.board(f.round.roots.ada, "check");
  await dispatch(await again(), "bo", "desktop", {}, deps);
  assert.equal(urls.length, 2);
});
