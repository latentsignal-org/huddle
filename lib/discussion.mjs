// Posts are explicit actions. The listener never sends messages on a seat's behalf.
import { announcementReady } from "./council.mjs";
import { requestFeedback } from "./activity.mjs";
import { routedWarnings } from "./mentions.mjs";
import { message, threadId } from "./round.mjs";
import { answerIn, directedTo, leader, operationFile, question, recipients, roster, senderOf, userScope } from "./routing.mjs";
import { inspectorUrl, readProject, writeJson } from "./project.mjs";
import { operation } from "./state.mjs";
import { outputFormat, readText } from "./text.mjs";
import { ended, readSwarm } from "./swarm.mjs";

function visible(cfg, message) {
  return cfg.mode !== "council" || message.channel !== cfg.talk ||
    announcementReady(cfg, { ...message, from: senderOf(message, cfg) });
}

export function readThread(cfg, call, value) {
  const id = threadId(value);
  const data = call("read", id);
  const root = data.message;
  if (!visible(cfg, root)) throw Error("This announcement is pending. Check status before reading it.");
  if (root.channel === cfg.user && userScope(cfg, root)) {
    const end = cfg.lead && ended(cfg);
    if (!end) return data;
    const within = (m) => BigInt(m.id) <= BigInt(end.cursor);
    if (within(root) && BigInt(id) <= BigInt(end.cursor)) return { ...data, replies: data.replies.filter(within), cursor: end.cursor };
  }
  if (cfg.mode === "swarm" && root.channel !== cfg.user) return readSwarm(cfg, () => data, id);
  if (root.channel === cfg.talk || (cfg.log && root.channel === cfg.log)) return data;
  throw Error("Thread " + id + " is outside " + (cfg.lead ? "Swarm " + cfg.round : "this round") + ".");
}

export function read(cfg, call, args) {
  const format = outputFormat(args);
  if (args.length > 1) throw Error("Use read [ID] [--format text|json].");
  const result = args.length ? readThread(cfg, call, args[0]) :
    cfg.lead ? readSwarm(cfg, call) : call("read", cfg.talk, "--limit", "500");
  if (result.threads) result.threads = result.threads.filter(({ message }) => visible(cfg, message));
  if (format === "json") return result;
  console.log(readText(result, inspectorUrl(readProject(cfg.primary).port)));
}

function parse(args) {
  const rest = [...args];
  const opts = {};
  while (rest.length > 1) {
    const flag = rest.shift();
    if (Object.hasOwn(opts, flag)) throw Error("Only one " + flag + " is allowed.");
    if (["--to", "--request-id", "--source"].includes(flag)) {
      const value = rest.shift();
      if (!value || value.startsWith("-")) throw Error("Expected a value for " + flag);
      opts[flag] = value;
    } else if (["--question", "--outcome", "--answer"].includes(flag)) opts[flag] = true;
    else throw Error("Expected one quoted message, optionally preceded by --question, --outcome or --to SEAT.");
  }
  const kinds = ["--to", "--question", "--outcome", "--answer"].filter((flag) => opts[flag]);
  if (kinds.length > 1 || (opts["--source"] && !opts["--question"])) throw Error("Use just one of --question, --outcome, --answer and --to.");
  return { body: message(rest), kind: kinds[0] ?? null, ...opts };
}

export function post(cfg, seat, args, call) {
  const opts = parse(args);
  const boss = seat === leader(cfg);
  let source = null;
  const to = opts["--to"];
  if (to && (!boss || !roster(cfg).includes(to) || to === seat)) throw Error("Only the leader may direct a request to another participant in this round.");
  if (opts["--outcome"] && (!boss || !cfg.lead)) throw Error("Only the lead posts the outcome in a Swarm");
  if (opts["--answer"]) throw Error("Use reply ID --answer 'the user’s answer' to relay a chat answer.");
  if (opts["--question"]) {
    source = opts["--source"] ?? cfg.threads.welcome;
    if (opts["--source"]) readThread(cfg, call, source);
  }
  const kind = to ? "direct" : source ? "question" : opts["--outcome"] ? "outcome" : "post";
  return send(cfg, seat, call, kind, opts.body, { source, to, request: opts["--request-id"] });
}

export function reply(cfg, seat, [id, ...args], call) {
  const opts = parse(args);
  const data = readThread(cfg, call, id);
  const root = data.message;
  if (root.channel === cfg.log) throw Error("Receipts are read-only. Post in the round discussion.");
  const to = directedTo(cfg, root);
  if ((to || root.labels?.to) && (!to || ![leader(cfg), to].includes(seat))) throw Error("Only the sender and recipient can reply to this request.");
  if (opts.kind && opts.kind !== "--answer") throw Error("Use reply ID [--answer] 'text'.");
  if (opts["--answer"]) {
    if (seat !== leader(cfg) || !question(cfg, root)) throw Error("Only the leader can relay an answer to this round's question.");
    const answered = answerIn(cfg, data);
    if (answered) return { message: answered, outcome: "already_answered", threadId: root.id };
    return send(cfg, seat, call, "answer", opts.body, { root, request: root.id, after: data.replies.at(-1)?.id ?? root.id });
  }
  return send(cfg, seat, call, "reply", opts.body, { root, request: opts["--request-id"] });
}

function send(cfg, seat, call, kind, body, { source, to, root, request, after }) {
  const channel = root?.channel ?? (source ? cfg.user : cfg.talk);
  const target = root?.id ?? to ?? source ?? null;
  const payload = { seat, body, channel, target, round: cfg.round };
  const result = operation(cfg.dir, "discussion:" + seat + ":" + kind, payload, (key) => {
    const labels = { mode: cfg.mode, round: cfg.round, operation: key };
    if (source) Object.assign(labels, { question: "open", seat, source });
    if (to) labels.to = to;
    if (kind === "outcome") labels.outcome = cfg.round;
    if (kind === "answer") labels.answer = "relay";
    const track = ["question", "direct", "answer", "outcome"].includes(kind) || (kind === "reply" && channel === cfg.user);
    const intent = { kind, seat, channel, target };
    if (track) writeJson(operationFile(cfg, key), intent);
    const posted = call(root ? "reply" : "post", root?.id ?? channel, body,
      ...Object.entries(labels).flatMap(([k, v]) => ["--label", k + "=" + v]),
      ...(after ? ["--after", after] : []), "--no-sync", "--idempotency-key", key);
    if (!posted.message?.id) throw Error("No message ID returned. Retry the same request in " + cfg.round + ".");
    if (to) writeJson(operationFile(cfg, "direct-" + posted.message.id), { ...intent, id: posted.message.id });
    if (track) writeJson(operationFile(cfg, key), { ...intent, id: posted.message.id });
    return posted;
  }, request ?? null);
  const audience = recipients(cfg, result.message, root ?? result.message);
  return { ...routedWarnings(result, cfg, audience, body), threadId: root?.id ?? result.message.id, recipients: audience,
    ...(to ? { request: requestFeedback(cfg, call, to, result.message.id) } : {}) };
}
