// Human-only progress view. Read the same dashboard as status. Do not take
// a seat's listener lease, advance delivery or start any background service.
import { setTimeout as pause } from "node:timers/promises";
import { stateLabel } from "./activity.mjs";
import { locate, misplaced } from "./project.mjs";
import { display } from "./tools.mjs";

export function progress(f) {
  const closed = f.phase === "closed" || f.ended;
  const lines = [(f.mode === "council" ? "Council " : "Swarm ") + f.round + " · " +
    (closed ? "closed" : f.phase ?? "open") + " · Board " + (f.board.online ? "online" : "offline")];
  if (!closed && f.rex?.sessionLabel && f.rex.windowLabel) lines.push("Rex · " + f.rex.sessionLabel + " · " + f.rex.windowLabel);
  for (const seat of f.seats) {
    const state = stateLabel(seat.state);
    const detail = closed ? ["closed"] : [
      seat.joinedAt && "joined", state, seat.waitingSeconds != null && seat.waitingSeconds + "s",
      seat.work && seat.work.label + " · listener paused",
      seat.listener.active && seat.listener.host === "unknown" && "host unverified",
      f.submitted?.[seat.name] && "submitted",
    ];
    lines.push([seat.name, seat.assignment.tool !== seat.name && seat.assignment.tool, ...detail].filter(Boolean).join(" · "));
  }
  if (!closed) {
    for (const q of f.questions ?? []) lines.push("Waiting for you · #" + q.id + " · " + q.text + " · " + q.link);
  }
  if (f.outcomeId) lines.push("Outcome #" + f.outcomeId);
  lines.push("Next: " + f.next);
  return lines.map(display).join("\n");
}

export async function watchStatus(initial, facts) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  const output = process.stdout;
  const interactive = output.isTTY && process.env.TERM !== "dumb" && !process.env.ACCESSIBLE;
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, stop);
  let last, round;
  try {
    let located = initial;
    if (interactive) output.write("\x1b[?1049h");
    while (!controller.signal.aborted) {
      if (located.project?.id !== initial.project.id || misplaced(located)) throw Error("The project changed. Run status again.");
      const f = await facts(located);
      round ??= f.round;
      if (f.round !== round) {
        last = "The current round changed. Run status again to follow " + display(f.round) + ".";
        if (!interactive) console.log(last);
        break;
      }
      const text = progress(f);
      if (interactive || text !== last) {
        const header = "Watching · " + f.observedAt + " · Ctrl+C stops this view only";
        output.write((interactive ? "\x1b[H\x1b[2J" : "") + header + "\n" + text + "\n");
      }
      last = text;
      if (f.phase === "closed" || f.ended) break;
      await pause(3000, undefined, { signal: controller.signal });
      located = locate(initial.cwd);
    }
  } catch (error) {
    if (!controller.signal.aborted || error.name !== "AbortError") throw error;
  } finally {
    for (const signal of signals) process.removeListener(signal, stop);
    if (interactive) output.write("\x1b[?1049l" + (last ? last + "\n" : ""));
  }
}
