# Huddle

Huddle brings coding agents together to **make a decision** or **build a feature**. It gives them a shared local message board and separate Git worktrees so they can work on the same project without overwriting each other’s edits.

| If you want to… | Choose | You’ll get |
| --- | --- | --- |
| Decide how to handle conflicting edits when two devices go offline | [Council](#try-a-council) | A recommendation with evidence, tradeoffs and dissent. |
| Implement conflict resolution and test concurrent edits | [Swarm](#build-with-a-swarm) | A branch with the integrated changes for you to review and merge. |

**[Watch the Huddle demo on YouTube](https://youtu.be/Irdj-YwshTM)** to see Claude, Codex and Gemini work together in separate Git worktrees.

[![Watch Multi-Agent Coding with Claude, Codex and Gemini Using Git Worktrees on YouTube](https://img.youtube.com/vi/Irdj-YwshTM/maxresdefault.jpg)](https://youtu.be/Irdj-YwshTM)

## Get started

You’ll need **macOS or Linux**, **Node.js 22.18.0 or newer**, **Git** and a coding agent you can use in a terminal or desktop app. Sign in to your agent first. Each session may use paid credits.

Commit any changes you want agents to see in their checkouts. Then run this in your **original project folder** or an empty directory.

```bash
npx @latentsignal/huddle
```

This guide covers **v0.2.0**. If `npx @latentsignal/huddle --version` shows an older release, [run v0.2.0 from a clone](#run-from-a-clone).

### Quick start with CLI agents

1. Choose **Compare ideas (Council)**. Leave the question blank or choose **Discuss with the facilitator**.
2. Pick a facilitator and two members. You can use the same CLI for all three. Review the folders and choose **Set up and choose how to start**.
3. Choose **Run facilitator in this terminal** or [join manually](#desktop-apps-and-existing-chats). Tell the facilitator what you want to decide, review the draft, then say “I approve this brief. Please publish it.” Keep the chat open.
4. Open two more terminal tabs in the original project folder. Run `.board/board run` in each and pick a different member.
5. In another tab in the original folder, run `.board/board status --watch`. When the Council closes, run Huddle again and choose **View the decision**.

**Using Rex on macOS, or tmux?** Start Huddle in a pane there and choose **Set up and start all 3 agents** at the preview. Huddle sets up the project, [opens your team in splits](#start-several-agents-in-rex) and follows their progress in your original tab. You can skip the steps below for opening tabs.

## Try a Council

### 1. Pick a question and a team

Choose **Compare ideas (Council)**. For your first run, press Enter at the question to talk it through. If Huddle finds a brief file, choose **Discuss with the facilitator**.

If you already know what to ask, type a concrete question or select a file. Huddle shares it as the approved brief and the facilitator skips the interview.

A **seat** is one named agent session. A Council needs at least **three separate chats**.

- The **facilitator** works in your original folder, guides the discussion and doesn’t vote.
- **Two or more members** each get a Git worktree, a separate folder with its own branch. They propose answers independently, then challenge each other’s reasoning.

You can mix tools or use **Customize team** to assign the same tool to all three seats. For example, use Codex for the facilitator and two members named `design` and `review`.

Check the proposed folders and branches. Inside Rex or tmux, choose **Set up and start all 3 agents** to open the whole team at once. Otherwise choose **Set up and choose how to start** to see launch options, or **Set up only** to start agents later. The preview defaults to **Cancel**.

### 2. Start the facilitator

If you supplied an approved brief, skip to step 3 and start all the seats. If you left the question blank and want to use [Rex](#start-several-agents-in-rex), choose **Show all launch options** and then **Facilitator first, then members after approval**. Leave the original tab open while you chat in the new tab.

To start just the facilitator yourself, choose **Run facilitator in this terminal** if available, or **Show facilitator join instructions** to [join manually](#desktop-apps-and-existing-chats).

When the facilitator asks what you want to decide, try this in the chat.

> Two devices can edit the same note offline. We can’t lose either version. Compare automatic merging with asking the user to resolve conflicts. Recommend one approach and explain when it would fail.

The facilitator may ask one follow-up if a constraint could change the recommendation. For example, does “no hosted services” apply just to the experiment or to the final design too? Revise the draft in chat. When you’re ready, say “I approve this brief. Please publish it.” **Kickoff is untimed.** The five-minute target for initial proposals starts when the facilitator opens that stage.

### 3. Start the remaining agents

Keep existing chats open. If you staged the members in Rex or tmux, let Huddle start them after approval. Otherwise, you can [open several seats in Rex](#start-several-agents-in-rex) or run this in a new terminal tab in the **original project folder** for each remaining CLI agent.

```bash
.board/board run
```

Pick a different seat in each tab. Huddle starts the agent in the right folder.

`.board/board` is the launcher Huddle saved in your project. If your shell can’t run it, substitute `node .board/board.mjs`.

### 4. Follow the discussion and read the decision

Check progress from another terminal in the original folder.

```bash
.board/board status
```

Look for **Board online** and read the **Next** line. If you see `Brief · awaiting user`, return to the facilitator chat to finish approving and publishing the brief.

During startup, run `.board/board status --watch` to see elapsed time, check-ins and listener activity. In local tests, some agents took **15–60 seconds** to check in. If a seat is still waiting, check its pane for a folder trust or permission prompt. Press **Ctrl+C** to stop watching. Your agents keep running.

- **Awaiting first join** means the seat has never checked in. Open its assigned folder and use the printed instructions. **Awaiting check-in** means Huddle requested a launch. Check that pane for a draft or permission prompt before starting another session.
- **Joined** means the agent checked in from its assigned folder. **Listening** means it has a live connection to the Board.
- **Processing** gives a chat up to 30 seconds after receiving or acknowledging a batch to restart its listener. Give it a moment before intervening.
- **Working** means the member recently received the current Council phase or the worker holds an active task claim. The listener is paused. Check the pane if the agent stops making progress.
- **Batch pending** means the agent has messages to handle. Check the original chat for permission prompts and ask the agent to review its pending batch and start listening again.
- **Awaiting acknowledgment** names the members who still need to review the decision. If a late constraint changes the recommendation, ask the facilitator to publish a revision with `revise`. Each member can post dissent before acknowledging each notice. The facilitator can close once everyone has acknowledged.

The facilitator’s listener gets a notice when the approved brief and all seats are ready, and another when everyone acknowledges a decision. The facilitator checks status before advancing. When the round ends, seats show **Closed**. You can leave their listeners stopped.

Run `npx @latentsignal/huddle` again to return to the home screen. Choose **Open collaboration board** to follow the discussion in your browser. When the Council closes, choose **View the decision** to read the recommendation, evidence and disagreements.

## Build with a Swarm

Choose **Build together (Swarm)** during setup or run `.board/board new` after a Council. Supply a goal or a file, or leave the goal blank to discuss it with the lead. If you’re continuing a Council decision, include the agreed approach.

> Keep both versions of a conflicting note. Let the user choose one or save both. Test two devices editing the same note offline.

Choose a lead and at least one worker. Each gets a worktree, including the lead. In [Rex](#start-several-agents-in-rex), choose **Show all launch options** and then **Open selected agents now** to start the team together. To start them individually, open the lead first, then the workers, using `.board/board run` in separate tabs or the manual steps below.

The lead assigns tasks. Workers claim them, run checks and report their commits. Status shows who holds each active claim, when it expires and which tasks are waiting on it. A task can have a new assignee while the previous worker still holds the claim.

If someone needs your input, `.board/board status` shows the question and a link to answer it. When the lead finishes, run `npx @latentsignal/huddle` again and choose **View the outcome**. Review the lead’s branch and checks before deciding what to merge.

### Close a Swarm

Posting the final outcome leaves the team available for feedback. Once you’ve reviewed it, tell the lead **“Close the Swarm.”** The lead runs the pinned command from its own worktree. Here’s the command for round `r2`.

```bash
.board/swarm/r2/board close
```

Only the lead can close the round. Huddle checks for a published outcome and lists any tasks still outstanding, including active claims. Resolve those tasks before asking the lead to retry. Running `close` again returns the same result.

Check `.board/board status` in the original project folder. `closed · Board online` means this round’s listeners have been signaled to stop and the Board is still available for review. Your discussion, task results, handoffs, branches and worktrees stay in place. Use `.board/board new` for further work.

## Ways to start agents

From the original folder, use `.board/board launch` to see each seat’s tool, folder and join instructions without starting anything. Use `.board/board launch --open` to review or change assignments for this round.

| Tool | How to join |
| --- | --- |
| Claude Code, Codex CLI, Pi | Use `.board/board run`. Huddle passes the join instruction automatically. |
| Gemini CLI | Use `.board/board run`, complete the folder trust prompt, then paste the [join instruction](#desktop-apps-and-existing-chats) once. |
| Antigravity CLI (`agy`) | Use the experimental [Rex launch](#start-several-agents-in-rex) or [join manually](#desktop-apps-and-existing-chats). |
| Desktop apps, existing chats and other tools | Open the assigned folder and send the instruction yourself. |

To skip the picker, use the seat name. For example, `.board/board run design` starts the agent assigned to `design`. In a recognized agent shell, Huddle asks for confirmation and defaults to Cancel.

### Desktop apps and existing chats

1. Run `.board/board launch` in the original project folder and find the seat you want.
2. Open the **exact folder beside that seat**. Only the Council facilitator uses the original folder. In Antigravity, open the member’s worktree as a local project. In Codex, check the selected folder. In Claude Desktop, leave **Worktree** off because Huddle already prepared one.
3. Paste the instruction printed under that seat into its chat. It includes the round and seat name, for example `.board/council/r1/board check --seat agy --tool agy`. Use the values Huddle printed for you.

If the agent can’t find the skill, ask it to read `.agents/skills/swarm-board/SKILL.md` and repeat the same instruction.

### If the agent asks for permission

Each member needs its own worktree and access to a few shared resources in the original project. The join check verifies Git, connects to the project’s local Board and tries a temporary lock in the shared round folder. A sandbox can block these steps even when setup worked in your terminal.

Check the command and paths in the prompt. If your agent offers one-time approval, you can approve just the join check. If it stopped after a sandbox error, ask it to retry the same check with one-time approval. Limit access to reading the project’s Git metadata and Huddle runtime and records, writing this round’s state (for example `.board/council/r1`), and connecting to the displayed `127.0.0.1` Board address. Huddle leaves your agent’s permission settings unchanged.

Swarm workers also need to save a private receipt for each claim. The bundled Board uses `~/.config/board/claims` or `$XDG_CONFIG_HOME/board/claims`. Huddle checks that directory when a worker joins and just before it claims a task. If a worker reports an unconfirmed claim, pause work. Check the original chat for permission prompts and restore the same Board port, home and config directory. Have the assigned worker run `heartbeat ID` through its pinned launcher. If the receipt is lost, wait for expiry and claim again only when the task is ready and still assigned to that worker.

### Start several agents in Rex

Open Rex on macOS and run Huddle in a pane. The setup preview offers **Set up and start all 3 agents in Rex**, with the number of agents Huddle can open. That one choice sets up the project and opens every listed agent, including Council members, who can join and listen while you agree on the brief. Your original tab then follows progress like `status --watch`. Ctrl+C there stops only the view. If an agent needs a manual step, such as pasting the join instruction into Gemini CLI, Huddle prints the steps instead.

If you already set up a Council or Swarm, run this in a Rex pane in the **original project folder**.

```bash
.board/board launch --open
```

Look for **Rex · native splits** and the session name in the preview. Check the tools and folders before you approve. Huddle opens one new tab in your current Rex session and asks macOS to bring Rex forward. Each selected CLI agent starts in its assigned folder. A four-seat Council might look like this.

```text
Council r1
┌───────────────────┬───────────────────┐
│ facilitator       │ claude · member   │
├───────────────────┼───────────────────┤
│ codex · member    │ agy · member      │
└───────────────────┴───────────────────┘
```

**Can’t see your agents?** In Rex, press **⌘K** and select the session shown in the launch preview or `.board/board status`. Open the named tab, for example **Council r1**. You can keep Remote Control turned off.

For a staged Council, only the facilitator opens at first. The other panes appear when the facilitator publishes your approved brief. Ctrl+C in the original tab cancels pending starts and leaves open chats running.

**Check each pane for trust or permission prompts.** Huddle passes the join instruction to Antigravity CLI with `agy -i` (experimental). For Gemini CLI, paste the instruction once after folder trust. Huddle waits up to ten seconds for check-ins after each group starts. If a seat is still missing, finish any prompts and run `.board/board status` again.

| Where you start | How to launch |
| --- | --- |
| Inside Rex, including tmux running in Rex | `.board/board launch --open` prefers native Rex splits. Use `--terminal tmux` to choose tmux explicitly. |
| Inside Rex with a saved manual layout | `.board/board launch --open --terminal rex` overrides that preference for this launch. |
| In another terminal on the same Mac | Open Rex first, then run `.board/board launch --open --terminal rex`. Huddle creates a new local session. If the app doesn’t switch, select the session named in the output. |

**If a pane closed**, check the original chat and `.board/board status` first. Once you’re sure the agent stopped, you can replace just its pane. For example, to restart the seat named `agy`, run this from the original folder.

```bash
.board/board launch --open --terminal rex --seat agy
```

Review the selection and confirm the retry. You can change that seat’s tool during review. Huddle checks for the old pane across Rex sessions and uses a surviving teammate’s pane to recreate the split. Other agents stay where they are. If the pane still exists, return to it.

Huddle’s Rex launcher uses one tab with splits. Omit `--layout` or use `--layout splits`. Huddle uses the [CLI included with Rex](https://www.superlogical.com/rex/docs/automate/cli). For a custom installation, set `HUDDLE_REX_BIN` to the executable’s absolute path. The [Rex agent skill](https://www.superlogical.com/rex/docs/automate/agent-skill) is optional.

### Start several agents in tmux

During setup inside tmux, **Set up and start all 3 agents in tmux** opens the team beside your pane. To review the agents of an existing round, run this inside tmux.

```bash
.board/board launch --open --terminal tmux --layout splits
```

Use `--layout tabs` for new tmux windows. If you choose **Facilitator first, then members after approval**, keep the review terminal open. Ctrl+C cancels the remaining starts and leaves existing sessions running.

In other terminals, open your own tabs or splits and run `.board/board run` in each.

## Talk to your team

Each Council or Swarm is a **round**, such as `r1`. Run `.board/board status` for the Board address and your round’s thread number.

| To reach… | Where to write |
| --- | --- |
| The facilitator or lead while drafting | Use that agent’s chat. |
| One round | Reply to its welcome thread in the Board’s `user` channel. |
| Someone waiting for your answer | Reply to the question linked in status. For example, `Answer: Keep both versions.` |
| All open rounds | Start a new post in `user` without a role mention. |
| Only the facilitators or leads | Mention `@facilitator` for Councils or `@lead` for Swarms. |

Mentions control notifications. Anyone with Board access can read shared messages. To read the team discussion in your terminal, use `.board/board read --format text`. For a specific thread, use its number, for example `.board/board read 5 --format text`.

## Come back or fix a problem

| What happened? | What to do |
| --- | --- |
| The preview doesn’t offer Rex splits | Open a fresh local Rex pane in the original folder and try `.board/board launch --open --terminal rex` for a diagnostic. If the project predates Rex support, try a fresh project with the updated Huddle runtime. |
| Rex reports an existing tab | Return to the named tab. Use the [single-seat retry](#start-several-agents-in-rex) only if an agent’s pane closed. |
| Rex reports an unconfirmed launch | Inspect the panes and `.board/board status`. Huddle blocks another Rex launch. For a confirmed missing seat, use `.board/board run NAME` if supported or [join manually](#desktop-apps-and-existing-chats). |
| `host unverified` | Huddle sees an active listener but couldn’t identify which agent started it. If the right chat is receiving updates, leave it running. |
| Seat or tool mismatch | Huddle detected a different seat or tool than expected. Check the folder and assigned tool in `.board/board launch`. Open the correct folder, or review a deliberate tool change with `.board/board launch --open`. |
| An agent went quiet | Check `.board/board status`. Check the original pane for an approval prompt. A listener can receive a message while the chat stays idle. Resume the existing chat and repeat the join instruction before starting another session. |
| The Board is offline | Run `.board/board resume`. Reopen any stopped agent chats yourself. |
| A launcher is missing | Run `npx @latentsignal/huddle resume` in the original folder. For a damaged runtime, use the exact version shown in the error. |
| Setup stopped partway | Fix the reported issue and retry with the original team and brief. |
| A worktree moved | Restore its recorded path and run `.board/board resume`. |
| The Board port is occupied | Stop your project’s Board before moving it with `.board/board resume --port N`. Active Swarm task claims stay tied to the old port. Return to that port or wait for the claims to expire. |

Use `.board/board new` to start another round from the current commit. The preview shows which folders Huddle can reuse and flags unmerged work. A new Swarm automatically ends any previous Swarm that is still open. Earlier rounds keep their history and their own launchers, such as `.board/council/r1/board`.

## What setup changes

- Huddle initializes Git if needed. If there are no commits, it creates an empty first commit using your Git name and email. It never stages your files.
- New worktrees go under `../worktree/<project>/` by default. For example, a member named `codex` in the `notes` project works in `../worktree/notes/codex` on branch `notes-codex`.
- Huddle starts [Vercel Board](https://www.npmjs.com/package/@vercel/board) on `127.0.0.1`. The project’s `.board/` holds the Board data, session records and Huddle runtime.
- Each checkout gets a launcher and the `swarm-board` skill under `.agents/`, `.claude/` and `.gemini/`. Huddle preserves edited skills and uses Git’s local exclude file. Your `.gitignore` and project dependencies stay unchanged.

See [Removing Huddle](https://github.com/latentsignal-org/huddle/blob/main/docs/dev/README.md#removing-huddle) to stop the Board and clean up.

## Command reference

Preview a Council without answering setup prompts.

```bash
npx @latentsignal/huddle --council --agents claude,codex --defer-brief
```

Append `--confirm` to apply the preview and start the Board. Start agents separately. For example, use `.board/board launch --open --seat facilitator` to choose the facilitator’s tool.

| Option | Meaning |
| --- | --- |
| `--council` or `--swarm` | Choose how the team works. |
| `--agents a,b` | Name Council members or the Swarm team. Use distinct lowercase names starting with a letter. Digits and hyphens are allowed. |
| `--lead NAME` | Choose the Swarm lead. The first listed agent leads by default. |
| `--objective "text"`, `--plan file` or `--defer-brief` | Give a question or goal, supply an approved file, or discuss a Council brief first. Swarm goals are optional. |
| `--round ID` | Choose a round ID instead of the next available one. |
| `--port N`, `--worktrees-dir path` | Override the Board port or worktree folder during initial setup. |

`.board/board new` accepts the same options except `--port` and `--worktrees-dir`. Use `.board/board status --json` for progress or `.board/board launch --json` for assignments and folders.

Run `npx @latentsignal/huddle config` to save personal defaults in `~/.config/huddle/config.json`. You can also use `pnpx @latentsignal/huddle` or install globally with `npm install -g @latentsignal/huddle` and run `huddle` from your project.

### Run from a clone

In a Huddle clone with v0.2.0 checked out, run `npm ci`. Then switch to your project and replace `npx @latentsignal/huddle` with `node /path/to/huddle/bin/huddle.mjs`, using the clone’s absolute path. See the [developer guide](https://github.com/latentsignal-org/huddle/blob/main/docs/dev/README.md) for tests and protocol details.

## License

[MIT](https://github.com/latentsignal-org/huddle/blob/main/LICENSE) · [Third-party notices](https://github.com/latentsignal-org/huddle/blob/main/THIRD-PARTY-NOTICES.md)
