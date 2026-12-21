/**
 * CLI argument and duration parsing.
 */

/**
 * `switches` names the options that are on or absent. A switch never takes the
 * next word as its value, and giving it one (--confirm=false) is an error
 * rather than a yes.
 */
export function parseArgs(argv, { switches = [], strict = false } = {}) {
  const flags = {};
  const multi = {};
  const positionals = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("-") || arg === "-") {
      positionals.push(arg);
      continue;
    }
    if (strict && arg.startsWith("--")) {
      const name = arg.slice(2).split("=")[0];
      if (!name || Object.hasOwn(Object.prototype, name) || (name.startsWith("no-") && name !== "no-confirm")) throw Error("Unknown option --" + name + ".");
      if (Object.hasOwn(flags, name === "no-confirm" ? "confirm" : name)) throw Error("Give --" + name + " only once.");
    }
    if (arg.startsWith("--no-")) {
      const key = arg.slice(5);
      flags[key] = false;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (switches.includes(name)) {
        if (eq !== -1) throw new Error(`--${name} takes no value. Give --${name} by itself, or leave it out.`);
        flags[name] = true;
        continue;
      }
      if (eq !== -1) {
        const key = arg.slice(2, eq);
        const val = arg.slice(eq + 1);
        flags[key] = val;
        (multi[key] ??= []).push(val);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          (multi[key] ??= []).push(next);
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    // Short flags like -h, -p 4100
    const shortKey = arg.slice(1);
    // With strict, a long name behind one dash (-confirm) is a mistake, never the option it resembles.
    if (strict && shortKey.length > 1) throw new Error(`Unknown option ${arg}. Options are written with two dashes: -${arg}.`);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("-") && shortKey.length === 1 && shortKey !== "h") {
      flags[shortKey] = next;
      (multi[shortKey] ??= []).push(next);
      i += 1;
    } else {
      flags[shortKey] = true;
    }
  }

  return { flags, multi, positionals };
}

/**
 * Parses durations like "30s", "8m", "6h", "1500ms", or bare seconds "120" into milliseconds.
 */
export function parseDurationMs(input, fallbackMs) {
  if (input === undefined || input === null || input === "") {
    return fallbackMs;
  }
  const str = String(input).trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(str);
  if (!match) {
    throw new Error(`Invalid duration: "${input}". Expected e.g. 30s, 8m, 6h, or seconds.`);
  }
  const value = Number(match[1]);
  const unit = match[2] ?? "s";
  const mult =
    unit === "ms" ? 1 :
    unit === "s" ? 1000 :
    unit === "m" ? 60_000 :
    3_600_000;
  return Math.round(value * mult);
}
