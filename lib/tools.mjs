// Discovery reads filesystem metadata and URL registrations. No agent runs here.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { nameError, slugify, teamError } from "./names.mjs";
import { canonical, writeJson } from "./project.mjs";
import { readRecord } from "./state.mjs";

export const TOOLS = [
  { id: "claude", label: "Claude Code", scheme: "claude" },
  { id: "codex", label: "Codex", scheme: "codex" },
  { id: "agy", label: "Antigravity", scheme: "antigravity" },
  { id: "gemini", label: "Gemini CLI" },
  { id: "pi", label: "Pi" },
];
export const display = (value) => String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) =>
  "\\u" + ch.codePointAt(0).toString(16).padStart(4, "0"));

export function executable(name, search = process.env.PATH ?? "") {
  const candidates = path.isAbsolute(name) ? [name]
    : search.split(path.delimiter).filter(Boolean).map((dir) => path.resolve(dir, name));
  for (const file of candidates) {
    try {
      if (!fs.statSync(file).isFile()) continue;
      fs.accessSync(file, fs.constants.X_OK);
      // Preserve the selected basename. Some tools dispatch on argv[0].
      return file;
    } catch { /* inaccessible or broken link */ }
  }
  return null;
}

// Ask the system about registered schemes, independently of executable names.
// Querying a handler does not open a URL, send events to an app or create a draft.
export function urlHandlers() {
  const schemes = TOOLS.flatMap((t) => t.scheme ?? []);
  const query = (file, args) => {
    const res = spawnSync(file, args, { timeout: 2000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return res.status === 0 ? res.stdout.trim() : "";
  };
  if (process.platform === "darwin") {
    const script = 'ObjC.import("AppKit"); function run(args) { return JSON.stringify(args.map(function(s) {' +
      'var a = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString(s + "://"));' +
      'return a.isNil() ? null : ObjC.unwrap(a.path); })) }';
    try {
      const result = JSON.parse(query("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, ...schemes]));
      return Object.fromEntries(schemes.map((s, i) => [s, result[i]]));
    } catch { return {}; }
  }
  if (process.platform === "linux" && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) {
    return Object.fromEntries(schemes.map((s) => [s, query("/usr/bin/xdg-mime", ["query", "default", "x-scheme-handler/" + s])]));
  }
  return {};
}

export function discover(settings = {}, { search, handlers = urlHandlers() } = {}) {
  return TOOLS.map((tool) => {
    const override = settings.paths?.[tool.id];
    const file = executable(override ?? tool.id, search);
    const handler = tool.scheme && handlers[tool.scheme];
    return { ...tool, file, handler: handler || null,
      warning: override && !file ? display(override) + " is unavailable for " + tool.id + ". Fix the override or join manually." : null };
  });
}

/** Rows as lines: columns lined up, or parts joined by a separator where padding would not help. */
export function table(rows, align = true, separator = " · ") {
  if (!align) return rows.map((row) => row.filter(Boolean).join(separator));
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((row) => row[i].length))) ?? [];
  return rows.map((row) => row.map((part, i) => part.padEnd(widths[i])).join("  ").trimEnd());
}

/** Labeled rows as [label, words]. A word never breaks across lines, and empty rows are left out. */
export function discoveryRows(tools) {
  const names = (filter) => tools.filter(filter).map((tool, i, all) => display(tool.label) + (i < all.length - 1 ? "," : ""));
  const found = names((t) => t.file);
  const rows = found.length ? [["CLI agents", found], ["Not found", names((t) => !t.file)]]
    : [["CLI agents", "None found. Install one, or join from a desktop app or existing chat.".split(" ")]];
  return [...rows, ["Desktop apps", names((t) => t.handler)]].filter(([, words]) => words.length);
}

export function suggestedTeam(tools = discover(), preference = "cli") {
  const preferred = (t) => preference === "desktop" ? Boolean(t.handler) : Boolean(t.file);
  const found = tools.filter((t) => t.file || t.handler)
    .sort((a, b) => Number(preferred(b)) - Number(preferred(a))).slice(0, 3).map((t) => t.id);
  for (const { id } of tools) if (found.length < 2 && !found.includes(id)) found.push(id);
  return found;
}

export function assignmentsFor(seats, { settings = {}, assignments = {}, tools = [], interactive = false } = {}) {
  return Object.fromEntries(seats.map((seat) => {
    const saved = Object.hasOwn(assignments, seat) ? assignments[seat] : settings.mappings?.[seat];
    const suggested = seat === "facilitator" && interactive ? suggestedTeam(tools, settings.interface)[0] : seat;
    const tool = saved ? saved.tool : TOOLS.find((t) => t.id === suggested)?.id ?? null;
    const info = tools.find((t) => t.id === tool);
    const preferred = settings.interface ?? (info?.handler && !info?.file ? "desktop" : "cli");
    return [seat, { tool, interface: saved?.interface ?? (tool ? preferred : "manual") }];
  }));
}

const configFile = () => path.join(os.homedir(), ".config", "huddle", "config.json");
const record = (o) => o && typeof o === "object" && !Array.isArray(o);
const isTool = (id) => TOOLS.some((t) => t.id === id);
const isPath = (value) => typeof value === "string" && path.isAbsolute(value) && display(value) === value;
export const interfaces = ["cli", "desktop", "existing", "manual"];
export function isAssignment(value) {
  return record(value) && interfaces.includes(value.interface) &&
    (isTool(value.tool) || (value.tool === null && ["manual", "existing"].includes(value.interface))) &&
    Object.keys(value).every((k) => ["tool", "interface"].includes(k));
}

function validate(settings) {
  if (!record(settings) || Object.keys(settings).some((key) =>
    !["members", "mappings", "paths", "interface", "layout", "worktreesBase"].includes(key))) throw Error("Unknown settings.");
  const { members, mappings = {}, paths = {}, worktreesBase, layout } = settings;
  if (members !== undefined && (!Array.isArray(members) || teamError({ mode: "council", members }))) throw Error("Invalid team.");
  if (settings.interface !== undefined && !interfaces.includes(settings.interface)) throw Error("Invalid interface.");
  if (layout !== undefined && !["tabs", "splits", "manual"].includes(layout)) throw Error("Invalid layout.");
  if (worktreesBase !== undefined && !isPath(worktreesBase)) throw Error("Expected an absolute worktreesBase path.");
  if (!record(paths) || Object.entries(paths).some(([k, v]) => !isTool(k) || !isPath(v))) throw Error("Expected absolute tool paths.");
  if (!record(mappings) || Object.entries(mappings).some(([seat, a]) =>
    (seat !== "facilitator" && nameError(seat)) || !isAssignment(a))) throw Error("Invalid seat mappings.");
  return settings;
}

export function preferences(file = configFile()) {
  try { return { settings: validate(readRecord(file, {})), file }; }
  catch { return { settings: {}, file, warning: "Ignoring invalid " + display(file) + ". Correct the settings or use manual launch." }; }
}

export function savePreferences(settings, file = configFile()) {
  writeJson(file, validate(settings));
}

export function projectBase(primary, { worktreesBase } = {}) {
  if (!worktreesBase) return path.resolve(primary, "..", "worktree", path.basename(primary));
  const id = createHash("sha256").update(canonical(primary)).digest("hex").slice(0, 16);
  return path.join(worktreesBase, slugify(path.basename(canonical(primary))).slice(0, 80) + "-" + id);
}

// Detection never certifies an interactive session or the behavior of a URL.
// Each capability needs its own recorded host probe before being enabled.
export const verified = {
  // These exact startup forms completed two turns with isolated local
  // responses. This says nothing about wake-up or desktop behavior.
  // Gemini can repeat -i across the folder-trust restart. Paste once after trust.
  cli: { claude: "argv", codex: "argv", gemini: "paste", pi: "argv" },
  desktop: {},
};

export function invocation(tool, delivery, join) {
  if (!tool?.file || !["argv", "paste"].includes(delivery)) return null;
  const args = delivery === "paste" ? [] : tool.id === "codex" ? ["--no-daemon", join] :
    ["gemini", "agy"].includes(tool.id) ? ["-i", join] : [join];
  return [tool.file, ...args];
}

export function draftLink(id, cwd, join) {
  const folder = encodeURIComponent(cwd);
  const prompt = encodeURIComponent(join);
  if (id === "codex") return "codex://threads/new?path=" + folder + "&prompt=" + prompt;
  if (id === "claude") return "claude://code/new?folder=" + folder + "&q=" + prompt;
  if (id === "agy") return "antigravity://open?prompt=" + prompt;
  throw Error("No verified desktop route for this tool.");
}

export function toolLabel({ tool, interface: kind }) {
  const name = TOOLS.find((t) => t.id === tool)?.label;
  if (!name) return kind === "existing" ? "Existing chat" : "Manual";
  if (kind === "desktop") return tool === "claude" ? "Claude Desktop" : name + " desktop";
  if (kind === "cli") return name.endsWith(" CLI") ? name : name + " CLI";
  return name + " · " + (kind === "existing" ? "existing chat" : "manual");
}

export function handoff(id) {
  if (id === "agy") return "Select folder manually in a local project, verify the checkout, then review and send.";
  if (id === "claude") return "Confirm this folder, leave Worktree off, then review and send.";
  return "Check the exact sibling folder, then review and send.";
}
