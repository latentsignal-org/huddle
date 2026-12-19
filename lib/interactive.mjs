// Setup as a conversation in the terminal: a few questions, one preview, and
// nothing written until the user chooses to set up.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { roundError, teamError } from "./names.mjs";
import { statSafe } from "./project.mjs";
import { apply, likelyBrief, plan, suggestions } from "./setup.mjs";
import { CANCEL, createUi } from "./ui.mjs";

const KNOWN = ["claude", "codex", "gemini"];
const MODES = [
  { value: "council", label: "Compare ideas (Council)", hint: "independent answers, then peer review" },
  { value: "swarm", label: "Build together (Swarm)", hint: "a lead assigns tasks to workers" },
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
  if (mode !== answers.mode) Object.assign(answers, { objective: "", plan: null });
  answers.mode = mode;
  const council = mode === "council";

  // The question or goal, typed or taken from a file.
  const prompt = council ? "What should the group decide?" : "What should the team build?";
  const suggested = !answers.plan && !answers.objective ? likelyBrief(here, located.root) : null;
  let source = "type";
  if (suggested) {
    source = await ui.select({
      message: prompt,
      options: [
        { value: "file", label: `Use ${suggested}` },
        { value: "type", label: council ? "Type a question, or another file's path" : "Type a goal, or another file's path" },
      ],
      initial: "file",
    });
    if (source === CANCEL) return CANCEL;
  }
  if (source === "file") Object.assign(answers, { plan: path.resolve(here, suggested), objective: "" });
  else {
    const typed = await ui.text({
      message: prompt + (council ? " (type a question or the path of a brief file)" : " (type a goal or a file's path; leave empty to decide with the lead)"),
      initial: answers.plan ?? answers.objective ?? "",
      validate(value) {
        if (!value.trim()) return council ? "A Council needs a question or a brief file." : undefined;
        return questionOrFile(value, here).error;
      },
    });
    if (typed === CANCEL) return CANCEL;
    const parsed = questionOrFile(typed, here);
    Object.assign(answers, { objective: parsed.objective ?? "", plan: parsed.plan ?? null });
  }

  const members = await ui.team({
    message: council ? "Members" : "Team",
    known: KNOWN,
    initial: answers.members,
    validate: (names) => teamError({ mode, members: names, lead: names[0] }),
  });
  if (members === CANCEL) return CANCEL;
  answers.members = members;
  // The lead is suggested, not asked: the preview shows it and Edit choices changes it. An unchanged
  // team keeps the lead it had; a team the user just named is led by its first name, as with --agents.
  const sameTeam = (current.members ?? []).join() === members.join();
  if (!council && !editing) answers.lead = sameTeam && members.includes(current.lead) ? current.lead : members[0];
  else if (!council) {
    const lead = await ui.select({
      message: "Who leads?",
      options: members.map((name) => ({ value: name, label: name })),
      initial: members.includes(answers.lead) ? answers.lead : members[0],
    });
    if (lead === CANCEL) return CANCEL;
    answers.lead = lead;
  } else answers.lead = null;

  if (editing) {
    const round = await ui.text({ message: "Round ID", initial: answers.round, validate: (value) => roundError(value) ?? undefined });
    if (round === CANCEL) return CANCEL;
    answers.round = round;
    // The port and the worktree folder belong to the project and were settled at setup.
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

/**
 * Runs the conversation. Returns the result of apply(), or null when the user
 * canceled or setup cannot run here. Nothing is written before "Set up project".
 */
export async function interactive(located, io, { fresh = false } = {}) {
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
    if (fresh) ui.info(`Another round in ${located.project.name}. ${located.project.current} stays as it is.`);
    else ui.welcome();
    let answers = { ...(await suggestions(located)), fresh };
    // An interrupted setup goes straight back to its preview.
    let prompt = located.kind !== "partial";
    let editing = false;
    if (!prompt) ui.info("Setup stopped partway last time. Your earlier choices are filled in.");
    const words = fresh ? { ask: "Open this round?", go: "Open round", doing: "Opening the round...", stuck: "That round cannot be opened as it stands." }
      : { ask: "Set up this project?", go: "Set up project", doing: "Setting up...", stuck: "That cannot be set up as it stands." };
    for (;;) {
      if (prompt) {
        const next = await ask(ui, located, answers, editing, fresh);
        if (next === CANCEL) return cancel();
        answers = next;
      }
      const planned = await plan(located, answers);
      const options = [{ value: "edit", label: "Edit choices" }, { value: "cancel", label: "Cancel" }];
      let choice;
      if (planned.errors.length) {
        ui.problem(planned.errors);
        choice = await ui.select({ message: words.stuck, options, initial: "edit" });
      } else {
        ui.show(planned.preview);
        // Cancel is preselected: setting up takes a deliberate choice.
        choice = await ui.select({ message: words.ask, options: [{ value: "setup", label: words.go }, ...options], initial: "cancel" });
      }
      if (choice === "setup") {
        ui.info(words.doing);
        return await apply(planned);
      }
      if (choice !== "edit") return cancel();
      prompt = true;
      editing = true;
    }
  } finally {
    ui.close();
  }
}
