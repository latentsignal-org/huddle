# AGENTS.md

Huddle (`@latentsignal/huddle`) is a Node CLI that coordinates several coding agents on one project. It gives each agent (a **seat**) its own Git worktree and a shared local message board, run by the bundled `@vercel/board`. A **round** is either a **Council** (a facilitator plus members who submit sealed answers in phases and reach a decision) or a **Swarm** (a lead who assigns tasks to workers and integrates their branches).

[docs/dev/README.md](docs/dev/README.md) is the authoritative developer guide: the round protocol, listener delivery, launch boundaries, Rex, state on disk and release steps. Read the relevant section before changing any of those, and update it with the change.

## Commands

Plain ES modules (`.mjs`) on Node 22.18.0 or newer. There is no build, lint or typecheck step.

```bash
npm ci --ignore-scripts                                        # install
npm test                                                       # all test/*.test.mjs
node --test test/routing.test.mjs                              # one file
node --test --test-name-pattern='terminal links' test/text.test.mjs   # one case
node test/readiness.mjs                                        # live task readiness, restart, claim expiry (CI runs it on Linux)
npm run test:delivery                                          # packed install via npx, pnpx and global; needs pnpm
npm run test:delivery -- --only npx                            # one delivery environment (--keep retains the work directory)
npm pack --dry-run --ignore-scripts                            # check tarball contents
node bin/huddle.mjs --help                                     # run the CLI from the clone
```

- Many tests create disposable projects, start real Board servers on loopback and run real launchers, so even a small file can take several seconds. They need a Git identity. Pseudo-terminal tests need Python 3, and the live tmux test needs `tmux`.
- `HUDDLE_LEGACY_KIT` (a prepared v0.1.0 source tree) and `HUDDLE_OLD_NODE` (an unsupported Node executable) enable compatibility tests that are otherwise skipped. CI shows how to prepare the v0.1.0 kit.
- CI runs on the minimum Node version. Avoid APIs added after 22.18.0.
- `test/soak.mjs` runs for six hours. It is opt-in.
- Running `node <clone>/bin/huddle.mjs` for setup writes to the current folder's project. Try changes in a scratch project.

## Architecture

### Two ways in

1. **The package command.** `bin/huddle.mjs` → `lib/cli.mjs` → `lib/flow.mjs`. Flags, the Clack picker and plain prompts all produce the same answers and go through the same two steps in `lib/setup.mjs`: `plan()` only reads and returns a preview, and `apply()` makes the confirmed changes.
2. **The checkout command.** Setup generates `.board/board` (a shell wrapper) and `.board/board.mjs` in each checkout (`lib/launcher.mjs`). They run `bin/session.mjs`, which handles project-wide commands (`status`, `resume`, `new`, `run`, `launch`) and forwards everything else to the round's own **pinned launcher**, `.board/<mode>/<round>/board`. That runs `bin/council.mjs` or `bin/swarm.mjs`. Both use `bin/board-watch.mjs` for the listening commands.

### Staged runtimes

Launchers never run from the npm package, because a package-manager cache can disappear. `lib/runtime.mjs` copies the kit and its `node_modules` into the project at `.board/runtime/<version>[-<digest>]/`. A round stays on the runtime that opened it, even after an upgrade. This has consequences:

- Editing the clone does not affect rounds that are already open. A changed clone is staged under a new digest for the next round.
- Code that reads project or round records must still handle records written by older versions. `cfg.layout === 2` marks the current round format, and rounds without it keep their original channels and command semantics.
- The `files` list in `package.json` defines both the published tarball and the staged kit. A new runtime file outside those directories will be missing from projects.

### Shared building blocks

- `lib/project.mjs`: `locate()` classifies the starting folder (`repo`, `partial`, `initialized`, `seat`, ...). `.board/project.json` in the primary checkout holds the project record, including the Board's port. Rounds look the address up there, so `resume --port` can move the server.
- `lib/round.mjs`: `verifyCheckout()` and `connect()` prove the checkout, branch, Board server and profile before a seat acts.
- `lib/state.mjs`: `locked()` is a cross-process lock whose callback must be synchronous. `operation()` saves an idempotency key before a Board write so a retry can't post twice. `readRecord()` treats a missing file as empty but throws on a corrupt one. `readJson()` in `project.mjs` returns null for both.
- `lib/feed.mjs`, `lib/routing.mjs` and `lib/delivery.mjs`: one listener lease per seat, notification scope, and a durable inbox. A batch stays pending until an explicit `ack`.
- `lib/dispatch.mjs`: the only path from a reviewed launch to starting an agent process. It rechecks the plan after review and never replays an interrupted launch. `lib/tmux.mjs` and `lib/rex.mjs` are adapters that plug into it.
- `lib/tools.mjs`: which agent CLIs and desktop apps exist, and which launch routes are verified for each.
- `lib/vb.mjs`: runs the bundled Board CLI. `VB_BIN` overrides it.

## Constraints to preserve

- **Old Node must be able to parse the entry points.** `bin/huddle.mjs` and the source generated by `entrySource()` in `lib/launcher.mjs` use old syntax (`var`, no `??` or `?.`) so an unsupported Node prints a clear version message.
- **The Board version is pinned exactly.** `lib/identity.mjs` and `lib/access.mjs` mirror unexported Board behavior, and `lib/vb.mjs` checks for the version by number. Review all three when upgrading.
- **Changing a bundled dependency:** set the exact version in `package.json`, run `npm install`, then `npm run notices` and both test commands. Pack only with `npm`.
- **A published Board schema can never change**, description included. Add `handoff@2` instead of editing `handoff@1`.
- **Launch routes are not configurable.** No environment variable, project file or preference may enable an unverified route or turn a preview into a launch. Tests inject dependencies or patch a disposable copy of the kit instead.
- `test/launch-fixture.mjs` patches that copy by text: it replaces `start = 4100` in `lib/board-server.mjs` and appends overrides for `verified.cli` and `urlHandlers` to `lib/tools.mjs`. Keep them in step if you rename any of these.
- **Error messages** name what was found and the one thing to do about it, and say "Nothing was changed" when that is true.
- **The agent skill's source is `skills/swarm-board/`.** Copies under `.agents/`, `.claude/` and `.gemini/` are installed by setup, excluded from Git and can lag behind the source. Don't edit those.
- If this clone has its own `.board/`, it is live Huddle state (Git-ignored), not test output. Don't delete or reset it.
