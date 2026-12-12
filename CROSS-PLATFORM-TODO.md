# Cross-platform TODO

Use this file to hand off work between people and agents developing Agent Terminal Hub (ATH) on different platforms. Keep the rules; remove completed entries under **Pending**. Git history is the record of finished work.

## Which side you are on

Identify the **host** running ATH with `node -p process.platform`: `darwin` is macOS, `linux` includes WSL, and `win32` is native Windows. Record the **target** shell separately. A Mac running a PowerShell command over SSH is still a Mac host.

- **Today:** macOS and Linux use tmux. Windows users can host ATH in WSL. ATH already supports Windows 10 and 11 as SSH targets; see [Design notes](DESIGN.md#windows-hosts-get-their-own-protocol).
- **First native milestone:** On Windows 11 without WSL or tmux, start a local PowerShell session, disconnect the agent, attach as a person, then reconnect from a fresh client and collect the original command's result. Verify Windows 10 separately before claiming support.
- **Keep one product:** Host-specific code owns the terminal. The shell dialect owns command framing. Shared core and CLI own decisions, state, validation and side effects. MCP and VS Code expose the same operations; neither should invent a second definition of success, idle or waiting for input.

## When you make a change: log it

Add a handoff when behaviour changes on one host and another still needs a port or native verification. Examples include session ownership, command results, prompt handling, installers, editor actions and changes to CLI or MCP contracts. Skip refactors, edits to this file and platform-only changes with no counterpart.

1. Append one entry per independently verifiable change, using the template below. Give it a unique, stable ID. For multiple destinations, use separate entries if they can ship independently.
2. Include the entry in the **same commit** as the source change. If only testing remains, say so. If the behaviour predates this queue, name the baseline revision instead.
3. Keep this public: use placeholders, synthetic fixtures and repo-relative paths. Keep machine inventories, credentials and client-specific routing out of the repo.

## When an entry targets your side: port it, then delete it

1. After syncing, check **Pending**. Flag relevant entries and dependencies before starting work. A handoff is not permission to change a live machine or interrupt a session.
2. Run `git log --reverse -S '<entry-id>' -p -- CROSS-PLATFORM-TODO.md` to find the introducing commit, then `git show <commit>` for its full diff. For the initial backlog below, inspect the listed files at baseline `d49a659` and compare them with the current tree.
3. Port the behaviour, not the implementation. Reuse shared logic. If the other side already has the change, verify it rather than duplicating it.
4. Test on the named host. Record the OS, shell, commands and results in the port commit. A Windows SSH test does **not** count as a native Windows host test. Use isolated sessions and disposable data.
5. Delete the **whole entry** in the commit that verifies the port. If it does not apply, explain why in the removal commit. Do not log a reverse handoff unless the port uncovered new work for the source side.
6. If blocked, leave the entry and add a **Blocked** line naming the missing prerequisite or evidence. Never convert a skipped check into a pass.

### Entry template

```markdown
### YYYY-MM-DD-short-slug · source host → destination host
- **Change:** What users must be able to do and why.
- **Source files:** Existing implementation, tests or baseline revision.
- **Likely targets:** Counterpart files or components, not a required design.
- **Migration:** What existing installations and live sessions need, or none.
- **Verify:** Reproducible checks and expected outcomes on the destination.
- **Blocked:** Optional; remove when the prerequisite is met.
```

## Pending

These initial entries describe proposed work, not shipped native support. Start with the backend boundary and a persistent local session. Prove the first milestone before expanding to remote hosts and distribution.

### 2026-12-12-terminal-backend · macOS/Linux → Windows
- **Change:** Separate terminal ownership from shell dialect selection. Cover creation, enumeration, metadata, input, output, resize, attach and termination. Keep the tmux implementation working while introducing the Windows backend.
- **Source files:** `packages/core/src/tmux.ts`, `session.ts`, `run.ts`, `dialect.ts` and `completion-store.ts` in the same directory.
- **Likely targets:** A backend contract in `packages/core/src/`, the existing tmux adapter and a native Windows adapter. Keep backend selection independent of the SSH target's OS.
- **Migration:** Preserve existing tmux socket names, session metadata, live sessions and log offsets. Do not silently fall back to another host or shell.
- **Verify:** Run `npm run build` and `bash scripts/verify.sh --local` on macOS. Exercise the tmux path on Linux. On Windows, prove a local call selects the native backend without starting tmux or WSL.

### 2026-12-12-persistent-terminal · macOS/Linux → Windows
- **Change:** Give a per-user process ownership of a ConPTY session independently of the CLI, MCP server and editor. Serialize concurrent dispatches. Distinguish client disconnect, shell exit and loss of the owner process.
- **Source files:** `packages/core/src/session.ts`, `packages/core/src/lock.ts`, `packages/core/src/paths.ts`, `packages/cli/src/index.ts`.
- **Likely targets:** Windows terminal broker, user-restricted local transport and CLI session lifecycle commands.
- **Migration:** Keep Windows and WSL state separate. Never adopt an unrelated process or reuse a dead session's identity. Do not require administrator privileges for ordinary sessions.
- **Verify:** Set an environment variable and working directory, start a job, close all clients and reconnect from another process. Confirm the same shell and job survive. Race two dispatches, test pin/unpin/kill, then stop the broker and verify the lost session is not reported as idle.

### 2026-12-12-powershell-results · macOS/Linux → Windows
- **Change:** Run local PowerShell commands with the same handle, output, exit status, offset and truncation semantics as other hosts. Reuse the Windows SSH protocol where measurement shows it works locally.
- **Source files:** `packages/core/src/powershell.ts`, `packages/core/src/conscreen.ts`, `packages/core/src/run.ts`, `scripts/conpty-probe.js`.
- **Likely targets:** Local PowerShell bootstrap, ConPTY stream capture and native fixtures under `scripts/`.
- **Migration:** Keep existing SSH framing and the CLI/MCP result fields compatible. A lost frame or uncertain capture must be explicit, not a successful empty result.
- **Verify:** On Windows PowerShell 5.1 and PowerShell 7, cover silence, nonzero exits, multiline input, Unicode, wrapping, resize and large output. Collect a completed `start` job from a fresh process using its original handle and confirm offsets neither skip nor duplicate output.

### 2026-12-12-shared-attach · macOS/Linux → Windows
- **Change:** Let a person join the agent's actual terminal from `ath attach` or VS Code, type, interrupt, resize and detach without creating a second shell or ending the job.
- **Source files:** `packages/cli/src/index.ts`, `packages/cli/src/keys.ts`, `packages/vscode/src/terminal.ts`, `packages/vscode/src/notify.ts`.
- **Likely targets:** Native attach client, broker input and resize handling, and editor launch arguments supplied by the shared host implementation.
- **Migration:** Preserve the existing tmux attach path and its settings on macOS/Linux. Windows must not require a tmux executable setting.
- **Verify:** Attach during a running command, resize the window, answer a harmless prompt, detach and collect the result from MCP. Repeat with Ctrl+C. Inspect narrow and wide editor windows, keyboard focus and recovery after the session closes.

### 2026-12-12-human-handoff · macOS/Linux → Windows
- **Change:** Preserve prompt detection, exact-handle completion and privacy. A client may own delivery, but the hub must never infer that a person authorized an action from a timeout, a vanished prompt or a process exit.
- **Source files:** `packages/core/src/requests.ts`, `packages/core/src/completion.ts`, `packages/core/src/completion-store.ts`, `scripts/claude-handoff.cjs`, `scripts/completioncheck.js`.
- **Likely targets:** Native session identity, restricted state files, prompt observation and client-neutral completion tests. Keep credential entry out of MCP; distinguish console prompts from desktop elevation dialogs.
- **Migration:** Preserve completion protocol v1 and its retention rules. Keep `ATH_HANDOFF_OWNER=external` scoped to clients that already deliver results, never a global default.
- **Verify:** Use a synthetic no-echo prompt. Test delayed input, interruption, client restart, foreground collection racing a watcher, and session-name reuse. Verify one delivery per owner, no sensitive data in metadata, and distinct timeout, expired and unknown outcomes.

### 2026-12-12-native-ssh · macOS/Linux → Windows
- **Change:** Support SSH from the native Windows host to both POSIX and Windows targets. Preserve the rule that a dropped connection never sends remote work into a local shell.
- **Source files:** `packages/core/src/ssh.ts`, `packages/core/src/dialect.ts`, `packages/core/src/posix.ts`, `packages/core/src/powershell.ts`, `packages/core/src/run.ts`.
- **Likely targets:** Windows OpenSSH launch, quoting, connection lifetime and reconnect logic. Detect available client capabilities instead of assuming Unix socket or keychain features.
- **Migration:** Respect existing user SSH configuration and host-key verification. Keep connection state private to the user; do not install a remote helper service.
- **Verify:** Use authorized test targets of both types. Check target identity and working directory, drop one connection mid-command, confirm an unknown exit status and no local execution, then reconnect and verify a sibling session was unaffected.

### 2026-12-12-install-and-release · macOS/Linux → Windows
- **Change:** Provide a repeatable native install, upgrade and removal path. Track native Windows host verification separately from the existing remote Windows probes.
- **Source files:** `scripts/install.sh`, `scripts/verify.sh`, `scripts/test-matrix.json`, `scripts/done-check.js`, `README.md`, `skills/agent-terminal/SKILL.md`.
- **Likely targets:** Windows installer and test entry point, CLI and MCP launchers, VS Code packaging, support matrix and setup documentation.
- **Migration:** Preserve existing user settings, permissions, sessions and transcripts. Do not overwrite unrelated MCP servers or enable optional hooks without consent. Document any required restart.
- **Verify:** On a clean Windows 11 host without WSL, install twice, upgrade and uninstall. Verify CLI discovery, MCP `tools/list`, both command aliases, rejection of missing or double commands, and editor attachment. Confirm the release checker rejects remote-only evidence for a native host. Repeat on Windows 10 before listing it as supported.
