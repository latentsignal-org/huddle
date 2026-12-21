#!/usr/bin/env node
// The checkout launcher's entry: .board/board.mjs imports this file from the
// project's staged runtime and passes the checkout root first. Project-wide
// commands run here. A round's own commands run on the runtime that opened
// the round, through the round's pinned launcher.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { locate, readJson } from "../lib/project.mjs";

async function run([root, action = "check", ...args]) {
  if (!root) throw Error("Run .board/board from a folder that setup prepared");
  const ctx = readJson(path.join(root, ".board", "context.json"));
  if (!ctx || ctx.root !== root) throw Error(`${path.join(root, ".board", "context.json")} does not describe this folder. Run setup again from the project's primary checkout.`);
  if (fs.realpathSync(process.cwd()) !== root) {
    throw Error("Run this from the checkout root, " + root + ". The current directory is " + process.cwd() + ".");
  }
  const projectCommand = ["new", "resume", "status"].includes(action);
  if (action === "run" || action === "launch" || (action === "status" && args.includes("--watch")) ||
      action === "--help" || action === "-h" ||
      (projectCommand && args.some((arg) => arg === "--help" || arg === "-h"))) {
    const { main } = await import("../lib/cli.mjs");
    return main([action, ...args], { cwd: root });
  }
  if (action === "status" || action === "resume" || action === "new") {
    const located = locate(root);
    if (action === "status") {
      const { printStatus } = await import("../lib/status.mjs");
      const unknown = args.filter((arg) => arg !== "--json");
      if (unknown.length) throw Error("Use status [--json]");
      if (!(await printStatus(located, { json: args.includes("--json") }))) throw Error("Setup did not finish in " + located.primary + ". Run setup again there.");
      return;
    }
    const { checkFlags, readArgs, NEW } = await import("../lib/cli.mjs");
    const { flags, positionals } = readArgs(args);
    if (positionals.length) throw Error(action === "resume" ? "Use resume [--port N]" : "Use new, with options if this is a script. See huddle --help. Nothing was changed.");
    checkFlags(flags, action === "resume" ? ["port"] : NEW);
    if (action === "resume") {
      const { resume } = await import("../lib/resume.mjs");
      return resume(located, flags);
    }
    const { another } = await import("../lib/flow.mjs");
    return another(located, flags);
  }
  const launcher = ctx.command + ".mjs";
  if (!fs.existsSync(launcher)) throw Error(`This folder's session launcher is missing: ${launcher}. Run .board/board resume in ${ctx.primary}.`);
  // Preserve the host's PID, signals and pipe for a long-lived listener.
  if (["wait", "chunk", "listen", "catchup"].includes(action) && process.argv[2] === action) {
    return import(pathToFileURL(launcher).href);
  }
  const child = spawnSync(process.execPath, [launcher, action, ...args], { stdio: "inherit" });
  if (child.error) throw child.error;
  process.exitCode = child.status ?? 1;
}

export async function main(argv) {
  try {
    await run(argv);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2));
}
