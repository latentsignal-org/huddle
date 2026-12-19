#!/usr/bin/env node
// Package entry point. Kept to syntax every Node release can parse, so an
// unsupported Node gets one clear line instead of a syntax error.
var need = [22, 18, 0];
var have = process.versions.node.split(".").map(Number);
var ok = true;
for (var i = 0; i < 3; i += 1) {
  if (have[i] !== need[i]) {
    ok = have[i] > need[i];
    break;
  }
}
if (!ok) {
  process.stderr.write("Huddle needs Node " + need.join(".") + " or newer. This is Node " + process.versions.node + ".\n");
  process.exit(1);
}
import("../lib/cli.mjs")
  .then(function (cli) {
    return cli.main(process.argv.slice(2));
  })
  .catch(function (err) {
    process.stderr.write("huddle: " + ((err && err.message) || err) + "\n");
    process.exit(1);
  });
