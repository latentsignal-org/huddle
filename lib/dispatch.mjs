// Dispatch is the only path from a reviewed action to an OS process. The last
// checks and a short reservation run together. Never hold a lock for a chat.
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import { childEnv } from "./child-env.mjs";
import { commands } from "./activity.mjs";
import { launchPlan, selectSeat, snapshot } from "./launch-plan.mjs";
import { assignments, launchFacts, recordResult, reserve } from "./launch-state.mjs";
import { readJoin, seatHome } from "./round.mjs";
import { locked, processStart } from "./state.mjs";
import { draftLink, handoff } from "./tools.mjs";
import { checkSeat } from "./verify.mjs";

const changed = "The round, tool or checkout changed. Review the current launch plan again.";
const recover = "Check the existing session and status before retrying this agent.";

export function unchanged(review, latest) {
  if (review.signature !== latest.signature) throw Error(changed);
  if (!latest.online) throw Error("The Board is unavailable. Run " + commands(latest.cfg.primary).cli + " resume in the original project folder.");
  return latest;
}

export function otherDraft(plan, row) {
  if (row.interface !== "desktop") return null;
  // A previous check-in cannot prove a later draft was sent. Use the latest
  // non-failed request to this app even after a change of assignment.
  const pending = [];
  for (const other of plan.manifest.seats) {
    if (other.seat === row.seat) continue;
    const last = launchFacts(plan.cfg, other.seat).attempts.findLast((a) =>
      a.method === "desktop" && a.tool === row.tool && a.status !== "failed");
    if (!last) continue;
    const joined = readJoin(seatHome(other.cwd, plan.cfg.mode, plan.cfg.round));
    if (!joined?.checkedAt || joined.checkedAt <= last.at) pending.push({ ...last, seat: other.seat });
  }
  const latest = pending.sort((a, b) => b.at.localeCompare(a.at))[0];
  if (latest) return { seat: latest.seat, id: latest.id };
  return null;
}

function eligible(review, plan, name, method, options, adapter) {
  const row = selectSeat(unchanged(review, plan), name);
  if (row.blocked) throw Error(row.reason);
  if (row.busy || (row.staged && !options.token)) throw Error(name + " is already starting, staged or listening. " + recover);
  if (plan.revisions.get(name) !== review.revisions.get(name)) throw Error(name + " changed since review. " + recover);
  if (row.retry && !options.retry) throw Error(name + " already joined or has a previous launch. " + recover);
  if (options.requireBrief && plan.manifest.briefStatus !== "ready") throw Error("Still waiting for a verified approved brief.");
  if (method === "desktop") {
    if (row.promptDelivery !== "prefill") throw Error(row.reason ?? "No approved desktop route.");
    const first = otherDraft(plan, row);
    if (first && first.id !== options.replace) throw Error("Check the unsent draft for " + first.seat + " before opening another.");
  } else if (!row.argv) {
    const argv = method === "adapter" && adapter.command?.(row, plan.tools);
    if (!argv) throw Error(row.reason ?? "Use the assigned interface for " + name + ".");
    return { ...row, argv };
  }
  return row;
}

function openLink(url) {
  const command = process.platform === "darwin" ? "/usr/bin/open" : "/usr/bin/xdg-open";
  const res = spawnSync(command, [url], { timeout: 8000, stdio: "ignore", killSignal: "SIGKILL" });
  if (res.error?.code === "ETIMEDOUT" || res.signal) return { status: "uncertain", reason: "The opener did not confirm delivery." };
  return res.status === 0 ? { status: "requested" } : { status: "failed", reason: "The system could not open this link." };
}

export function openInspector(project, open = openLink) {
  return open("http://127.0.0.1:" + project.port + "/");
}

function foreground(row, project, update) {
  const [file, ...args] = row.argv;
  const env = childEnv(row, project);
  let child;
  try { child = spawn(file, args, { cwd: row.cwd, stdio: "inherit", env, shell: false }); }
  catch { return { status: "failed", reason: "Could not start the CLI.", exitCode: 1 }; }
  return new Promise((resolve) => {
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
    const forward = (signal) => {
      // Ctrl+C already reaches the child in the same foreground group.
      if (signal === "SIGINT" && process.platform !== "win32") return;
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    };
    for (const signal of signals) process.on(signal, forward);
    let failed = false;
    let tracking;
    child.once("spawn", () => {
      try {
        update({ status: "requested", reason: "Started in this terminal.", nextStep: "Awaiting check-in.",
          process: { pid: child.pid, started: processStart(child.pid) } });
      } catch (e) { tracking = e; }
    });
    child.once("error", () => { failed = true; });
    child.once("close", (code, signal) => {
      for (const s of signals) process.removeListener(s, forward);
      const exitCode = failed || code < 0 ? 1 : code ?? (signal ? 128 + os.constants.signals[signal] : 1);
      const reason = failed ? "Could not start the CLI." : signal ? "Stopped by " + signal + "." : "CLI exited with status " + exitCode + ".";
      resolve({ status: tracking ? "uncertain" : failed || exitCode ? "failed" : "requested", reason, exitCode, nextStep: recover });
    });
  });
}

// Dependencies are injectable for isolated, offline tests. They are never read
// from project files, environment variables, user preferences or CLI flags.
export async function dispatch(review, name, method, options = {}, dependencies = {}) {
  const { cwd = review.cfg.primary, open = openLink, adapter, planOptions = {}, signal } = dependencies;
  if (!["here", "desktop", "adapter"].includes(method) || (method === "adapter" && !adapter)) throw Error("No available launch route.");
  const { cfg } = review;
  const latest = await launchPlan(cwd, planOptions);
  eligible(review, latest, name, method, options, adapter);
  signal?.throwIfAborted();
  const ticket = locked(cfg.dir, "launch", () => {
    const session = latest.sessions.find((s) => s.profile === name);
    const seen = checkSeat(session, cfg);
    if (seen.role !== session.role || seen.cwd !== session.root || seen.url !== latest.project.url ||
        seen.dir !== cfg.dir || !seen.recipe || !isDeepStrictEqual(seen.assignment, assignments(cfg)[name])) throw Error(changed);
    const final = snapshot(cwd, true, planOptions);
    const row = eligible(review, final, name, method, options, adapter);
    signal?.throwIfAborted();
    const id = reserve(cfg, row, method, options.token);
    return { row, id, project: final.project };
  }, 18000);
  const { row, id, project } = ticket;
  const update = (result) => recordResult(cfg, name, id, result);
  let result;
  try {
    signal?.throwIfAborted();
    if (method === "here") result = await foreground(row, project, update);
    if (method === "desktop") result = await open(draftLink(row.tool, row.cwd, row.joinPrompt));
    if (method === "adapter") result = await adapter.open({
      cwd: row.cwd, argv: row.argv, label: row.label, layout: options.layout,
      env: { BOARD_URL: project.url, BOARD_PROFILE: row.profile },
    }, row);
  } catch {
    result = { status: "uncertain", reason: "Launch interrupted before confirmation." };
  }
  if (!["failed", "uncertain", "requested"].includes(result?.status)) result = { status: "uncertain" };
  const nextStep = result.nextStep ?? (result.status !== "requested" ? recover :
    method === "desktop" ? handoff(row.tool) + " Awaiting check-in." : "Awaiting check-in.");
  const saved = { status: result.status, reason: result.reason ?? null, nextStep };
  update({ ...saved, process: null });
  return { ...saved, exitCode: result.exitCode };
}
