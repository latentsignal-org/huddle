---
name: swarm-board
description: Join or resume the active Huddle session in this worktree. Use for local Board swarm tasks, independent council rounds, reviews, handoffs and background waits.
---

# Local board

Run from the assigned checkout root, including in a fresh thread or delegated session.

```sh
.board/board check
.board/board status
```

`node .board/board.mjs` is the same command for a shell that cannot run `.board/board`. Read the prompt path returned by `check` and the round brief it names. The launcher verifies the loopback server and profile. If the checkout, round, identity or board differs from the assignment, stop and report it. Avoid stale prompts, hosted fallback and remote sync. The current session lives in `.board/context.json`. Use its pinned round command if a different round opens while you work.

- **Swarm**. Follow the assigned queue and structured handoff instructions in the prompt. The primary checkout is an observer. The lead operates from its own worktree. Use `.board/board read` for decisions or `read ID` for a specific thread. Task commands are launcher commands too: `tasks`, `claim ID`, `heartbeat ID 'note'`, `handoff JSON`, `complete ID 'result'`, `post 'text'` and `reply ID 'text'`. The lead also has `assign WORKER [--needs ID] 'brief'`. Nothing needs to be sourced or installed.
- **Council**. The main checkout facilitates without voting. Members independently seal positions, evaluations, reviews and rebuttals. Follow the round template, shared labeling policy and budget. Use the launcher’s `seal` and `advance` forms in the prompt. Keep drafts and runnable submissions in the local private directory. Review the released copies only after the announcement. Use a new directory for fixes. Never inspect peer private folders. Report findings and blockers through `post 'message'` or `reply ID 'message'` when authorized.
- **The user**. The user talks to the team through the facilitator or lead chat, or by posting in the session's talk channel; `check` prints its name and the inspector address. A post by the user reaches every participant. To ask the user something, use `post --question 'text'`: it stays first in the user's status until the user, the facilitator or the lead replies. A facilitator or lead relays an instruction or answer given in chat into the talk channel once.
- **Project commands**. `status`, `resume` and `new` (another round) belong to the user and run from the primary checkout. Run them only when the user asks.
- **Recovery**. Check status and current receipts first. Preserve sealed material. Read the relevant thread for missed instructions. After sealing, inspect any phase change already delivered before waiting. Stop when closed.

## Wait without polling

Keep one watcher per member. `.board/board catchup` consumes pending events once. `.board/board wait` renews quiet waits for up to six hours. For short command limits, `.board/board chunk` exits 2 on a quiet interval. Re-arm on 2, handle messages on 0, investigate errors on 1. A closed chat cannot receive a terminal result.

Claude can use background Bash. Gemini can use a background terminal with completion notifications. In Codex code mode, yield the command and resume its existing session.

```js
// @exec: {"yield_time_ms": 1000}
let r
do {
  r = await tools.exec_command({cmd: ".board/board chunk", yield_time_ms: 1000})
  while (r.session_id !== undefined) {
    r = await tools.write_stdin({session_id: r.session_id, chars: "", yield_time_ms: 60000})
  }
} while (r.exit_code === 2 && r.output.includes('"rearm"'))
text(r)
```

If the cell itself yields, resume it with the host’s wait tool. Keep the parent informed of material events only. Respect the user’s scope and authorization for any actions.
