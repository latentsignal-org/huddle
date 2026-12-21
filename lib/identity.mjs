import os from "node:os";

function username() {
  try { return os.userInfo().username; }
  catch { return process.env.USER || process.env.USERNAME || "me"; }
}

// Match the unexported localHandle used by @vercel/board 0.87.1's vb serve.
// Normalize the OS name only. Incoming identities must still match exactly.
export function localHandle(name) {
  return name.toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, 64)
    .replace(/[^a-z0-9]+$/, "") || "me";
}

export const handle = localHandle(username());
export const principal = "local:user:" + handle;
export const actor = (seat) => principal + "+" + seat;
