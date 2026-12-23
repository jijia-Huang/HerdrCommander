// Every bridge operation. CLI and MCP both call these with a context:
//   { from: caller pane id, workspace: caller workspace id, role, byUser }
// `byUser` is set only by the Claude mod's panel buttons (a person pressed
// them); model-driven calls (MCP, the mod's tools) never set it.
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'

import * as hc from './hc.mjs'
import { backend, runJson, runText } from './herdr.mjs'
import { getLauncher, launchLine, listLaunchers, resolveLaunch } from './launchers.mjs'
import { BridgeError, CLI_PATH, CODEX_DIR, MCP_PATH, TOOL_ROOT, isInstalledCopy, runtimeRoot } from './paths.mjs'
import { Store, newId } from './store.mjs'
import * as tickets from './tickets.mjs'
import { inboxName } from './pi.mjs'

export const SOURCE = 'herdr-commander'
const PANE_ID = /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/
const NAME = /^[a-z][a-z0-9_-]{0,31}$/
/**
 * queued: waiting for its worker; the others: the worker's one open job.
 * pending / sending / undeliverable are a Claude worker's job sent by Claude's
 * cross-session messages (queueSend): waiting for the sender's mod, being
 * sent, or not delivered (open until the sender resends or stops it).
 */
const ACTIVE_JOB = new Set(['queued', 'sent', 'delivery_unknown', 'pending', 'sending', 'undeliverable'])
const OPEN_JOB = new Set(['sent', 'delivery_unknown', 'pending', 'sending', 'undeliverable'])
/**
 * How long a running Claude worker may go without reporting its session before
 * its job is undeliverable. Counted from herdr seeing the process, well before
 * Claude has loaded its plugins: on a loaded machine (2026-10-20) that took
 * over 60 s, and the worker's mod keeps reporting for longer (register.tsx).
 */
const SESSION_WAIT_MS = 180000

/**
 * How long a new worker's agent may take to come up. pi loads all its packages
 * first: usually ~11 s, but over 100 s on a slow machine (measured 2026-12-23).
 * The mod's call of worker-start (hooks/register.tsx) must outlast it.
 */
export function startWaitMs(kind) {
  return Number(process.env.HERDR_BRIDGE_START_MS ?? (kind === 'pi' ? 240000 : 90000))
}
/** How long a send the sender's mod took may go without its result before its job is undeliverable. */
const SEND_WAIT_MS = 60000
/**
 * How long a job's first send may wait for its sender's mod to take it before
 * the job gives up (failed), so the worker's queue moves on: a sender whose
 * session is gone, or whose mod stopped polling, held a worker's every later
 * job behind it (2026-12-14).
 */
const PENDING_STALE_MS = Number(process.env.HERDR_BRIDGE_PENDING_STALE_MS ?? 600000)
/** The permission modes Claude Code takes (`claude --permission-mode`). */
const PERMISSION_MODES = new Set(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'dontAsk', 'auto'])
/** With a BOM: Windows PowerShell 5.1's Get-Content reads BOM-less files in the ANSI code page. */
const BOM = '﻿'

// Agents -------------------------------------------------------------------

export function normalizeAgent(raw) {
  return {
    pane_id: raw.pane_id,
    name: raw.name ?? raw.agent_name ?? null,
    kind: raw.agent ?? 'unknown',
    status: raw.agent_status ?? 'unknown',
    title: String(raw.terminal_title_stripped ?? raw.terminal_title ?? '').trim(),
    cwd: raw.cwd ?? '',
    workspace_id: raw.workspace_id ?? '',
    tab_id: raw.tab_id ?? '',
    focused: Boolean(raw.focused),
  }
}

/**
 * Whether a name that is no agent's still names a pane: herdr's ids have a
 * shape no native id has (w0:p1); a herdr app terminal id (t7) could be a
 * native id or name, so it counts only while such a terminal is live.
 */
async function paneIdOf(name) {
  if (backend() === 'hc') {
    return hc.exists(name)
  }
  return PANE_ID.test(name)
}

async function rawAgents() {
  const result = await runJson(['agent', 'list'])
  return (result?.agents ?? []).map(normalizeAgent)
}

function storeFor(workspaceId) {
  return new Store(workspaceId)
}

/** Workspaces that have runtime data (job senders among them). */
function runtimeWorkspaces() {
  try {
    return readdirSync(runtimeRoot(), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^[A-Za-z0-9_-]+$/.test(entry.name))
      .map(entry => entry.name)
  } catch {
    return []
  }
}

/**
 * The store that holds a job. A job lives in its sender's workspace, so a
 * worker in another workspace finds it by id; the assignee check still applies.
 */
function storeOfJob(preferred, jobId) {
  const own = storeFor(preferred)
  if (own.getJob(jobId)) {
    return own
  }
  for (const ws of runtimeWorkspaces()) {
    if (ws !== preferred && storeFor(ws).getJob(jobId)) {
      return storeFor(ws)
    }
  }
  return own
}

/** Agents plus what the bridge knows about each: role, current job, owned. */
export async function listAgents(ctx = {}) {
  const agents = await rawAgents()
  const workspaces = [...new Set(agents.map(one => one.workspace_id).filter(Boolean))]
  const info = new Map()
  for (const ws of workspaces) {
    const store = storeFor(ws)
    info.set(ws, { lease: store.getLease(), owned: store.getOwned() })
  }
  // A job sits in its sender's workspace, which may not be the worker's.
  const active = runtimeWorkspaces().flatMap(ws => storeFor(ws).listJobs()).filter(one => ACTIVE_JOB.has(one.status))
  return agents.map(agent => {
    const { lease, owned } = info.get(agent.workspace_id) ?? { lease: null, owned: [] }
    const job = active.find(one => one.to === agent.pane_id && OPEN_JOB.has(one.status)) ?? active.find(one => one.to === agent.pane_id) ?? null
    const own = owned.find(one => one.pane_id === agent.pane_id) ?? null
    return {
      ...agent,
      role: lease?.pane_id === agent.pane_id ? 'commander' : own ? 'worker' : 'plain',
      job_id: job?.job_id ?? null,
      owned_by: own?.owner ?? null,
      is_self: agent.pane_id === ctx.from,
    }
  })
}

async function resolveTarget(target) {
  if (typeof target !== 'string' || target === '') {
    throw new BridgeError('bad_target', 'target is required (pane id or agent name)')
  }
  const agents = await rawAgents()
  const agent = agents.find(one => one.pane_id === target || one.name === target) ?? null
  if (!agent && !(await paneIdOf(target))) {
    throw new BridgeError('no_target', `no agent or pane named ${target}`)
  }
  return { paneId: agent?.pane_id ?? target, agent }
}

function notSelf(ctx, paneId) {
  if (ctx.from && paneId === ctx.from) {
    throw new BridgeError('self_target', 'a caller cannot target its own pane')
  }
}

export async function read(ctx, { target, lines = 120 }) {
  const { paneId, agent } = await resolveTarget(target)
  const count = String(Math.max(1, Math.min(400, Number(lines) || 120)))
  const args = agent
    ? ['agent', 'read', paneId, '--source', 'recent-unwrapped', '--lines', count]
    : ['pane', 'read', paneId, '--source', 'recent-unwrapped', '--lines', count]
  const text = await runText(args)
  return { pane_id: paneId, text: text.replace(/\s+$/, '') }
}

export async function explain(ctx, { target }) {
  const { paneId } = await resolveTarget(target)
  return { pane_id: paneId, text: (await runText(['agent', 'explain', paneId])).trim() }
}

export async function focus(ctx, { target }) {
  const { paneId } = await resolveTarget(target)
  await runJson(['agent', 'focus', paneId])
  return { pane_id: paneId, focused: true }
}

/**
 * Where this process runs, for the Claude mod in the herdr app, whose
 * environment names only its terminal (HC_TERMINAL_ID): that terminal and its
 * workspace (the app's space). Under herdr the mod reads HERDR_* instead.
 */
export async function whereami() {
  if (backend() !== 'hc') {
    return { inside: false }
  }
  return hc.whereami()
}

// Commander lease ------------------------------------------------------------

/**
 * A lease holder is alive while its pane still hosts an agent of the lease's
 * kind: a commander that exited leaves its shell pane behind, which must not
 * keep the lease.
 */
async function holderAlive(holder) {
  try {
    const pane = (await runJson(['pane', 'get', holder.pane_id]))?.pane
    if (!pane) {
      return false
    }
    return holder.kind && holder.kind !== 'unknown' ? pane.agent === holder.kind : true
  } catch {
    return false
  }
}

export function lease(ctx) {
  return { lease: storeFor(requireWorkspace(ctx)).getLease() }
}

export async function claim(ctx, { kind = ctx.kind ?? 'unknown' } = {}) {
  const ws = requireWorkspace(ctx)
  requireFrom(ctx)
  const store = storeFor(ws)
  const current = store.getLease()
  if (current && current.pane_id !== ctx.from && (await holderAlive(current))) {
    return { claimed: false, holder: current }
  }
  const next = { pane_id: ctx.from, kind, since: new Date().toISOString() }
  store.setLease(next)
  return { claimed: true, holder: next, replaced: current && current.pane_id !== ctx.from ? current : null }
}

export function release(ctx) {
  const store = storeFor(requireWorkspace(ctx))
  const current = store.getLease()
  if (current && current.pane_id === ctx.from) {
    store.clearLease()
    return { released: true }
  }
  return { released: false, holder: current }
}

function isCommander(ctx) {
  const current = storeFor(requireWorkspace(ctx)).getLease()
  return Boolean(current && current.pane_id === ctx.from)
}

function requireWorkspace(ctx) {
  if (!ctx.workspace) {
    throw new BridgeError('no_workspace', 'caller workspace is unknown (HERDR_WORKSPACE_ID)')
  }
  return ctx.workspace
}

function requireFrom(ctx) {
  if (!ctx.from) {
    throw new BridgeError('no_caller', 'caller pane is unknown (HERDR_PANE_ID)')
  }
  return ctx.from
}

// Jobs -------------------------------------------------------------------------
//
// A job is one piece of work between a sender (`from`) and a worker (`to`, a
// pane; while a herdr worker is still starting only its herdr id, `worker`).
// A worker has at most one open job (sent / delivery_unknown) at a time; the
// rest wait as `queued` and go out in order. Every decision here reads the
// bridge's records and herdr's pane state, never text a model wrote.
//
// Messages: `messages` holds what went either way after the task itself
// ({ seq, from: 'sender' | 'worker', text, at, delivered }); `events` is what
// the sender is told about ({ seq, type, at }): a worker message sent along
// the way, completed, stopped without an answer, stopped, cancelled, start
// failed or blocked. A Claude worker's final answer is a message too, but
// it arrives with `completed` (one notice), not as an event of its own.
//
// Between a Claude worker the bridge started and a Claude sender (its mod
// passes `from_session`, its own session id), nothing is typed: the bridge
// keeps what to send and to which session, and the mods send it with Claude
// Code's cross-session messages (a bridge process cannot) and report back.
// Sender → worker: queueSend, sendTake, sendDone. Worker → sender: turnEnd and
// reply mark their event `relay: 'sending'` and return it (notice), and
// relayDone records how it went; the sender's mod tells it itself only when
// that fails or takes too long.

function now() {
  return new Date().toISOString()
}

function nextSeq(job) {
  return (job.seq ?? 0) + 1
}

function withMessage(job, from, text) {
  const seq = nextSeq(job)
  return { ...job, seq, messages: [...(job.messages ?? []), { seq, from, text, at: now(), delivered: false }] }
}

function withEvent(job, type, extra = {}) {
  const seq = nextSeq(job)
  return { ...job, seq, events: [...(job.events ?? []), { seq, type, at: now(), ...extra }].slice(-60) }
}

/** Every job of every workspace with the store that holds it. */
function allJobs() {
  return runtimeWorkspaces().flatMap(ws => {
    const store = storeFor(ws)
    return store.listJobs().map(job => ({ store, job }))
  })
}

function isClaude(kind) {
  return kind === 'claude'
}

/**
 * The worker kinds whose final reply of a turn is their result: Claude (its mod
 * reports the turn), Grok Build (this plugin's Stop hook, which Grok runs
 * from Claude Code plugins, reports it: stop-hook.mjs) and pi (its extension
 * pi/herdr-worker.ts runs that hook). Codex hands in by tool.
 */
function answersInReply(kind) {
  return kind === 'claude' || kind === 'grok' || kind === 'pi'
}

/** The worker kinds the bridge starts. Grok Build is also what `cursor-agent` (Cursor CLI) starts here. */
export const WORKER_KINDS = ['claude', 'codex', 'grok', 'pi']

/** Claude worker jobs complete by the final answer of a turn; these carry the result in messages. */
function viaMessages(job) {
  return job.completed_via === 'message' || job.completed_via === 'answer'
}

/** The full task, with how to hand the result back, as the worker reads it from a file. */
export function jobTaskFile(job, followUps = [], ticket = '') {
  const extra = followUps.length === 0 ? [] : ['', '## More from the sender', '', ...followUps.map(one => one.text)]
  const finish = answersInReply(job.to_kind)
    ? [
        `When you have the result, or need a decision, write it in your reply and end your turn: your final reply goes to ${job.from}, who gave you this job.`,
        'Put everything they need in it: what you changed, the commands you ran with their output, anything unresolved.',
        isClaude(job.to_kind)
          ? 'A reply from them continues this same job. To report something along the way, you may also SendMessage to "main".'
          : 'A reply from them continues this same job.',
      ]
    : [
        `Call the herdr_job_complete tool with job_id="${job.job_id}", a one-line \`summary\` and the full result as \`result\``,
        '(what you changed, the commands you ran with their output, anything unresolved); the bridge writes the result file.',
        '',
        `Only if you do not have that tool: write the result to \`${job.result_path}\`, first line exactly \`job_id: ${job.job_id}\`.`,
        '',
        'Do not answer only in the terminal; the commander reads the result file.',
      ]
  return [
    `# herdr job ${job.job_id}`,
    '',
    `From: ${job.from} (${job.kind})`,
    '',
    '## Task',
    '',
    job.body,
    ...extra,
    ...(ticket ? ['', '## Ticket', '', ticket] : []),
    '',
    '## When you finish',
    '',
    ...finish,
  ].join('\n')
}

function preview(text, size = 160) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length > size ? `${flat.slice(0, size)}…` : flat
}

/**
 * The single line typed into the worker's terminal. One line on purpose: a
 * multi-line paste loses its newlines (and sometimes its Enter) in some TUIs.
 */
export function jobPrompt(job) {
  const head = `[herdr-job ${job.job_id}] from ${job.from} (${job.kind}): ${preview(job.body)} -- Full task: ${job.task_path} .`
  if (answersInReply(job.to_kind)) {
    return `${head} When done, write the result in your reply and end your turn: your final reply goes back to ${job.from}.`
  }
  return `${head} When done, call herdr_job_complete with job_id="${job.job_id}", a one-line summary and the full result text as "result". Without that tool, write the result to ${job.result_path} (first line "job_id: ${job.job_id}").`
}

function messageFile(job, pending) {
  return [`# herdr job ${job.job_id}: more from ${job.from}`, '', ...pending.map(one => one.text), ''].join('\n')
}

function messagePrompt(job, path, pending) {
  const head = `[herdr-job ${job.job_id}] more from ${job.from} on this same job: ${preview(pending.map(one => one.text).join(' '))} -- Full text: ${path} .`
  if (answersInReply(job.to_kind)) {
    return `${head} Answer in your reply and end your turn: your final reply goes back to ${job.from}.`
  }
  return `${head} When done, call herdr_job_complete with job_id="${job.job_id}" again (a summary and the full result as "result").`
}

/**
 * Types the prompt and, for a Codex or Claude target, makes sure it was
 * submitted: a paste typed into a just-started agent sometimes keeps the text
 * and drops the Enter (seen with Codex, and on 2026-10-05 with a multi-line
 * task typed into a Claude worker that had just come up). When the pane does
 * not turn to working within ~4 s, one Enter follows; an Enter on an empty or
 * already-sent box does nothing. When it still has not started ~4 s after
 * that, it is `stuck`: something on its screen (a popup, a dialog, text left
 * in its box) holds it, and the sender is told to look rather than the bridge
 * guessing at keys.
 */
async function deliver(paneId, kind, text) {
  if (kind === 'pi' && existsSync(piInbox(paneId))) {
    return deliverToPi(paneId, text)
  }
  const sent = await runJson(['agent', 'prompt', paneId, text], { timeoutMs: 15000 })
  if (!WORKER_KINDS.includes(kind)) {
    return { nudged: false }
  }
  if (backend() === 'hc') {
    // The herdr app presses Enter itself once the paste is in, and says
    // whether the program went working within a few seconds. Codex can still
    // take that Enter as part of a long paste (2026-12-21, 0.179.0: the task
    // stayed in the box, idle, until one more Enter): it gets the same check
    // as in herdr, and so does Grok. Claude in the app always started on it.
    if (kind === 'claude' || sent?.started === true) {
      return { nudged: false }
    }
  }
  // hc counts turns: a turn that began and ended between two reads still shows.
  const turn = typeof sent?.turn === 'number' ? sent.turn : null
  const started = async () => {
    for (let i = 0; i < 4; i += 1) {
      await new Promise(done => setTimeout(done, Number(process.env.HERDR_BRIDGE_NUDGE_MS ?? 1000)))
      const pane = (await runJson(['pane', 'get', paneId]).catch(() => null))?.pane
      if (pane?.agent_status === 'working' || (turn !== null && typeof pane?.turn === 'number' && pane.turn > turn)) {
        return true
      }
    }
    return false
  }
  if (await started()) {
    return { nudged: false }
  }
  await runJson(['agent', 'send-keys', paneId, 'enter'])
  return { nudged: true, stuck: !(await started()) }
}

/** Why a job is marked stuck (deliver's `stuck`): what the sender is told. */
export const STUCK_NOTE = 'it did not start working after the text went in and one more Enter: its screen may show a popup or a dialog, or the text may still sit in its input box'

/** Why a pi worker's job is marked stuck: its extension did not take the message. */
export const PI_STUCK_NOTE = 'pi did not take the message in time, so it was withdrawn (pi never saw it): pi may have quit, or its screen may be stuck; look at its pane, then send it again'

/** The folder a pi worker's extension (pi/herdr-worker.ts) takes its messages from; it makes the folder when it starts. */
export function piInbox(paneId) {
  // Not a workspace name (runtimeWorkspaces): it starts with a dot.
  return join(runtimeRoot(), '.pi-inbox', inboxName(paneId))
}

/**
 * A pi worker's message: a file in its inbox, which its extension gives to pi
 * as a user message (a steer while pi is busy) and removes. Nothing is typed,
 * so no length limit and no Enter to press. One not taken in time is withdrawn
 * and the job marked stuck: a message left there could reach another pi, since
 * the herdr app may give a pane's address again.
 */
async function deliverToPi(paneId, text) {
  const dir = piInbox(paneId)
  mkdirSync(dir, { recursive: true })
  const name = `${Date.now().toString().padStart(15, '0')}-${randomBytes(3).toString('hex')}`
  const path = join(dir, `${name}.json`)
  writeFileSync(join(dir, `${name}.tmp`), JSON.stringify({ text }), 'utf8')
  renameSync(join(dir, `${name}.tmp`), path)
  const deadline = Date.now() + Number(process.env.HERDR_BRIDGE_PI_ACK_MS ?? 15000)
  while (Date.now() < deadline) {
    if (!existsSync(path)) {
      return { nudged: false }
    }
    await new Promise(done => setTimeout(done, 200))
  }
  try {
    unlinkSync(path)
  } catch {
    return { nudged: false } // taken just now
  }
  return { nudged: false, stuck: true, note: PI_STUCK_NOTE }
}

/** A closed pane's inbox goes with it. */
function dropPiInbox(paneId) {
  softly(() => rmSync(piInbox(paneId), { recursive: true, force: true }))
}

/**
 * The most text typed straight into a pane. `herdr agent prompt` gets the text
 * as one command-line argument, and Windows caps a whole command line at
 * 32,767 UTF-16 code units: measured 2026-10-05, a 31,081-character prompt
 * reached a Claude worker whole, and 33,000 failed to start herdr with
 * ENAMETOOLONG. 30,000 (JavaScript string length, which counts UTF-16 code
 * units) leaves room for herdr's path and the other arguments.
 */
export const DIRECT_LIMIT = 30000

/**
 * The text as it is typed into a Claude worker, or null when it has to go
 * through a file instead: too long for one command line, a control character
 * the terminal would act on (newlines and tabs arrive intact, measured), or a
 * first character Claude Code reads as a command (`/`), shell (`!`) or
 * memory (`#`) line rather than as a message.
 */
export function directText(text) {
  const clean = String(text).replace(/\r\n?/g, '\n')
  if (clean.trim() === '' || clean.length > DIRECT_LIMIT) {
    return null
  }
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(clean) || /^\s*[/!#]/.test(clean)) {
    return null
  }
  return clean
}

/**
 * A job between a Claude worker the bridge started (a herdr worker record) and
 * a sender whose mod gave its Claude session: its messages go by Claude's
 * cross-session messages both ways. Codex workers, Codex senders and Claude
 * panes the bridge did not start keep the typed delivery.
 */
function crossSession(job, kind) {
  return Boolean(job.worker && job.from_session && isClaude(kind))
}

/** A Claude worker the bridge started: it gets its work as plain messages (its prompt says how to answer). */
function isClaudeWorker(job, paneId, kind) {
  if (!isClaude(kind)) {
    return false
  }
  return Boolean(job.worker) || runtimeWorkspaces().some(ws => storeFor(ws).getOwned().some(one => one.pane_id === paneId && one.kind === 'claude'))
}

/**
 * Hands a job's task (first time) or its undelivered sender messages to the
 * worker pane. A Claude worker gets the content itself, as a native message;
 * only text that cannot be typed safely (directText) goes by a file and a
 * one-line note. Others (Codex, or a Claude pane that is not a worker) get the
 * one-line `[herdr-job …]` note with the file, as before.
 */
async function deliverJob(store, job, paneId, kind) {
  // A first delivery goes out once, even when two bridge processes pump at once
  // (one waiting to be sent, or not delivered, is made again with what joined it).
  const fresh = store.getJob(job.job_id)
  if (!job.delivered_at && fresh && !['queued', 'pending', 'undeliverable'].includes(fresh.status)) {
    return fresh
  }
  if (crossSession(job, kind)) {
    return queueSend(store, { ...job, to: paneId, to_kind: kind })
  }
  const pending = (job.messages ?? []).filter(one => one.from === 'sender' && !one.delivered)
  const first = !job.delivered_at
  let text
  let next = { ...job, to: paneId, to_kind: kind }
  if (!first && pending.length === 0) {
    return job
  }
  const tag = ticketTag(job, first)
  // A typed line stays one line: the ticket's id only, its guide in the task file.
  const short = ticketTag(job, false)
  const content = tag + (first ? [job.body, ...pending.map(one => one.text)].join('\n\n') : pending.map(one => one.text).join('\n\n'))
  // A pi worker gets the message itself, as a user message: no ticket guide, no job line.
  const piText = kind === 'pi' && existsSync(piInbox(paneId))
    ? (first ? [job.body, ...pending.map(one => one.text)] : pending.map(one => one.text)).join('\n\n')
    : null
  const direct = piText ?? (isClaudeWorker(job, paneId, kind) ? directText(content) : null)
  if (first) {
    writeFileSync(next.task_path, `${BOM}${jobTaskFile(next, pending, ticketGuide(job))}`, 'utf8')
    text = direct ?? `${short}${jobPrompt(next)}`
  } else if (direct !== null) {
    text = direct
  } else {
    const path = join(store.tasksDir, `${job.job_id}-m${pending[pending.length - 1].seq}.md`)
    writeFileSync(path, `${BOM}${messageFile(next, pending)}`, 'utf8')
    text = `${short}${messagePrompt(next, path, pending)}`
  }
  next = {
    ...next,
    delivered_as: direct !== null ? 'text' : 'file',
    delivered_at: now(),
    messages: (next.messages ?? []).map(one => (one.from === 'sender' ? { ...one, delivered: true } : one)),
  }
  try {
    const { nudged, stuck, note = STUCK_NOTE } = await deliver(paneId, kind, text)
    next.status = 'sent'
    next.nudged = nudged
    delete next.error
    if (stuck) {
      // The text is in the pane: never resend it; the sender looks and decides.
      next = withEvent({ ...next, status: 'delivery_unknown', error: note }, 'not_started', { note })
    }
  } catch (error) {
    // The text may have reached the pane; never resend automatically.
    next.status = 'delivery_unknown'
    next.error = String(error.message ?? error)
  }
  store.putJob(next)
  writeWorkerOutput(next.worker)
  return next
}

function undelivered(job) {
  return (job.messages ?? []).filter(one => one.from === 'sender' && !one.delivered)
}

/**
 * A cross-session job's delivery: nothing is typed; the job waits as `pending`
 * with the text to send (`outbox`) until its sender's mod takes it (sendTake).
 * The text is the message itself, with no header: the task and any messages
 * that came with it the first time, the new messages after that. No length
 * limit and no task file: it never crosses a command line. While one send is
 * out (`sending`), what joins the job waits for it (sendDone queues it next).
 */
function queueSend(store, job) {
  if (job.status === 'sending') {
    return job
  }
  const pending = undelivered(job)
  const first = !job.delivered_at
  if (!first && pending.length === 0) {
    return job
  }
  const text = ticketTag(job, first) + (first ? [job.body, ...pending.map(one => one.text)] : pending.map(one => one.text)).join('\n\n')
  const next = { ...job, status: 'pending', outbox: { id: newId('send'), text, seqs: pending.map(one => one.seq), at: now() } }
  delete next.error
  store.putJob(next)
  writeWorkerOutput(next.worker)
  return next
}

/** A cross-session job its worker did not get: open, with an event that says why (the sender decides what next). */
function markUndeliverable(store, job, reason) {
  const next = withEvent({ ...job, status: 'undeliverable', outbox: null, error: reason }, 'undeliverable', { note: reason })
  store.putJob(next)
  writeWorkerOutput(next.worker)
  return next
}

/**
 * The sender's mod takes what waits to be sent for its Claude workers: each of
 * its pending jobs whose worker has reported its Claude session. Taking
 * records the delivery (delivered_at now, the messages delivered, status
 * sending) before the send: the worker may take the message and end its turn
 * before the mod reports back, and turnEnd counts only a turn that took the
 * latest delivery. A worker running for SESSION_WAIT_MS without a session
 * makes its job undeliverable (`failed`), and so does a send taken
 * SEND_WAIT_MS ago whose result never came back (the mod that took it
 * stopped): it may or may not have arrived, so its delivery stays recorded
 * (an answer to it still completes the job) and the sender is told to check
 * the worker's output before sending again.
 */
export function sendTake(ctx) {
  requireFrom(ctx)
  const items = []
  const failed = []
  for (const { store, job } of allJobs().filter(({ job }) => job.from === ctx.from && (job.status === 'pending' || job.status === 'sending'))) {
    // Another process (a tick, the SendMessage hook) may have taken it a moment ago.
    const fresh = store.getJob(job.job_id)
    if (fresh?.status === 'sending' && fresh.outbox && Date.now() - Date.parse(fresh.outbox.taken_at ?? '') > SEND_WAIT_MS) {
      const output = fresh.worker ? findWorkerById(fresh.worker)?.worker.output_file : null
      const reason = `the result of sending it never came back, so the message may or may not have arrived; Read the worker's output file${output ? ` (${output})` : ''} before sending it again`
      const marked = markUndeliverable(store, fresh, reason)
      failed.push({ job_id: marked.job_id, reason, event: `${marked.job_id}#${marked.seq}` })
      continue
    }
    if (fresh?.status !== 'pending' || !fresh.outbox) {
      continue
    }
    const worker = fresh.worker ? findWorkerById(fresh.worker)?.worker ?? null : null
    const sessionId = worker?.session_id
    if (!sessionId) {
      const since = Date.parse(worker?.running_at ?? '')
      if (worker?.status === 'running' && Date.now() - since > SESSION_WAIT_MS) {
        const by = worker.launcher ? `; it was started by launcher ${worker.launcher}, whose settings may switch herdr-commander off` : ''
        const reason = `the Claude worker in pane ${worker.pane_id} has run for over ${SESSION_WAIT_MS / 1000} s without reporting its Claude session, so there is no session to send to (is herdr-commander loaded there, with takeover on${by}?)`
        const marked = markUndeliverable(store, fresh, reason)
        failed.push({ job_id: marked.job_id, reason, event: `${marked.job_id}#${marked.seq}` })
      }
      continue
    }
    const seqs = fresh.outbox.seqs ?? []
    const taken = {
      ...fresh,
      status: 'sending',
      prior_delivered_at: fresh.delivered_at ?? null,
      delivered_at: now(),
      delivered_as: 'session',
      messages: (fresh.messages ?? []).map(one => (seqs.includes(one.seq) ? { ...one, delivered: true } : one)),
      outbox: { ...fresh.outbox, session_id: sessionId, taken_at: now() },
    }
    store.putJob(taken)
    writeWorkerOutput(taken.worker)
    items.push({ job_id: taken.job_id, send_id: taken.outbox.id, session_id: sessionId, text: taken.outbox.text, worker: taken.worker })
  }
  return { items, failed }
}

/**
 * The sender's mod reports a send it took. Delivered: the job is `sent` (and
 * what joined it meanwhile waits as the next send). Not delivered: the
 * delivery is withdrawn (delivered_at back, the messages undelivered) and the
 * job is `undeliverable` with an event naming the reason. Never typed into
 * the pane instead: the sender decides (send again, TaskStop, ask the person).
 */
export function sendDone(ctx, { job_id: jobId, send_id: sendId, delivered, reason } = {}) {
  requireFrom(ctx)
  const store = storeOfJob(requireWorkspace(ctx), String(jobId))
  const job = store.getJob(String(jobId))
  if (!job || job.from !== ctx.from) {
    throw new BridgeError('no_job', `no job ${jobId} of ${ctx.from}`)
  }
  if (job.status !== 'sending' || job.outbox?.id !== sendId) {
    // It moved on meanwhile (completed by the worker's answer, stopped).
    return { job, stale: true }
  }
  if (delivered === true) {
    let next = { ...job, status: 'sent', outbox: null }
    delete next.prior_delivered_at
    delete next.error
    store.putJob(next)
    next = queueSend(store, next)
    writeWorkerOutput(next.worker)
    return { job: next, delivered: true }
  }
  const seqs = job.outbox?.seqs ?? []
  const withdrawn = {
    ...job,
    messages: (job.messages ?? []).map(one => (seqs.includes(one.seq) ? { ...one, delivered: false } : one)),
  }
  if (job.prior_delivered_at) {
    withdrawn.delivered_at = job.prior_delivered_at
  } else {
    delete withdrawn.delivered_at
    delete withdrawn.delivered_as
  }
  delete withdrawn.prior_delivered_at
  const next = markUndeliverable(store, withdrawn, String(reason || 'not delivered'))
  return { job: next, delivered: false, event: `${next.job_id}#${next.seq}` }
}

/** The event mark of a worker → sender notice its own mod sends by Claude's cross-session messages. */
function relayMark(job) {
  return crossSession(job, job.to_kind) ? { relay: 'sending', relay_at: now() } : {}
}

/** What a worker's mod sends to the sender for an event marked relay: the data (the mod writes the text). */
function noticeOf(job, seq) {
  const event = (job.events ?? []).find(one => one.seq === seq)
  if (!event || event.relay !== 'sending') {
    return undefined
  }
  const worker = job.worker ? findWorkerById(job.worker)?.worker ?? null : null
  return { session_id: job.from_session, event_seq: seq, job, worker: worker ? { ...worker, job: OPEN_JOB.has(job.status) ? job.job_id : null, queued: 0 } : null }
}

/** The worker's mod reports a notice it sent (or could not): the sender's mod tells it itself when not. */
export function relayDone(ctx, { job_id: jobId, event_seq: eventSeq, delivered, reason } = {}) {
  requireFrom(ctx)
  const store = storeOfJob(requireWorkspace(ctx), String(jobId))
  const job = store.getJob(String(jobId))
  if (!job || job.to !== ctx.from) {
    throw new BridgeError('no_job', `no job ${jobId} sent to ${ctx.from}`)
  }
  const ok = delivered === true
  const events = (job.events ?? []).map(one => (one.seq === Number(eventSeq) && one.relay === 'sending'
    ? { ...one, relay: ok ? 'sent' : 'failed', relay_at: now(), ...(ok ? {} : { relay_error: String(reason || 'not delivered') }) }
    : one))
  store.putJob({ ...job, events })
  return { relayed: ok }
}

/**
 * A Claude worker tells the bridge its Claude session (at its start, and again
 * in a new conversation after /clear or /resume): the address its work is
 * sent to. Recorded on the live herdr worker of this pane.
 */
/** The launcher registry, each launcher's choices listed (their commands run). */
export async function launchers() {
  const out = await listLaunchers()
  // The mod reads this at a session's start, before its own listing comes back
  // (which runs the choices commands), so the first turn already has the types.
  try {
    writeFileSync(join(runtimeRoot(), 'launchers.json'), JSON.stringify(out), 'utf8')
  } catch {}
  return out
}

export function workerSession(ctx, { session_id: sessionId } = {}) {
  requireFrom(ctx)
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new BridgeError('bad_session', 'session_id is required')
  }
  const hit = findWorker(one => one.pane_id === ctx.from && liveWorker(one))
  if (!hit) {
    return { recorded: false }
  }
  hit.store.putWorker({ ...hit.store.getWorker(hit.worker.herdr_id), session_id: sessionId, session_at: now() })
  return { recorded: true, herdr_id: hit.worker.herdr_id }
}

/**
 * The words of a Claude cross-session message, without the envelope the engine
 * wraps them in (`<cross-session-message from=…>`, and the note it adds when
 * the sending session handled others' content): what the job and ticket keep.
 */
export function peerBody(text) {
  const m = /^\s*<cross-session-message\b[^>]*>([\s\S]*?)<\/cross-session-message>\s*$/.exec(text)
  if (!m) {
    return text
  }
  const body = m[1].replace(/<artifact-content-authored-by-others\s*\/>[\s\S]*$/, '').trim()
  return body === '' ? text : body
}

/**
 * A message another session's model sent this Claude worker by Claude's own
 * cross-session messages, past the bridge (the sender answered a notice's
 * `from=` address itself). The worker's mod reports it as it arrives, with
 * the time it did (`received_at`, ms). It is taken as from the worker's
 * owner, already delivered: added to the owner's open job, else the owner's
 * latest completed job reopens with it (its result kept, keepResult), else
 * nothing. The delivery time is the arrival, not now: the turn that takes it
 * began then, and turnEnd counts a turn only from its delivery on.
 */
export function peerMessage(ctx, { text, received_at: receivedAt, from_session: fromSession } = {}) {
  requireFrom(ctx)
  if (typeof text !== 'string' || text.trim() === '') {
    throw new BridgeError('bad_body', 'text is required')
  }
  const hit = findWorker(one => one.pane_id === ctx.from && liveWorker(one))
  if (!hit) {
    return { recorded: false }
  }
  const { worker } = hit
  const mine = jobsFor({ worker, paneId: ctx.from }).filter(({ job }) => job.from === worker.owner)
  const open = mine.filter(({ job }) => OPEN_JOB.has(job.status)).sort((a, b) => String(b.job.delivered_at ?? '').localeCompare(String(a.job.delivered_at ?? '')))[0]
  const last = mine.filter(({ job }) => job.status === 'completed').sort((a, b) => String(b.job.completed_at).localeCompare(String(a.job.completed_at)))[0]
  // A job of the owner still queued behind another sender's: not this worker's to take yet.
  if (!open && (!last || mine.some(({ job }) => job.status === 'queued'))) {
    return { recorded: false }
  }
  const held = open ?? { store: last.store, job: { ...keepResult(last.store, last.job), status: 'sent', outbox: null } }
  const at = Number.isFinite(Number(receivedAt)) ? new Date(Number(receivedAt)).toISOString() : now()
  text = peerBody(text)
  let job = withMessage(held.job, 'sender', text)
  job = {
    ...job,
    to: ctx.from,
    messages: job.messages.map(one => (one.seq === job.seq ? { ...one, at, delivered: true } : one)),
    delivered_at: at,
    delivered_as: 'peer',
    ...(typeof fromSession === 'string' && fromSession !== '' ? { from_session: fromSession } : {}),
  }
  held.store.putJob(job)
  ticketInstruction(job, `訊息（直接回覆）：${preview(text, 120)}`, { type: 'sender', via: 'peer', job_id: job.job_id, text })
  writeWorkerOutput(job.worker)
  return { recorded: true, job_id: job.job_id, how: open ? 'appended' : 'reopened' }
}

// Recipients ------------------------------------------------------------------

function liveWorker(worker) {
  return !['stopped', 'failed'].includes(worker.status)
}

/** A herdr worker record anywhere, newest first. */
function findWorker(predicate) {
  for (const ws of runtimeWorkspaces()) {
    const store = storeFor(ws)
    const worker = store.listWorkers().find(predicate)
    if (worker) {
      return { store, worker }
    }
  }
  return null
}

function findWorkerById(id) {
  return findWorker(one => one.herdr_id === id)
}

/** Who a job goes to: its herdr worker (when it has one) and its pane. */
function targetOfJob(job) {
  const hit = job.worker ? findWorkerById(job.worker) : findWorker(one => one.pane_id === job.to && liveWorker(one))
  return { worker: hit?.worker ?? null, paneId: hit?.worker.pane_id || job.to || '', kind: hit?.worker.worker_kind ?? job.to_kind ?? 'unknown' }
}

/**
 * Resolves a SendMessage / TaskStop recipient: a herdr id, the name it was
 * started with, its herdr agent name or pane id; then any herdr agent by pane
 * id or name. Null when nothing matches (the caller hands it to Claude).
 */
async function resolveRecipient(ctx, to) {
  const name = String(to ?? '')
  if (name === '') {
    return null
  }
  let hit = name.startsWith('herdr-') ? findWorkerById(name) : null
  if (!hit && ctx.workspace) {
    const store = storeFor(ctx.workspace)
    const worker = store.listWorkers().find(one => one.owner === ctx.from && liveWorker(one) && (one.name === name || one.agent_name === name || one.pane_id === name))
    hit = worker ? { store, worker } : null
  }
  if (hit) {
    return { worker: hit.worker, store: hit.store, paneId: hit.worker.pane_id ?? '', kind: hit.worker.worker_kind, agent: null }
  }
  if (name.startsWith('herdr-')) {
    return null
  }
  const agents = await rawAgents()
  const agent = agents.find(one => one.pane_id === name || one.name === name) ?? null
  if (!agent && !(await paneIdOf(name))) {
    return null
  }
  const paneId = agent?.pane_id ?? name
  const rec = findWorker(one => one.pane_id === paneId && liveWorker(one))
  return { worker: rec?.worker ?? null, store: rec?.store ?? null, paneId, kind: agent?.kind ?? rec?.worker.worker_kind ?? 'unknown', agent }
}

function jobsFor(target) {
  return allJobs().filter(({ job }) => (target.worker && job.worker === target.worker.herdr_id) || (target.paneId !== '' && job.to === target.paneId))
}

function queuedAt(job) {
  return String(job.queued_at ?? job.created_at)
}

/**
 * Jobs whose first send waited PENDING_STALE_MS for a sender's mod that never
 * took it: failed, with an undeliverable event that says so (the sender is
 * told when it is back), and out of the worker's way. True when one went.
 */
function giveUpStale(list) {
  let gave = false
  for (const { store, job } of list) {
    if (job.status !== 'pending' || job.delivered_at || Date.now() - Date.parse(job.outbox?.at ?? job.updated_at ?? '') < PENDING_STALE_MS) {
      continue
    }
    const fresh = store.getJob(job.job_id)
    if (fresh?.status !== 'pending' || fresh.delivered_at) {
      continue
    }
    const minutes = Math.round(PENDING_STALE_MS / 60000)
    const reason = `it waited over ${minutes} min for the session that sent it (pane ${fresh.from}) to send it, which never did (that session is gone or its herdr-commander is not polling); nothing reached the worker. Send it again if it still matters`
    store.putJob(withEvent({ ...fresh, status: 'failed', outbox: null, error: reason, ended_at: now() }, 'undeliverable', { note: reason }))
    ticketNote(fresh, `沒送到（等寄出超過 ${minutes} 分鐘，pane ${fresh.from} 一直沒寄）：${preview(fresh.body ?? '', 80)}`)
    writeWorkerOutput(fresh.worker)
    gave = true
  }
  return gave
}

/** Delivers the oldest queued job of a worker that has no open job and is up. */
async function pump(target) {
  if (!target.paneId || (target.worker && target.worker.status !== 'running')) {
    return null
  }
  let list = jobsFor(target)
  if (giveUpStale(list)) {
    list = jobsFor(target)
  }
  if (list.some(({ job }) => OPEN_JOB.has(job.status))) {
    return null
  }
  const next = list.filter(({ job }) => job.status === 'queued').sort((a, b) => queuedAt(a.job).localeCompare(queuedAt(b.job)))[0]
  if (!next) {
    return null
  }
  return deliverJob(next.store, next.job, target.paneId, target.kind)
}

// Sending: sender → worker ------------------------------------------------------

/**
 * A completed job made ready to reopen. Its result file goes out of the way
 * (the result header would complete it again at once), but nothing is lost:
 * the file is renamed to `<job>.round<n>.md`, and a result handed in by tool
 * or file (not already one of the worker's messages) joins the messages.
 */
function keepResult(store, job) {
  const round = (job.reopened ?? 0) + 1
  const own = store.resultPath(job.job_id)
  let next = { ...job, status: 'queued', queued_at: now(), result_path: own, reminded_at: null, woken: null, late_closed_at: null, reopened: round }
  if (!viaMessages(job) && job.result_path && existsSync(job.result_path)) {
    const text = readFileSync(job.result_path, 'utf8').replace(/^\uFEFF?job_id:[^\n]*\n+/, '').trim()
    if (text !== '') {
      next = withMessage(next, 'worker', `(result of round ${round}, ${job.result_path})\n\n${text}`)
      next = { ...next, messages: next.messages.map(one => (one.seq === next.seq ? { ...one, delivered: true } : one)) }
    }
  }
  if (existsSync(own)) {
    renameSync(own, join(store.resultsDir, `${job.job_id}.round${round}.md`))
  }
  return next
}

/**
 * A message from a sender to a worker. A job this sender has open (or queued)
 * with the worker takes it in and gets it now; else the sender's latest
 * completed job with the worker reopens; else a new job. A worker busy with
 * another sender's job gets it after that job (queued).
 */
export async function message(ctx, { to, text, kind = 'task', from_session: fromSession }) {
  requireFrom(ctx)
  const ws = requireWorkspace(ctx)
  if (typeof text !== 'string' || text.trim() === '') {
    throw new BridgeError('bad_body', 'body is required')
  }
  if (!['task', 'question'].includes(kind)) {
    throw new BridgeError('bad_kind', 'kind must be task or question')
  }
  const target = await resolveRecipient(ctx, to)
  if (!target) {
    throw new BridgeError('no_target', `no herdr worker, agent or pane named ${to}`)
  }
  if (target.paneId) {
    notSelf(ctx, target.paneId)
  }
  if (!target.worker && target.agent) {
    const targetLease = storeFor(target.agent.workspace_id).getLease()
    if (targetLease && targetLease.pane_id === target.paneId) {
      throw new BridgeError('target_is_commander', `${target.paneId} is a commander; commanders do not take jobs`)
    }
  }
  if (target.worker && !liveWorker(target.worker)) {
    throw new BridgeError('worker_gone', `${target.worker.herdr_id} is ${target.worker.status}`)
  }
  // The sender's latest Claude session (it may have switched conversations since).
  const sender = job => (typeof fromSession === 'string' && fromSession !== '' ? { ...job, from_session: fromSession } : job)
  const list = jobsFor(target)
  const mine = list.filter(({ job }) => job.from === ctx.from)
  const active = mine.find(({ job }) => ACTIVE_JOB.has(job.status))
  if (active) {
    let job = sender(withMessage(active.job, 'sender', text))
    active.store.putJob(job)
    ticketInstruction(job, `指示：${preview(text, 120)}`, { type: 'sender', job_id: job.job_id, text })
    if (OPEN_JOB.has(job.status)) {
      job = await deliverJob(active.store, job, target.paneId, target.kind)
    } else {
      // Queued behind another sender's job: that one may have given up.
      const delivered = await pump(target)
      job = delivered?.job_id === job.job_id ? delivered : active.store.getJob(job.job_id) ?? job
    }
    writeWorkerOutput(job.worker)
    return { job, action: 'appended', ahead: 0 }
  }
  const last = mine.filter(({ job }) => job.status === 'completed').sort((a, b) => String(b.job.completed_at).localeCompare(String(a.job.completed_at)))[0]
  let held
  let action
  if (last) {
    held = { store: last.store, job: sender(withMessage(keepResult(last.store, last.job), 'sender', text)) }
    action = 'reopened'
  } else {
    const store = storeFor(ws)
    const jobId = newId('job')
    held = {
      store,
      job: sender({
        job_id: jobId,
        workspace_id: ws,
        from: ctx.from,
        to: target.paneId,
        worker: target.worker?.herdr_id ?? null,
        to_kind: target.kind,
        kind,
        body: text,
        result_path: store.resultPath(jobId),
        task_path: store.taskPath(jobId),
        status: 'queued',
        review: 'pending',
        messages: [],
        events: [],
        seq: 0,
        created_at: now(),
        queued_at: now(),
      }),
    }
    action = 'new'
  }
  held.store.putJob(held.job)
  ticketInstruction(held.job, `${action === 'new' ? '派工' : '指示'}（${held.job.job_id}）：${preview(text, 120)}`, { type: 'sender', job_id: held.job.job_id, text })
  const ahead = list.filter(({ job }) => job.job_id !== held.job.job_id && ACTIVE_JOB.has(job.status)).length
  const delivered = await pump(target)
  const job = delivered?.job_id === held.job.job_id ? delivered : held.store.getJob(held.job.job_id)
  writeWorkerOutput(job.worker)
  return { job, action, ahead: job.status === 'queued' ? ahead : 0 }
}

/** The Codex MCP tool and older callers: a task or question as a tracked job. */
export async function send(ctx, { target, kind = 'task', body }) {
  if (typeof target !== 'string' || target === '') {
    throw new BridgeError('bad_target', 'target is required (pane id or agent name)')
  }
  return message(ctx, { to: target, text: body, kind })
}

// Replying: worker → sender ------------------------------------------------------

/**
 * A SendMessage from a pane that has jobs: to "main" goes to the sender of its
 * open job (else of its latest job); to a sender's pane id or name goes to
 * that sender. Passed on whole, whatever it says, as a report along the way:
 * it does not complete the job (the final answer of the turn does).
 * `routed: false` when this pane has no such job. On a cross-session job the
 * `notice` is for the worker's mod to send (relayDone).
 */
export async function reply(ctx, { to, text }) {
  requireFrom(ctx)
  if (typeof text !== 'string' || text.trim() === '') {
    throw new BridgeError('bad_body', 'message is required')
  }
  const mine = allJobs().filter(({ job }) => job.to === ctx.from && job.status !== 'queued')
  if (mine.length === 0) {
    return { routed: false }
  }
  let candidates = mine
  if (to !== 'main') {
    let senderPane = String(to)
    if (!PANE_ID.test(senderPane)) {
      const agents = await rawAgents().catch(() => [])
      senderPane = agents.find(one => one.name === senderPane)?.pane_id ?? senderPane
    }
    candidates = mine.filter(({ job }) => job.from === senderPane)
  }
  if (candidates.length === 0) {
    return { routed: false }
  }
  const latest = (list, key) => list.slice().sort((a, b) => String(b.job[key] ?? '').localeCompare(String(a.job[key] ?? '')))[0]
  const open = candidates.filter(({ job }) => OPEN_JOB.has(job.status))
  const hit = open.length > 0 ? latest(open, 'delivered_at') : latest(candidates, 'updated_at')
  const isOpen = OPEN_JOB.has(hit.job.status)
  let job = withWorkerText(hit.job, text)
  job = withEvent(job, 'message', { message_seq: job.seq, ...relayMark(job) })
  hit.store.putJob(job)
  ticketNote(job, `訊息：${preview(text, 200)}`, { type: 'message', job_id: job.job_id, text })
  writeWorkerOutput(job.worker)
  return { routed: true, job_id: job.job_id, to: job.from, open: isOpen, notice: noticeOf(job, job.seq) }
}

/** A worker's text, already passed on to the sender, as one of the job's messages. */
function withWorkerText(job, text) {
  const next = withMessage(job, 'worker', text)
  return { ...next, messages: next.messages.map(one => (one.seq === next.seq ? { ...one, delivered: true } : one)) }
}

/**
 * The worker pane's main-loop turn ended (its own mod says so, with what the
 * engine reports: `reason`, `aborted`, and the turn's final `answer`, which
 * comes on stdin since it can be longer than a command line). For this pane's
 * open job, when the turn covered it:
 * - ended with an answer (reason "answer", not aborted, not empty): the answer
 *   is the worker's message and the job completes; the sender gets one notice;
 * - aborted, refused, errored or empty: the sender is told once that it
 *   stopped without an answer; the job stays open.
 * No open job (it completed, or the person typed in the worker's pane): nothing.
 *
 * A turn covers the job when the job's latest delivery came in as a prompt of
 * that turn: `prompt_at` (the last prompt the turn took, a message delivered
 * into the running turn included) or else `started_at` is not before it. A
 * turn that began earlier and never took it says nothing about the job, nor
 * does one while a newer delivery still waits to be sent (pending) or none
 * reached the worker at all.
 *
 * A turn that ends with an answer while the worker's own background work is
 * still in flight (`background`: what the engine's Stop listed, background
 * commands, monitors, subagents, wakeups) has paused, not finished: the job
 * stays open, and each such answer reaches the sender (`waiting_background`,
 * with what is in flight then), so it can judge a pause from a finish that
 * leaves a server running.
 *
 * With no open job, a turn that background work started (`origins`, the
 * prompt origins it took: `task-notification`, `scheduled-trigger` or
 * `subagent-handback` (the worker's mod names a background subagent's
 * hand-back so), and no
 * `composer`) after the pane's latest job completed is that job's later
 * answer: the job completes again with it (`late`), so every way the sender
 * hears of a completion tells it. A turn the person typed closes that job to
 * later answers.
 *
 * On a cross-session job the event is marked relay and returned as `notice`:
 * the worker's mod sends it to the sender and reports (relayDone).
 */
export async function turnEnd(ctx, { started_at: startedAt, prompt_at: promptAt, reason, aborted, answer, background, origins } = {}) {
  requireFrom(ctx)
  // A turn that took only other workers' notes (peerSend: no job, the mod
  // names them herdr-peer) is not an answer to this worker's job, but what it
  // says may be its work going on (a note "the instance is free", and the
  // worker goes on with its job): it reaches the sender as a report along the
  // way, and the job stays open. With no open job, as a turn background work
  // started (lateAnswer).
  const peerOnly = Array.isArray(origins) && origins.length > 0 && origins.every(one => one === 'herdr-peer')
  const open = allJobs()
    .filter(({ job }) => job.to === ctx.from && OPEN_JOB.has(job.status))
    .sort((a, b) => String(b.job.delivered_at ?? '').localeCompare(String(a.job.delivered_at ?? '')))[0]
  if (!open) {
    return lateAnswer(ctx, { startedAt, reason, aborted, answer, origins })
  }
  const { store } = open
  let job = open.job
  if (!job.delivered_at) {
    return { job }
  }
  if (peerOnly) {
    const said = typeof answer === 'string' ? answer : ''
    const fresh = store.getJob(job.job_id)
    if (reason !== 'answer' || aborted === true || said.trim() === '' || !fresh || !OPEN_JOB.has(fresh.status)) {
      return { job: fresh ?? job, peer: true }
    }
    job = withWorkerText(fresh, said)
    job = withEvent(job, 'message', { message_seq: job.seq, ...relayMark(job) })
    store.putJob(job)
    ticketNote(job, `回報（回覆其他 worker 的訊息後，單繼續）：${preview(said, 160)}`, { type: 'answer', peer: true, job_id: job.job_id, text: said })
    writeWorkerOutput(job.worker)
    return { job, peer: true, notice: noticeOf(job, job.seq) }
  }
  const at = typeof promptAt === 'number' ? promptAt : typeof startedAt === 'number' ? startedAt : null
  const coversJob = at === null || new Date(at).toISOString() >= job.delivered_at
  if (!coversJob) {
    return { job }
  }
  const text = typeof answer === 'string' ? answer : ''
  if (reason === 'answer' && aborted !== true && text.trim() !== '') {
    // Build on the job as it is now, not as it was read above: a message the
    // sender added since (another process) must not be written over. One that
    // has not reached the worker yet means this answer is not the end of the
    // job: it goes to the sender as a report along the way and the job stays
    // open for that message.
    const fresh = store.getJob(job.job_id)
    if (!fresh || !OPEN_JOB.has(fresh.status)) {
      return { job: fresh ?? job }
    }
    const onItsWay = fresh.status === 'pending'
      || (fresh.status === 'sending' && undelivered(fresh).length > 0)
      || String(fresh.delivered_at ?? '') > String(job.delivered_at ?? '')
    if (onItsWay) {
      job = withWorkerText(fresh, text)
      job = withEvent(job, 'message', { message_seq: job.seq, ...relayMark(job) })
      store.putJob(job)
      ticketNote(job, `回報（又有新指示在路上，單繼續）：${preview(text, 160)}`, { type: 'answer', superseded: true, job_id: job.job_id, text })
      writeWorkerOutput(job.worker)
      return { job, superseded: true, notice: noticeOf(job, job.seq) }
    }
    job = withWorkerText(fresh, text)
    const pending = backgroundList(background)
    if (pending.length > 0) {
      // Every answer of a paused turn reaches the sender, with what is in flight
      // now: the real report can come while something it left running still is.
      job = withEvent({ ...job, waiting_at: now() }, 'waiting_background', { message_seq: job.seq, background: pending, ...relayMark(job) })
      store.putJob(job)
      ticketNote(job, `回報（背景工作還在跑：${pending.join('；').slice(0, 120)}）：${preview(text, 160)}`, { type: 'answer', waiting: pending, job_id: job.job_id, text })
      writeWorkerOutput(job.worker)
      return { job, waiting: true, notice: noticeOf(job, job.seq) }
    }
    job = await finishJob(store, { ...job, completed_via: 'answer', answer_seq: job.seq }, relayMark(job))
    ticketNote(job, `回報：${preview(text, 200)}`, { type: 'answer', job_id: job.job_id, text })
    const event = job.events.findLast(one => one.type === 'completed')
    return { job, completed: true, notice: event ? noticeOf(job, event.seq) : undefined }
  }
  if (job.status === 'pending') {
    // A newer message still waits to be sent: the worker gets it next, so a stop now says nothing.
    return { job }
  }
  if (!(job.reminded_at && job.reminded_at >= job.delivered_at)) {
    job = withEvent({ ...job, reminded_at: now() }, 'stopped_without_answer', { reason: typeof reason === 'string' ? reason : 'unknown', ...relayMark(job) })
    store.putJob(job)
    ticketNote(job, `這一輪停了，沒有回報（${typeof reason === 'string' ? reason : 'unknown'}）`)
    return { job, reminded: true, notice: noticeOf(job, job.seq) }
  }
  return { job }
}

/** Prompt origins of a turn that background work started, not a person or another session. */
const LATE_ORIGINS = new Set(['task-notification', 'scheduled-trigger', 'subagent-handback', 'herdr-peer'])

/** What the worker's Stop listed as still in flight, as short lines (at most 10). */
function backgroundList(background) {
  return Array.isArray(background)
    ? background.filter(one => typeof one === 'string' && one.trim() !== '').map(one => one.trim().slice(0, 300)).slice(0, 10)
    : []
}

/** When a job last changed state: its completion, else its delivery, else its queueing. */
function lastStateAt(job) {
  return String(job.completed_at ?? job.delivered_at ?? job.queued_at ?? job.created_at ?? '')
}

/**
 * A turn with no open job: the later answer of the pane's latest job when
 * background work started the turn after that job completed (see turnEnd);
 * a turn the person typed closes that job to later answers. Else nothing.
 */
async function lateAnswer(ctx, { startedAt, reason, aborted, answer, origins }) {
  const kinds = Array.isArray(origins) ? origins.map(String) : []
  if (kinds.length === 0) {
    return { job: null }
  }
  const latest = allJobs()
    .filter(({ job }) => job.to === ctx.from)
    .sort((a, b) => lastStateAt(b.job).localeCompare(lastStateAt(a.job)))[0]
  if (!latest || latest.job.status !== 'completed' || latest.job.late_closed_at) {
    return { job: null }
  }
  const { store } = latest
  let job = latest.job
  const began = typeof startedAt === 'number' ? new Date(startedAt).toISOString() : null
  if (began === null || !job.completed_at || began < job.completed_at) {
    return { job: null }
  }
  if (kinds.includes('composer')) {
    store.putJob({ ...job, late_closed_at: now() })
    return { job: null }
  }
  const text = typeof answer === 'string' ? answer : ''
  if (!kinds.some(kind => LATE_ORIGINS.has(kind)) || reason !== 'answer' || aborted === true || text.trim() === '') {
    return { job: null }
  }
  job = withWorkerText({ ...job, status: 'sent', woken: null, late_answers: (job.late_answers ?? 0) + 1 }, text)
  store.putJob(job)
  job = await finishJob(store, { ...job, completed_via: 'answer', answer_seq: job.seq }, { late: true, ...relayMark(job) })
  ticketNote(job, `回報（背景工作結束後）：${preview(text, 200)}`, { type: 'answer', late: true, job_id: job.job_id, text })
  const event = job.events.findLast(one => one.type === 'completed')
  return { job, completed: true, late: true, notice: event ? noticeOf(job, event.seq) : undefined }
}

/** Marks a job completed (any route) and runs what follows once; `mark` joins its completed event. */
async function finishJob(store, job, mark = {}) {
  // Another bridge process may have finished it a moment ago: finish once.
  const fresh = store.getJob(job.job_id)
  if (fresh && !OPEN_JOB.has(fresh.status)) {
    return fresh
  }
  const done = { ...job, status: 'completed', completed_at: now() }
  if (viaMessages(job)) {
    const sent = (job.messages ?? []).filter(one => one.from === 'worker')
    const last = sent[sent.length - 1]
    done.summary = String(last?.text ?? '').split(/\r?\n/).find(line => line.trim() !== '')?.trim().slice(0, 200) ?? ''
    writeFileSync(job.result_path, `job_id: ${job.job_id}\n\n${sent.map(one => one.text).join('\n\n---\n\n')}\n`, 'utf8')
  }
  const marked = withEvent(done, 'completed', { via: job.completed_via, ...(job.answer_seq ? { message_seq: job.answer_seq } : {}), ...mark })
  delete marked.answer_seq
  store.putJob(marked)
  const out = await onCompleted(store, marked)
  writeWorkerOutput(out.worker)
  await pump(targetOfJob(out)).catch(() => null)
  return out
}

/** A plain prompt typed by the person from the Commander panel (no job). */
export async function promptRaw(ctx, { target, text }) {
  if (!ctx.byUser) {
    throw new BridgeError('not_user', 'raw prompts are for the panel; models use send (jobs)')
  }
  const { paneId, agent } = await resolveTarget(target)
  notSelf(ctx, paneId)
  const { nudged } = await deliver(paneId, agent?.kind ?? 'unknown', String(text))
  return { pane_id: paneId, sent: true, nudged }
}

function readResultHeader(path) {
  if (!path || !existsSync(path)) {
    return null
  }
  const text = readFileSync(path, 'utf8')
  const lines = text.split(/\r?\n/)
  const match = /^job_id:\s*(\S+)/.exec(lines[0] ?? '')
  const summary = lines.slice(1).map(line => line.trim()).find(line => line !== '') ?? ''
  return { jobId: match?.[1] ?? null, summary }
}

/** Marks a job whose result file has appeared (with the right header) completed. */
async function reconcile(store, job) {
  if (!OPEN_JOB.has(job.status)) {
    return job
  }
  const header = readResultHeader(job.result_path)
  if (header && header.jobId === job.job_id) {
    return finishJob(store, { ...job, summary: job.summary ?? header.summary, completed_via: 'result_file' })
  }
  return job
}

export async function jobGet(ctx, { job_id: jobId, limit = 20 } = {}) {
  const store = storeFor(requireWorkspace(ctx))
  if (jobId) {
    const job = store.getJob(jobId)
    if (!job) {
      throw new BridgeError('no_job', `no job ${jobId}`)
    }
    return { job: await reconcile(store, job) }
  }
  const recent = store.listJobs().slice(0, Math.max(1, Math.min(100, Number(limit) || 20)))
  return { jobs: await Promise.all(recent.map(job => reconcile(store, job))) }
}

export async function jobComplete(ctx, { job_id: jobId, summary = '', result, result_path: resultPath }) {
  const store = storeOfJob(requireWorkspace(ctx), String(jobId))
  const job = store.getJob(String(jobId))
  if (!job) {
    throw new BridgeError('no_job', `no job ${jobId}`)
  }
  if (ctx.from && job.to !== ctx.from) {
    throw new BridgeError('not_assignee', `job ${jobId} was sent to ${job.to}, not ${ctx.from}`)
  }
  if (job.status === 'completed') {
    return { job: await tryWake(store, job), accepted: true, already: true }
  }
  // A worker in another repository may not be allowed to write under the
  // bridge's runtime folder: it hands the text over and the bridge writes it.
  const hasText = typeof result === 'string' && result.trim() !== ''
  if (hasText) {
    writeFileSync(job.result_path, `job_id: ${job.job_id}\n\n${result}\n`, 'utf8')
  }
  const path = resultPath && !hasText ? (isAbsolute(resultPath) ? resultPath : resolve(resultPath)) : job.result_path
  if (!existsSync(path)) {
    throw new BridgeError('no_result', `pass the full result as "result", or write it to ${job.result_path} first`)
  }
  const done = await finishJob(store, { ...job, summary: String(summary).slice(0, 500), result_path: path, completed_via: 'tool' })
  ticketNote(done, `回報：${preview(summary || '（沒有摘要）', 200)}`, { type: 'answer', via: 'tool', job_id: job.job_id, text: hasText ? result : String(summary) })
  return { job: done, accepted: true }
}

/** Runs once, at the moment a job becomes completed (by tool, result file or message). */
async function onCompleted(store, job) {
  await notify({}, { title: `job done: ${job.to}`, body: job.summary || job.job_id, sound: 'done' }).catch(() => {})
  return tryWake(store, job)
}

/**
 * Tells the job's sender it finished, once (`woken`). A Claude sender's mod
 * polls jobs and wakes itself, so only other senders get a terminal prompt,
 * and only while idle; a busy one is retried later by wakePending (the Codex
 * commander's MCP server and its dashboard call it).
 */
export async function tryWake(store, job) {
  if (job.status !== 'completed' || job.woken) {
    return job
  }
  const settle = woken => {
    const next = { ...store.getJob(job.job_id), woken }
    store.putJob(next)
    return next
  }
  const agents = await rawAgents().catch(() => null)
  if (!agents) {
    return job
  }
  const sender = agents.find(one => one.pane_id === job.from) ?? null
  if (!sender) {
    return settle('sender_gone')
  }
  if (sender.kind === 'claude') {
    return settle('mod')
  }
  if (sender.status !== 'idle' && sender.status !== 'done') {
    return job
  }
  try {
    await deliver(job.from, sender.kind, `[herdr-bridge] job ${job.job_id} completed by ${job.to}: ${(job.summary || '(no summary)').replace(/\s+/g, ' ')} -- read it with herdr_job_get.`)
    return settle('prompt')
  } catch {
    return job
  }
}

/** Retries the wake of every completed job this pane sent that has not woken it yet. */
export async function wakePending(ctx) {
  const store = storeFor(requireWorkspace(ctx))
  for (const job of store.listJobs().filter(one => one.from === ctx.from && OPEN_JOB.has(one.status))) {
    await reconcile(store, job).catch(() => null)
  }
  const pending = store.listJobs().filter(job => job.from === ctx.from && job.status === 'completed' && !job.woken)
  let woken = 0
  for (const job of pending) {
    if ((await tryWake(store, job)).woken) {
      woken += 1
    }
  }
  return { tried: pending.length, woken }
}

export async function interrupt(ctx, { target, hard = false }) {
  const { paneId } = await resolveTarget(target)
  notSelf(ctx, paneId)
  if (!ctx.byUser) {
    const store = storeFor(requireWorkspace(ctx))
    const managed = store.isOwned(paneId) || store.listJobs().some(job => job.from === ctx.from && job.to === paneId && ACTIVE_JOB.has(job.status))
    if (!managed) {
      throw new BridgeError('not_managed', `${paneId} is not a pane or job you manage; ask the person to interrupt it`)
    }
  }
  await runJson(['agent', 'send-keys', paneId, hard ? 'ctrl+c' : 'esc'])
  return { pane_id: paneId, sent: hard ? 'ctrl+c' : 'esc' }
}

// Workers ------------------------------------------------------------------------

function workerName(name, kind) {
  const base = String(name || `${kind}-worker`).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+/, '')
  const clipped = (base || 'worker').slice(0, 24)
  const candidate = `${clipped}-${Math.random().toString(36).slice(2, 6)}`
  return NAME.test(candidate) ? candidate : `worker-${Math.random().toString(36).slice(2, 6)}`
}

/** A herdr id: `herdr-<kind>-<workspace>-<6 hex>`; no pane, which is known only after the split. */
export function newHerdrId(kind, workspace) {
  return `herdr-${kind}-${workspace}-${randomBytes(3).toString('hex')}`
}

/**
 * The command that starts a Claude worker with this same plugin: the installed
 * copy loads by itself; a working copy goes by --plugin-dir, which also takes
 * precedence over an installed copy of the same name. `permissionMode`: the
 * sender's mode, so the two sessions' cross-session messages are not held for
 * the person's approval (they are when the modes differ).
 */
export function claudeLine(root = TOOL_ROOT, { model, permissionMode } = {}) {
  return ['claude', ...claudeArgs(root, { model, permissionMode })].join(' ')
}

/**
 * The line that starts a Grok Build worker (Grok Build 2.0.25: `grok`, `cursor-agent` and
 * `agent` all start it). No quoted payload (PowerShell 5.1): its work comes as typed jobs, and
 * its final reply goes back by this plugin's Stop hook, which Grok runs from Claude Code
 * plugins. `permissionMode`: the sender's, which Grok takes by the same names.
 * HERDR_GROK_COMMAND names another command (e.g. cursor-agent).
 */
export function grokLine({ permissionMode } = {}) {
  const command = process.env.HERDR_GROK_COMMAND || 'grok'
  const args = PERMISSION_MODES.has(permissionMode) ? ['--permission-mode', permissionMode] : []
  return `& ${[command, ...args].map(one => `'${String(one).replaceAll("'", "''")}'`).join(' ')}`
}

/**
 * The line that starts a pi worker (the pi coding agent) with this plugin's pi extension, which
 * takes its messages from its inbox folder, reports each run's end to the bridge and pi's state
 * to the herdr app, and a few lines of system prompt (pi/worker-prompt.md: who its replies go
 * to). pi has no permission modes of the sender's kind. HERDR_PI_COMMAND names another command.
 */
export function piLine(root = TOOL_ROOT) {
  const command = process.env.HERDR_PI_COMMAND || 'pi'
  const args = [command, '-e', join(root, 'pi', 'herdr-worker.ts'), '--append-system-prompt', join(root, 'pi', 'worker-prompt.md')]
  return `& ${args.map(one => `'${String(one).replaceAll("'", "''")}'`).join(' ')}`
}

/** The line a worker of `kind` starts by (not a launcher's: those start Claude workers). */
function kindLine(kind, { model, permissionMode, launch, payload }) {
  if (kind === 'claude') {
    return launch ? launchLine(launch.argv, claudeArgs(TOOL_ROOT, { model, permissionMode })) : claudeLine(TOOL_ROOT, { model, permissionMode })
  }
  if (kind === 'grok') {
    return grokLine({ permissionMode })
  }
  if (kind === 'pi') {
    return piLine()
  }
  return `& '${process.execPath}' '${CLI_PATH}' codex-launch b64:${Buffer.from(JSON.stringify(payload)).toString('base64')}`
}

/** What a worker's pane gets in its environment for its kind: the Stop hook tells a Grok or pi worker by it. */
function kindEnv(kind) {
  if (kind === 'pi') {
    return { HERDR_COMMANDER_KIND: 'pi', HERDR_PI_INBOX: join(runtimeRoot(), '.pi-inbox') }
  }
  return kind === 'grok' ? { HERDR_COMMANDER_KIND: 'grok' } : {}
}

/** What a Claude worker's line takes after `claude` (or after a launcher's command, which passes it on). */
function claudeArgs(root, { model, permissionMode } = {}) {
  const parts = isInstalledCopy(root) ? [] : [`--plugin-dir '${root}'`]
  if (model && /^[A-Za-z0-9._-]+$/.test(model)) {
    parts.push(`--model ${model}`)
  }
  if (PERMISSION_MODES.has(permissionMode)) {
    parts.push(`--permission-mode ${permissionMode}`)
  }
  return parts
}

/**
 * A worker's launcher and parameter values, checked now (so a bad value is
 * refused before any pane opens): its record fields, or {} for plain `claude`.
 */
function launchFields(kind, launcherName, values) {
  if (launcherName === undefined || launcherName === null || launcherName === '') {
    return {}
  }
  if (kind !== 'claude') {
    throw new BridgeError('bad_launcher', 'a launcher starts a Claude worker; kind must be claude')
  }
  const launcher = getLauncher(String(launcherName))
  const { params } = resolveLaunch(launcher, values ?? {})
  return { launcher: launcher.name, launch_params: params }
}

/** Workers never start panes; a plain pane may while no other live pane holds the commander lease. */
async function requireMayStart(ctx) {
  const ws = requireWorkspace(ctx)
  requireFrom(ctx)
  if (ctx.role === 'worker' || process.env.HERDR_COMMANDER_ROLE === 'worker') {
    throw new BridgeError('worker_cannot_spawn', 'workers do not spawn further workers')
  }
  if (!ctx.byUser && !isCommander(ctx)) {
    const holder = storeFor(ws).getLease()
    if (holder && holder.pane_id !== ctx.from && (await holderAlive(holder))) {
      throw new BridgeError('not_commander', `${holder.pane_id} is this workspace's commander; ask it to spawn workers`)
    }
  }
  return ws
}

/** Splits a pane beside the caller and starts the agent there; waits until herdr sees it settle. */
async function openWorkerPane(ctx, ws, { kind, cwd, direction = 'right', name, model, permissionMode, herdrId, launch = null }) {
  if (backend() === 'hc') {
    return openWorkerTerminal(ctx, ws, { kind, cwd, name, model, permissionMode, herdrId, launch })
  }
  const split = await runJson([
    'pane', 'split', '--pane', ctx.from,
    '--direction', direction === 'down' ? 'down' : 'right',
    '--cwd', cwd,
    '--env', 'HERDR_COMMANDER_ROLE=worker',
    '--env', `HERDR_COMMANDER_PARENT=${ctx.from}`,
    ...Object.entries({ ...kindEnv(kind), ...(launch?.env ?? {}) }).flatMap(([key, value]) => ['--env', `${key}=${value}`]),
    '--no-focus',
  ])
  const paneId = split?.pane?.pane_id
  if (!paneId) {
    throw new BridgeError('split_failed', 'herdr did not return the new pane id')
  }
  const store = storeFor(ws)
  const agentName = workerName(name, kind)
  store.addOwned({ pane_id: paneId, owner: ctx.from, kind, name: agentName, created_at: now() })
  if (herdrId) {
    // Before the agent starts: a Claude worker reports its session by its pane
    // as soon as it is up, while this call still waits for it to settle.
    store.putWorker({ ...store.getWorker(herdrId), pane_id: paneId, agent_name: agentName })
  }
  // The pane shell is PowerShell 5.1, which mangles embedded quotes in native
  // arguments; so the command line typed there carries no quoted payload. A
  // launcher's command stands for `claude` and passes the rest on to it.
  const line = kindLine(kind, { model, permissionMode, launch, payload: { role: 'worker', pane: paneId, workspace: ws } })
  await runJson(['pane', 'run', paneId, line])
  const detected = await waitForAgent(paneId, kind, startWaitMs(kind))
  if (detected) {
    await runJson(['agent', 'rename', paneId, agentName]).catch(() => {})
  }
  return { paneId, agentName, detected }
}

/**
 * The herdr app's form of openWorkerPane: one terminal that runs the worker's
 * line, in the caller's space and tab. Both agents report their state to the
 * app themselves (OSC 7501: Claude Code, and Codex once its update menu is
 * off, measured 2026-12-21 with 0.170.0 and 0.179.0). The terminal's address is not known
 * before it starts, so codex-launch takes it from HC_TERMINAL_ID.
 */
async function openWorkerTerminal(ctx, ws, { kind, cwd, name, model, permissionMode, herdrId, launch }) {
  const agentName = workerName(name, kind)
  const line = kindLine(kind, { model, permissionMode, launch, payload: { role: 'worker', workspace: ws } })
  const env = { HERDR_COMMANDER_ROLE: 'worker', HERDR_COMMANDER_PARENT: ctx.from, ...kindEnv(kind), ...(launch?.env ?? {}) }
  const paneId = await hc.open({ from: ctx.from, cwd, env, line, name: agentName })
  const store = storeFor(ws)
  store.addOwned({ pane_id: paneId, owner: ctx.from, kind, name: agentName, created_at: now() })
  if (herdrId) {
    store.putWorker({ ...store.getWorker(herdrId), pane_id: paneId, agent_name: agentName })
  }
  const detected = await waitForAgent(paneId, kind, startWaitMs(kind))
  return { paneId, agentName, detected }
}

/** The Codex MCP tool: opens a worker pane now and sends it the first task (if any). */
export async function spawn(ctx, { kind = 'claude', name, cwd, task, direction = 'right' }) {
  const ws = await requireMayStart(ctx)
  if (!WORKER_KINDS.includes(kind)) {
    throw new BridgeError('bad_kind', 'kind must be claude, codex, grok or pi')
  }
  const { paneId, agentName, detected } = await openWorkerPane(ctx, ws, { kind, cwd: cwd || process.cwd(), direction, name })
  if (!detected) {
    return { pane_id: paneId, name: agentName, started: false, error: `no ${kind} agent detected in ${paneId} within ${startWaitMs(kind) / 1000}s (check the pane for a trust or login prompt)` }
  }
  const out = { pane_id: paneId, name: agentName, started: true }
  if (detected.agent_status === 'blocked') {
    // A worker that comes up blocked waits on the person (a folder trust or
    // login prompt): typing the task there would answer that prompt.
    out.blocked = true
    out.note = `${paneId} is waiting on a prompt (folder trust, login, ...); the person must answer it in that pane. The task was not sent: send it with SendMessage (or herdr_message_send) once the worker is idle.`
    return out
  }
  if (task) {
    out.job = (await send(ctx, { target: paneId, kind: 'task', body: task })).job
  }
  return out
}

function samePath(a, b) {
  const canon = path => {
    let full = resolve(path)
    try {
      full = realpathSync.native(full)
    } catch {}
    return full.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()
  }
  return canon(a) === canon(b)
}

/**
 * Records a herdr worker and its first job, and returns at once: the herdr id,
 * the output file. The pane is opened by worker-start, which the caller runs
 * in the background (it can take up to startWaitMs while the agent starts).
 * `forbid_cwd`: refuse that folder (herdr_worker_spawn is for other folders).
 * `from_session`: the caller's Claude session (its mod's), so a Claude worker's
 * messages go by Claude's cross-session messages; `permission_mode`: the
 * caller's mode, which a Claude worker starts in. `launcher`, `params`: start
 * the worker by that launcher instead of plain `claude` (launchers.mjs).
 */
export async function workerNew(ctx, { kind = 'claude', name, cwd, task, model, subagent_type: subagentType, description, forbid_cwd: forbidCwd, from_session: fromSession, permission_mode: permissionMode, launcher, params, ticket }) {
  const ws = await requireMayStart(ctx)
  if (!WORKER_KINDS.includes(kind)) {
    throw new BridgeError('bad_kind', 'kind must be claude, codex, grok or pi')
  }
  if (typeof task !== 'string' || task.trim() === '') {
    throw new BridgeError('bad_body', 'the first task is required')
  }
  const dir = cwd || process.cwd()
  let isDir = false
  try {
    isDir = statSync(dir).isDirectory()
  } catch {}
  if (!isDir) {
    throw new BridgeError('no_folder', `${dir} is not an existing folder`)
  }
  if (forbidCwd && samePath(dir, forbidCwd)) {
    throw new BridgeError('same_folder', 'that is this session\'s own folder: use the Agent tool with subagent_type herdr-commander:claude-worker, herdr-commander:codex-worker, herdr-commander:grok-worker or herdr-commander:pi-worker instead')
  }
  const launch = launchFields(kind, launcher, params)
  // A worker works on a ticket: the one named (`ticket`, or a first line
  // `ticket: T-n` of the task), checked before anything is recorded, else a new one.
  const line = ticketLine(task)
  task = line.task
  const asked = ticket || line.ticket ? String(ticket || line.ticket).toUpperCase() : null
  if (asked) {
    await checkTicket(asked)
  }
  if (typeof task !== 'string' || task.trim() === '') {
    throw new BridgeError('bad_body', 'the first task is required')
  }
  const store = storeFor(ws)
  const herdrId = newHerdrId('agent', ws)
  const role = launch.launcher ? [launch.launcher, ...Object.values(launch.launch_params ?? {}).map(String).filter(Boolean)].join('/') : ''
  const ticketId = asked
    ? takeTicket(asked, { herdrId, task, folder: dir })
    : softly(() => tickets.create({ title: description || name || '', folder: dir, role, worker: herdrId, task }).id)
  const worker = {
    herdr_id: herdrId,
    worker_kind: kind,
    pane_id: null,
    owner: ctx.from,
    workspace_id: ws,
    name: typeof name === 'string' && name !== '' ? name : null,
    agent_name: null,
    subagent_type: subagentType ?? null,
    description: description ?? null,
    model: model ?? null,
    permission_mode: PERMISSION_MODES.has(permissionMode) ? permissionMode : null,
    cwd: dir,
    ...launch,
    ticket: ticketId,
    output_file: store.outputPath(herdrId),
    status: 'starting',
    created_at: now(),
  }
  store.putWorker(worker)
  const { job } = await message(ctx, { to: herdrId, text: task, kind: 'task', from_session: fromSession })
  writeWorkerOutput(herdrId)
  return { worker: store.getWorker(herdrId), job, ticket: ticketId }
}

// Tickets (docs/tickets.md, lib/tickets.mjs) ----------------------------------------

function softly(fn) {
  try {
    return fn()
  } catch {
    return null
  }
}

/** `ticket: T-n` alone on the task's first line: the ticket to continue (the Agent tool has no field for it). */
export function ticketLine(task) {
  const text = String(task ?? '')
  const m = /^[ \t]*ticket:[ \t]*(T-[1-9][0-9]*)[ \t]*(?:\r?\n|$)/i.exec(text)
  return m ? { ticket: m[1].toUpperCase(), task: text.slice(m[0].length).replace(/^\s*\n/, '') } : { ticket: null, task: text }
}

async function paneAlive(paneId) {
  if (!paneId) {
    return false
  }
  try {
    return Boolean((await runJson(['pane', 'get', paneId]))?.pane)
  } catch {
    return false
  }
}

/** A ticket a new worker may take: it exists and no live worker is on it. */
async function checkTicket(id) {
  if (!tickets.isId(id)) {
    throw new BridgeError('bad_ticket', `not a ticket id: ${id} (they look like T-12)`)
  }
  if (!tickets.exists(id)) {
    throw new BridgeError('no_ticket', `no ticket ${id}; leave the ticket out for a new one`)
  }
  const t = tickets.get(id)
  const holder = t.worker ? findWorkerById(t.worker)?.worker ?? null : null
  if (holder && liveWorker(holder) && (holder.status === 'starting' || (await paneAlive(holder.pane_id)))) {
    throw new BridgeError('ticket_taken', `${id} already has a live worker, ${holder.herdr_id}${holder.pane_id ? ` (pane ${holder.pane_id})` : ''}: SendMessage to it instead, or TaskStop it first`)
  }
  return t
}

/** Binds a checked ticket to a new worker: reopened when it was closed, the new task added under 任務. */
function takeTicket(id, { herdrId, task, folder }) {
  const at = tickets.stamp()
  tickets.change(id, t => {
    const reopen = tickets.CLOSED.has(t.status)
    // The ticket's folder is where its work is done now: a worker that continues it elsewhere moves it.
    const moved = typeof folder === 'string' && folder !== '' && !samePath(folder, t.folder ?? '')
    return {
      ...t,
      worker: herdrId,
      folder: moved ? folder : t.folder,
      status: reopen ? '進行中' : t.status,
      reason: reopen ? '' : t.reason,
      task: `${t.task}\n\n（${at} ${reopen ? '重新開啟' : '接續'}）\n${task}`.trim(),
      log: [...(t.log ?? []), { at, text: `${reopen ? '重新開啟' : '接續'}：${herdrId}${moved ? `；資料夾 ${t.folder || '（無）'} → ${folder}` : ''}` }],
    }
  })
  return id
}

/** The ticket of the worker a job goes to. */
function ticketOf(job) {
  if (!job?.worker) {
    return null
  }
  return findWorkerById(job.worker)?.worker.ticket ?? null
}

/** How a worker uses its ticket, said once: with the first text it gets (and in a task file). */
function ticketGuide(job) {
  const worker = job?.worker ? findWorkerById(job.worker)?.worker ?? null : null
  const id = worker?.ticket
  if (!id) {
    return ''
  }
  const cli = softly(() => tickets.refreshShim()) ?? CLI_PATH
  if (worker.worker_kind === 'grok' || worker.worker_kind === 'pi') {
    // Grok and pi have no herdr tools, and each run of the bridge's command line asks the person
    // (seen 2026-12-21: a one-word task held 5 minutes on it). The bridge keeps the
    // ticket itself: every reply of the worker goes into its log.
    return `This work is ticket ${id}. The bridge records your replies in it: you do not update it yourself.`
  }
  const tool = worker.worker_kind === 'codex' ? 'the ticket_update tool (MCP server herdr_bridge)' : 'the ticket_update tool (mcp__herdr-commander__ticket_update)'
  return `This work is ticket ${id}. Keep it current with ${tool}: progress (overwritten: what is done, where you are stuck, what is next), decision and lesson (each one appended), status 卡住 with a reason, or 待確認 when you think it is done (with progress). ticket_get shows it; ticket_list finds others (read any, change only your own). Without those tools: node "${cli}" ticket-get, ticket-list, ticket-update (JSON args).`
}

/** What starts each text sent to a worker on a ticket: the id, and on the first one how to use it. */
function ticketTag(job, first) {
  const id = ticketOf(job)
  if (!id) {
    return ''
  }
  if (first) {
    return `[${id}] ${ticketGuide(job)}\n\n`
  }
  // This very instruction took the ticket back from 待確認: say how it closes again.
  const last = softly(() => tickets.get(id).log.at(-1)?.text) ?? ''
  return /；待確認 → 進行中$/.test(last) ? `[${id}] (${id} is 進行中 again: set 待確認 with progress when this is done too) ` : `[${id}] `
}

/**
 * A new instruction on the job's ticket: noted, and a 待確認 or 卡住 ticket
 * back to 進行中 (a worker given more work is neither done nor stuck).
 */
function ticketInstruction(job, text, record = null) {
  const id = ticketOf(job)
  if (id) {
    softly(() => tickets.note(id, text, record, t => (t.status === '待確認' || t.status === '卡住' ? { ticket: { ...t, status: '進行中', reason: '' }, suffix: `；${t.status} → 進行中` } : { ticket: t })))
  }
}

/** What the ticket's worker is doing now, from its jobs (docs/tickets.md §5): nothing anyone keeps. */
function activityOf(workerId) {
  const hit = workerId ? findWorkerById(workerId) : null
  if (!hit || !liveWorker(hit.worker)) {
    return '沒有 worker'
  }
  const jobs = jobsFor({ worker: hit.worker, paneId: '' }).map(one => one.job)
  if (jobs.some(job => OPEN_JOB.has(job.status) && job.events?.at(-1)?.type === 'waiting_background')) {
    return '等背景工作'
  }
  return jobs.some(job => ACTIVE_JOB.has(job.status)) ? '工作中' : '等指示'
}

/** A system line in the job's ticket (and its full record in the ticket's log). Never fails the job. */
function ticketNote(job, text, record = null) {
  const id = ticketOf(job)
  if (id) {
    softly(() => tickets.note(id, text, record))
  }
}

/** A worker leaves its ticket: no worker on it, and 待確認 becomes 完成 when it was closed (`closing`). */
function ticketRelease(worker, text, closing = false) {
  if (!worker?.ticket) {
    return
  }
  softly(() => tickets.change(worker.ticket, t => {
    if (t.worker && t.worker !== worker.herdr_id) {
      return t
    }
    const done = closing && t.status === '待確認'
    const at = tickets.stamp()
    return {
      ...t,
      worker: '',
      status: done ? '完成' : t.status,
      log: [...(t.log ?? []), { at, text: done ? `${text}；待確認 → 完成` : `${text}（狀態維持 ${t.status}）` }],
    }
  }))
}

/** The live herdr worker this pane is, if any. */
function selfWorker(ctx) {
  return ctx.from ? findWorker(one => one.pane_id === ctx.from && liveWorker(one))?.worker ?? null : null
}

function isWorkerCaller(ctx) {
  return Boolean(selfWorker(ctx)) || ctx.role === 'worker'
}

function ownTicket(ctx, id) {
  const asked = id ? String(id).toUpperCase() : null
  const own = selfWorker(ctx)?.ticket ?? null
  const pick = asked ?? own
  if (!pick) {
    throw new BridgeError('no_ticket', 'give the ticket id (T-12): this pane has no ticket of its own')
  }
  return { id: pick, own }
}

export function ticketGet(ctx, { id } = {}) {
  const { id: pick } = ownTicket(ctx, id)
  const t = tickets.get(pick)
  return { ...t, activity: activityOf(t.worker), path: tickets.ticketPath(pick) }
}

export function ticketList(ctx, { folder, role, status, query, limit } = {}) {
  const rows = tickets.list({ folder, role, status, query, limit }).map(row => ({ ...row, activity: activityOf(row.worker) }))
  return { tickets: rows, dir: tickets.ticketsDir() }
}

/** Starts a role's consolidation (docs/tickets.md §8): what to look at, as a batch. */
export function ticketConsolidateBegin(ctx, { role } = {}) {
  return tickets.consolidateBegin({ role })
}

/** Marks a batch consolidated, notes where each ticket went, and commits the work folder. */
export function ticketConsolidateDone(ctx, { batch, notes } = {}) {
  return tickets.consolidateDone({ batch, notes })
}

/** Where a turn began: the first transcript line of its prompt (its last 4 MB read; earlier means longer). */
export function turnStartedAt(transcriptPath, promptId) {
  if (typeof transcriptPath !== 'string' || transcriptPath === '') {
    return null
  }
  let text = ''
  let cut = false
  try {
    const fd = openSync(transcriptPath, 'r')
    try {
      const size = fstatSync(fd).size
      const take = Math.min(size, 4 * 1024 * 1024)
      const buffer = Buffer.alloc(take)
      readSync(fd, buffer, 0, take, size - take)
      text = buffer.toString('utf8')
      cut = take < size
    } finally {
      closeSync(fd)
    }
  } catch {
    return null
  }
  const lines = text.split('\n')
  if (cut) {
    lines.shift()
  }
  let first = null
  let starter = null
  for (const line of lines) {
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    const at = Date.parse(row?.timestamp ?? '')
    if (!Number.isFinite(at)) {
      continue
    }
    if (promptId && row.promptId === promptId) {
      first = first === null ? at : Math.min(first, at)
    }
    if (row.type === 'user' && row.origin && typeof row.origin === 'object' && !row.isSidechain) {
      starter = at
    }
  }
  // No line of that prompt (an engine that names it differently): the last turn-starting line.
  return first ?? starter
}

/**
 * The Stop hook's question (bridge/stop-hook.mjs, docs/tickets.md §6): a
 * worker on a ticket whose turn ran `minutes` (AGENT_TICKET_REMIND_MINUTES,
 * default 5) or more without its progress written is held once, to write it.
 */
export function ticketReminder(ctx, { session_id: sessionId, transcript_path: transcriptPath, prompt_id: promptId, stop_hook_active: active, minutes, now: at } = {}) {
  if (active === true) {
    return { remind: false, why: 'held once already' }
  }
  const hit = (typeof sessionId === 'string' && sessionId !== '' ? findWorker(one => one.session_id === sessionId && liveWorker(one)) : null)
    ?? (ctx.from ? findWorker(one => one.pane_id === ctx.from && liveWorker(one)) : null)
  const id = hit?.worker.ticket
  if (!id) {
    return { remind: false, why: 'not a worker on a ticket' }
  }
  const limit = Number(minutes ?? process.env.AGENT_TICKET_REMIND_MINUTES ?? 5)
  const started = turnStartedAt(transcriptPath, promptId)
  if (started === null || !Number.isFinite(limit)) {
    return { remind: false, why: 'turn start unknown' }
  }
  const ran = ((typeof at === 'number' ? at : Date.now()) - started) / 60000
  if (ran < limit) {
    return { remind: false, why: 'short turn', ticket: id }
  }
  const last = tickets.progressAt(id)
  if (last && Date.parse(last) >= started) {
    return { remind: false, why: 'progress written', ticket: id }
  }
  const tool = hit.worker.worker_kind === 'codex' ? 'ticket_update' : 'ticket_update (mcp__herdr-commander__ticket_update)'
  return {
    remind: true,
    ticket: id,
    reason: `[${id}] Before this turn ends: it has run ${Math.floor(ran)} minutes and ticket ${id}'s progress was not written in it. Call ${tool} with progress (what is done, where it stands, what is next; a decision or lesson too if there was one; status 待確認 if the work is done, 卡住 with a reason if you are stuck). Then end the turn with your full report again: your last reply is what goes back to whoever gave you the work.`,
  }
}

/**
 * The Stop hook for whoever gave the work (docs/tickets.md §6): a ticket set 待確認
 * by a worker this pane started, whose work has come back (no job to it still
 * open), is the dispatcher's to decide. Its turn is held once to set 完成, or
 * 進行中 / 卡住 when it is not done, so no ticket waits on 待確認 for someone to remember it.
 */
export function ticketDecisionReminder(ctx, { stop_hook_active: active } = {}) {
  if (active === true) {
    return { remind: false, why: 'held once already' }
  }
  if (!ctx.from) {
    return { remind: false, why: 'no pane' }
  }
  const waiting = []
  for (const row of softly(() => tickets.list({ status: '待確認', limit: 200 })) ?? []) {
    const hit = row.worker ? findWorkerById(row.worker) : null
    if (!hit || hit.worker.owner !== ctx.from) {
      continue
    }
    const open = hit.store.listJobs().some(job => job.worker === row.worker && ACTIVE_JOB.has(job.status))
    if (!open) {
      waiting.push(row.id)
    }
  }
  if (waiting.length === 0) {
    return { remind: false, why: 'nothing to decide' }
  }
  const ids = waiting.join(', ')
  return {
    remind: true,
    tickets: waiting,
    reason: `Before this turn ends: ${ids} ${waiting.length > 1 ? 'are' : 'is'} 待確認 — a worker you started says its work is done, and the ticket's status is yours to decide, without asking the person. Check what it handed in (and do the follow-up you were asked for), then call ticket_update (mcp__herdr-commander__ticket_update) with id and status: 完成 when it is done; 進行中 or 卡住 (with a reason) when it is not. Then end the turn with your reply again.`,
  }
}

/**
 * Changes a ticket. A worker changes only its own (progress, decision, lesson,
 * status 進行中 / 卡住 / 待確認 with reason); the commander, the person and the
 * CLI outside a worker pane change any, any field. 卡住 and 待確認 come with
 * progress, 卡住 with a reason.
 */
export function ticketUpdate(ctx, { id, progress, decision, lesson, status, reason, title, related } = {}) {
  const { id: pick, own } = ownTicket(ctx, id)
  const worker = isWorkerCaller(ctx)
  if (worker && pick !== own) {
    throw new BridgeError('not_your_ticket', `${pick} is not this worker's ticket${own ? ` (${own} is)` : ''}: a worker reads any ticket but changes only its own`)
  }
  const has = value => typeof value === 'string' && value.trim() !== ''
  if (status !== undefined && !tickets.STATUSES.includes(status)) {
    throw new BridgeError('bad_status', `status is one of ${tickets.STATUSES.join(', ')}`)
  }
  if (worker && (status === '完成' || status === '放棄')) {
    throw new BridgeError('bad_status', `a worker sets 進行中, 卡住 or 待確認; ${status} is the commander's (待確認 becomes 完成 when the worker is closed)`)
  }
  if (worker && (title !== undefined || related !== undefined)) {
    throw new BridgeError('not_allowed', 'a worker does not change the title or related tickets')
  }
  if ((status === '卡住' || status === '待確認') && !has(progress)) {
    throw new BridgeError('needs_progress', `status ${status} comes with progress: write where it stands now`)
  }
  if (status === '卡住' && !has(reason)) {
    throw new BridgeError('needs_reason', 'status 卡住 comes with a reason (waiting on the person, someone else, something outside)')
  }
  if (![progress, decision, lesson, status, title, related].some(value => value !== undefined)) {
    throw new BridgeError('nothing_to_change', 'give progress, decision, lesson or status')
  }
  const at = tickets.stamp()
  const changed = []
  const next = tickets.change(pick, t => {
    const out = { ...t }
    if (has(progress)) {
      out.progress = progress
      changed.push('進度')
    }
    if (has(decision)) {
      out.decisions = [...(t.decisions ?? []), { at, text: decision }]
      changed.push('決定')
    }
    if (has(lesson)) {
      out.lessons = [...(t.lessons ?? []), { at, text: lesson }]
      changed.push('經驗')
    }
    if (status !== undefined) {
      out.status = status
      out.reason = status === '卡住' ? String(reason).replace(/[\r\n]+/g, ' ').trim() : ''
      changed.push(`狀態 → ${status}${status === '卡住' ? `（${out.reason}）` : ''}`)
    }
    if (has(title)) {
      out.title = title
      changed.push('標題')
    }
    if (Array.isArray(related)) {
      out.related = related.map(String).filter(tickets.isId)
      changed.push('關聯')
    }
    out.log = [...(t.log ?? []), { at, text: `更新：${changed.join('、')}${worker ? '' : `（${ctx.from || 'CLI'}）`}` }]
    return out
  })
  softly(() => tickets.appendRecord(pick, { type: 'update', by: ctx.from || 'cli', progress, decision, lesson, status, reason }))
  return { id: pick, status: next.status, updated: next.updated, changed, path: tickets.ticketPath(pick) }
}

/** Opens the pane of a recorded herdr worker and delivers its queued job. */
export async function workerStart(ctx, { herdr_id: herdrId }) {
  const ws = requireWorkspace(ctx)
  const store = storeFor(ws)
  const worker = store.getWorker(String(herdrId))
  if (!worker || worker.owner !== ctx.from) {
    throw new BridgeError('no_worker', `no herdr worker ${herdrId} of ${ctx.from}`)
  }
  if (worker.status !== 'starting') {
    return { worker }
  }
  const failWith = (status, type, note) => {
    const next = { ...store.getWorker(worker.herdr_id), status, note }
    store.putWorker(next)
    if (status === 'failed') {
      ticketRelease(next, `worker 啟動失敗：${preview(note, 160)}`)
    }
    for (const { store: jobStore, job } of jobsFor({ worker: next, paneId: '' })) {
      if (ACTIVE_JOB.has(job.status)) {
        const marked = withEvent(status === 'failed' ? { ...job, status: 'failed', error: note } : job, type, { note })
        jobStore.putJob(marked)
      }
    }
    writeWorkerOutput(next.herdr_id)
    return { worker: next }
  }
  let opened
  try {
    // The launcher file is read again here: it may have changed since worker-new.
    const launch = worker.launcher ? resolveLaunch(getLauncher(worker.launcher), worker.launch_params ?? {}) : null
    opened = await openWorkerPane(ctx, ws, { kind: worker.worker_kind, cwd: worker.cwd, name: worker.name ?? worker.description ?? undefined, model: worker.model ?? undefined, permissionMode: worker.permission_mode ?? undefined, herdrId: worker.herdr_id, launch })
  } catch (error) {
    return failWith('failed', 'start_failed', `${error.code ?? 'error'}: ${error.message ?? error}`)
  }
  const { paneId, agentName, detected } = opened
  store.putWorker({ ...store.getWorker(worker.herdr_id), pane_id: paneId, agent_name: agentName })
  if (!detected) {
    // What the pane shows says why (a launcher that exited with an error, a prompt).
    const tail = await runText(['pane', 'read', paneId, '--source', 'recent-unwrapped', '--lines', '15']).then(text => text.replace(/\s+$/, '')).catch(() => '')
    const by = worker.launcher ? ` (started by launcher ${worker.launcher})` : ''
    return failWith('failed', 'start_failed', `no ${worker.worker_kind} agent detected in ${paneId}${by} within ${startWaitMs(worker.worker_kind) / 1000}s (check the pane for a trust or login prompt)${tail ? `; the pane's last lines:\n${tail}` : ''}`)
  }
  if (detected.agent_status === 'blocked') {
    return failWith('blocked', 'start_blocked', `${paneId} is waiting on a prompt (folder trust, login, ...); the person must answer it in that pane. The task goes out once the worker is idle.`)
  }
  const running = { ...store.getWorker(worker.herdr_id), status: 'running', running_at: now() }
  store.putWorker(running)
  await pump({ worker: running, paneId, kind: running.worker_kind })
  writeWorkerOutput(running.herdr_id)
  return { worker: store.getWorker(worker.herdr_id) }
}

/**
 * TaskStop: ends a herdr worker (Ctrl+C, then its pane closes), without asking
 * (as native TaskStop). Only workers this caller started; `matched: false`
 * when the id is not herdr's at all.
 */
export async function stop(ctx, { target }) {
  requireFrom(ctx)
  const ws = requireWorkspace(ctx)
  const name = String(target ?? '')
  const store = storeFor(ws)
  const hit = await resolveRecipient(ctx, name)
  if (!hit) {
    return { matched: false }
  }
  const owned = hit.paneId ? store.getOwned().find(one => one.pane_id === hit.paneId) : null
  const mine = hit.worker ? hit.worker.owner === ctx.from : owned?.owner === ctx.from
  if (!mine) {
    throw new BridgeError('not_owned', `${hit.worker?.herdr_id ?? hit.paneId} was not started by this pane; TaskStop ends only herdr workers this pane started`)
  }
  if (hit.paneId) {
    await runJson(['agent', 'send-keys', hit.paneId, 'ctrl+c']).catch(() => {})
    if (store.isOwned(hit.paneId)) {
      await runJson(['pane', 'close', hit.paneId]).catch(() => {})
      store.removeOwned(hit.paneId)
      dropPiInbox(hit.paneId)
    }
  }
  if (hit.worker) {
    hit.store.putWorker({ ...hit.worker, status: 'stopped', stopped_at: now() })
    ticketRelease(hit.worker, 'worker 已關閉', true)
  }
  let stopped = 0
  let cancelled = 0
  for (const { store: jobStore, job } of jobsFor(hit)) {
    if (OPEN_JOB.has(job.status)) {
      jobStore.putJob(withEvent({ ...job, status: 'stopped', ended_at: now() }, 'stopped', { by: ctx.from }))
      stopped += 1
    } else if (job.status === 'queued') {
      jobStore.putJob(withEvent({ ...job, status: 'cancelled', ended_at: now() }, 'cancelled', { by: ctx.from }))
      cancelled += 1
    }
  }
  if (hit.worker) {
    writeWorkerOutput(hit.worker.herdr_id)
  }
  return { kind: 'agent', herdr_id: hit.worker?.herdr_id ?? null, pane_id: hit.paneId || null, closed: Boolean(hit.paneId), stopped_jobs: stopped, cancelled_jobs: cancelled }
}

/**
 * Any SendMessage from a Claude pane in herdr: a reply when this pane works on
 * a job of that recipient, else a message to a herdr worker, agent or pane,
 * else `none` (the mod hands it to Claude's own SendMessage).
 */
/**
 * A worker's message to another Claude worker: no job. Sent straight to that
 * worker's Claude session by the caller's mod, it takes no place in the
 * worker's queue, so it never stands in front of what its owner sends
 * (2026-12-14: two workers' notes to each other became jobs, waited to be sent
 * and held every later instruction of the commander behind them). Both
 * tickets note it. Null when this is not such a message.
 */
function peerSend(ctx, target, text) {
  const target_worker = target.worker
  if (!target_worker || target_worker.worker_kind !== 'claude' || !liveWorker(target_worker) || !isWorkerCaller(ctx)) {
    return null
  }
  const me = selfWorker(ctx)
  if (me?.herdr_id === target_worker.herdr_id) {
    return null
  }
  const who = `${me?.name || ctx.from}（pane ${ctx.from}${me?.ticket ? `，${me.ticket}` : ''}）`
  const header = `[herdr] A message from another herdr worker, ${me?.name || ctx.from} (pane ${ctx.from}${me?.ticket ? `, ticket ${me.ticket}` : ''}), not from whoever gave you your work: it is no job and changes nothing of yours unless your own instructions say so. To answer it, SendMessage to ${me?.herdr_id ?? ctx.from}.`
  const session = target_worker.session_id ?? null
  if (session && me?.ticket) {
    softly(() => tickets.note(me.ticket, `傳給 worker ${target_worker.name || target_worker.pane_id}（${target_worker.ticket ?? '無工作單'}）：${preview(text, 120)}`, { type: 'peer', to: target_worker.herdr_id, text }))
  }
  if (session && target_worker.ticket) {
    softly(() => tickets.note(target_worker.ticket, `收到 worker ${who}的訊息：${preview(text, 120)}`, { type: 'peer', from: me?.herdr_id ?? ctx.from, text }))
  }
  return {
    action: 'peer',
    to: target_worker.herdr_id,
    name: target_worker.name ?? null,
    session_id: session,
    text: `${header}\n\n${text}`,
  }
}

export async function route(ctx, { to, text, from_session: fromSession }) {
  const replied = await reply(ctx, { to, text })
  if (replied.routed) {
    return { action: 'reply', ...replied }
  }
  const target = to === 'main' ? null : await resolveRecipient(ctx, to).catch(() => null)
  if (!target) {
    return { action: 'none' }
  }
  const peer = peerSend(ctx, target, text)
  if (peer) {
    return peer
  }
  const sent = await message(ctx, { to, text, kind: 'task', from_session: fromSession })
  return { ...sent, action: 'message', how: sent.action }
}

/** Polls herdr until it recognizes an agent of `kind` in the pane and it settles. */
async function waitForAgent(paneId, kind, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const pane = await runJson(['pane', 'get', paneId]).catch(() => null)
    const info = pane?.pane
    if (info?.agent === kind && ['idle', 'done', 'blocked'].includes(info.agent_status)) {
      // A TUI can flash a settled state while it is still drawing: take the
      // state only when it holds across two reads.
      await new Promise(done => setTimeout(done, Number(process.env.HERDR_BRIDGE_SETTLE_MS ?? 2000)))
      const again = (await runJson(['pane', 'get', paneId]).catch(() => null))?.pane
      if (again?.agent === kind && again.agent_status === info.agent_status) {
        return again
      }
      continue
    }
    await new Promise(done => setTimeout(done, 1500))
  }
  return null
}

export async function closePane(ctx, { pane }) {
  const store = storeFor(requireWorkspace(ctx))
  if (!store.isOwned(pane)) {
    throw new BridgeError('not_owned', `${pane} was not created by the bridge; it will not close it`)
  }
  await runJson(['pane', 'close', pane])
  store.removeOwned(pane)
  dropPiInbox(pane)
  return { closed: pane }
}

// Output files: what the model Reads ---------------------------------------------

function stamp(iso) {
  return String(iso ?? '').replace('T', ' ').slice(0, 19)
}

/** Rewrites a herdr worker's output file from the records (and a screen, when given). */
function writeWorkerOutput(herdrId, screen = null) {
  if (!herdrId) {
    return
  }
  const hit = findWorkerById(herdrId)
  if (!hit) {
    return
  }
  const { worker } = hit
  const jobs = jobsFor({ worker, paneId: worker.pane_id ?? '' }).map(({ job }) => job).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
  const lines = [
    `# herdr worker ${worker.herdr_id}`,
    '',
    `${worker.worker_kind} worker${worker.name ? ` "${worker.name}"` : ''}${worker.launcher ? ` · launcher ${worker.launcher}${Object.keys(worker.launch_params ?? {}).length ? ` (${Object.entries(worker.launch_params).map(([key, value]) => `${key}=${value}`).join(', ')})` : ''}` : ''} · status ${worker.status} · pane ${worker.pane_id ?? '(starting)'} · folder ${worker.cwd} · started by ${worker.owner}`,
    worker.note ? `Note: ${worker.note}` : '',
    'Read this file again for the latest; it is rewritten on every message and on every Read.',
  ]
  for (const job of jobs) {
    lines.push('', `## Job ${job.job_id} (${job.status}) from ${job.from}`, '', '### Task', '', job.body)
    for (const one of job.messages ?? []) {
      lines.push('', `### ${stamp(one.at)} ${one.from === 'worker' ? 'worker → sender' : 'sender → worker'}`, '', one.text)
    }
    if (job.status === 'completed' && !viaMessages(job) && existsSync(job.result_path)) {
      lines.push('', `### Result (${job.result_path})`, '', readFileSync(job.result_path, 'utf8').slice(0, 20000))
    }
  }
  if (screen !== null) {
    lines.push('', `## Screen of ${worker.pane_id} (${stamp(now())})`, '', '```', screen, '```')
  }
  writeFileSync(worker.output_file, `${lines.filter(line => line !== null).join('\n')}\n`, 'utf8')
}

function under(path, dir) {
  const norm = value => resolve(value).replace(/[\\/]+/g, '/').toLowerCase()
  const full = norm(path)
  const base = `${norm(dir)}/`
  return full.startsWith(base) ? full.slice(base.length) : null
}

/**
 * Called by the mod before a Read of a runtime file: a herdr worker's output
 * file gets its pane's current screen; a pane screen file (panes/<pane>.txt)
 * is (re)written from herdr. Anything else is left alone.
 */
export async function refresh(ctx, { path }) {
  const rest = under(String(path ?? ''), runtimeRoot())
  if (rest === null) {
    return { refreshed: false }
  }
  const [ws, folder, file] = rest.split('/')
  if (!ws || !/^[a-z0-9_-]+$/.test(ws) || !file) {
    return { refreshed: false }
  }
  const known = runtimeWorkspaces().find(one => one.toLowerCase() === ws)
  if (!known) {
    return { refreshed: false }
  }
  const store = storeFor(known)
  if (folder === 'out' && file.endsWith('.md')) {
    const worker = store.listWorkers().find(one => `${one.herdr_id.toLowerCase()}.md` === file)
    if (!worker) {
      return { refreshed: false }
    }
    let screen = null
    if (worker.pane_id && worker.status !== 'stopped') {
      screen = await runText(['pane', 'read', worker.pane_id, '--source', 'recent-unwrapped', '--lines', '120']).then(text => text.replace(/\s+$/, '')).catch(error => `(cannot read the pane: ${error.message ?? error})`)
    }
    writeWorkerOutput(worker.herdr_id, screen)
    return { refreshed: true, path: worker.output_file }
  }
  if (folder === 'panes' && file.endsWith('.txt')) {
    const paneId = file.slice(0, -4).replace(/^(w[a-z0-9]+)-(p[a-z0-9]+)$/i, '$1:$2')
    const agents = await rawAgents().catch(() => [])
    const real = agents.find(one => one.pane_id.toLowerCase() === paneId.toLowerCase())?.pane_id ?? paneId
    let text
    try {
      text = (await read(ctx, { target: real, lines: 200 })).text
    } catch (error) {
      text = `(cannot read ${real}: ${error.message ?? error})`
    }
    const target = store.panePath(real)
    writeFileSync(target, `# Screen of herdr pane ${real} (${stamp(now())}); Read this file again for the latest\n\n${text}\n`, 'utf8')
    return { refreshed: true, path: target }
  }
  return { refreshed: false }
}

// Lifecycle, metadata, notifications ---------------------------------------------

const STATES = new Set(['idle', 'working', 'blocked', 'unknown'])

export async function report(ctx, { state, agent = 'claude', message }) {
  requireFrom(ctx)
  if (!STATES.has(state)) {
    throw new BridgeError('bad_state', `state must be one of ${[...STATES].join(', ')}`)
  }
  // herdr's parser takes the pane id right after the subcommand, before options.
  const args = ['pane', 'report-agent', ctx.from, '--source', SOURCE, '--agent', agent, '--state', state]
  if (message) {
    args.push('--message', String(message).slice(0, 200))
  }
  await runJson(args)
  return { reported: state }
}

export async function releaseAgent(ctx, { agent = 'claude' } = {}) {
  requireFrom(ctx)
  await runJson(['pane', 'release-agent', ctx.from, '--source', SOURCE, '--agent', agent])
  return { released: true }
}

export async function reportSession(ctx, { agent = 'claude', session_id: sessionId }) {
  requireFrom(ctx)
  softly(() => tickets.refreshShim())
  await runJson(['pane', 'report-agent-session', ctx.from, '--source', SOURCE, '--agent', agent, '--agent-session-id', String(sessionId)])
  return { reported: true }
}

export async function metadata(ctx, { title, display_agent: displayAgent, agent = 'claude' }) {
  requireFrom(ctx)
  const args = ['pane', 'report-metadata', ctx.from, '--source', SOURCE, '--agent', agent]
  if (title === null) {
    args.push('--clear-title')
  } else if (title !== undefined) {
    args.push('--title', String(title).slice(0, 120))
  }
  if (displayAgent === null) {
    args.push('--clear-display-agent')
  } else if (displayAgent !== undefined) {
    args.push('--display-agent', String(displayAgent).slice(0, 40))
  }
  await runJson(args)
  return { reported: true }
}

export async function notify(ctx, { title, body, sound = 'none' }) {
  const args = ['notification', 'show', String(title).slice(0, 80)]
  if (body) {
    args.push('--body', String(body).slice(0, 300))
  }
  if (['none', 'done', 'request'].includes(sound)) {
    args.push('--sound', sound)
  }
  await runJson(args)
  return { shown: true }
}

// One-call view for the Claude mod's poll ----------------------------------------

/**
 * Agents, this workspace's lease, the caller's jobs (reconciled, with their
 * messages and events) and its herdr workers, in one process. It also moves
 * things on: a worker that was blocked at start and is now idle gets its
 * queued job.
 */
/**
 * Moves old records out of the folders every call scans, into each
 * workspace's archive/ (by id they are still found). A job goes when it has
 * ended (not in ACTIVE_JOB), last changed `days` ago or more, and its worker
 * is gone or stopped; a worker goes when it is stopped or failed, last changed
 * `days` ago or more, and no job left in the scanned folders names it. Run
 * apart from any call (cli.mjs starts it at most once a day), never on the
 * way to an answer: one scan of a thousand records costs seconds on Windows.
 */
export function archiveOld(ctx = {}, { days = 3 } = {}) {
  const cutoff = Date.now() - Math.max(0, Number(days) || 0) * 86400000
  const old = record => Date.parse(record.updated_at ?? record.ended_at ?? record.completed_at ?? record.created_at ?? '') < cutoff
  const stores = runtimeWorkspaces().map(ws => storeFor(ws))
  const workers = new Map(stores.flatMap(store => store.listWorkers().map(worker => [worker.herdr_id, worker])))
  let jobs = 0
  for (const store of stores) {
    for (const job of store.listJobs()) {
      const worker = job.worker ? workers.get(job.worker) : null
      if (ACTIVE_JOB.has(job.status) || !old(job) || (worker && liveWorker(worker))) {
        continue
      }
      try {
        store.archiveJob(job.job_id)
        jobs += 1
      } catch {}
    }
  }
  const named = new Set(stores.flatMap(store => store.listJobs().map(job => job.worker).filter(Boolean)))
  let archivedWorkers = 0
  for (const store of stores) {
    for (const worker of store.listWorkers()) {
      if (liveWorker(worker) || !old(worker) || named.has(worker.herdr_id)) {
        continue
      }
      try {
        store.archiveWorker(worker.herdr_id)
        archivedWorkers += 1
      } catch {}
    }
  }
  return { jobs, workers: archivedWorkers }
}

export async function snapshot(ctx) {
  const agents = await listAgents(ctx)
  const store = storeFor(requireWorkspace(ctx))
  const workers = store.listWorkers().filter(one => one.owner === ctx.from)
  for (const worker of workers.filter(one => one.status === 'blocked' && one.pane_id)) {
    const pane = agents.find(one => one.pane_id === worker.pane_id)
    if (pane && (pane.status === 'idle' || pane.status === 'done')) {
      const running = { ...worker, status: 'running', running_at: now(), note: undefined }
      store.putWorker(running)
      await pump({ worker: running, paneId: running.pane_id, kind: running.worker_kind }).catch(() => null)
    }
  }
  const list = store.listJobs().filter(job => !ctx.from || job.from === ctx.from || job.to === ctx.from)
  const shown = [...list.filter(job => ACTIVE_JOB.has(job.status)), ...list.filter(job => !ACTIVE_JOB.has(job.status)).slice(0, 20)]
  const reconciled = await Promise.all(shown.map(job => reconcile(store, job)))
  const jobsByWorker = new Map()
  for (const job of reconciled) {
    if (job.worker) {
      jobsByWorker.set(job.worker, [...(jobsByWorker.get(job.worker) ?? []), job])
    }
  }
  const view = store.listWorkers().filter(one => one.owner === ctx.from).slice(0, 30).map(worker => {
    const own = jobsByWorker.get(worker.herdr_id) ?? []
    return { ...worker, job: own.find(job => OPEN_JOB.has(job.status))?.job_id ?? null, queued: jobsFor({ worker, paneId: worker.pane_id ?? '' }).filter(({ job }) => job.status === 'queued').length }
  })
  return { agents, lease: store.getLease(), jobs: reconciled, workers: view, runtime: runtimeRoot(), panes_dir: store.panesDir }
}

// Codex launch arguments (one source for herdr-codex.ps1 and spawn) ---------------

const INSTRUCTIONS = {
  commander: join(CODEX_DIR, 'instructions', 'commander.md'),
  worker: join(CODEX_DIR, 'instructions', 'worker.md'),
}

/** TOML basic string: JSON string syntax is a subset TOML accepts. */
function toml(value) {
  return JSON.stringify(value)
}

export function codexArgs({ role = 'worker', pane = '', workspace = '' } = {}) {
  if (!INSTRUCTIONS[role]) {
    throw new BridgeError('bad_role', 'role must be commander or worker')
  }
  const instructions = readFileSync(INSTRUCTIONS[role], 'utf8')
  const serverArgs = [MCP_PATH, '--role', role]
  if (pane) {
    serverArgs.push('--pane', pane)
  }
  if (workspace) {
    serverArgs.push('--workspace', workspace)
  }
  const args = [
    '-c', `developer_instructions=${toml(instructions)}`,
    '-c', `mcp_servers.herdr_bridge.command=${toml(process.execPath)}`,
    '-c', `mcp_servers.herdr_bridge.args=${JSON.stringify(serverArgs)}`,
    '-c', 'memories.generate_memories=false',
    '-c', 'memories.use_memories=false',
    // The "Update available" menu holds a fresh Codex before it reports any
    // state (seen 2026-12-21, 0.170.0 → 0.171.0): no one is there to answer it.
    '-c', 'check_for_update_on_startup=false',
    // The shared background server would run Codex's commands outside this
    // pane (the herdr app's own instructions require it for Codex).
    '--no-daemon',
  ]
  if (role === 'commander') {
    args.push('-s', 'read-only')
  }
  return args
}

/** The Codex CLI entry script (npm's bin/codex.js), run with this node. */
export function codexEntry() {
  const candidates = [
    process.env.HERDR_CODEX_JS,
    join(dirname(process.execPath), 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
  ].filter(Boolean)
  const found = candidates.find(path => existsSync(path))
  if (!found) {
    throw new BridgeError('codex_missing', `codex.js not found (looked in ${candidates.join(', ')}); set HERDR_CODEX_JS`)
  }
  return found
}
