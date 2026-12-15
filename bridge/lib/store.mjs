// File-backed state for one herdr workspace. Each write is tmp + rename so a
// reader never sees half a file; the bridge is one short process per call.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { workspaceDir } from './paths.mjs'

// Folders this process already made: a bridge call builds a Store per
// workspace again and again (each scan of all of them), and mkdir is a system
// call each time (about a second for every 47 workspaces on Windows).
const made = new Set()

function ensure(dir) {
  if (!made.has(dir)) {
    mkdirSync(dir, { recursive: true })
    made.add(dir)
  }
  return dir
}

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

// Reads, kept for this process. One bridge call can list every job and worker
// record a dozen times (a snapshot looks up each worker's jobs), and opening a
// file is what costs on Windows (seconds for ~1000 records, a virus scanner
// looking at each); stat is cheap. So a record is read again only when its
// mtime or size changed, and a folder listed again only when its own mtime
// did (adding or removing a file changes it). Each read hands out its own copy.
const records = new Map()
const listings = new Map()

function statOf(path) {
  try {
    return statSync(path)
  } catch {
    return null
  }
}

/** Drops what this process kept of a file (and its folder's listing): it was just written or moved. */
function forget(path) {
  records.delete(path)
  listings.delete(dirname(path))
}

/** readJson for a record file, read again only when the file changed. */
export function readRecord(path) {
  const st = statOf(path)
  if (!st) {
    records.delete(path)
    return null
  }
  const hit = records.get(path)
  if (!hit || hit.mtimeMs !== st.mtimeMs || hit.size !== st.size) {
    const value = readJson(path, null)
    records.set(path, { mtimeMs: st.mtimeMs, size: st.size, value })
  }
  const value = records.get(path).value
  return value === null ? null : structuredClone(value)
}

/** The .json files of a folder, listed again only when the folder changed. */
export function listRecords(dir) {
  const st = statOf(dir)
  if (!st) {
    listings.delete(dir)
    return []
  }
  const hit = listings.get(dir)
  if (hit && hit.mtimeMs === st.mtimeMs) {
    return hit.names
  }
  const names = readdirSync(dir).filter(name => name.endsWith('.json'))
  listings.set(dir, { mtimeMs: st.mtimeMs, names })
  return names
}

export function writeJson(path, value) {
  const tmp = `${path}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  // Windows refuses a rename over a file another process (a reader, a virus
  // scanner) holds open for a moment: retry briefly before giving up.
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmp, path)
      forget(path)
      return
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
        throw error
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
}

export function newId(prefix) {
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
  return `${prefix}-${stamp}-${randomBytes(2).toString('hex')}`
}

export class Store {
  constructor(workspaceId) {
    this.workspaceId = workspaceId
    this.dir = ensure(workspaceDir(workspaceId))
    this.jobsDir = ensure(join(this.dir, 'jobs'))
    this.resultsDir = ensure(join(this.dir, 'results'))
    this.tasksDir = ensure(join(this.dir, 'tasks'))
    this.workersDir = ensure(join(this.dir, 'workers'))
    this.outDir = ensure(join(this.dir, 'out'))
    this.panesDir = ensure(join(this.dir, 'panes'))
  }

  // Workers started under a herdr id (Agent takeover, herdr_worker_spawn) --

  workerPath(id) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new Error(`invalid worker id: ${id}`)
    }
    return join(this.workersDir, `${id}.json`)
  }

  getWorker(id) {
    return readRecord(this.workerPath(id)) ?? readRecord(join(this.dir, 'archive', 'workers', `${id}.json`))
  }

  putWorker(worker) {
    writeJson(this.workerPath(worker.herdr_id), { ...worker, updated_at: new Date().toISOString() })
  }

  listWorkers() {
    return listRecords(this.workersDir)
      .map(name => readRecord(join(this.workersDir, name)))
      .filter(Boolean)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  }

  /** The Markdown log a herdr id's outputFile points at (what the model Reads). */
  outputPath(id) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      throw new Error(`invalid output id: ${id}`)
    }
    return join(this.outDir, `${id}.md`)
  }

  /** The screen file of any pane: refreshed when the model Reads it. */
  panePath(paneId) {
    const safe = String(paneId).replace(/:/g, '-')
    if (!/^[A-Za-z0-9_-]+$/.test(safe)) {
      throw new Error(`invalid pane id: ${paneId}`)
    }
    return join(this.panesDir, `${safe}.txt`)
  }


  // Jobs ---------------------------------------------------------------

  jobPath(jobId) {
    if (!/^[A-Za-z0-9_-]+$/.test(jobId)) {
      throw new Error(`invalid job id: ${jobId}`)
    }
    return join(this.jobsDir, `${jobId}.json`)
  }

  resultPath(jobId) {
    return join(this.resultsDir, `${jobId}.md`)
  }

  taskPath(jobId) {
    return join(this.tasksDir, `${jobId}.md`)
  }

  getJob(jobId) {
    return readRecord(this.jobPath(jobId)) ?? readRecord(join(this.dir, 'archive', 'jobs', `${jobId}.json`))
  }

  // Archive: old records out of the folders every call scans (archiveOld in
  // ops.mjs decides which). Moved, never deleted; getJob and getWorker still
  // find them by id.

  archiveJob(jobId) {
    const to = join(ensure(join(this.dir, 'archive', 'jobs')), `${jobId}.json`)
    renameSync(this.jobPath(jobId), to)
    forget(this.jobPath(jobId))
    forget(to)
  }

  archiveWorker(id) {
    const to = join(ensure(join(this.dir, 'archive', 'workers')), `${id}.json`)
    renameSync(this.workerPath(id), to)
    forget(this.workerPath(id))
    forget(to)
  }

  putJob(job) {
    writeJson(this.jobPath(job.job_id), { ...job, updated_at: new Date().toISOString() })
  }

  listJobs() {
    return listRecords(this.jobsDir)
      .map(name => readRecord(join(this.jobsDir, name)))
      .filter(Boolean)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
  }

  // Commander lease ----------------------------------------------------

  getLease() {
    return readJson(join(this.dir, 'lease.json'), null)
  }

  setLease(lease) {
    writeJson(join(this.dir, 'lease.json'), lease)
  }

  clearLease() {
    writeJson(join(this.dir, 'lease.json'), null)
  }

  // Panes the bridge created (the only ones it may close) ---------------

  getOwned() {
    return readJson(join(this.dir, 'owned.json'), [])
  }

  addOwned(entry) {
    const owned = this.getOwned().filter(one => one.pane_id !== entry.pane_id)
    writeJson(join(this.dir, 'owned.json'), [...owned, entry])
  }

  removeOwned(paneId) {
    writeJson(
      join(this.dir, 'owned.json'),
      this.getOwned().filter(one => one.pane_id !== paneId),
    )
  }

  isOwned(paneId) {
    return this.getOwned().some(one => one.pane_id === paneId)
  }
}
