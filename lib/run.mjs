import { accessGuide } from "./access.mjs";
import { commands } from "./activity.mjs";
import { agentShell } from "./text.mjs";
import { dispatch } from "./dispatch.mjs";
import { individual, pasteLines, readinessLabel, selectSeat } from "./launch-plan.mjs";
import { display, toolLabel } from "./tools.mjs";
import { CANCEL, createUi } from "./ui.mjs";

export const cost = "Starting an agent may use paid credits.";
export const runnable = (row) => Boolean(row.argv && !row.busy && !row.staged && !row.blocked);

export function nextCli({ seats, briefStatus }) {
  const fresh = seats.filter((s) => runnable(s) && !s.retry);
  return fresh.find((s) => s.role === "lead" || (s.role === "facilitator" && briefStatus === "awaiting_user")) ?? fresh[0];
}

export function facilitatorHandoff(manifest, cli = commands().cli) {
  const lines = [];
  const outstanding = manifest.seats.filter((s) => s.role === "member" && !s.checkedIn && !s.busy);
  const todo = outstanding.filter((s) => runnable(s) && !s.retry);
  if (todo.length) {
    const tabs = todo.length === 1 ? "one more tab" : todo.length + " more tabs";
    lines.push("After you approve the brief, open " + tabs + " in " + manifest.primary + ". Run " + cli +
      " run in each tab for " + todo.map((s) => s.seat).join(", ") + ".");
  }
  for (const row of outstanding.filter((s) => !todo.includes(s))) {
    lines.push(row.seat + " · " + (row.cwd ? row.cwd + " · " : "") + (row.staged ? "Huddle is waiting to open this agent after approval." :
      row.launchStatus && row.interface === "desktop" ? "Check the existing draft, verify the folder and send." : individual(row, cli)), ...pasteLines(row));
  }
  return lines.map(display);
}

const cancel = { value: CANCEL, label: "Cancel" };

export async function retryReview(ui, row, replacingPane = false) {
  const advice = row.interface === "desktop" ? "Check for an unsent draft in this app." :
    "Return to the existing chat and repeat the join instruction. Start again only if it has stopped.";
  ui.show(replacingPane ? ["Rex confirmed the old pane is gone. Retry only if the agent has stopped.",
    "Start " + toolLabel(row) + " in a new split for " + row.seat + "."] : [readinessLabel(row), advice, row.joinPrompt]);
  return await ui.select({ message: "Retry " + row.seat + " in " + display(row.cwd) + "?", initial: CANCEL,
    options: [{ value: "retry", label: "Retry just " + row.seat }, cancel] }) === "retry";
}

async function picker(ui, plan) {
  const { seats, mode, round, phase, briefStatus } = plan.manifest;
  const cli = commands().cli;
  const lines = [(mode === "council" ? "Council" : "Swarm") + " " + round +
    (phase ? " · " + phase + " · Brief " + briefStatus.replace("_", " ") : "")];
  if (briefStatus === "awaiting_user") lines.push("Members can join early and listen while you approve the brief.");
  if (!seats.some(runnable)) {
    lines.push(seats.every((s) => s.listener === "listening") ? "Everyone is listening." : "No CLI agent is available to start here.");
    for (const row of seats) lines.push(row.seat + " · " + row.cwd + " · " + individual(row, cli), ...pasteLines(row));
    lines.push("Check progress with " + cli + " status.");
    ui.show(lines.map(display));
    return CANCEL;
  }
  lines.push(cost, "Choose one agent to start. Press Esc or choose Cancel to leave.");
  ui.show(lines.map(display));
  const options = seats.map((s) => ({ value: s.seat, disabled: !runnable(s),
    label: display(s.seat + " · " + toolLabel(s) + " · " + (runnable(s) ? readinessLabel(s) : individual(s, cli)) + " · " + s.cwd) }));
  return ui.select({ message: "Which agent should run in this terminal?", options: [...options, cancel],
    initial: nextCli(plan.manifest)?.seat ?? CANCEL });
}

export async function runCli(plan, name, io, dependencies = {}) {
  const ui = await createUi(io);
  let row;
  try {
    const chosen = name ?? await picker(ui, plan);
    if (chosen === CANCEL) return;
    row = selectSeat(plan, chosen);
    if (!runnable(row)) {
      ui.show([display(row.cwd), individual(row), ...(!row.blocked || plan.legacy ? [row.joinPrompt] : [])]);
      throw Error("Cannot run " + row.seat + " as a new CLI here. " + readinessLabel(row));
    }
    if (row.retry && !await retryReview(ui, row)) return;
    // A named seat normally skips the picker. Host markers are a cue to
    // confirm a nested start, not proof of who controls this terminal.
    if (name && !row.retry && agentShell()) {
      ui.show(["This terminal appears to be inside an agent session.", cost]);
      const choice = await ui.select({ message: "Start " + row.seat + " in " + display(row.cwd) + "?", initial: CANCEL,
        options: [{ value: "start", label: "Start just " + row.seat }, cancel] });
      if (choice !== "start") return;
    }
    const lines = ["Start " + row.seat + " · " + toolLabel(row) + " · " + display(row.cwd),
      display(accessGuide(plan.cfg, row.role === "worker")), cost];
    if (row.promptDelivery === "paste") lines.push("Paste this into the agent", row.joinPrompt);
    if (row.role === "facilitator" && plan.manifest.briefStatus === "awaiting_user") lines.push(...facilitatorHandoff(plan.manifest));
    ui.show(lines);
  } finally {
    // Relinquish the TTY before starting an interactive child.
    ui.close();
  }
  const result = await dispatch(plan, row.seat, "here", { retry: row.retry }, dependencies);
  process.exitCode = result.exitCode ?? 1;
  if (process.exitCode) io.output.write([result.reason, result.nextStep].join(" ") + "\n");
}
