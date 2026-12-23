// Command table shared by the CLI and the MCP server: name → operation, the
// MCP tool that exposes it (if any), its input schema and which roles see it.
import * as ops from './ops.mjs'

const target = { type: 'string', description: 'pane id (wA:p3) or herdr agent name' }

export const COMMANDS = {
  whereami: { run: ops.whereami },
  agents: { run: ops.listAgents },
  snapshot: { run: ops.snapshot },
  archive: { run: ops.archiveOld },
  read: { run: ops.read },
  explain: { run: ops.explain },
  focus: { run: ops.focus },
  lease: { run: ops.lease },
  claim: { run: ops.claim },
  release: { run: ops.release },
  send: { run: ops.send },
  message: { run: ops.message },
  reply: { run: ops.reply },
  route: { run: ops.route },
  'turn-end': { run: ops.turnEnd },
  'send-take': { run: ops.sendTake },
  'send-done': { run: ops.sendDone },
  'relay-done': { run: ops.relayDone },
  'worker-session': { run: ops.workerSession },
  'peer-message': { run: ops.peerMessage },
  'worker-new': { run: ops.workerNew },
  launchers: { run: ops.launchers },
  'worker-start': { run: ops.workerStart },
  stop: { run: ops.stop },
  refresh: { run: ops.refresh },
  prompt: { run: ops.promptRaw },
  'job-get': { run: ops.jobGet },
  'job-complete': { run: ops.jobComplete },
  'wake-pending': { run: ops.wakePending },
  interrupt: { run: ops.interrupt },
  spawn: { run: ops.spawn },
  close: { run: ops.closePane },
  report: { run: ops.report },
  'release-agent': { run: ops.releaseAgent },
  'report-session': { run: ops.reportSession },
  metadata: { run: ops.metadata },
  notify: { run: ops.notify },
  'codex-args': { run: (ctx, args) => ({ args: ops.codexArgs(args) }) },
  'ticket-get': { run: ops.ticketGet },
  'ticket-list': { run: ops.ticketList },
  'ticket-update': { run: ops.ticketUpdate },
  'ticket-consolidate-begin': { run: ops.ticketConsolidateBegin },
  'ticket-consolidate-done': { run: ops.ticketConsolidateDone },
}

const TICKET_STATUS = { type: 'string', enum: ['進行中', '卡住', '待確認', '完成', '放棄'] }

/** MCP tools (Codex side). `roles` lists who sees each tool. */
export const TOOLS = [
  {
    name: 'herdr_agents_list',
    command: 'agents',
    roles: ['commander', 'worker', 'plain'],
    description: 'List the coding agents in this herdr session: pane id, kind, status (working/idle/done/blocked/unknown), role, current job, title, cwd. Status idle/done does NOT mean a job is complete; use herdr_job_get.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'herdr_agent_read',
    command: 'read',
    roles: ['commander', 'plain'],
    description: 'Read the recent terminal output of another agent or pane. Output inside an alternate screen may be cut; ask the agent to write a file when you need the full answer.',
    inputSchema: { type: 'object', properties: { target, lines: { type: 'number', description: 'lines to read, at most 400' } }, required: ['target'], additionalProperties: false },
  },
  {
    name: 'herdr_message_send',
    command: 'send',
    roles: ['commander'],
    description: 'Send a task or question to another agent as a tracked job. Returns a job_id at once; the agent writes a result file and completes the job. Never resend a job whose status is delivery_unknown: read the target first.',
    inputSchema: { type: 'object', properties: { target, kind: { type: 'string', enum: ['task', 'question'] }, body: { type: 'string' } }, required: ['target', 'body'], additionalProperties: false },
  },
  {
    name: 'herdr_worker_spawn',
    command: 'spawn',
    roles: ['commander'],
    description: 'Open a new pane beside you and start a worker agent (claude, codex, grok: Grok Build, which Cursor CLI also starts, or pi: the pi coding agent) in it, optionally with a first task (tracked as a job). Requires the commander lease.',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['claude', 'codex', 'grok', 'pi'] }, name: { type: 'string' }, cwd: { type: 'string' }, task: { type: 'string' }, direction: { type: 'string', enum: ['right', 'down'] } }, required: ['kind'], additionalProperties: false },
  },
  {
    name: 'herdr_job_get',
    command: 'job-get',
    roles: ['commander', 'worker', 'plain'],
    description: 'Show one job (job_id) or the recent jobs of this workspace: status queued/sent/delivery_unknown/completed/failed and the result file path. Only completed means done.',
    inputSchema: { type: 'object', properties: { job_id: { type: 'string' }, limit: { type: 'number' } }, additionalProperties: false },
  },
  {
    name: 'herdr_job_complete',
    command: 'job-complete',
    roles: ['worker', 'plain'],
    description: 'Complete a job sent to you ("[herdr-job <id>]"): give a one-line summary and the full result text as result (what you changed, commands run with their output, anything unresolved). The bridge writes the result file for the commander.',
    inputSchema: { type: 'object', properties: { job_id: { type: 'string' }, summary: { type: 'string' }, result: { type: 'string' }, result_path: { type: 'string' } }, required: ['job_id', 'summary'], additionalProperties: false },
  },
  {
    name: 'herdr_job_interrupt',
    command: 'interrupt',
    roles: ['commander'],
    description: 'Interrupt an agent working on a job you sent or in a pane you spawned (Esc; hard=true sends Ctrl+C).',
    inputSchema: { type: 'object', properties: { target, hard: { type: 'boolean' } }, required: ['target'], additionalProperties: false },
  },
  {
    name: 'herdr_commander_claim',
    command: 'claim',
    roles: ['commander'],
    description: 'Take the commander lease of this workspace (one commander per workspace). Fails while another live pane holds it.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'herdr_commander_release',
    command: 'release',
    roles: ['commander'],
    description: 'Give up the commander lease of this workspace.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  // Tickets (docs/tickets.md): the same three tools a Claude pane gets from the mod.
  {
    name: 'ticket_get',
    command: 'ticket-get',
    roles: ['commander', 'worker', 'plain'],
    description: 'Show a ticket (a piece of work that outlives sessions and workers): its header (status, activity, folder, role, worker), task, progress, decisions, lessons and log. Without id: the ticket of the work you were given (a herdr worker\'s messages start with it, [T-12]).',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'T-12; leave out for your own ticket' } }, additionalProperties: false },
  },
  {
    name: 'ticket_list',
    command: 'ticket-list',
    roles: ['commander', 'worker', 'plain'],
    description: 'List tickets, newest first: id, title, folder, role, status, activity, worker, updated. Any ticket can be read (ticket_get), for example to see how earlier work on the same thing went.',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'only tickets in this folder or below it' },
        role: { type: 'string', description: 'only this role (launcher/params, e.g. mylauncher/web)' },
        status: { ...TICKET_STATUS, description: 'only this status' },
        query: { type: 'string', description: 'words in the id or title' },
        limit: { type: 'number', description: 'at most this many (default 50)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ticket_update',
    command: 'ticket-update',
    roles: ['commander', 'worker', 'plain'],
    description: 'Keep your ticket current (without id: your own; a worker changes only its own). progress replaces the last one: what is done, where it is stuck, what is next. decision and lesson are appended with the time. status: 卡住 (with reason) or 待確認 when you think the work is done, each with progress; 進行中 to go on. 完成 and 放棄 are the commander\'s; 待確認 becomes 完成 when the worker is closed.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'T-12; leave out for your own ticket' },
        progress: { type: 'string', description: 'where the work stands now (replaces the previous progress)' },
        decision: { type: 'string', description: 'one decision to add' },
        lesson: { type: 'string', description: 'one lesson to add' },
        status: { ...TICKET_STATUS, description: 'new status' },
        reason: { type: 'string', description: 'why it is 卡住' },
        title: { type: 'string', description: 'new title (commander only)' },
        related: { type: 'array', items: { type: 'string' }, description: 'related ticket ids (commander only)' },
      },
      additionalProperties: false,
    },
  },
]

export function toolsFor(role) {
  return TOOLS.filter(tool => tool.roles.includes(role))
}
