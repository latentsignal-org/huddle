// Setup as a conversation in the terminal: a few questions, one preview, and
// nothing written until the user chooses to set up.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { roundError, teamError } from "./names.mjs";
import { canonical, statSafe } from "./project.mjs";
import { apply, likelyBrief, plan, suggestions } from "./setup.mjs";
import { cancel as back, chooseTool, teamLines } from "./team-ui.mjs";
import { assignmentsFor, discoveryRows, display, TOOLS, toolLabel } from "./tools.mjs";
import { launchNotes, openCount, teamTerminal } from "./team-launch.mjs";
import { CANCEL, createUi } from "./ui.mjs";

const KNOWN = TOOLS.map((t) => t.id);
const MODES = [
  { value: "council", label: "Compare ideas (Council)", hint: "independent answers, then peer review" },
  { value: "swarm", label: "Build together (Swarm)", hint: "a lead assigns tasks to workers" },
  back,
];

function unquote(text) {
  const t = text.trim();
  if (t.length > 1 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) return t.slice(1, -1);
  return t.replace(/\\ /g, " ");
}

/** A typed answer is a brief file when it names one, otherwise it is the question itself. */
export function questionOrFile(text, root) {
  const cleaned = unquote(text);
  if (!cleaned) return {};
  const expanded = cleaned.startsWith("~/") ? path.join(os.homedir(), cleaned.slice(2)) : cleaned;
  const file = path.resolve(root, expanded);
  // Ordinary prose is never a path, however long: looking it up must not fail.
  if (statSafe(file)?.isFile()) return { plan: file };
  // A few words ending in a text file's extension are a mistyped path ("my brief.md"), not a question.
  const named = /\.(md|markdown|txt)$/i.test(cleaned) && !/[?:;,]/.test(cleaned) && cleaned.split(/\s+/).length <= 4;
  const pathLike = /^(~\/|\.{1,2}\/|\/)/.test(cleaned) || named;
  if (pathLike) return { error: `There is no file at ${file}. Correct the path, or type the question instead.` };
  return { objective: text.trim() };
}

async function ask(ui, located, current, editing, fresh) {
  const answers = { ...current };
  // Paths are typed relative to the folder the command was run in.
  const here = located.cwd ?? located.root;
  const mode = await ui.select({ message: "What would you like to do?", options: MODES, initial: answers.mode });
  if (mode === CANCEL) return CANCEL;
  if (mode !== answers.mode) Object.assign(answers, { objective: "", plan: null, deferBrief: false });
  answers.mode = mode;
  const council = mode === "council";

  // The question or goal, typed or taken from a file.
  const prompt = council ? "What should the Council help you decide?" : "What should the team build?";
  const suggested = !answers.deferBrief && !answers.plan && !answers.objective ? likelyBrief(here, located.root) : null;
  let source = "type";
  if (suggested) {
    source = await ui.select({
      message: prompt,
      options: [
        ...(council ? [{ value: "discuss", label: "Discuss with the facilitator" }] : []),
        { value: "file", label: `Use ${suggested}` },
        { value: "type", label: council ? "Type a question, or another file's path" : "Type a goal, or another file's path" },
      ],
      initial: council ? "discuss" : "file",
    });
    if (source === CANCEL) return CANCEL;
  }
  if (source === "discuss") Object.assign(answers, { plan: null, objective: "", deferBrief: true });
  else if (source === "file") Object.assign(answers, { plan: path.resolve(here, suggested), objective: "", deferBrief: false });
  else {
    const typed = await ui.text({
      message: prompt,
      help: council ? "Question or file path. Press Enter to discuss with the facilitator." : "Goal or file path. Press Enter to decide with the lead.",
      initial: answers.plan ?? answers.objective ?? "",
      validate(value) {
        if (!value.trim()) return undefined;
        return questionOrFile(value, here).error;
      },
    });
    if (typed === CANCEL) return CANCEL;
    if (!typed.trim()) ui.show([council ? "Discuss with the facilitator" : "Decide with the lead"]);
    const parsed = questionOrFile(typed, here);
    Object.assign(answers, { objective: parsed.objective ?? "", plan: parsed.plan ?? null, deferBrief: council && !typed.trim() });
  }

  if (answers.suggestedMembers && council && answers.members.length === 3 && !answers.settings.mappings?.facilitator) {
    // The first detected tool has the chair. Offer the other two as members.
    answers.members = answers.members.slice(1);
  }
  answers.suggestedMembers = false;
  const picked = await chooseTeam(ui, answers);
  if (picked === CANCEL) return CANCEL;
  Object.assign(answers, picked);

  if (editing) {
    const round = await ui.text({ message: "Round ID", initial: answers.round, validate: (value) => roundError(value) ?? undefined });
    if (round === CANCEL) return CANCEL;
    answers.round = round;
    if (fresh) return answers;
    const port = await ui.text({
      message: "Board port", initial: String(answers.port),
      validate: (value) => (/^\d+$/.test(value) && Number(value) >= 1024 && Number(value) <= 65535 ? undefined : "Enter a port from 1024 to 65535."),
    });
    if (port === CANCEL) return CANCEL;
    const worktreesDir = await ui.text({ message: "Folder for worktrees", initial: answers.worktreesDir, validate: (value) => (value.trim() ? undefined : "Enter a folder.") });
    if (worktreesDir === CANCEL) return CANCEL;
    Object.assign(answers, { round, port: Number(port), worktreesDir: path.resolve(here, unquote(worktreesDir)) });
  }
  return answers;
}

export async function chooseTeam(ui, answers) {
  const { mode } = answers;
  const council = mode === "council";
  let members = answers.members;
  let lead = council ? null : members.includes(answers.lead) ? answers.lead : members[0];
  const resolve = (picked) => assignmentsFor(council ? ["facilitator", ...members] : members, { ...answers, assignments: picked });
  let assignments = resolve(answers.assignments);
  const summary = () => ui.show(teamLines(assignments, lead, !ui.plain));
  summary();
  const chosen = await ui.select({ message: "Choose your team", initial: "keep", options: [
    { value: "keep", label: "Continue with this team" }, { value: "edit", label: "Customize team" }, back,
  ] });
  if (chosen === CANCEL) return CANCEL;
  if (chosen === "keep") return { members, lead, assignments };
  for (;;) {
    members = await ui.team({
      message: council ? "Members (besides the facilitator)" : "Team",
      known: KNOWN, initial: members,
      validate: (names) => teamError({ mode, members: names, lead: names[0] }),
    });
    if (members === CANCEL) return CANCEL;
    if (!council) {
      lead = await ui.select({ message: "Who leads?", options: members.map((name) => ({ value: name, label: name })),
        initial: members.includes(lead) ? lead : members[0] });
      if (lead === CANCEL) return CANCEL;
    }
    assignments = resolve(assignments);
    for (;;) {
      summary();
      const seat = await ui.select({ message: "Anything else to change?", initial: "_keep", options: [
        { value: "_keep", label: "Continue with this team" },
        ...Object.entries(assignments).map(([name, assignment]) => ({ value: name, label: name + " · " + toolLabel(assignment) })),
        { value: "_team", label: "Change participant names or team size" }, back,
      ] });
      if (seat === CANCEL) return CANCEL;
      if (seat === "_keep") return { members, lead, assignments };
      if (seat === "_team") break;
      const choice = await chooseTool(ui, seat, assignments[seat], answers.tools);
      if (choice !== CANCEL) assignments[seat] = choice;
    }
  }
}

/**
 * Runs the conversation. Returns the result of apply(), or null when the user
 * canceled or setup cannot run here. Nothing is written before setup is confirmed.
 */
export async function interactive(located, io, { fresh = false, suggest = suggestions, terminal = teamTerminal } = {}) {
  const ui = await createUi(io);
  const cancel = () => {
    ui.canceled("Canceled. Nothing was changed.");
    return null;
  };
  try {
    if (located.kind === "linked") {
      ui.info(`${located.root} is a worktree of ${located.primary}. Setup covers the whole project: run huddle in ${located.primary}.`);
      return null;
    }
    if (fresh) ui.info(display(`Another round in ${located.project.name}. Current round · ${located.project.current}.`));
    else ui.welcome();
    let answers = { ...(await suggest(located)), fresh, interactive: true };
    showDiscovery(ui, answers.tools, io.output.columns, located.primary);
    if (answers.warning) ui.info(answers.warning);
    // An interrupted setup goes straight back to its preview.
    let prompt = located.kind !== "partial" && !located.project?.pending;
    let editing = false;
    if (!prompt) ui.info("Setup stopped partway last time. Your earlier choices are filled in.");
    const words = fresh ? { ask: "Open this round?", doing: "Opening the round...", stuck: "That round cannot be opened as it stands." }
      : { ask: "Set up this project?", doing: "Setting up...", stuck: "That cannot be set up as it stands." };
    for (;;) {
      if (prompt) {
        const next = await ask(ui, located, answers, editing, fresh);
        if (next === CANCEL) return cancel();
        answers = next;
      }
      // Columns need room, and padding only adds noise for a screen reader.
      const planned = await plan(located, { ...answers, align: !ui.plain && (io.output.columns ?? 80) >= 80 });
      const options = [{ value: "edit", label: "Edit choices" }, { value: "cancel", label: "Cancel" }];
      let choice;
      if (planned.errors.length) {
        ui.problem(planned.errors);
        choice = await ui.select({ message: words.stuck, options, initial: "edit" });
      } else {
        const where = answers.warning ? null : terminal(answers.settings);
        const total = Object.keys(planned.assignments).length;
        const count = where ? openCount(planned.assignments, answers.tools, where) : 0;
        ui.show([...planned.preview, ...(count ? ["", ...launchNotes(planned.assignments, answers.tools, where)] : [])].map(display));
        const verb = fresh ? "Open round" : "Set up";
        // Cancel is preselected: setting up takes a deliberate choice.
        choice = await ui.select({ message: words.ask, options: [
          ...(count ? [{ value: "open", label: `${verb} and start ${count === total ? "all " + total : count + " of " + total} agents in ${where}` }] : []),
          { value: "start", label: verb + " and choose how to start" },
          { value: "setup", label: verb + " only" }, ...options], initial: "cancel" });
        if (choice === "open") {
          ui.info(words.doing);
          return { ...await apply(planned), open: where, assignments: planned.assignments };
        }
      }
      if (choice === "setup" || choice === "start") {
        ui.info(words.doing);
        return { ...await apply(planned), start: choice === "start" };
      }
      if (choice !== "edit") return cancel();
      prompt = true;
      editing = true;
    }
  } finally {
    ui.close();
  }
}

/** A path as people write it, with ~ for the home folder. For display only. */
export function homePath(file, home = os.homedir()) {
  for (const base of new Set([home, canonical(home)])) {
    const rel = path.relative(base, file);
    if (!rel) return "~";
    if (base !== path.parse(base).root && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel)) return path.join("~", rel);
  }
  return file;
}

function wrap(words, width) {
  const lines = [""];
  for (let word of words) {
    const last = lines.at(-1);
    if (last && last.length + 1 + word.length <= width) {
      lines[lines.length - 1] += " " + word;
      continue;
    }
    if (last) lines.push("");
    // Only a word longer than the line, such as a path, is split.
    for (; word.length > width; word = word.slice(width)) lines.splice(-1, 1, word.slice(0, width), "");
    lines[lines.length - 1] = word;
  }
  return lines;
}

/** The project and the tools found, as one block with aligned labels. */
export function showDiscovery(ui, tools, columns = 80, primary = null) {
  const rows = discoveryRows(tools);
  if (primary) rows.unshift(["Project", [display(homePath(primary))]]);
  if (ui.plain) {
    for (const [label, words] of rows) ui.info(label + ": " + words.join(" "));
    return;
  }
  const label = Math.max(...rows.map(([name]) => name.length)) + 2;
  const width = Math.max(16, columns - 5 - label);
  ui.info(rows.flatMap(([name, words]) => wrap(words, width).map((line, i) => (i ? "" : name).padEnd(label) + line)).join("\n"));
}
