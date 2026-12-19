// A Swarm round: a lead assigns tasks to workers, each in its own worktree.
import fs from "node:fs";
import path from "node:path";
import { writeLauncher } from "./launcher.mjs";
import { OBSERVER } from "./names.mjs";
import { readJson, roundDir, writeJson } from "./project.mjs";
import { connect, immutable, once, rootPost, seatHome } from "./round.mjs";
import { runtimeRoot } from "./runtime.mjs";
import { runVb } from "./vb.mjs";

export const home = (root, round) => seatHome(root, "swarm", round);
export const TALK = "work/talk";
export const HANDOFFS = "work/handoffs";

export function load(dir) {
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8"));
  if (cfg.dir !== dir) throw Error("Round configuration in " + dir + " belongs to " + cfg.dir);
  return cfg;
}

/** Every task of a round carries this label. Queues are shared by a project's Swarms, so the label is what tells their tasks apart. */
export const taskLabel = (cfg) => "round=" + cfg.round;

export const endedFile = (dir) => path.join(dir, "ended.json");

/** { round, by, at, cursor } once a later Swarm has opened, otherwise null. An ended round is read, not worked in. */
export const ended = (cfg) => readJson(endedFile(cfg.dir));

/** Read shared Board channels as this round saw them, for both status and the seat's read command. */
export function readSwarm(cfg, call, target = cfg.talk, ...filters) {
  const channel = target === cfg.talk;
  const read = (...args) => call("read", target, ...(channel ? ["--limit", "200"] : []), ...args);
  let data = read(...filters);
  const end = ended(cfg);
  const first = BigInt(cfg.threads.welcome);
  const within = (message) => BigInt(message.id) >= first && (!end || BigInt(message.id) <= BigInt(end.cursor));
  const cursor = end?.cursor ?? data.cursor;
  if (!channel) {
    if (!data.message.channel.startsWith("work/") || !within(data.message)) throw Error(`Thread ${target} is outside Swarm ${cfg.round}.`);
    const replies = data.replies.filter(within);
    // The Board also accepts a reply's ID and returns the entire thread.
    if (data.message.id !== target && !replies.some((r) => r.id === target)) throw Error(`Reply ${target} is outside Swarm ${cfg.round}.`);
    return { ...data, replies, cursor };
  }

  const threads = [];
  const newest = (thread) => BigInt((thread.last ?? thread.message).id);
  for (;;) {
    const atStart = data.threads.some((t) => newest(t) <= first);
    const visible = data.threads.filter((t) => within(t.message));
    // A later reply can replace the summary of a thread we still need. Rebuild only those summaries.
    for (const t of visible) {
      if (t.last && !within(t.last)) {
        const replies = call("read", t.message.id).replies.filter(within);
        t.last = replies.at(-1) ?? null;
        t.replies = replies.length;
      }
    }
    threads.unshift(...visible);
    // Filtered reads are paged by status. For a plain read, page past later rounds to reach ours.
    if (filters.length || !end || !data.older || threads.length >= 200 || atStart) break;
    data = read("--before", data.older);
  }
  if (end) threads.sort((a, b) => Number(newest(a) - newest(b)));
  return { ...data, threads: threads.slice(-200), cursor };
}

/** Swarm rounds of a project that are still open, other than `round`. */
export function openSwarms(project, round = null) {
  return Object.entries(project.rounds ?? {})
    .filter(([id, entry]) => entry.mode === "swarm" && id !== round && !fs.existsSync(endedFile(entry.dir)))
    .map(([id]) => id);
}

export const roleOf = (cfg, seat) => (seat === cfg.lead ? "lead" : cfg.workers.includes(seat) ? "worker" : "observer");

/** Each seat's session in a round: where it runs, who it is, and its pinned launcher. */
export function sessions(cfg) {
  return [OBSERVER, cfg.lead, ...cfg.workers].map((seat) => {
    const local = home(cfg.roots[seat], cfg.round);
    return { mode: "swarm", root: cfg.roots[seat], primary: cfg.primary, dir: cfg.dir, round: cfg.round, profile: seat,
      command: path.join(local, "board"), prompt: path.join(local, "prompt.md"), role: roleOf(cfg, seat) };
  });
}

const OPEN_GOAL = "The goal is open. The lead asks the user what the team should build, proposes a goal, gets the user's confirmation and records it here before assigning tasks.";

function welcome(cfg) {
  const rows = [cfg.lead, ...cfg.workers].map((seat) =>
    `| \`${seat}\` | ${seat === cfg.lead ? "lead" : "worker"} | \`${cfg.branches[seat]}\` | ${seat === cfg.lead ? "assigns and integrates" : "`work/" + seat + "`"} |`);
  return [
    `# Swarm ${cfg.round} · ${cfg.name}`,
    "A post or reply in this channel reaches the whole team: the lead and every worker. The lead answers here and assigns the work.",
    "## Goal\n" + (cfg.objective || OPEN_GOAL),
    (cfg.brief ? "Brief: `" + cfg.brief + "`\n\n" : "") + "Baseline: `" + cfg.baseBranch + "` @ `" + cfg.baseline.slice(0, 10) + "`",
    "| Participant | Role | Branch | Queue |\n| :--- | :--- | :--- | :--- |\n" + rows.join("\n"),
    "Each participant works only in its own worktree and branch, commits locally and never pushes. Tasks are claimed from a queue. " +
      "Finished work is reported with a structured handoff in `" + HANDOFFS + "`. Decisions that affect everyone are posted here.",
  ].join("\n\n") + "\n";
}

export function prompt(cfg, seat) {
  const role = roleOf(cfg, seat);
  const cmd = ".board/swarm/" + cfg.round + "/board";
  const lines = [
    "# Swarm " + cfg.round + " · " + seat + " (" + role + ")",
    cfg.objective || "The goal is open.",
    "Start in " + cfg.roots[seat] + ". Use " + cmd + " for this round. It fills in the Board address and your profile, and replaces older board commands and prompts. Run " + cmd + " check first. " +
      "One Swarm runs at a time: if a later Swarm opens, this round ends, the command reads its records and takes no more work, and wait reports closed. Stop then.",
    "Lead: " + cfg.lead + ". Workers: " + cfg.workers.join(", ") + ". Baseline: " + cfg.baseBranch + " @ " + cfg.baseline + "." +
      (cfg.brief ? " Read the brief at " + cfg.brief + "." : ""),
  ];
  if (role === "observer") {
    lines.push("This is the project's primary checkout. It observes: use status and read. The lead coordinates from " + cfg.roots[cfg.lead] + ". Leave this checkout's branch and files alone.");
    return lines.join("\n\n") + "\n";
  }
  lines.push("Work only in your worktree, on branch " + cfg.branches[seat] + ". Never edit " + cfg.primary + " or another participant's worktree. " +
    "Inspect others' commits through the shared object store (git show SHA). Commit locally. Never push.");
  if (role === "lead") {
    lines.push(
      (cfg.objective ? "" : "Before anything else, ask the user in this chat what the team should build and what a good outcome looks like. Propose a goal, wait for the user's confirmation, then record it with " + cmd + " post 'Goal: ...' before assigning tasks. ") +
        "The team talks in " + TALK + ". The user talks to the team through you or by posting there in the Board inspector; status prints its address. Post an instruction the user gives you in chat to " + TALK + " once, and bring the team's open questions back to the user. A worker asks the user with post --question 'text'; when the user answers you in chat, reply ID with that answer, once, and reply to a question only with its answer.",
      "Assign work with " + cmd + " assign WORKER 'brief' (or a file, or - for standard input). Add --needs ID[,ID] for a task that must wait for others, such as a review or an integration. " +
        "Give each task an exclusive file scope and a way to verify it. Start with a short read-only task when the approach is still open. Record decisions that affect everyone with " + cmd + " post 'text'.",
      "Workers report with structured handoffs in " + HANDOFFS + " (thread " + cfg.threads.handoffs + "). Inspect each commit and its checks before integrating it on your branch, then post the integrated commit with " + cmd + " handoff so dependent work can start from it. " +
        "Post milestones the user should see to " + TALK + ", and finish with " + cmd + " post --outcome 'text': what changed, verification results and remaining work, with commits.",
      "Commands: check, status, read [ID], tasks [--state STATE], assign, post [--question|--outcome] 'text', reply ID 'text', handoff JSON|FILE|-, catchup, wait, chunk.",
    );
  } else {
    lines.push(
      "Your queue is work/" + seat + ". List it with " + cmd + " tasks --state ready, then " + cmd + " claim ID before you start. On a long task run " + cmd + " heartbeat ID 'one line of progress' every few minutes to keep the claim.",
      "Touch only the files the task names. When a task is done, commit, run its checks, then report and close it:\n\n" +
        cmd + " handoff '" + JSON.stringify({ task_id: "<id>", agent: seat, phase: "impl", commit_sha: "<full sha>", branch: cfg.branches[seat],
          files_changed: ["..."], checks_passed: true, verification_commands: ["..."], metrics_summary: "...", summary: "..." }) + "'\n" +
        cmd + " complete ID 'Completed at <short sha>'\n\nThe handoff can also be a file, or - for standard input. For a review task, inspect the exact commit, test edge cases and report findings with file and line, or a pass.",
      "The team talks in " + TALK + ". Use read for the discussion, post 'text' for a finding or a blocker the lead should see, and reply ID 'text' to answer a thread. A post or reply by the user or the lead reaches you; your own posts reach the lead, and another worker only when you mention it or answer its thread. To ask the user something, use post --question 'text'. Routine progress belongs in heartbeats, not in " + TALK + ".",
      "Commands: check, status, read [ID], tasks [--state STATE], claim ID, heartbeat ID ['note'], handoff JSON|FILE|-, complete ID ['result'], post [--question] 'text', reply ID 'text', catchup, wait, chunk.",
    );
  }
  lines.push("After each task, wait for the next event with " + cmd + " wait in the background as the swarm-board skill describes. For strict tool timeouts use chunk. Re-arm on exit 2 (quiet), handle exit 0 events then re-arm, report exit 1. No busy polling.");
  return lines.join("\n\n") + "\n";
}

/**
 * Opens a round over worktrees that already exist: the round's files, the
 * channels and queues, and each seat's pinned launcher. Running it again with
 * the same choices changes nothing.
 */
export function openSwarm({ project, round, lead, workers, roots, branches, objective, brief, baseline, baseBranch }) {
  const primary = project.primary;
  const dir = roundDir(primary, "swarm", round);
  const cfg = {
    version: 1, mode: "swarm", project: project.id, name: project.name, primary, dir, round,
    lead, workers, roots: { [OBSERVER]: primary, ...roots }, branches,
    talk: TALK, handoffs: HANDOFFS, queues: Object.fromEntries(workers.map((w) => [w, "work/" + w])),
    objective: objective ?? "", brief: null, baseline, baseBranch, runtime: runtimeRoot(),
  };
  const configFile = path.join(dir, "config.json");
  let saved = null;
  if (fs.existsSync(configFile)) {
    saved = load(dir);
    const same = (key) => JSON.stringify(saved[key]) === JSON.stringify(cfg[key]);
    const changed = ["lead", "workers", "roots", "objective"].filter((key) => !same(key));
    if (saved.mode !== "swarm" || changed.length) {
      throw Error(`Swarm ${round} already exists with a different ${changed[0] ?? "mode"} (lead ${saved.lead}, workers ${saved.workers?.join(", ")}). ` +
        "Repeat the original choices to continue it, or choose another round ID.");
    }
    Object.assign(cfg, saved);
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  if (brief) {
    // The brief is shared from the round directory, whether or not it is committed.
    immutable(path.join(dir, "brief.md"), brief);
    cfg.brief = path.join(dir, "brief.md");
  }

  const call = connect(cfg, lead);
  const opts = { url: project.url, profile: lead };
  runVb(["schemas", "create", "handoff@1", "--file", path.join(cfg.runtime, "schemas", "handoff.v1.schema.json"),
    // A schema version never changes, so this description must stay byte-identical to the one first registered.
    "--description", "Structured commit and verification handoff for agent coordination."], opts);
  for (const channel of [TALK, HANDOFFS, ...Object.values(cfg.queues)]) call("channels", "create", channel);
  // Every Swarm of a project shares the talk channel and the workers' queues, so the earlier ones end here,
  // before this round says its first word: a seat still waiting in one of them is told it closed, not handed
  // this round's welcome. Their records stay, and their own launchers keep reading them.
  for (const id of openSwarms(project, round)) {
    // A channel read reports a Board-wide cursor, covering the last queue and handoff messages too.
    const { cursor } = call("read", TALK, "--limit", "1");
    once(endedFile(project.rounds[id].dir), () => JSON.stringify({ round: id, by: round, at: new Date().toISOString(), cursor }, null, 2) + "\n");
  }
  const key = project.slug + "-" + round;
  cfg.threads = saved?.threads ?? {};
  cfg.threads.welcome ??= rootPost(call, opts, TALK, ["welcome=" + round, "project=" + project.id], welcome(cfg), key + "-welcome");
  cfg.threads.handoffs ??= rootPost(call, opts, HANDOFFS, ["round=" + round],
    `# Handoffs · Swarm ${round}\n\nStructured handoffs (schema \`handoff@1\`), review verdicts and integrated commits for this round. Baseline \`${baseBranch}\` @ \`${baseline}\`.\n`,
    key + "-handoffs");
  writeJson(configFile, cfg);

  for (const seat of [OBSERVER, lead, ...workers]) {
    const local = home(cfg.roots[seat], round);
    fs.mkdirSync(local, { recursive: true, mode: 0o700 });
    writeLauncher(local, { entry: path.join(cfg.runtime, "bin", "swarm.mjs"), args: [dir, seat], primary, keep: true });
    once(path.join(dir, "prompts", seat + ".md"), () => prompt(cfg, seat));
    once(path.join(local, "prompt.md"), () => prompt(cfg, seat));
  }
  return { cfg, sessions: sessions(cfg) };
}
