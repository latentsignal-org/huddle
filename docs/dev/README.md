# Developer guide

Huddle prepares a Git project for separate coding-agent sessions. Git holds the code, a local [Vercel Board](https://www.npmjs.com/package/@vercel/board) server holds messages and tasks, and a few files in each checkout tell an agent who it is and what to do. The developer opens the agent sessions. Nothing here starts a model, schedules a model turn or merges work into the primary branch.

## From command to change

```text
huddle (bin/huddle.mjs) ──> lib/cli.mjs ──┬─ no options ──> lib/flow.mjs bare() ──> status, or lib/interactive.mjs
                                          ├─ options ─────> lib/flow.mjs scripted()
                                          ├─ new ─────────> lib/flow.mjs another()
                                          ├─ status ──────> lib/status.mjs
                                          └─ resume ──────> lib/resume.mjs

every way of answering ──> lib/setup.mjs plan()   reads and validates; writes nothing; returns the preview
                      ──> lib/setup.mjs apply()  does what the plan says; each step first looks at what exists
```

`plan()` and `apply()` are the only path to a change. The picker (`lib/ui.mjs`, Clack), the plain prompts (the same file, `readline`) and flags all produce the same answers object. A preview that could not be applied is a bug in `plan()`.

`.board/board` in a checkout reaches the same code without the package:

```text
.board/board (sh) ──> .board/board.mjs ──> <runtime>/bin/session.mjs ──┬─ status, resume, new (primary checkout)
                                                                       └─ <seat>/.board/<mode>/<round>/board.mjs
                                                                             ──> <round's runtime>/bin/council.mjs or swarm.mjs
```

## Modules

| File | Responsibility |
| --- | --- |
| `lib/cli.mjs` | Commands, supported options and help |
| `lib/flow.mjs` | The three entries: bare, scripted, another round |
| `lib/interactive.mjs`, `lib/ui.mjs` | The conversation, and its two presentations |
| `lib/setup.mjs` | `plan()`, `apply()`, the preview and the launch block |
| `lib/project.mjs` | `project.json`, and `locate()`, which classifies the folder a command runs in |
| `lib/names.mjs` | Participant, round and branch name rules |
| `lib/git.mjs` | Worktrees; `worktreeFit()` decides whether a worktree can move to a baseline without losing anything |
| `lib/runtime.mjs` | The copy of the kit inside the project: staging, restoring, the Node version rule |
| `lib/launcher.mjs` | The generated `board.mjs` and `board` |
| `lib/board-server.mjs` | Starting the Board, and deciding whose Board answers on a port |
| `lib/vb.mjs` | Running the bundled Board CLI |
| `lib/round.mjs` | What both modes share: connecting as a seat, waiting, labels for questions and outcomes |
| `lib/council.mjs`, `bin/council.mjs` | Council rounds and their commands |
| `lib/swarm.mjs`, `bin/swarm.mjs` | Swarm rounds and their commands |
| `lib/evidence.mjs` | Reading, digesting and releasing submitted files |
| `bin/board-watch.mjs` | The watcher behind `wait`, `chunk` and `catchup` |
| `lib/status.mjs` | The status view; it only reads |
| `lib/resume.mjs` | Restart: runtimes, port, Board, then every seat's launcher put back and checked |
| `lib/verify.mjs` | Running a seat's own launcher and comparing who answers with what was planned |
| `lib/skills.mjs` | Checking for conflicting files, installing the skill and writing the checkout launcher |

## State on disk

Everything is under `.board/`, which setup adds to `.git/info/exclude`.

```text
<primary>/.board/
  project.json                 id, name, port, state, current round, every round with its runtime
  runtime/<version>/           the kit and its bundled Board; a changed source checkout adds <version>-<digest>
  serve.pid, serve.log         the Board process this project started
  council/<round>/             config.json, phase, brief.md, template.md, timing.json, released/, prompts/
  swarm/<round>/               config.json, brief.md, prompts/, ended.json once a later Swarm has opened
  context.json, board, board.mjs   the primary checkout's own seat (facilitator or observer)

<worktree>/.board/
  context.json                 which round this folder is on
  board, board.mjs             the launcher for that round
  <mode>/<round>/              board, board.mjs (pinned to the round), prompt.md, private/, <seat>.json (watcher positions), _session.json (join record)
```

Setup refuses to adopt conflicting files under `.board/` and leaves hand-edited skill files alone. Once setup finishes, these rules protect each round.

- **A round runs on the kit that opened it.** Its launchers name its runtime directory and are never rewritten. A newer package stages its own directory beside the old one. `project.json` records each round's kit version and digest, and `resume` restores a missing or damaged runtime only from identical files, moving a damaged copy aside as `<dir>.damaged-<time>`. The runtime's marker lists the files it was staged with, so a partly deleted copy is told from a whole one.
- **The Board address is read from `project.json` at call time**, never stored in a round. `resume --port` therefore moves every round.
- **Nothing is sent to a Board that is not this project's.** `boardIsOurs()` accepts the process recorded in `serve.pid` when it serves this project's `.board`, a Board this same process started, or a Board on which one of the project's talk channels holds the welcome post labeled with the project's ID. The command line of the recorded process is read from `/proc` where there is one and from `ps` otherwise; where neither answers, the label is what vouches for the Board.
- **Swarm tasks carry `round=<id>`.** Every Swarm shares the workers' queues, so listings, claims, dependencies and the watcher's ready-task count filter on that label.

## Channels and who hears what

| Mode | Channels |
| --- | --- |
| Council | `council/<round>/talk` for people and stage notices, `council/<round>/log` for receipts |
| Swarm | `work/talk`, `work/handoffs`, and one queue `work/<worker>` per worker |

The watcher is given the session's participants and its leader (facilitator or lead). A post or reply by anyone who is not a participant is the user's. The user and the leader reach every participant; another participant reaches the leader, a seat it mentions and the seat whose thread it answers. A seat's position is saved in `<seat>.json`; status compares positions with message IDs to say "delivered" and never moves them.

Labels carry the rest: `welcome=<round>` and `project=<id>` on the first post, `question=open` from `post --question`, `outcome=<round>` on the closing notice, `phase=<stage>` on stage notices, `sealed=<stage>` with a digest on receipts.

## Round protocol

Huddle writes the instructions for each role into that session's prompt. Run the following commands through `.board/board` in the relevant checkout.

**Council.** The facilitator moves through position, evaluation, review, rebuttal, and decision. Stage budgets are advisory.

1. Members use the round's `template.md` for reports of up to 450 words. They submit with `seal STAGE FILE.md` or add a directory of evidence with `seal STAGE FILE.md DIR`.
2. After everyone submits, the facilitator runs `advance NEXT 'notice'`. Members see positions and evaluations together at review, then reviews at rebuttal. Released files and their digests appear under `.board/council/<round>/released/`.
3. Each review tries a counterexample against every other member's proposal under a `### <name>` heading.
4. The facilitator records the decision, dissent, and what would reopen it. The notice passed to `advance closed 'outcome'` appears in the talk channel.

**Swarm.** The lead assigns work with `assign WORKER 'brief'` and can add `--needs ID` to wait for a prerequisite. Workers use `tasks`, `claim ID`, `heartbeat ID 'note'`, `handoff`, and `complete ID`. Each handoff records the commit and its checks. The lead integrates on its branch and posts the result with `post --outcome 'text'`.

## Removing Huddle

Huddle has no uninstall command for a project. If you just want to pause, stop after step 2. Run `.board/board resume` in the project folder to come back.

1. Close the agent sessions. Run `git worktree list` and check each worktree for uncommitted work. Save any ignored files you need, including session records under `.board/`, before removing a worktree.
2. In the original project folder, inspect the recorded process with `ps -ww -p "$(cat .board/serve.pid)" -o pid=,command=`. Only if the command shows a Board server with `--dir` pointing to this project's `.board/`, stop that process with `kill <verified-pid>`. A saved PID can belong to another process after a restart.
3. Merge or keep the branches you need. For each worktree created by Huddle that you're ready to discard, run `git worktree remove <path>` from the original project folder. Keep any pre-existing worktrees. Use `git branch -d <branch>` only for merged branches you no longer need.
4. In the checkouts you keep, back up any records you want before deleting Huddle's `.board/` directory. Remove only the `skills/swarm-board/` files Huddle created under `.agents/`, `.claude/`, and `.gemini/`. Preserve any custom skills. Use `git rev-parse --git-path info/exclude` to locate Git's exclude file and remove only the entries Huddle added.

## Tests

Run `npm ci` with Node.js 22.18.0 or newer. Use a Git identity for the test commits and install Python 3 for the terminal test. The delivery check also needs `pnpm` and `pnpx` in the same directory as the Node executable.

```bash
npm test                 # about a minute; every test that sets a project up uses a real Board on a free port
npm run test:delivery    # pack, publish to a local registry, install by name with npx, pnpx and npm -g
```

| File | Covers |
| --- | --- |
| `test/setup.test.mjs` | Scripted setup across starting points, refusals, interruption, a Council played to closed |
| `test/interactive.test.mjs` | Both presentations in-process, and one run in a real pseudo-terminal (`test/pty-run.py`) |
| `test/talk.test.mjs` | Who is woken by what, questions, delivery in status, timing, outcome; both modes |
| `test/return.test.mjs` | Restart, a port taken by another project, another round, kit versions, a missing runtime |
| `test/launcher.test.mjs` | Swarm commands through both launcher forms and Node selection |
| `test/protect.test.mjs` | Setup refusals and protection of existing files |
| `test/rounds.test.mjs` | Keeping tasks and discussions within their Swarm round |
| `test/git.test.mjs`, `test/council.test.mjs`, `test/submissions.test.mjs`, `test/board-watch.test.mjs` | Worktree fit, sealed submissions, report rules and releases, the watcher |
| `test/runtime.test.mjs` | The package allowlist, notices and runtime staging |

Two optional inputs widen the run. `HUDDLE_OLD_NODE=/path/to/node18` checks the message an unsupported Node gets. `--node-min-bin <dir>` (or `HUDDLE_NODE_MIN_BIN`) adds a delivery run on the minimum Node, 22.18.0.

Tests never touch this checkout's own `.board/`. To try a change by hand, run `node /path/to/bin/huddle.mjs` in a scratch folder.

The [CI workflow](../../.github/workflows/ci.yml) runs both commands on Linux at the minimum Node version. It uses a container with Node under `/usr/local/bin` so tests can simulate an environment without Node or npm on the system path.

## Changing things safely

- **The handoff schema.** A Board schema version can never change, description included. Add `handoff@2` instead of editing `handoff@1`.
- **A bundled dependency.** Change the exact version in `package.json`, run `npm install`, then `npm run notices` and both test commands. Pack with `npm`; no other packer is tested with bundled dependencies.
- **Messages.** An error names what was found and the one thing to do about it, and says "Nothing was changed" when that is true.

## Release

The package is `@latentsignal/huddle` with one executable, `huddle`. Before publishing, run both test commands on macOS and Linux, including a delivery run on Node 22.18.0. The delivery test checks the tarball against the `files` list in `package.json`. Review `npm pack --dry-run` for anything that should stay private.

The first release is manual. Once the package exists, configure a [trusted publisher](https://docs.npmjs.com/trusted-publishers/) on npm just before the first automated release. Select GitHub Actions, owner `latentsignal-org`, repository `huddle`, workflow filename `publish.yml`, and leave the environment blank. Allow staging only. Leave direct publishing and dist-tag management disabled. Complete the first release through this workflow within 48 hours of adding the publisher.

1. Merge the intended version in `package.json` and `package-lock.json` into `main`.
2. In GitHub Actions, select [Publish (stage for npm approval)](https://github.com/latentsignal-org/huddle/actions/workflows/publish.yml) and run it on `main`. It runs CI first, then stages the package using GitHub OIDC. No npm token is needed.
3. In **Staged Packages** on npm, check the version and contents. [Approve with 2FA](https://docs.npmjs.com/staged-publishing/) to make the release public, or reject it.
