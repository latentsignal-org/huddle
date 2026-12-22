// Setup is two steps. plan() reads the folder and the answers and says exactly
// what would change, without writing. apply() does what the plan says. Every
// way of answering (the picker, plain prompts, flags) goes through both.
import { isDeepStrictEqual } from "node:util";
import { readRecord } from "./state.mjs";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { sha } from "./evidence.mjs";
import { ensureBoard, portConflict, portState, savedPortConflict, suggestPort } from "./board-server.mjs";
import { current as councilStage, openCouncil } from "./council.mjs";
import { checkWorktree, ensureAgentWorktree, ensureIgnoreEntries, inspectGitRepo, isProjectCheckout, listWorktrees, runGit, worktreeFit } from "./git.mjs";
import { FACILITATOR, OBSERVER, branchError, parseNames, roundError, slugify, teamError } from "./names.mjs";
import { boardDir, boardUrl, canonical, inspectorUrl, misplaced, readProject, newProject, nextRound, readJson, roundDir, statSafe, usedRounds, writeProject } from "./project.mjs";
import { pkg, runtimeInfo, stageRuntime } from "./runtime.mjs";
import { installSkills, keptSkillNote, kitOwns, ownershipErrors } from "./skills.mjs";
import { ended, openSwarm, openSwarms, retireSwarms } from "./swarm.mjs";
import { assignmentsFor, discover, display, preferences, projectBase, suggestedTeam, table, toolLabel, verified } from "./tools.mjs";
import { accessGuide } from "./access.mjs";
import { commands } from "./activity.mjs";
import { assignments as roundAssignments } from "./launch-state.mjs";
import { checkSeat } from "./verify.mjs";

export const JOIN = "Use the swarm-board skill. Join the active session assigned to this worktree.";

const BRIEF_NAMES = ["brief.md", "plan.md"];
const FIRST_COMMIT = "Initial empty commit";

const plural = (n, one, many = one + "s") => (n === 1 ? `1 ${one}` : `${n} ${many}`);
const count = (n) => ["no", "one", "two", "three", "four", "five", "six"][n] ?? String(n);

export { suggestedTeam } from "./tools.mjs";

/**
 * A brief the user probably means, if one is lying where the command was run
 * or at the top of the project. Returns its path relative to the first folder
 * given, which is how it is shown.
 */
export function likelyBrief(...folders) {
  for (const folder of [...new Set(folders)]) {
    for (const name of BRIEF_NAMES) {
      for (const candidate of [name, path.join("docs", name)]) {
        const file = path.join(folder, candidate);
        if (statSafe(file)?.isFile()) return path.relative(folders[0], file);
      }
    }
  }
  return null;
}

function worktreesBase(located, settings = preferences().settings) {
  return located.project?.worktreesDir ?? projectBase(located.primary, settings);
}

/** The values setup suggests instead of asking for (S5). */
export async function suggestions(located) {
  const pending = located.project?.pending ?? null;
  // Another round starts from the team and mode of the current one.
  const last = located.kind === "initialized" ? currentRound(located.project) : null;
  const team = last && (last.mode === "council" ? last.cfg.seats : [last.cfg.lead, ...last.cfg.workers]);
  const { settings, warning } = preferences();
  const tools = discover(settings);
  const members = pending?.members ?? team ?? settings.members ?? suggestedTeam(tools, settings.interface);
  return {
    mode: pending?.mode ?? last?.mode ?? "council",
    members,
    suggestedMembers: !pending && !team && !settings.members,
    lead: pending?.lead ?? last?.cfg.lead ?? members[0],
    objective: pending?.objective ?? "",
    deferBrief: pending?.deferBrief ?? false,
    plan: pending?.plan ?? null,
    round: pending?.round ?? nextRound(located.primary),
    port: located.project?.port ?? await suggestPort(located.primary),
    worktreesDir: worktreesBase(located, settings),
    settings, warning, tools, assignments: pending?.assignments ?? (last ? roundAssignments(last.cfg) : {}),
  };
}

/** The round a set-up project is on: { round, mode, cfg }. */
export function currentRound(project) {
  const round = project.current;
  const mode = project.rounds[round]?.mode;
  const cfg = mode ? readJson(path.join(roundDir(project.primary, mode, round), "config.json")) : null;
  return cfg ? { round, mode, cfg } : null;
}

/** Opening another round can change the default launcher, never an active round's Git baseline. */
export function activeOwners(project, root) {
  const owners = [];
  for (const [id, entry] of Object.entries(project?.rounds ?? {})) {
    const dir = roundDir(project.primary, entry.mode, id);
    const cfg = readJson(path.join(dir, "config.json"));
    if (!cfg?.roots || cfg.dir !== dir || cfg.project !== project.id) {
      throw Error("Cannot verify the worktrees of " + id + ". Restore its round configuration before moving a checkout.");
    }
    if (!Object.values(cfg.roots).includes(root)) continue;
    if (entry.mode === "council" ? councilStage(cfg) !== "closed" : !fs.existsSync(path.join(dir, "ended.json"))) owners.push(id);
  }
  return owners;
}

function verifyPrimary(p) {
  const repo = inspectGitRepo(p.primary);
  if (repo.isRepo !== p.located.repo.isRepo || (repo.isRepo &&
      (repo.branch !== p.git.branch || (repo.headSha ?? null) !== p.baseline || repo.commonDir !== p.located.repo.commonDir))) {
    throw Error("The primary checkout changed after preview. Review its branch and baseline again.");
  }
  if (p.fresh) {
    const current = readProject(p.primary);
    if (current?.id !== p.project.id || current.current !== p.project.current ||
        JSON.stringify(current.rounds) !== JSON.stringify(p.project.rounds)) {
      throw Error("The active rounds changed after preview. Review the new round again.");
    }
  }
}

function gitIdentityError(cwd) {
  const res = spawnSync("git", ["var", "GIT_COMMITTER_IDENT"], { cwd, encoding: "utf8" });
  if (res.status === 0) return null;
  return "Git does not know who you are, and the first commit needs an author. Run:\n" +
    '  git config --global user.name "Your Name"\n  git config --global user.email "you@example.com"\nthen run setup again.';
}

// Only explicit requests to defer scoping are guidance. Arbitrary questions,
// including "Help me decide between A and B", remain concrete input.
export function kickoffGuidance(text) {
  const prompt = text.trim().replace(/^(?:(?:please|facilitator)[, ]+)+/i, "").replace(/[.!? ]+$/, "");
  if (/^(?:tbd|to be decided|discuss with (?:the )?facilitator|interview me(?: first)?|ask me first)$/i.test(prompt)) return true;
  if (/^(?:ask|interview) me (?:about |for |to clarify )?(?:my |the )?(?:goals?|question|brief|requirements)(?: first)?$/i.test(prompt)) return true;
  return /^(?:help me |let['’]s )?(?:define|discuss|clarify|decide on) (?:the |my |our )?(?:question|goals?|brief|requirements)(?: with me)?(?: first| later| in chat)?$/i.test(prompt);
}

function firstLine(text) {
  const line = text.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";
  return line.length > 200 ? line.slice(0, 197) + "..." : line;
}

function listFiles(files, limit = 5) {
  return files.slice(0, limit).join(", ") + (files.length > limit ? ` and ${files.length - limit} more` : "");
}

const reuseError = (root, repo) => isProjectCheckout(root, repo.commonDir) ? null
  : `${root} is no longer a worktree of this project. Restore the original checkout or repair its Git registration before setup.`;

/**
 * Works out what setup would do. Returns { errors, preview, ... }. Nothing is
 * written. With errors, there is nothing to apply.
 */
export async function plan(located, input) {
  const errors = [];
  const notes = [];
  const kind = located.kind;
  if (kind === "linked" || kind === "seat") {
    return { errors: [`${located.root} is a linked worktree of ${located.primary}. Setup covers the whole project: run it from ${located.primary}.`], preview: [] };
  }
  const elsewhere = misplaced(located);
  if (elsewhere) return { errors: [elsewhere], preview: [] };
  const primary = located.primary;
  const project = located.project ?? null;
  // In a project that is set up, the only thing left to plan is another round.
  const fresh = kind === "initialized";
  if (fresh && !input.fresh) {
    return { errors: [`${primary} is already set up. To open another round, run .board/board new there.`], preview: [] };
  }
  // What an interrupted run was doing, so the same command continues it.
  const pending = project?.pending ?? null;
  const name = project?.name ?? path.basename(primary);
  const slug = project?.slug ?? slugify(name);
  const mode = input.mode;
  if (mode !== "council" && mode !== "swarm") errors.push("Choose what to start: --council to compare ideas, or --swarm to build together.");

  const members = [...(input.members ?? [])];
  const lead = mode === "swarm" ? (input.lead ?? members[0]) : null;
  const team = mode ? teamError({ mode, members, lead }) : null;
  if (team) errors.push(team);
  const workers = members.filter((m) => m !== lead);
  const participants = mode === "council" ? [FACILITATOR, ...members] : members;
  const assignments = assignmentsFor(participants, input);
  if (input.warning) notes.push(input.warning);
  for (const { warning } of input.tools ?? []) if (warning) notes.push(warning);

  const round = input.round ?? (pending && pending.mode === mode ? pending.round : nextRound(primary));
  const badRound = roundError(round);
  if (badRound) errors.push(badRound);
  else if (usedRounds(primary).has(round) && pending?.round !== round) {
    errors.push(`Round ${round} already exists in ${boardDir(primary)}. Choose another round ID.`);
  }

  // The question and the brief.
  let objective = String(input.objective ?? "").trim();
  // A question read from the brief is read again each time, so it follows the file if the file is edited before a retry.
  const asked = objective;
  const guidance = mode === "council" && !input.plan && kickoffGuidance(objective) ? objective : null;
  if (guidance) objective = "";
  let brief = null;
  let briefFrom = null;
  if (input.plan) {
    const file = path.resolve(located.cwd ?? located.root, input.plan);
    const stat = statSafe(file);
    if (!stat?.isFile()) errors.push(`The brief ${file} ${stat ? "is not a file" : "does not exist"}. Give the path of a text file.`);
    else if (!stat.size) errors.push(`The brief ${file} is empty.`);
    else {
      brief = fs.readFileSync(file);
      if (!brief.toString().trim()) errors.push("The brief " + file + " is empty.");
      briefFrom = file;
      if (!objective) objective = firstLine(brief.toString());
    }
  } else if (mode === "council" && objective) {
    brief = Buffer.from(`# Question\n\n${objective}\n`);
  }
  if (input.deferBrief && (mode !== "council" || asked || input.plan)) errors.push("--defer-brief requires --council and cannot be combined with --objective, --plan or --swarm.");
  if (mode === "council" && !objective && !input.plan && !input.deferBrief && !guidance) {
    errors.push("A Council needs something to decide: a question (--objective), a brief file (--plan) or --defer-brief.");
  }
  const intent = {
    kind: briefFrom ? "file" : guidance ? "guidance" : input.deferBrief ? "deferred" : "question",
    objective: asked, guidance, source: briefFrom, digest: brief ? sha(brief) : null,
  };

  // A run that stopped before the round opened may be continued with another brief. Say so.
  const briefChanged = pending?.plan && briefFrom && path.resolve(pending.plan) !== briefFrom ? pending.plan : null;

  // Nothing of the user's may sit where Huddle keeps its own files.
  const repo = located.repo;
  const pinned = !badRound && (mode === "council" || mode === "swarm") ? path.join(".board", mode, round) : null;
  errors.push(...ownershipErrors(primary, { primary: true, isRepo: repo.isRepo, pinned }));

  // Git.
  const git = { init: !repo.isRepo, firstCommit: !repo.isRepo || !repo.hasCommits, branch: repo.isRepo ? repo.branch : "main" };
  if (git.firstCommit) {
    const who = gitIdentityError(primary);
    if (who) errors.push(who);
  }
  // A round starts from the commit the primary checkout is on.
  const baseline = repo.headSha ?? null;

  // Worktrees.
  const base = fresh ? project.worktreesDir
    : input.worktreesDir ? path.resolve(located.cwd ?? primary, input.worktreesDir) : worktreesBase(located);
  // Places are compared with links followed: /tmp and /private/tmp are one folder.
  const home = canonical(primary);
  const inside = (inner, outer) => inner === outer || inner.startsWith(outer + path.sep);
  const baseInside = inside(canonical(base), home);
  if (baseInside) errors.push(`Worktrees cannot go inside the project folder (${base}). Choose a folder outside ${primary}.`);
  const registered = repo.isRepo ? listWorktrees(primary) : [];
  const seats = [];
  const taken = new Map();
  for (const member of team ? [] : members) {
    const target = path.join(base, member);
    const place = canonical(target);
    // Every participant needs a folder of its own, and none may be the project folder: that one is the facilitator's or the observer's.
    if (!baseInside && (inside(place, home) || inside(home, place))) {
      errors.push(`${member}'s worktree would be ${target}, which ${place === home ? "is the project folder itself" : "overlaps the project folder"}. Choose another worktree folder, or another name for ${member}.`);
      continue;
    }
    if (taken.has(place)) {
      errors.push(`${member} and ${taken.get(place)} would share the worktree ${target}. Each participant needs its own name and folder.`);
      continue;
    }
    taken.set(place, member);
    const existing = registered.find((w) => canonical(w.path) === place);
    const seat = { name: member, role: mode === "council" ? "member" : member === lead ? "lead" : "worker", path: target };
    seat.canonical = place;
    if (existing) {
      const mismatch = reuseError(existing.path, repo);
      if (mismatch) {
        errors.push(mismatch);
        continue;
      }
      Object.assign(seat, { action: "reuse", branch: existing.branch ?? "(detached)", head: existing.head, path: existing.path });
      errors.push(...ownershipErrors(existing.path, { pinned }));
      // Another round moves a worktree only when nothing on it would be lost; the first setup moves none.
      if (fresh && baseline) {
        seat.fit = worktreeFit(existing.path, baseline, { expendable: kitOwns });
        seat.owners = activeOwners(project, existing.path);
        if (seat.owners.length) {
          if (seat.fit.movable) seat.fit = { ...seat.fit, state: "active", movable: false };
          else notes.push(`${member}'s worktree is used by ${seat.owners.join(", ")}. Its branch and commit stay in place.`);
        }
      }
      else if (baseline && existing.head && existing.head !== baseline) {
        notes.push(`${member}'s worktree is at ${existing.head.slice(0, 10)}, not the baseline ${baseline.slice(0, 10)}. It is left as it is.`);
      }
    } else {
      seat.branch = `${slug}-${member}`;
      const bad = branchError(seat.branch, primary);
      if (bad) errors.push(bad);
      const stat = fs.statSync(target, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || fs.readdirSync(target).length)) {
        errors.push(`${target} already exists and is not one of this project's worktrees. Move it, or choose another worktree folder.`);
      }
      const elsewhere = registered.find((w) => w.branch === seat.branch);
      if (elsewhere) errors.push(`Branch ${seat.branch} is checked out at ${elsewhere.path}. Remove that worktree or rename the participant.`);
      const branchSha = repo.isRepo && repo.hasCommits
        ? runGit(["rev-parse", "--verify", "--quiet", `refs/heads/${seat.branch}`], { cwd: primary, allowFailure: true }) : null;
      if (branchSha?.status === 0) {
        Object.assign(seat, { action: "attach", head: branchSha.stdout });
        if (baseline && branchSha.stdout !== baseline) {
          notes.push(`Branch ${seat.branch} already exists at ${branchSha.stdout.slice(0, 10)}, not the baseline ${baseline.slice(0, 10)}. It is kept as it is.`);
        }
      } else seat.action = "create";
    }
    seats.push(seat);
  }

  // The Board.
  const port = Number(fresh ? project.port : input.port ?? project?.port ?? await suggestPort(primary));
  let board = "start";
  if (!Number.isInteger(port) || port < 1024 || port > 65535) errors.push(`${input.port} is not a usable port. Choose a number from 1024 to 65535.`);
  else {
    const held = await portState(primary, port);
    if (held.state === "ours") board = "reuse";
    else if (held.state !== "free") errors.push(fresh ? await savedPortConflict(primary, port, held) : portConflict(port, held));
  }

  // Local work that worktrees will not contain.
  const absent = [];
  if (git.firstCommit) {
    const files = located.kind === "folder" ? located.files
      : [...new Set([...located.changes.staged, ...located.changes.untracked])].sort();
    if (files.length) absent.push(`Worktrees start empty. ${plural(files.length, "file")} here ${files.length === 1 ? "is" : "are"} not committed and will not be in them: ${listFiles(files)}.` +
      (located.changes?.staged.length ? " Staged work stays staged." : ""));
  } else {
    const { staged, unstaged, untracked } = located.changes;
    const changed = [...new Set([...staged, ...unstaged])].sort();
    if (changed.length) absent.push(`${plural(changed.length, "changed file")} here ${changed.length === 1 ? "is" : "are"} not committed and will not be in the worktrees: ${listFiles(changed)}.`);
    if (untracked.length) absent.push(`${plural(untracked.length, "untracked file")} will not be in the worktrees: ${listFiles(untracked)}.`);
  }

  const result = {
    errors, notes, kind, located, primary, project, name, slug, mode, round, members, lead, workers, assignments,
    // The brief is kept by its full path, so a continued setup finds it from any folder.
    objective, asked, brief, briefFrom, intent, deferBrief: input.deferBrief ?? false, plan: briefFrom ?? input.plan ?? null, git, baseline, base, seats, port, board,
    interactive: input.interactive ?? false, align: input.align ?? true,
    fresh, last: fresh ? currentRound(project) : null, continuing: Boolean(pending), briefChanged,
    // One Swarm runs at a time: a new one ends the ones before it.
    ending: fresh && mode === "swarm" ? openSwarms(project, round) : [],
  };
  if (!errors.length) {
    const conflict = interruptedRound(result, project);
    if (conflict) errors.push(conflict);
  }
  result.preview = errors.length ? [] : preview(result, absent);
  return result;
}

// A retry can change a brief before a round is created. Once its config
// exists, check the original choices before touching pending state or Git.
function interruptedRound(p, project) {
  const pending = project?.pending;
  if (!pending) return null;
  if (roundError(pending.round) || !["swarm", "council"].includes(pending.mode))
    return "Restore the original pending round in the project records.";
  const dir = roundDir(p.primary, pending.mode, pending.round);
  const saved = readRecord(path.join(dir, "config.json"));
  if (!saved) return null;
  const same = p.mode === saved.mode && p.round === saved.round &&
    p.base === project.worktreesDir && p.baseline === saved.baseline &&
    isDeepStrictEqual(p.assignments, saved.assignments) &&
    (p.mode === "council"
      ? isDeepStrictEqual(p.members, saved.seats) && isDeepStrictEqual(p.intent, saved.setup)
      : p.lead === saved.lead && isDeepStrictEqual(p.workers, saved.workers) &&
        p.objective === saved.objective && (saved.brief ? sha(fs.readFileSync(path.join(dir, "brief.md"))) : null) === p.intent.digest);
  return same ? null : "Setup already started for " + pending.mode + " " + pending.round +
    ". Retry with the original team, assignments, baseline and brief before opening a different round.";
}

function preview(p, absent) {
  const title = `${p.mode === "council" ? "Council" : "Swarm"} ${p.round}`;
  const lines = [];
  if (p.continuing) {
    lines.push("Continuing the setup that stopped earlier. Finished steps are not repeated.");
    if (p.briefChanged) lines.push(`That run used the brief ${p.briefChanged}. This one uses ${p.briefFrom}.`);
    lines.push("");
  }
  lines.push(title, "");
  if (p.last) {
    const was = `${p.last.mode === "council" ? "Council" : "Swarm"} ${p.last.round}`;
    const own = path.join(".board", p.last.mode, p.last.round, "board");
    const stage = p.last.mode === "council" ? councilStage(p.last.cfg) : ended(p.last.cfg) ? "closed" : null;
    lines.push(stage === "closed" ? `${was} is closed. Its records stay.`
      : stage ? `${was} is at the ${stage} stage and is not closed. It stays open, and its participants reach it with ${own} in their folders.`
        : p.ending.includes(p.last.round) ? `${was} ends when this round opens. One Swarm runs at a time. ` +
          `Its tasks and discussion stay readable with ${own} in its participants' folders. Tasks it has not finished are not carried over.`
          : `${was} keeps its tasks and records, and its participants reach it with ${own} in their folders.`);
    for (const id of p.ending.filter((id) => id !== p.last.round)) lines.push(`Swarm ${id} ends too. Its records stay.`);
    lines.push(`In the project folder and each worktree below, .board/board switches to ${p.round}.`, "");
  }

  // Both folders are shown in full, once. A worktree elsewhere keeps its own full path.
  const folder = (seat) => canonical(seat.path) === path.join(canonical(p.base), seat.name) ? seat.name + path.sep : seat.path;
  const council = p.mode === "council";
  const rows = [["Project", p.primary], ["Worktrees", p.base + path.sep]];
  if (council) rows.push(["Question", p.objective || "Discuss with the facilitator. Kickoff has no time limit."]);
  else rows.push(["Goal", p.objective || "open; the lead asks you in its chat"]);
  if (council && p.intent.guidance) rows.push(["Guidance", p.intent.guidance + " (private to the facilitator)"]);
  lines.push(...table(rows, p.align, ": "), "", "Team");
  lines.push(...table(Object.entries(p.assignments).map(([name, assignment]) => {
    const seat = p.seats.find((s) => s.name === name);
    return [name + (name === p.lead ? " (lead)" : ""), toolLabel(assignment), seat ? folder(seat) : "project folder",
      !seat ? "" : seat.branch === "(detached)" ? "not on a branch" : "branch " + seat.branch];
  }), p.align).map((line) => "  " + line));
  if (!council) lines.push("  The project folder observes. The team does not change it.");

  lines.push("", "Setup will");
  const step = (text) => lines.push("  • " + text);
  if (p.git.init) step(`Initialize a repository on main and make an empty first commit.`);
  else if (p.git.firstCommit) step(`Make an empty first commit on ${p.git.branch}. No existing file is added to it.`);
  else if (p.fresh) step(`Make no commit. The round's baseline is ${p.git.branch} @ ${p.baseline.slice(0, 10)}, where this folder is now.`);
  else step(`Make no commit. Worktrees start at ${p.git.branch} @ ${p.baseline.slice(0, 10)}.`);
  const created = p.seats.filter((seat) => !seat.fit && seat.action === "create").map((seat) => seat.name);
  if (created.length) step(`Create ${created.length === 1 ? "a worktree and new branch" : "worktrees and new branches"} for ${created.join(", ")}.`);
  for (const seat of p.seats) {
    const where = `worktree ${folder(seat)} (branch ${seat.branch})`;
    const at = seat.fit ? `at ${seat.fit.head.slice(0, 10)}` : "";
    if (seat.fit?.state === "current") step(`Reuse ${where}, already at the baseline.`);
    else if (seat.fit?.state === "active") step("Leave " + where + " as it is, " + at + " for open round " + seat.owners.join(", ") + ".");
    else if (seat.fit?.movable) step(`Move ${where} to the baseline: every commit on it is already there.`);
    else if (seat.fit?.state === "dirty") step(`Leave ${where} as it is, ${at}: it has uncommitted changes.`);
    else if (seat.fit?.state === "blocked") step(`Leave ${where} as it is, ${at}: ${blockedBy(seat.fit.files)}`);
    else if (seat.fit?.state === "detached") step(`Leave worktree ${folder(seat)} as it is, ${at}: it is not on a branch.`);
    else if (seat.fit?.state === "unknown") step(`Leave ${where} as it is, ${at}: Git could not compare it with the baseline.`);
    else if (seat.fit) {
      step(`Leave ${where} as it is, ${at}: ${plural(seat.fit.commits, "commit")} on it ${seat.fit.commits === 1 ? "is" : "are"} not in the baseline.` +
        ` To start the round from that work, cancel, merge ${seat.branch} into ${p.git.branch}, and run this again.`);
    } else if (seat.action === "reuse") step(`Reuse ${where}.`);
    else if (seat.action === "attach") step(`Create worktree ${folder(seat)} on the existing branch ${seat.branch}.`);
  }
  if (p.fresh) step(`Add the round's records in ${path.relative(p.primary, roundDir(p.primary, p.mode, p.round))}${path.sep}.`);
  else step(`Add .board${path.sep} to the project folder for session records, the Board's data and Huddle ${pkg.version}.`);
  step("Add the swarm-board skill and a .board launcher to the project folder and each worktree.");
  step("Keep all of these files out of Git through .git/info/exclude.");
  if (p.briefFrom) step(`Share a copy of ${p.briefFrom} as the ${council ? "approved " : ""}round brief.`);
  else if (council && p.brief) step("Share the question as the approved round brief.");
  step(p.board === "reuse" ? `Keep using this project's Board at ${inspectorUrl(p.port)}`
    : p.fresh ? `Start this project's Board again on ${inspectorUrl(p.port)}`
      : `Start a Board on ${inspectorUrl(p.port)} (reachable from this computer only)`);

  const check = [...absent, ...p.notes];
  if (check.length) lines.push("", "Check first", ...check.map((line) => "  • " + line));
  // The conversation offers its own ways to start, so these belong to the preview for scripts.
  if (!p.interactive) lines.push("", "Setup starts no agent. Choose how to start after setup.", `Runs on Node ${process.version} at ${fs.realpathSync(process.execPath)}`);
  return lines;
}

/** Why a worktree stays put when the baseline would bring files to paths that hold ignored files of its own. */
function blockedBy(files) {
  return `the baseline adds ${listFiles(files)}, and ${files.length === 1 ? "a file of that name is" : "files of those names are"} already there, ignored by Git. ` +
    `Moving would replace ${files.length === 1 ? "it" : "them"}. To move this worktree, move ${files.length === 1 ? "that file" : "those files"} aside there first.`;
}

// Keep folder names out of instructions pasted into an agent. The UI shows
// the exact folder separately and the pinned check verifies the intended seat.
export function joinInstruction(cfg, seat, tool) {
  const command = ".board/" + cfg.mode + "/" + cfg.round + "/board";
  return JOIN + " First run " + command + " check --seat " + seat + (tool ? " --tool " + tool : "") +
    ". Stop on any mismatch. Follow the returned prompt and listening recipe." +
    (tool === "agy" ? " Keep one wait attached with IsDaemon false. After handling each batch, run its ackCommand and immediately reattach with restartCommand while open." : "");
}

/** The one block a user reads after setup, and again after a restart (S10). */
export function launchBlock({ mode, round, primary, seats, lead, inspector, talk, cfg, state = "ready · waiting for participants" }) {
  const label = mode === "council" ? "Council" : "Swarm";
  const rows = mode === "council"
    ? [["Facilitator (your choice of agent)", primary], ...seats.map((s) => [s.name, s.path])]
    : [...seats.map((s) => [s.name === lead ? `${s.name} (lead)` : s.name, s.path])];
  const { home, cli } = commands(primary);
  if (mode === "swarm" && cfg && ended(cfg)?.closedBy) {
    return [label + " " + round + " · closed", "Review the outcome with " + cli + " status or start another round with " + cli + " new."].join("\n");
  }
  const current = cfg?.layout === 2;
  const team = current ? roundAssignments(cfg) : {};
  const leadName = mode === "council" ? "facilitator" : lead;
  const available = current ? discover(preferences().settings, { handlers: {} }) : [];
  const example = Object.keys(team).find((s) => team[s]?.interface === "cli" &&
    available.some((t) => t.id === team[s].tool && t.file && verified.cli[t.id]));
  const width = Math.max(...rows.map(([who]) => who.length)) + 3;
  return [
    `${label} ${round} ${state}`,
    "",
    ...(current ? ["Stay in " + primary + " to start CLI agents.", "Assigned folders"] : ["Open one agent session in each folder"]),
    ...rows.map(([who, where]) => `  ${who.padEnd(width)}${where}`),
    "",
    ...(current ? [accessGuide(cfg), "", "If joining manually, paste the instruction for that seat.",
      ...Object.entries(team).map(([seat, assignment]) => "  " + seat + " · " + joinInstruction(cfg, seat, assignment.tool))]
      : ["Give each session this instruction", "  " + JOIN]),
    "",
    `Talk to everyone in the ${mode === "council" ? "facilitator" : "lead"} chat or at`,
    `  ${inspector}  ->  ${talk}`,
    "",
    ...(current ? [
      "For this round reply in user → #" + cfg.threads.user + " · " + inspector + "activity?thread=" + cfg.threads.user,
      "New user posts reach all open rounds. Mention @" + (mode === "council" ? "facilitator" : "lead") + " to reach that role.",
      ...(cfg.briefStatus === "awaiting_user" ? ["Begin with " + leadName + " and discuss your goals. Kickoff is untimed."] : []),
      "",
      ...(example ? [cli + " run · Choose a CLI agent, or use " + cli + " run " + example] : []),
      cli + " launch · Show all launch instructions",
      cli + " launch --open · Review selected agents",
      home + " · Return home",
    ] : []),
    "Check progress from " + primary + " with " + cli + " status",
  ].map(display).join("\n");
}

/**
 * Carries out a plan. Each step first looks at what is already there, so a
 * second run after a failure continues instead of repeating. On failure the
 * error says what was finished and what to do next.
 */
export async function apply(p) {
  const done = [];
  try {
    return await run(p, done);
  } catch (error) {
    const lines = [`Setup stopped: ${error.message}`];
    if (done.length) lines.push(`Finished before that: ${done.join("; ")}.`);
    lines.push(done.length
      ? "Nothing needs to be undone. Fix the problem above, then run the same command again. It continues from here."
      : "Nothing was changed. Fix the problem above, then run the same command again.");
    const wrapped = new Error(lines.join("\n"));
    wrapped.reported = true;
    throw wrapped;
  }
}

async function run(p, done) {
  const primary = p.primary;
  const latest = readProject(primary);
  if (!isDeepStrictEqual(latest?.pending, p.project?.pending) || latest?.current !== p.project?.current)
    throw Error("Setup changed after the preview. Review the project again.");
  const conflict = interruptedRound(p, latest);
  if (conflict) throw Error(conflict);
  // Asked again at the moment of writing: the folder may have changed since the preview.
  const reused = p.seats.filter((seat) => seat.action === "reuse");
  const registered = reused.length ? listWorktrees(primary) : [];
  for (const seat of reused) {
    checkWorktree(registered.find((wt) => wt.path === seat.path), seat);
    const mismatch = reuseError(seat.path, p.located.repo);
    if (mismatch) throw Error(mismatch);
  }
  verifyPrimary(p);
  const pinned = path.join(".board", p.mode, p.round);
  const blocked = [...ownershipErrors(primary, { primary: true, isRepo: !p.git.init, pinned }),
    ...reused.flatMap((seat) => ownershipErrors(seat.path, { pinned }))];
  if (blocked.length) throw new Error(blocked[0]);
  if (p.git.init) {
    runGit(["init", "-b", "main"], { cwd: primary });
    done.push("Git repository on main");
  }
  let repo = inspectGitRepo(primary);
  if (!repo.hasCommits) {
    // --only with no paths commits nothing from the index: staged work stays staged.
    runGit(["commit", "--allow-empty", "--only", "-m", FIRST_COMMIT], { cwd: primary });
    repo = inspectGitRepo(primary);
    done.push("empty first commit");
  }
  const baseline = p.baseline ?? repo.headSha;
  ensureIgnoreEntries(path.join(repo.commonDir, "info", "exclude"), [".board/", ".DS_Store"]);

  const project = p.project ?? newProject({ primary, name: p.name, slug: p.slug, worktreesDir: p.base, port: p.port });
  Object.assign(project, { port: p.port, url: boardUrl(p.port), inspector: inspectorUrl(p.port), worktreesDir: p.base });
  if (project.state !== "ready") project.state = "setting-up";
  project.pending = { mode: p.mode, round: p.round, members: p.members, lead: p.lead, assignments: p.assignments, objective: p.asked, plan: p.plan, deferBrief: p.deferBrief };
  writeProject(project);

  // Everything written from here on points at the project's own copy of the kit.
  stageRuntime(primary);
  done.push(`Huddle ${pkg.version} in ${path.join(boardDir(primary), "runtime")}`);

  const roots = {};
  const branches = {};
  const moved = [];
  for (const seat of p.seats) {
    // Only a worktree the preview said would move is moved, and its fit is checked again at that moment:
    // it may have changed since. A branch that is only being given a worktree stays where it is.
    const beforeChange = () => {
      if (canonical(seat.path) !== seat.canonical) throw Error("The worktree path changed after preview: " + seat.path);
      if (!p.fresh) return;
      verifyPrimary(p);
      if (seat.fit?.movable && activeOwners(readProject(primary), seat.path).length) {
        throw Error("An open round is using " + seat.path + ". Its worktree cannot move.");
      }
    };
    beforeChange();
    const wt = ensureAgentWorktree({ repoRoot: primary, worktreePath: seat.path, branchName: seat.branch, baseRef: baseline,
      preview: seat, beforeChange, sync: Boolean(seat.fit?.movable), expendable: kitOwns });
    roots[seat.name] = fs.realpathSync(wt.path);
    branches[seat.name] = wt.branch;
    // A newly checked out branch can bring its own files into the launcher paths.
    if (wt.created || wt.synced) {
      const conflicts = ownershipErrors(wt.path, { pinned });
      if (conflicts.length) throw Error(conflicts[0]);
    }
    // The result repeats which worktrees stayed behind the baseline, as found now or at the preview.
    const fit = wt.syncReason ? { state: wt.syncReason, head: wt.head, commits: wt.commits, files: wt.files } : seat.fit;
    const left = `${wt.path} left as it is at ${fit?.head.slice(0, 10)}: `;
    if (wt.synced) moved.push(`${wt.path} moved to the baseline ${baseline.slice(0, 10)}`);
    else if (fit?.state === "active") moved.push(left + "open round " + seat.owners.join(", "));
    else if (fit?.state === "dirty") moved.push(left + "it has uncommitted changes");
    else if (fit?.state === "blocked") moved.push(left + blockedBy(fit.files));
    else if (fit?.state === "detached") moved.push(left + "it is not on a branch");
    else if (fit?.state === "unknown") moved.push(left + "Git could not compare it with the baseline");
    else if (fit?.state === "ahead") moved.push(left + `${plural(fit.commits, "commit")} on it ${fit.commits === 1 ? "is" : "are"} not in the baseline`);
  }
  done.push(`worktrees for ${p.members.join(", ")}`);

  const board = await ensureBoard(primary, p.port);
  // A retry needs to recognize our process record even if opening the round stops halfway.
  if (board.pid && board.pid !== project.boardPid) writeProject(Object.assign(project, { boardPid: board.pid }));
  done.push(`Board on port ${p.port}`);

  const opened = p.mode === "council"
    ? openCouncil({ project, round: p.round, assignments: p.assignments, members: p.members, roots, branches: { [FACILITATOR]: repo.branch, ...branches }, intent: p.intent, objective: p.objective, brief: p.brief, baseline })
    : openSwarm({ project, round: p.round, assignments: p.assignments, lead: p.lead, workers: p.workers, roots, branches, objective: p.objective, brief: p.brief, baseline, baseBranch: repo.branch });
  const kept = installSkills(repo, opened.sessions);
  done.push(`${p.mode === "council" ? "Council" : "Swarm"} ${p.round}`);
  for (const session of opened.sessions) checkSeat(session, opened.cfg);

  if (p.mode === "swarm") retireSwarms(project, opened.cfg);
  const kit = runtimeInfo(opened.cfg.runtime);
  project.rounds[p.round] = { mode: p.mode, dir: roundDir(primary, p.mode, p.round), runtime: opened.cfg.runtime,
    kit: kit ? { version: kit.version, digest: kit.digest } : null, openedAt: project.rounds[p.round]?.openedAt ?? new Date().toISOString() };
  Object.assign(project, { current: p.round, state: "ready", pending: null });
  writeProject(project);

  return {
    project, cfg: opened.cfg, board, kept, moved,
    block: launchBlock({ mode: p.mode, round: p.round, primary, lead: p.lead, inspector: project.inspector, talk: opened.cfg.talk, cfg: opened.cfg,
      seats: p.seats.map((s) => ({ name: s.name, path: roots[s.name] })) }),
  };
}

/** Lines to show beside the result: kept skill files and moved worktrees. */
export function afterNotes(result) {
  const lines = [];
  for (const line of result.moved) lines.push(`Worktree ${line}`);
  const kept = keptSkillNote(result.kept);
  if (kept) lines.push(kept);
  return lines;
}

/** Answers taken from flags, for scripted setup. */
export function answersFromFlags(flags) {
  if (flags.council && flags.swarm) throw new Error("Choose one of --council and --swarm.");
  const mode = flags.council ? "council" : flags.swarm ? "swarm" : null;
  if (flags["defer-brief"] && (mode !== "council" || flags.objective !== undefined || flags.plan !== undefined)) throw Error("--defer-brief requires --council and cannot be combined with --objective, --plan or --swarm.");
  if (flags.lead !== undefined && mode === "council") throw new Error("--lead applies to a Swarm. A Council's facilitator is the session in the primary checkout.");
  const text = (key) => (typeof flags[key] === "string" ? flags[key] : undefined);
  for (const key of ["agents", "lead", "objective", "plan", "port", "round", "worktrees-dir"]) {
    // An empty value is usually an unset variable in a script. It never means "use the default".
    if (flags[key] === true || (typeof flags[key] === "string" && !flags[key].trim())) throw new Error(`--${key} needs a value.`);
  }
  return {
    mode,
    members: flags.agents ? parseNames(flags.agents) : undefined,
    lead: text("lead")?.trim().toLowerCase(),
    deferBrief: flags["defer-brief"] === true ? true : undefined,
    objective: text("objective"),
    plan: text("plan"),
    port: flags.port !== undefined ? Number(flags.port) : undefined,
    round: text("round"),
    worktreesDir: text("worktrees-dir"),
  };
}

export { FACILITATOR, OBSERVER };
