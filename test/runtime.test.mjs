import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { boardCli, kitFiles, packageRoot, pkg, runtimeRoot, stageRuntime, useRuntime } from "../lib/runtime.mjs";

const KIT = fileURLToPath(new URL("..", import.meta.url));

it("publishes one bin and only allowlisted files", () => {
  assert.equal(pkg.name, "@latentsignal/huddle");
  assert.deepEqual(Object.keys(pkg.bin), ["huddle"]);
  assert.deepEqual(pkg.bundleDependencies.sort(), Object.keys(pkg.dependencies).sort());
  for (const version of Object.values(pkg.dependencies)) assert.match(version, /^\d+\.\d+\.\d+$/, "dependencies are pinned exactly");
  const files = kitFiles();
  const lock = JSON.parse(fs.readFileSync(path.join(KIT, "package-lock.json")));
  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages[""].version, pkg.version);
  assert.deepEqual(lock.packages[""].dependencies, pkg.dependencies);
  for (const name of ["bin/huddle.mjs", "bin/board-watch.mjs", "bin/session.mjs", "lib/feed.mjs",
    "lib/delivery.mjs", "lib/launch.mjs", "lib/run.mjs", "lib/tmux.mjs", "lib/terminal-child.mjs", "skills/swarm-board/SKILL.md", "templates/report.md"]) {
    assert.ok(files.includes(name), name);
  }
  assert.ok(files.includes("THIRD-PARTY-NOTICES.md"));
  assert.deepEqual(files.filter((f) => /^(test|docs|scripts|\.board|\.agents|\.claude|\.gemini|node_modules)\b/.test(f)), []);
});

it("keeps third-party notices in step with the bundled packages", () => {
  const res = spawnSync(process.execPath, [path.join(KIT, "scripts", "notices.mjs"), "--check"], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
});

it("stages a self-contained runtime once and reuses it", (t) => {
  const primary = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "huddle-runtime-"));
  t.after(() => {
    useRuntime(packageRoot);
    fs.rmSync(primary, { recursive: true, force: true });
  });
  const staged = stageRuntime(primary);
  assert.equal(staged, path.join(primary, ".board", "runtime", pkg.version));
  assert.equal(runtimeRoot(), staged);
  assert.ok(boardCli().script.startsWith(staged + path.sep), "Board resolves inside the staged copy");
  assert.ok(fs.existsSync(boardCli().script));
  assert.ok(!fs.existsSync(path.join(staged, "node_modules", ".bin")));
  assert.ok(!fs.existsSync(path.join(staged, "test")));
  assert.ok(!fs.existsSync(path.join(staged, ".git")));
  const links = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) links.push(path.join(dir, entry.name));
      else if (entry.isDirectory()) visit(path.join(dir, entry.name));
    }
  };
  visit(staged);
  assert.deepEqual(links, []);

  // The staged CLI runs on its own.
  const help = spawnSync(process.execPath, [boardCli().script, "--help"], { encoding: "utf8" });
  assert.equal(help.status, 0, help.stderr);

  const stamp = fs.statSync(path.join(staged, ".huddle-runtime.json")).mtimeMs;
  useRuntime(packageRoot);
  assert.equal(stageRuntime(primary), staged);
  assert.equal(fs.statSync(path.join(staged, ".huddle-runtime.json")).mtimeMs, stamp, "a verified copy is not rewritten");
  assert.deepEqual(fs.readdirSync(path.join(primary, ".board", "runtime")), [pkg.version]);

  // A copy with different kit files is kept; the changed kit lands beside it.
  const marker = path.join(staged, ".huddle-runtime.json");
  fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker, "utf8")), digest: "older" }));
  useRuntime(packageRoot);
  const second = stageRuntime(primary);
  assert.notEqual(second, staged);
  assert.match(path.basename(second), new RegExp("^" + pkg.version.replaceAll(".", "\\.") + "-[0-9a-f]{8}$"));
  assert.ok(fs.existsSync(staged), "the earlier runtime is never deleted");
});
