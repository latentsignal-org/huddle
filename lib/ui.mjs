// Two presentations of the same questions. Clack draws the picker in a capable
// terminal. The plain one asks line by line with numbered choices, no art, no
// color and no cursor movement. Both return CANCEL when the user backs out.
import readline from "node:readline";
import { styleText } from "node:util";

export const CANCEL = Symbol("cancel");
const ART = [" [o_o] [^_^] [o_o]   ", " /|_|\\ /|_|\\ /|_|\\   "];
const TITLE = "Welcome to Huddle";
const TAGLINE = "Coordinate a team of coding agents.";
const OTHER = Symbol("other");

/** Whether to ask line by line: asked for, or the terminal cannot do better. */
export function wantsPlain(input, env = process.env) {
  const accessible = env.ACCESSIBLE && !["0", "false", ""].includes(String(env.ACCESSIBLE).toLowerCase());
  return Boolean(accessible) || env.TERM === "dumb" || typeof input.setRawMode !== "function";
}

export async function createUi({ input, output, plain = wantsPlain(input) }) {
  return plain ? plainUi(input, output) : clackUi(input, output);
}

async function clackUi(input, output) {
  const clack = await import("@clack/prompts");
  const io = { input, output };
  const columns = () => output.columns ?? 80;
  const result = (value) => (clack.isCancel(value) ? CANCEL : value);
  const write = (text) => output.write(text + "\n");
  return {
    plain: false,
    welcome() {
      // The artwork is dropped before it would wrap.
      if (columns() >= ART[0].length + TAGLINE.length + 2) {
        const accent = (text) => styleText("cyan", text, { stream: output });
        write("\n" + accent(ART[0]) + styleText("bold", TITLE, { stream: output }) + "\n" + accent(ART[1]) + TAGLINE + "\n");
      } else write("\n" + styleText("bold", TITLE, { stream: output }) + "\n" + TAGLINE + "\n");
    },
    async select({ message, options, initial }) {
      // Hints say what a choice does; they are dropped where they would wrap.
      const fit = options.map(({ hint, ...rest }) => (hint && columns() >= 80 ? { ...rest, hint } : rest));
      return result(await clack.select({ message, options: fit, initialValue: initial, ...io }));
    },
    async text({ message, initial = "", help, validate }) {
      const value = await clack.text({ message, initialValue: initial, placeholder: help, validate: (v) => validate?.(v ?? "") ?? undefined, ...io });
      return clack.isCancel(value) ? CANCEL : String(value ?? "").trim();
    },
    async team({ message, known, initial, validate }) {
      let current = initial;
      for (;;) {
        const names = [...new Set([...current, ...known])];
        const picked = await clack.multiselect({
          message, required: false, initialValues: current, ...io,
          options: [...names.map((name) => ({ value: name, label: name })), { value: OTHER, label: "Other names..." }],
        });
        if (clack.isCancel(picked)) return CANCEL;
        let chosen = picked.filter((value) => value !== OTHER);
        if (picked.includes(OTHER)) {
          const extra = await clack.text({ message: "Names to add, separated by commas", ...io });
          if (clack.isCancel(extra)) return CANCEL;
          // Kept as typed: a name given twice is reported, as it is for --agents.
          chosen = [...chosen, ...String(extra ?? "").split(/[\s,]+/).map((n) => n.trim().toLowerCase()).filter(Boolean)];
        }
        const problem = validate(chosen);
        if (!problem) return chosen;
        clack.log.error(problem, { output });
        current = chosen;
      }
    },
    show(lines) {
      clack.log.message(lines.join("\n"), { output });
    },
    info(line) {
      clack.log.info(line, { output });
    },
    problem(lines) {
      clack.log.error(lines.join("\n"), { output });
    },
    canceled(line) {
      clack.cancel(line, { output });
    },
    close() {},
  };
}

function plainUi(input, output) {
  const rl = readline.createInterface({ input, output, terminal: false });
  const queue = [];
  const waiting = [];
  let closed = false;
  rl.on("line", (line) => (waiting.length ? waiting.shift()(line) : queue.push(line)));
  rl.on("close", () => {
    closed = true;
    for (const resolve of waiting.splice(0)) resolve(CANCEL);
  });
  // End of input and Ctrl+C both mean cancel; a pending question must not hang.
  rl.on("SIGINT", () => rl.close());
  const write = (text) => output.write(text + "\n");
  const ask = (prompt) => {
    output.write(prompt);
    if (queue.length) return Promise.resolve(queue.shift());
    if (closed) return Promise.resolve(CANCEL);
    return new Promise((resolve) => waiting.push(resolve));
  };
  return {
    plain: true,
    welcome() {
      write(`${TITLE}. ${TAGLINE}`);
      write("");
    },
    async select({ message, options, initial }) {
      const fallback = Math.max(0, options.findIndex((option) => option.value === initial)) + 1;
      for (;;) {
        write(message);
        options.forEach((option, index) => write(`  ${index + 1}. ${option.label}${option.hint ? ": " + option.hint : ""}`));
        const answer = await ask(`Enter a number [${fallback}]: `);
        if (answer === CANCEL || answer === "\u001b") return CANCEL;
        const pick = answer.trim() === "" ? fallback : Number(answer.trim());
        if (Number.isInteger(pick) && pick >= 1 && pick <= options.length) {
          if (!options[pick - 1].disabled) return options[pick - 1].value;
          write("That choice is unavailable. Choose another agent or Cancel.");
          continue;
        }
        write(`Enter a number from 1 to ${options.length}.`);
      }
    },
    async text({ message, initial = "", help, validate }) {
      for (;;) {
        // Help goes on its own line, with the answer below it.
        if (help) write(message + "\n" + help);
        const lead = help ? "" : message;
        const answer = await ask(initial ? `${lead}${lead && " "}[${initial}]: ` : `${lead || "Answer"}: `);
        if (answer === CANCEL) return CANCEL;
        const value = answer.trim() || initial;
        const problem = validate?.(value);
        if (!problem) return value;
        write(String(problem));
      }
    },
    async team({ message, initial, validate }) {
      for (;;) {
        const answer = await ask(`${message} [${initial.join(", ")}] (Enter to accept, or type names separated by commas): `);
        if (answer === CANCEL) return CANCEL;
        const chosen = answer.trim() ? answer.split(/[\s,]+/).map((n) => n.trim().toLowerCase()).filter(Boolean) : initial;
        const problem = validate(chosen);
        if (!problem) return chosen;
        write(problem);
      }
    },
    show(lines) {
      write("");
      for (const line of lines) write(line);
      write("");
    },
    info: write,
    problem(lines) {
      for (const line of lines) write(line);
    },
    canceled: write,
    close() {
      rl.close();
    },
  };
}
