// Only the foreground command can act on the review. Preview and JSON do not
// instantiate a prompt, write a record or request a process.
import { checkFlags } from "./cli.mjs";
import { commands } from "./activity.mjs";
import { describe, launchPlan, selectSeat } from "./launch-plan.mjs";
import { display } from "./tools.mjs";

export function interactiveTerminal(io = {}) {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  if (!input.isTTY || !output.isTTY || process.env.CI) {
    throw Error("An interactive terminal is required. Use " + commands().cli + " launch to print individual steps.");
  }
  return { ...io, input, output };
}

export async function launchCommand(action, flags, rest, io) {
  const run = action === "run";
  checkFlags(flags, run ? [] : ["json", "open", "seat", "terminal", "layout"]);
  if (run && rest.length > 1) throw Error("Use run [seat] to start one CLI.");
  if (!run && rest.length) throw Error("Use launch [--json] or launch --open [--seat NAME].");
  if (flags.json && flags.open) throw Error("Choose either --json or --open.");
  for (const name of ["seat", "terminal", "layout"]) {
    if (flags[name] === undefined) continue;
    if (!flags.open) throw Error("--" + name + " requires launch --open.");
    if (typeof flags[name] !== "string" || !flags[name].trim()) throw Error("--" + name + " needs a value.");
  }
  if (flags.layout && !["tabs", "splits"].includes(flags.layout)) throw Error("Choose tabs or splits.");
  let plan;
  try { plan = await launchPlan(io.cwd); }
  catch (error) {
    if (!flags.json) throw error;
    console.log(JSON.stringify({ version: 1, error: display(error.message), seats: [] }));
    process.exitCode = 1;
    return;
  }
  if (flags.json) return console.log(JSON.stringify(plan.manifest, null, 2));
  if (!run && !flags.open) return console.log(describe(plan).join("\n"));
  const name = run ? rest[0] : flags.seat;
  if (name !== undefined) selectSeat(plan, name);
  const terminal = interactiveTerminal(io);
  if (run) {
    const { runCli } = await import("./run.mjs");
    return runCli(plan, name, terminal);
  }
  const { review } = await import("./review.mjs");
  return review(plan, flags, terminal);
}
