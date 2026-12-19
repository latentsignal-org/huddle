// A Council round: sealed submissions in five stages, released together.
import fs from "node:fs";
import path from "node:path";
import { writeLauncher } from "./launcher.mjs";
import { FACILITATOR } from "./names.mjs";
import { readJson, roundDir, writeJson } from "./project.mjs";
import { connect, immutable, once, rootPost, seatHome } from "./round.mjs";
import { runtimeRoot } from "./runtime.mjs";
import { sha as hash, readTree, publish, submissionDigest, digest } from "./evidence.mjs";

export { connect };
export const phases = ["position", "evaluation", "review", "rebuttal", "decision", "closed"];
export const BUDGETS = { position: 5, evaluation: 20, review: 10, rebuttal: 10, decision: 5 };

export const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
export const home = (root, round) => seatHome(root, "council", round);

export function load(dir) {
  const cfg = json(path.join(dir, "config.json"));
  if (cfg.dir !== dir) throw Error("Round configuration in " + dir + " belongs to " + cfg.dir);
  if (cfg.briefSHA256 && hash(fs.readFileSync(path.join(dir, "brief.md"))) !== cfg.briefSHA256)
    throw Error("Round brief no longer matches its pinned digest");
  return cfg;
}

export function prompt(cfg, seat) {
  const lead = seat === cfg.facilitator;
  const cmd = ".board/council/" + cfg.round + "/board";
  return [
    "# Council " + cfg.round + " · " + seat,
    cfg.objective,
    "Start in " + cfg.roots[seat] + ". Use " + cmd + " for this round. It keeps working after a later round opens, and it replaces older board commands and round prompts.",
    "Run " + cmd + " check, then read " + cfg.dir + "/brief.md. The reference commit is " + cfg.baseline + ".",
    lead ? "You are the facilitator, in the project's primary checkout. Facilitate without voting. Use status, read and wait. Use advance NEXT_PHASE 'instructions' after each complete set. Run the common control. New phases publish the previous set together, except initial positions stay private until review. The notice you give to advance closed is the outcome the user reads: the recommendation, its tradeoffs, any dissent and what would reopen the decision, with paths to the released evidence."
      : "You are an independent member. Use your judgment, challenge assumptions and open sub-agents or fresh threads as useful. Keep one watcher. Start with your own view before consulting peers. Check status on restart, preserve sealed files and avoid duplicate work.",
    "Stages: " + phases.join(" → ") + ". Members: " + cfg.seats.join(", ") + ". Facilitator: " + cfg.facilitator + ".",
    "Use " + cfg.dir + "/template.md for submissions. Phase budgets in minutes " + JSON.stringify(cfg.budgets) +
      ". They are advisory and never block a seal. " + (lead ? "When the user asks for different timing, announce it with timing MINUTES 'notice', or add --minutes N to advance, so status shows the announced deadline. " : "") +
      "Check status for the deadline. Report blockers early. Use the shared labeling policy in the brief.",
    lead ? "Verify the independent evidence first. Rotate deep dives away from prior advocates. Include a human example before a product decision. Defer that decision when evidence is technical only."
      : "Work under " + home(cfg.roots[seat],cfg.round) + "/private/. Run " + cmd +
        " seal STAGE FILE.md [PROBE_DIR] for each assigned stage. Seal the whole runnable bundle with dependencies. " +
        "Use a new directory per stage. Review each peer independently, try to break each result, record attempts and preserve dissent. " +
        "Use released/<phase>/probes/<seat> under " + cfg.dir + " after the announcement. Stop on closed.",
    "The team talks in " + cfg.talk + ". Use read for the discussion, post 'text' or reply ID 'text' to contribute. Receipts go to " + cfg.log + " on their own. " +
      (lead ? "The user talks to the team through you or by posting in " + cfg.talk + " in the Board inspector; status prints its address. Post an instruction the user gives you in chat to " + cfg.talk + " once, and bring the team's open questions back to the user. A member asks the user with post --question 'text'; when the user answers you in chat, reply ID with that answer, once, and reply to a question only with its answer. Roles, priorities, review criteria and output format that the user sets apply from the next stage: record them in " + cfg.talk + " and never alter a sealed submission."
        : "A post or reply by the user or the facilitator reaches you; your own posts reach the facilitator, and a peer only when you mention it or answer its thread. To ask the user something, use post --question 'text'. Never open another member's private folder. Do not push or merge."),
    "Inspect seal output for a racing phase change before waiting. If still waiting, run " + cmd + " wait in the background as the swarm-board skill describes. For strict tool timeouts use chunk. Re-arm on exit 2 (quiet), handle exit 0 events then re-arm, report exit 1. No busy polling. A closed chat cannot receive a terminal result.",
  ].join("\n\n") + "\n";
}

/** Each seat's session in a round: where it runs, who it is, and its pinned launcher. */
export function sessions(cfg) {
  return [cfg.facilitator, ...cfg.seats].map((seat) => {
    const local = home(cfg.roots[seat], cfg.round);
    return { mode: "council", root: cfg.roots[seat], primary: cfg.primary, dir: cfg.dir, round: cfg.round, profile: seat,
      command: path.join(local, "board"), prompt: path.join(local, "prompt.md"), role: seat === cfg.facilitator ? "facilitator" : "member" };
  });
}

const timingFile = (cfg) => path.join(cfg.dir, "timing.json");

function minutesOf(value) {
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw Error("Expected a whole number of minutes from 1 to 1440");
  return minutes;
}

/** A stage's budget and deadline. An announced timing replaces the default. Budgets never block a seal. */
export function timing(cfg, phase) {
  const announced = readJson(timingFile(cfg))?.[phase];
  const minutes = announced ?? cfg.budgets?.[phase];
  if (!minutes) return {};
  const deadline = fs.statSync(path.join(cfg.dir, "phase")).mtimeMs + minutes * 60000;
  return { minutes, announced: Boolean(announced), due: new Date(deadline).toISOString(), overdue: Date.now() > deadline };
}

function recordTiming(cfg, phase, minutes) {
  writeJson(timingFile(cfg), { ...(readJson(timingFile(cfg)) ?? {}), [phase]: minutes });
}

/** The facilitator announces different timing for the current stage. It is recorded with the stage. */
export function announce(cfg, phase, value, notice, call) {
  if (phase === "closed") throw Error("The round is closed");
  if (!notice?.trim()) throw Error("Use timing MINUTES 'notice'");
  const minutes = minutesOf(value);
  // Status shows an announced deadline, so it is recorded only once the announcement is on the Board.
  const posted = call("post", cfg.talk, `Timing for ${phase}: ${minutes} minutes · ${notice}`, "--label", "minutes=" + minutes, "--no-sync");
  recordTiming(cfg, phase, minutes);
  return posted;
}

function welcome(cfg) {
  return [
    `# Council ${cfg.round}`,
    cfg.objective,
    "A post or reply in this channel reaches the whole team: the facilitator and every member. The facilitator answers here and posts each stage as it opens.",
    `Members: ${cfg.seats.join(", ")}. Stages: ${phases.join(" → ")}. Members answer on their own; submissions are released together and reviewed by peers.`,
  ].join("\n\n") + "\n";
}

/**
 * Opens a round over worktrees that already exist: the round's files, the
 * channels, and each seat's pinned launcher. Running it again with the same
 * choices changes nothing.
 */
export function openCouncil({ project, round, members, roots, objective, brief, baseline, budgets = BUDGETS }) {
  const primary = project.primary;
  const dir = roundDir(primary, "council", round);
  const cfg = {
    version: 3, mode: "council", project: project.id, primary, dir, round,
    facilitator: FACILITATOR, seats: members, roots: { [FACILITATOR]: primary, ...roots },
    talk: "council/" + round + "/talk", log: "council/" + round + "/log",
    objective, baseline, budgets, briefSHA256: hash(brief), runtime: runtimeRoot(),
  };
  const configFile = path.join(dir, "config.json");
  if (fs.existsSync(configFile)) {
    const saved = json(configFile);
    const same = (key) => JSON.stringify(saved[key]) === JSON.stringify(cfg[key]);
    const changed = ["seats", "roots", "objective", "briefSHA256"].filter((key) => !same(key));
    if (saved.mode !== "council" || changed.length) {
      throw Error(`Council ${round} already exists with a different ${changed[0] ?? "mode"} (members ${saved.seats?.join(", ")}). ` +
        "Repeat the original choices to continue it, or choose another round ID.");
    }
    // An interrupted setup continues the round it started, on the runtime that started it.
    Object.assign(cfg, saved);
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeJson(configFile, cfg);
  }
  immutable(path.join(dir, "brief.md"), brief);
  once(path.join(dir, "template.md"), () => fs.readFileSync(path.join(cfg.runtime, "templates", "report.md")));

  const call = connect(cfg, FACILITATOR);
  call("channels", "create", cfg.talk);
  call("channels", "create", cfg.log);
  // The talk channel opens by saying how to reach the team. Its labels also mark this Board as this project's.
  rootPost(call, { url: project.url, profile: FACILITATOR }, cfg.talk, ["welcome=" + round, "project=" + project.id], welcome(cfg), project.slug + "-" + round + "-welcome");
  if (!fs.existsSync(path.join(dir, "phase"))) immutable(path.join(dir, "phase"), "position");

  for (const seat of [FACILITATOR, ...members]) {
    const local = home(cfg.roots[seat], round);
    for (const d of [path.join(local, "private"), path.join(dir, "prompts")]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    // A round keeps the launcher it was opened with, runtime and all.
    writeLauncher(local, { entry: path.join(cfg.runtime, "bin", "council.mjs"), args: [dir, seat], primary, keep: true });
    once(path.join(dir, "prompts", seat + ".md"), () => prompt(cfg, seat));
    once(path.join(local, "prompt.md"), () => prompt(cfg, seat));
  }
  return { cfg, sessions: sessions(cfg) };
}

const snapshot = (cfg, seat, phase) => home(cfg.roots[seat], cfg.round) + "/private/" + phase + ".sealed.md";

export function current(cfg) {
  const phase = fs.readFileSync(cfg.dir + "/phase", "utf8");
  if (!phases.includes(phase)) throw Error("Unknown phase");
  return phase;
}

export function receipts(cfg, phase, call) {
  const { threads, older } = call("read", cfg.log, "--label", "sealed=" + phase, "--limit", "500");
  if (older) throw Error("Too many receipts to verify safely");
  const digests = {};
  for (const { message } of threads) {
    const seat = message.by?.profile;
    if (cfg.seats.includes(seat) && message.labels?.sealed === phase && /^[0-9a-f]{64}$/.test(message.labels?.digest)) {
      if (digests[seat] && digests[seat] !== message.labels.digest) throw Error("Conflicting receipts for " + seat);
      digests[seat] = message.labels.digest;
    }
  }
  return digests;
}

const LIMIT = 450;

function validateSummary(cfg, seat, phase, text) {
  if (!text.trim()) throw Error("Empty submission");
  const words = text.trim().split(/\s+/).length;
  if (words > LIMIT) {
    throw Error(`${words} words, limit ${LIMIT}. Keep the summary and move the detail into an evidence bundle: seal ${phase} FILE.md DIR releases every file in DIR with the report.`);
  }
  for (const heading of ["Recommendation", "Evidence", "Counterexample", "Reopen"]) {
    // A section has content when text or a third-level heading follows it, so "### <peer>" may come directly under "## Counterexample".
    if (!new RegExp("^## " + heading + "[ \\t]*\\r?\\n(?!\\s*#{1,2}(?!#))\\s*\\S", "m").test(text))
      throw Error(`Follow template.md. The section "## ${heading}" is missing or empty.`);
  }
  if (phase === "review") {
    for (const peer of cfg.seats.filter(s => s !== seat)) {
      if (!new RegExp("^### " + peer + "[ \\t]*\\r?\\n(?!\\s*#)\\s*\\S", "m").test(text))
        throw Error(`A review tries a counterexample against every other member. Add a "### ${peer}" heading with what you tried and what happened.`);
    }
  }
}

export function seal(cfg, seat, phase, file, probeDir) {
  if (!cfg.seats.includes(seat) || !phases.slice(0, 4).includes(phase) || phase !== current(cfg))
    throw Error("Unexpected seat or phase");
  const data = fs.readFileSync(file);
  validateSummary(cfg, seat, phase, data.toString());
  const dest = snapshot(cfg, seat, phase);
  const frozen = dest + ".probe";
  const entries = probeDir ? readTree(probeDir) : null;
  if (fs.existsSync(dest) && (Boolean(entries) !== fs.existsSync(frozen) || !fs.readFileSync(dest).equals(data)))
    throw Error("Existing round material differs: " + dest);
  if (entries) publish(frozen, entries);
  else if (fs.existsSync(frozen)) throw Error("Retry with the original probe directory");
  immutable(dest, data);
  return submissionDigest(data, entries);
}

function verifyRelease(root) {
  const expected = fs.readFileSync(root + ".sha256", "utf8");
  if (digest(readTree(root, Infinity)) !== expected) throw Error("Released evidence changed: " + root);
}

function releasePhase(cfg, next, phase, call) {
  const reports = [];
  for (const stage of next === "review" ? ["position", "evaluation"] : [phase]) {
    const hashes = receipts(cfg, stage, call);
    for (const agent of cfg.seats) {
      if (!hashes[agent]) throw Error("Waiting for " + agent + " · " + stage);
      const file = snapshot(cfg, agent, stage);
      const data = fs.readFileSync(file);
      const probe = fs.existsSync(file + ".probe") ? readTree(file + ".probe") : null;
      if (submissionDigest(data, probe) !== hashes[agent]) throw Error("Digest mismatch for " + agent);
      reports.push({ rel: stage + "-" + agent + ".md", data, exec: false });
      if (probe) {
        const prefix = stage === "position" ? "position-probes/" : "probes/";
        for (const e of probe) reports.push({ ...e, rel: prefix + agent + "/" + e.rel });
      }
    }
  }
  if (next === "evaluation") return "";
  const released = path.join(cfg.dir, "released", next);
  publish(released, reports);
  immutable(released + ".sha256", digest(reports));
  verifyRelease(released);
  return released;
}

/**
 * Moves the round to its next stage: the sealed set is released, the phase
 * changes and the notice is posted, or none of the three happens. A request
 * that cannot succeed is refused before anything is released, and a release
 * whose notice could not be posted is taken back, so sealed work is never
 * readable in a stage that has not opened.
 */
export function advance(cfg, seat, next, notice, call, minutes = null) {
  if (seat !== cfg.facilitator || !notice?.trim()) throw Error("Only the facilitator advances with a notice");
  const budget = minutes === null ? null : minutesOf(minutes);
  if (budget !== null && next === "closed") throw Error("A closed round has no timing");
  const lock = path.join(cfg.dir, "advance.lock");
  fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
  try {
    const phase = current(cfg);
    if (phases[phases.indexOf(phase) + 1] !== next) throw Error("Expected the next phase after " + phase);
    for (const stage of phases.slice(2, phases.indexOf(phase) + 1)) verifyRelease(path.join(cfg.dir, "released", stage));
    const released = path.join(cfg.dir, "released", next);
    const existed = fs.existsSync(released) || fs.existsSync(released + ".sha256");
    const file = cfg.dir + "/phase";
    const stamp = fs.statSync(file).mtime;
    const setPhase = value => {
      const tmp = file + "." + process.pid;
      fs.writeFileSync(tmp, value);
      fs.renameSync(tmp, file);
    };
    let posted;
    try {
      const release = phase === "decision" ? "" : releasePhase(cfg, next, phase, call);
      const text = next + " · " + notice + (budget ? "\nTiming: " + budget + " minutes" : "") + (release ? "\nShared files: " + release : "");
      setPhase(next);
      // The closing notice is the outcome the user reads.
      posted = call("post", cfg.talk, text, "--label", "phase=" + next, ...(next === "closed" ? ["--label", "outcome=" + cfg.round] : []),
        "--no-sync", "--idempotency-key", cfg.round + "-phase-" + next);
    } catch (error) {
      if (!existed) {
        fs.rmSync(released, { recursive: true, force: true });
        fs.rmSync(released + ".sha256", { force: true });
      }
      if (current(cfg) === next) {
        setPhase(phase);
        fs.utimesSync(file, stamp, stamp);
      }
      throw error;
    }
    // Once the Board announces the phase, its reports must remain available even if the local clock cannot be saved.
    if (budget) recordTiming(cfg, next, budget);
    return posted;
  } finally {
    fs.unlinkSync(lock);
  }
}
