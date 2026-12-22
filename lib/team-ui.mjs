// Small, shared assignment picker. The project roster is separate from a
// personal preference. Choosing a tool here never starts it.
import { display, table, toolLabel } from "./tools.mjs";
import { CANCEL } from "./ui.mjs";

export const cancel = { value: CANCEL, label: "Cancel" };

export async function chooseTool(ui, seat, selected, tools) {
  const routes = [];
  for (const tool of tools) {
    routes.push({ tool: tool.id, interface: "cli", available: tool.file });
    if (tool.scheme) routes.push({ tool: tool.id, interface: "desktop", available: tool.handler });
  }
  const value = (row) => row.tool + "/" + row.interface;
  const options = routes.map((row) => ({ value: value(row),
    label: toolLabel(row) + (row.available ? " · detected" : " · missing, join manually") }));
  options.push({ value: "existing", label: "Use an existing chat" }, { value: "manual", label: "Join manually" });
  const initial = ["existing", "manual"].includes(selected.interface) ? selected.interface : value(selected);
  const pick = await ui.select({ message: "How will " + display(seat) + " join?", options: [...options, cancel], initial });
  if (pick === CANCEL) return CANCEL;
  if (pick === "manual" || pick === "existing") return { tool: selected.tool, interface: pick };
  const [tool, kind] = pick.split("/");
  return { tool, interface: kind };
}

export function teamLines(team, lead, align = true) {
  return table(Object.entries(team).map(([name, assignment]) =>
    [name + (name === lead ? " (lead)" : ""), toolLabel(assignment)]), align);
}
