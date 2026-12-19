import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const sha = data => createHash("sha256").update(data).digest("hex");
const limit = 128 * 1024 * 1024;

// Snapshot bytes once. Hash and publish the same buffers, even if the working
// copy changes. Include dependencies, executable bits and relative paths.
export function readTree(root, maxBytes = limit) {
  const entries = [];
  let bytes = 0;
  function visit(rel) {
    const src = path.join(root, rel);
    const stat = fs.lstatSync(src);
    if (stat.isDirectory()) {
      for (const part of fs.readdirSync(src).sort()) {
        if ([".git", ".board", ".env", ".env.board"].includes(part)) throw Error("Unexpected private path in probe: " + part);
        visit(path.join(rel, part));
      }
    } else {
      if (!rel || !stat.isFile() || stat.nlink !== 1) throw Error("Expected ordinary files without links: " + src);
      bytes += stat.size;
      if (bytes > maxBytes || (maxBytes === limit && entries.length >= 10000)) throw Error("Bundle exceeds 128 MiB or 10000 files");
      const data = fs.readFileSync(src);
      entries.push({ rel, data, exec: Boolean(stat.mode & 0o111) });
    }
  }
  visit("");
  if (!entries.length) throw Error("Empty probe directory");
  return entries;
}

export function digest(entries) {
  return sha(JSON.stringify(entries.map(e => [e.rel, e.exec, sha(e.data)]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
}

export function publish(root, entries) {
  const parent = path.dirname(root);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (fs.existsSync(root)) {
    if (digest(readTree(root, Infinity)) !== digest(entries)) throw Error("Existing evidence differs: " + root);
    return;
  }
  const tmp = fs.mkdtempSync(path.join(parent, ".sealing-"));
  try {
    for (const { rel, data, exec } of entries) {
      const dest = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.writeFileSync(dest, data, { flag: "wx", mode: exec ? 0o500 : 0o400 });
    }
    fs.renameSync(tmp, root);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function submissionDigest(data, probe) {
  return probe ? sha(JSON.stringify([sha(data), digest(probe)])) : sha(data);
}
