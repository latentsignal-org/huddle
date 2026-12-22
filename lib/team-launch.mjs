// Open the whole team from the setup preview. That preview names every agent,
// tool and folder, so its one choice is the review. Dispatch still rechecks each
// seat, and nothing here can run from a flag, a preference or a saved file.
import { isDeepStrictEqual } from "node:util";
import { describe, launchPlan } from "./launch-plan.mjs";
import { locate } from "./project.mjs";
import { executeReview } from "./review.mjs";
import { rexAdapter, rexHint } from "./rex.mjs";
import { cost } from "./run.mjs";
import { printStatus } from "./status.mjs";
import { tmuxAdapter } from "./tmux.mjs";
import { display, verified } from "./tools.mjs";
import { createUi } from "./ui.mjs";

/** The terminal that can hold the team, or null. Rex is only a hint until setup has finished. */
export function teamTerminal({ layout } = {}) {
  if (layout === "manual") return null;
  return rexHint(layout) ? "Rex" : tmuxAdapter() ? "tmux" : null;
}

// "argv" starts and joins, "paste" starts and needs the join instruction,
// "trial" is the experimental Antigravity start that only Rex offers.
function delivery({ tool, interface: kind }, tools, terminal) {
  if (kind !== "cli" || !tools.find((t) => t.id === tool)?.file) return null;
  return verified.cli[tool] ?? (terminal === "Rex" && tool === "agy" ? "trial" : null);
}

export function openCount(assignments, tools, terminal) {
  return Object.values(assignments).filter((a) => delivery(a, tools, terminal)).length;
}

export function launchNotes(assignments, tools, terminal) {
  const lines = ["If you start agents in " + terminal, "  • " + cost + " Check each pane for trust or permission prompts."];
  for (const [seat, assignment] of Object.entries(assignments)) {
    const how = delivery(assignment, tools, terminal);
    if (how === "paste") lines.push("  • " + seat + " opens, then needs its join instruction pasted once.");
    if (how === "trial") lines.push("  • " + seat + " uses an experimental Antigravity CLI start.");
    if (!how) lines.push("  • " + seat + " is not opened. Huddle shows how to join it yourself.");
  }
  return lines;
}

/** Starts the approved team. Returns false when nothing was opened and the usual start menu should follow. */
export async function launchTeam({ cfg, assignments, open }, io, deps = {}) {
  const { planOptions = {}, rexOptions, watch = (primary) => printStatus(locate(primary), { watch: true }) } = deps;
  const ui = deps.ui ?? await createUi(io);
  let steps;
  try {
    let plan, adapter;
    try {
      plan = await launchPlan(cfg.primary, planOptions);
      if (plan.cfg.round !== cfg.round || !isDeepStrictEqual(plan.team, assignments)) throw Error("The team changed after setup.");
      adapter = deps.adapter ?? (open === "Rex" ? rexAdapter(plan.cfg, rexOptions) : tmuxAdapter());
      if (!adapter) throw Error("Cannot verify the calling " + open + " pane.");
    } catch (error) {
      ui.info(display(error.message) + " No agent was started.");
      return false;
    }
    const seats = plan.manifest.seats;
    const chosen = seats.filter((row) => !row.blocked && !row.busy && !row.staged && !row.retry && (row.argv || adapter.command?.(row, plan.tools)));
    if (!chosen.length) {
      ui.info("No agent can be opened here. No agent was started.");
      return false;
    }
    ui.info((cfg.mode === "council" ? "Council " : "Swarm ") + cfg.round + " ready · opening " + chosen.map((row) => row.seat).join(", ") + " in " + open);
    if (adapter.destination) ui.info(adapter.destination);
    const layout = adapter.capabilities.tabs && plan.settings.layout === "tabs" ? "tabs" : "splits";
    // The live view replaces the adapter's own wait for check-ins.
    const results = await executeReview(plan, chosen, { layout }, ui, { planOptions, adapter: { ...adapter, report: undefined } });
    const started = new Set(results.filter((r) => r.status === "requested").map((r) => r.seat));
    if (results.canceled) return true;
    if (!started.size) return false;
    // The live view would cover instructions the user still has to act on.
    const latest = await launchPlan(cfg.primary, planOptions);
    steps = latest.manifest.seats.filter((row) => !started.has(row.seat) || (row.promptDelivery === "paste" && row.argv));
    if (steps.length) {
      const paste = steps.filter((row) => started.has(row.seat));
      const rest = steps.filter((row) => !started.has(row.seat));
      if (paste.length) ui.show(["Paste once, after you trust the folder", ...paste.flatMap((row) => ["", row.seat, "  " + row.joinPrompt])].map(display));
      if (rest.length) ui.show(describe(latest, rest));
      ui.info("Then follow the team with .board/board status --watch.");
    }
  } finally { ui.close(); }
  if (!steps.length) await watch(cfg.primary);
  return true;
}
