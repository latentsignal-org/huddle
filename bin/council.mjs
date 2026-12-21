#!/usr/bin/env node
// A council seat's commands for one round. The round launcher imports this
// file from the runtime the round was opened on.
import fs from "node:fs";
import { roundErrorMessage, verifyCheckout } from "../lib/round.mjs";
import { check, seatTool } from "../lib/check.mjs";
import { listen, listeningCommands } from "./board-watch.mjs";
import { fileURLToPath } from "node:url";
import { post, read, reply } from "../lib/discussion.mjs";
import { routedWarnings } from "../lib/mentions.mjs";
import { locked } from "../lib/state.mjs";
import { advance, announce, connect, current, load, permissions, publishBrief, revise, RULES, seal } from "../lib/council.mjs";

const USE = "Use check [--seat NAME] [--tool TOOL], read [ID], status, listen, catchup, wait, chunk, ack BATCH, brief FILE|-, post [--question] 'text', reply ID 'text', seal STAGE FILE.md [DIR], " +
  "advance NEXT_PHASE 'notice'|- [--minutes N] or revise 'notice'|- or timing MINUTES 'notice'";

export async function run([dir, seat, action = "check", ...args]) {
  const cfg = load(dir);
  if (!Object.hasOwn(cfg.roots, seat)) throw Error("Invalid council configuration: no seat " + seat);
  if (action === "status") {
    const { pinnedStatus } = await import("../lib/status.mjs");
    return pinnedStatus(cfg, seat, args);
  }
  if (cfg.layout === 2 && !["check", "read"].includes(action)) seatTool(cfg, seat);
  if (listeningCommands.includes(action)) {
    return listen(cfg, seat, action, args);
  }
  if (cfg.layout === 2 && !["check", "read"].includes(action)) verifyCheckout(cfg, seat);
  const call = connect(cfg, seat);
  const phase = current(cfg);
  const lead = cfg.facilitator === seat;
  switch (action) {
    case "check": return check(cfg, seat, lead ? "facilitator" : "member", args, {
      phase, permissions: permissions(phase, lead), memberAction: RULES[phase].member,
      briefStatus: cfg.briefStatus, brief: cfg.briefStatus === "ready" ? cfg.dir + "/brief.md" : null,
      briefSHA256: cfg.briefStatus === "ready" ? cfg.briefSHA256 : undefined,
    });
    case "read": return read(cfg, call, args);
    case "post": case "reply":
      if (phase === "closed") throw Error("Council " + cfg.round + " is closed. Use read or status.");
      return action === "post" ? post(cfg, seat, args, call) : reply(cfg, seat, args, call);
    case "brief": {
      if (!lead) throw Error("Only the facilitator may publish an approved brief.");
      if (args.length !== 1 || !args[0].trim()) throw Error("Use brief FILE or brief - for stdin.");
      return publishBrief(cfg, seat, fs.readFileSync(args[0] === "-" ? 0 : args[0]), call);
    }
    case "revise": {
      if (!lead) throw Error("Only the facilitator may revise a decision.");
      if (args.length !== 1 || (args[0] !== "-" && args[0].startsWith("-"))) throw Error("Use revise 'notice' or revise - for stdin.");
      const notice = args[0] === "-" ? fs.readFileSync(0, "utf8").trimEnd() : args[0];
      return routedWarnings(revise(cfg, seat, notice, call), cfg, cfg.seats, notice);
    }
    case "timing": {
      if (!lead) throw Error("Only the facilitator announces timing");
      if (args.length !== 2) throw Error("Use timing MINUTES 'notice'");
      return announce(cfg, phase, args[0], args[1], call);
    }
    case "seal": {
      if (args.length < 2 || args.length > 3) throw Error("Use seal STAGE FILE.md [PROBE_DIR]");
      return locked(cfg.dir, "council", () => {
        const phase = args[0]; // seal validates the requested stage under this lock.
        const digest = seal(cfg, seat, ...args);
        const result = call("post", cfg.log, seat + " sealed " + phase + " · " + digest.slice(0, 12),
          "--label", "sealed=" + phase, "--label", "digest=" + digest, "--no-sync",
          "--idempotency-key", cfg.round + "-" + phase + "-" + seat);
        return { id: result.message.id, digest };
      });
    }
    case "advance": {
      const allowMissing = args.includes("--allow-missing");
      if (allowMissing) args.splice(args.indexOf("--allow-missing"), 1);
      const at = args.indexOf("--minutes");
      if (at !== -1 && !args[at + 1]) throw Error("Give --minutes a value.");
      const minutes = at === -1 ? null : args.splice(at, 2)[1];
      if (!lead) throw Error("Only the facilitator advances with a notice");
      if (args.length !== 2 || (args[1] !== "-" && args[1].startsWith("-"))) {
        throw Error("Use advance NEXT_PHASE 'notice'|- [--minutes N] [--allow-missing]");
      }
      const notice = args[1] === "-" ? fs.readFileSync(0, "utf8").trimEnd() : args[1];
      return routedWarnings(advance(cfg, seat, args[0], notice, call, minutes, allowMissing), cfg, cfg.seats, notice);
    }
    default: throw Error(USE);
  }
}

export async function main(argv) {
  try {
    const result = await run(argv);
    if (result) console.log(JSON.stringify(result));
  } catch (error) {
    console.error(roundErrorMessage(error, argv[0]));
    process.exitCode = 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
