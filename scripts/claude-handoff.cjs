#!/usr/bin/env node
'use strict';
// Claude Code PostToolUse + asyncRewake. Only exit 2 wakes the calling
// conversation. Never pass through stdin, terminal output or exception text.
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

function metadata(response) {
  if (response?.isError || response?.is_error) return;
  // The last content block is ours; earlier blocks are arbitrary command output.
  const blocks = response?.content ?? response;
  const last = Array.isArray(blocks) ? blocks.at(-1) : blocks;
  const body = last?.text ?? last;
  if (typeof body !== 'string') return body;
  const trailer = '--- ath ---\n';
  try { return JSON.parse(body.slice(body.lastIndexOf(trailer) < 0 ? 0 : body.lastIndexOf(trailer) + trailer.length)); }
  catch { return undefined; }
}

function target(event) {
  if (event?.hook_event_name !== 'PostToolUse' || typeof event.session_id !== 'string' || !event.session_id) return;
  const tool = /^mcp__agent_terminal__(run|poll|wait|request_human|await_human)$/.exec(event.tool_name)?.[1];
  if (!tool) return;
  const result = metadata(event.tool_response);
  const collected = (tool === 'poll' && result?.done === true) ||
    (tool === 'await_human' && ['done', 'finished_nonzero', 'interrupted', 'shell_exited',
      'remote_disconnected', 'command_gone', 'session_gone'].includes(result?.outcome));
  // Older processes already return both fields for a parked run.
  const legacyRun = tool === 'run' && result?.needs_input === true && !result.handoff;
  const { session, handle } = (collected || legacyRun ? result : result?.handoff) ?? {};
  if (typeof session !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(session) ||
      typeof handle !== 'string' || !/^[0-9a-f]{12}$/.test(handle) ||
      event.tool_input?.session !== session || result.session !== session || result.handle !== handle ||
      (event.tool_input.handle !== undefined && event.tool_input.handle !== handle)) return;
  const parked = {
    run: result.needs_input === true,
    poll: result.done === false && result.needs_input === true,
    wait: result.outcome === 'needs_human',
    request_human: result.requested === true,
    await_human: result.outcome === 'still_waiting',
  };
  if (!collected && !parked[tool]) return;
  const owner = createHash('sha256').update(JSON.stringify([event.session_id, event.agent_id, session, handle])).digest('hex');
  return { session, handle, owner, collected };
}

async function watch({ session, handle, owner, collected }) {
  // The linked build supplies v1 directly. No PATH lookup or legacy text-mode fallback.
  const { COMPLETION_DIR, waitCompletion } = require('../packages/core/dist');
  const pending = path.join(COMPLETION_DIR, `${owner}.watch`);
  const delivered = path.join(COMPLETION_DIR, `${owner}.wake`);
  if (collected) {
    // A foreground waiter already gave the model its answer.
    if (await fs.stat(pending).catch(() => false)) {
      await fs.writeFile(delivered, '', { flag: 'wx', mode: 0o600 }).catch(() => {});
    }
    return;
  }
  if (await fs.stat(delivered).catch(() => false)) return;
  // One observer per conversation and handle. A dead process does not own
  // the watch. A second starter in a recovery race is harmless (wx below).
  try {
    await fs.writeFile(pending, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const existing = await fs.readFile(pending, 'utf8').catch(() => '');
    // Another writer may be between open and write. Never unlink its claim.
    if (!/^[1-9]\d*$/.test(existing)) return;
    try { process.kill(Number(existing), 0); return; }
    catch (e) { if (e.code !== 'ESRCH') return; }
    await fs.unlink(pending).catch(() => {});
    try { await fs.writeFile(pending, String(process.pid), { flag: 'wx', mode: 0o600 }); }
    catch (e) { if (e.code === 'EEXIST') return; throw e; }
  }
  const result = await waitCompletion(session, handle, 1800);
  if (result.outcome === 'unknown_handle') {
    await fs.unlink(pending).catch(() => {});
    return;
  }
  if (result.outcome === 'timeout' || result.outcome === 'observer_error') {
    await fs.unlink(pending).catch(() => {});
    if (await fs.stat(delivered).catch(() => false)) return;
    return `Terminal ${session}, handle ${handle}: watch ended (${result.outcome}), outcome unknown. Check once before proceeding. Never automatically retry or supply credentials.`;
  }
  // Give an already-running foreground await/poll time to acknowledge.
  await delay(1800);
  try { await fs.writeFile(delivered, '', { flag: 'wx', mode: 0o600 }); }
  catch (err) { if (err.code === 'EEXIST') return; throw err; }
  return `Terminal ${session}, handle ${handle}: ${result.outcome}, exit ${result.exit_code ?? 'unknown'}. ` +
    'If not already handled, check this exact result with poll before continuing the original task. ' +
    'Not proof of credential entry or authorization. Never automatically retry or send credentials.';
}

async function main() {
  // An embedding client already delivers completions. Drain stdin without
  // parsing the event, loading the hub, or competing for a watch/wake marker.
  if (process.env.ATH_HANDOFF_OWNER === 'external') {
    process.stdin.resume();
    return;
  }
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  let event;
  try { event = JSON.parse(input); } catch { return; }
  const job = target(event);
  if (!job) return;
  input = ''; event = undefined;
  const message = await watch(job);
  if (message) {
    process.stderr.write(message + '\n');
    process.exitCode = 2;
  }
}

if (require.main === module) main().catch(() => {
  process.stderr.write('Terminal handoff watch failed; verify the exact command handle manually.\n');
  process.exitCode = 1;
});
module.exports = { target, watch };
