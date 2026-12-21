// Launch records are evidence only. The process doing a review owns all consent
// in memory, including the choice of apps to open after brief publication.
import fs from "node:fs";
import path from "node:path";
import { alive, locked, owner, readRecord } from "./state.mjs";
import { writeJson } from "./project.mjs";
import { roster } from "./routing.mjs";

const file = (cfg, name) => path.join(cfg.dir, "_launch", name + ".json");
const now = () => new Date().toISOString();

export function assignments(cfg) {
  return cfg.layout === 2 ? readRecord(file(cfg, "_team"), cfg.assignments ?? {}) : {};
}

export function changeAssignments(cfg, team) {
  writeJson(file(cfg, "_team"), team);
}

function stage(cfg) {
  const record = readRecord(file(cfg, "_waiting"));
  return record && alive(record) ? record : null;
}

export function stageStarts(cfg, seats, check) {
  const self = owner();
  const target = file(cfg, "_waiting");
  locked(cfg.dir, "launch", () => {
    check();
    if (stage(cfg)) throw Error("A foreground review is already waiting. Return to that terminal or cancel it first.");
    writeJson(target, { ...self, at: now(), seats });
  });
  return {
    token: self.token,
    close() {
      locked(cfg.dir, "launch", () => {
        if (readRecord(target)?.token === self.token) fs.unlinkSync(target);
      });
    },
  };
}

function attempts(cfg, seat) {
  if (!roster(cfg).includes(seat) || !/^[a-z][a-z0-9-]*$/.test(seat)) throw Error("Unknown launch seat.");
  const records = readRecord(file(cfg, seat), []);
  if (!Array.isArray(records) || records.some((r) => !r.id || !r.at || !["requested", "uncertain", "failed"].includes(r.status))) {
    throw Error("Cannot read previous attempts for " + seat + ". Review the saved launch records first.");
  }
  return records;
}

export function launchFacts(cfg, seat) {
  if (cfg.layout !== 2) return { attempts: [], starting: false, staged: false };
  const pending = stage(cfg);
  const history = attempts(cfg, seat);
  const last = history.at(-1);
  return {
    attempts: history.map(({ process, ...entry }) => entry),
    starting: Boolean(last?.process && alive(last.process)),
    staged: Boolean(pending?.seats.includes(seat)),
  };
}

// The caller holds the round launch lock. If it dies between reservation and
// the OS response the next review must treat the previous attempt as uncertain.
export function reserve(cfg, row, method, token) {
  const waiting = stage(cfg);
  if (waiting?.seats.includes(row.seat) && waiting.token !== token) {
    throw Error(row.seat + " is included in an active foreground review.");
  }
  if (token && waiting?.token !== token) throw Error("This foreground review has ended.");
  const history = attempts(cfg, row.seat);
  const self = owner();
  const record = { id: self.token, at: now(), tool: row.tool, interface: row.interface, method,
    status: "uncertain", reason: "Waiting for the launch result.", nextStep: "Check the existing session before retrying.", process: self };
  writeJson(file(cfg, row.seat), [...history, record]);
  return record.id;
}

export function recordResult(cfg, seat, id, result) {
  return locked(cfg.dir, "launch", () => {
    const history = attempts(cfg, seat);
    const last = history.at(-1);
    if (last?.id !== id) return;
    Object.assign(last, result, { updatedAt: now() });
    if (last.process === null) delete last.process;
    writeJson(file(cfg, seat), history);
  });
}
