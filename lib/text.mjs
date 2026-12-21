// Only structured IDs supplied by Board are eligible for terminal links.
// Free-form text (including issue numbers and code) is never scanned for IDs.
import { display } from "./tools.mjs";

const markers = {
  claude: ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT"], codex: ["CODEX_THREAD_ID", "CODEX_CI"],
  gemini: ["GEMINI_CLI"], agy: ["AGY_AGENT"], pi: ["PI_CODING_AGENT"],
};

export function agentShell(env = process.env) {
  return ["AI_AGENT", ...Object.values(markers).flat()].some((key) => Object.hasOwn(env, key));
}

// Nested shells can inherit another agent's markers. Never guess between them.
export function detectedTool(env = process.env) {
  const matches = Object.keys(markers).filter((tool) => markers[tool].some((key) => env[key]));
  return matches.length === 1 ? matches[0] : null;
}

export function wantsLinks(output = process.stdout, env = process.env) {
  if (!output.isTTY || !env.TERM || env.TERM === "dumb" || agentShell(env)) return false;
  return !["NO_COLOR", "HUDDLE_NO_LINKS", "CI", "BOARD_PROFILE", "HUDDLE_VERIFY"].some((key) => Object.hasOwn(env, key));
}

export const ref = (id, root = id) => ({ id, root });

export function humanLines(lines, inspector, links = wantsLinks()) {
  const link = ({ id, root }) => {
    const text = "#" + display(id);
    if (!links || !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(inspector) || !/^\d+$/.test(id) || !/^\d+$/.test(root)) return text;
    return "\x1b]8;;" + inspector + "activity?thread=" + root + "\x1b\\" + text + "\x1b]8;;\x1b\\";
  };
  return lines.map((line) => Array.isArray(line)
    ? line.map((part) => typeof part === "object" && part !== null ? link(part) : display(part)).join("")
    : display(line));
}

export function outputFormat(args) {
  const index = args.indexOf("--format");
  if (index < 0) return "json";
  const [, format] = args.splice(index, 2);
  if (!["json", "text"].includes(format) || args.includes("--format")) throw Error("Use --format text or --format json once.");
  return format;
}

function body(value) {
  return String(value ?? "").split(/(\r?\n|\t)/).map((s) => s === "\t" ? s : s.endsWith("\n") ? "\n" : display(s)).join("");
}

export function readText(data, inspector) {
  const lines = [];
  function show(message, root = message.id) {
    const sender = message.author?.handle ?? message.by?.profile ?? "Board";
    const id = ref(message.id, root);
    const title = [id, " · ", sender, " · ", message.channel, ...(message.task ? [" · ", message.task.state] : [])];
    lines.push(humanLines([title], inspector)[0], body(message.text));
  }
  if (data.message) {
    show(data.message);
    for (const reply of data.replies ?? []) show(reply, data.message.id);
  } else {
    for (const row of data.threads ?? []) {
      show(row.message);
      if (row.last && row.last.id !== row.message.id) show(row.last, row.message.id);
      if (row.replies) lines.push("Read the full thread with read " + display(row.message.id) + " --format text");
    }
  }
  return lines.length ? lines.join("\n") : "No messages.";
}

// Keep waits and catch-up plain even on a TTY. Never elide the receipt or any
// event reference. A handled item still needs acknowledgment by batch ID.
export function batchText(batch, replayed, restartCommand) {
  return [display(batch.batchId) + (replayed ? " · replayed" : ""),
    ...batch.items.flatMap((item) => item.kind === "readiness" ? ["Huddle · " + item.type, body(item.text)] : [
      display(item.sender + " · #" + item.messageId + (item.threadId !== item.messageId ? " in #" + item.threadId : "") +
        " · " + item.type + " · cursor " + item.eventCursor + (item.taskId ? " · task #" + item.taskId : "")),
      body(item.text),
    ]), "After handling every item, run " + display(batch.ackCommand),
    ...(restartCommand ? ["Then, if still open, immediately run " + display(restartCommand)] : [])].join("\n");
}
