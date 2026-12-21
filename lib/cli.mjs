// The `huddle` command: commands and supported flags.
import { parseArgs } from "./cli-args.mjs";
import { locate, misplaced } from "./project.mjs";
import { pkg } from "./runtime.mjs";

const SETUP = ["council", "swarm", "defer-brief", "agents", "lead", "objective", "plan", "port", "round", "worktrees-dir", "confirm"];
// On or absent. None of these takes a value.
export const SWITCHES = ["council", "swarm", "defer-brief", "confirm", "json", "watch", "open", "help", "version"];
export const NEW = ["council", "swarm", "defer-brief", "agents", "lead", "objective", "plan", "round", "confirm"];

export const HELP = `huddle ${pkg.version}: coordinate a team of coding agents in one project

Usage
  huddle                 Set up this folder or return to the current round.
  huddle run             Choose one CLI agent from the original project folder.
  huddle run <seat>      Start just that CLI agent here, in its assigned checkout.
  huddle status [--json] Show where the session stands. Changes nothing.
  huddle status --watch  Follow check-ins, listener health and progress. Ctrl+C stops the view.
  huddle resume          Start the project's Board again after a restart (--port N moves it).
  huddle new             Open another round in a prepared project, in either mode.

Review and start
  huddle launch          Print the current team, folders and individual steps.
  huddle launch --json   Export a read-only launch manifest.
  huddle launch --open   Review apps and manual steps. --seat NAME limits the review.
                         --terminal tmux --layout tabs|splits inside the calling pane.
                         --terminal rex for native macOS splits (automatic inside Rex).
  huddle config          Review and explicitly save personal preferences.

Setup without prompts (for scripts; prints what it would do unless --confirm is given)
  --council | --swarm    Compare ideas, or build together
  --agents a,b           Council members, or the Swarm team
  --lead a               The Swarm's lead (default: the first of --agents)
  --objective "text"     The question to decide, or the goal to build
  --plan file            An approved brief file, preserved byte for byte
  --defer-brief          Start untimed Council kickoff and discuss your goals first
  --round id             Round ID (default: the next free one, r1, r2, ...)
  --port N               Board port (default: the first free port from 4100)
  --worktrees-dir path   Where worktrees go (default: ../worktree/<project>)
  --confirm              Make the changes shown in the preview

  -h, --help             Show this help
  --version              Show the version

huddle new takes --council | --swarm, --defer-brief, --agents, --lead, --objective, --plan, --round and --confirm.
In a prepared folder, agents and people use .board/board (or: node .board/board.mjs), which
supports run, launch, status, resume and new without the package.
Use .board/board read [ID] --format text to read the discussion or a single thread.
`;

export function checkFlags(flags, allowed) {
  for (const key of Object.keys(flags)) {
    if (!allowed.includes(key)) throw new Error(`Unknown option --${key}. Run huddle --help for the list. Nothing was changed.`);
  }
}

export function readArgs(argv) {
  try {
    const parsed = parseArgs(argv, { switches: SWITCHES, strict: true });
    // An empty word is usually an unset variable in a script. It is never a command, and never nothing.
    if (parsed.positionals.some((word) => !word.trim())) throw new Error('An empty argument ("") was given.');
    return parsed;
  } catch (error) {
    throw new Error(error.message + " Nothing was changed.");
  }
}

export async function main(argv, io = {}) {
  const { flags, positionals } = readArgs(argv);
  if (flags.help || flags.h) return void console.log(HELP);
  if (flags.version) return void console.log(pkg.version);
  const [command, ...rest] = positionals;
  const cwd = io.cwd ?? process.cwd();

  if (command === "config") {
    checkFlags(flags, []);
    if (rest.length) throw Error("Use huddle config in an interactive terminal.");
    const { config } = await import("./preferences.mjs");
    return config(io);
  }
  if (command === "run" || command === "launch") {
    const { launchCommand } = await import("./launch.mjs");
    return launchCommand(command, flags, rest, { ...io, cwd });
  }
  if (command === "status") {
    checkFlags(flags, ["json", "watch"]);
    if (rest.length || (flags.watch && flags.json)) throw new Error("Use huddle status [--json | --watch]");
    const located = locate(cwd);
    const { printStatus } = await import("./status.mjs");
    if (await printStatus(located, { json: Boolean(flags.json), watch: Boolean(flags.watch) })) return;
    throw new Error(notSetUp(located));
  }
  if (command === "resume") {
    checkFlags(flags, ["port"]);
    if (rest.length) throw new Error("Use huddle resume [--port N]");
    const { resume } = await import("./resume.mjs");
    return resume(locate(cwd), flags);
  }
  if (command === "new") {
    checkFlags(flags, NEW);
    if (rest.length) throw new Error("Use huddle new, with options if this is a script. Run huddle --help for the list. Nothing was changed.");
    const { another } = await import("./flow.mjs");
    return another(locate(cwd), flags, io);
  }
  if (command) throw new Error(`Unknown command ${command}. Run huddle --help for the list. Nothing was changed.`);

  checkFlags(flags, SETUP);
  const located = locate(cwd);
  const { scripted, bare } = await import("./flow.mjs");
  if (!Object.keys(flags).length) return bare(located, io);
  // A prepared project is never set up twice. Its next round is opened with new.
  if (located.kind === "initialized" || located.kind === "seat") {
    throw new Error(`${located.primary} is already set up. To open another round, run .board/board new there (or huddle new with the same options). Nothing was changed.`);
  }
  return scripted(located, flags);
}

export function notSetUp(located) {
  if (located.kind === "partial") return misplaced(located) ?? `Setup started in ${located.root} and did not finish. Run the same setup command again to continue it.`;
  if (located.kind === "linked") return `${located.root} is a worktree of ${located.primary}, which Huddle has not set up. Run huddle in ${located.primary}.`;
  return `Huddle is not set up in ${located.root}. Run huddle here to start.`;
}
