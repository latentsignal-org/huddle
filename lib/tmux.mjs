// A terminal adapter lasts only as long as this review. No pane inventory,
// shell commands, keystrokes, or persistent session configuration.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rexSplit } from "./rex.mjs";
import { executable } from "./tools.mjs";

const child = fileURLToPath(new URL("terminal-child.mjs", import.meta.url));
const options = { timeout: 3000, encoding: "utf8", killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] };
const fields = "#{pid} #{session_id} #{pane_id} #{pane_tty} #{pane_dead} #{window_linked} #{session_grouped}";

function caller() {
  const hint = /^(\/[^\r\n]+),(\d+),(\d+)$/.exec(process.env.TMUX ?? "");
  const pane = process.env.TMUX_PANE;
  if (!hint || !/^%\d+$/.test(pane) || !process.stdin.isTTY || !process.stdout.isTTY) return null;
  const [, socket, pid, index] = hint;
  const stat = fs.lstatSync(socket, { throwIfNoEntry: false });
  if (!stat?.isSocket() || stat.uid !== process.getuid()) return null;
  const file = executable("tmux");
  const ttyFile = executable("tty");
  if (!file || !ttyFile) return null;
  // A copied TMUX environment (for example in a nested terminal) cannot
  // identify the caller. Its actual controlling TTY must be this pane's.
  const tty = spawnSync(ttyFile, [], { ...options, stdio: ["inherit", "pipe", "ignore"] });
  if (tty.status !== 0) return null;
  const session = "$" + index;
  const actual = spawnSync(file, ["-S", socket, "display-message", "-p", "-t", pane, fields], options);
  const expected = [pid, session, pane, tty.stdout.trim(), 0, 0, 0].join(" ");
  if (actual.status !== 0 || actual.stdout.trim() !== expected) return null;
  return { socket, file, session, pane, key: [socket, stat.ino, fs.realpathSync(file), expected].join("\0") };
}

function target() {
  try { return caller(); }
  catch { return null; }
}

export function tmuxAdapter() {
  const selected = target();
  if (!selected) return null;
  const { socket, file, session, pane } = selected;
  const detect = () => target()?.key === selected.key;
  const panes = [];
  return {
    name: "tmux", capabilities: { tabs: true, splits: true }, detect,
    async open({ cwd, argv, env, label, layout }) {
      if (!detect()) return { status: "failed", reason: "The caller's tmux pane has changed. Use individual terminals." };
      if (!["tab", "split"].includes(layout) || !path.isAbsolute(cwd) || !path.isAbsolute(argv[0]) ||
          [cwd, ...argv, label].some((s) => /[;\r\n]$|[\x00-\x1f\x7f]/.test(s))) {
        return { status: "failed", reason: "Use an individual terminal for this checkout." };
      }
      // The first split goes beside the caller. Later ones divide that half
      // as a grid, so the caller's pane does not shrink with every agent.
      const next = panes.length ? rexSplit(panes) : null;
      const action = layout === "tab"
        ? ["new-window", "-d", "-t", session + ":", "-n", label]
        : ["split-window", next?.direction === "right" ? "-v" : "-h", "-d", "-P", "-F", "#{pane_id}", "-t", next?.anchor ?? pane];
      // tmux treats -c as a format. Other arguments are passed literally.
      const result = spawnSync(file, ["-S", socket, ...action, "-c", cwd.replaceAll("#", "##"), "--",
        process.execPath, child, cwd, label, env.BOARD_PROFILE, env.BOARD_URL, ...argv], options);
      if (result.signal || result.error?.code === "ETIMEDOUT") {
        return { status: "uncertain", reason: "tmux did not confirm the new terminal." };
      }
      if (result.status !== 0) return { status: "failed", reason: "tmux could not open the " + layout + ". Check the available space." };
      if (layout === "split") {
        const id = result.stdout.trim();
        if (/^%\d+$/.test(id)) panes.push(id);
      }
      return { status: "requested" };
    },
  };
}
