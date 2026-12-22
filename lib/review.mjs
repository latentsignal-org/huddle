import { setTimeout as pause } from "node:timers/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { current as currentPhase } from "./council.mjs";
import { dispatch, otherDraft, unchanged } from "./dispatch.mjs";
import { assignments, changeAssignments, stageStarts } from "./launch-state.mjs";
import { currentProject, describe, individual, launchPlan, pasteLines, readinessLabel, selectSeat, snapshot } from "./launch-plan.mjs";
import { accessGuide } from "./access.mjs";
import { cost, retryReview } from "./run.mjs";
import { locked, readRecord } from "./state.mjs";
import { cancel, chooseTool } from "./team-ui.mjs";
import { rexAdapter, rexHint } from "./rex.mjs";
import { tmuxAdapter } from "./tmux.mjs";
import { display, handoff, toolLabel } from "./tools.mjs";
import { CANCEL, createUi } from "./ui.mjs";

function method(row, adapter, plan) {
  if (row.blocked || row.busy || row.staged) return null;
  if (row.promptDelivery === "prefill") return "desktop";
  if (adapter && (row.argv || adapter.command?.(row, plan.tools))) return "adapter";
  return null;
}

function preview(ui, plan, rows, adapter, layout) {
  const { mode, round, primary, briefStatus } = plan.manifest;
  const lines = [(mode === "council" ? "Council" : "Swarm") + " " + round + " · " + primary];
  if (adapter?.name === "rex") lines.push(adapter.replacing ?
    "Rex · replace only the closed pane for " + adapter.replacing + " in the existing tab." :
    "Rex · native splits in " + (adapter.inside ? "a new tab in this session" : "a new local session"), adapter.destination);
  else if (adapter) lines.push(adapter.name + " · " + (layout === "tabs" ? "New windows" : "New splits"));
  else lines.push("Use individual terminals for CLI agents.");
  if (briefStatus === "awaiting_user") lines.push("Start with the facilitator. Members may also join early and listen during kickoff.");
  for (const row of rows) {
    const route = method(row, adapter, plan);
    const interactive = route === "adapter" && !row.argv;
    const steps = adapter?.replacing === row.seat && route === "adapter" ? "Open " + toolLabel(row) + " in a replacement split. The other panes stay open." :
      row.retry ? readinessLabel(row) + " · check the existing session before retrying." :
      interactive ? "Experimental · open Antigravity CLI with the seat's interactive join prompt." :
      route === "desktop" ? handoff(row.tool) : route === "adapter" ? (row.promptDelivery === "paste" ?
        "Open CLI and paste the join instruction." : "Open an interactive CLI.") : individual(row);
    lines.push(row.seat + " · " + toolLabel(row) + " · " + row.cwd, "  " + steps, ...(interactive ? [] : pasteLines(row)));
  }
  lines.push(accessGuide(plan.cfg, rows.some((row) => row.role === "worker")), cost);
  ui.show(lines.map(display));
}

// Never create a Board reader for this wait. Durable publication and its digest
// are both checked by council.load. No action list is deserialized on restart.
async function awaitBrief(plan, signal, interval) {
  const { cfg, project } = plan;
  const roster = (round) => [round.project, round.runtime, round.seats, round.roots, round.branches, round.assignments];
  while (true) {
    signal.throwIfAborted();
    const saved = readRecord(path.join(cfg.primary, ".board", "project.json"));
    const round = readRecord(path.join(cfg.dir, "config.json"));
    if (saved?.id !== project.id || saved.current !== cfg.round || saved.pending || saved.url !== project.url ||
        !round || !isDeepStrictEqual(roster(cfg), roster(round)) || !isDeepStrictEqual(assignments(cfg), plan.team)) {
      throw Error("The project or team changed. Pending launches canceled.");
    }
    if (round.briefStatus === "ready" || currentPhase(cfg) !== "kickoff") {
      const latest = currentProject(cfg.primary);
      if (latest.cfg.round !== cfg.round || latest.cfg.briefStatus !== "ready") throw Error("The round changed before approval.");
      return;
    }
    await pause(interval, null, { signal });
  }
}

async function replacement(ui, plan, row) {
  const prior = otherDraft(plan, row);
  if (!prior) return {};
  const answer = await ui.select({ message: "Has the draft for " + prior.seat + " been sent or saved?",
    options: [{ value: "replace", label: "Yes, open the next draft for " + row.seat }, cancel], initial: CANCEL });
  return answer === "replace" ? { replace: prior.id } : null;
}

// Run exactly the foreground choices. Skip an agent who joined, started or
// became busy during review. A changed plan cancels the remaining group.
export async function executeReview(plan, chosen, { staged = false, retry = false, layout = "tabs" } = {}, ui, deps = {}) {
  const { cfg } = plan;
  const { adapter, interval = 1000, planOptions = {} } = deps;
  const controller = new AbortController();
  const signals = ["SIGINT", "SIGHUP", "SIGTERM"];
  const abort = () => controller.abort();
  for (const s of signals) process.on(s, abort);
  const signal = deps.signal ? AbortSignal.any([controller.signal, deps.signal]) : controller.signal;
  const results = [];
  let waiting;
  const group = chosen.filter((s) => method(s, adapter, plan) && (!s.retry || retry));
  const later = staged ? group.filter((s) => s.role === "member") : [];
  const start = async (row, token) => {
    signal.throwIfAborted();
    const now = unchanged(plan, await launchPlan(cfg.primary, planOptions));
    const latest = selectSeat(now, row.seat);
    if (latest.busy || (latest.staged && !token) || (latest.retry && !retry) ||
        plan.revisions.get(row.seat) !== now.revisions.get(row.seat)) {
      ui.info(row.seat + " · skip · " + readinessLabel(latest));
      return;
    }
    const prior = await replacement(ui, now, latest);
    if (!prior) return ui.info("Kept the existing draft. Skipped " + row.seat + ".");
    const route = method(row, adapter, plan);
    const result = await dispatch(plan, row.seat, route,
      { ...prior, retry, token, requireBrief: Boolean(token), layout: layout === "tabs" ? "tab" : "split" }, { ...deps, signal });
    results.push({ seat: row.seat, ...result });
    ui.info(display([row.seat, result.status, result.reason, result.nextStep].filter(Boolean).join(" · ")));
    if (route === "adapter" && adapter.stopOnFailure && result.status !== "requested") {
      throw Error("Stopped the remaining launches. Check the panes already opened before retrying.");
    }
    if (result.status === "uncertain") {
      const checked = await launchPlan(cfg.primary, planOptions);
      ui.info("Status · " + readinessLabel(selectSeat(checked, row.seat)) + ". Check the session before retrying.");
    }
  };
  try {
    signal.throwIfAborted();
    if (later.length) waiting = stageStarts(cfg, later.map((s) => s.seat), () => unchanged(plan, snapshot(cfg.primary, true, planOptions)));
    for (const row of group.filter((s) => !later.includes(s))) await start(row);
    if (later.length) {
      await adapter?.report?.(ui, signal);
      ui.info("Waiting for the approved brief in this terminal. Ctrl+C cancels remaining launches. Opened sessions stay open.");
      await awaitBrief(plan, signal, interval);
      for (const row of later) await start(row, waiting.token);
    }
    await adapter?.report?.(ui, signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    results.canceled = true;
    ui.info("Canceled the remaining launches. Opened sessions stay open.");
  } finally {
    for (const s of signals) process.removeListener(s, abort);
    waiting?.close();
  }
  return results;
}

async function edit(ui, rows, plan, selected, changes, adapter, layout) {
  const options = rows.map((s) => ({ value: s.seat, disabled: s.busy || s.staged || s.blocked,
    label: s.seat + " · " + toolLabel(s) + (selected.has(s.seat) ? "" : " · skipped") }));
  if (adapter?.capabilities.tabs && adapter.capabilities.splits) {
    options.push({ value: "_layout", label: "Switch to " + (layout === "tabs" ? "splits" : "tabs") });
  }
  const pick = await ui.select({ message: "Which assignment should change?", options: [...options, cancel], initial: CANCEL });
  if (pick === CANCEL) return layout;
  if (pick === "_layout") return layout === "tabs" ? "splits" : "tabs";
  const row = rows.find((s) => s.seat === pick);
  const choice = await ui.select({ message: "Choose how " + pick + " joins this round.", initial: CANCEL, options: [
    { value: "skip", label: selected.has(pick) ? "Skip this agent for this review" : "Include this agent again" },
    { value: "tool", label: "Change tool or interface" }, { value: "existing", label: "Use an existing chat" }, cancel,
  ] });
  if (choice === "skip") {
    if (selected.has(pick)) selected.delete(pick);
    else selected.add(pick);
  } else if (choice !== CANCEL) {
    const assignment = choice === "existing" ? { tool: row.tool, interface: "existing" } : await chooseTool(ui, pick, row, plan.tools);
    if (assignment !== CANCEL) {
      changes[pick] = assignment;
      selected.add(pick);
    }
  }
  return layout;
}

export async function review(original, flags, io, deps = {}) {
  const ui = deps.ui ?? await createUi(io);
  let { adapter, planOptions = {} } = deps;
  let layout = flags.layout ?? original.settings.layout ?? "tabs";
  const { primary } = original.cfg;
  const changes = {};
  const names = flags.seat ? [selectSeat(original, flags.seat).seat] : original.manifest.seats.map((s) => s.seat);
  const selected = new Set(names);
  try {
    if (original.legacy || !original.online) return ui.show(describe(original));
    const explicitRex = flags.terminal === "rex";
    const insideRex = !flags.terminal && rexHint(layout, deps.rexOptions);
    if (adapter === undefined && (explicitRex || insideRex)) {
      if (flags.layout === "tabs") throw Error("Rex uses one tab with native splits. Omit --layout or use --layout splits.");
      layout = "splits";
      try { adapter = rexAdapter(original.cfg, { ...deps.rexOptions, seat: flags.seat }); }
      catch (error) {
        if (explicitRex) throw error;
        ui.info(display(error.message));
        adapter = null;
      }
    }
    if (adapter === undefined && (flags.terminal === "tmux" || (!flags.terminal && layout !== "manual"))) adapter = tmuxAdapter();
    if (adapter && ((flags.terminal && flags.terminal !== adapter.name) || !adapter.capabilities[layout])) adapter = null;
    if ((flags.terminal || flags.layout) && !adapter) ui.info("This terminal or layout is unavailable. Use the individual steps below.");
    while (true) {
      const current = unchanged(original, await launchPlan(primary, planOptions));
      const plan = snapshot(primary, true, { ...planOptions, choices: changes });
      const rows = names.map((n) => selectSeat(plan, n));
      const chosen = rows.filter((s) => selected.has(s.seat));
      const edited = Object.keys(changes).length > 0;
      const launchable = chosen.filter((s) => method(s, adapter, plan) && (!s.retry || flags.seat === s.seat));
      preview(ui, plan, chosen, adapter, layout);
      const defer = plan.manifest.briefStatus === "awaiting_user" && !flags.seat && launchable.some((s) => s.role === "member");
      const options = [];
      if (defer) options.push({ value: "stage", label: "Facilitator first, then members after approval" });
      if (launchable.length) options.push({ value: "now", label: flags.seat ? "Open " + flags.seat :
        defer ? "Open everyone now" : "Open selected agents now" });
      if (edited) options.push({ value: "save", label: "Save assignments for this round only" });
      options.push({ value: "edit", label: "Edit tools, interfaces or agents to open" },
        { value: "steps", label: "Show individual commands and manual instructions" }, cancel);
      const answer = await ui.select({ message: edited ? "Save these assignments to this round before opening?" :
        "How would you like to proceed?", options, initial: CANCEL });
      if (answer === CANCEL) return;
      if (answer === "edit") {
        layout = await edit(ui, rows, plan, selected, changes, adapter, layout);
        continue;
      }
      if (answer === "steps") return ui.show(describe(current, names.filter((n) => selected.has(n)).map((n) => selectSeat(current, n))));
      const retry = answer === "now" && Boolean(flags.seat && launchable[0]?.retry);
      if (retry && !await retryReview(ui, launchable[0], adapter?.replacing === flags.seat)) return;
      if (edited) {
        locked(original.cfg.dir, "launch", () => {
          const now = unchanged(current, snapshot(primary, true, planOptions));
          for (const name of Object.keys(changes)) {
            const row = selectSeat(now, name);
            if (row.busy || row.staged || row.blocked || now.revisions.get(name) !== plan.revisions.get(name)) throw Error("Assignment changed during review.");
          }
          changeAssignments(now.cfg, { ...now.team, ...changes });
        });
      }
      const final = await launchPlan(primary, planOptions);
      if (answer === "save") return ui.show(describe(final));
      unchanged(plan, final);
      if (final.cfg.round !== plan.cfg.round || final.cfg.project !== plan.cfg.project ||
          !isDeepStrictEqual({ ...current.team, ...changes }, final.team)) throw Error("Review the changed round again.");
      for (const name of selected) {
        if (plan.revisions.get(name) !== final.revisions.get(name)) throw Error(name + " changed during review. Check status first.");
      }
      return await executeReview(final, [...selected].map((n) => selectSeat(final, n)),
        { staged: answer === "stage", retry, layout }, ui, { ...deps, adapter });
    }
  } finally { ui.close(); }
}
