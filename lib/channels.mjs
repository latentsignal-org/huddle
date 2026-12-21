// The layout is a property of the round. Legacy readers use the paths on disk.
import path from "node:path";
import { writeJson } from "./project.mjs";

export function layout(mode, round, workers = []) {
  const prefix = mode + "/" + round + "/";
  return { layout: 2, user: "user", talk: prefix + "talk", ...(mode === "council" ? { log: prefix + "log" } : {
    handoffs: prefix + "handoffs", queues: Object.fromEntries(workers.map((seat) => [seat, prefix + "tasks/" + seat])),
  }) };
}

export function channels(cfg) {
  const paths = [cfg.user, cfg.talk, cfg.log, cfg.handoffs, ...Object.values(cfg.queues ?? {})].filter(Boolean);
  if (cfg.layout === 2) {
    const expected = layout(cfg.mode, cfg.round, cfg.workers);
    for (const [field, value] of Object.entries(expected)) {
      if (JSON.stringify(cfg[field]) !== JSON.stringify(value)) throw Error("Unexpected " + field + " in " + cfg.round + ". Restore its original configuration.");
    }
  }
  return [...new Set(paths)];
}

export function welcomeLink(cfg) {
  return cfg.inspector + "activity?thread=" + cfg.threads.user;
}

// Save the head and keys together before the first post. Re-issuing a Board key
// recovers a lost response without trusting a similarly labelled, unrelated post.
export function openChannels(cfg, project, call, welcome, handoffs) {
  if (cfg.layout !== 2) throw Error("Resume unfinished " + cfg.round + " with the Huddle version that started it.");
  const save = () => writeJson(path.join(cfg.dir, "config.json"), cfg);
  for (const channel of channels(cfg)) call("channels", "create", channel);
  if (cfg.openingCursor == null) {
    const { cursor } = call("read", cfg.talk, "--limit", "1");
    if (!/^\d+$/.test(cursor)) throw Error("Cannot verify the Board head for " + cfg.round + ". Retry setup.");
    cfg.openingCursor = String(cursor);
    cfg.inspector = project.inspector;
    cfg.threads = {};
    cfg.keys = Object.fromEntries(["user", "welcome", "handoffs"].map((name) =>
      [name, [project.id, cfg.mode, cfg.round, name].join("-")]));
    save();
  }
  const root = (name, channel, text, labels) => {
    if (cfg.threads[name]) return;
    const result = call("post", channel, text, "--label", "mode=" + cfg.mode, "--label", "round=" + cfg.round,
      ...labels.flatMap((l) => ["--label", l]), "--no-sync", "--idempotency-key", cfg.keys[name]);
    const id = result?.message?.id;
    if (!/^\d+$/.test(id)) throw Error("Missing Board thread ID in " + channel + ". Retry setup.");
    cfg.threads[name] = String(id);
    save();
  };
  const title = (cfg.mode === "council" ? "Council " : "Swarm ") + cfg.round;
  const labels = ["welcome=" + cfg.round, "project=" + cfg.project];
  root("user", cfg.user, title + " · " + project.name + "\n\nReply here to reach only this round. A new post in user reaches all open rounds using this channel. " +
    "Address @facilitator for Councils or @lead for Swarms. Use the leader chat for private drafts.", labels);
  root("welcome", cfg.talk, welcome(cfg) + "\nProject " + project.id + " · [Reply to " + title + "](" + welcomeLink(cfg) + ") in user. " +
    "Leader announcements and user posts reach the team. Participant posts reach the leader, named peers and the thread owner. Directed requests stay between two seats.", labels);
  if (handoffs) root("handoffs", cfg.handoffs, handoffs, []);
}
