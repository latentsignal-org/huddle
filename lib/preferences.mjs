// Preferences are personal data only. No setting can turn a preview into a
// launch, provide a shell command, or opt in to an unverified integration.
import path from "node:path";
import { chooseTeam, showDiscovery } from "./interactive.mjs";
import { interactiveTerminal } from "./launch.mjs";
import { cancel, teamLines } from "./team-ui.mjs";
import { discover, display, preferences, savePreferences, suggestedTeam } from "./tools.mjs";
import { CANCEL, createUi } from "./ui.mjs";

const choose = (ui, title, values, initial) => ui.select({ message: title, initial,
  options: [...values.map((value) => ({ value, label: value })), cancel] });
const absolute = (value) => value === "-" || path.isAbsolute(value) && display(value) === value ? undefined : "Enter an absolute path or - to remove it.";

export async function config(io) {
  const { settings, file, warning } = preferences();
  const input = interactiveTerminal(io);
  const ui = await createUi(input);
  const next = structuredClone(settings);
  try {
    ui.welcome();
    const tools = discover(next);
    showDiscovery(ui, tools, input.output.columns);
    if (warning) ui.info(warning);
    for (;;) {
      const found = discover(next);
      const lines = ["Personal settings · " + display(file), "New projects only · existing project teams and folders take priority.",
        "Suggested team · " + (next.members ?? suggestedTeam(found)).join(", "),
        ...teamLines(next.mappings ?? {}, null, !ui.plain), "Preferred interface · " + (next.interface ?? "auto"),
        "Layout · " + (next.layout ?? "auto"), "Worktree base · " + display(next.worktreesBase ?? "beside each project"),
        ...Object.entries(next.paths ?? {}).map(([tool, target]) => tool + " · " + display(target)),
        ...found.flatMap((t) => t.warning ?? [])];
      ui.show(lines);
      const choice = await ui.select({ message: "Which preference would you like to change?", initial: CANCEL, options: [
        { value: "team", label: "Team and tools" }, { value: "interface", label: "Preferred interface" },
        { value: "paths", label: "CLI executable path" }, { value: "base", label: "Worktree base folder" },
        { value: "layout", label: "Terminal layout" }, { value: "save", label: "Save personal settings" }, cancel,
      ] });
      if (choice === CANCEL) return;
      if (choice === "save") {
        if (warning && await choose(ui, "Replace invalid preferences?", ["Replace", "Keep"], "Keep") !== "Replace") return;
        savePreferences(next);
        ui.info("Saved " + display(file));
        return;
      }
      if (choice === "team") {
        const team = await chooseTeam(ui, { mode: "council", interactive: true, settings: next, tools: found,
          assignments: next.mappings ?? {}, members: next.members ?? suggestedTeam(found) });
        if (team !== CANCEL) Object.assign(next, { members: team.members, mappings: team.assignments });
      } else if (choice === "interface" || choice === "layout") {
        const values = choice === "interface" ? ["auto", "cli", "desktop", "existing", "manual"] : ["auto", "manual", "tabs", "splits"];
        const value = await choose(ui, choice === "interface" ? "Preferred interface" : "Preferred layout", values, next[choice] ?? values[0]);
        if (value === "auto") delete next[choice];
        else if (value !== CANCEL) next[choice] = value;
      } else {
        const tool = choice === "paths" ? await choose(ui, "Which CLI?", found.map((t) => t.id), found[0].id) : null;
        if (tool === CANCEL) continue;
        const target = tool ? (next.paths ??= {}) : next;
        const key = tool ?? "worktreesBase";
        const value = await ui.text({ message: "Absolute path, or - to remove", initial: target[key] ?? "", validate: absolute });
        if (value === "-") delete target[key];
        else if (value !== CANCEL) target[key] = value;
      }
    }
  } finally { ui.close(); }
}
