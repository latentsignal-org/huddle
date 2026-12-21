// Opt-in V03. Run against a clean copy of either kit, on the same machine.
// node test/latency.mjs [kit-directory]
import assert from "node:assert/strict";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fixture } from "./fixture.mjs";
import { KIT } from "./helpers.mjs";

const kit = path.resolve(process.argv[2] ?? KIT);
const f = await fixture({ kit });
const times = [];
try {
  const { ada } = f.round.roots;
  const ack = (out) => { if (out.batchId) f.board(ada, "ack", out.batchId); };
  ack(f.board(ada, "catchup"));
  for (let i = 0; i < 20; ++i) {
    const child = f.start(ada, ["chunk"]);
    let stdout = "", stderr = "";
    child.stdout.on("data", d => { stdout += d; });
    child.stderr.on("data", d => { stderr += d; });
    const closed = new Promise(resolve => child.once("close", resolve));
    try {
      await delay(900);
      const message = "Trial " + i;
      const start = performance.now();
      f.board(f.root, "post", message);
      assert.equal(await Promise.race([closed, delay(15000, "timeout", { ref: false })]), 0, stderr);
      times.push(Math.round(performance.now() - start));
      const out = JSON.parse(stdout);
      assert.ok(out.events.some(e => e.text === message), "Missing " + message);
      ack(out);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  }
  const ordered = times.toSorted((a, b) => a - b);
  console.log(JSON.stringify({ node: process.version, count: times.length, medianMs: (ordered[9] + ordered[10]) / 2, times }));
} finally {
  f.cleanup();
}
