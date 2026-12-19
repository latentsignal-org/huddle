#!/usr/bin/env node
// Writes THIRD-PARTY-NOTICES.md for every package that ships inside the tarball.
// Run `npm run notices` after changing a pinned dependency. `--check` exits 1
// when the committed file is out of date.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const target = path.join(root, "THIRD-PARTY-NOTICES.md");

export function bundledPackages() {
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  return Object.entries(lock.packages)
    .filter(([key, meta]) => key.startsWith("node_modules/") && !meta.dev)
    .map(([key, meta]) => {
      const dir = path.join(root, key);
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      const file = fs.readdirSync(dir).filter((name) => /^(licen[sc]e|copying|notice)(\.|$)/i.test(name)).sort();
      return {
        name: key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length),
        version: meta.version,
        license: manifest.license ?? meta.license ?? "UNKNOWN",
        homepage: manifest.homepage ?? manifest.repository?.url ?? "",
        texts: file.map((name) => ({ name, text: fs.readFileSync(path.join(dir, name), "utf8").trim() })),
      };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export function render() {
  const packages = bundledPackages();
  const lines = [
    "# Third-party notices",
    "",
    "The published package bundles the packages below. Each is distributed under its own license.",
    "Regenerate this file with `npm run notices`.",
    "",
    "| Package | Version | License |",
    "| --- | --- | --- |",
    ...packages.map((p) => `| ${p.name} | ${p.version} | ${p.license} |`),
    "",
  ];
  for (const p of packages) {
    lines.push(`## ${p.name} ${p.version}`, "", `License: ${p.license}`);
    if (p.homepage) lines.push(`Source: ${p.homepage}`);
    lines.push("");
    if (p.texts.length === 0) {
      lines.push("The package ships no separate license file. Its `package.json` declares the license above.", "");
    }
    for (const { name, text } of p.texts) {
      lines.push(`### ${name}`, "", "```text", text.replaceAll("```", "'''"), "```", "");
    }
  }
  return lines.join("\n");
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const text = render();
  if (process.argv.includes("--check")) {
    const current = fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "";
    if (current !== text) {
      console.error("THIRD-PARTY-NOTICES.md is out of date. Run `npm run notices`.");
      process.exit(1);
    }
  } else {
    fs.writeFileSync(target, text);
    console.log(`Wrote ${path.relative(root, target)} for ${bundledPackages().length} packages`);
  }
}
