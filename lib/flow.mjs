// The ways into setup: flags only, or a conversation in the terminal. Both
// build the same answers, show the same preview and need the same consent.
import { notSetUp, HELP } from "./cli.mjs";
import { afterNotes, answersFromFlags, apply, plan, suggestions } from "./setup.mjs";
import { display } from "./tools.mjs";
import { printStatus } from "./status.mjs";

const defined = (object) => Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined && value !== null));

function fail(errors) {
  const error = new Error(errors.join("\n") + "\nNothing was changed.");
  error.reported = true;
  return error;
}

function finish(result) {
  console.log(result.block);
  const notes = afterNotes(result);
  if (notes.length) console.error("\n" + notes.join("\n"));
}

/** Setup, or another round, from flags alone. Without --confirm it prints the preview and writes nothing. */
export async function scripted(located, flags, { fresh = false } = {}) {
  let given;
  try {
    given = defined(answersFromFlags(flags));
  } catch (error) {
    throw fail([error.message]);
  }
  const answers = { ...(await suggestions(located)), ...given, fresh };
  if (!flags.council && !flags.swarm) answers.mode = null;
  // A lead that was not named: the first of a team given by flags, otherwise the lead of the
  // round before while still on the team. A lead that was named is never replaced.
  if (flags.lead === undefined && (flags.agents || !answers.members.includes(answers.lead))) answers.lead = answers.members[0];
  // A question or brief given here replaces both from a run that stopped: an earlier question does not stay over another file.
  if (given.deferBrief || given.plan !== undefined || given.objective !== undefined) Object.assign(answers, { deferBrief: Boolean(given.deferBrief), plan: given.plan ?? null, objective: given.objective ?? "" });
  const planned = await plan(located, answers);
  if (planned.errors.length) throw fail(planned.errors);
  // Only the bare switch is consent. The parser rejects --confirm=anything.
  if (flags.confirm !== true) {
    console.log(planned.preview.map(display).join("\n"));
    console.log(`\nNothing was changed. Run the same command with --confirm to ${fresh ? "open this round" : "set this up"}.`);
    return;
  }
  finish(await apply(planned));
}

const NEW_USE = `Use new --council|--swarm [--agents a,b] [--lead a] [--objective "text" | --plan file | --defer-brief] [--round id] [--confirm]`;

/** Another round in a project that is set up: prompts in a terminal, flags in a script. */
export async function another(located, flags, io = {}) {
  if (located.kind === "seat") throw new Error(`A round is opened from the project's primary checkout. Run .board/board new in ${located.primary}.`);
  if (located.kind !== "initialized") throw new Error(notSetUp(located));
  if (Object.keys(flags).length) return scripted(located, flags, { fresh: true });
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  if (!(input.isTTY && output.isTTY) || process.env.CI) {
    console.log("Opening a round asks its questions in a terminal. In a script:\n  " + NEW_USE);
    return;
  }
  const { interactive } = await import("./interactive.mjs");
  const result = await interactive(located, { input, output }, { fresh: true });
  return afterSetup(result, { ...io, input, output });
}

async function afterSetup(result, io) {
  if (!result) return;
  if (result.open) {
    const { launchTeam } = await import("./team-launch.mjs");
    for (const note of afterNotes(result)) console.error(note);
    if (await launchTeam(result, io)) return;
    // The project is set up either way. Offer the usual ways to start.
    console.log(result.block);
    const { handoff } = await import("./home.mjs");
    return handoff(result.project.primary, io);
  }
  finish(result);
  if (result.start) {
    const { handoff } = await import("./home.mjs");
    return handoff(result.project.primary, io);
  }
}

/** The command with no options: prompts in a terminal, otherwise status or usage. Never writes without consent. */
export async function bare(located, io = {}) {
  const input = io.input ?? process.stdin;
  const output = io.output ?? process.stdout;
  if (!(input.isTTY && output.isTTY) || process.env.CI) {
    if (await printStatus(located)) return;
    console.log(notSetUp(located));
    console.log("\n" + HELP.split("\n").slice(2, 7).join("\n"));
    console.log("\nSetup asks its questions in a terminal. In a script, pass the options listed by huddle --help.");
    return;
  }
  if (located.kind === "seat" || located.kind === "initialized" && located.cwd !== located.primary) return printStatus(located);
  if (located.kind === "initialized") {
    const { home } = await import("./home.mjs");
    return home(located, { ...io, input, output });
  }
  const { interactive } = await import("./interactive.mjs");
  const result = await interactive(located, { ...io, input, output });
  return afterSetup(result, { ...io, input, output });
}
