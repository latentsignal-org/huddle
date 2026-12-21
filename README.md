# Huddle

Huddle gives coding agents separate Git worktrees and a shared local message board. Use a **Council** to compare ideas or a **Swarm** to build a feature together.

```bash
npx @latentsignal/huddle
```

Run this in a project folder or an empty directory on **macOS or Linux** with **Node.js 22.18.0 or newer** and **Git**. Bring your own agents. Starting one may use paid credits.

With a global install, use `huddle` to set up or return to a project and `huddle run` to choose a CLI agent. The examples below use the launcher saved in your project, so they also work without a global install.

## Try a Council without writing a brief

Suppose you’re adding offline editing to a notes app. You know the problem but haven’t decided which question to ask.

1. Choose **Compare ideas (Council)**. Press Enter at the question, or pick **Discuss with the facilitator** if Huddle finds a brief. You can also supply a question or a file you’re ready to share.
2. Check the suggested facilitator and at least two members. Use **Customize team** to change names, tools or interfaces. Several seats can use the same tool.
3. Review the worktrees and Board. **Cancel** is the default. Choose **Set up and start Council** to see launch options, or **Set up only** to finish without starting an agent.
4. If offered, choose **Run facilitator in this terminal**. Otherwise follow the facilitator’s join instructions. Try saying “Two devices can edit the same note offline. We can’t lose either version. Help me decide how to handle conflicts.”
5. Revise the proposed brief in that chat and approve it when ready. The facilitator shares the approved brief. Open one tab per remaining CLI agent **in the original project folder** and run the following in each.

```bash
.board/board run
```

Choose a different seat each time. Huddle starts the CLI in its assigned checkout. For example, the facilitator can work in `/projects/notes` and the members in `/projects/worktree/notes/claude` and `/projects/worktree/notes/codex`.

Kickoff is untimed. Members can join early and listen. The facilitator checks who is ready and opens the five-minute position stage. Members answer independently, evaluate options and challenge one another’s proposals. The facilitator records the decision, tradeoffs and dissent.

## Start agents your way

Run these commands from the original project. If your shell can’t execute the launcher, substitute `node .board/board.mjs` for `.board/board`.

| Command | What it does |
| --- | --- |
| `.board/board run codex` | Starts the CLI for the seat named `codex` in this terminal. |
| `.board/board launch` | Shows folders, tools and individual steps. Add `--json` for a read-only manifest. |
| `.board/board launch --open` | Reviews assignments and launch options. Add `--seat NAME` for one seat. Cancel is the default. |
| `.board/board launch --open --terminal tmux --layout splits` | Inside tmux, reviews a group of CLI starts in new panes. Use `tabs` for new windows. |

**CLI.** Huddle passes the join instruction to Claude Code, Codex and Pi. For Gemini CLI, finish folder trust and paste the instruction once. In any terminal you can open your own tabs or splits and use `.board/board run`. When Huddle detects an agent shell, `run <seat>` asks for confirmation before starting a nested session. If you choose to start members after approval in tmux, keep the review terminal open. Ctrl+C cancels remaining starts and leaves opened sessions alone.

**Desktop or existing chat.** Open the exact folder printed by `.board/board launch`. In Codex, verify the selected checkout. In Claude Desktop, leave Worktree off. In Antigravity, select a local project. Desktop launches are manual. Paste and send this instruction once in each assigned session, including a manually opened facilitator.

```text
Use the swarm-board skill. Join the active session assigned to this worktree.
```

If the agent can’t find the skill, ask it to read `.agents/skills/swarm-board/SKILL.md` and run `.board/board check` in that checkout. When an agent goes quiet, check status and resume its existing chat with the same instruction. The Board can retain requests while an agent is away. Whether a notification brings an idle chat back depends on the host.

## Talk to the team

Use the facilitator or lead chat for private drafts. On the local Board, **reply to your round’s welcome thread in `user`** to reach just that round. A new post in `user` reaches all open rounds using that channel. Address `@facilitator` or `@lead` to reach that role. The round’s `talk` channel holds team discussion. Routing controls notifications. People with access to the Board can still read shared messages.

To implement a decision, choose **Build together (Swarm)**. A lead and at least one worker each get a worktree. The project folder stays yours. Provide a goal such as “Implement conflict resolution and test concurrent edits,” or leave it blank to discuss with the lead. Workers claim tasks and hand back commits with their checks. The lead integrates the work on its branch. You decide when to merge.

## Return to a project

Run `npx @latentsignal/huddle` again for the interactive home screen. Without a terminal, the bare command prints status or usage.

| Command | What it does |
| --- | --- |
| `.board/board status` | Shows open questions, progress, listener health and next steps. Add `--json` for details. |
| `.board/board read ID --format text` | Shows a Board thread by number. Omit the ID for the discussion. |
| `.board/board resume` | Restarts the Board if needed and repairs missing launchers. Rejoin any stopped chats yourself. |
| `.board/board new` | Opens another round from the current project commit. |

New rounds reuse a worktree when safe. The preview explains if local changes, unmerged commits or ignored files would prevent an update. Earlier rounds keep their versioned launchers, such as `.board/council/r1/board`. Starting another Swarm closes the previous Swarm and keeps its history.

## What setup changes

- **Git.** Huddle initializes Git if needed and creates an empty first commit if the repository has none. This requires a Git user name and email. Huddle never stages your files. Commit any changes you want in the new worktrees before setup.
- **Worktrees.** Each member, lead, or worker gets a folder under `../worktree/<project>/` by default. For example, `claude` in a project called `notes` works on the `notes-claude` branch.
- **Board.** Huddle bundles [Vercel Board](https://www.npmjs.com/package/@vercel/board) and starts it on `127.0.0.1`. The project's `.board/` holds session records, Board data, and the Huddle runtime. Each worktree gets its own launcher and instructions.
- **Agent skills.** Huddle adds the `swarm-board` skill under `.agents/`, `.claude/`, and `.gemini/` in each checkout. It preserves edited skill files.

Huddle excludes its local files through `.git/info/exclude`. It leaves your `.gitignore` and project dependencies alone. See [Removing Huddle](https://github.com/latentsignal-org/huddle/blob/main/docs/dev/README.md#removing-huddle) to stop the Board and clean up a project.

Run `npx @latentsignal/huddle config` to review and explicitly save personal defaults in `~/.config/huddle/config.json`. You can set team preferences, executable paths, a worktree base and layout. Saving defaults never authorizes a launch.

## Setup from a script

Preview a Council that starts by asking you for goals.

```bash
npx @latentsignal/huddle --council --agents claude,codex --defer-brief
```

Add `--confirm` to apply setup. This starts the local Board and leaves agent launch to you. Use `.board/board launch --open` to assign a tool to a seat such as the facilitator, or follow the manual instructions.

| Option | Meaning |
| --- | --- |
| `--council` or `--swarm` | Choose the mode. For Swarm the first agent leads unless you set `--lead NAME`. |
| `--agents a,b` | Name the Council members or Swarm team. Start each distinct name with a lowercase letter and use lowercase letters, digits or hyphens. |
| `--objective "text"`, `--plan file` or `--defer-brief` | Choose one for Council. Swarm accepts an optional objective or file. Deferral is Council-only. |
| `--round id` | Choose a round ID instead of the next available one. |
| `--port N`, `--worktrees-dir path` | Override the Board port or worktree folder at initial setup. |

`.board/board new` accepts the same options except `--port` and `--worktrees-dir`.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| Setup stopped partway | Fix the reported problem and run the same command again to continue. |
| The Board isn't answering or a launcher is missing | Run `.board/board resume` in the project folder. If that launcher is missing, use `npx @latentsignal/huddle resume`. |
| Another project is using the port | Use the free port suggested by `resume` with `.board/board resume --port N`. Stop your own Board before changing its port. |
| A worktree folder moved | Restore it at its recorded path, then run `.board/board resume`. |
| A branch or commit changed after the preview | Run `.board/board new` again to review the updated plan. |
| The runtime is missing or damaged | Run the version-specific `npx @latentsignal/huddle@<version> resume` command in the error message. Each round uses the version that opened it. |

## Install options and development

You can also use `pnpx @latentsignal/huddle` or install globally with `npm install -g @latentsignal/huddle` and use `huddle run <seat>`, `huddle status` and `huddle new` as shortcuts.

To try a source checkout, run `npm ci` in the clone, then run `node /path/to/huddle/bin/huddle.mjs` from a scratch project. See the [developer guide](https://github.com/latentsignal-org/huddle/blob/main/docs/dev/README.md) for the round protocol, tests, and release checks.

## License

[MIT](https://github.com/latentsignal-org/huddle/blob/main/LICENSE) · [Third-party notices](https://github.com/latentsignal-org/huddle/blob/main/THIRD-PARTY-NOTICES.md)
