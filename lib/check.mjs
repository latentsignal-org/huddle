// The launcher knows the pinned round and role. Only the actual conversation
// can tell whether its host returns completions or live output to the model.
import { channels } from "./channels.mjs";
import { recordJoin, roundUrl, seatHome, verifyCheckout } from "./round.mjs";
import { assignments } from "./launch-state.mjs";
import { TOOLS } from "./tools.mjs";

const recipes = {
  claude: ["wait", "Keep background Bash attached and read its completion. If Monitor has been verified for this host, stream listen and renew on expiry."],
  codex: ["chunk", "Keep the turn open. Resume the same shell session and yielded cell by ID, retaining all output."],
  gemini: ["wait", "Use an attached background command only if completion returns to this chat."],
  agy: ["wait", "Use run_command with IsDaemon false if this chat receives completions."],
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

export function check(cfg, seat, role, args, { phase, ended, permissions, ...details } = {}) {
  if (args.length && (args.length !== 2 || args[0] !== "--tool" || !TOOLS.some((t) => t.id === args[1]))) {
    throw Error("Use check [--tool claude|codex|agy|gemini|pi].");
  }
  const root = cfg.roots[seat];
  const local = seatHome(root, cfg.mode, cfg.round);
  const project = verifyCheckout(cfg, seat, { setup: Boolean(process.env.HUDDLE_VERIFY), branch: !ended && phase !== "closed" });
  const pinned = ".board/" + cfg.mode + "/" + cfg.round + "/board";
  const active = role !== "observer" && !ended && phase !== "closed";
  const assignment = assignments(cfg)[seat] ?? null;
  const tool = args[1] ?? assignment?.tool ?? "unknown";
  if (active) recordJoin(local, { tool });
  const readOnly = ["check", "status", "read"];
  const controls = role === "lead" ? ["assign", "reassign", "unblock", "handoff", "post --to", "post --outcome"] :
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
