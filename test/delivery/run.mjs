#!/usr/bin/env node
// Check the package from installation through a second round.
//
//   node test/delivery/run.mjs [--node-min-bin <dir>] [--only <name>] [--keep]
//
// Packs the kit with npm, publishes the tarball to a throwaway local registry,
// then installs it BY SCOPED NAME in environments that have no kit, no Board
// and no user configuration:
//
//   npx        npx @latentsignal/huddle
//   pnpx       pnpx @latentsignal/huddle, with no npm on PATH
//   global     npm install -g, then huddle
//   node-min   npx on Node 22.18.0 (needs --node-min-bin or HUDDLE_NODE_MIN_BIN)
//
// Each run sets a project up, clears every package-manager cache it used and
// checks that the project's launchers and Board still work. It then stops the
// Board, resumes with no package available and opens a second round from the
// staged runtime; the current launcher and the first round's must both answer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnRegistry } from "./registry.mjs";
import { noGlobal } from "./no-global.mjs";

const KIT = fileURLToPath(new URL("../..", import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(KIT, "package.json"), "utf8"));
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const only = option("--only");
const keep = args.includes("--keep");
const nodeMinBin = option("--node-min-bin") ?? process.env.HUDDLE_NODE_MIN_BIN;
if (only === "node-min" && !nodeMinBin) {
  console.error("Pass --node-min-bin <dir holding Node 22.18.0> or set HUDDLE_NODE_MIN_BIN.");
  process.exit(1);
}

const nodeBin = path.dirname(fs.realpathSync(process.execPath));
const work = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "huddle-delivery-"));
const boards = [];
const results = [];

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function sh(cmd, argv, opts = {}) {
  const res = spawnSync(cmd, argv, { encoding: "utf8", timeout: 240_000, ...opts });
  if (res.error) throw new Error(`${cmd} ${argv.join(" ")}: ${res.error.message}`);
  return res;
}

function ok(res, what) {
  assert.equal(res.status, 0, `${what} failed (exit ${res.status})\n${res.stdout}\n${res.stderr}`);
  return res;
}

/** A PATH holding only the named tools plus the system directories. */
function toolPath(dir, tools) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, target] of Object.entries(tools)) fs.symlinkSync(target, path.join(dir, name));
  return [dir, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter);
}

function cleanEnv(home, PATH, registry) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(
    path.join(home, ".npmrc"),
    [`registry=${registry.url}`, `@latentsignal:registry=${registry.url}`, `//${registry.host}/:_authToken=local-test`, ""].join("\n")
  );
  const env = {
    PATH,
    HOME: home,
    TMPDIR: process.env.TMPDIR ?? os.tmpdir(),
    LANG: "en_US.UTF-8",
    COREPACK_ENABLE_NETWORK: "0",
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    npm_config_cache: path.join(home, "npm-cache"),
    npm_config_userconfig: path.join(home, ".npmrc"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    XDG_CACHE_HOME: path.join(home, "xdg-cache"),
    XDG_DATA_HOME: path.join(home, "xdg-data"),
    XDG_STATE_HOME: path.join(home, "xdg-state"),
    XDG_CONFIG_HOME: path.join(home, "xdg-config"),
    GIT_AUTHOR_NAME: "Delivery Check",
    GIT_AUTHOR_EMAIL: "delivery@example.invalid",
    GIT_COMMITTER_NAME: "Delivery Check",
    GIT_COMMITTER_EMAIL: "delivery@example.invalid",
    GIT_CONFIG_NOSYSTEM: "1",
    CI: "1",
  };
  // Corepack keeps its own copy of pnpm under the real home directory.
  const corepack = process.env.COREPACK_HOME ?? path.join(os.homedir(), ".cache", "node", "corepack");
  if (fs.existsSync(corepack)) env.COREPACK_HOME = corepack;
  return env;
}

function packageCaches(home) {
  return ["npm-cache", "xdg-cache", "xdg-data", "xdg-state", "Library", ".local", ".cache", "global"]
    .map((name) => path.join(home, name))
    .filter((dir) => fs.existsSync(dir));
}

async function scenario(name, { registry, tools, start }) {
  if (only && only !== name) return;
  const base = path.join(work, name);
  const home = path.join(base, "home");
  const project = path.join(base, "project");
  fs.mkdirSync(project, { recursive: true });
  const PATH = typeof tools === "string" ? [tools, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(path.delimiter) : toolPath(path.join(base, "bin"), tools);
  const env = cleanEnv(home, PATH, registry);
  const port = await freePort();
  const record = { name, node: sh("node", ["--version"], { env }).stdout.trim() };
  try {
    for (const tool of ["vb", "board-watch", "huddle"]) {
      assert.notEqual(sh("/bin/sh", ["-c", `command -v ${tool}`], { env }).status, 0, `${tool} must not be on PATH`);
    }
    const setupArgs = ["--swarm", "--agents", "alpha,beta", "--port", String(port), "--objective", "Delivery check", "--confirm"];
    const setup = start({ env, cwd: project, home, setupArgs });
    ok(setup, `${name}: setup`);
    const saved = JSON.parse(fs.readFileSync(path.join(project, ".board", "project.json"), "utf8"));
    boards.push(saved.boardPid);
    const cfg = JSON.parse(fs.readFileSync(path.join(project, ".board", "swarm", "r1", "config.json"), "utf8"));

    const runtimeBase = path.join(fs.realpathSync(project), ".board", "runtime");
    const staged = fs.readdirSync(runtimeBase).filter((entry) => !entry.startsWith("."));
    assert.deepEqual(staged, [pkg.version], "one staged runtime named after the version");
    const runtime = path.join(runtimeBase, staged[0]);
    assert.ok(!fs.existsSync(path.join(runtime, "node_modules", ".bin")), "no .bin links in the staged runtime");
    assert.ok(!fs.existsSync(path.join(runtime, "test")), "no tests in the staged runtime");

    // Nothing on disk may point into a package-manager cache.
    const worker = cfg.roots.beta;
    const generated = [
      path.join(project, ".board", "board"),
      path.join(project, ".board", "board.mjs"),
      path.join(project, ".board", "context.json"),
      path.join(project, ".board", "project.json"),
      path.join(project, ".board", "swarm", "r1", "config.json"),
      path.join(worker, ".board", "board"),
      path.join(worker, ".board", "board.mjs"),
      path.join(worker, ".board", "context.json"),
      path.join(worker, ".board", "swarm", "r1", "board.mjs"),
    ];
    for (const file of generated) {
      const text = fs.readFileSync(file, "utf8");
      for (const dir of packageCaches(home)) assert.ok(!text.includes(dir), `${file} points into ${dir}`);
      assert.doesNotMatch(text, /_npx|\/dlx[-/]/, `${file} points into a runner cache`);
    }
    const served = sh("ps", ["-ww", "-o", "command=", "-p", String(saved.boardPid)]).stdout;
    assert.ok(served.includes(runtime), `Board runs from the staged runtime, got: ${served}`);

    const check = (cwd, ...cmd) => JSON.parse(ok(sh(path.join(cwd, ".board", "board"), cmd, { cwd, env }), `${name}: board ${cmd.join(" ")}`).stdout.split("\n")[0]);
    assert.equal(check(fs.realpathSync(project), "check").role, "observer");

    for (const dir of packageCaches(home)) fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(check(fs.realpathSync(project), "check").role, "observer");
    assert.equal(check(worker, "check").seat, "beta");
    assert.equal(check(worker, "tasks").tasks.length, 0);
    const manifest = () => JSON.parse(ok(sh("node", [".board/board.mjs", "launch", "--json"], { cwd: project, env }), name + " Node fallback").stdout);
    const team = manifest();
    assert.deepEqual(team.seats.map((s) => s.profile), ["alpha", "beta"]);
    assert.equal(team.version, 1);
    assert.equal(team.seats[1].cwd, worker);
    assert.ok(team.seats.every((s) => !s.blocked));
    check(cfg.roots.alpha, "post", "--to", "beta", "Offline delivery");
    const replay = check(worker, "catchup");
    assert.ok(replay.events.some((e) => e.text === "Offline delivery"));
    assert.equal(check(worker, "catchup").batchId, replay.batchId);
    check(worker, "ack", replay.batchId);
    assert.equal(check(worker, "catchup").status, "caught-up");
    assert.match(fs.readFileSync(path.join(worker, ".agents/skills/swarm-board/SKILL.md"), "utf8"), /catchup/);
    const status = ok(sh(path.join(project, ".board", "board"), ["status"], { cwd: fs.realpathSync(project), env }), `${name}: status`).stdout;
    assert.match(status, /^Swarm r1 · no tasks yet · Board online/);

    // The package is gone from every cache. After a restart the project still comes back,
    // and opens a second round with the prompts of its own staged copy.
    const primary = fs.realpathSync(project);
    const launcher = (cwd, command, ...cmd) => sh(path.join(cwd, command), cmd, { cwd, env });
    process.kill(saved.boardPid, "SIGTERM");
    for (let i = 0; i < 50 && sh("ps", ["-p", String(saved.boardPid)]).status === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    assert.match(ok(launcher(primary, ".board/board", "status"), `${name}: status offline`).stdout, /Board offline \(showing saved records\)/);
    assert.match(ok(launcher(primary, ".board/board", "resume"), `${name}: resume`).stdout, /^Board started again on /);
    boards.push(JSON.parse(fs.readFileSync(path.join(project, ".board", "project.json"), "utf8")).boardPid);
    const second = ok(launcher(primary, ".board/board", "new", "--council", "--agents", "alpha,beta", "--defer-brief", "--confirm"), `${name}: new`);
    assert.match(second.stdout, /^Council r2 ready/);
    assert.deepEqual(fs.readdirSync(runtimeBase).filter((entry) => !entry.startsWith(".")), [pkg.version], "still one staged runtime");
    assert.match(fs.readFileSync(path.join(worker, ".board", "council", "r2", "prompt.md"), "utf8"), /work independently/);
    const now = check(worker, "check");
    assert.deepEqual([now.mode, now.round, now.seat], ["council", "r2", "beta"]);
    const first = JSON.parse(ok(launcher(worker, ".board/swarm/r1/board", "check"), `${name}: first round's launcher`).stdout.split("\n")[0]);
    assert.deepEqual([first.mode, first.round, first.seat], ["swarm", "r1", "beta"]);
    assert.equal(check(primary, "check").role, "facilitator");
    assert.equal(manifest().briefStatus, "awaiting_user");
    assert.equal(now.brief, null);
    const approved = "# Approved once\r\n\r\nEvaluate the offline recovery path.\r\n";
    const announced = JSON.parse(ok(sh(".board/board", ["brief", "-"], { cwd: primary, env, input: approved }), name + " approved brief").stdout);
    assert.equal(fs.readFileSync(announced.brief, "utf8"), approved);
    assert.equal(check(primary, "brief", announced.brief).id, announced.id);
    const ready = manifest();
    assert.deepEqual([ready.briefStatus, ready.phase], ["ready", "kickoff"]);
    assert.equal(JSON.stringify(ready).includes("Evaluate the offline recovery path"), false);
    assert.ok(ready.seats.every((s) => !s.blocked));
    assert.match(fs.readFileSync(path.join(runtime, "templates/report.md"), "utf8"), /[Ee]vidence/);
    record.result = "PASS";
    record.board = JSON.parse(fs.readFileSync(path.join(runtime, "node_modules", "@vercel", "board", "package.json"), "utf8")).version;
  } catch (err) {
    record.result = "FAIL";
    record.detail = err.message;
  }
  results.push(record);
}

async function main() {
  const registry = await spawnRegistry();
  try {
    // 1. Pack with npm and check the tarball against the allowlist.
    const packed = ok(sh("npm", ["pack", "--pack-destination", work, "--json"], { cwd: KIT }), "npm pack");
    const info = JSON.parse(packed.stdout)[0];
    const tarball = path.join(work, info.filename);
    const allowed = [...pkg.files.map((f) => f.replace(/\/+$/, "")), "package.json", "README.md", "LICENSE", "node_modules"];
    const stray = info.files.map((f) => f.path).filter((file) => !allowed.some((a) => file === a || file.startsWith(a + "/")));
    assert.deepEqual(stray, [], "files outside the allowlist");
    // Keep repository-only material out even if the allowlist is widened.
    assert.deepEqual(info.files.filter(({ path }) => /^(?:docs|test|scripts|\.github)\//.test(path)), []);
    assert.equal(info.name, "@latentsignal/huddle");
    assert.deepEqual(Object.keys(pkg.bin), ["huddle"]);
    console.log(`packed ${info.filename}: ${info.entryCount} files, ${(info.size / 1e6).toFixed(1)} MB, ${info.bundled.length} bundled packages`);

    // 2. Publish to the local registry.
    assert.match(registry.url, /^http:\/\/127\.0\.0\.1:\d+\/$/, "only use the local registry");
    const pubHome = path.join(work, "publisher");
    const pubEnv = cleanEnv(pubHome, [nodeBin, "/usr/bin", "/bin"].join(path.delimiter), registry);
    ok(sh("npm", ["publish", tarball, "--registry", registry.url, "--access", "public"], { cwd: work, env: pubEnv }), "npm publish");
    console.log(`Loaded ${info.name}@${info.version} into the disposable registry at ${registry.url}`);

    // 3. Install by scoped name in clean environments.
    const real = (name) => fs.realpathSync(path.join(nodeBin, name));
    await scenario("npx", {
      registry,
      tools: { node: real("node"), npm: real("npm"), npx: real("npx") },
      start: ({ env, cwd, setupArgs }) => sh("npx", ["--yes", "@latentsignal/huddle", ...setupArgs], { env, cwd }),
    });
    if (!only || only === "npx") {
      const base = path.join(work, "first council");
      const home = path.join(base, "home");
      const bin = path.join(base, "bin");
      const env = cleanEnv(home, toolPath(bin, { node: real("node"), npm: real("npm"), npx: real("npx") }), registry);
      noGlobal({ base, bin, env, boards, caches: () => packageCaches(home) });
      console.log("npx blank Council, project-local picker, named start and home passed");
    }
    await scenario("pnpx", {
      registry,
      tools: { node: real("node"), pnpm: real("pnpm"), pnpx: real("pnpx") },
      start: ({ env, cwd, setupArgs }) => {
        assert.notEqual(sh("/bin/sh", ["-c", "command -v npm || command -v npx"], { env }).status, 0, "npm must not be on PATH");
        return sh("pnpx", ["@latentsignal/huddle", ...setupArgs], { env, cwd });
      },
    });
    await scenario("global", {
      registry,
      tools: { node: real("node"), npm: real("npm"), npx: real("npx") },
      start: ({ env, cwd, home, setupArgs }) => {
        const prefix = path.join(home, "global");
        ok(sh("npm", ["install", "--global", "--prefix", prefix, "@latentsignal/huddle"], { env, cwd }), "npm install -g");
        return sh(path.join(prefix, "bin", "huddle"), setupArgs, { env, cwd });
      },
    });
    if (nodeMinBin) {
      await scenario("node-min", {
        registry,
        tools: fs.realpathSync(nodeMinBin),
        start: ({ env, cwd, setupArgs }) => sh("npx", ["--yes", "@latentsignal/huddle", ...setupArgs], { env, cwd }),
      });
    }
  } finally {
    for (const pid of boards) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // already gone
        }
      }
    }
  }
  const requests = await registry.requests();
  registry.close();

  console.log("\nscenario   node        result");
  for (const r of results) {
    console.log(`${r.name.padEnd(10)} ${(r.node ?? "").padEnd(11)} ${r.result}${r.board ? `  Board ${r.board}` : ""}`);
    if (r.detail) console.log(`  ${r.detail.split("\n").join("\n  ")}`);
  }
  const unpublished = requests.filter((r) => r.startsWith("GET") && !r.includes("@latentsignal/huddle") && !r.includes("/-/requests"));
  if (unpublished.length) console.log(`\nrequests for other packages (all answered 404):\n  ${[...new Set(unpublished)].join("\n  ")}`);
  if (keep) console.log(`\nkept ${work}`);
  else fs.rmSync(work, { recursive: true, force: true });
  process.exitCode = results.every((r) => r.result === "PASS") ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  if (!keep) fs.rmSync(work, { recursive: true, force: true });
  process.exit(1);
});
