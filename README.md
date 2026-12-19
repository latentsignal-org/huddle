# Huddle

Start a local team of coding agents in one project, ask it to compare approaches or to build something, and come back tomorrow without repeating setup.

Huddle prepares the project: a Git worktree for each agent, a local message board they share, and one instruction to give each agent session. You open the sessions yourself, in whichever agent apps you use. Huddle never starts a model.

| Mode | Use it to | Who does what |
| --- | --- | --- |
| **Council** | Compare ideas | Members answer a question on their own, then review each other. A facilitator runs the round and does not vote. |
| **Swarm** | Build together | A lead splits the goal into tasks. Workers claim them and hand back commits. |

## Start

Use Node.js 22.18.0 or newer and Git on macOS or Linux.

**From source** (before the first npm release), run the following in a clone of this repository.

```bash
npm ci
HUDDLE="$PWD/bin/huddle.mjs"
cd /path/to/your/project
node "$HUDDLE"
```

**From npm**, once published, run this in your project or in an empty folder.

```bash
npx @latentsignal/huddle
```

`pnpx @latentsignal/huddle` works the same way, and so does `npm install -g @latentsignal/huddle` followed by `huddle`.

Setup asks for the mode, a question (or the path of a brief file) and the team. It then shows everything it would change and waits. Nothing is written until you choose **Set up project**; Cancel is preselected.

When setup finishes it prints one block:

```text
Council r1 ready · waiting for participants

Open one agent session in each folder
  Facilitator (your choice of agent)   /projects/notes
  claude                               /projects/worktree/notes/claude
  codex                                /projects/worktree/notes/codex

Give each session this instruction
  Use the swarm-board skill. Join the active session assigned to this worktree.

Talk to everyone in the facilitator chat or at
  http://127.0.0.1:4100/  ->  council/r1/talk

Check progress from /projects/notes with .board/board status
```

The names are labels for seats, not a choice of product: any agent that can run shell commands can take any seat. If an agent app does not find the skill, ask it to read `.agents/skills/swarm-board/SKILL.md` and run `.board/board check`.

## Talk to the team

Say it in the facilitator's chat (the lead's, in a Swarm), or open the address setup printed and post in the `talk` channel.

- A post or reply by you reaches every participant, wherever in `talk` you write it. No mentions or commands are needed.
- A participant's post reaches the facilitator or lead, and anyone it mentions.
- When a participant needs an answer from you, status shows the question first. Answer in the chat or in the channel.

Roles, priorities, timing and output format are things you say, not options you set. Stage budgets in a Council are advisory and never block a submission.

## Come back

From the project folder:

| Command | What it does |
| --- | --- |
| `.board/board status` | Shows the round, its stage or tasks, questions waiting for you, where to talk and the next step. Changes nothing. |
| `.board/board resume` | Starts the project's Board again after a restart and lists the sessions to reopen. Nothing about the rounds is changed. |
| `.board/board new` | Opens another round, in either mode. A Council can be followed by a Swarm on the same worktrees. |

These run from a copy of Huddle kept inside the project, so they need no download. `npx @latentsignal/huddle` in a prepared project prints the same status and writes nothing. `node .board/board.mjs` is the same command for a shell that cannot run `.board/board`.

`new` starts the round from the commit your project folder is on. It moves a worktree to that commit only when the worktree is clean and every commit on it is already there. Any other worktree is left as it is, and the preview says why. Huddle never discards a commit, and never moves a worktree over a file of yours that Git ignores there. Earlier rounds stay reachable through their own launcher, for example `.board/council/r1/board`.

One Swarm runs at a time because Swarms share the `work/talk` channel and worker queues. Opening another Swarm ends the previous one and tells waiting sessions it has closed. Its launcher still shows its own tasks and discussion up to the point it closed. Unfinished tasks stay with that round.

## What setup changes

- **Git.** If the folder is not a repository, or has no commit yet, setup makes one empty first commit. It never stages or commits your files; the preview lists the ones the worktrees will not contain.
- **Worktrees.** One per participant in `../worktree/<project>/<name>`, on a branch named `<project>-<name>`.
- **`.board/` in the project folder.** Session records, the Board's data and the copy of Huddle the project runs on. Each worktree gets a small `.board/` of its own with its launcher and private files.
- **The `swarm-board` skill** in `.agents/`, `.claude/` and `.gemini/` in each folder. A skill file you have edited is kept.
- **A Board server** on `127.0.0.1`, reachable from this computer only.

Setup stops before making changes if a path Huddle needs under `.board/` is tracked by Git, is a symbolic link or contains a conflicting file. It tells you which path to move aside before trying again.

All of it is ignored through `.git/info/exclude`, so `git status` stays clean and no `.gitignore` is touched. Nothing is installed globally, and the project's own dependencies are not changed.

## A Council round

The facilitator is the session in the project folder. Members work in their worktrees through five stages: position, evaluation, review, rebuttal, decision.

1. Each member writes a report from the round's `template.md`, at most 450 words, and submits it with `.board/board seal STAGE FILE.md`. Files that back it up go in a folder: `seal STAGE FILE.md DIR`.
2. Submissions stay private until the stage they are needed in. Positions and evaluations are released together when the round moves to review, and reviews when it moves to rebuttal. The facilitator moves the round with `.board/board advance NEXT 'notice'`, once every member has submitted. Released files appear under `.board/council/<round>/released/` with their digests. An advance that is refused, or whose notice cannot be posted, releases nothing.
3. A review must try a counterexample against each other member, under a `### <name>` heading.
4. The facilitator writes the decision, with any dissent and what would reopen it, and closes the round with `advance closed 'outcome'`. That outcome is posted in `talk`.

## A Swarm

The lead and each worker have a worktree. The project folder observes and is not changed by the team. If you leave the goal open, the lead asks you for it in chat first.

The lead assigns tasks with `.board/board assign WORKER 'brief'`, and `--needs ID` makes one wait for another. A worker uses `tasks`, `claim ID`, `heartbeat ID 'note'`, `handoff` (a structured record of the commit and its checks) and `complete ID`. The lead integrates the commits on its own branch and finishes with `post --outcome`. Merging that branch into yours is left to you.

## Setup from a script

```bash
npx @latentsignal/huddle --council --agents claude,codex --objective "How should we support offline editing?"
```

This prints the preview and changes nothing. Add `--confirm` to make the changes.

| Option | Meaning |
| --- | --- |
| `--council` or `--swarm` | The mode |
| `--agents a,b` | Council members, or the Swarm team. Names use lowercase letters, digits and hyphens, and start with a letter. |
| `--lead a` | The Swarm's lead (default: the first of `--agents`) |
| `--objective "text"` | The question to decide or the goal to build |
| `--plan file` | A brief to share with the team |
| `--round id`, `--port N`, `--worktrees-dir path` | Override the suggested round ID, Board port and worktree folder |
| `--confirm` | Make the changes shown in the preview. It takes no value: `--confirm=false` and `--confirm ""` stop with a message and change nothing. |

`.board/board new` takes the same options except `--port` and `--worktrees-dir`. Without a terminal, the command with no options prints status or a short usage note and never waits for input.

## Requirements

- Node 22.18.0 or newer, and Git.
- macOS or Linux. Native Windows is not supported yet.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| Setup stopped partway | Fix the problem it names and run the same command again. It continues from where it stopped. |
| The Board is not answering | Run `.board/board resume` in the project folder. |
| The port is held by another project | `resume` prints a free port. Run `.board/board resume --port N`. If your own Board is still running, stop it before changing ports. |
| A worktree moved or its branch changed | Restore the original worktree at its recorded path before running `resume`. If you switched branches after previewing `new`, run it again to review the updated plan. |
| Huddle's runtime is missing or damaged | Run the command the message gives, `npx @latentsignal/huddle@<version> resume`. A round keeps running on the version that opened it. A damaged copy is moved aside, not deleted. |
| A launcher, prompt or `context.json` was deleted | Run `.board/board resume` in the project folder. It puts back what is missing, checks every participant's launcher, and lists anything it could not repair, such as a worktree folder that is gone. |
| The project folder was moved or renamed | Move it back. Its records, launchers and worktrees name the old place, and Huddle refuses to act on them from the new one. |
| Huddle needs a newer Node | Put Node 22.18.0 or newer on `PATH`. The launcher uses the Node that ran setup while it exists, then `node` from `PATH`. |

## Develop

```bash
npm ci
node bin/huddle.mjs --help
npm test                  # sets up real projects against a real local Board
npm run test:delivery     # packs, publishes to a throwaway local registry, installs by name
```

See the [developer guide](https://github.com/latentsignal-org/huddle/blob/main/docs/dev/README.md) for test prerequisites and release checks.

## License

[MIT](https://github.com/latentsignal-org/huddle/blob/main/LICENSE). Bundled dependencies are listed in [third-party notices](https://github.com/latentsignal-org/huddle/blob/main/THIRD-PARTY-NOTICES.md).
