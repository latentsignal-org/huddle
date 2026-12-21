import { swarmOutcome } from "./routing.mjs";
import { ended, recordEnd, swarmWrite } from "./swarm.mjs";
import { listTasks, taskState } from "./tasks.mjs";

// Require the lead's actual post --outcome operation. Labels alone can be
// edited, and a newer reply can move an older outcome to the top of a page.
function finalOutcome(cfg, call) {
  let before, cursor, outcomeId;
  do {
    const page = call("read", cfg.talk, "--label", "outcome=" + cfg.round, "--limit", "200",
      ...(before ? ["--before", before] : []));
    cursor ??= page.cursor;
    for (const { message } of page.threads) {
      if (swarmOutcome(cfg, message) && (!outcomeId || BigInt(message.id) > BigInt(outcomeId))) {
        outcomeId = message.id;
      }
    }
    if (page.older && page.older === before) throw Error("Board history did not advance.");
    before = page.older;
  } while (before);
  if (!outcomeId) throw Error("Publish the final outcome with post --outcome 'summary' before closing Swarm " + cfg.round + ".");
  if (!/^\d+$/.test(cursor) || BigInt(cursor) < BigInt(outcomeId)) throw Error("Cannot verify the Board cursor for this outcome.");
  return { outcomeId, cursor };
}

export function closeSwarm(cfg, seat, call) {
  if (seat !== cfg.lead) throw Error("Only the Swarm lead can close this round.");
  return swarmWrite(cfg.dir, () => {
    const prior = ended(cfg);
    if (prior) return prior;
    const pending = [];
    for (const { message: { id, task } } of listTasks(cfg, call, null, "all").tasks) {
      const state = taskState(task);
      if (state === "claimed") pending.push("#" + id + " claimed until " + task.claim.until);
      else if (!["completed", "canceled"].includes(state)) pending.push("#" + id + " " + state);
    }
    if (pending.length) throw Error("Cannot close Swarm " + cfg.round + " with unfinished tasks: " + pending.join(", ") + ". Check tasks --state all.");
    const outcome = finalOutcome(cfg, call);
    const record = { round: cfg.round, closedBy: seat, at: new Date().toISOString(), ...outcome };
    recordEnd(cfg.dir, record);
    return record;
  });
}
