// A terminal pane inherits the server's environment, which can belong to another seat.
// Verify the requested working directory before replacing this short-lived process with the CLI.
import fs from "node:fs";
import path from "node:path";
import { childEnv } from "./child-env.mjs";

const [cwd, label, profile, url, ...argv] = process.argv.slice(2);
if ((!process.env.TMUX_PANE && !process.env.REX_BLOCK) || !process.stdin.isTTY || !path.isAbsolute(argv[0] ?? "") ||
    fs.realpathSync(process.cwd()) !== cwd || /[\p{Cc}\p{Cf}]/u.test(label)) {
  throw Error("Cannot verify the new terminal's checkout. Start this agent from the project folder.");
}
const env = childEnv({ cwd, profile }, { url });
env.PATH = [path.dirname(process.execPath), env.PATH].filter(Boolean).join(path.delimiter);
fs.writeSync(1, "\x1b]2;" + label + "\x07");
process.execve(argv[0], argv, env);
