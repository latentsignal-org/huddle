import { actor, handle as localOwner } from "./identity.mjs";

// Local Board canonicalizes resolved handles. An arbitrary @scope/package
// should not wake the agent named "package".
export function mentionsProfile(text, profile, owner = localOwner) {
  const visible = (text ?? "").replace(/^(?: {4}|\t).*$/gm, " ").replace(/(`+)[\s\S]*?\1/g, " ").toLowerCase();
  const key = profile.toLowerCase();
  const user = owner.toLowerCase();
  for (const [, handle] of visible.matchAll(/(?:^|[^\w@])@\[([^\]]+)\]/g)) {
    if (handle === "local:user:" + user + "+" + key) return true;
  }
  for (const [, handle] of visible.matchAll(/(?:^|[^\w@])@([a-z0-9_./-]+)/g)) {
    const value = handle.replace(/\.+$/, "");
    if (value === key || value === user + "/" + key) return true;
  }
  return false;
}

// Leave the post itself byte-for-byte intact. Only suppress the CLI's
// unknown-handle warning when it refers to a code sample or package.
export function filterMentionWarnings(result, text, owner = localOwner) {
  if (!result?.warnings) return result;
  const visible = text.replace(/^(?: {4}|\t).*$/gm, " ").replace(/(`+)[\s\S]*?\1/g, " ");
  const warnings = result.warnings.filter(w => {
    if (w.reason !== "unknown_mention") return true;
    const token = /^(@[\w./-]+)/.exec(w.message)?.[1];
    return !token || (visible.includes(token) && (!token.includes("/") || token.startsWith("@" + owner + "/")));
  });
  return { ...result, warnings };
}

// The Board may report an unresolved short name even when the local roster
// gives one unique recipient. Keep every warning we cannot positively explain.
export function routedWarnings(result, cfg, audience, text) {
  const warnings = (result.warnings ?? []).filter((warning) => {
    if (!["unknown_mention", "ambiguous_mention"].includes(warning.reason)) return true;
    const token = /^@(\[local:user:[^\]]+\]|[\w./-]+)/i.exec(warning.message)?.[1]?.toLowerCase();
    if (!token) return true;
    const name = audience.find((seat) => mentionsProfile("@" + token, seat) ||
      (cfg.layout === 2 && seat === cfg.lead && mentionsProfile("@" + token, "lead")));
    const candidates = result.mentions?.find((m) => m.written.toLowerCase() === "@" + token)?.candidates ?? [];
    if (candidates.some((entry) => entry.id !== actor(name))) return true;
    return !name || !(mentionsProfile(text, name) || (cfg.lead === name && mentionsProfile(text, "lead")));
  });
  const otherRole = cfg.facilitator ? "lead" : "facilitator";
  if (cfg.layout === 2 && mentionsProfile(text, otherRole) && !warnings.some((w) => w.message.includes("@" + otherRole))) {
    warnings.push({ reason: "unknown_mention", message: "@" + otherRole + " is outside this round." });
  }
  return { ...result, warnings };
}
