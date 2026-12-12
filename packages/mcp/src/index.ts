#!/usr/bin/env node
import { promises as fsp } from 'node:fs';
import { hostname } from 'node:os';

import {
  augmentRequestReason,
  assertRemoteConnected,
  ancestorPids,
  identifyingPids,
  pidAlive,
  attachedClientsNote,
  AthError,
  commandOutcome,
  classifyCompletion,
  completionTimeoutNote,
  waitCompletion,
  type CommandOutcome,
  compoundExitCaveat,
  create,
  get,
  kill,
  lastCommandEvidence,
  latestHandle,
  list,
  listAllRequests,
  listRequests,
  logNearTrim,
  logPath,
  ATH_ARTIFACTS,
  ATH_HOME,
  notePrompts,
  reapResolvedRequests,
  poll,
  readMeta,
  readSince,
  readTail,
  EMPTY_TAIL_ADVICE,
  REPAINT_ADVICE,
  PARKED_ADVICE,
  SHELL_EXITED_ADVICE,
  REMOTE_EXITED_ADVICE,
  REMOTE_DROPPED_ADVICE,
  inheritedContextNote,
  buildStaleness,
  staleBuildNote,
  staleServers,
  REMOTE_FOOTPRINT,
  thisServer,
  staleServersNote,
  staleServersReport,
  logDirBytes,
  LOG_DIR_NOTICE_BYTES,
  logNearTrimNote,
  purgeLog,
  purgeSessionRequests,
  requestHuman,
  run,
  setPinned,
  setWidth,
  sendKeys,
  sendLine,
  assertNotCredentialPrompt,
  start,
  summarize,
  effectiveCwd,
  parseOsOption,
} from '@ath/core';

import { AWAIT_DEFAULT_SECONDS, AWAIT_MAX_SECONDS, TITLE_LIMIT, TITLE_PATTERN, TOOL_DEFINITIONS } from './tools';

/**
 * Said once per server lifetime. See its use in `new`: the staleness block
 * describes THIS PROCESS, so repeating it per session is repeating a constant.
 */
let staleServersAnnounced = false;

type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

function text(body: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text: body }], ...(isError ? { isError: true } : {}) };
}

/**
 * Serialize `what_to_do` FIRST, because that is the order the reader is told to
 * use.
 *
 * The documentation says to read `what_to_do` before the numbers. The payload
 * said the opposite: `exit_code` is the second key in every run result, and
 * `what_to_do` is assigned much later, so it lands near the bottom of a long
 * object. A reviewer's very first probe was a `sudo` refusal and came back as
 *
 *   "exit_code": 0, … "what_to_do": "…needs a credential only you can type…"
 *
 * — the 0 belonging to a trailing `echo`, exactly as `exit_code_covers` said.
 * They read the guidance first, as instructed, and still called the object
 * "contradictory on its face", noting that "the ordering of those fields is
 * doing a lot of work".
 *
 * It was, and it was doing it against the reader. Both facts are true and both
 * stay; only the order changes, so the first thing read is the field that
 * explains the rest. Done in the shared serializer rather than at the ~20 sites
 * that set `what_to_do`, because a rule applied per-site is a rule that holds
 * at nineteen of them.
 */
function actionFirst(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const v = value as Record<string, unknown>;
  if (!('what_to_do' in v)) return value;
  const { what_to_do, ...rest } = v;
  return { what_to_do, ...rest };
}

function json(value: unknown): ToolResult {
  return text(JSON.stringify(actionFirst(value), null, 2));
}

/**
 * Metadata as JSON, command output as its OWN block.
 *
 * `content` is a list for exactly this reason. Folding output into the JSON
 * ran it through JSON.stringify, so a 93-line `ss` dump arrived as one string
 * full of literal \n — readable only after unescaping it, and noticeably worse
 * than the same command through the CLI. An agent evaluating this reasonably
 * concluded it should use the CLI whenever output was large, which defeats the
 * point of the typed tools.
 */
/**
 * How a resize is told, in one place, so `run` and `poll` cannot drift.
 *
 * `from === to` is not a no-op: it means the pane moved and moved back between
 * observations, and `seen` is the only surviving evidence that anything written
 * in between was formatted to a different width.
 *
 * The long paragraph rides on `explain`, which is true only the first time for
 * a session. Two agents complained about the exit-code caveat in opposite
 * directions — one stopped reading a sentence repeated on every result, the
 * other missed a hazard announced once and then never again. The resolution
 * there applies here: the marker is always present and costs nothing, and the
 * explanation is given once.
 */
function widthNote(w: {
  from: number;
  to: number;
  seen?: number[];
  explain?: boolean;
  byHub?: boolean;
}): string {
  const moved =
    w.from === w.to
      ? `The pane was resized and put back (${(w.seen ?? []).join(' → ')}) while this was running`
      : `The pane was resized from ${w.from} to ${w.to} columns`;
  // WHO did it, only when it is known.
  //
  // This said "a human attaching does that" on every resize, including the ones
  // the hub performed itself. A reviewer ran `ath width` on their own session
  // and was told a person had been at the keyboard. Since `attached_clients`
  // was retired, a resize is the only evidence left that anyone joined — which
  // makes it exactly the signal that must not be overstated. The one case that
  // can be RULED OUT is the hub's own call; everything else is evidence of a
  // client, stated as evidence rather than as a person.
  const cause = w.byHub
    ? ` — by a \`width\` call from this session, NOT by anyone attaching`
    : ` — something attached to the pane and set its size. That is usually a person joining, ` +
      `often to answer a prompt, but the hub cannot see who, and an editor panel attaching ` +
      `looks identical`;
  if (!w.explain) {
    return `${moved}${w.byHub ? cause : ''}. Column layouts measured earlier may no longer hold.`;
  }
  return (
    `${moved}${cause}. ` +
    `Width-aware tools (ps, docker ps, lsblk, vmstat) format themselves to the pane, so a ` +
    `layout you calibrated earlier may not hold for output written after the change. If you ` +
    `are parsing by column, re-read rather than trusting it, or switch to width-independent ` +
    `output (--json/--format/-o). ` +
    (w.from === w.to
      ? `Note the width ended where it started: comparing before and after would show no ` +
        `change at all, which is why the full sequence is reported.`
      : '')
  );
}

function jsonWithOutput(
  value: Record<string, unknown>,
  output: string,
  /**
   * What an empty `output` MEANS here.
   *
   * 'command' — this is everything the command printed, and it printed nothing.
   * 'window'  — this is what fell in the slice you asked for, and the slice was
   *             empty; the command may have printed a great deal.
   *
   * They were the same sentence until a reviewer polled a job that had printed
   * 72 MB and was told "(no output — the command printed nothing)". Literally
   * true of the window, flatly false of the command, and they put the defect
   * exactly: "the sentence describes the command when it's really describing
   * the window".
   */
  emptyMeans: 'command' | 'window' = 'command',
): ToolResult {
  // Output FIRST. An agent reported that "the thing I care about is never at
  // the top" — metadata is the smaller, more predictable half, so it reads
  // better underneath.
  const blocks: { type: 'text'; text: string }[] = [];
  // Blocks are concatenated by some clients, so raw output ran straight into
  // the JSON: "…6% /boot/efi{\"session\": \"hk\"…". Harmless for tabular
  // output, genuinely ambiguous for a command that emits JSON itself. A
  // trailing newline and a labelled trailer keep the boundary visible however
  // the client chooses to render them.
  if (output) {
    blocks.push({ type: 'text', text: output.endsWith('\n') ? output : `${output}\n` });
  } else {
    // Silence is STATED, not left as an absent block.
    //
    // An empty output emitted nothing at all here, so "the command printed
    // nothing" and "the capture failed and I have nothing to show you" arrived
    // identically: a JSON trailer with no output above it. Two reviewers asked
    // the same question from opposite ends — one wondered whether an absent
    // output field was distinguishable from an empty one, the other got exit 0
    // with no output for a command whose results were sitting in the pane and
    // said an agent trusting it "would silently record no output as a finding".
    //
    // It costs one line to make the negative affirmative, and a negative you
    // can read is the whole difference between a result and a guess.
    blocks.push({
      type: 'text',
      text:
        emptyMeans === 'window'
          ? '(no NEW output since your offset — this is a window, not the whole command; it may have printed a great deal before this point)\n'
          : '(no output — the command printed nothing)\n',
    });
  }
  blocks.push({ type: 'text', text: `--- ath ---\n${JSON.stringify(actionFirst(value), null, 2)}` });
  return { content: blocks };
}

/**
 * Refuse arguments the tool does not have.
 *
 * `new` accepted a `session` parameter that is not in its schema, ignored it,
 * and returned success — which is, as the agent that hit it put it, "how an
 * agent convinces itself a flag works when it doesn't". Every schema here
 * already declares `additionalProperties: false`; nothing was enforcing it.
 */
function rejectUnknownArgs(name: string, args: Record<string, unknown>): string | undefined {
  const def = TOOL_DEFINITIONS.find((t) => t.name === name);
  const schema = def?.inputSchema as { properties?: Record<string, unknown> } | undefined;
  if (!schema?.properties) return undefined;
  const known = new Set(Object.keys(schema.properties));
  const unknown = Object.keys(args).filter((k) => !known.has(k));
  if (unknown.length === 0) return undefined;
  return (
    `${name} has no parameter${unknown.length > 1 ? 's' : ''} ${unknown.map((u) => `"${u}"`).join(', ')}. ` +
    `Nothing was run. Valid: ${[...known].join(', ') || '(none)'}.`
  );
}

// Only a live, framed command can be watched. In particular SSH may ask
// for input before dispatch, and latestHandle may be an earlier command.
function handoff(session: string, handle?: string) {
  if (!handle) return { what_to_do: 'Tell the user where to answer. No command handle: check the terminal when they return. Never send credentials.' };
  return { handle, handoff: { session, handle }, what_to_do: PARKED_ADVICE };
}

async function activeHandle(session: string, candidate?: string): Promise<string | undefined> {
  const handle = candidate ?? await readMeta(session, 'active_handle').catch(() => undefined);
  if (!handle) return undefined;
  const status = await waitCompletion(session, handle, 0);
  return status.outcome === 'timeout' ? handle : undefined;
}

async function dispatch(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<ToolResult> {
  const bad = rejectUnknownArgs(name, args);
  if (bad) return text(bad, true);
  const { title } = args;
  if (title !== undefined) {
    if (typeof title !== 'string' || [...title].length > TITLE_LIMIT || !new RegExp(TITLE_PATTERN).test(title)) {
      return text(`Use a nonblank, single-line title of at most ${TITLE_LIMIT} characters. Nothing was run.`, true);
    }
    if (['purge', 'kill', 'unpin', 'requests'].includes(name) && title !== args.session) {
      return text('Omit title or use the exact session name. Nothing was run.', true);
    }
  }
  if (name === 'run' || name === 'start') {
    const command = args.text ?? args.command;
    if ((args.text === undefined) === (args.command === undefined) ||
        typeof command !== 'string' || !command.trim() || command.includes('\0')) {
      return text('Supply exactly one nonblank shell command: text (preferred) or command. Nothing was run.', true);
    }
    args = { ...args, command };
  }

  switch (name) {
    case 'list': {
      // Same source the CLI listing uses for its `asked-for-you` mark.
      await reapResolvedRequests().catch(() => undefined);
      const askedFor = new Set((await listRequests().catch(() => [])).map((r) => r.session));
      const sessions = await list();
      // An empty hub answered `[]` from the CLI and a sentence from here — the
      // same question in two shapes, so a caller parsing one had to special-case
      // the other. A list tool returns a list; the hint rides alongside it.
      if (sessions.length === 0) {
        return {
          content: [
            { type: 'text', text: '[]' },
            { type: 'text', text: 'No sessions yet. Create one with the `new` tool.' },
          ],
        };
      }
      // A stale server is reported HERE too, because `list` is named in the docs
      // as the call you make first and is where a reviewer said they would have
      // looked. Prepended as its own block so it cannot be lost inside the rows.
      const listStale = buildStaleness();
      const listRows = json(
        sessions.map((s) => ({
          name: s.name,
          state: s.state,
          // Where commands actually execute. For a remote session the raw
          // `cwd` is the LOCAL directory ssh was launched from, which is not
          // where anything runs.
          cwd: effectiveCwd(s),
          local_cwd: s.remote ? s.cwd : undefined,
          // Which HOST each path is on. The reviewer who could not tell them
          // apart was reading a listing, not a creation result: by the time the
          // remote shell has reported its cwd, both fields can be the very same
          // string — `/Users/<name>` on two machines that share a username.
          // The pair is only ambiguous when they match, so the warning fires
          // only then and the labels ride every remote row.
          cwd_host: s.remote ? s.remote : undefined,
          local_cwd_host: s.remote ? hostname() : undefined,
          cwd_note:
            s.remote && effectiveCwd(s) === s.cwd
              ? `Same string, DIFFERENT machines: this path is on ${s.remote} for \`cwd\` ` +
                `and on ${hostname()} for \`local_cwd\`. Matching paths are normal when the ` +
                `username matches on both.`
              : undefined,
          // Omitted for a remote session, where it is always "ssh".
          //
          // It is tmux's `pane_current_command`, and for a remote session that
          // is the transport, not the work — an agent reported it as "ssh" for
          // all three of its sessions and said it "carries no information".
          // Reporting the same constant for every session is worse than
          // reporting nothing: it looks like an answer. `last_command` is the
          // field that actually says what ran.
          ...(s.remote && s.currentCommand === 'ssh'
            ? {}
            : { current_command: s.currentCommand }),
          // Who created this session. Set at creation and never surfaced
          // anywhere, so an agent that read about it in the docs could not find
          // it in any output and could not say what drove it.
          owner: s.owner,
          // An outstanding request, which `state` does NOT carry.
          //
          // The CLI table has marked this `asked-for-you` for a long time and
          // the docs describe it, but it lived only in the human listing — so
          // over MCP a session parked at `Password:` came back as
          // `state: "idle"` with nothing to contradict it. `classify` reads the
          // pane and answers idle whenever the prompt is not the last line,
          // which is what a parked sudo looks like once the shell redraws.
          //
          // Two reviewers hit this. The second put the damage plainly: an agent
          // that trusts `idle` sends its next command into a live password
          // field, and it avoided that only because it had read an unrelated
          // warning and chose `poll` over `run`. A wrong answer in a listing is
          // worse than a missing one — nothing prompts you to check it.
          ...(askedFor.has(s.name) ? { asked_for_you: true } : {}),
          pinned: s.pinned,
          remote: s.remote,
          ...(s.remoteOs ? { remote_os: s.remoteOs } : {}),
          // REMOVED from the listing, after four reviewers each tried to read it.
          //
          // It is tmux's client count, and it is wrong in both directions. It
          // over-reports: the editor panel attaches a real client per session it
          // displays, so a session nobody has touched shows 1. It under-reports:
          // answering a request from the notification button attaches no client
          // at all, so a session someone demonstrably typed into reads 0
          // throughout.
          //
          // Rounds H, K, S and V each reasoned about it and each was misled. The
          // fourth put the conclusion plainly: "a field documented as unreliable
          // in both directions probably shouldn't be in the output at all." A
          // caveat that has to be re-learned by every reader is not a caveat, it
          // is a trap with a footnote.
          //
          // What IS authoritative and stays: the outcome from `await_human` /
          // `ath await` for "did they answer", `sudo -n true` for "am I still
          // elevated", and `pane_width_changed` for "did someone attach" — which
          // a reviewer used successfully for exactly that.
          //
          // Still on the CLI's human table, where a person can see the tmux
          // clients they themselves attached and judge it in context.
          
          // Reported because the docs warn that tmux truncates to this width
          // and then gave no way to see it. An agent found `MOUNTPOINT`
          // rendered as `MOUNTPOIN`, correctly identified the cause from the
          // docs, and had no surface telling it the pane was 156 columns.
          pane_width: s.paneWidth,
          last_command: s.lastCommand,
          last_exit_code: s.lastExitCode,
          // The SAME hazard `run` and `poll` qualify, on the same number.
          //
          // A reviewer put the shape precisely: "the field with the
          // authoritative name is the misleading one, and the correction rides
          // alongside it rather than replacing it" — and then named the surface
          // where the correction is not even alongside. `last_exit_code` is
          // reported bare here while `exit_code` on `run`, `poll` and
          // `requests` all carry the marker. Same number, same trap, qualified
          // on some surfaces and not others, which is the divergence this
          // project keeps finding.
          //
          // The TOKEN only, never the prose: a listing is scanned, and three
          // words per row is the whole budget.
          ...(s.lastCommand && compoundExitCaveat(s.lastCommand, s.remoteOs)
            ? { last_exit_code_covers: compoundExitCaveat(s.lastCommand, s.remoteOs) }
            : {}),
          summary: summarize(s),
        })),
      );
      return listStale
        ? { content: [{ type: 'text', text: staleBuildNote(listStale) }, ...listRows.content] }
        : listRows;
    }

    case 'new': {
      // Accept `session` as an alias for `name`. Every other tool here takes
      // `session`, so an agent that has used any of them reaches for it, gets
      // refused, and spends a retry on an inconsistency that is the tool's, not
      // theirs. The strict unknown-argument check makes that a hard error, so
      // the alias has to be real rather than merely tolerated.
      const session = await create({
        name: (args.name ?? args.session) as string | undefined,
        cwd: args.cwd as string | undefined,
        remote: args.remote as string | undefined,
        os: parseOsOption(args.os),
        label: args.label as string | undefined,
        pin: Boolean(args.pin),
        width: args.width === undefined ? undefined : Number(args.width),
        owner: 'agent',
      });
      // The transcript directory only grows, and nothing ever said so unprompted.
      //
      // Each log is trimmed; the DIRECTORY has no ceiling, and `kill` keeps the
      // transcript on purpose, so dead sessions accumulate forever. A reviewer
      // found 274 MiB here — ~250 MiB of it belonging to sessions that no
      // longer existed — and only learned it by calling `doctor` out of
      // curiosity after their audit was done. `doctor` has always stated this
      // plainly, which is precisely the complaint: you had to go looking.
      //
      // Said at CREATION because that is the moment you are about to add to it,
      // and because `new` is rare enough that a line here is not noise.
      const logDirNow = await logDirBytes().catch(() => 0);
      const newStale = buildStaleness();
      // Ask the question that can actually be TRUE here.
      //
      // `new` already carried buildStaleness() — this process against the disk —
      // which for a freshly launched server is always "current". Inert, exactly
      // where it needed not to be: a reviewer ran a whole audit through the MCP
      // tools and learned only at the end, from `doctor`, that two other servers
      // were serving code from days earlier. They put it plainly: the notice
      // "surfaces only if you call doctor, which is a command an agent has no
      // reason to run unless it's specifically asked what the tool leaves
      // behind". So ask about OTHER servers here, at session creation, which is
      // the first call an agent makes and the one it cannot skip.
      // Once per SERVER, not once per session.
      //
      // This is a fact about this process, and it repeated in full on every
      // `new`. A reviewer creating four sessions got the same ~400-word block
      // four times and put it plainly: "four times is three times too many".
      // The session-scoped throttle used for caveats is the wrong grain here —
      // the thing being described does not change between sessions.
      //
      // `doctor` still reports it every time, because that is the call you make
      // when you have gone looking for it.
      // The latch is claimed SYNCHRONOUSLY, before the await.
      //
      // Checking it, awaiting, then setting it is a race: two `new` calls in
      // flight together both read `false`, both await, and both announce —
      // which is exactly what happened the first time this was tested, with two
      // requests piped in at once. MCP calls may legally overlap.
      //
      // If nothing turns out to be stale the latch is released again, so a
      // rebuild later in this process's life is still announced once.
      const announce = !staleServersAnnounced;
      staleServersAnnounced = true;
      const newStaleServers = announce ? await staleServers().catch(() => []) : [];
      if (announce && newStaleServers.length === 0) staleServersAnnounced = false;
      return json({
        name: session.name,
        // Said HERE as well as in `doctor`, because by the time someone thinks
        // to run a diagnostic they have already been misled once. This is the
        // first call of a session.
        ...(newStale ? { stale_build: staleBuildNote(newStale) } : {}),
        ...(newStaleServers.length
          ? { stale_servers: await staleServersReport(newStaleServers) }
          : {}),
        // Stated positively, on the first call of every session. Silence could
        // never distinguish "current" from "too old to know".
        this_server: thisServer(),
        ...(logDirNow > LOG_DIR_NOTICE_BYTES
          ? {
              log_dir_bytes: logDirNow,
              log_dir_note:
                `Session transcripts under ~/.ath/log now total ` +
                `${Math.round(logDirNow / 1048576)} MiB. Each FILE is trimmed; the DIRECTORY ` +
                `is not, and \`kill\` keeps a transcript on purpose, so dead sessions stay ` +
                `forever. \`ath purge --dead\` reclaims the ones whose sessions are gone. ` +
                `They are verbatim: every command and every byte of output, including output ` +
                `nobody read.`,
            }
          : {}),
        // `cwd` used to be the LOCAL directory even for a remote session, so
        // creating a session on another machine answered with this Mac's path.
        // The first field a caller reads must not be the wrong one; the local
        // path is still available, named for what it is.
        // For a REMOTE session this must be the remote path, as it is in `list`.
        //
        // `effectiveCwd` falls back to the local directory until the remote
        // shell has reported one — and at creation it never has, so `new`
        // answered with this Mac's path while `list` answered with the remote
        // one. Same key, opposite meaning, one call apart. A fresh remote
        // session's shell sits in the remote home, so say that.
        cwd: session.remote ? (session.remoteCwd ?? '~') : effectiveCwd(session),
        ...(session.remote ? { remote: session.remote, local_cwd: session.cwd } : {}),
        ...(session.remoteOs ? { remote_os: session.remoteOs } : {}),
        // Name the HOST each path belongs to, and say so loudly when the two
        // strings are identical.
        //
        // `cwd` is the remote path and `local_cwd` the local one — which is
        // clear until the same username exists on both machines, and then both
        // read `/Users/jimmylee827` and nothing distinguishes them. A reviewer
        // hit exactly that: "I genuinely cannot distinguish them from the
        // output, and this is exactly the 'which host am I speaking as'
        // confusion the docs warn about — here created by the field values
        // rather than caught by them."
        ...(session.remote
          ? {
              cwd_host: session.remote,
              local_cwd_host: hostname(),
              ...((session.remoteCwd ?? '~') === session.cwd
                ? {
                    cwd_note:
                      `\`cwd\` and \`local_cwd\` are the same string here, and they are ` +
                      `DIFFERENT machines: \`cwd\` is ${session.cwd} on ${session.remote}, ` +
                      `where your commands run; \`local_cwd\` is ${session.cwd} on ` +
                      `${hostname()}, where the hub runs. Identical paths on two hosts is ` +
                      `normal when the username matches — do not read the match as meaning ` +
                      `they are one directory.`,
                  }
                : {}),
            }
          : {}),
        state: session.state,
        note: 'This session persists between your calls. Reuse it rather than creating another.',
        human_can_join_with: `ath attach ${session.name}`,
        // Disclosed at creation, because no later call has a reason to mention
        // it and the recording has already started. An agent that knows the
        // transcript exists can warn its human before echoing a secret into
        // the pane; one that does not, cannot. It also outlives this session,
        // so the caller is told how it goes away.
        recorded_to: logPath(session.name),
        recording_note:
          'Everything printed in this session is appended there, including output you did not read. It survives `kill`; remove it with `ath purge ' +
          session.name +
          '`.',
      });
    }

    case 'run': {
      const session = String(args.session ?? '');
      const command = String(args.command ?? '');
      const result = await run(session, command, {
        timeoutMs: Number(args.timeout_seconds ?? 120) * 1000,
        waitForIdle: Boolean(args.wait_for_idle),
        maxBytes: args.max_bytes === undefined ? undefined : Number(args.max_bytes),
      });

      const payload: Record<string, unknown> = {
        session: result.session,
        exit_code: result.exitCode,
        state: result.state,
        // The doc names this as a shared field and MCP never emitted it, so an
        // agent working here could not find what it had been promised — the
        // same shape of gap as a doc naming a field in the wrong spelling.
        log_offset: result.logOffset,
        // Every command HAS a handle, and this surface never published it.
        //
        // The field was added to the core result two rounds ago because a
        // reviewer found `await_human` handing back a handle for a command that
        // had never issued one — "handles exist that I have no other way to
        // discover". The fix reached the CLI through the generic serializer and
        // stopped there, so on the surface the docs tell agents to PREFER, the
        // situation it was written to fix still held.
        handle: result.handle,
        // And the one that points FORWARD. Without it `log_offset` was the only
        // offset a run caller had, and it marks where this command STARTED — a
        // reviewer fed it to `read --since` and re-read the command it had just
        // run, then had to establish the difference empirically because nothing
        // documented it.
        ...(result.nextOffset !== undefined ? { next_offset: result.nextOffset } : {}),
      };

      // The only silent-corruption path in the tool, finally given a voice.
      // A human attaching — usually to answer a password prompt this very
      // command raised — resizes the pane, so anything parsed by column reads
      // differently from here on. Two agents hit it; neither was told.
      // An unreliable capture outranks everything else this result can say.
      if (result.captureIncomplete) {
        payload.capture_incomplete = true;
        // A repaint is framed and NOT empty, and re-reading returns the same
        // bytes, so the advice below would be wrong for it.
        payload.what_to_do = result.captureRepainted
          ? REPAINT_ADVICE
          : 'The output below could NOT be framed and may be empty or partial — do not treat it ' +
            'as what the command printed. The exit code is still exact; only the capture is in ' +
            `doubt. Re-read with the \`read\` tool and since=${result.logOffset} before drawing ` +
            'any conclusion, especially a negative one: "no results" from this call is not ' +
            'evidence there were none.';
      }
      // Promised by this tool's own schema, and not emitted until now — the
      // same gap the comment above `log_offset` describes, one field over and
      // introduced by the change that added the cap. A marker in the text
      // saying bytes were dropped, with no field saying how many, forces the
      // agent to parse prose to learn something it was told would be data.
      // A trim this command triggered destroys transcript for good. Reported
      // where it happens, because the notice used to exist only on a later read
      // at a dead offset — an agent that trimmed and moved on never learned.
      if (result.logTrimmedBytes) {
        payload.log_trimmed_bytes = result.logTrimmedBytes;
        payload.log_trimmed_note =
          `${result.logTrimmedBytes} bytes — counted from the START of the log, so a lost_bytes ` +
          `figure measured from a later offset will be smaller — of this session's transcript ` +
          `were DESTROYED when ` +
          `this command started: the log passed its ceiling and was rewritten to its tail. ` +
          `Offsets from before this point return lost_bytes. If you need this job's output, ` +
          `write it to a file on the host — the transcript is for watching, not collecting.`;
      }
      if (result.omittedBytes !== undefined) {
        payload.omitted_bytes = result.omittedBytes;
        payload.omitted_resume_from = result.omittedResumeFrom;
      }
      // The remote shell was REBUILT. Anything not captured in exported state —
      // a background job, a shell function, an unexported variable — did not
      // survive, and a caller assuming otherwise is exactly what this prevents.
      // Emitted by the CLI through the generic serializer and hand-omitted here.
      if (result.reconnecting) payload.reconnecting = true;
      // The framing was torn down and rebuilt DURING this command. It is what
      // `capture_incomplete` is built on top of, and it was invisible on the
      // surface the docs tell agents to prefer — the CLI had it via toWire, MCP
      // never emitted it, so an MCP agent could not see the condition that
      // explains an odd result.
      if (result.fallbackShell) payload.fallback_shell = true;
      if (result.omittedAtRisk) payload.omitted_at_risk = true;
      if (result.paneWidthChanged) {
        payload.pane_width_changed = result.paneWidthChanged;
        // Do not overwrite the louder notice above.
        if (!result.captureIncomplete) payload.what_to_do = widthNote(result.paneWidthChanged);
      }

      // A request was filed on the caller's behalf — SAY SO.
      //
      // The CLI prints a loud banner for this; the MCP form dropped the field
      // entirely. So a non-interactive refusal (`sudo -n`) came back as an
      // ordinary failure while a human request had silently been filed. An
      // agent then reasonably concluded no request existed, and only found out
      // by checking a second surface. The run result and the request queue
      // must not disagree.
      // A warning nobody is shown is not a warning.
      //
      // `warning` has been computed in core for several rounds and displayed by
      // NEITHER surface — so the credential blind-spot guard and the tree-walk
      // guard were both invisible, and an agent walked into the 50 GB `du`
      // trap the second one exists to prevent. The tests passed because they
      // read `--json`, which dumps every field: they checked that the data was
      // produced, never that anyone could see it.
      if (result.warning) payload.warning = result.warning;
      if (result.exitCodeCovers) payload.exit_code_covers = result.exitCodeCovers;
      if (result.exitCodeShortNote) payload.exit_code_note = result.exitCodeShortNote;
      // Same judgment `read` carries: the resume offer may already be void.
      if (result.omittedAtRisk) payload.omitted_at_risk = true;
      if (result.exitCodeCaveat) payload.exit_code_caveat = result.exitCodeCaveat;

      if (result.needsHuman) {
        // `needsHuman` covers two different situations, and this said the same
        // thing about both: "A request for a human has been filed", followed by
        // guidance explaining that nothing is waiting and nobody can answer yet.
        // A flag that contradicts its own explanation is a trap — an agent that
        // branched on it would have sent someone to answer a prompt that did
        // not exist. Only the PARKED case files anything.
        payload.human_requested = result.needsInput === true;
        if (!result.needsInput) payload.what_to_do =
          `${result.needsHuman} No request was filed, because there is nothing for anyone to ` +
          `answer yet — do not send the user to look at an idle terminal.`;
      }

      if (result.needsInput) {
        payload.needs_input = true;
        Object.assign(payload, handoff(result.session, result.handle));
      }
      if (result.timedOut && !result.needsInput) {
        payload.timed_out = true;
        payload.what_to_do =
          'Still running; the output above is partial. Poll with `read`, or re-run with a ' +
          'larger timeout_seconds.';
      }
      if (result.shellExited) {
        payload.shell_exited = true;
        payload.what_to_do = result.shellExitedNote ?? SHELL_EXITED_ADVICE;
      }
      if (result.remoteDisconnected) {
        payload.remote_disconnected = true;
        payload.what_to_do = REMOTE_DROPPED_ADVICE;
      }
      return jsonWithOutput(payload, result.output);
    }

    case 'read': {
      const session = String(args.session ?? '');
      // `since` and `lines` are different modes, and passing both silently
      // discarded one of them.
      //
      // A reviewer asked for `lines: 2, since: N` expecting two lines of
      // progress. `since` won, `lines` was ignored, the 64 KiB cap applied, and
      // 65,927 characters came back — enough to break their harness. The hub
      // emitted NOTHING; the only error came from their caller, about token
      // count. Their words: it "did something other than what I asked and said
      // nothing", and it is the one place in the session they were left
      // guessing.
      //
      // Precedence is kept — changing which mode wins would break callers that
      // rely on today's behaviour — but it is now stated, in the result, at the
      // moment it happens.
      const bothModes = args.since !== undefined && args.lines !== undefined;
      const modeNote = bothModes
        ? {
            note:
              'You passed BOTH `since` and `lines`. They are different modes and `since` won: ' +
              '`lines` was ignored and this is incremental output from that offset, not a tail. ' +
              'Use `lines` alone for a tail window, or keep `since` and cap the volume with ' +
              '`max_bytes`.',
          }
        : {};
      if (args.since !== undefined) {
        const result = await readSince(
          session,
          Number(args.since),
          args.max_bytes === undefined ? undefined : Number(args.max_bytes),
        );
        // The log is near its ceiling, whether or not the cap fired.
        //
        // This warning used to ride only on the omission marker, so `read` was
        // silent when nothing was elided — a reviewer read at an offset, got the
        // neutral house note, and the very next poll at the SAME offset reported
        // 49 MB about to be destroyed. `read --tail` is the cheap progress glance
        // the docs recommend for long jobs, which made the recommended way to
        // watch a big job the one that would not warn you it was eating itself.
        const nearTrim = logNearTrim(await logSizeBytes(session).catch(() => 0));
        return json({
          ...modeNote,
          session,
          output: result.output,
          next_offset: result.nextOffset,
          ...(nearTrim === undefined
            ? {}
            : {
                log_near_trim_bytes: nearTrim,
                log_near_trim_note: logNearTrimNote(nearTrim),
              }),
          ...(result.lostBytes === undefined
            ? {}
            : {
                lost_bytes: result.lostBytes,
                lost_note:
                  `${result.lostBytes} bytes — counted from the offset YOU asked for, not from the ` +
          `start of the log, which is why this figure is smaller than any log_trimmed_bytes ` +
          `you were shown — were TRIMMED AWAY and cannot be ` +
                  `recovered — a session log is rewritten to its last 8 MiB once it passes 32 MiB, ` +
                  `which invalidates offsets issued before that. The output below resumes from ` +
                  `the earliest byte that still exists. For a job this size, write it to a file ` +
                  `on the host and read that instead of relying on the transcript.`,
              }),
          ...(result.offsetBeyondEnd ? { offset_beyond_end: true } : {}),
          ...(result.omittedBytes === undefined
            ? {}
            : {
                omitted_bytes: result.omittedBytes,
                omitted_resume_from: result.omittedResumeFrom,
                // Reads the durability judgment; does not invent one.
                //
                // This was a flat string asserting the bytes are "NOT lost",
                // while the inline marker in the SAME response — built in core,
                // which knows the log size — said they were "likely to be
                // DESTROYED". A reviewer received both at once, tested it, and
                // found the prose right and the field wrong. That is the
                // dangerous way round: the field is the machine-readable half
                // an agent trusts. It also did not self-correct — the next read
                // carried the same reassuring shape beside a correct
                // `lost_bytes`.
                ...(result.omittedAtRisk ? { omitted_at_risk: true } : {}),
                omitted_note: result.omittedAtRisk
                  ? `${result.omittedBytes} bytes were left out of the middle. This log is near ` +
                    `its trim point, so since=${result.omittedResumeFrom} will PROBABLY return ` +
                    `lost_bytes rather than output — do not plan to collect them later. Write ` +
                    `this job's output to a file on the host instead.`
                  : `${result.omittedBytes} bytes were left out of the middle to keep this ` +
                    `readable. They are on disk as of this call — read them with ` +
                    `since=${result.omittedResumeFrom}, or pass max_bytes: 0 for everything in ` +
                    `one call. A later trim can still discard them.`,
              }),
          note: 'Pass next_offset as `since` on your next read to avoid re-reading this output.',
        });
      }
      // Output block PLUS metadata, like every other tool that returns both.
      //
      // This branch alone returned bare text, so it carried no `next_offset`
      // and no `--- ath ---` trailer — an agent reported both, as one symptom
      // ("the documented round-trip can't be bootstrapped") and one puzzle
      // ("two results had no metadata block at all; I couldn't tell whether
      // that was intentional"). It was not intentional.
      const lines = Number(args.lines ?? 200);
      const tail = await readTail(session, lines);
      // An all-furniture tail is a success with nothing in it. The rule lives in
      // core (see `tailIsAllFurniture`) so the CLI says the same thing.
      return jsonWithOutput(
        {
          session,
          next_offset: tail.nextOffset,
          ...(tail.emptyTail
            ? { empty_tail: true, what_to_do: `These ${lines} lines ${EMPTY_TAIL_ADVICE}` }
            : {}),
          note: 'Pass next_offset as `since` on your next read to get ONLY what is new.',
        },
        tail.output,
      );
    }

    case 'start': {
      const session = String(args.session ?? '');
      const started = await start(session, String(args.command ?? ''));
      return json({
        session: started.session,
        handle: started.handle,
        next_offset: started.offset,
        // "Running in the background" reads as concurrency, and it is not.
        // It is non-blocking for the CALLER but exclusive to the SESSION: the
        // next command here fails with session_busy until this finishes. An
        // agent that tests the difference with a job which happens to finish
        // in one second concludes the session stayed usable, and builds on a
        // wrong model. Say the guarantee, and name the remedy — a second
        // session, not --wait, which would queue behind this instead of
        // running alongside it.
        // Kept to one line. The long form was three lines of boilerplate on
        // every single call — "a small, repeated context tax", mostly warning
        // about a mistake the caller was not making. The guarantee still has
        // to be here, because assuming concurrency is the expensive error.
        note:
          'Session is BUSY until this finishes (work in parallel = second session). ' +
          `Poll with this handle and next_offset (${started.offset}) — that number continues ` +
          `session "${started.session}"'s byte stream, so a NEW job does not start at 0. Pass ` +
          'back whatever you were last given.',
        // Named at the point of DECISION, not the point of failure.
        //
        // `session_busy` already explains itself well when a caller trips it;
        // an agent rated that message best-in-class. But it only arrives after
        // the second dispatch has been refused. The fact that decides whether
        // to dispatch at all — is there another session free right now — was
        // available here and never offered, so the caller had to fail first to
        // learn it. Computed live because a stale name is worse than none.
        parallel_work: await parallelHint(started.session),
        // Always stated, either way.
        //
        // This emitted `launched` only when it was FALSE, so success was an
        // absence and the documented positive signal had nothing to read. Two
        // reviewers in a row inferred success from a later poll instead, one
        // noting the documented field "wasn't there to check". A signal you can
        // only detect by its absence is not a signal.
        launched: started.launched !== false,
        ...(started.logTrimmedBytes ? { log_trimmed_bytes: started.logTrimmedBytes } : {}),
        // A start that could not be confirmed must not read as a start.
        ...(started.launched === false
          ? {
              what_to_do:
                'The command was sent but its frame was not confirmed. That is NOT the same as ' +
                'not running: the handle above may be perfectly valid. ' +
                // The old wording opened with the recovery and buried the check.
                // A reviewer whose 57 MiB job had run fine — exit 0, three
                // seconds — was told to re-issue it, and only avoided running
                // it twice by reading the pane on its own initiative. Advice
                // that costs you a heavy job when followed literally is worse
                // than no advice, so the check now comes first and the re-issue
                // last, gated on what the check says.
                'FIRST, CHECK — do not re-send anything yet: `poll` this handle, or `read` the ' +
                'session. If the command is running or already finished, nothing is wrong ' +
                'except this flag, and re-sending would run it a second time. ' +
                'ONLY IF the pane shows an error like "__ath: command not found", or `poll` ' +
                'never advances, is the start genuinely lost — then `run` a trivial command ' +
                '(`echo ok`) to re-arm the helper, and re-issue this start.',
            }
          : {}),
        ...(started.warning ? { warning: started.warning } : {}),
      });
    }

    case 'poll': {
      const session = String(args.session ?? '');
      const result = await poll(
        session,
        String(args.handle ?? ''),
        Number(args.since ?? 0),
        args.max_bytes === undefined ? undefined : Number(args.max_bytes),
      );
      const payload: Record<string, unknown> = {
        session: result.session,
        handle: args.handle,
        done: result.done,
        next_offset: result.nextOffset,
        state: result.state,
      };
      // The same caveat `run` carries, withheld here until now — which is the
      // worse way round. `poll` is what you call after being AWAY, so an
      // unqualified exit code is least likely to be questioned exactly here. A
      // reviewer polled a job ending in `; date`, got `exit_code: 0` with no
      // caveat, and noted that an agent which had learned "the hub flags this
      // for me" would be walked into the trap by the flag's absence.
      // The log is near its ceiling, whether or not the cap fired.
      //
      // This warning used to ride only on the omission marker, so `read` was
      // silent when nothing was elided — a reviewer read at an offset, got the
      // neutral house note, and the very next poll at the SAME offset reported
      // 49 MB about to be destroyed. `read --tail` is the cheap progress glance
      // the docs recommend for long jobs, which made the recommended way to
      // watch a big job the way that would not warn you it was eating itself.
      {
        const near = logNearTrim(await logSizeBytes(session).catch(() => 0));
        if (near !== undefined) {
          payload.log_near_trim_bytes = near;
          payload.log_near_trim_note = logNearTrimNote(near);
        }
      }
      // "Is it alive and how far in", as one field instead of two to combine.
      //
      // A reviewer named this as the single thing they would change: the answer
      // lived in a climbing next_offset plus running_for_seconds, while the
      // OUTPUT slot — where instinct reaches — returned a truncation marker and
      // an arbitrary line from mid-stream. "The information is all there; it's
      // just not where instinct reaches for it."
      if (result.progress) {
        const p = result.progress;
        payload.progress = {
          bytes: p.bytes,
          seconds: p.seconds,
          bytes_per_second: p.bytesPerSecond,
          // Say WHAT produced it. `progress.bytes` is measured from this
          // command's start offset; `next_offset` is the session-lifetime
          // counter and includes every earlier command. A reviewer got
          // "56 MiB produced in 82s" beside "next_offset": 76265130 for the
          // same job and had to work out which was which — 58,395,274 against
          // 76,265,130, the gap being a run they had killed earlier. Both
          // numbers were right and neither said what it counted. That was the
          // one and only thing in their audit they had to derive rather than
          // read.
          summary: `${fmtBytes(p.bytes)} from THIS command in ${p.seconds}s (${fmtBytes(
            p.bytesPerSecond,
          )}/s) — next_offset counts the whole session, so the two differ`,
        };
      }
      if (result.exitCodeCovers) payload.exit_code_covers = result.exitCodeCovers;
      if (result.exitCodeShortNote) payload.exit_code_note = result.exitCodeShortNote;
      // A resize replayed the screen into this slice; first, so a gone command
      // or a dropped link below still says what matters more. The advice goes by
      // the REASON, so a later cause of doubt cannot inherit the wrong one.
      if (result.captureIncomplete) {
        payload.capture_incomplete = true;
        if (result.captureRepainted) payload.what_to_do = REPAINT_ADVICE;
      }
      if (result.commandGone) {
        payload.command_gone = true;
        payload.what_to_do = result.commandGoneNote;
      }
      // Output that is GONE, said out loud.
      //
      // A session log is rewritten to its last 8 MiB once it passes 32 MiB,
      // which invalidates every offset issued before that. The only signal
      // used to be an empty `output` and a `next_offset` SMALLER than the
      // `since` that was passed — an agent following a 46 MB job read that as
      // "no new output", and ~38 MB of its results were gone under a
      // documented promise that nothing would be.
      // Same judgment `read` carries: the resume offer may already be void.
      if (result.omittedAtRisk) payload.omitted_at_risk = true;
      // How much was elided and where to get it — as DATA, not only as prose
      // inside the output.
      //
      // `read` published these and `poll` did not, so a caller following a long
      // job through poll saw a bracketed marker in the text and had no field to
      // act on. The same asymmetry `run` had until it was fixed, one tool over.
      if (result.omittedBytes !== undefined) {
        payload.omitted_bytes = result.omittedBytes;
        payload.omitted_resume_from = result.omittedResumeFrom;
      }
      if (result.lostBytes !== undefined) {
        payload.lost_bytes = result.lostBytes;
        payload.lost_note =
          `${result.lostBytes} bytes of this command's output were TRIMMED AWAY before this ` +
          `call and cannot be recovered: the log is rewritten to its last 8 MiB once it passes ` +
          `32 MiB. The output below resumes from the earliest byte that still exists. A job ` +
          `this chatty should write to a file on the host and be read from there — the ` +
          `transcript is not durable storage.`;
      }
      // A dropped remote link, said plainly instead of counted forever.
      // Reported on every poll while it differs, because an agent parsing
      // columns mid-job needs it then, not in a summary after the fact.
      if (result.paneWidthChanged) {
        payload.pane_width_changed = result.paneWidthChanged;
        payload.width_note = widthNote(result.paneWidthChanged);
      }
      if (result.remoteDisconnected) {
        payload.remote_disconnected = true;
        payload.what_to_do = REMOTE_DROPPED_ADVICE;
      }
      if (result.shellExited) {
        payload.shell_exited = true;
        payload.what_to_do = result.shellExitedNote ?? SHELL_EXITED_ADVICE;
      }
      if (result.offsetBeyondEnd) {
        payload.offset_beyond_end = true;
        payload.offset_note =
          'The `since` you passed is past the end of this log, so nothing could be returned. ' +
          'The session was recreated, purged, or this handle belongs to an earlier incarnation. ' +
          'Read with no `since` to get a fresh offset.';
      }
      // Say what is known, in the terms it is known in.
      //
      // The previous version withheld a number whenever the bracket was wide,
      // and told the caller "nobody looked while this was running" — to an
      // agent that HAD polled mid-run and been answered. That statement was
      // false about their own session, and it discarded the bracket, which is
      // the actual answer: "between 26 and 60 seconds" is information.
      // `exact` no longer implies "still running".
      //
      // It used to: the only exact figure available was "how long since I
      // started it", which is a duration-so-far. Now a finished command can
      // report its OWN measurement, taken by the shell that ran it, so the
      // label has to come from `done` rather than from the precision.
      // Mislabelling a finished 6-second job as `running_for_seconds` would be
      // a new way to be wrong about the same field.
      if (result.elapsedSeconds !== undefined) {
        if (result.done) {
          payload.took_seconds = result.elapsedSeconds;
        // Wall time, which for a command that PARKED includes however long the
        // human took. A reviewer saw `took_seconds: 741` for `sudo -v` and
        // called it "strange for a command that did nothing but wait" —
        // correct, and worth saying rather than leaving them to work out why a
        // one-second command took twelve minutes.
        if (result.elapsedSeconds > 120 && /sudo|ssh|gpg|passphrase/i.test(String(args.command ?? ''))) {
          payload.timing_note =
            'Wall time, including any period this sat at a prompt waiting for a person. It is ' +
            'not how long the command spent working.';
        }
          if (result.elapsedExact) {
            payload.timing_note =
              'Measured by the shell that ran the command, not estimated by the hub.';
          }
        } else {
          payload.running_for_seconds = result.elapsedSeconds;
        }
      } else if (result.elapsedLowerSeconds !== undefined) {
        payload.ran_between_seconds = [result.elapsedLowerSeconds, result.elapsedUpperSeconds];
        payload.timing_note = result.elapsedObserved
          ? 'A bracket, not a measurement: the shell running this did not time it, ' +
            'so this is only when the hub looked — it was still running at one check and done by ' +
            'the next. Poll more often for a tighter figure.'
          : `Upper bound only. The 0 is because nothing ever saw it running; the ` +
            `${result.elapsedUpperSeconds}s is simply how long ago YOU started it — this check ` +
            `is the first look, so all that is known is that it finished somewhere in between. ` +
            `Poll while a job runs if you need its duration.`;
        // Both branches above tell the caller to poll harder, which makes the
        // bracket tighter and never exact — the hub can only report when it
        // LOOKED. A command that timestamps itself is measured by the machine
        // running it, so it does not depend on this tool's cadence at all.
        payload.timing_note +=
          ' For an exact figure, time it inside the command itself — the hub can only report when it looked.';
        if ((result.elapsedUpperSeconds ?? 0) <= 2) {
          payload.what_to_do =
            'This finished within a couple of seconds. If you started it expecting long-running ' +
            'work, it did NOT do what you meant — check the output before treating it as done.';
        }
      }
      if (result.warning) payload.warning = result.warning;
      if (result.done) payload.exit_code = result.exitCode;
      if (result.needsInput && !result.done) {
        payload.needs_input = true;
        Object.assign(payload, handoff(result.session, args.handle as string));
      }
      // Output as its own block, same as `run` — it was folded into the JSON
      // here, so a long job's output came back escaped while the identical
      // output from `run` came back raw.
      return jsonWithOutput(payload, result.output, 'window');
    }

    case 'send': {
      // Same guard as run(): never type into the local shell what was meant
      // for another machine.
      await assertRemoteConnected(args.session as string);
      const session = String(args.session ?? '');
      // Literal text, which this surface could not send at all.
      //
      // `keys` splits on whitespace and treats every word as a tmux key NAME,
      // so typing a command into an interactive program was impossible here — a
      // reviewer had to shell out to the CLI's `ath send --text`. The CLI has
      // had it all along; the MCP schema simply never exposed it.
      if (args.text !== undefined) {
        if (args.keys !== undefined) {
          return text('Give exactly one of `keys` or `text`, not both.', true);
        }
        const literal = String(args.text);
        // Same guard the CLI applies: arbitrary text typed into a password
        // field becomes a failed login attempt, and enough of those lock an
        // account.
        await assertNotCredentialPrompt(session);
        // Return is always pressed, exactly as the CLI's `--text` does. Matching
        // it is the point: a surface that differs in a detail like this is the
        // divergence these rounds keep finding, and there is no no-Return mode
        // on the other side to be consistent with.
        await sendLine(session, literal);
        return text(
          `Typed ${literal.length} characters into "${session}" and pressed Return. ` +
            'Use the read tool to see the effect.',
        );
      }
      const keys = String(args.keys ?? '').split(/\s+/).filter(Boolean);
      if (keys.length === 0) return text('No keys given. Pass `keys` (tmux key names) or `text` (literal).', true);
      await sendKeys(session, keys);
      return text(`Sent ${keys.join(' ')} to "${session}". Use the read tool to see the effect.`);
    }

    case 'request_human': {
      const session = String(args.session ?? '');
      const reason = String(args.reason ?? 'input needed');
      // BIND the request to the command it is about.
      //
      // Filed with no handle, a request had nothing to check itself against,
      // so it could never be resolved and sat in the queue reading "blocked —
      // needs you" long after the command it described had succeeded. The
      // session's in-flight command is what the human is being asked about, so
      // carry its handle: that is what lets the outcome be collected, and what
      // lets the request clear itself once the command ends.
      const handle = await activeHandle(session);
      const parked = await get(session)
        .then((s) => s.state === 'needs-input')
        .catch(() => false);

      // Do not file a SECOND request for the same prompt.
      //
      // A command that hits a wall already files one automatically; the tool
      // exists to add an editor notification on top. An agent that reads
      // "call request_human" as "no request exists, create one" produced a
      // duplicate for a single prompt — the message has been fixed, but the
      // operation should be idempotent regardless, because two entries for
      // one prompt is a queue that lies about how much is owed.
      const existing = (await listRequests().catch(() => [])).find(
        (r) => r.session === session && r.handle === handle && handle !== undefined,
      );
      if (existing) {
        // Keep the caller's reason instead of dropping it on the floor.
        //
        // A parked command files its own request first, so an agent explaining
        // WHY it needs the password arrives second and used to be answered
        // with `already_open: true` and silence. The human was then asked for
        // a credential with no statement of what it was for.
        const merged = await augmentRequestReason(existing.id, reason).catch(() => undefined);
        return json({
          requested: true,
          session,
          ...handoff(session, handle),
          id: existing.id,
          already_open: true,
          ...(merged && merged.reason !== existing.reason
            ? { reason_added: true, reason: merged.reason }
            : {}),
          note:
            'A request for this command was already open, so nothing new was filed. The human ' +
            'has been notified. Tell them what is needed and stop.',
        });
      }

      const request = await requestHuman(session, reason, 'agent', handle, parked);
      return json({
        requested: true,
        id: request.id,
        session,
        ...handoff(session, handle),
        note:
          'The human has been notified in their editor with a button that attaches them to this ' +
          'session.',
      });
    }

    case 'requests': {
      await notePrompts().catch(() => undefined);
      await reapResolvedRequests().catch(() => undefined);
      const only = args.session === undefined ? undefined : String(args.session);
      const all = (await listAllRequests()).filter((r) => only === undefined || r.session === only);
      if (all.length === 0) {
        // "Nothing is waiting on a human" is three different states wearing one
        // sentence — never asked, already answered, or abandoned — and an agent
        // read it moments after a human had typed a password. Say which.
        const where = only === undefined ? '' : ` in "${only}"`;
        return text(
          `No requests exist${where}, open or recently resolved. That means none was ever ` +
            `filed — NOT that one was answered. If you are checking whether a human answered a ` +
            `command, use the \`poll\` tool with that command's handle: its exit code is the ` +
            `answer. A resolved request would still be listed here for an hour.`,
        );
      }
      const rows = [];
      for (const r of all) {
        // A LISTING must not settle the width notice. This polls every open
        // handle only to fill in a status column, and consuming here deleted
        // the resize for each of those sessions with nobody printing it.
        const res = r.handle
          ? await poll(r.session, r.handle, 0, undefined, { consumeNotices: false }).catch(
              () => undefined,
            )
          : undefined;
        const code = res?.done ? (res.exitCode ?? null) : null;
        const interrupted = code === 130 || code === 143;
        rows.push({
          id: r.id,
          session: r.session,
          asked_for: r.reason,
          // "Finished" is not "answered": Ctrl-C at a prompt also produces an
          // exit code. Report the outcome and let the reader judge.
          // Resolved used to short-circuit to the bare word "resolved", which
          // threw away the exit code — the one thing a caller checking "did
          // they answer?" actually needs. Report the OUTCOME either way and let
          // `resolved` be a suffix, not a replacement.
          // Never claim "answered" from an exit code alone. An agent Ctrl-C'd
          // its own `sudo id` and this said `answered — exit 1`, because sudo
          // traps SIGINT and exits 1 rather than 130. Believing that means
          // believing a credential was supplied.
          status: res?.done
            ? interrupted
              ? `NOT answered — interrupted (exit ${code})${r.resolvedAt ? ', resolved' : ''}`
              : code === 0
                ? `done — exit 0${r.resolvedAt ? ', resolved' : ''}`
                : `finished — exit ${code}, NOT proof anyone answered${r.resolvedAt ? ', resolved' : ''}`
            : r.resolvedAt
              ? 'resolved without a recorded outcome'
              : 'waiting for a human',
          ...(r.handle && res?.done ? { collect_with: { session: r.session, handle: r.handle } } : {}),
        });
      }
      return json(rows);
    }

    case 'await_human': {
      const session = String(args.session ?? '');
      const seconds = args.timeout_seconds ?? AWAIT_DEFAULT_SECONDS;
      if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return text('Invalid timeout_seconds.', true);
      const waitMs = Math.min(Math.max(seconds, 5), AWAIT_MAX_SECONDS) * 1000;
      const deadline = Date.now() + waitMs;
      // Whether this wait ever saw a credential prompt. See its use below: it
      // decides whether the sudo-timestamp paragraph belongs in the answer.
      let parkedDuringWait = false;
      let handle = args.handle === undefined ? undefined : String(args.handle);
      // Where the handle comes from when the caller did not pass one.
      //
      // Prefer a live dispatch to older resolved requests. The fallback
      // remains useful when the human answered just before this call.
      let handleSource = 'you passed it';
      if (!handle) {
        // RESOLVED requests count, and are in fact the better evidence.
        //
        // This filtered to OPEN requests only — so the instant a human answered
        // and the request was marked resolved, the one record that proved they
        // had answered became invisible here. The lookup then fell through to
        // the log, which handed back the human's own open prompt frame, and the
        // tool reported "still_waiting" at a prompt that had been answered and
        // a command that had exited 0. The agent believed the password had not
        // been typed and moved on to other work.
        //
        // A request resolved seconds ago is exactly what this is looking for.
        handle = await activeHandle(session);
        const mine = (await listAllRequests().catch(() => []))
          .filter((r) => r.session === session && r.handle)
          .sort((a, b) => (a.resolvedAt ?? a.createdAt) - (b.resolvedAt ?? b.createdAt));
        handleSource = handle ? 'the active command' : mine[mine.length - 1]?.resolvedAt
          ? 'a request for this session that has since been answered'
          : 'the open request for this session';
        handle ??= mine[mine.length - 1]?.handle;
        if (!handle) {
          handle = await latestHandle(session).catch(() => undefined);
          handleSource = 'the last command framed in this session';
        }
      }
      if (!handle) {
        return json({
          outcome: 'nothing_pending',
          wake_delivery: 'none',
          note:
            `Nothing in "${session}" has a command to wait on. If you started one with \`start\`, ` +
            `pass its handle.`,
        });
      }
      // Never let one slow call swallow the deadline. `poll` shells out to
      // tmux; if that stalls, an unguarded await sits inside it forever and the
      // deadline below is never even evaluated. Racing each attempt against the
      // remaining time means the tool always returns something.
      const withDeadline = async <T>(p: Promise<T>): Promise<T | undefined> => {
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            p.catch(() => undefined),
            new Promise<undefined>((r) => {
              timer = setTimeout(() => r(undefined), Math.max(1, deadline - Date.now()));
            }),
          ]);
        } finally { if (timer) clearTimeout(timer); }
      };

      for (;;) {
        signal.throwIfAborted();
        const snapshot = await withDeadline(get(session));
        const alive = snapshot !== undefined;
        if (!alive && Date.now() < deadline) {
          // A saved terminal result outranks the later disappearance of its session.
          const saved = await withDeadline(waitCompletion(session, handle, 0));
          if (!saved) return json({ session, handle, outcome: 'observer_error', exit_code: null,
            wake_delivery: 'none', note: completionTimeoutNote() });
          return json({ ...saved,
            ...(saved.outcome === 'unknown_handle' ? { outcome: 'session_gone', evidence: 'session_gone' } : {}),
            wake_delivery: 'none' });
        }
        // Sampled every pass: a command that parks and is answered between two
        // polls leaves no trace in either the request list or the final result.
        if (snapshot?.state === 'needs-input') parkedDuringWait = true;
        // max_bytes, because this is now recommended for ANY long job.
        //
        // Widening the advice without widening the contract is what broke here:
        // the description says to use this "for ANY started job instead of
        // polling in a loop, including ordinary long ones", and a reviewer did
        // exactly that on a checksum job. It returned 65,993 characters and
        // overflowed their harness — "the one read surface newly recommended
        // for loud jobs is the only one with no volume control". `poll` and
        // `read` have taken max_bytes all along.
        const res = await withDeadline(
          poll(
            session,
            handle,
            Number(args.since ?? 0),
            args.max_bytes === undefined ? undefined : Number(args.max_bytes),
          ),
        );
        if (res?.done) {
          const code = res.exitCode;
          const classification = classifyCompletion(res);
          // Was a person ever actually needed here? Read BEFORE the resolved
          // requests are reaped, because reaping is what would erase the
          // evidence. `needsInput` catches the case where the command parked and
          // was answered inside a single call, leaving no request to find.
          const credentialWasInPlay =
            parkedDuringWait ||
            res.needsInput === true ||
            (await listRequests().catch(() => []))
              .some((r) => r.session === session && (!args.handle || r.handle === handle));
          await reapResolvedRequests(session).catch(() => undefined);
          // Same trap as the requests listing: sudo traps SIGINT and exits 1,
          // so an interrupted credential prompt never shows 130/143. Only
          // exit 0 is safe to state positively.
          const interrupted = code === 130 || code === 143;
          const answered = classification.outcome === 'done';
          return jsonWithOutput(
            {
              ...classification,
              wake_delivery: 'none',
              exit_code: code,
              // The resize a human caused by attaching, surfaced HERE.
              //
              // This call runs `poll` internally, and `poll` CONSUMES the width
              // notice once the command is done. `await_human` did not publish
              // it, so the one call that follows a human attaching swallowed the
              // very signal that a human attached — and every later `run` saw an
              // already-settled baseline and said nothing.
              //
              // Four reviewers reported the silence. The mechanism tested clean
              // every time I checked it in isolation, because in isolation
              // nothing had eaten the notice first. The sequence that breaks it
              // is the ordinary one: park on sudo, human attaches and answers,
              // call await_human, then keep working.
              ...(res.paneWidthChanged ? { pane_width_changed: res.paneWidthChanged } : {}),
              ...(res.paneWidthChanged
                ? {
                    width_note:
                      `The pane was resized from ${res.paneWidthChanged.from} to ` +
                      `${res.paneWidthChanged.to} columns — attaching does that. Anything you ` +
                      `parse by COLUMN position from here on is being formatted to the new ` +
                      `width; prefer whitespace-splitting or an explicit --width.`,
                  }
                : {}),
              session,
              handle,
              handle_from: handleSource,
              // An agent called this "a handle I never created and do not
              // fully understand". Saying where it came from was not enough
              // without saying what it IS.
              ...(args.handle === undefined
                ? {
                    handle_note:
                      'The hub mints a handle for every command it frames, including ones you ran ' +
                      'with `run` rather than `start` — so this identifies a command you did issue, ' +
                      'even though you were never handed the id. It is valid until the session ends, ' +
                      'and polling a finished one returns its result again rather than an error.',
                  }
                : {}),
              next_offset: res.nextOffset,
              // Say that the credential is now cached, rather than leaving it
              // to be guessed — but do NOT name a duration.
              //
              // This said "~15 min" for a long time. The exact figure was never
              // the point: `timestamp_timeout` is a per-machine sudoers setting
              // — the two hosts this was developed against are 5 and 15 — so
              // ANY number stated here is a guess wearing the clothes of a
              // fact. An agent laid out its session plan around the 15,
              // confirmed elevation with `sudo -n true`, and had the very next
              // privileged command prompt anyway. Saying nothing about the
              // duration is strictly better than saying something plannable.
              // Duration, because the new advice costs it otherwise.
              //
              // `poll` returns `took_seconds` with its "measured by the shell"
              // provenance; this returned outcome and exit code and no timing,
              // so a reviewer following the new guidance had to make a second
              // call to get back what the old route gave them for free.
              ...(res.elapsedSeconds === undefined ? {} : { took_seconds: res.elapsedSeconds }),
              // The credential paragraph only when a credential was in play.
              //
              // It rode every answered outcome, so a `shasum` pipeline came back
              // with a paragraph about timestamp_timeout. The reviewer named the
              // cause exactly: "the tool was generalised; the note wasn't
              // conditionalised". Established by evidence — a request was filed
              // for this session, or the command actually parked — never assumed
              // from the fact that `await_human` was the tool that was called.
              ...(answered && credentialWasInPlay
                ? {
                    note:
                      'If that was a sudo password, its timestamp is now cached for THIS ' +
                      'session, per-tty — another session will still prompt. You cannot know ' +
                      'how long it lasts and must not plan around it: timestamp_timeout is a ' +
                      'local sudoers setting that differs between machines and may be 0. ' +
                      'Confirm with `sudo -n true` immediately before each privileged command ' +
                      'you rely on, never from elapsed time. The password itself is NOT in ' +
                      'the session log (a prompt echoes nothing), so there is nothing to purge.',
                  }
                : answered
                  ? {
                      note:
                        'This finished on its own — nothing here was waiting on a person, and no ' +
                        'request was filed. `await_human` works as a plain "tell me when this ' +
                        'is done", which is what happened.',
                    }
                  : {
                      note:
                        `The command ended with exit ${code}. That is NOT proof a human answered: a ` +
                        'wrong password, an interrupt, and the command failing on its own all look ' +
                        'the same from here. Read the output before assuming you have elevation.',
                    }),
            },
            res.output,
          );
        }
        if (Date.now() >= deadline) {
          return json({
            outcome: 'still_waiting',
            ...(parkedDuringWait ? { handoff: { session, handle } } : {}),
            session,
            handle,
            wake_delivery: 'none',
            note: completionTimeoutNote(),
          });
        }
        await new Promise((r) => setTimeout(r, Math.min(1000, Math.max(0, deadline - Date.now()))));
      }
    }

    case 'wait': {
      const session = String(args.session ?? '');
      // Bounded, and it does NOT wait out a human prompt.
      //
      // A session parked on a password will never go idle on its own, so
      // blocking on it burns the whole timeout and then reports a timeout —
      // hiding the one fact the caller needed. Report the prompt immediately
      // instead; that is a handoff, not a delay.
      const limit = Math.min(Math.max(Number(args.timeout_seconds ?? 60), 1), 300);
      const deadline = Date.now() + limit * 1000;
      // An idle-LOOKING pane is not proof the command finished.
      //
      // `pane_current_command` names the foreground process, and a shell script
      // runs as `bash`, which classifies as an idle shell. This returned `idle`
      // twice during a `brew install` — Homebrew's `brew` being a `#!/bin/bash`
      // script — while `poll`, which reads the exit marker, correctly said busy.
      // An agent that trusts the first answer acts on a half-finished install.
      //
      // With a handle the marker settles it outright. Without one the answer
      // can be `unknown` — a chatty command outruns the scan window — and that
      // is reported rather than rounded to idle, because rounding it is how
      // this bug looked fixed while a 93 KB build still answered `idle` with
      // half a minute to run. See `lastCommandEvidence`.
      const handle = typeof args.handle === 'string' && args.handle ? args.handle : undefined;
      // Keep the command's OWN result, not just whether it is over.
      //
      // `wait` answered "is it done?" and then returned the SESSION's last
      // exit code — a different question, and stale or absent for a command
      // nobody polled. An agent that waited on a 188-second job got
      // `verified: true` and nothing usable, then had to call `poll` to learn
      // the outcome of the thing it had just been told was finished. The end
      // marker carries the code and the shell's own duration; read them here.
      let outcome: CommandOutcome | undefined;
      const evidence = async (): Promise<'running' | 'finished' | 'unknown'> => {
        if (handle === undefined) return lastCommandEvidence(session).catch(() => 'unknown');
        outcome = await commandOutcome(session, handle).catch(() => undefined);
        return outcome?.finished ? 'finished' : 'running';
      };
      // How it ended when it wrote no end marker, said here rather than left
      // for a `poll` to find: its shell exited (with the code ssh carried, on a
      // remote session), or the link dropped.
      const endedBy = (): Record<string, unknown> =>
        outcome?.ended === 'remote-dropped'
          ? { remote_disconnected: true, what_to_do: REMOTE_DROPPED_ADVICE }
          : outcome?.ended
            ? {
                shell_exited: true,
                what_to_do: outcome.ended === 'remote-exited' ? REMOTE_EXITED_ADVICE : SHELL_EXITED_ADVICE,
              }
            : {};
      for (;;) {
        const s = await get(session).catch(() => undefined);
        if (!s) return json({ session, outcome: 'session_gone' });
        if (s.state === 'needs-input') {
          return json({
            session,
            outcome: 'needs_human',
            last_command: s.lastCommand,
            ...handoff(session, await activeHandle(session, handle)),
          });
        }
        // A dead pane runs nothing, whatever the markers say.
        if (s.paneDead) {
          if (handle) await evidence();
          return json({
            session,
            outcome: 'idle',
            verified: true,
            ...(outcome?.exitCode === undefined ? {} : { exit_code: outcome.exitCode }),
            ...endedBy(),
            last_command: s.lastCommand,
            last_exit_code: s.lastExitCode,
            ...(s.lastCommand && compoundExitCaveat(s.lastCommand, s.remoteOs)
              ? { last_exit_code_covers: compoundExitCaveat(s.lastCommand, s.remoteOs) }
              : {}),
          });
        }
        if (s.state === 'idle') {
          const seen = await evidence();
          if (seen !== 'running') {
            return json({
              session,
              outcome: 'idle',
              // From the handle's own marker when we have one, so the caller
              // does not need a second call to learn what it just waited for.
              ...(outcome?.exitCode === undefined ? {} : { exit_code: outcome.exitCode }),
              ...endedBy(),
              // The same caveat `run` and `poll` carry, and for the same reason.
              //
              // `wait` presented `exit_code` with nothing qualifying it, so a
              // reviewer whose command ended in `echo BULK2_DONE` was handed
              // exit 0 that belonged to the echo, not the pipeline in front of
              // it. Their words: "an agent that trusted it would believe a
              // failed shasum pipeline succeeded". They sidestepped it by
              // reconciling line counts; the field was, as they put it, "more
              // reassuring than it is entitled to be".
              //
              // Missed by scripts/parity.js because that checker enumerated
              // run, poll and start and never looked at `wait` — a hole in the
              // coverage list, which is exactly how a shape-1 defect gets
              // through after the checker exists. `wait` and `read` are in it
              // now.
              ...(s.lastCommand && compoundExitCaveat(s.lastCommand, s.remoteOs)
                ? { exit_code_covers: compoundExitCaveat(s.lastCommand, s.remoteOs) }
                : {}),
              ...(outcome?.seconds === undefined ? {} : { took_seconds: outcome.seconds }),
              // Say WHICH of the two idles this is. `false` means the pane
              // looked idle and nothing could confirm it — the exact answer
              // that sent an agent off to act on a half-finished install.
              verified: seen === 'finished',
              last_command: s.lastCommand,
              // The SESSION's last recorded code — not necessarily the command
              // you waited on. `exit_code` above, when present, is that one.
              last_exit_code: s.lastExitCode,
              ...(s.lastCommand && compoundExitCaveat(s.lastCommand, s.remoteOs)
                ? { last_exit_code_covers: compoundExitCaveat(s.lastCommand, s.remoteOs) }
                : {}),
              ...(seen === 'unknown'
                ? {
                    unverified_because:
                      'No exit marker for this session was in the scan window — a command that ' +
                      'prints a lot pushes its own marker out of it. This is the pane\'s answer, ' +
                      'not the command\'s. If you started this with `start`, call again passing ' +
                      'its `handle` for a definitive one.',
                  }
                : {}),
            });
          }
        }
        if (Date.now() >= deadline) {
          // Carry PROGRESS, so the instrument that blocks is not the one that
          // tells you least.
          //
          // A reviewer's 482-second job needed two `wait` calls, the first
          // spending 300 blocking seconds to return `still_running` with no
          // basis for choosing when to call again — "the progress data that
          // would inform that choice lives on poll". It does; there is no reason
          // it cannot be here too, and a caller that has just spent five minutes
          // blocked has earned more than a status word.
          // Peeked for `progress` alone, so it must not consume: this runs in
          // the still-running branch, where `poll` would not settle the notice
          // anyway — unless the command finished in the gap between the wait
          // timing out and this call, which is exactly the moment a human who
          // just attached would be missed.
          const waitProgress = handle
            ? await poll(session, handle, 0, 1, { consumeNotices: false })
                .then((r) => r.progress)
                .catch(() => undefined)
            : undefined;
          return json({
            session,
            outcome: 'still_running',
            ...(waitProgress
              ? {
                  progress: {
                    bytes: waitProgress.bytes,
                    seconds: waitProgress.seconds,
                    bytes_per_second: waitProgress.bytesPerSecond,
                  },
                }
              : {}),
            last_command: s.lastCommand,
            // `state` is reported because it can legitimately read `idle` here:
            // a foreground shell script looks like a shell at a prompt, and the
            // exit marker is what kept this loop going. A caller comparing this
            // against `ls` would otherwise think one of them was lying.
            state: s.state,
            note:
              `Still running after ${limit}s. Call again, or poll with the handle from ` +
              `\`start\`.`,
          });
        }
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    case 'width': {
      const session = String(args.session ?? '');
      const applied = await setWidth(session, Number(args.columns));
      const s = await get(session).catch(() => undefined);
      return json({
        session,
        pane_width: applied,
        note:
          'Re-asserted, not fixed: `window-size latest` means the next client to attach sets it ' +
          'again. Check `pane_width` in `list` if a later result looks cut differently.',
        ...(s?.remote ? { remote: s.remote } : {}),
      });
    }

    case 'purge': {
      const session = String(args.session ?? '');
      // Exposed over MCP after two agents reported the same thing: told to
      // leave nothing behind, they could not, because the one command that
      // erases the transcript existed only on the CLI. Withholding it was a
      // deliberate call — discarding a record is a human's decision — but an
      // agent that has been INSTRUCTED to clean up is carrying out the human's
      // decision, not substituting its own. It still cannot reach anyone
      // else's data: one named session, transcript only.
      const { bytes, survives } = await purgeLog(session);
      // The request records too, exactly as the CLI does.
      //
      // This called `purgeLog` alone, so over MCP the one command you run after
      // a secret lands left `requests/` intact — and its `reason` quotes the
      // command verbatim, which is the entire reason purge was widened to cover
      // it. The CLI got that fix through its own call site; this surface kept
      // the old behaviour AND described it with the old sentence.
      const requestsCleared = await purgeSessionRequests(session).catch(() => 0);
      return json({
        session,
        bytes_discarded: bytes,
        requests_cleared: requestsCleared,
        cleared:
          'the session transcript and its request records — the two places a command is ' +
          'stored word for word',
        still_on_disk: survives.map((a) => ({ path: `~/.ath/${a.name}`, holds: a.holds })),
        note: 'Run the `doctor` tool for the complete list, including what nothing removes.',
      });
    }

    case 'doctor': {
      const rows = [];
      for (const a of ATH_ARTIFACTS) {
        rows.push({
          path: `~/.ath/${a.name}`,
          holds: a.holds,
          removed_by_purge: a.purged,
          bounded: a.bounded,
        });
      }
      const doctorStale = buildStaleness();
      // Including servers OTHER than this one: a machine can be running several,
      // and a reviewer found three, of which the one serving them was stale.
      const doctorServers = await staleServers();
      return json({
        ...(doctorStale ? { stale_build: staleBuildNote(doctorStale) } : {}),
        ...(doctorServers.length ? { stale_servers: await staleServersReport(doctorServers) } : {}),
        this_server: thisServer(),
        // The remote-host disclosure, which this surface has NEVER carried.
        //
        // A reviewer noticed `doctor --artifacts` was "richer on the CLI" and
        // listed the remote paragraph as one of the differences. They were
        // right, and it is the worst field to be missing here: this is the
        // surface the skill file tells agents to prefer, and the paragraph is
        // what an agent reads to answer "what did you leave on my machine?".
        // Its accuracy has been corrected twice; both corrections went to the
        // CLI, because that was the only place it existed.
        remote_footprint: REMOTE_FOOTPRINT.join(' '),
        root: ATH_HOME,
        artifacts: rows,
        note: '`purge` clears only the entry marked removed_by_purge, and only for one session.',
      });
    }

    case 'unpin': {
      const session = String(args.session ?? '');
      await setPinned(session, false);
      return json({
        session,
        pinned: false,
        note: `"${session}" can now be killed. Re-pin from the CLI with \`ath pin ${session}\`.`,
      });
    }

    case 'kill': {
      const session = String(args.session ?? '');
      // Deliberately never forced. A pin is how the human sharing this
      // terminal says "not this one"; an agent that could override it would
      // make the pin meaningless.
      const attached = await get(session)
        .then((x) => x.attached)
        .catch(() => 0);
      await kill(session);
      const note = attachedClientsNote(attached);
      // "Destroyed" is not the whole truth while the transcript is still there.
      // An agent told only that is entitled to report the session cleaned up,
      // and it has just left a file holding every byte the session printed.
      const kept = await logSize(session);
      const keptNote = kept
        ? ` The transcript remains at ${logPath(session)} (${kept}); a human can remove it with \`ath purge ${session}\`.`
        : '';
      return text(`Session "${session}" destroyed.${note ? ` ${note}` : ''}${keptNote}`);
    }

    default:
      return text(`Unknown tool: ${name}`, true);
  }
}

/**
 * The transcript's size, human-readable, or empty when there is none.
 *
 * Reported rather than merely mentioned: "a log exists" is easy to skim past,
 * "4.2 MB" is not, and an agent relaying this to its human should be able to
 * convey how much was recorded.
 */
/**
 * What the caller can use for concurrent work, right now.
 *
 * Returns names, not advice: "create another session" is guessable, whereas
 * "hk2 is idle" is a fact the caller cannot obtain without a second call it
 * has no reason to make. Failure is non-fatal — this is a convenience on a
 * successful dispatch, and must never turn one into an error.
 */
async function parallelHint(current: string): Promise<string> {
  try {
    // A session with an OPEN REQUEST is never offered, whatever its state says.
    //
    // Filtering on `state === 'idle'` alone was not enough. Classification
    // reads the pane, and the pane lags: a session that has just been sent
    // `sudo -v` still reads idle until the prompt renders. A cold agent was
    // told a session parked at a password prompt was "idle and usable right
    // now" and said, correctly, that acting on it would have meant typing into
    // the human's password field.
    //
    // An open request is durable state on disk, written the moment a command
    // parks, so it does not race the pane. (`run` and `start` both refuse a
    // live credential prompt anyway, so the worst case was a refusal rather
    // than a leaked keystroke — but a suggestion that has to be rescued by a
    // downstream guard should not be made.)
    const asked = new Set((await listRequests().catch(() => [])).map((r) => r.session));
    const freeSessions = (await list()).filter(
      (s) => s.name !== current && s.state === 'idle' && !s.paneDead && !asked.has(s.name),
    );
    // Whose session is this? Offering someone ELSE'S as your workspace is advice
    // that contradicts the tool's own rule about not touching sessions you did
    // not create.
    //
    // A reviewer was told to work alongside in `zz-load` and `zz-probe` —
    // neither of which it created, both belonging to a concurrent load test
    // running a near-identical job against the same host. It declined, and said
    // the field "should filter to sessions the caller created, or at minimum
    // mark provenance". Taking the suggestion would have landed its audit
    // commands inside another run.
    //
    // `creatorPids` is the ancestor chain recorded at creation, so a shared pid
    // means the same process tree made it. Ours are offered; anything else is
    // named but flagged, because "no session is free" would be its own lie when
    // one plainly is.
    // The OUTERMOST ancestors are shared by everything and prove nothing.
    //
    // Matching on any shared pid classified a concurrent agent's sessions as
    // mine, because both process trees descend from the same editor host —
    // their chain was 20620,20488,20129,67739 and mine 29623,29621,54680,54436,
    // 67739, intersecting only at that last entry. So the first version of this
    // filter, written to stop offering other people's sessions, would have gone
    // on offering them. Caught by running two agents at once rather than by a
    // test, because a single-agent test has nothing to confuse it with.
    //
    // Dropping the outermost two leaves the levels that actually identify a
    // session's creator (a `claude` process and its immediate parent) and
    // discards the shared root. The bias is deliberate: a false "not yours"
    // costs a suggestion, a false "yours" steers an agent into someone else's
    // work, so when the evidence is thin this must answer no.
    //
    // A DEAD creator owns nothing, and refusing its sessions is the expensive
    // mistake — not the cheap one this comment assumed.
    //
    // The bias above was set on the belief that "a false 'not yours' costs a
    // suggestion". It does not. A reviewer opened a session and found three
    // sessions already there from a PREVIOUS run of the same audit, adopted
    // them as the docs say to, used them all session — and was told on every
    // `start`: "No session of YOURS is free. spare, work are idle but belong to
    // someone else — do not run your work there. Create your own with `new`."
    // `list` said `owner: agent` for the same sessions in the same breath.
    //
    // Obeying it would have created a fourth session, split the sudo timestamp
    // across a new TTY, and cost the human a SECOND PASSWORD — which is exactly
    // the failure the session-layout rule exists to prevent. Their verdict:
    // "the one field that actively told me to do the wrong thing."
    //
    // The concurrent-agent protection stays, because that case is real and was
    // found the hard way. What changes is the abandoned case: if none of the
    // levels that identify a session's creator is still running, that creator
    // is gone, the session belongs to nobody, and it is offered — labelled, so
    // an agent knows it is adopting something rather than resuming its own.
    const chain = ancestorPids();
    const identifying = identifyingPids;
    const mine = new Set(identifying(chain));
    const isOurs = (s: { creatorPids?: number[] }): boolean =>
      (s.creatorPids ?? []).some((pid) => mine.has(pid));
    // Only the identifying levels: the outermost ancestors are the shared
    // editor host, which is alive for everyone and would make every session
    // look owned.
    const creatorGone = (s: { creatorPids?: number[] }): boolean =>
      !identifying(s.creatorPids ?? []).some(pidAlive);
    const ours = freeSessions.filter(isOurs).map((s) => s.name);
    const orphanedSessions = freeSessions.filter((s) => !isOurs(s) && creatorGone(s));
    const orphaned = orphanedSessions.map((s) => s.name);
    const theirs = freeSessions
      .filter((s) => !isOurs(s) && !creatorGone(s))
      .map((s) => s.name);
    if (ours.length === 0 && orphaned.length === 0 && theirs.length === 0) {
      return `No other session is free. To run something ALONGSIDE this, create one first (\`new\`) — reusing "${current}" will be refused until this finishes.`;
    }
    // An abandoned session is usable, and saying so is the whole fix: creating
    // a new one instead is what costs the extra credential prompt.
    if (ours.length === 0 && orphaned.length > 0) {
      return (
        `Idle and available for work alongside this: ${orphaned.slice(0, 4).join(', ')}. ` +
        `These were created by an agent run that has since exited, so they belong to nobody ` +
        `now — reuse them rather than creating more, which is also what keeps a sudo ` +
        `timestamp on one TTY.` +
        inheritedContextNote(orphanedSessions.slice(0, 4)) +
        (theirs.length > 0
          ? ` (${theirs.length} other idle session(s) belong to a RUNNING agent and are not offered.)`
          : '')
      );
    }
    if (ours.length === 0) {
      return (
        `No session of YOURS is free. ${theirs.slice(0, 3).join(', ')} ` +
        `${theirs.length === 1 ? 'is' : 'are'} idle but ` +
        `${theirs.length === 1 ? 'belongs' : 'belong'} to someone else — ` +
        `do not run your work there — that agent is still running. Create your own with \`new\`.`
      );
    }
    return (
      `Idle as of this call, for work alongside this: ${ours.slice(0, 4).join(', ')}` +
      `${ours.length > 4 ? `, +${ours.length - 4} more` : ''}. ` +
      `A session can park on a prompt between now and your next call; that is refused, not typed into.` +
      (theirs.length + orphaned.length > 0
        ? ` (${theirs.length + orphaned.length} other idle session(s) are not offered: ` +
          `${theirs.length} belong to a running agent` +
          `${orphaned.length ? `, ${orphaned.length} left behind by an exited one` : ''}.)`
        : '')
    );
  } catch {
    return 'To run something alongside this, use a different session — this one is occupied until it finishes.';
  }
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ['KiB', 'MiB', 'GiB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
}

async function logSizeBytes(session: string): Promise<number> {
  try {
    return (await fsp.stat(logPath(session))).size;
  } catch {
    return 0;
  }
}

async function logSize(session: string): Promise<string> {
  try {
    const { size } = await fsp.stat(logPath(session));
    if (size <= 0) return '';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    let v = size;
    while (v >= 1024 && i < u.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
  } catch {
    return '';
  }
}

async function main(): Promise<void> {
  // The SDK is ESM-only; this package stays CommonJS like the rest of the repo,
  // so it is pulled in with a dynamic import rather than a dual-package build.
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { CallToolRequestSchema, ListToolsRequestSchema } = await import(
    '@modelcontextprotocol/sdk/types.js'
  );

  const server = new Server(
    { name: 'agent-terminal-hub', version: '0.1.0' },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    // `annotations` must be forwarded, not dropped — this map is easy to write
    // as name/description/inputSchema and silently lose them, which is exactly
    // what happened the first time and left every title blank.
    //
    // Titles are still not the whole story, so the NAMES have to read well on
    // their own. Claude Code's CLI builds "<server> - <title> (MCP)" from the
    // title, but its VS Code panel ignores annotations entirely and renders
    // `humanizedServerName [rawToolName]`. That renderer is why the server is
    // registered as `agent_terminal` and the tools are bare verbs: it is the
    // only combination that reads as "Agent Terminal [run]" rather than as an
    // identifier. Renaming either half changes what a human sees there.
    tools: TOOL_DEFINITIONS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...('annotations' in tool ? { annotations: tool.annotations } : {}),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
    const { name, arguments: args } = request.params;
    try {
      return await dispatch(name, (args ?? {}) as Record<string, unknown>, signal);
    } catch (err) {
      if (err instanceof AthError) {
        // Structured so the agent can react rather than just seeing a stack.
        return text(
          JSON.stringify(
            {
              error: err.code,
              message: err.message,
              what_to_do:
                err.code === 'session_gone'
                  ? 'The human killed this session. Do not recreate it silently — say so, and ask ' +
                    'whether to continue in a new one.'
                  : err.code === 'session_busy'
                    ? 'Something is already running there. Use `read` to see it, or pass ' +
                      'wait_for_idle.'
                    : undefined,
            },
            null,
            2,
          ),
          true,
        );
      }
      return text(String(err instanceof Error ? err.message : err), true);
    }
  });

  await server.connect(new StdioServerTransport());
  // stdout is the protocol channel; anything human-facing must go to stderr.
  process.stderr.write('agent-terminal-hub MCP server ready\n');
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
