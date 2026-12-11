// Tickets (docs/tickets.md): one Markdown file per piece of work, under
// %USERPROFILE%\.agent-work\tickets (AGENT_WORK_DIR moves it). The file is the
// ticket; index.json is only a cache of each file's header. No dependencies.
//
//   ---
//   id: T-12
//   title: ...
//   folder: D:\proj
//   role: skillpool/inanna-slot
//   status: 進行中
//   reason:                      (why it is 卡住)
//   worker: herdr-agent-...      (the worker on it now, or empty)
//   related: T-3, T-9
//   created: 2026-12-11 14:02
//   updated: 2026-12-11 16:40
//   consolidated:
//   ---
//   ## 任務 / ## 進度 / ## 決定 / ## 經驗 / ## 紀錄
//
// Free text is kept whole: a line of it that starts with `#` (after any `\`)
// gets one more `\` on the way in and loses it on the way out, so it never
// reads as a section heading. List items (決定, 經驗, 紀錄) are `- <time> text`,
// their further lines indented by two spaces.
import { randomBytes } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { BridgeError } from './paths.mjs'

export const STATUSES = ['進行中', '卡住', '待確認', '完成', '放棄']
export const CLOSED = new Set(['完成', '放棄'])
const SECTIONS = ['任務', '進度', '決定', '經驗', '紀錄']
const HEAD_KEYS = ['id', 'title', 'folder', 'role', 'status', 'reason', 'worker', 'related', 'created', 'updated', 'consolidated']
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

function ensure() {
  const dir = ticketsDir()
  mkdirSync(dir, { recursive: true })
  const ignore = join(workDir(), '.gitignore')
  if (!existsSync(ignore)) {
    writeFileSync(ignore, 'index.json\n*.lock\n*.tmp\n', 'utf8')
  }
  return dir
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
  const lock = join(ticketsDir(), `${id}.lock`)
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
        throw new BridgeError('ticket_busy', `${id} is being written by another process; try again`)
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

/** Adds a system line to 紀錄 (and the full record to the log), best effort. */
export function note(id, text, record = null) {
  const at = stamp()
  const out = change(id, t => ({ ...t, log: [...(t.log ?? []), { at, text: oneLine(text).slice(0, 300) }] }))
  if (record) {
    appendRecord(id, record)
  }
  return out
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
        row = { id, title: t.title, folder: t.folder, role: t.role, status: t.status, reason: t.reason, worker: t.worker, updated: t.updated, created: t.created }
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
