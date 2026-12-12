# agent-terminal-hub

**Your AI coding agent and you, sharing one real terminal.**

When a command needs a password, the agent doesn't give up and ask you to go run
it somewhere else. It stops, tells you, and you type the password into the same
terminal it is already using — then it carries on with the output.

Built for **macOS + VS Code + an AI coding agent**. Works on Linux too.

---

## The problem it fixes

Your agent's built-in shell tool starts a **fresh process with no terminal**
every time it runs a command. Two consequences you have probably already hit:

**`sudo` simply fails.** It reads passwords from `/dev/tty`, and there isn't
one. The agent gets `sudo: a password is required` and writes *"I couldn't
verify this — please check manually."*

**Nothing persists.** `cd /some/path` and `export TOKEN=…` are gone by the next
command, because the next command is a different process.

So you end up as a copy-paste relay: the agent asks, you run it in your own
terminal, you paste the output back.

**With the hub**, the agent works in a real, long-lived terminal that you can
join at any moment:

```
you ask the agent to audit a server
  → agent: "I need sudo for the firewall rules"        ← it asks once, up front
  → a notification appears in VS Code with an Attach button
  → you click it, type your password, walk away
  → agent continues, and the password stays valid for the rest of its work
```

You typed one password. You never pasted a command or an output.

---

## What you need

| | |
|---|---|
| **macOS** or Linux | Windows needs WSL |
| **tmux** | `brew install tmux` |
| **Node 18+** | `brew install node` |
| **An AI coding agent** | Claude Code, in VS Code or the terminal |

Nothing needs installing on any remote server you connect to. That is a hard
rule of the design — the hub leaves no trace on machines it drives.

A remote host can also be **Windows**, through the OpenSSH Server that ships
with Windows 10 and 11. The session there is PowerShell (7 if installed,
otherwise 5.1), and the hub works that out for itself.

---

## Install

### Option 1 — ask your agent to do it

Paste this to your AI agent:

```
Install agent-terminal-hub for me:

  git clone https://github.com/jimmylee827/agent-terminal-hub
  cd agent-terminal-hub
  bash scripts/install.sh

Then run `ath doctor` and tell me if anything failed.
```

That is safe to hand over — the installer only writes to this repo, `~/.local/bin`,
`~/.claude`, and VS Code's extension folder, and it is safe to re-run.

### Option 2 — do it yourself

```bash
brew install tmux node                                    # if you don't have them
git clone https://github.com/jimmylee827/agent-terminal-hub
cd agent-terminal-hub
bash scripts/install.sh
```

### Either way, that is the whole install

The script checks prerequisites **before** touching anything, then builds and
wires up all four pieces:

- the **`ath` command**, on your PATH
- the **agent skill**, so your agent knows how to use it without being told
- the **MCP server**, registered for your whole machine, not one folder
- the **VS Code extension**, giving you a session list and an Attach button

It then **proves each half works** instead of assuming — it speaks the MCP
protocol to the server and counts the tools that answer, then creates a real
session, runs a command in it, and checks the exit code comes back.

Everything is symlinked into the repo, so updating is `git pull && npm run build`.
Nothing needs reinstalling.

> If it says `code` is not on your PATH: press <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd>
> in VS Code, run *Shell Command: Install 'code' command in PATH*, and re-run the
> installer. Or install the `.vsix` it names via *Extensions: Install from VSIX…*.

---

## Check it worked

```bash
ath doctor
```

Every line should say `ok`. Then ask your agent:

> *"Use the terminal hub to create a session and tell me what OS this machine is."*

If it creates a session and answers, you are done. **You do not need to teach it
anything** — the skill and the typed tools are already in front of it.

---

## Using it

Most of the time you don't. **The agent drives it; you only step in for
passwords.** But it is an ordinary command-line tool as well:

```bash
ath ls                          # what sessions exist, and what each is doing
ath attach build                # join a session and type in it yourself
ath new box --remote myserver   # a session that lives on another machine over ssh
ath purge build                 # erase a session's recorded transcript
ath doctor --artifacts          # everything the hub has written to this machine
```

Sessions outlive VS Code, the agent, and your terminal window. Closing your
laptop lid does not kill a build.

---

## The password handoff

This is the part that makes the rest worth having.

1. The agent runs something needing `sudo`. The command **stops at the prompt**
   and stays alive.
2. A request is filed **automatically** — the agent cannot forget to do this —
   and a notification appears in VS Code.
3. You attach, type the password, and detach. It is a normal terminal; nothing
   about it is special.
4. The agent collects the output and carries on. The `sudo` timestamp stays warm
   for that session, so it can keep working without asking again — for however
   long *this machine's* `sudoers` allows, which varies (`timestamp_timeout`
   is commonly 5 or 15 minutes, and can be 0). Nothing the agent reads names a
   duration, deliberately: it is told to re-check with `sudo -n true` rather
   than assume one.

**The agent never sees, types, or handles your password.** The skill and every
tool description say so explicitly, and the design makes handing off to you
*easier* than working around you — which is the only version of this that holds
up in practice.

---

## MCP call captions

In Claude Code for VS Code, `run` and `start` prefer `{"session":"build","text":"npm test"}`.
The literal `text` is both the command and the default preview. Existing callers
can still supply `command` **instead** (classic layouts may not preview it).
If you enforce command policy in a hook, inspect **both spellings** before
upgrading. A display-only `title` can briefly explain a long command. Never
put secrets in either field. The client can show inputs before validation,
truncate them, or ignore previews entirely; a title is not an audit record.

All session tools accept `title` (one line, 80 characters maximum; aim for 40).
For `new`, mention the SSH target; for `send`, `keys` benefit from a caption
while literal `text` already previews. For reads, waits, resizing and human
requests, name the session and action. `kill`, `unpin`, `purge` and filtered
`requests` accept only the exact session name as a title. Leave `list`,
`doctor` and unfiltered `requests` uncaptioned.

## Automatic handoff watch (Claude Code, opt-in)

After building, merge this entry into `hooks.PostToolUse` in your Claude Code
user settings. Use absolute paths to Node and your trusted checkout. Keep
that checkout available. Reload Claude Code and check `/hooks`. Remove the
entry to disable it. The regular installer does not change your hooks.

```json
{
  "matcher": "^mcp__agent_terminal__(run|poll|wait|request_human|await_human)$",
  "hooks": [{
    "type": "command", "command": "/absolute/path/to/node",
    "args": ["/absolute/path/to/agent-terminal-hub/scripts/claude-handoff.cjs"],
    "asyncRewake": true, "timeout": 1830
  }]
}
```

When a tool reports a `handoff`, the hook watches that session and command
handle for up to 30 minutes, even if the agent forgets `await_human`. This
includes background jobs once a tool observes the prompt, not `start` alone.
The hook never types, retries or extends the underlying program's own deadline.
An idle conversation can wake (and use model tokens) on a terminal outcome or
an inconclusive watch deadline. The reminder carries status, not command output.
A foreground `poll` or `await_human` that collects the outcome can suppress a
redundant reminder. Hashed watch and delivery markers in the completion directory
are swept with old completion records. This is best-effort, not a durable queue:
keep the conversation open and check the handle manually after a restart. No
handle (e.g. SSH login before dispatch) means no automatic watch.

Clients that already deliver terminal completions can set `ATH_HANDOFF_OWNER=external`
on their own child process invoking the hook. The hook then exits silently without
watching or writing receipts. Do not set this globally: ordinary interactive
sessions still need their own watcher.

## Completion callbacks for client integrations

An ordinary MCP `await_human` is bounded (300 seconds by default, at most 1800).
A client may disconnect sooner. `wake_delivery: "none"` refers to the call
itself, not a separately installed hook. A timeout does **not** prove somebody
still owes a password. Without a supporting host, no subscription survives the
call. MCP notifications alone may not wake an idle client.

Before launching a metadata observer, probe the executable:

```sh
ath completion-protocol --json
# {"schema_version":1,"metadata_only":true,"per_handle":true}
ath await build --handle 012345abcdef --json --metadata-only --timeout-seconds 1800
```

**Require the capability response first.** Older versions ignore unknown flags
on `await` and may print command output instead. The capability command itself
never reads a session or transcript. The new waiter requires an explicit
session and 12-hex command handle, emits exactly one allowlisted JSON object,
and never emits command text, output, reasons, environment, paths or credentials.
`--timeout-seconds 0` takes one bounded snapshot; `timeout` means an observer
deadline, not command failure or a statement about human input.

The v1 fields are `schema_version`, `session`, `handle`, `outcome`, `evidence`,
`exit_code` (number or null), `next_offset` (number or null), `observed_at` (epoch
milliseconds), and, when available, `completion_id`, `took_seconds`, `expires_at`,
`replayed`, and a fixed `error_code`. The cursor is a session observation offset,
not an exact end-of-command boundary; a separate, deliberate `poll` collects output.

| Outcome | Evidence | Interpretation |
|---|---|---|
| `done` / `finished_nonzero` / `interrupted` | `end_marker` | Exit 0 / another code / 130 or 143. Exit 1 is ambiguous, including sudo trapping an interrupt. |
| `shell_exited` | `shell_exit` | Shell ended; its status may be known. Not ordinary completion, even with exit 0. |
| `remote_disconnected` | `remote_disconnect` | Transport ended; command status is null. |
| `command_gone` | `command_gone` | Frame lost; no recoverable status. |
| `session_gone` | `session_gone` | Original session no longer exists, including same-name replacement. |
| `unknown_handle` / `outcome_unavailable` | `none` | No matching dispatch record / expired or unrecoverable evidence. Do not adopt the latest command. |
| `timeout` / `observer_error` | `none` | Observer deadline / observation failure. Neither means “waiting for your password”. |

In this opt-in JSON mode the **observer process** exits 0 for a valid observation,
including command failure or timeout, 1 for an observation error, and 2 for bad
arguments. The command's exit status is data, never the observer's exit status.
Legacy text-mode `await` retains its command-exit-code convention; an unknown
status is reported explicitly rather than converted to success.

Dispatch records in local `~/.ath/completion/` bind each handle to its session
incarnation. Pending observation expires after 24 hours. Once observed, terminal
metadata is replayable for one hour, with a stable `completion_id` for deduplication,
even after transcript purge or session removal. Expired evidence is explicit;
records/tombstones older than 48 hours are swept on dispatch. This directory is
independent of the six-hour `rc/` reaper and contains no command/output text.
Handles dispatched by older builds return `unknown_handle` on this new surface.
This is a bounded observation record, not a permanent audit log or a daemon:
if nothing observes an ending before its terminal marker is lost, the hub cannot
reconstruct it. A new agent dispatch harvests its predecessor before log rotation.

The host owns durable routing, restart recovery and deduplication. Preserve the
original conversation/session identity, queue rather than interrupt a busy agent,
and never deliver an old callback to a replacement conversation after reset/stop.
Timeouts may re-arm **observation of the same handle** without a model turn;
no outcome automatically reruns a privileged command or proves password entry.

## What gets recorded, exactly

Every session is written to `~/.ath/log/<name>.log` — the commands and their
output. The file survives `ath kill`. This distinction is the one that matters,
and it is not the intuitive one:

| Typed at | Ends up in the log? | Examples |
|---|---|---|
| A prompt with echo **off** | **No.** Never captured. | `sudo` password, ssh passphrase, `read -s` |
| An ordinary **echoing** prompt | **Yes** — and the agent can read it back | API key, token, `read -p` answers |

The log records what the terminal *displays*. A password prompt displays nothing
as you type, so nothing is recorded. An API key pasted at a normal prompt is
displayed, so it is.

Logs are `0600`. `ath purge <session>` erases one; `ath doctor --artifacts`
lists everything the hub has ever written, and says which of it `purge` does not
reach.

---

## How it works

```
┌── tmux server on its own socket `-L ath` ──────────────────────┐
│   (isolated from your own tmux; outlives VS Code and the agent)│
│   session ath-<name>                                           │
│     ├─ pipe-pane ──────→ ~/.ath/log/<name>.log   (agent reads) │
│     ├─ live pane ──────→ your attached client    (you type)    │
│     └─ @ath_* options   (metadata, no state file to desync)    │
└───────▲──────────────────▲──────────────────▲──────────────────┘
        │                  │                  │
   ┌────┴─────┐      ┌─────┴──────┐    ┌──────┴─────────┐
   │ ath CLI  │      │ MCP server │    │ VS Code panel  │
   │ any agent│      │ typed tools│    │ list + attach  │
   └──────────┘      └────────────┘    └────────────────┘
```

One PTY, three ways in. The agent and you are looking at the same terminal —
that is the whole idea, and it is why the password flow needs no special
machinery.

Exit codes travel back **inside the terminal output**, wrapped in a control byte
so a command cannot forge its own status. Nothing is written to remote machines,
which is why the same protocol works locally, over ssh, and inside a container.

See [DESIGN.md](DESIGN.md) for the non-obvious parts — prompt detection,
reconnect behaviour, and the hazards that exist only because a human shares the
terminal.

---

## Tested by agents that had never seen it

Every design decision here was checked by giving a fresh AI agent a real task on
a real server, with no documentation beyond what ships in the repo, and reading
what it got wrong. Thirteen such runs, each one fixing what the last one tripped
over — a hang, a timing figure that was wrong by 4×, a status field that said a
password prompt had been answered when it had not.

If a message in this tool reads like it was written by someone watching an agent
make that exact mistake, it was.

---

## Verify

```bash
bash scripts/verify.sh --local
```

370+ assertions covering the CLI, the MCP surface, nested shells, and the
credential path.

---

## License

MIT.
