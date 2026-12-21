// A Council starts untimed and releases verified submissions in sets.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { health, inbox, reachable, readDelivery } from "./delivery.mjs";
import { toolMismatch } from "./check.mjs";
import { assignments } from "./launch-state.mjs";
import { locked, operation, readRecord } from "./state.mjs";
import { senderOf } from "./routing.mjs";
import path from "node:path";
import { writeLauncher } from "./launcher.mjs";
import { FACILITATOR } from "./names.mjs";
import { readJson, roundDir, writeJson } from "./project.mjs";
import { connect, immutable, once, readJoin, roundUrl, seatHome } from "./round.mjs";
import { channels, layout, openChannels } from "./channels.mjs";
import { runtimeRoot } from "./runtime.mjs";
import { sha as hash, readTree, publish, submissionDigest, digest } from "./evidence.mjs";

export { connect };
// Name every permission and release. No phase gains rights by moving in a list.
export const RULES = {
  kickoff:    { next: "position",   member: "Join, listen and clarify", checks: [] },
  position:   { next: "evaluation", member: "Seal an independent position", minutes: 5, seal: true, checks: ["position"] },
  evaluation: { next: "review",     member: "Seal an independent evaluation", minutes: 20, seal: true, checks: ["position", "evaluation"], release: "review" },
  review:     { next: "rebuttal",   member: "Review the released evidence and seal a review", minutes: 10, seal: true, checks: ["review"], release: "rebuttal" },
  rebuttal:   { next: "decision",   member: "Seal a rebuttal", minutes: 10, seal: true, checks: ["rebuttal"], release: "decision" },
  decision:   { next: "closed",     member: "Review the decision notice, post any dissent before acknowledging it and keep listening", minutes: 5, checks: [] },
  closed:     { next: null,         member: "Read the outcome", checks: [] },
};
export const phases = Object.keys(RULES);
export const BUDGETS = Object.fromEntries(phases.filter((p) => RULES[p].minutes).map((p) => [p, RULES[p].minutes]));
export function permissions(phase, facilitator) {
  const rule = RULES[phase];
  if (!rule.next) return [];
  if (!facilitator) return rule.seal ? ["seal " + phase] : [];
  return ["advance " + rule.next, "post --to", ...(rule.minutes ? ["timing"] : []), ...(phase === "kickoff" ? ["brief"] : phase === "decision" ? ["revise"] : [])];
}

export const json = file => JSON.parse(fs.readFileSync(file, "utf8"));
export const home = (root, round) => seatHome(root, "council", round);

export function load(dir) {
  const cfg = json(path.join(dir, "config.json"));
  if (cfg.dir !== dir) throw Error("Round configuration in " + dir + " belongs to " + cfg.dir);
  if (cfg.briefSHA256 && hash(fs.readFileSync(path.join(dir, "brief.md"))) !== cfg.briefSHA256)
    throw Error("Round brief no longer matches its pinned digest");
  if (cfg.layout === 2) {
    const publication = readRecord(path.join(dir, "_publication.json"));
    if (publication && cfg.briefStatus !== "ready") cfg.briefStatus = "publishing";
    if (cfg.briefStatus === "ready" && (!cfg.briefSHA256 || !cfg.threads?.brief || !cfg.threads?.briefLink ||
        publication?.digest !== cfg.briefSHA256)) throw Error("Incomplete brief record. Restore the approved publication for " + cfg.round + ".");
  }
  channels(cfg);
  return cfg;
}

export function prompt(cfg, seat) {
  const lead = seat === cfg.facilitator;
  const cmd = ".board/council/" + cfg.round + "/board";
  const instructions = [
    "# Council " + cfg.round + " · " + seat,
    "Start in " + cfg.roots[seat] + ". Use " + cmd + " for this round. Verify check, follow the attached listening recipe and use status --json to inspect the current phase and permitted actions. Reference commit " + cfg.baseline + ".",
    "Read the user thread with " + cmd + " read " + cfg.threads.user + ". The team coordinates in " + cfg.talk + ". Use post --question 'text' to ask the user. Answer directed requests with reply ID 'text' in the same thread. Keep drafts and unreleased findings private.",
    "Kickoff is untimed. Read " + cfg.dir + "/brief.md only when status reports ready. Every member uses that pinned brief. Never assume that the start of a chat starts positions.",
    "Members " + cfg.seats.join(", ") + ". Facilitator " + cfg.facilitator + ". " + phases.join(" → ") + ".",
    "During kickoff, position and evaluation, limit shared discussion to clarifications and coordination. Explain that independent positions are released together with evaluations at review if asked to share them early.",
    "Use observed for direct checks, reported with a source, and untested for open verification. Report conflicts and blockers early. Timings are advisory. Check status for the current deadline.",
  ];
  if (lead) {
    instructions.push(
      "Facilitate without voting. Begin by checking the user thread and status. When the brief is ready, skip the interview. Otherwise ask in this chat “What would you like the Council to help you decide, and what would a useful answer look like?” If the user has already supplied the goal, summarize it and ask only for missing constraints, files or deliverables.",
      ...(cfg.setup?.guidance ? ["Private kickoff guidance from setup\n" + cfg.setup.guidance] : []),
      "Before approval, ask one focused question only if an ambiguity could change the recommendation. For example, does a ban on hosted services apply only to the experiment or also to production? Skip settled constraints.",
      "Draft a short, neutral decision, constraints, deliverable and participants in chat. Invite revision. On explicit approval only, publish the approved bytes once with " + cmd + " brief FILE or brief - via stdin. If interrupted, retry with identical content. Never publish private drafts.",
      "Use status to guide outstanding starts from " + cfg.primary + ". Check all joins and listeners. Report gaps or conflicting instructions and wait by default. Only with an explicit decision to proceed despite gaps, record the warning with --allow-missing. This never waives a submission.",
      "Keep your listener attached. It sends a local readiness notice after the approved brief and all joins and listeners are ready, and another when everyone acknowledges a decision. On a notice recheck status, acknowledge its batch and reattach. No sleep loop or additional user prompt is needed. Never advance on a notice alone.",
      "Open positions separately with " + cmd + " advance position 'Read the approved brief and prepare an independent position.' Only this starts the five-minute clock. Before each advance, inspect current permissions, evidence, receipts and readiness. Use advance NEXT 'notice' or timing MINUTES 'notice' in timed phases.",
      "During decision, announce a material change to the recommendation or constraints with " + cmd + " revise 'updated decision and reason' or revise - from stdin. Name the source of the confirmed change (facilitator chat or Board message ID) without sharing private drafts. Retry an interrupted revision with identical text. Use ordinary posts for discussion.",
      "Use post --to SEAT 'request' for one member. Relay authorized chat answers once via reply ID --answer 'text'. Never echo Board answers. Run the common control and verify evidence. Wait for decision.pending in status --json to be empty and read any dissent. Close with advance closed 'outcome' or advance closed - from stdin, covering recommendation, rationale, tradeoffs, dissent, evidence paths, open items and what would reopen the decision.",
    );
  } else {
    instructions.push(
      "During kickoff, join, listen and clarify only. After the facilitator opens position, work independently under " + home(cfg.roots[seat], cfg.round) + "/private/. Never inspect another member’s private files, push or merge.",
      "Use " + cfg.dir + "/template.md. In a sealable phase use " + cmd + " seal STAGE FILE.md [PROBE_DIR]. Seal the runnable bundle with dependencies. Use new directories for fixes. Inspect only announced evidence under " + cfg.dir + "/released. Test a counterexample for each peer and preserve dissent. In decision, review the original notice and every revised decision and send any final dissent before acknowledging its batch. Keep listening. There is no decision seal.",
    );
  }
  instructions.push("Inspect every pending item, check receipts and current state, then acknowledge that batch with " + cmd + " ack BATCH. Keep one listener attached. Stop on closure.");
  return instructions.join("\n\n") + "\n";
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
  if (!RULES[phase]?.minutes) return {};
  const announced = readRecord(timingFile(cfg))?.[phase];
  const minutes = announced ?? cfg.budgets?.[phase];
  if (!minutes) return {};
  const since = cfg.layout === 2 && readRecord(transitionFile(cfg, phase))?.openedAt;
  if (cfg.layout === 2 && (!since || !Number.isFinite(Date.parse(since)))) {
    throw Error("Restore the opening record for " + phase + " to recover its deadline.");
  }
  minutesOf(minutes);
  const deadline = (since ? Date.parse(since) : fs.statSync(path.join(cfg.dir, "phase")).mtimeMs) + minutes * 60000;
  return { minutes, announced: Boolean(announced), due: new Date(deadline).toISOString(), overdue: Date.now() > deadline };
}

function recordTiming(cfg, phase, minutes) {
  writeJson(timingFile(cfg), { ...(readRecord(timingFile(cfg)) ?? {}), [phase]: minutes });
}

/** The facilitator announces different timing for the current stage. It is recorded with the stage. */
export function announce(cfg, phase, value, notice, call) {
  if (!RULES[phase]?.minutes) throw Error("There is no timer during " + phase + ".");
  if (!notice?.trim()) throw Error("Use timing MINUTES 'notice'");
  const minutes = minutesOf(value);
  // Status shows an announced deadline, so it is recorded only once the announcement is on the Board.
  return locked(cfg.dir, "council", () => {
    if (phase !== current(cfg)) throw Error("The phase has changed. Check status before changing timing.");
    const posted = operation(cfg.dir, "timing", { phase, minutes, notice }, (key) =>
      call("post", cfg.talk, "Timing for " + phase + ": " + minutes + " minutes · " + notice,
        "--label", "minutes=" + minutes, "--no-sync", "--idempotency-key", key));
    recordTiming(cfg, phase, minutes);
    return posted;
  });
}

function welcome(cfg) {
  return [
    `# Council ${cfg.round}`,
    cfg.objective || "Kickoff is untimed. Discuss the decision with the facilitator. Wait for the approved brief and the separate position announcement.",
    "The facilitator answers here and posts each stage as it opens.",
    `Members: ${cfg.seats.join(", ")}. Stages: ${phases.join(" → ")}. Members answer on their own; submissions are released together and reviewed by peers.`,
  ].join("\n\n") + "\n";
}

/**
 * Opens a round over worktrees that already exist: the round's files, the
 * channels, and each seat's pinned launcher. Running it again with the same
 * choices changes nothing.
 */
export function openCouncil({ project, round, assignments = {}, members, roots, objective, brief, baseline, intent, branches = {}, budgets = BUDGETS }) {
  const primary = project.primary;
  const dir = roundDir(primary, "council", round);
  const cfg = {
    version: 4, mode: "council", project: project.id, assignments, primary, dir, round,
    facilitator: FACILITATOR, seats: members, roots: { [FACILITATOR]: primary, ...roots },
    ...layout("council", round),
    setup: intent ?? { kind: brief ? "question" : "deferred", objective, digest: brief ? hash(brief) : null },
    objective, branches, baseline, budgets, briefStatus: "awaiting_user", runtime: runtimeRoot(),
  };
  const configFile = path.join(dir, "config.json");
  if (fs.existsSync(configFile)) {
    const saved = json(configFile);
    const same = (key) => JSON.stringify(saved[key]) === JSON.stringify(cfg[key]);
    const changed = ["seats", "roots", "setup", "project", "baseline", "branches", "assignments"].filter((key) => !same(key));
    if (saved.mode !== "council" || changed.length) {
      throw Error(`Council ${round} already exists with a different ${changed[0] ?? "mode"} (members ${saved.seats?.join(", ")}). ` +
        "Repeat the original choices to continue it, or choose another round ID.");
    }
    // An interrupted setup continues the round it started, on the runtime that started it.
    if (!saved.layout) throw Error("Resume this incomplete round with its original version.");
    Object.assign(cfg, saved);
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeJson(configFile, cfg);
  }
  if (!fs.existsSync(path.join(dir, "phase"))) immutable(path.join(dir, "phase"), "kickoff");
  once(path.join(dir, "template.md"), () => fs.readFileSync(path.join(cfg.runtime, "templates", "report.md")));

  const call = connect(cfg, FACILITATOR);
  openChannels(cfg, project, call, welcome);
  if (brief || fs.existsSync(path.join(dir, "_publication.json"))) publishBrief(cfg, FACILITATOR, brief, call);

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
    if ((cfg.layout !== 2 || senderOf(message, cfg) === "participant") && cfg.seats.includes(seat) && message.labels?.sealed === phase && /^[0-9a-f]{64}$/.test(message.labels?.digest)) {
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
  if (!cfg.seats.includes(seat) || !RULES[phase]?.seal || phase !== current(cfg))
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

function verifyRelease(root, pinned) {
  try {
    const expected = fs.readFileSync(root + ".sha256", "utf8");
    if (expected === pinned && digest(readTree(root, Infinity)) === expected) return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  throw Error("Released evidence changed: " + root + ". Restore the original release and checksum.");
}

function prepareReports(cfg, phase, call) {
  const reports = [];
  for (const stage of RULES[phase].checks) {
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
  return reports;
}

const transitionFile = (cfg, next) => path.join(cfg.dir, "_advances", next + ".json");

// Board can accept a post before the sender records the result locally.
// A listener must not say that a brief or release is available in that gap.
// Unrelated messages can still be delivered while the facilitator recovers.
export function announcementReady(cfg, item) {
  const { phase, brief, round } = item.labels;
  if (item.from !== "leader" || item.channel !== cfg.talk || round !== cfg.round) return true;
  if (brief) {
    const publication = readRecord(path.join(cfg.dir, "_publication.json"));
    if (publication?.digest !== brief) return true;
    return load(cfg.dir).briefStatus === "ready";
  }
  if (!phase || !Object.hasOwn(RULES, phase)) return true;
  const entry = readRecord(transitionFile(cfg, phase));
  if (!entry) return true;
  return Boolean(entry.posted?.message?.id && current(cfg) !== entry.phase);
}

export function readiness(cfg) {
  const missing = [];
  const gaps = [];
  const team = assignments(cfg);
  for (const name of [cfg.facilitator, ...cfg.seats]) {
    const joined = readJoin(home(cfg.roots[name], cfg.round));
    if (!joined?.joinedAt) missing.push(name);
    let listener;
    try { listener = health(inbox(cfg, name)); } catch { /* report unknown */ }
    const status = toolMismatch(team[name], joined, listener) ? "tool_mismatch" : listener?.status ?? "unknown";
    if (!reachable(status)) gaps.push({ name, status });
  }
  return { missing, gaps, ready: !missing.length && !gaps.length };
}

// These milestones are local. Neither check-in nor acknowledgment creates
// a Board post. A notice prompts a fresh status check, never an advance.
export function readinessNotice(cfg, last) {
  const phase = current(cfg);
  if (phase === "kickoff" && last !== "kickoff") {
    const saved = load(cfg.dir);
    if (saved.briefStatus === "ready" && readiness(saved).ready && current(cfg) === phase) {
      return { key: "kickoff", type: "council.ready", phase,
        text: "All Council seats checked in and the approved brief is ready. Recheck status and listener readiness before opening position." };
    }
  } else if (phase === "decision") {
    const { id, pending } = decisionStatus(cfg);
    const key = "decision:" + id;
    if (last !== key && !pending.length && current(cfg) === phase) {
      return { key, type: "council.acknowledged", phase,
        text: "All members acknowledged the decision through #" + id + ". Recheck status and read any dissent before closing." };
    }
  }
  return null;
}

// Share the advance lock so a revision cannot race a close. Persist intent
// before posting so a lost response cannot silently bypass the receipt gate.
export function revise(cfg, seat, notice, call) {
  if (seat !== cfg.facilitator || !notice?.trim()) throw Error("Only the facilitator can revise with a notice.");
  return locked(cfg.dir, "council", () => {
    if (cfg.layout !== 2 || current(cfg) !== "decision" || readRecord(transitionFile(cfg, "closed"))) {
      throw Error("Use revise only during decision, before starting closure.");
    }
    const file = transitionFile(cfg, "decision");
    const entry = readRecord(file);
    if (!entry?.posted?.message?.id) throw Error("Restore the decision record before revising.");
    const revisions = entry.revisions ??= [];
    let revision = revisions.at(-1);
    if (!revision || (revision.posted && revision.notice !== notice)) {
      revision = { key: randomUUID(), notice };
      revisions.push(revision);
      writeJson(file, entry);
    }
    if (revision.notice !== notice) throw Error("Retry the interrupted revision with the identical notice.");
    if (!revision.posted) {
      revision.posted = call("post", cfg.talk, "Revised decision · " + notice +
        "\nReview the change and post any dissent before acknowledging this batch.",
        "--label", "round=" + cfg.round, "--label", "revision=" + revisions.length, "--no-sync", "--idempotency-key", revision.key);
      if (!revision.posted?.message?.id) throw Error("Missing revision ID. Retry revise with the identical notice.");
      writeJson(file, entry);
    }
    return revision.posted;
  });
}

// Require explicit receipts even if a later message advanced the cursor.
export function decisionStatus(cfg) {
  const entry = readRecord(transitionFile(cfg, "decision"));
  const id = entry?.posted?.message?.id;
  if (!id) throw Error("Missing decision announcement ID. Restore the decision record before closing.");
  const ids = [id, ...(entry.revisions ?? []).map((r) => r.posted?.message?.id)];
  if (ids.some((item) => !item)) throw Error("Finish the interrupted revision with revise and the identical notice before closing.");
  const pending = cfg.seats.filter((seat) => {
    const state = readDelivery(inbox(cfg, seat));
    const seen = new Set(Object.values(state.acknowledged).flatMap((r) =>
      r?.status === "acknowledged" && Array.isArray(r.ids) ? r.ids : []));
    return ids.some((item) => !seen.has(String(item)));
  });
  return { id: ids.at(-1), ids, pending };
}

function verifyPrior(cfg, phase) {
  for (const [name, rule] of Object.entries(RULES)) {
    if (name === phase) break;
    if (rule.release) {
      const entry = readRecord(transitionFile(cfg, rule.release));
      verifyRelease(path.join(cfg.dir, "released", rule.release), entry?.digest);
    }
  }
}

function setPhase(cfg, phase) {
  const file = path.join(cfg.dir, "phase");
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, phase, { flag: "wx", flush: true, mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Keep prepared evidence private until the Board confirms the same announcement.
// A retry can complete a local rename after a lost response or an interrupted clock.
export function advance(cfg, seat, next, notice, call, minutes = null, allowMissing = false) {
  if (seat !== cfg.facilitator || !notice?.trim()) throw Error("Only the facilitator advances with a notice");
  const budget = minutes === null ? null : minutesOf(minutes);
  if (!Object.hasOwn(RULES, next)) throw Error("Unknown next phase");
  if (budget !== null && !RULES[next].minutes) throw Error("A closed round has no timing");
  if (allowMissing && next !== "position") throw Error("--allow-missing applies only to advance position.");
  return locked(cfg.dir, "council", () => {
    const phase = current(cfg);
    const file = transitionFile(cfg, next);
    let record = readRecord(file);
    if (record && (record.notice !== notice || record.budget !== budget || record.allowMissing !== allowMissing)) {
      throw Error("This phase announcement already started. Retry the original notice and options.");
    }
    if (phase === next && record?.posted) {
      verifyPrior(cfg, next);
      return record.posted;
    }
    if (RULES[phase].next !== next) throw Error("Expected the next phase after " + phase);
    verifyPrior(cfg, phase);
    let warning = null;
    if (phase === "kickoff") {
      const saved = load(cfg.dir);
      if (saved.briefStatus !== "ready") throw Error("Publish and verify the approved brief before opening positions.");
      const status = readiness(cfg);
      if (!status.ready && !record) {
        warning = "Missing joins " + (status.missing.join(", ") || "none") + ". Listener gaps " +
          status.gaps.map(({ name, status }) => name + " (" + status + ")").join(", ") + ".";
        if (!allowMissing) throw Error(warning + " Wait for participants or explicitly record the exception with --allow-missing. Every seal is still required.");
      }
    }
    if (phase === "decision" && cfg.layout === 2 && !record) {
      const { id, ids, pending } = decisionStatus(cfg);
      if (pending.length) throw Error("Waiting for " + pending.join(", ") + " to acknowledge decision " +
        (ids.length > 1 ? "notices through " : "") + "#" + id +
        ". Ask each member to review it, post any dissent and acknowledge its batch before closing.");
    }
    const retry = Boolean(record);
    const release = RULES[phase].release;
    const final = release && path.join(cfg.dir, "released", release);
    const prepared = release && path.join(cfg.dir, "private", "_prepared", release);
    if (!record) {
      const reports = prepareReports(cfg, phase, call);
      if (release) publish(prepared, reports);
      record = { phase, next, notice, budget, warning, allowMissing, key: randomUUID(), digest: release ? digest(reports) : null };
      writeJson(file, record);
    }
    if (release && digest(readTree(fs.existsSync(final) ? final : prepared, Infinity)) !== record.digest) {
      throw Error("Prepared release changed. Restore the verified evidence for " + next + ".");
    }
    if (!record.posted) {
      // Revalidate private snapshots on retry before sending the first notice.
      if (retry && RULES[phase].checks.length) {
        const reports = prepareReports(cfg, phase, call);
        if (release && digest(reports) !== record.digest) throw Error("Prepared evidence no longer matches receipts.");
      }
      const text = next + " · " + notice + (budget ? "\nTiming: " + budget + " minutes" : "") +
        (release ? "\nShared files: " + final : "") + (record.warning ? "\nProceeding with warning. " + record.warning : "");
      record.posted = call("post", cfg.talk, text, "--label", "phase=" + next, "--label", "round=" + cfg.round,
        ...(next === "closed" ? ["--label", "outcome=" + cfg.round] : []), "--no-sync", "--idempotency-key", record.key);
      if (cfg.layout === 2 && !record.posted?.message?.id) throw Error("Missing announcement ID. Retry the same advance.");
      writeJson(file, record);
    }
    if (release) {
      fs.mkdirSync(path.dirname(final), { recursive: true, mode: 0o700 });
      if (!fs.existsSync(final)) fs.renameSync(prepared, final);
      immutable(final + ".sha256", record.digest);
      verifyRelease(final, record.digest);
    }
    if (budget) recordTiming(cfg, next, budget);
    // The Board may be returning an old post after an interrupted advance.
    record.openedAt = new Date().toISOString();
    writeJson(file, record);
    setPhase(cfg, next);
    return record.posted;
  });
}

// Once approval has been given the private journal holds the exact bytes until
// both Board writes have completed. Never copy the rest of the interview.
export function publishBrief(cfg, seat, data, call) {
  if (seat !== cfg.facilitator) throw Error("Only the facilitator may publish an approved brief.");
  return locked(cfg.dir, "council", () => {
    if (current(cfg) !== "kickoff") throw Error("A brief can be published only in kickoff.");
    const file = path.join(cfg.dir, "_publication.json");
    const destination = path.join(cfg.dir, "brief.md");
    const configFile = path.join(cfg.dir, "config.json");
    const saved = load(cfg.dir);
    let journal = readRecord(file);
    const bytes = data ?? (journal?.bytes ? Buffer.from(journal.bytes, "base64") :
      fs.existsSync(destination) ? fs.readFileSync(destination) : null);
    if (!bytes?.toString().trim()) throw Error("Give a nonempty, approved brief file or use brief - for stdin.");
    const digest = hash(bytes);
    if ((journal && digest !== journal.digest) || (saved.briefSHA256 && saved.briefSHA256 !== digest)) {
      throw Error("The approved brief differs. Retry with identical bytes or start a new round.");
    }
    const receipt = () => ({ briefStatus: "ready", briefSHA256: digest, brief: destination, id: journal.notice, link: journal.link });
    if (saved.briefStatus === "ready") {
      Object.assign(cfg, saved);
      return receipt();
    }
    if (!journal) {
      journal = { digest, bytes: bytes.toString("base64"), noticeKey: randomUUID(), linkKey: randomUUID() };
      writeJson(file, journal);
    }
    immutable(destination, bytes);
    Object.assign(saved, { briefSHA256: digest, briefStatus: "publishing" });
    if (!saved.objective) saved.objective = bytes.toString().split(/\r?\n/).map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean)?.slice(0, 200) ?? "";
    writeJson(configFile, saved);
    if (!journal.notice) {
      const notice = call("post", cfg.talk, "Approved brief ready · " + destination + "\nWait for the facilitator to open position.",
        "--label", "brief=" + digest, "--label", "round=" + cfg.round, "--no-sync", "--idempotency-key", journal.noticeKey);
      if (!notice?.message?.id) throw Error("Retry publication to recover the brief notice.");
      journal.notice = notice.message.id;
      writeJson(file, journal);
    }
    if (!journal.link) {
      // Resume may have moved the Board since setup. Freeze this link before
      // sending so a lost reply can be retried with the very same payload.
      if (!journal.noticeUrl) {
        journal.noticeUrl = new URL("/activity?thread=" + journal.notice, roundUrl(cfg)).href;
        writeJson(file, journal);
      }
      const linked = call("reply", cfg.threads.user, "Approved brief · [open the notice](" + journal.noticeUrl + ")",
        "--label", "brief_link=" + journal.notice, "--label", "round=" + cfg.round, "--no-sync", "--idempotency-key", journal.linkKey);
      if (!linked?.message?.id) throw Error("Retry publication to recover the user link.");
      journal.link = linked.message.id;
      delete journal.bytes;
      writeJson(file, journal);
    }
    saved.threads.brief = journal.notice;
    saved.threads.briefLink = journal.link;
    saved.briefStatus = "ready";
    writeJson(configFile, saved);
    Object.assign(cfg, saved);
    return receipt();
  });
}
