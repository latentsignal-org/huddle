// Authorization and notification scope are distinct from the Board's read access.
// This calculation is shared by the live feed, command feedback and history views.
import path from "node:path";
import { actor, principal } from "./identity.mjs";
import { mentionsProfile } from "./mentions.mjs";
import { readRecord } from "./state.mjs";

export { actor, principal };
export const leader = (cfg) => cfg.facilitator ?? cfg.lead;
export const roster = (cfg) => [leader(cfg), ...(cfg.seats ?? cfg.workers)];
export const operationFile = (cfg, key) => path.join(cfg.dir, "_requests", key + ".json");

export function senderOf(message, cfg) {
  const by = message?.by;
  if (!by || by.principal !== principal) return "unknown";
  if (by.profile === null && by.actor === principal) return "user";
  if (typeof by.profile !== "string" || !roster(cfg).includes(by.profile) || by.actor !== actor(by.profile)) return "unknown";
  return by.profile === leader(cfg) ? "leader" : "participant";
}

// Only a request that matches the local write intent can narrow a leader post,
// open a question or relay an answer. The intent exists before Board is called.
export function issued(cfg, msg, kind) {
  const labels = msg.labels ?? {};
  if (labels.mode !== cfg.mode || labels.round !== cfg.round || !/^[a-f0-9-]{36}$/.test(labels.operation ?? "")) return false;
  const intent = readRecord(operationFile(cfg, labels.operation));
  return intent?.kind === kind && intent.seat === msg.by?.profile && intent.channel === msg.channel &&
    intent.target === (msg.re ?? labels.to ?? labels.source ?? null) && (!intent.id || intent.id === msg.id);
}

// Swarms opened before explicit closure did not record outcome intents.
export function swarmOutcome(cfg, root) {
  return !root.deleted && !root.re && root.channel === cfg.talk && root.labels?.outcome === cfg.round &&
    senderOf(root, cfg) === "leader" && (!(cfg.version >= 2) || issued(cfg, root, "outcome"));
}

export function question(cfg, root) {
  return Boolean(root && !root.re && root.channel === cfg.user && root.labels?.question === "open" &&
    root.labels.seat === root.by?.profile && ["leader", "participant"].includes(senderOf(root, cfg)) && issued(cfg, root, "question"));
}

export function directedTo(cfg, root) {
  if (!root || root.re || root.channel !== cfg.talk || senderOf(root, cfg) !== "leader" ||
      !cfg.dir || !/^\d+$/.test(root.id)) return null;
  // Labels can be edited. The confirmed message ID binds the original pair.
  // Before confirmation, an intact operation key identifies the pending write.
  const key = root.labels?.operation;
  const intent = readRecord(operationFile(cfg, "direct-" + root.id)) ??
    (/^[a-f0-9-]{36}$/.test(key ?? "") ? readRecord(operationFile(cfg, key)) : null);
  if (intent?.kind !== "direct" || intent.seat !== leader(cfg) || intent.channel !== root.channel ||
      (intent.id ? intent.id !== root.id : !issued(cfg, root, "direct"))) return null;
  return roster(cfg).includes(intent.target) && intent.target !== leader(cfg) ? intent.target : null;
}

export function userScope(cfg, root) {
  if (!root || root.re || root.channel !== cfg.user || root.deleted) return null;
  const labels = root.labels ?? {};
  if (root.id === cfg.threads?.user && labels.round === cfg.round && labels.mode === cfg.mode && senderOf(root, cfg) === "leader") return "welcome";
  if (question(cfg, root)) return "question";
  if (senderOf(root, cfg) !== "user" || ["round", "mode", "question", "to", "welcome", "operation"].some((k) => Object.hasOwn(labels, k))) return null;
  if (cfg.openingCursor && BigInt(root.id) <= BigInt(cfg.openingCursor)) return null;
  return "general";
}

function mentions(cfg, text) {
  const names = roster(cfg).filter((name) => mentionsProfile(text, name));
  if (cfg.lead && cfg.layout === 2 && mentionsProfile(text, "lead")) names.push(cfg.lead);
  return names;
}

function userAudience(cfg, text) {
  const facilitator = mentionsProfile(text, "facilitator");
  const lead = mentionsProfile(text, "lead");
  if (cfg.layout !== 2 || (!facilitator && !lead)) return roster(cfg);
  if (cfg.facilitator ? !facilitator : !lead) return [];
  return [leader(cfg), ...mentions(cfg, text)];
}

export function recipients(cfg, msg, root = msg, { closed = false } = {}) {
  if (closed || !root || !msg || msg.deleted || root.deleted || (msg.re ?? msg.id) !== root.id || root.re || root.channel !== msg.channel) return [];
  const from = senderOf(msg, cfg);
  if (from === "unknown") return [];
  const team = roster(cfg);
  const boss = leader(cfg);
  const name = msg.by.profile;
  const isRoot = msg.id === root.id;
  let bound = team;
  let result;
  if (msg.channel === cfg.log && cfg.log) return from === "participant" && msg.labels?.sealed ? [boss] : [];
  if (msg.channel === cfg.user && cfg.user) {
    const scope = userScope(cfg, root);
    if (!scope) return [];
    if (scope === "welcome" && !isRoot && from === "leader" && msg.labels?.brief_link && msg.labels.round === cfg.round) return [];
    if (scope === "general") {
      // Profiles are reused across rounds. Only a local reply intent proves
      // which round a participant was answering from.
      if (from !== "user" && !issued(cfg, msg, "reply")) return [];
      bound = userAudience(cfg, root.text);
    }
    if (isRoot && scope === "question") result = [boss];
    if (!isRoot && scope === "question" && from === "leader" && issued(cfg, msg, "answer")) result = team;
  } else if (msg.channel !== cfg.talk) return [];
  const to = directedTo(cfg, root);
  if (root.labels?.to && !to) return [];
  if (to) result = name === boss ? [to] : name === to ? [boss] : [];
  if (!result) {
    if (from === "user") result = userAudience(cfg, msg.text);
    else if (from === "leader") result = team;
    else result = [boss, ...mentions(cfg, msg.text), ...(isRoot || senderOf(root, cfg) === "unknown" ? [] : [root.by.profile])];
  }
  return team.filter((seat) => seat !== name && bound.includes(seat) && result.includes(seat));
}

export function answerIn(cfg, thread) {
  if (!question(cfg, thread.message)) return null;
  return thread.replies.find((msg) => {
    if (msg.re !== thread.message.id || msg.deleted || msg.channel !== cfg.user) return false;
    const author = senderOf(msg, cfg);
    if (author === "leader") return issued(cfg, msg, "answer");
    if (author !== "user" || !recipients(cfg, msg, thread.message).length) return false;
    // A clarification or mere acknowledgment leaves the question open.
    const text = (msg.text ?? "").trim();
    if (/^answer\s*:\s*\S/i.test(text)) return true;
    return Boolean(text) && !/[?？]$/.test(text) && !/^(?:ok(?:ay)?|thanks?(?: you)?|thank you|noted|ack(?:nowledged)?|got it|looking into it|seen|👍)[\s.!]*$/i.test(text);
  }) ?? null;
}
