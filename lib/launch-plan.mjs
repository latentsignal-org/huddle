// Both entry points and all UIs use this plan. Only manifest is exported to
// integrations. The comparison key, OS handler and process details stay local.
import fs from "node:fs";
import path from "node:path";
import { accessGuide } from "./access.mjs";
import { commands, listenerFacts } from "./activity.mjs";
import { reachable } from "./delivery.mjs";
import { portState } from "./board-server.mjs";
import * as council from "./council.mjs";
import * as swarm from "./swarm.mjs";
import { sha } from "./evidence.mjs";
import { isProjectCheckout, listWorktrees } from "./git.mjs";
import { assignments, launchFacts } from "./launch-state.mjs";
import { nameError, roundError, teamError } from "./names.mjs";
import { boardUrl, locate, misplaced, readJson, roundDir } from "./project.mjs";
import { readJoin, seatHome } from "./round.mjs";
import { humanLines, ref } from "./text.mjs";
import { JOIN, joinInstruction } from "./setup.mjs";
import { kitDigest, runtimeInfo } from "./runtime.mjs";
import { verifyLaunchers } from "./verify.mjs";
import { discover, display, handoff, invocation, isAssignment, preferences, toolLabel, verified } from "./tools.mjs";

const invalid = "This round is no longer current or open. Check status in the original project folder.";
const fallback = { tool: null, interface: "manual" };

export function currentProject(cwd) {
  const located = locate(cwd);
  const { project, primary } = located;
  if (located.kind === "seat" || located.kind === "linked" || located.cwd !== primary) {
    throw Error("Use the original project folder for launch. Return to " + display(primary) + ".");
  }
  if (located.kind !== "initialized") throw Error("Run " + commands().home + " in " + display(primary) + " to finish setup first.");
  if (misplaced(located)) throw Error(misplaced(located));
  const round = project.current;
  const entry = project.rounds?.[round];
  if (!entry || roundError(round) || !["council", "swarm"].includes(entry.mode) || project.pending ||
      project.primary !== primary || project.url !== boardUrl(project.port)) throw Error(invalid);
  const mode = entry.mode;
  const dir = roundDir(primary, mode, round);
  if (dir !== entry.dir || fs.realpathSync(dir) !== dir) throw Error(invalid);
  const api = mode === "council" ? council : swarm;
  const cfg = api.load(dir);
  const phase = mode === "council" ? council.current(cfg) : null;
  const members = mode === "council" ? cfg.seats : [cfg.lead, ...cfg.workers];
  if (cfg.primary !== primary || cfg.project !== project.id || cfg.mode !== mode || cfg.round !== round ||
      cfg.runtime !== entry.runtime || phase === "closed" || (mode === "swarm" && swarm.ended(cfg)) ||
      (mode === "council" ? cfg.facilitator !== "facilitator" || cfg.roots.facilitator !== primary : cfg.roots.observer !== primary) ||
      (cfg.layout === 2 && teamError({ mode, members, lead: cfg.lead }))) throw Error(invalid);
  const context = readJson(path.join(primary, ".board", "context.json"));
  if (context?.round !== round || context.dir !== dir || context.mode !== mode || context.root !== primary ||
      context.primary !== primary || context.profile !== (cfg.facilitator ?? "observer")) throw Error(invalid);
  if (cfg.layout === 2) {
    const { runtime } = cfg;
    const marker = runtimeInfo(runtime);
    if (path.dirname(runtime) !== path.join(primary, ".board", "runtime") || fs.realpathSync(runtime) !== runtime ||
        !entry.kit?.digest || marker?.digest !== entry.kit.digest || kitDigest(runtime) !== entry.kit.digest) {
      throw Error("The pinned runtime has changed. Restore the kit that opened this round before launching.");
    }
  }
  const sessions = api.sessions(cfg).filter((s) => s.role !== "observer");
  return { located, project, cfg, phase, sessions };
}

function checkoutIssue(session, cfg, registered, commonDir) {
  const { root, profile } = session;
  try {
    const wt = registered.find((w) => w.path === root);
    if (!wt || wt.bare || !path.isAbsolute(root) || fs.realpathSync(root) !== root || !isProjectCheckout(root, commonDir) ||
        (cfg.layout === 2 && (wt.branch ?? "(detached)") !== cfg.branches[profile])) {
      return "Restore the registered checkout and its branch before starting " + profile + ".";
    }
    if (cfg.layout === 2) verifyLaunchers(session, cfg);
    if (fs.realpathSync(session.prompt) !== session.prompt || !fs.statSync(session.prompt).isFile()) {
      return "Restore the prompt for " + profile + ".";
    }
    return null;
  } catch { return "Restore the original checkout and launcher for " + profile + "."; }
}

// Detect replacements (including a changed symlink target) between review and launch.
function executableIdentity(file) {
  if (!file) return null;
  const { dev, ino, size, mtimeMs } = fs.statSync(file);
  return [file, fs.realpathSync(file), dev, ino, size, mtimeMs];
}

function route(assignment, tools, capabilities) {
  if (!isAssignment(assignment)) throw Error("Unknown tool assignment. Review this round's team.");
  const { tool: id, interface: kind } = assignment;
  const tool = tools.find((t) => t.id === id);
  const cli = kind === "cli";
  const desktop = kind === "desktop";
  const detected = Boolean(cli ? tool?.file : desktop && tool?.handler);
  const argv = cli ? invocation(tool, capabilities.cli[id], JOIN) : null;
  const prefill = desktop && detected && capabilities.desktop[id]?.(tool.handler) === true;
  const reason = cli && !detected ? tool?.warning ?? "CLI missing. Install it or join manually." :
    cli && !argv ? "Interactive startup is unverified. Join manually." :
    desktop && !detected ? "No registered desktop handler. Join manually." :
    desktop && !prefill ? "Draft behavior is unverified. Join manually." : null;
  return { ...assignment, detected, argv, reason, promptDelivery: prefill ? "prefill" : argv ? capabilities.cli[id] : "paste",
    folderSelection: argv || (prefill && id === "codex") ? "targeted" : prefill && id === "claude" ? "confirm" : "manual" };
}

export function snapshot(cwd, online, { capabilities = verified, discovery, choices } = {}) {
  const { located, project, cfg, phase, sessions } = currentProject(cwd);
  const { mode, round, primary } = cfg;
  const { settings, warning } = preferences();
  const legacy = cfg.layout !== 2;
  const tools = discover(settings, discovery);
  const team = assignments(cfg);
  const registered = listWorktrees(primary);
  const keys = [];
  const revisions = new Map();
  const seats = sessions.map((session) => {
    const { profile: seat, role, root } = session;
    if (seat !== "facilitator" && nameError(seat) && !(legacy && seat === "lead")) throw Error(invalid);
    const assignment = choices?.[seat] ?? team[seat] ?? fallback;
    const selected = route(assignment, tools, capabilities);
    const tool = tools.find((t) => t.id === selected.tool);
    const issue = checkoutIssue(session, cfg, registered, located.repo.commonDir);
    const blocked = issue ?? (legacy ? "Legacy round. Follow the original pinned instructions." :
      !online ? "Board unavailable. Use " + commands(primary).cli + " resume from the primary checkout." :
      warning && selected.interface === "cli" ? "Invalid preferences. Fix them before starting a CLI." : null);
    const launch = launchFacts(cfg, seat);
    const attempt = launch.attempts.at(-1);
    const joined = !issue && readJoin(seatHome(root, mode, round));
    const l = !issue && listenerFacts(cfg, seat);
    const listener = !l ? "unknown" : !online && reachable(l.status) ? "stale" : l.status;
    revisions.set(seat, JSON.stringify([attempt?.id, attempt?.status, joined?.checkedAt, l.heartbeat, l.status]));
    const busy = Boolean(l.active || listener === "processing" || launch.starting);
    const retry = Boolean(attempt || joined || listener === "stale");
    const unsafe = blocked ?? (l.error ? "Recover the saved listener state before dispatch." : null);
    keys.push([seat, role, root, session.command, cfg.branches?.[seat], assignment,
      selected.interface === "cli" ? executableIdentity(tool?.file) : selected.interface === "desktop" ? tool.handler : null,
      selected.promptDelivery, issue]);
    const joinPrompt = !legacy && selected.promptDelivery === "paste" ? joinInstruction(cfg, seat, selected.tool) : JOIN;
    return { seat, label: round + " · " + seat, role, profile: seat, cwd: root, ...selected, joinPrompt,
      launchStatus: attempt?.status ?? null, checkedIn: Boolean(joined), listener,
      ...(unsafe ? { argv: null, promptDelivery: "paste", folderSelection: "manual", reason: unsafe } : {}),
      blocked: Boolean(unsafe), busy, retry, staged: launch.staged };
  });
  const signature = sha(JSON.stringify([project.id, mode, round, primary, project.url, cfg.runtime, cfg.threads?.welcome, keys]));
  const briefStatus = mode === "swarm" ? null : legacy || cfg.briefStatus === "ready" ? "ready" : "awaiting_user";
  return { cfg, project, sessions, tools, settings, warning, team, signature, online, legacy, revisions,
    manifest: { version: 1, mode, round, phase, briefStatus, primary, seats } };
}

export async function launchPlan(cwd, options = {}) {
  const { project } = currentProject(cwd);
  const held = await portState(project.primary, project.port);
  const result = snapshot(cwd, held.state === "ours", options);
  if (project.id !== result.project.id || project.current !== result.project.current || project.url !== result.project.url) throw Error(invalid);
  return result;
}

export function selectSeat(plan, name) {
  const { seats } = plan.manifest;
  const row = seats.find((s) => s.seat === name);
  if (!row) throw Error("Unknown agent " + display(name) + ". Choose " + seats.map((s) => s.seat).join(", ") + " or use " + commands().cli + " run.");
  return row;
}

export function readinessLabel(row) {
  if (row.blocked) return row.reason;
  if (row.listener === "listening") return "Listening";
  if (row.listener === "processing") return "Processing a recent batch · keep the existing chat open";
  if (row.busy) return "Starting or reconnecting · check the existing session";
  if (row.staged) return "Waiting in the foreground review";
  if (row.listener === "stale") return "Listener stale · resume the chat";
  if (!row.checkedIn && row.launchStatus === "requested") return "Awaiting check-in · check the original pane for approval prompts";
  if (row.checkedIn) return "Joined · resume the existing chat";
  if (row.launchStatus) return row.launchStatus + " · check the existing session";
  return row.reason ?? "Not joined";
}

export function individual(row, cli = commands().cli) {
  if (row.blocked) return row.reason;
  if (row.busy || row.staged) return readinessLabel(row);
  const hint = row.retry ? "Return to this agent first. Retry only if stopped. " : "";
  if (row.argv) return hint + cli + " run " + row.seat + (row.promptDelivery === "paste" ? " · paste the join instruction" : "");
  if (row.promptDelivery === "prefill") return hint + cli + " launch --open --seat " + row.seat + " · " + handoff(row.tool);
  const how = row.interface === "existing" ? "Return to the existing chat in this folder" :
    row.interface === "desktop" ? "Open this folder in the app" : "Open a chat in this folder";
  return hint + (row.reason ? row.reason + " " : "") + how + " and paste the join instruction." +
    (row.interface === "desktop" ? " " + handoff(row.tool) : "");
}

export function pasteLines(row) {
  return row.promptDelivery === "paste" && !row.blocked && !row.busy && !row.staged ? ["  " + row.joinPrompt] : [];
}

export function describe(plan, seats = plan.manifest.seats) {
  const { mode, round, primary, phase, briefStatus } = plan.manifest;
  const cli = commands().cli;
  const lines = [(mode === "council" ? "Council" : "Swarm") + " " + round +
    (phase ? " · " + phase + " · Brief " + briefStatus.replace("_", " ") : "") + " · " + primary];
  if (!plan.legacy && plan.online) lines.push(["Reply in user → ", ref(plan.cfg.threads.user), " for this round."]);
  if (!plan.legacy) lines.push(accessGuide(plan.cfg, seats.some((s) => s.role === "worker")));
  if (plan.warning) lines.push(plan.warning);
  if (seats.some((s) => s.argv && !s.busy && !s.staged)) lines.push("From this project folder, open a tab for each CLI and use " + cli + " run.");
  for (const row of seats) lines.push("", row.seat + " · " + toolLabel(row) + " · " + row.cwd, "  " + individual(row, cli), ...pasteLines(row));
  if (plan.legacy) lines.push("", "Join instruction", JOIN);
  return humanLines(lines, plan.project.inspector);
}
