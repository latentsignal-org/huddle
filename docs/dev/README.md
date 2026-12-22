# Developer guide

Huddle coordinates local Git checkouts through [Vercel Board](https://www.npmjs.com/package/@vercel/board). A **seat** identifies a role in one round. Its checkout, profile and pinned launcher stay together even if the user changes tools. A running CLI, a joined seat, an active listener and a model turn are separate observations.

## From command to change

| Entry | Path through the code |
| --- | --- |
| `huddle`, setup flags and `new` | `bin/huddle.mjs` → `lib/cli.mjs` → `lib/flow.mjs`. Flags, Clack and plain prompts feed the same read-only `plan()` and confirmed `apply()` in `lib/setup.mjs`. |
| `Set up and start … agents in Rex` or `tmux` | `lib/interactive.mjs` → `lib/flow.mjs` → `lib/team-launch.mjs`. Offered only at the interactive preview. |
| Home and configuration | `lib/home.mjs` offers actions from current status. `lib/interactive.mjs` and `lib/team-ui.mjs` handle choices. Only an explicit save in `lib/preferences.mjs` writes personal defaults. |
| `run [seat]`, `launch` | `lib/launch-plan.mjs` builds the read-only team manifest. `lib/run.mjs` owns the current terminal. `lib/review.mjs` reviews selections. `lib/dispatch.mjs` rechecks the assignment, executable, checkout and launch state before a start. |
| `status`, `resume` | `lib/status.mjs` and `lib/activity.mjs` read local and Board state. `lib/resume.mjs` restores runtimes, reconnects the Board and repairs launchers. |
| `.board/board` | The shell wrapper runs `.board/board.mjs` and the staged `bin/session.mjs`. Each round’s pinned launcher calls its own `bin/council.mjs` or `bin/swarm.mjs`. |

### Launch boundaries

`huddle launch --json` emits a versioned manifest with local paths, roles, current assignments, launch arguments or manual instructions and readiness. Treat these paths as local information. Never execute a saved export as authorization. The interactive review must still be running to start members after brief approval. Canceling the review drops outstanding starts. A failed or uncertain start calls for inspection and a deliberate retry for that seat.

`lib/tools.mjs` discovers CLI files separately from registered URL handlers. Its capability table controls standard launches. Claude Code and Pi take the literal join instruction as an argument. Codex also uses `--no-daemon`. Gemini CLI starts without a prompt so a folder trust restart cannot resubmit it. Paste once after trust. Antigravity uses manual steps outside the experimental Rex CLI route. All desktop workflows use manual steps. Verify both the selected folder and an unsent draft before enabling a desktop integration.

The current terminal works without a terminal adapter. `lib/tmux.mjs` supports reviewed windows and splits inside the caller’s tmux session. On macOS, `lib/rex.mjs` takes precedence inside a Rex pane unless manual layout or another terminal is selected. Both adapters use `lib/terminal-child.mjs` to verify the working directory and start the reviewed argument vector. Other terminals use one `run` per tab. Huddle does not manage the lifetime of the agent’s chat or reconnect panes.

### Launching from the setup preview

Inside Rex or tmux, the setup preview can offer one choice that sets up the project and opens the team. The preview names each agent, tool and folder, any manual steps and the cost, so this choice is the review. No flag, preference or saved file can select it, and Cancel stays the default. A saved `manual` layout hides it. tmux is verified before the offer. Rex is only detected from `REX_BLOCK`, and the server is first contacted after setup.

`lib/team-launch.mjs` compares the round and assignments with the approved ones, then uses `executeReview` and `dispatch` with their usual checks. All selected seats start at once, because members may join early and listen during kickoff. If the terminal cannot be verified, nothing starts and the usual start menu follows. An unconfirmed Rex pane stops the remaining launches. When every seat joins by itself, the original terminal switches to the `status --watch` view. Otherwise it keeps the manual steps on screen.

### Native Rex launches

See the [Rex walkthrough](../../README.md#start-several-agents-in-rex) for the user flow. The menu hint reads `REX_BLOCK` without contacting Rex. Only an interactive review, or the approved launch from the setup preview, probes the local server. The adapter uses the CLI in `/Applications/Rex.app` or the absolute executable path in `HUDDLE_REX_BIN`. It drops inherited server and client overrides and passes `--autostart=false` on every call.

| Review context | Adapter behavior |
| --- | --- |
| Inside Rex on macOS | Verify the block and session with `whoami --json`. Create a tab with `window new` in that session. Recheck the caller before each split. |
| Outside Rex with `--terminal rex` | Create a local session with `new`. Print the session and tab for manual selection. Switching the visible app can require [Remote Control](https://www.superlogical.com/rex/docs/automate/agent-skill). |
| Caller or server cannot be verified | Automatic detection offers individual steps. An explicit Rex request reports the error. Neither path silently opens tmux panes. |

Splits target the full block IDs returned by Rex. For four seats, split the first pane to the right, then split each top pane below. Each pane receives `--cwd` and a literal command with `--shell=none`. Huddle never sends keystrokes or reads pane contents. The experimental `agy -i` route is confined to the reviewed Rex launch. The read-only manifest and `run` keep the standard manual route.

After the user confirms, Huddle asks macOS to foreground the bundled app. The server’s active window can differ from the selected tab on screen. Request `session.select` with both full IDs only when there is one connected local Mac app client. If selection is unavailable, show the tab name and the ⌘K session shortcut. Never change Remote Control settings.

The primary checkout’s `.board/<mode>/<round>/_launch/_rex.json` records session and window IDs and labels, plus a block ID per seat. Older records without labels still work. A `pending` entry marks an unconfirmed creation. Unreadable or unconfirmed records block another Rex launch. A live window blocks a second group launch.

For `launch --open --terminal rex --seat NAME`, check the old block is absent from all local sessions and identify a recorded sibling in the original window. Repeat the checks under the round’s Rex lock after review. Split only that sibling and update the replaced ID. If the pane moved or the layout changed during review, stop. A retry uses the usual listener, assignment and duplicate-start checks.

`.board/board status --json` exposes the saved IDs under `rex`. Both `status` and `resume` read this record without querying Rex. After each launch group, the review waits up to ten seconds for fresh Board check-ins. A check-in confirms the seat joined. Check listener health separately with `status`.

## State on disk

Huddle excludes its local files through Git’s `info/exclude`. The primary checkout holds the project records.

```text
.board/
  project.json                    project, Board port, current and historical rounds
  runtime/<version>[-<digest>]/   staged kit and bundled dependencies
  serve.pid, serve.log            project Board process
  council/<round>/                config, phase, approved brief, publication records and releases
  swarm/<round>/                  config, assignments, task blocks and closure records
```

Each participating checkout contains `.board/context.json`, its launcher and `.board/<mode>/<round>/` with a pinned command, prompt and local seat records. Join records track check-in. Delivery records track pending batches and acknowledgments. Launch records describe attempts. An interrupted launch is never automatically replayed.

- `lib/git.mjs` checks the baseline, branch and worktree before setup moves anything. `lib/skills.mjs` preserves edited skill files and refuses conflicting generated paths.
- `lib/runtime.mjs` stages each kit separately. A round keeps the runtime that opened it. Recovery requires an identical kit and moves a damaged copy aside. Older rounds retain their original channels and command semantics.
- `lib/board-server.mjs` verifies the server’s identity. Round calls resolve the loopback address from the current project record, so `resume --port N` can move the service. Use the latest status link after moving ports. Previously posted links can contain the earlier port.

## Channels and delivery

| Channel | Use |
| --- | --- |
| `user` | Reply under a round’s welcome post for that round. A new general post goes to all open rounds using this channel. `@facilitator` and `@lead` target the corresponding roles. Questions have their own threads. |
| `council/<round>/talk`, `council/<round>/log` | Discussion, brief and phase notices in talk. Sealed submission receipts in log. |
| `swarm/<round>/talk`, `swarm/<round>/handoffs` | Discussion and structured handoffs. |
| `swarm/<round>/tasks/<worker>` | Original queue. Reassignment can change the worker without moving the thread. |

`lib/routing.mjs` uses the Board principal, actor, profile, thread root and recorded request to interpret a message. An unknown profile cannot stand in for the user. Leader announcements reach the team. Participant posts notify the leader, named peers and the thread owner. A leader can request one seat’s attention with `post --to SEAT 'request'`. Notification scope does not restrict Board read access.

Use `post --question 'question'` for user input. A user can reply on the Board. The facilitator or lead can relay a chat answer using `reply ID --answer 'text'`. For a retried request, reuse its `--request-id` and content. A reply alone cannot authorize a consequential action.

### Listening from an agent

1. Use the seat’s printed join prompt in its assigned checkout. The pinned `check --seat NAME --tool TOOL` verifies the expected seat and tool. A participant’s real check also tests shared lock access from a linked worktree before recording a join. Setup verification and observers skip this write. Observe with `read` and `status`.
2. Follow the recipe in [the bundled skill](../../skills/swarm-board/SKILL.md). Use one attached `listen` stream, a one-shot `wait`, or `chunk` for bounded waits. A quiet chunk exits 2 and should be rearmed while the round is open. Inspect exit 0 for a batch or closure. Investigate exit 1. Use `catchup` when returning manually.
3. Read each indicated thread with `read ID`. JSON is the default. `read`, `wait` and `catchup` also accept `--format text`. Check prior effects before handling a replay. After handling or durably recording the work, issue `ack BATCH` using the exact returned ID. Reading, posting and sealing never acknowledge a new-format batch.
4. While the round is open, immediately reattach a one-shot listener using the returned `restartCommand` after running `ackCommand`. Verify the listener in `status --json`. If the host cannot return a completion to an idle chat, tell the user to resume that chat. Older launchers without a recipe use their original consuming commands and have no `ack`.

`bin/board-watch.mjs` keeps one read-only SDK feed, with event selection in `lib/feed.mjs` and ownership, checkpoints and replay in `lib/delivery.mjs`. The listener reports a host only when its process has an unambiguous tool marker. Markers are hints and cannot authenticate an agent. A disagreement with the assignment appears as `tool_mismatch` in Council readiness.

Use `status --watch` from the project launcher for a compact progress view. It refreshes the same read-only status data every three seconds, stops on closure or a round change, and never acquires a listener. Ctrl+C stops the view. Use `status --json` separately for a single machine-readable snapshot.

The facilitator watches the local join and delivery records in addition to the Board feed. The next successful poll reconciles missed file events. A `council.ready` or `council.acknowledged` batch uses normal replay and acknowledgment, without advancing the Board cursor or creating a post. Each revised decision has its own receipt check. Always verify current status before advancing.

`working` is a status hint for up to three minutes after a current timed Council phase reaches a member with a paused listener, or while a Swarm worker holds a valid claim. It cannot establish listener readiness. A closed round displays the outcome and stops suggesting listener recovery.

After a one-shot batch, `processing` counts toward readiness and prevents another launch for up to 30 seconds after first emission or acknowledgment. A replay does not renew this grace period. The listener’s `active` field still reports whether it has a live lease. A notification means a batch is available. It cannot prove a model received it, read it or acted on it.

## Round protocol

**Council.** Kickoff is untimed. An explicit decision or approved file can supply the brief at setup. For a deferred brief the facilitator asks for goals, invites revision and waits for explicit approval. Publish only those bytes with `brief FILE` or `brief -`. A retry must use identical bytes. Clarify any ambiguity that could change the recommendation before approval. The facilitator checks joins and listeners before `advance position 'notice'`. An explicit `--allow-missing` records readiness gaps. Sealed submissions are still required.

| Phase | Advisory minutes | Work |
| --- | ---: | --- |
| Position | 5 | Propose an independent answer. |
| Evaluation | 20 | Test the proposals independently. Positions and evaluations open together at review. |
| Review | 10 | Attempt a counterexample for each peer under a third-level heading with the seat name. |
| Rebuttal | 10 | Read released reviews and address objections. |
| Decision | 5 | Review rebuttals and post dissent before acknowledging the decision notice. The facilitator checks `decision.pending` in `status --json` and reads dissent before closing with `advance closed 'outcome'` or `advance closed -` from stdin. For material changes use `revise 'notice'` or `revise -`. Retry with identical text if interrupted. Each member must acknowledge every ID in `decision.ids`. Ordinary posts leave the gate unchanged. |

Members use the [report template](../../templates/report.md) and `seal STAGE FILE.md [DIR]` for the four submission phases. The facilitator uses `advance NEXT 'notice'`. `lib/council.mjs` and `lib/evidence.mjs` verify required submissions and publish complete release sets. The timer never advances a phase automatically.

**Swarm.** The lead runs `assign WORKER [--needs ID] 'brief'`. Workers inspect `tasks --state ready`, `claim ID`, renew via `heartbeat ID 'note'` and work on their assigned branch. Use `block ID 'question' --kind needs_input` or `awaiting_approval` to stop. The lead checks the answer and any required approval before `unblock ID`. Claim again before resuming. Use `handoff FILE` for the commit and checks, then `complete ID`. After reassignment the previous claimant can release the task. A worker who completed first can still attach evidence for that completed claim. Board stores claims by address, so release them before changing ports. To recover a live claim, stop the moved Board and resume on the original port with the same home directory, or wait for expiry and claim again. The lead integrates on its own branch, submits a handoff with both `task_id` and `phase` set to `integration`, then uses `post --outcome 'text'`.

Worker check-in and claim exercise the bundled Board CLI’s private claim directory with a disposable file. An explicit `VB_BIN` manages its own storage. If a claim fails, Huddle reads the task again and reports any matching live lease. It never retries acquisition automatically. Status reports the observed `holder`, expiry in `claim.until`, dependencies in `needs` and unmet dependencies in `waitingFor`. A worker can report a `claimIssue` scoped to one task, epoch, holder and deadline. A missing report does not prove the worker can use its claim.

Each status snapshot records `observedAt`. Use `seats[].state` for guidance on first join, a requested launch, pending batches or reconnection. Use `seats[].listener` for measured listener activity. Check the original chat for approval prompts when progress stalls. Silence alone cannot establish that approval is pending.

### Swarm closure

A lead can publish more than one outcome as feedback arrives. On an explicit request to close the round, the lead runs the pinned `close` command without arguments. It checks every verified queue. Only completed and canceled tasks are settled. Ready, waiting, blocked, failed and claimed tasks prevent closure. A claim that expires returns its task to ready. The command never cancels work or overrides an active claim.

The launcher verifies the lead and worktree and checks the latest `post --outcome` against the round’s saved posting intent. Closure and pinned writes share a round lock. The immutable `ended.json` stores the round, `closedBy`, timestamp, `outcomeId` and Board cursor. Repeating the command returns the recorded result. A later Swarm can still retire a previous open Swarm using the existing `by` field, which names the successor. It leaves an explicit closure intact.

Attached `listen`, `wait` and `chunk` processes observe the marker and exit. Closed rounds retain read access through `status`, `check`, `read` and `tasks`. The project’s Board keeps running and `resume` preserves the closed state. Existing rounds retain the commands of their pinned runtime.

## Removing Huddle

Huddle has no uninstall command for a project. If you just want to pause, stop after step 2. Run `.board/board resume` in the project folder to come back.

1. Close the agent sessions. Run `git worktree list` and check each worktree for uncommitted work. Save any ignored files you need, including session records under `.board/`, before removing a worktree.
2. In the original project folder, inspect the recorded process with `ps -ww -p "$(cat .board/serve.pid)" -o pid=,command=`. Only if the command shows a Board server with `--dir` pointing to this project's `.board/`, stop that process with `kill <verified-pid>`. A saved PID can belong to another process after a restart.
3. Merge or keep the branches you need. For each worktree created by Huddle that you're ready to discard, run `git worktree remove <path>` from the original project folder. Keep any pre-existing worktrees. Use `git branch -d <branch>` only for merged branches you no longer need.
4. In the checkouts you keep, back up any records you want before deleting Huddle's `.board/` directory. Remove only the `skills/swarm-board/` files Huddle created under `.agents/`, `.claude/`, and `.gemini/`. Preserve any custom skills. Use `git rev-parse --git-path info/exclude` to locate Git's exclude file and remove only the entries Huddle added.

## Tests

Use Node.js 22.18.0 or newer, Git with a test identity, Python 3 for pseudo-terminals and pnpm with pnpx alongside Node for delivery.

```bash
npm ci --ignore-scripts
npm run test:quick
npm test
npm run test:delivery
npm pack --dry-run --ignore-scripts
```

Tests create disposable projects and Board servers on loopback. The delivery check packs with npm, serves a temporary local registry, exercises npx, pnpx and global installation, then removes runner caches and tests the staged runtime. The [CI workflow](../../.github/workflows/ci.yml) tests Linux and macOS at the minimum Node version. Each splits the suite into three shards. The Linux shards also check upgrades from v0.1.0, and a separate `package` job covers live task readiness and package delivery.

| When | Run |
| --- | --- |
| Every change | `npm run test:quick`. It covers Git, state, runtime, tools and submission rules without starting a Board. |
| Before a commit | The quick tests and `node --test` with the files for the area you changed. |
| Before a merge | `npm test`. CI runs it on Linux and macOS, with readiness and delivery on Linux. |
| Before a release | CI, which the publish workflow runs first, and the [live Rex smoke test](#live-rex-smoke-test). |
| After listener changes | The six-hour soak test below. |

- Set `HUDDLE_OLD_NODE` to an unsupported Node executable and `HUDDLE_LEGACY_KIT` to a prepared v0.1.0 source tree to exercise compatibility. `HUDDLE_NODE_MIN_BIN` adds the minimum-version delivery run.
- For separate local checks, run `node test/latency.mjs [kit-directory]` for a 20-post sample or `node test/readiness.mjs` for dependencies, restart and claim expiry. The opt-in `node test/soak.mjs` runs for six hours and restarts a disposable Board halfway through.
- Run `node --test test/rex.test.mjs` for native layout and launch checks with a fake Rex executable, disposable pseudo-terminals and local Board check-ins. Rex is unnecessary in CI.
- Test real hosts separately. Record the host version, folder, first and second turn, behavior after idle, disconnect recovery and manual fallback. Desktop checks need cold and warm starts, multiple drafts and a verified send. Use accounts and scratch projects approved for testing.

### Live Rex smoke test

Use an approved scratch project and agent accounts. Real launches may consume credits. Record the Rex and agent versions, any permission prompts and the time from launch to first check-in.

For routine launch and listener checks, use low reasoning effort when supported. Keep the override local to the test process. For example, put temporary executables named `claude`, `agy` and `codex` first on the launcher's `PATH`. Each should invoke the real CLI by absolute path, add the option below and forward the remaining arguments unchanged with `"$@"`. Check `launch --json` for configured executable paths that take precedence over `PATH`, then confirm the effort level in each pane. Keep normal settings for a representative release walkthrough.

| Test CLI | Per-session option |
| --- | --- |
| Claude Code and Antigravity CLI | `--effort low` |
| Codex CLI | `-c 'model_reasoning_effort="low"'` when supported by the [selected model](https://developers.openai.com/codex/config-reference) |

1. Start Huddle inside Rex. Set up a Council with a blank question, a facilitator and three CLI members. Cancel the launch review once. Verify that no new tab appeared.
2. Run `.board/board launch --open` and stage the members. Verify that the facilitator opens alone in the original checkout. Approve the brief and confirm the other three panes appear in their own worktrees.
3. Compare the pane labels with `.board/board status --json`. Follow `.board/board status --watch` from the original tab. Stop the view with Ctrl+C and confirm that all listeners remain attached.
4. Simulate a failed start in one disposable member pane. Confirm a second group launch is blocked. After the failed pane exits, try `launch --open --terminal rex --seat NAME`. Cancel once, then confirm. Check that only the replaced block ID changes. Verify the facilitator receives a readiness notice after the last member joins.
5. Observe a long submission and a decision revision. Check the new acknowledgments, read the outcome and verify that the live view exits with closed seats.
6. In a fresh Swarm, use `.board/board launch --open --terminal rex` from outside Rex. Confirm the session is visible in the app. A running server can create panes with no app window attached. Check the lead’s worktree and a worker’s claim, handoff and completion. For a sandboxed check, verify that the agent asks for the exact command once and respects the answer. Ask the lead to publish the outcome and close the round. Verify the listeners stop and the Board stays available.

## Changing things safely

- **The handoff schema.** A Board schema version can never change, description included. Add `handoff@2` instead of editing `handoff@1`.
- **A bundled dependency.** Change the exact version in `package.json`, run `npm install`, then `npm run notices` and both test commands. Pack with `npm`; no other packer is tested with bundled dependencies.
- **Messages.** An error names what was found and the one thing to do about it, and says "Nothing was changed" when that is true.

## Release

Check the exact candidate on macOS and Linux, including minimum Node, packed installation, listener recovery and first-time Council and Swarm walkthroughs. Inspect the actual tarball and compare its inventory with `package.json`. Ship the README, runtime, skill, schemas, templates, license, notices and bundled dependencies. Keep repository docs, tests and local state outside the package.

1. Merge the intended version in `package.json` and `package-lock.json` into `main`.
2. In GitHub Actions, select [Publish (stage for npm approval)](https://github.com/latentsignal-org/huddle/actions/workflows/publish.yml) and run it on `main`. It runs CI first, then stages the package using GitHub OIDC. No npm token is needed.
3. In **Staged Packages** on npm, check the version and contents. [Approve with 2FA](https://docs.npmjs.com/staged-publishing/) to make the release public, or reject it.
