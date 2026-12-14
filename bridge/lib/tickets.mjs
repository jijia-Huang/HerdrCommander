// Tickets (docs/tickets.md): one Markdown file per piece of work, under
// %USERPROFILE%\.agent-work\tickets (AGENT_WORK_DIR moves it). The file is the
// ticket; index.json is only a cache of each file's header. No dependencies.
//
//   ---
//   id: T-12
//   title: ...
//   folder: D:\proj
//   role: mylauncher/web
//   status: 進行中
//   reason:                      (why it is 卡住)
//   worker: herdr-agent-...      (the worker on it now, or empty)
//   related: T-3, T-9
//   created: 2026-12-11 14:02
//   updated: 2026-12-11 16:40
//   consolidated:                (lessons consolidated up to then)
//   consolidated_decisions:      (decisions of a closed ticket consolidated up to then)
//   ---
//   ## 任務 / ## 進度 / ## 決定 / ## 經驗 / ## 紀錄
//
// Free text is kept whole: a line of it that starts with `#` (after any `\`)
// gets one more `\` on the way in and loses it on the way out, so it never
// reads as a section heading. List items (決定, 經驗, 紀錄) are `- <time> text`,
// their further lines indented by two spaces.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { BridgeError, CLI_PATH } from './paths.mjs'

export const STATUSES = ['進行中', '卡住', '待確認', '完成', '放棄']
export const CLOSED = new Set(['完成', '放棄'])
const SECTIONS = ['任務', '進度', '決定', '經驗', '紀錄']
const HEAD_KEYS = ['id', 'title', 'folder', 'role', 'status', 'reason', 'worker', 'related', 'created', 'updated', 'consolidated', 'consolidated_decisions']
const ID = /^T-[1-9][0-9]*$/
const LOG_KEEP = 60
const LOCK_STALE_MS = 10000
const LOCK_WAIT_MS = 5000

/** The work folder: AGENT_WORK_DIR, else %USERPROFILE%\.agent-work. */
export function workDir() {
  return process.env.AGENT_WORK_DIR || join(process.env.USERPROFILE || homedir(), '.agent-work')
}

export function ticketsDir() {
  return join(workDir(), 'tickets')
}

const IGNORE = 'index.json\n*.lock\n*.tmp\nticket.mjs\n'

function ensure() {
  const dir = ticketsDir()
  mkdirSync(dir, { recursive: true })
  const ignore = join(workDir(), '.gitignore')
  if (!existsSync(ignore)) {
    writeFileSync(ignore, IGNORE, 'utf8')
  }
  refreshShim()
  return dir
}

/**
 * `<work dir>/ticket.mjs`: the bridge CLI wherever the plugin is installed now
 * (its folder changes with each version), for a scheduled task's prompt and
 * sessions outside herdr. Rewritten only when the plugin moved.
 */
export function refreshShim() {
  const path = join(workDir(), 'ticket.mjs')
  const text = [
    '// Written by herdr-commander: runs its bridge CLI, wherever the plugin is installed now.',
    '// node ticket.mjs <command> [json] [--args-stdin]; commands: ticket-get, ticket-list, ticket-update,',
    '// ticket-consolidate-begin, ticket-consolidate-done. One JSON line out: { ok, result } or { ok, error }.',
    `await import(${JSON.stringify(pathToFileURL(CLI_PATH).href)})`,
    '',
  ].join('\n')
  try {
    if (existsSync(path) && readFileSync(path, 'utf8') === text) {
      return path
    }
    mkdirSync(workDir(), { recursive: true })
    writeAtomic(path, text)
  } catch {}
  return path
}

export function isId(id) {
  return typeof id === 'string' && ID.test(id)
}

function requireId(id) {
  if (!isId(id)) {
    throw new BridgeError('bad_ticket', `not a ticket id: ${id} (they look like T-12)`)
  }
  return id
}

export function ticketPath(id) {
  return join(ticketsDir(), `${requireId(id)}.md`)
}

/** Local time, minutes: 2026-12-11 14:02. */
export function stamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

// Text in and out of the file ------------------------------------------------------

function oneLine(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim()
}

function escapeText(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map(line => (/^\\*#/.test(line) ? `\\${line}` : line)).join('\n').trim()
}

function unescapeText(text) {
  return text.split('\n').map(line => (/^\\+#/.test(line) ? line.slice(1) : line)).join('\n').trim()
}

function itemText(at, text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').trim().split('\n')
  return [`- ${at} ${lines[0]}`, ...lines.slice(1).map(line => `  ${line}`)].join('\n')
}

function parseItems(text) {
  const items = []
  for (const line of text.split('\n')) {
    const head = /^- (\d{4}-\d\d-\d\d \d\d:\d\d) ?(.*)$/.exec(line)
    if (head) {
      items.push({ at: head[1], text: head[2] })
    } else if (line.startsWith('  ') && items.length > 0) {
      items[items.length - 1].text += `\n${line.slice(2)}`
    } else if (line.trim() !== '' && items.length > 0) {
      items[items.length - 1].text += `\n${line}`
    }
  }
  return items
}

export function render(t) {
  const head = HEAD_KEYS.map(key => `${key}: ${key === 'related' ? (t.related ?? []).join(', ') : oneLine(t[key])}`)
  const list = items => (items.length === 0 ? '' : items.map(one => itemText(one.at, one.text)).join('\n'))
  return [
    '---', ...head, '---',
    '## 任務', '', escapeText(t.task), '',
    '## 進度', '', escapeText(t.progress), '',
    '## 決定', '', list(t.decisions ?? []), '',
    '## 經驗', '', list(t.lessons ?? []), '',
    '## 紀錄', '', list(t.log ?? []), '',
  ].join('\n')
}

export function parse(text) {
  const clean = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(clean)
  if (!match) {
    throw new BridgeError('bad_ticket_file', 'a ticket file starts with a --- header')
  }
  const t = {}
  for (const line of match[1].split('\n')) {
    const at = line.indexOf(':')
    if (at > 0) {
      t[line.slice(0, at).trim()] = line.slice(at + 1).trim()
    }
  }
  t.related = String(t.related ?? '').split(/[,\s]+/).filter(isId)
  const body = {}
  let current = null
  for (const line of match[2].split('\n')) {
    const heading = /^## (.+)$/.exec(line)
    if (heading && SECTIONS.includes(heading[1].trim())) {
      current = heading[1].trim()
      body[current] = []
    } else if (current) {
      body[current].push(line)
    }
  }
  const section = name => (body[name] ?? []).join('\n')
  t.task = unescapeText(section('任務'))
  t.progress = unescapeText(section('進度'))
  t.decisions = parseItems(section('決定'))
  t.lessons = parseItems(section('經驗'))
  t.log = parseItems(section('紀錄'))
  return t
}

// Files: numbers, locks, writes --------------------------------------------------

function writeAtomic(path, text) {
  const tmp = `${path}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  writeFileSync(tmp, text, 'utf8')
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmp, path)
      return
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
        throw error
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
}

function numbers() {
  return readdirSync(ensure()).map(name => /^T-([1-9][0-9]*)\.md$/.exec(name)).filter(Boolean).map(m => Number(m[1]))
}

/** Takes the next free number by creating its file exclusively (O_EXCL): two processes never get the same one. */
function claimNumber(text) {
  let n = Math.max(0, ...numbers()) + 1
  for (;;) {
    const id = `T-${n}`
    try {
      const fd = openSync(ticketPath(id), 'wx')
      try {
        writeSync(fd, text(id))
      } finally {
        closeSync(fd)
      }
      return id
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error
      }
      n += 1
    }
  }
}

function withLock(id, fn) {
  return withFileLock(join(ticketsDir(), `${id}.lock`), fn, id)
}

function withFileLock(lock, fn, what = 'the work folder') {
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx'))
      break
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error
      }
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lock)
          continue
        }
      } catch {
        continue
      }
      if (Date.now() > deadline) {
        throw new BridgeError('ticket_busy', `${what} is being written by another process; try again`)
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  try {
    return fn()
  } finally {
    try {
      unlinkSync(lock)
    } catch {}
  }
}

/** One line in T-n.log.jsonl (appended whole; no lock). */
export function appendRecord(id, record) {
  ensure()
  appendFileSync(join(ticketsDir(), `${requireId(id)}.log.jsonl`), `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`, 'utf8')
}

// Operations ---------------------------------------------------------------------

export function get(id) {
  const path = ticketPath(id)
  if (!existsSync(path)) {
    throw new BridgeError('no_ticket', `no ticket ${id}`)
  }
  return parse(readFileSync(path, 'utf8'))
}

export function exists(id) {
  return isId(id) && existsSync(ticketPath(id))
}

/** A new ticket, its number taken atomically. */
export function create({ title, folder, role, worker, task, related = [] }) {
  ensure()
  const at = stamp()
  const base = {
    title: oneLine(title).slice(0, 120) || oneLine(task).slice(0, 60),
    folder: oneLine(folder),
    role: oneLine(role),
    status: '進行中',
    reason: '',
    worker: oneLine(worker),
    related: related.filter(isId),
    created: at,
    updated: at,
    consolidated: '',
    task: String(task ?? ''),
    progress: '',
    decisions: [],
    lessons: [],
    log: [{ at, text: '開單' }],
  }
  const id = claimNumber(one => render({ id: one, ...base }))
  return { id, ...base }
}

/** Reads, changes (fn returns the new ticket) and writes one ticket under its lock. */
export function change(id, fn) {
  requireId(id)
  return withLock(id, () => {
    const before = get(id)
    const after = fn(before)
    after.updated = stamp()
    after.log = (after.log ?? []).slice(-LOG_KEEP)
    writeAtomic(ticketPath(id), render(after))
    return after
  })
}

/**
 * Adds a system line to 紀錄 (and the full record to the log). `edit` changes
 * the ticket in the same write; it may return `{ ticket, suffix }` to add to the line.
 */
export function note(id, text, record = null, edit = null) {
  const at = stamp()
  const out = change(id, t => {
    const edited = edit ? edit(t) : { ticket: t, suffix: '' }
    const base = edited.ticket
    return { ...base, log: [...(base.log ?? []), { at, text: `${oneLine(text).slice(0, 300)}${edited.suffix ?? ''}` }] }
  })
  if (record) {
    appendRecord(id, record)
  }
  return out
}

/** When the ticket's progress was last written (ISO time, from its log), or null. */
export function progressAt(id) {
  let text = ''
  try {
    text = readFileSync(join(ticketsDir(), `${requireId(id)}.log.jsonl`), 'utf8')
  } catch {
    return null
  }
  let last = null
  for (const line of text.split('\n')) {
    if (!line.includes('"progress"')) {
      continue
    }
    try {
      const record = JSON.parse(line)
      if (record.type === 'update' && typeof record.progress === 'string' && record.progress.trim() !== '') {
        last = record.at
      }
    } catch {}
  }
  return last
}

/** Every ticket's header, newest first; index.json caches each file's by its mtime. */
export function list({ folder, role, status, query, limit = 50 } = {}) {
  const dir = ensure()
  const indexPath = join(workDir(), 'index.json')
  let index = {}
  try {
    index = JSON.parse(readFileSync(indexPath, 'utf8')) ?? {}
  } catch {}
  let changed = false
  const rows = []
  const ids = new Set()
  for (const name of readdirSync(dir)) {
    const m = /^(T-[1-9][0-9]*)\.md$/.exec(name)
    if (!m) {
      continue
    }
    const id = m[1]
    ids.add(id)
    let mtime = 0
    try {
      mtime = statSync(join(dir, name)).mtimeMs
    } catch {
      continue
    }
    let row = index[id]?.mtime === mtime ? index[id].row : null
    if (!row) {
      try {
        const t = parse(readFileSync(join(dir, name), 'utf8'))
        row = { id, title: t.title, folder: t.folder, role: t.role, status: t.status, reason: t.reason, worker: t.worker, updated: t.updated, created: t.created, consolidated: t.consolidated ?? '' }
        index[id] = { mtime, row }
        changed = true
      } catch {
        continue
      }
    }
    rows.push(row)
  }
  for (const id of Object.keys(index)) {
    if (!ids.has(id)) {
      delete index[id]
      changed = true
    }
  }
  if (changed) {
    try {
      writeAtomic(indexPath, JSON.stringify(index))
    } catch {}
  }
  const norm = value => String(value ?? '').replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase()
  const q = String(query ?? '').toLowerCase()
  return rows
    .filter(row => !folder || norm(row.folder).startsWith(norm(folder)))
    .filter(row => !role || row.role === role)
    .filter(row => !status || row.status === status)
    .filter(row => !q || `${row.id} ${row.title}`.toLowerCase().includes(q))
    .sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)))
    .slice(0, Math.max(1, Math.min(500, Number(limit) || 50)))
}

// Consolidation (docs/tickets.md §8) ------------------------------------------------

function consolidationDir() {
  return join(workDir(), 'consolidation')
}

function batchPath(batch) {
  if (!/^[0-9]{12}-[0-9a-f]{4}$/.test(String(batch))) {
    throw new BridgeError('bad_batch', `not a batch id: ${batch}`)
  }
  return join(consolidationDir(), 'batches', `${batch}.json`)
}

/**
 * What a role's consolidation should look at now: every lesson since the
 * ticket was last consolidated (open or not), and the decisions of a closed
 * ticket since its decisions were. Progress and the task come along to judge
 * by. The batch is written down so consolidateDone marks exactly these.
 */
export function consolidateBegin({ role } = {}) {
  const want = oneLine(role)
  if (want === '') {
    throw new BridgeError('bad_args', 'role is required (a ticket\'s role, as launcher/values: mylauncher/web)')
  }
  ensure()
  const begun = stamp()
  const picked = []
  for (const row of list({ role: want, limit: 500 })) {
    let t
    try {
      t = get(row.id)
    } catch {
      continue
    }
    const since = t.consolidated || ''
    const lessons = (t.lessons ?? []).filter(one => one.at >= since)
    const closed = CLOSED.has(t.status)
    const decisionsSince = t.consolidated_decisions || ''
    const decisions = closed ? (t.decisions ?? []).filter(one => one.at >= decisionsSince) : []
    if (lessons.length === 0 && decisions.length === 0) {
      continue
    }
    picked.push({
      id: t.id,
      title: t.title,
      folder: t.folder,
      status: t.status,
      task: t.task.length > 800 ? `${t.task.slice(0, 800)}…` : t.task,
      progress: t.progress,
      lessons,
      decisions,
      decisions_due: closed,
    })
  }
  if (picked.length === 0) {
    return { batch: null, role: want, tickets: [], note: 'nothing new to consolidate' }
  }
  const batch = `${begun.replace(/[^0-9]/g, '')}-${randomBytes(2).toString('hex')}`
  mkdirSync(join(consolidationDir(), 'batches'), { recursive: true })
  writeAtomic(batchPath(batch), JSON.stringify({ batch, role: want, begun, tickets: picked.map(one => ({ id: one.id, decisions: one.decisions_due })) }, null, 2))
  const slug = want.replace(/[^A-Za-z0-9._-]+/g, '-')
  return { batch, role: want, begun, tickets: picked, report: join(consolidationDir(), `${begun.slice(0, 10)}-${slug}.md`) }
}

/**
 * Marks a batch consolidated: each ticket's `consolidated` (and, closed,
 * `consolidated_decisions`) becomes the batch's start, with a line in 紀錄
 * saying where it went (`notes`: { "T-3": "_global/x.md" }); then the work
 * folder is committed. Done twice, the second changes nothing.
 */
export function consolidateDone({ batch, notes = {} } = {}) {
  const path = batchPath(batch)
  if (!existsSync(path)) {
    throw new BridgeError('no_batch', `no batch ${batch}`)
  }
  const held = JSON.parse(readFileSync(path, 'utf8'))
  if (held.done_at) {
    return { batch, role: held.role, tickets: held.tickets.map(one => one.id), already: true }
  }
  const marked = []
  for (const one of held.tickets) {
    try {
      const where = typeof notes?.[one.id] === 'string' && notes[one.id].trim() !== '' ? `：${oneLine(notes[one.id]).slice(0, 200)}` : ''
      change(one.id, t => ({
        ...t,
        consolidated: held.begun,
        consolidated_decisions: one.decisions ? held.begun : t.consolidated_decisions ?? '',
        log: [...(t.log ?? []), { at: stamp(), text: `已整理（批次 ${batch}）${where}` }],
      }))
      marked.push(one.id)
    } catch {}
  }
  writeAtomic(path, JSON.stringify({ ...held, done_at: stamp(), notes }, null, 2))
  const commit = commitWork(`整理 ${held.role}：${marked.join(', ') || '（無）'}（批次 ${batch}）`)
  return { batch, role: held.role, tickets: marked, commit }
}

function git(args) {
  return execFileSync('git', ['-C', workDir(), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim()
}

/**
 * Commits everything in the work folder (a git repository, made on first use),
 * under commit.lock so two consolidations never commit at once. Never throws:
 * says what happened.
 */
export function commitWork(message) {
  try {
    ensure()
    if (!existsSync(join(workDir(), '.git'))) {
      git(['init', '-q'])
    }
    const ignore = join(workDir(), '.gitignore')
    const kept = readFileSync(ignore, 'utf8')
    if (!kept.includes('ticket.mjs')) {
      writeFileSync(ignore, `${kept.replace(/\n?$/, '\n')}ticket.mjs\n`, 'utf8')
    }
    return withFileLock(join(workDir(), 'commit.lock'), () => {
      git(['add', '-A'])
      if (git(['status', '--porcelain']) === '') {
        return { committed: false, note: 'nothing changed' }
      }
      let who = []
      try {
        git(['config', 'user.email'])
      } catch {
        who = ['-c', 'user.name=agent-work', '-c', 'user.email=agent-work@localhost']
      }
      git([...who, 'commit', '-q', '-m', message])
      return { committed: true, head: git(['rev-parse', '--short', 'HEAD']) }
    })
  } catch (error) {
    return { committed: false, error: String(error.stderr || error.message || error).trim().slice(0, 300) }
  }
}

