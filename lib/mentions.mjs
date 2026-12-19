import os from "node:os";

// Local Board canonicalizes resolved handles. An arbitrary @scope/package
// should not wake the agent named "package".
export function mentionsProfile(text, profile, owner = os.userInfo().username) {
  const visible = text.replace(/(`+)[\s\S]*?\1/g, " ").toLowerCase();
  const key = profile.toLowerCase();
  const user = owner.toLowerCase();
  if (visible.includes("@[local:user:" + user + "+" + key + "]")) return true;
  for (const [, handle] of visible.matchAll(/(?:^|[^\w@])@([a-z0-9_./-]+)/g)) {
    const value = handle.replace(/\.+$/, "");
    if (value === key || value === user + "/" + key) return true;
  }
  return false;
}

// Leave the post itself byte-for-byte intact. Only suppress the CLI's
// unknown-handle warning when it refers to a code sample or package.
export function filterMentionWarnings(result, text, owner = os.userInfo().username) {
  if (!result?.warnings) return result;
  const visible = text.replace(/(`+)[\s\S]*?\1/g, " ");
  const warnings = result.warnings.filter(w => {
    if (w.reason !== "unknown_mention") return true;
    const token = /^(@[\w./-]+)/.exec(w.message)?.[1];
    return !token || (visible.includes(token) && (!token.includes("/") || token.startsWith("@" + owner + "/")));
  });
  return { ...result, warnings };
}
