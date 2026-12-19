#!/usr/bin/env node
// A council seat's commands for one round. The round launcher imports this
// file from the runtime the round was opened on.
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { filterMentionWarnings } from "../lib/mentions.mjs";
import { advance, announce, connect, current, home, load, receipts, seal, timing } from "../lib/council.mjs";
import { marked, message, recordJoin, roundUrl, threadId, watch } from "../lib/round.mjs";
import { readProject } from "../lib/project.mjs";

const USE = "Use check, read [ID], status, catchup, wait, chunk, post [--question] 'text', reply ID 'text', seal STAGE FILE.md [DIR], " +
  "advance NEXT_PHASE 'notice' [--minutes N] or timing MINUTES 'notice'";

export function run([dir, seat, action = "check", ...args]) {
  const cfg = load(dir);
  if (!Object.hasOwn(cfg.roots, seat)) throw Error("Invalid council configuration: no seat " + seat);
  const call = connect(cfg, seat);
  const phase = current(cfg);
  const lead = cfg.facilitator === seat;
  const local = home(cfg.roots[seat], cfg.round);
  const thread = (id) => {
    const data = call("read", threadId(id));
    if (![cfg.talk, cfg.log].includes(data.message.channel)) throw Error("Thread " + id + " is outside this round");
    return data;
  };
  // The facilitator also follows the receipts. Who wakes whom is the watcher's rule.
  const wait = (how) => watch({ url: roundUrl(cfg), profile: seat, home: local, action: how,
    channels: lead ? [cfg.talk, cfg.log] : [cfg.talk], leader: cfg.facilitator, participants: [cfg.facilitator, ...cfg.seats] });
  switch (action) {
    case "check":
      recordJoin(local);
      return { mode: "council", seat, phase, role: lead ? "facilitator" : "member", command: local + "/board",
        prompt: local + "/prompt.md", round: cfg.round, talk: cfg.talk, inspector: readProject(cfg.primary)?.inspector ?? null,
        url: roundUrl(cfg), source: "vb serve", dir };
    case "status": return { phase, ...timing(cfg, phase), receipts: receipts(cfg, phase, call) };
    case "read": return args.length ? thread(args[0]) : call("read", cfg.talk, "--limit", "500");
    case "wait": case "chunk": case "catchup":
      if (phase === "closed") return { status: "closed" };
      return wait(action);
    case "post": {
      const { text, labels } = marked(args, { round: cfg.round, leader: false });
      return filterMentionWarnings(call("post", cfg.talk, text, ...labels, "--no-sync"), text);
    }
    case "reply": {
      const target = String(thread(args.shift()).message.id);
      const text = message(args);
      return filterMentionWarnings(call("post", target, text, "--no-sync"), text);
    }
    case "timing": {
      if (!lead) throw Error("Only the facilitator announces timing");
      if (args.length !== 2) throw Error("Use timing MINUTES 'notice'");
      return announce(cfg, phase, args[0], args[1], call);
    }
    case "seal": {
      if (args.length < 2 || args.length > 3) throw Error("Use seal STAGE FILE.md [PROBE_DIR]");
      const digest = seal(cfg, seat, ...args);
      const r = call("post", cfg.log, seat + " sealed " + phase + " · " + digest.slice(0, 12),
        "--label", "sealed=" + phase, "--label", "digest=" + digest, "--no-sync",
        "--idempotency-key", cfg.round + "-" + phase + "-" + seat);
      console.log(JSON.stringify({ id: r.message.id, digest }));
      // Show any pending facilitator messages once, including a racing transition.
      return wait("catchup");
    }
    case "advance": {
      const at = args.indexOf("--minutes");
      const minutes = at === -1 ? null : args.splice(at, 2)[1];
      if (args.length !== 2) throw Error("Use advance NEXT_PHASE 'notice' [--minutes N]");
      return filterMentionWarnings(advance(cfg, seat, args[0], args[1], call, minutes), args[1]);
    }
    default: throw Error(USE);
  }
}

export async function main(argv) {
  try {
    const result = run(argv);
    if (result) console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
