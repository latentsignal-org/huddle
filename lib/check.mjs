// The launcher knows the pinned round and role. Only the actual conversation
// can tell whether its host returns completions or live output to the model.
import { randomUUID } from "node:crypto";
import { approvalHint, checkClaimStore } from "./access.mjs";
import { locked } from "./state.mjs";
import { detectedTool } from "./text.mjs";
import { channels } from "./channels.mjs";
import { readJoin, recordJoin, roundUrl, seatHome, verifyCheckout } from "./round.mjs";
import { assignments } from "./launch-state.mjs";
import { TOOLS } from "./tools.mjs";

const recipes = {
  claude: ["wait", "Keep background Bash attached and read its completion. If Monitor has been verified for this host, stream listen and renew on expiry."],
  codex: ["chunk", "Keep the turn open. Resume the same shell session and yielded cell by ID, retaining all output."],
  gemini: ["wait", "Use an attached background command only if completion returns to this chat."],
  agy: ["wait", "Use run_command with IsDaemon false if this chat receives completions. Handle the batch, run ackCommand, then immediately run restartCommand while open."],
  pi: ["catchup", "Run catchup manually on return, or keep an attached wait open."],
  unknown: ["catchup", "Use an attached wait or run catchup manually when the chat resumes."],
};

export function recipe(command, tool, enabled) {
  if (!enabled) return null;
  const [action, instructions] = recipes[tool] ?? recipes.unknown;
  return { tool, command: command + " " + action, method: action, instructions,
    wake: "unverified", fallback: command + " catchup", status: command + " status --json",
    acknowledge: command + " ack BATCH", exits: { 0: "inspect the batch or closure", 1: "report and recover", 2: "re-arm quiet chunk" } };
}

export function toolMismatch(assignment, joined, listener) {
  const expected = assignment?.tool ?? joined?.tool;
  if (!expected || expected === "unknown") return null;
  const observed = [joined?.tool, listener?.active && listener.host]
    .find((tool) => tool && tool !== "unknown" && tool !== expected);
  return observed ? { expected, observed } : null;
}

// Host hints catch wrong-folder mistakes. They are not authentication.
export function seatTool(cfg, seat, requested = null, confirmed = false) {
  const detected = detectedTool();
  const team = assignments(cfg);
  const assigned = team[seat]?.tool;
  if (requested && detected && detected !== requested) {
    throw Error("Detected " + detected + " but --tool names " + requested + ". Verify the agent and its assigned folder.");
  }
  const tool = detected ?? requested;
  if (!assigned && tool && !confirmed && seat === cfg.facilitator) {
    const previous = readJoin(cfg.dir)?.tool;
    if ((previous && previous !== "unknown" && previous !== tool) ||
        (previous !== tool && cfg.seats.some((s) => team[s]?.tool === tool))) {
      throw Error("This is the facilitator's folder. Check the assigned member folder with launch. " +
        "If " + tool + " is intentionally facilitating, confirm with check --seat facilitator --tool " + tool + ".");
    }
  }
  if (assigned && tool && assigned !== tool) {
    const folders = Object.keys(cfg.roots).filter((name) => team[name]?.tool === tool)
      .map((name) => name + " in " + cfg.roots[name]);
    throw Error("Tool mismatch. This is " + seat + "'s folder, assigned to " + assigned + ". " +
      (folders.length ? "For " + tool + " use " + folders.join(" or ") + "." : "Review the assignment for " + tool + " with launch --open."));
  }
  return tool;
}

export function check(cfg, seat, role, args, { phase, ended, permissions, ...details } = {}) {
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!value || options.has(key) || !["--seat", "--tool"].includes(key) ||
        (key === "--tool" && !TOOLS.some((t) => t.id === value))) {
      throw Error("Use check [--seat NAME] [--tool claude|codex|agy|gemini|pi].");
    }
    options.set(key, value);
  }
  const expected = options.get("--seat");
  if (expected && expected !== seat) {
    throw Error("Seat mismatch. This is " + seat + "'s folder. " + (Object.hasOwn(cfg.roots, expected)
      ? "Open " + cfg.roots[expected] + " for " + expected + " and repeat check." : "Check the assigned folder with launch."));
  }
  const root = cfg.roots[seat];
  const local = seatHome(root, cfg.mode, cfg.round);
  const project = verifyCheckout(cfg, seat, { setup: Boolean(process.env.HUDDLE_VERIFY), branch: !ended && phase !== "closed" });
  const pinned = ".board/" + cfg.mode + "/" + cfg.round + "/board";
  const active = role !== "observer" && !ended && phase !== "closed";
  const assignment = assignments(cfg)[seat] ?? null;
  const joining = active && !process.env.HUDDLE_VERIFY;
  const host = joining ? seatTool(cfg, seat, options.get("--tool"), expected === seat) : null;
  const tool = host ?? assignment?.tool ?? (joining ? readJoin(local)?.tool : null) ?? "unknown";
  if (joining) {
    // Run under the agent's sandbox, before its first join. Exercise the same
    // create/write/rename/remove sequence as seal without taking the Council lock.
    if (cfg.layout === 2 && local !== cfg.dir) {
      try { locked(cfg.dir, "probe-" + randomUUID(), () => {}); }
      catch (error) {
        throw Error("Cannot create a shared round lock in " + cfg.dir + ". " + error.message + approvalHint(error) +
          " Once access is resolved, retry " + pinned + " check --seat " + seat + (tool ? " --tool " + tool : "") + " in " + root + ".");
      }
    }
    if (role === "worker") checkClaimStore();
    recordJoin(local, { tool });
  }
  const readOnly = ["check", "status", "read", ...(!active && cfg.mode === "swarm" && role !== "observer" ? ["tasks"] : [])];
  const controls = role === "lead" ? ["assign", "reassign", "unblock", "handoff", "post --to", "post --outcome", "close"] :
    ["claim", "heartbeat", "block", "release", "handoff", "complete"];
  return { mode: cfg.mode, seat, role, round: cfg.round, dir: cfg.dir, phase, ended, ...details,
    baseline: cfg.baseline, cwd: root, command: local + "/board", pinned, prompt: local + "/prompt.md",
    assignment, talk: cfg.talk, user: cfg.user, userThread: cfg.threads?.user,
    channels: channels(cfg).filter((ch) => ch !== cfg.log || role === "facilitator"),
    permissions: active ? [...readOnly, "listen", "wait", "chunk", "catchup", "ack", "post", "reply",
      ...(permissions ?? ["tasks", ...controls])] : readOnly,
    recipe: recipe(pinned, tool, active), inspector: project.inspector, url: roundUrl(cfg), source: "vb serve",
    loopback: "Allow this project's loopback Board only. If inaccessible, report the gap and resume from the primary checkout." };
}
