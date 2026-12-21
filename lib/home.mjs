// Home and setup choose an action. Execution always returns to the same
// reviewed paths used by the explicit commands, after we release the terminal.
import { commands } from "./activity.mjs";
import { portState } from "./board-server.mjs";
import { openInspector } from "./dispatch.mjs";
import { another } from "./flow.mjs";
import { describe, individual, launchPlan, readinessLabel } from "./launch-plan.mjs";
import { locate, misplaced } from "./project.mjs";
import { resume } from "./resume.mjs";
import { rexHint } from "./rex.mjs";
import { review } from "./review.mjs";
import { cost, runCli, runnable } from "./run.mjs";
import { facts, needsHelp, printStatus } from "./status.mjs";
import { display, toolLabel } from "./tools.mjs";
import { CANCEL, createUi } from "./ui.mjs";

const option = (value, label) => ({ value, label });
const finish = option(CANCEL, "Finish setup");
const terminalHint = (plan) => rexHint(plan.settings?.layout) ? " · Check for Rex splits" : "";

export async function handoff(primary, io) {
  const plan = await launchPlan(primary);
  const { seats, briefStatus } = plan.manifest;
  const ui = await createUi(io);
  let chosen;
  const chair = seats[0];
  try {
    const options = [option("review", "Show all launch options" + terminalHint(plan)), finish];
    if (briefStatus === "awaiting_user") {
      ui.show(["Start by discussing your goals with the facilitator.",
        toolLabel(chair) + " · " + display(chair.cwd) + " · " + cost]);
      if (runnable(chair) && !chair.retry) options.unshift(option("run", "Run facilitator in this terminal"));
      else if (chair.promptDelivery === "prefill") options.unshift(option("desktop", "Review facilitator in " + toolLabel(chair)));
      else options.unshift(option("show", "Show facilitator join instructions"));
    }
    chosen = await ui.select({ message: "How would you like to start?", options, initial: options[0].value });
    if (chosen === "show") ui.show(describe(plan, [chair]));
    if (chosen === CANCEL) ui.info("Setup is complete. Return with " + commands(primary).home + " in " + display(primary) + ".");
  } finally { ui.close(); }
  if (chosen === "run") return runCli(plan, chair.seat, io);
  if (chosen === "review" || chosen === "desktop") return review(plan, chosen === "desktop" ? { seat: chair.seat } : {}, io);
}

export function homeActions(view, plan, pending = false) {
  const options = [];
  const add = (action, text) => {
    if (!options.some((item) => item.value === action)) options.push(option(action, text));
  };
  const progress = () => add("status", "View " + (view.mode === "council" ? "Council" : "Swarm") + " status");
  const board = () => add("board", "Open collaboration board");
  const help = needsHelp(view);
  const rows = plan?.manifest.seats ?? [];
  const fresh = rows.filter((s) => !s.checkedIn && !s.retry && !s.busy && !s.staged && !s.blocked);
  const closed = view.phase === "closed" || view.ended;
  if (pending) add("new", "Continue interrupted setup");
  if (!view.board.online) add("resume", "Resume the local Board");
  else if (closed) add("outcome", view.mode === "council" ? "View the decision" : "View the outcome");
  else if (view.questions?.length) add("question", "View question #" + view.questions[0].id + " in user");
  else if (view.outcome) add("outcome", view.mode === "council" ? "View the decision" : "View the outcome");
  else if (view.launchError) progress();
  else if (help) add("recover", "Check " + help.name + " and recover the session");
  else if (view.pendingAdvance || view.briefStatus === "publishing") progress();
  else if (view.briefStatus === "awaiting_user" && !fresh.some((s) => s.role === "facilitator")) {
    add("chair", "Return to the facilitator chat");
  } else if (fresh.length) {
    const row = fresh[0];
    if (runnable(row)) add("run:" + row.seat, "Run " + row.seat + " in this terminal · " + toolLabel(row) + " · " + display(row.cwd));
    else add("review", "Review launch options for " + row.seat);
  } else progress();
  if (view.board.online) board();
  progress();
  if (plan && !plan.legacy && plan.online && !closed) {
    if (rows.some(runnable)) add("run", "Choose one CLI agent");
    add("review", "Review launch options" + terminalHint(plan));
  }
  add("new", "Start a new round");
  add(CANCEL, "Close");
  return options;
}

export async function home(located, io) {
  if (misplaced(located)) throw Error(misplaced(located));
  const { primary, project } = located;
  const view = await facts(located);
  const pending = Boolean(project.pending);
  let plan;
  if (!pending && !view.ended && view.phase !== "closed" && view.layout === 2) {
    try { plan = await launchPlan(primary); }
    catch (error) { view.launchError = error.message; }
  }
  if (plan && plan.cfg.round !== view.round) throw Error("The current round changed. Reopen home.");
  const { cli, home } = view.commands;
  const ui = await createUi(io);
  let choice;
  try {
    const lines = ["Huddle · " + primary, (view.mode === "council" ? "Council" : "Swarm") + " " + view.round +
      (view.phase ? " · " + view.phase : "") + " · Board " + (view.board.online ? "online" : "offline")];
    if (view.phase !== "closed") for (const q of view.questions ?? []) lines.push("Waiting for you · #" + q.id + " · " + q.text + " · " + q.link);
    if (view.objective || view.phase !== "closed") lines.push(view.objective || (view.mode === "council" ? "Discuss your goals with the facilitator" : "Set a goal with the lead"));
    if (view.outcome) lines.push("Outcome · " + view.outcome.text);
    if (view.due) lines.push("Advisory deadline · " + new Date(view.due).toLocaleString());
    if (view.launchError) lines.push(view.launchError);
    if (view.closedBy) lines.push("Closed by " + view.closedBy + " · " + view.closedAt);
    if (view.phase !== "closed") for (const seat of view.seats) {
      const row = plan?.manifest.seats.find((r) => r.seat === seat.name);
      const status = seat.work ? "Working · " + seat.work.label + " · listener paused" :
        seat.state === "batch_pending" ? "Batch pending · check the existing chat" :
        row ? readinessLabel(row) : seat.joinedAt ? "Joined" : "No check-in";
      lines.push(seat.name + " · " + toolLabel(seat.assignment) + " · " + status +
        (view.submitted?.[seat.name] ? " · sealed" : "") + (seat.listener.pending ? " · " + seat.listener.pending + " pending" : ""));
    }
    lines.push("", "Next · " + view.next);
    if (plan?.online && !plan.legacy) lines.push(cli + " run · Choose an agent     " + cli + " launch · Review options", cost);
    lines.push(cli + " status · View progress     " + home + " · Return home");
    ui.show(lines.map(display));
    const options = homeActions(view, plan, pending);
    choice = await ui.select({ message: "What would you like to do?", options, initial: options[0].value });
    if (choice === "chair") ui.info("Continue in your facilitator chat to agree on the brief. Reuse that chat to avoid a duplicate session.");
    if (choice === "question") ui.show(view.questions.map((q) => display(q.from + " · " + q.text + " · Reply in " + q.link)));
    if (choice === "outcome") ui.show((view.outcome?.body ?? "Check the outcome in " + view.talk).split("\n").map(display));
    if (choice === "recover") {
      const seat = needsHelp(view);
      const row = plan?.manifest.seats.find((s) => s.seat === seat.name);
      const existing = ["batch_pending", "awaiting_check_in"].includes(seat.state);
      const steps = existing ? [seat.recovery] : [seat.recovery, row && individual(row), row && !row.blocked && row.joinPrompt];
      ui.show([...new Set(steps.filter(Boolean))].map(display));
    }
  } finally { ui.close(); }
  if (choice === CANCEL) return;
  if (choice === "run" || choice.startsWith("run:")) return runCli(plan, choice.split(":")[1], io);
  if (choice === "review") return review(plan, {}, io);
  const latest = locate(primary);
  if (latest.project?.id !== project.id || latest.project.current !== view.round) throw Error("The round changed. Reopen home.");
  if (choice === "new") return another(latest, {}, io);
  if (choice === "status") return printStatus(latest);
  if (choice === "resume") return resume(latest, {});
  if (choice === "board") {
    if ((await portState(primary, latest.project.port)).state !== "ours") throw Error("Resume the local Board first.");
    if (openInspector(latest.project).status !== "requested") io.output.write("Open " + latest.project.inspector + " in your browser.\n");
  }
}
