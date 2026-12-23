// node --test test/  (runs against test/fake-herdr.mjs, never the real herdr)
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
let dir
let statePath
let logPath

const AGENTS = [
  { pane_id: 'wA:p1', agent: 'claude', agent_status: 'working', terminal_title_stripped: 'me', cwd: 'D:\\x', workspace_id: 'wA', tab_id: 'wA:t1' },
  { pane_id: 'wA:p2', agent: 'codex', agent_status: 'idle', terminal_title_stripped: 'worker', cwd: 'D:\\x', workspace_id: 'wA', tab_id: 'wA:t1' },
  { pane_id: 'wA:p3', agent: 'codex', agent_status: 'idle', terminal_title_stripped: 'other', cwd: 'D:\\x', workspace_id: 'wA', tab_id: 'wA:t1' },
]

function arrange(state = {}) {
  writeFileSync(statePath, JSON.stringify({ agents: AGENTS, ...state }))
}

function calls() {
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'herdr-bridge-'))
  statePath = join(dir, 'state.json')
  logPath = join(dir, 'calls.log')
  writeFileSync(logPath, '')
  arrange()
  process.env.HERDR_BRIDGE_RUNTIME = join(dir, 'runtime')
  process.env.AGENT_WORK_DIR = join(dir, 'work')
  process.env.HERDR_BRIDGE_HERDR_JS = join(here, 'fake-herdr.mjs')
  process.env.FAKE_HERDR_STATE = statePath
  process.env.FAKE_HERDR_LOG = logPath
  process.env.HERDR_BRIDGE_NUDGE_MS = '1'
  process.env.HERDR_BRIDGE_NO_ARCHIVE = '1'
  process.env.HERDR_BRIDGE_SETTLE_MS = '1'
  process.env.HERDR_BRIDGE_START_MS = '200'
  delete process.env.HERDR_COMMANDER_ROLE
})

const ops = await import('../lib/ops.mjs')
const { isForbidden } = await import('../lib/herdr.mjs')
const { Store } = await import('../lib/store.mjs')
const { toolsFor } = await import('../lib/registry.mjs')
const { runtimeRoot } = await import('../lib/paths.mjs')

const me = { from: 'wA:p1', workspace: 'wA', role: 'plain', byUser: false }
/** A text sent to a Claude worker without its ticket tag (`[T-n] `, and the first time how to use it). */
const bare = text => String(text).replace(/^\[T-\d+\] (This work is ticket[\s\S]*?\n\n)?/, '')

test('forbidden herdr commands never run', () => {
  assert.equal(isForbidden(['server', 'stop']), true)
  assert.equal(isForbidden(['session', 'delete', 'x']), true)
  assert.equal(isForbidden(['tab', 'close', 'wA:t1']), true)
  assert.equal(isForbidden(['agent', 'list']), false)
})

test('agents carry roles from the lease and the owned list', async () => {
  const store = new Store('wA')
  store.setLease({ pane_id: 'wA:p1', kind: 'claude' })
  store.addOwned({ pane_id: 'wA:p2', owner: 'wA:p1', kind: 'codex' })
  const agents = await ops.listAgents(me)
  assert.deepEqual(agents.map(one => [one.pane_id, one.role, one.is_self]), [
    ['wA:p1', 'commander', true],
    ['wA:p2', 'worker', false],
    ['wA:p3', 'plain', false],
  ])
})

test('one commander per workspace; a dead holder is replaced', async () => {
  assert.equal((await ops.claim(me, { kind: 'claude' })).claimed, true)
  const other = { ...me, from: 'wA:p3' }
  const refused = await ops.claim(other, { kind: 'codex' })
  assert.equal(refused.claimed, false)
  assert.equal(refused.holder.pane_id, 'wA:p1')
  arrange({ agents: AGENTS.filter(one => one.pane_id !== 'wA:p1') })
  assert.equal((await ops.claim(other, { kind: 'codex' })).claimed, true)
  assert.equal(ops.release(me).released, false)
  assert.equal(ops.release(other).released, true)
})

test('send creates a job and prompts the target with its id and result path', async () => {
  const { job } = await ops.send(me, { target: 'wA:p2', body: 'review the diff' })
  assert.equal(job.status, 'sent')
  assert.equal(job.to, 'wA:p2')
  const prompt = calls().find(args => args[0] === 'agent' && args[1] === 'prompt')
  assert.equal(prompt[2], 'wA:p2')
  assert.match(prompt[3], new RegExp(`\\[herdr-job ${job.job_id}\\]`))
  assert.ok(prompt[3].includes(job.result_path))
  assert.ok(prompt[3].includes(job.task_path))
  assert.equal(prompt[3].includes('\n'), false, 'the typed prompt is one line')
  assert.match(readFileSync(job.task_path, 'utf8'), /review the diff/)
})

test('a target that starts on neither its Enter nor one more is stuck: delivery_unknown, a not_started event, never typed again', async () => {
  arrange({ ignoresEnter: true })
  const { job } = await ops.send(me, { target: 'wA:p2', body: 'review the diff' })
  assert.equal(job.status, 'delivery_unknown')
  assert.equal(job.nudged, true)
  assert.match(job.error, /did not start working/)
  assert.deepEqual(job.events.map(one => one.type), ['not_started'])
  assert.equal(calls().filter(args => args[0] === 'agent' && args[1] === 'prompt').length, 1)
  assert.deepEqual(calls().filter(args => args[1] === 'send-keys').map(args => args[3]), ['enter'])
})

test('the task file starts with a UTF-8 BOM so PowerShell 5.1 reads non-ASCII text', async () => {
  const { job } = await ops.send(me, { target: 'wA:p2', body: '列出檔案行數' })
  const bytes = readFileSync(job.task_path)
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf])
  assert.match(bytes.subarray(3).toString('utf8'), /^# herdr job .*列出檔案行數/s)
})

test('a codex or claude target that stays idle after the prompt gets one Enter; one that starts working does not', async () => {
  const { job } = await ops.send(me, { target: 'wA:p2', body: 'x' })
  assert.equal(job.nudged, true)
  assert.equal(calls().filter(args => args[0] === 'agent' && args[1] === 'send-keys' && args[3] === 'enter').length, 1)
  writeFileSync(logPath, '')
  arrange({ agents: AGENTS.map(one => (one.pane_id === 'wA:p3' ? { ...one, agent: 'claude' } : one)) })
  assert.equal((await ops.send(me, { target: 'wA:p3', body: 'x' })).job.nudged, true)
  writeFileSync(logPath, '')
  arrange({ agents: AGENTS.map(one => (one.pane_id === 'wA:p3' ? { ...one, agent: 'claude', agent_status: 'working' } : one)) })
  assert.equal((await ops.send(me, { target: 'wA:p3', body: 'y' })).job.nudged, false)
  assert.equal(calls().some(args => args[1] === 'send-keys'), false)
})

test('a failed delivery is delivery_unknown and is not resent', async () => {
  arrange({ failOn: 'agent prompt' })
  const { job } = await ops.send(me, { target: 'wA:p2', body: 'x' })
  assert.equal(job.status, 'delivery_unknown')
  assert.equal(calls().filter(args => args[0] === 'agent' && args[1] === 'prompt').length, 1)
})

test('send refuses self and commanders', async () => {
  await assert.rejects(ops.send(me, { target: 'wA:p1', body: 'x' }), /own pane/)
  new Store('wA').setLease({ pane_id: 'wA:p3', kind: 'codex' })
  await assert.rejects(ops.send(me, { target: 'wA:p3', body: 'x' }), /commander/)
})

test('a result file with the right header completes the job; idle alone does not', async () => {
  const { job } = await ops.send(me, { target: 'wA:p2', body: 'x' })
  assert.equal((await ops.jobGet(me, { job_id: job.job_id })).job.status, 'sent')
  writeFileSync(job.result_path, 'job_id: wrong\nnope\n')
  assert.equal((await ops.jobGet(me, { job_id: job.job_id })).job.status, 'sent')
  writeFileSync(job.result_path, `job_id: ${job.job_id}\n\nall good\n`)
  const done = (await ops.jobGet(me, { job_id: job.job_id })).job
  assert.equal(done.status, 'completed')
  assert.equal(done.summary, 'all good')
})

test('job-complete checks the assignee and the result file', async () => {
  const { job } = await ops.send(me, { target: 'wA:p2', body: 'x' })
  const worker = { ...me, from: 'wA:p2' }
  await assert.rejects(ops.jobComplete({ ...me, from: 'wA:p3' }, { job_id: job.job_id, summary: 's' }), /not wA:p3/)
  await assert.rejects(ops.jobComplete(worker, { job_id: job.job_id, summary: 's' }), /pass the full result/)
  writeFileSync(job.result_path, `job_id: ${job.job_id}\nok\n`)
  const out = await ops.jobComplete(worker, { job_id: job.job_id, summary: 'done it' })
  assert.equal(out.job.status, 'completed')
  assert.equal(out.job.summary, 'done it')
})

test('a worker in another workspace completes a job kept in the sender workspace', async () => {
  arrange({ agents: [...AGENTS,
    { pane_id: 'wB:p1', agent: 'codex', agent_status: 'idle', terminal_title_stripped: 'far', cwd: 'D:\\y', workspace_id: 'wB', tab_id: 'wB:t1' },
    { pane_id: 'wB:p2', agent: 'codex', agent_status: 'idle', terminal_title_stripped: 'near', cwd: 'D:\\y', workspace_id: 'wB', tab_id: 'wB:t1' },
  ] })
  const { job } = await ops.send(me, { target: 'wB:p1', body: 'tidy the docs' })
  assert.equal(job.workspace_id, 'wA')
  const row = (await ops.listAgents(me)).find(one => one.pane_id === 'wB:p1')
  assert.equal(row.job_id, job.job_id)
  const neighbour = { from: 'wB:p2', workspace: 'wB', role: 'plain', byUser: false }
  await assert.rejects(ops.jobComplete(neighbour, { job_id: job.job_id, summary: 's', result: 'x' }), /not wB:p2/)
  const worker = { from: 'wB:p1', workspace: 'wB', role: 'plain', byUser: false }
  const out = await ops.jobComplete(worker, { job_id: job.job_id, summary: 'done', result: 'docs tidied' })
  assert.equal(out.job.status, 'completed')
  assert.equal((await ops.jobGet(me, { job_id: job.job_id })).job.status, 'completed')
  assert.match(readFileSync(job.result_path, 'utf8'), /docs tidied/)
})

test('an idle codex commander is woken on completion; a claude commander is not', async () => {
  for (const kind of ['codex', 'claude']) {
    writeFileSync(logPath, '')
    const store = new Store('wA')
    store.setLease({ pane_id: 'wA:p1', kind })
    arrange({ agents: AGENTS.map(one => (one.pane_id === 'wA:p1' ? { ...one, agent: kind, agent_status: 'idle' } : one)) })
    const { job } = await ops.send(me, { target: 'wA:p2', body: 'x' })
    writeFileSync(job.result_path, `job_id: ${job.job_id}\nok\n`)
    await ops.jobComplete({ ...me, from: 'wA:p2' }, { job_id: job.job_id, summary: 'ok' })
    const wakes = calls().filter(args => args[0] === 'agent' && args[1] === 'prompt' && args[2] === 'wA:p1')
    assert.equal(wakes.length, kind === 'codex' ? 1 : 0, kind)
  }
})

test('result text handed to job-complete is written by the bridge with the header', async () => {
  const { job } = await ops.send(me, { target: 'wA:p2', body: 'x' })
  const out = await ops.jobComplete({ ...me, from: 'wA:p2' }, { job_id: job.job_id, summary: 'ok', result: 'changed a.lua\nran tests: 3 passed' })
  assert.equal(out.job.status, 'completed')
  const text = readFileSync(job.result_path, 'utf8')
  assert.match(text, new RegExp(`^job_id: ${job.job_id}`))
  assert.match(text, /3 passed/)
})

test('a codex sender is woken once even when the result file is reconciled before job-complete', async () => {
  arrange({ agents: AGENTS.map(one => (one.pane_id === 'wA:p1' ? { ...one, agent: 'codex', agent_status: 'idle' } : one)) })
  const { job } = await ops.send(me, { target: 'wA:p2', body: 'x' })
  writeFileSync(logPath, '')
  writeFileSync(job.result_path, `job_id: ${job.job_id}\nok\n`)
  const seen = (await ops.jobGet(me, { job_id: job.job_id })).job
  assert.equal(seen.status, 'completed')
  assert.equal(seen.woken, 'prompt')
  const again = await ops.jobComplete({ ...me, from: 'wA:p2' }, { job_id: job.job_id, summary: 'ok' })
  assert.equal(again.already, true)
  const wakes = calls().filter(args => args[0] === 'agent' && args[1] === 'prompt' && args[2] === 'wA:p1')
  assert.equal(wakes.length, 1)
})

test('a busy sender is not prompted; wakePending wakes it once it is idle', async () => {
  arrange({ agents: AGENTS.map(one => (one.pane_id === 'wA:p1' ? { ...one, agent: 'codex', agent_status: 'working' } : one)) })
  const { job } = await ops.send(me, { target: 'wA:p2', body: 'x' })
  writeFileSync(logPath, '')
  const done = await ops.jobComplete({ ...me, from: 'wA:p2' }, { job_id: job.job_id, summary: 'ok', result: 'r' })
  assert.equal(done.job.woken, undefined)
  arrange({ agents: AGENTS.map(one => (one.pane_id === 'wA:p1' ? { ...one, agent: 'codex', agent_status: 'idle' } : one)) })
  assert.deepEqual(await ops.wakePending(me), { tried: 1, woken: 1 })
  assert.deepEqual(await ops.wakePending(me), { tried: 0, woken: 0 })
  assert.equal(calls().filter(args => args[0] === 'agent' && args[1] === 'prompt' && args[2] === 'wA:p1').length, 1)
})

test('a lease whose pane no longer hosts an agent of its kind is free', async () => {
  new Store('wA').setLease({ pane_id: 'wA:p3', kind: 'claude' })
  const out = await ops.claim(me, { kind: 'claude' })
  assert.equal(out.claimed, true, 'wA:p3 hosts codex, not the claude commander that took the lease')
  assert.equal(out.replaced.pane_id, 'wA:p3')
})

test('models interrupt only what they manage; the person may interrupt anything', async () => {
  await assert.rejects(ops.interrupt(me, { target: 'wA:p3' }), /not a pane or job you manage/)
  await ops.send(me, { target: 'wA:p2', body: 'x' })
  assert.equal((await ops.interrupt(me, { target: 'wA:p2' })).sent, 'esc')
  assert.equal((await ops.interrupt({ ...me, byUser: true }, { target: 'wA:p3', hard: true })).sent, 'ctrl+c')
})

test('only owned panes close; workers never spawn; another live commander blocks spawn', async () => {
  await assert.rejects(ops.closePane(me, { pane: 'wA:p3' }), /not created by the bridge/)
  await assert.rejects(ops.spawn({ ...me, role: 'worker' }, { kind: 'codex' }), /workers do not spawn/)
  new Store('wA').setLease({ pane_id: 'wA:p3', kind: 'codex' })
  await assert.rejects(ops.spawn(me, { kind: 'codex' }), /wA:p3 is this workspace's commander/)
})

test('snapshot returns agents, lease, my jobs and reconciles them', async () => {
  const { job } = await ops.send(me, { target: 'wA:p2', body: 'x' })
  writeFileSync(job.result_path, `job_id: ${job.job_id}\nok\n`)
  const snap = await ops.snapshot(me)
  assert.equal(snap.agents.length, 3)
  assert.equal(snap.jobs[0].status, 'completed')
})

test('spawn opens a worker pane with the worker role and starts the agent', async () => {
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  arrange({ nextPane: 'wA:p9', spawnAgent: 'claude' })
  const out = await ops.spawn(me, { kind: 'claude', name: 'Impl One' })
  assert.equal(out.started, true)
  assert.match(out.name, /^impl-one-[a-z0-9]{4}$/)
  const split = calls().find(args => args[0] === 'pane' && args[1] === 'split')
  assert.ok(split.includes('HERDR_COMMANDER_ROLE=worker'))
  assert.ok(split.includes('--no-focus'))
  const run = calls().find(args => args[0] === 'pane' && args[1] === 'run')
  assert.equal(run[3], ops.claudeLine())
  assert.equal(new Store('wA').isOwned('wA:p9'), true)
})

test('a working copy starts Claude workers by --plugin-dir; the installed copy by plain claude', () => {
  assert.equal(ops.claudeLine('D:\\Tool\\HerdrCommander'), "claude --plugin-dir 'D:\\Tool\\HerdrCommander'")
  assert.equal(ops.claudeLine('C:\\Users\\me\\.claude\\plugins\\cache\\herdr-commander\\herdr-commander\\0.1.0'), 'claude')
  assert.equal(ops.claudeLine('/home/me/.claude/plugins/cache/m/p/0.1.0'), 'claude')
})

test('runtime data lives outside the plugin, under LOCALAPPDATA, unless overridden', () => {
  const saved = { runtime: process.env.HERDR_BRIDGE_RUNTIME, local: process.env.LOCALAPPDATA }
  try {
    delete process.env.HERDR_BRIDGE_RUNTIME
    process.env.LOCALAPPDATA = 'C:\\Users\\me\\AppData\\Local'
    assert.equal(runtimeRoot(), join('C:\\Users\\me\\AppData\\Local', 'herdr-commander', 'runtime'))
    process.env.HERDR_BRIDGE_RUNTIME = 'D:\\elsewhere'
    assert.equal(runtimeRoot(), 'D:\\elsewhere')
  } finally {
    process.env.HERDR_BRIDGE_RUNTIME = saved.runtime
    process.env.LOCALAPPDATA = saved.local
  }
})

test('a worker that comes up blocked (trust or login prompt) is not sent its task', async () => {
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  arrange({ nextPane: 'wA:pX', spawnAgent: 'claude', spawnStatus: 'blocked' })
  const out = await ops.spawn(me, { kind: 'claude', task: 'do it' })
  assert.equal(out.blocked, true)
  assert.equal(out.job, undefined)
  assert.equal(calls().some(args => args[0] === 'agent' && args[1] === 'prompt'), false)
})

test('codex args carry the role instructions and the bridge MCP server', () => {
  const args = ops.codexArgs({ role: 'commander', pane: 'wA:p1', workspace: 'wA' })
  const values = args.filter((_, index) => args[index - 1] === '-c')
  const instructions = values.find(one => one.startsWith('developer_instructions='))
  assert.match(JSON.parse(instructions.slice('developer_instructions='.length)), /COMMANDER/)
  const serverArgs = JSON.parse(values.find(one => one.startsWith('mcp_servers.herdr_bridge.args=')).split('=').slice(1).join('='))
  assert.deepEqual(serverArgs.slice(1), ['--role', 'commander', '--pane', 'wA:p1', '--workspace', 'wA'])
  assert.ok(values.includes('memories.use_memories=false'))
  assert.ok(values.includes('check_for_update_on_startup=false'), 'the update menu would hold Codex before it reports any state')
  assert.ok(args.includes('--no-daemon'))
  assert.deepEqual(args.slice(-2), ['-s', 'read-only'])
  assert.equal(ops.codexArgs({ role: 'worker' }).includes('read-only'), false)
})

test('lifecycle commands put the pane id right after the subcommand', async () => {
  await ops.report(me, { state: 'blocked' })
  await ops.releaseAgent(me, {})
  await ops.metadata(me, { display_agent: 'claude · commander' })
  const lifecycle = calls().filter(args => args[0] === 'pane')
  assert.deepEqual(lifecycle.map(args => [args[1], args[2]]), [['report-agent', 'wA:p1'], ['release-agent', 'wA:p1'], ['report-metadata', 'wA:p1']])
  await assert.rejects(ops.report(me, { state: 'done' }), /state must be one of/)
})

test('MCP tools depend on the role', () => {
  assert.deepEqual(toolsFor('worker').map(tool => tool.name).sort(), ['herdr_agents_list', 'herdr_job_complete', 'herdr_job_get', 'ticket_get', 'ticket_list', 'ticket_update'])
  assert.ok(toolsFor('commander').some(tool => tool.name === 'herdr_worker_spawn'))
  assert.equal(toolsFor('commander').some(tool => tool.name === 'herdr_job_complete'), false)
})

test('MCP server answers initialize, tools/list and tools/call over stdio', async () => {
  const child = spawn(process.execPath, [join(here, '..', 'mcp.mjs'), '--role', 'worker', '--pane', 'wA:p2', '--workspace', 'wA'], { env: process.env })
  const replies = []
  let buffer = ''
  child.stdout.on('data', chunk => {
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      replies.push(JSON.parse(buffer.slice(0, index)))
      buffer = buffer.slice(index + 1)
    }
  })
  const write = message => child.stdin.write(`${JSON.stringify(message)}\n`)
  write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })
  write({ jsonrpc: '2.0', method: 'notifications/initialized' })
  write({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  write({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'herdr_agents_list', arguments: {} } })
  write({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'herdr_worker_spawn', arguments: { kind: 'codex' } } })
  const deadline = Date.now() + 10000
  while (replies.length < 4 && Date.now() < deadline) {
    await new Promise(done => setTimeout(done, 50))
  }
  child.kill()
  const byId = Object.fromEntries(replies.map(one => [one.id, one]))
  assert.equal(byId[1].result.serverInfo.name, 'herdr-bridge')
  assert.equal(byId[2].result.tools.length, 6)
  assert.match(byId[3].result.content[0].text, /wA:p2/)
  assert.equal(byId[4].result.isError, true)
})

// Native-tool takeover: herdr ids, one open job per worker, replies, stop -----

const claudeWorker = () => arrange({ agents: AGENTS.map(one => (one.pane_id === 'wA:p2' ? { ...one, agent: 'claude' } : one)) })
const worker = { from: 'wA:p2', workspace: 'wA', role: 'worker', byUser: false }
const other = { from: 'wA:p3', workspace: 'wA', role: 'plain', byUser: false }
const prompts = to => calls().filter(args => args[0] === 'agent' && args[1] === 'prompt' && args[2] === to)

test('a claude pane that is not a worker gets the one-line note: the final reply is the answer; a codex worker keeps herdr_job_complete', async () => {
  claudeWorker()
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'list the files' })
  assert.equal(job.delivered_as, 'file')
  assert.match(readFileSync(job.task_path, 'utf8'), /write it in your reply and end your turn: your final reply goes to wA:p1/)
  assert.match(prompts('wA:p2')[0][3], /^\[herdr-job .*your final reply goes back to wA:p1/)
  assert.doesNotMatch(prompts('wA:p2')[0][3], /herdr_job_complete|SendMessage/)
  arrange()
  const codex = await ops.message(me, { to: 'wA:p3', text: 'x' })
  assert.match(readFileSync(codex.job.task_path, 'utf8'), /herdr_job_complete/)
})

const answered = (answer, extra = {}) => ({ reason: 'answer', aborted: false, answer, ...extra })
const types = job => job.events.map(one => one.type)

test('a turn that ends with an answer completes the job: one completed event that carries the answer, and it is the result', async () => {
  claudeWorker()
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'do it' })
  const done = await ops.turnEnd(worker, answered('Done: 3 files.\nfull detail'))
  assert.equal(done.completed, true)
  assert.equal(done.job.status, 'completed')
  assert.equal(done.job.completed_via, 'answer')
  assert.equal(done.job.summary, 'Done: 3 files.')
  assert.deepEqual(types(done.job), ['completed'], 'no separate message event')
  const event = done.job.events[0]
  assert.equal(event.via, 'answer')
  assert.equal(done.job.messages.find(one => one.seq === event.message_seq).text, 'Done: 3 files.\nfull detail')
  assert.match(readFileSync(job.result_path, 'utf8'), new RegExp(`^job_id: ${job.job_id}\\n\\nDone: 3 files.\\nfull detail\\n$`))
  assert.equal((readFileSync(new Store('wA').getJob(job.job_id).result_path, 'utf8').match(/full detail/g) ?? []).length, 1)
})

test('an aborted, refused, errored or empty turn does not complete; the sender is reminded once', async () => {
  claudeWorker()
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'do it' })
  const aborted = await ops.turnEnd(worker, { reason: 'aborted', aborted: true, answer: 'half an answer' })
  assert.equal(aborted.reminded, true)
  assert.equal(aborted.job.status, 'sent')
  assert.deepEqual(types(aborted.job), ['stopped_without_answer'])
  assert.equal(aborted.job.events[0].reason, 'aborted')
  for (const end of [{ reason: 'refusal', aborted: false, answer: 'no' }, { reason: 'error', aborted: false, answer: '' }, answered('   '), {}]) {
    const out = await ops.turnEnd(worker, end)
    assert.equal(out.reminded, undefined, 'reminded once per delivery')
    assert.equal(out.completed, undefined)
  }
  const kept = new Store('wA').getJob(job.job_id)
  assert.equal(kept.status, 'sent')
  assert.deepEqual(types(kept), ['stopped_without_answer'])
  assert.equal(kept.messages.length, 0, 'nothing from a turn without an answer is recorded')
  // A later turn that does answer still completes it.
  assert.equal((await ops.turnEnd(worker, answered('ok now'))).job.status, 'completed')
})

test('a turn that began before the job arrived, and never took it, neither completes nor reminds', async () => {
  claudeWorker()
  await ops.message(me, { to: 'wA:p2', text: 'do it' })
  const early = Date.now() - 60000
  const out = await ops.turnEnd(worker, answered('about something else', { started_at: early, prompt_at: early }))
  assert.equal(out.reminded, undefined)
  assert.equal(out.completed, undefined)
  assert.equal(out.job.status, 'sent')
  assert.deepEqual(types(out.job), [])
})

test('a follow-up delivered into the running turn: that turn took it, so its answer completes the job', async () => {
  claudeWorker()
  const startedAt = Date.now() - 1000
  await ops.message(me, { to: 'wA:p2', text: 'step one' })
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'also step two' })
  // Still waiting in the worker's input box: this turn has not taken it, so its end says nothing.
  const waiting = await ops.turnEnd(worker, answered('step one done', { started_at: startedAt, prompt_at: startedAt }))
  assert.deepEqual([waiting.job.status, waiting.completed, waiting.reminded], ['sent', undefined, undefined])
  // The follow-up arrived after the turn began; the worker's mod saw it as a prompt of that turn.
  const out = await ops.turnEnd(worker, answered('both steps done', { started_at: startedAt, prompt_at: Date.now() }))
  assert.equal(out.job.status, 'completed')
  assert.equal(out.job.job_id, job.job_id)
})

test('a turn with no open job (it completed, or the person typed in the worker pane) records nothing', async () => {
  claudeWorker()
  assert.deepEqual(await ops.turnEnd(worker, answered('the person asked me something')), { job: null })
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'do it' })
  await ops.turnEnd(worker, answered('result'))
  const before = new Store('wA').getJob(job.job_id)
  assert.deepEqual(await ops.turnEnd(worker, answered('the person typed here after the job')), { job: null })
  assert.deepEqual(await ops.turnEnd(worker, { reason: 'aborted', aborted: true, answer: '' }), { job: null })
  const after = new Store('wA').getJob(job.job_id)
  assert.deepEqual(after.events, before.events)
  assert.deepEqual(after.messages, before.messages)
})

test('a turn that ends with its own background work in flight has paused: the job stays open, the sender is told each time, and the next turn without any completes it', async () => {
  claudeWorker()
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'record it and cut the clip' })
  const paused = await ops.turnEnd(worker, answered('Recording runs in the background; I will cut it when it ends.', { background: ['Bash: ffmpeg record 30s'] }))
  assert.equal(paused.waiting, true)
  assert.equal(paused.completed, undefined)
  assert.equal(paused.job.status, 'sent')
  assert.deepEqual(types(paused.job), ['waiting_background'])
  const event = paused.job.events[0]
  assert.deepEqual(event.background, ['Bash: ffmpeg record 30s'])
  assert.equal(paused.job.messages.find(one => one.seq === event.message_seq).text, 'Recording runs in the background; I will cut it when it ends.')
  // Paused again: told again, with what is in flight now.
  const again = await ops.turnEnd(worker, answered('Still waiting on the monitor.', { background: ['Monitor: watch log'] }))
  assert.equal(again.waiting, true)
  assert.deepEqual(types(again.job), ['waiting_background', 'waiting_background'])
  assert.deepEqual(again.job.events[1].background, ['Monitor: watch log'])
  // The background work woke it and nothing is in flight now: the job completes with this answer.
  const done = await ops.turnEnd(worker, answered('Clip cut: D:\\clips\\a.mp4', { background: [] }))
  assert.equal(done.completed, true)
  assert.equal(done.job.status, 'completed')
  assert.deepEqual(types(done.job), ['waiting_background', 'waiting_background', 'completed'])
  assert.equal(done.job.summary, 'Clip cut: D:\\clips\\a.mp4')
  const result = readFileSync(job.result_path, 'utf8')
  assert.match(result, /Recording runs in the background/)
  assert.match(result, /Clip cut: D:\\clips\\a\.mp4\n$/)
})

test('the #96 shape: the real report comes while a server it left up still runs; the sender gets it, with that server listed', async () => {
  claudeWorker()
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'fix #96 and check it on the device' })
  const wait = await ops.turnEnd(worker, answered("I'll wait for the connect notification from the monitor.", { background: ['Bash: start the IRPC broker', 'Monitor: broker connect'] }))
  assert.equal(wait.waiting, true)
  const report = await ops.turnEnd(worker, answered('#96 fixed: d8382bf pushed; the broker is still up on 8766.', { background: ['Bash: start the IRPC broker'], prompt_at: Date.now() + 5 }))
  assert.equal(report.waiting, true)
  const told = report.job.events.at(-1)
  assert.equal(told.type, 'waiting_background')
  assert.deepEqual(told.background, ['Bash: start the IRPC broker'])
  assert.equal(report.job.messages.find(one => one.seq === told.message_seq).text, '#96 fixed: d8382bf pushed; the broker is still up on 8766.')
  assert.equal(new Store('wA').getJob(job.job_id).status, 'sent')
})

test('an answer its background work wakes the worker to give after the job completed completes the job again, late, and the sender is woken again', async () => {
  claudeWorker()
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'fix #96' })
  const first = await ops.turnEnd(worker, answered("I'll wait for the connect notification from the monitor."))
  assert.equal(first.job.status, 'completed')
  const late = await ops.turnEnd(worker, answered('#96 fixed: d8382bf pushed.', { started_at: Date.now() + 5, origins: ['task-notification'] }))
  assert.equal(late.completed, true)
  assert.equal(late.late, true)
  assert.equal(late.job.job_id, job.job_id)
  assert.equal(late.job.status, 'completed')
  assert.deepEqual(late.job.events.map(one => [one.type, one.late ?? false]), [['completed', false], ['completed', true]])
  assert.equal(late.job.summary, '#96 fixed: d8382bf pushed.')
  assert.equal(late.job.late_answers, 1)
  assert.ok(late.job.woken, 'woken again')
  assert.match(readFileSync(job.result_path, 'utf8'), /#96 fixed: d8382bf pushed\.\n$/)
})

test('no later answer from a turn the person typed, one with no origins, or one that began before the job completed; a typed turn closes the job to later answers', async () => {
  claudeWorker()
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'do it' })
  await ops.turnEnd(worker, answered('result'))
  const after = () => Date.now() + 5
  assert.deepEqual(await ops.turnEnd(worker, answered('no origins', { started_at: after() })), { job: null })
  assert.deepEqual(await ops.turnEnd(worker, answered('too early', { started_at: Date.now() - 60000, origins: ['task-notification'] })), { job: null })
  assert.deepEqual(await ops.turnEnd(worker, answered('a peer asked', { started_at: after(), origins: ['peer'] })), { job: null })
  assert.deepEqual(await ops.turnEnd(worker, answered('typed with a notice', { started_at: after(), origins: ['task-notification', 'composer'] })), { job: null })
  const closed = new Store('wA').getJob(job.job_id)
  assert.ok(closed.late_closed_at)
  assert.deepEqual(types(closed), ['completed'])
  assert.deepEqual(await ops.turnEnd(worker, answered('a later notice', { started_at: after(), origins: ['task-notification'] })), { job: null })
  assert.deepEqual(types(new Store('wA').getJob(job.job_id)), ['completed'])
  // The sender gives the same job more work: reopened, it takes later answers again.
  await ops.message(me, { to: 'wA:p2', text: 'one more thing' })
  assert.equal(new Store('wA').getJob(job.job_id).late_closed_at, null)
  await ops.turnEnd(worker, answered('done too', { started_at: after(), prompt_at: after() }))
  const late = await ops.turnEnd(worker, answered('and the background check passed', { started_at: after() + 20, origins: ['subagent-handback'] }))
  assert.equal(late.late, true)
  assert.equal(late.job.job_id, job.job_id)
})

test('a SendMessage along the way reaches the sender at once; the end of the turn completes the job with the answer', async () => {
  claudeWorker()
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'do it' })
  const routed = await ops.reply(worker, { to: 'main', text: 'Halfway: 2 of 3 done' })
  assert.deepEqual([routed.routed, routed.to, routed.job_id, routed.open], [true, 'wA:p1', job.job_id, true])
  const mid = new Store('wA').getJob(job.job_id)
  assert.equal(mid.status, 'sent', 'a message alone does not complete the job')
  assert.deepEqual(types(mid), ['message'])
  const done = await ops.turnEnd(worker, answered('All 3 done.'))
  assert.equal(done.job.status, 'completed')
  assert.deepEqual(types(done.job), ['message', 'completed'])
  assert.equal(done.job.summary, 'All 3 done.')
  assert.equal(done.job.messages.find(one => one.seq === done.job.events[1].message_seq).text, 'All 3 done.')
})

test('the sender writing again during the job joins that job and is delivered now', async () => {
  claudeWorker()
  const first = await ops.message(me, { to: 'wA:p2', text: 'step one' })
  const again = await ops.message(me, { to: 'wA:p2', text: 'also step two' })
  assert.equal(again.action, 'appended')
  assert.equal(again.job.job_id, first.job.job_id)
  assert.equal(prompts('wA:p2').length, 2)
  assert.match(prompts('wA:p2')[1][3], /more from wA:p1 on this same job/)
  assert.equal(new Store('wA').listJobs().length, 1)
})

test('replying to a worker whose job completed reopens the same job; the next answer completes it again with one notice', async () => {
  claudeWorker()
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'first' })
  await ops.turnEnd(worker, answered('first answer'))
  assert.equal(existsSync(job.result_path), true)
  const reopened = await ops.message(me, { to: 'wA:p2', text: 'one more thing' })
  assert.equal(reopened.action, 'reopened')
  assert.equal(reopened.job.job_id, job.job_id)
  assert.equal(reopened.job.status, 'sent')
  assert.equal(existsSync(job.result_path), false, 'the old result file is cleared until it completes again')
  assert.equal(reopened.job.messages.filter(one => one.from === 'worker').length, 1, 'the first answer is not copied in again')
  const seen = reopened.job.events.length
  const again = await ops.turnEnd(worker, answered('second answer'))
  assert.equal(again.job.status, 'completed')
  assert.deepEqual(types(again.job).slice(seen), ['completed'], 'one new event for the second round')
  assert.equal(again.job.messages.find(one => one.seq === again.job.events.at(-1).message_seq).text, 'second answer')
  assert.match(readFileSync(join(new Store('wA').resultsDir, `${job.job_id}.round1.md`), 'utf8'), /first answer/)
  assert.equal(new Store('wA').listJobs().length, 1)
})

test('an answer longer than a command line reaches the bridge whole on stdin', async () => {
  claudeWorker()
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'do it' })
  const answer = `Result:\n${'結果'.repeat(20000)}\nEND`
  assert.ok(answer.length > 32767)
  const env = { ...process.env }
  for (const key of ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_WORKSPACE_ID', 'HERDR_COMMANDER_ROLE']) {
    delete env[key]
  }
  const args = `b64:${Buffer.from(JSON.stringify({ reason: 'answer', aborted: false })).toString('base64')}`
  const child = spawn(process.execPath, [join(here, '..', 'cli.mjs'), 'turn-end', args, '--pane', 'wA:p2', '--workspace', 'wA', '--role', 'worker', '--args-stdin'], { env })
  let stdout = ''
  child.stdout.on('data', chunk => {
    stdout += chunk
  })
  child.stdin.end(JSON.stringify({ answer }))
  await new Promise(done => child.on('exit', done))
  const reply = JSON.parse(stdout.trim().split('\n').pop())
  assert.equal(reply.ok, true, stdout)
  assert.equal(reply.result.completed, true)
  const text = readFileSync(job.result_path, 'utf8')
  assert.equal(text, `job_id: ${job.job_id}\n\n${answer}\n`)
})

test('a worker busy with another sender\'s job queues the new job and gets it when the first completes', async () => {
  claudeWorker()
  const mine = await ops.message(me, { to: 'wA:p2', text: 'mine' })
  const theirs = await ops.message(other, { to: 'wA:p2', text: 'theirs' })
  assert.equal(theirs.job.status, 'queued')
  assert.equal(theirs.ahead, 1)
  assert.equal(prompts('wA:p2').length, 1)
  const listed = (await ops.listAgents(me)).find(one => one.pane_id === 'wA:p2')
  assert.equal(listed.job_id, mine.job.job_id, 'the open job, not the queued one')
  // "main" goes to the sender of the open job.
  assert.equal((await ops.reply(worker, { to: 'main', text: 'for p1' })).to, 'wA:p1')
  await ops.turnEnd(worker, answered('p1 done'))
  assert.equal(new Store('wA').getJob(mine.job.job_id).status, 'completed')
  assert.equal(new Store('wA').getJob(theirs.job.job_id).status, 'sent')
  assert.equal(prompts('wA:p2').length, 2)
  assert.equal((await ops.reply(worker, { to: 'main', text: 'for p3' })).to, 'wA:p3')
})

test('a pane with no job of that recipient is not a reply', async () => {
  claudeWorker()
  assert.equal((await ops.reply(worker, { to: 'main', text: 'x' })).routed, false)
  await ops.message(me, { to: 'wA:p2', text: 'x' })
  assert.equal((await ops.reply(worker, { to: 'wA:p3', text: 'x' })).routed, false)
  assert.equal((await ops.route(worker, { to: 'main', text: 'x' })).action, 'reply')
  assert.equal((await ops.route(me, { to: 'someone-native', text: 'x' })).action, 'none')
})

test('a herdr worker gets a herdr id and output file at once; its pane opens later and then gets the task', async () => {
  claudeWorker()
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const folder = join(dir, 'repo')
  mkdirSync(folder)
  const out = await ops.workerNew(me, { kind: 'claude', name: 'impl', cwd: folder, task: 'build it', subagent_type: 'herdr-commander:claude-worker', description: 'build' })
  assert.match(out.worker.herdr_id, /^herdr-agent-wA-[0-9a-f]{6}$/)
  assert.equal(out.worker.status, 'starting')
  assert.equal(out.job.status, 'queued')
  assert.equal(out.job.worker, out.worker.herdr_id)
  assert.match(readFileSync(out.worker.output_file, 'utf8'), /build it/)
  assert.equal(calls().some(args => args[1] === 'split'), false, 'no pane yet')
  // SendMessage finds it by the name it was started with even before the pane exists.
  assert.equal((await ops.message(me, { to: 'impl', text: 'and test it' })).action, 'appended')
  arrange({ agents: AGENTS, nextPane: 'wA:p9', spawnAgent: 'claude' })
  const started = await ops.workerStart(me, { herdr_id: out.worker.herdr_id })
  assert.equal(started.worker.status, 'running')
  assert.equal(started.worker.pane_id, 'wA:p9')
  const sent = new Store('wA').getJob(out.job.job_id)
  assert.equal(sent.status, 'sent')
  assert.equal(sent.to, 'wA:p9')
  assert.match(readFileSync(sent.task_path, 'utf8'), /build it[\s\S]*and test it/)
})

test('herdr_worker_spawn refuses this session\'s own folder (any case or slash) and a missing folder', async () => {
  const folder = join(dir, 'Repo')
  mkdirSync(folder)
  await assert.rejects(ops.workerNew(me, { kind: 'claude', cwd: folder, task: 'x', forbid_cwd: `${folder.toLowerCase().replace(/\\/g, '/')}/` }), /own folder/)
  await assert.rejects(ops.workerNew(me, { kind: 'claude', cwd: join(dir, 'nope'), task: 'x' }), /not an existing folder/)
  await assert.rejects(ops.workerNew({ ...me, role: 'worker' }, { kind: 'claude', cwd: folder, task: 'x' }), /workers do not spawn/)
})

test('a worker that does not come up fails its job and tells the sender', async () => {
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const out = await ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'x' })
  arrange({ nextPane: 'wA:p9', spawnAgent: null })
  const started = await ops.workerStart(me, { herdr_id: out.worker.herdr_id })
  assert.equal(started.worker.status, 'failed')
  const job = new Store('wA').getJob(out.job.job_id)
  assert.equal(job.status, 'failed')
  assert.equal(job.events.at(-1).type, 'start_failed')
})

test('TaskStop ends a worker it started: Ctrl+C, pane closed, open job stopped, queued jobs cancelled', async () => {
  const store = new Store('wA')
  store.setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const out = await ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'x' })
  arrange({ agents: [...AGENTS, { pane_id: 'wA:p9', agent: 'claude', agent_status: 'idle', workspace_id: 'wA' }], nextPane: 'wA:p9', spawnAgent: 'claude' })
  await ops.workerStart(me, { herdr_id: out.worker.herdr_id })
  const queued = await ops.message(other, { to: 'wA:p9', text: 'later' })
  assert.equal(queued.job.status, 'queued')
  await assert.rejects(ops.stop(other, { target: out.worker.herdr_id }), /not started by this pane/)
  writeFileSync(logPath, '')
  const stopped = await ops.stop(me, { target: out.worker.herdr_id })
  assert.deepEqual([stopped.kind, stopped.closed, stopped.stopped_jobs, stopped.cancelled_jobs], ['agent', true, 1, 1])
  const keys = calls().filter(args => args[1] === 'send-keys' || (args[0] === 'pane' && args[1] === 'close'))
  assert.deepEqual(keys.map(args => args.slice(0, 4)), [['agent', 'send-keys', 'wA:p9', 'ctrl+c'], ['pane', 'close', 'wA:p9']])
  assert.equal(store.getWorker(out.worker.herdr_id).status, 'stopped')
  assert.equal(store.getJob(queued.job.job_id).events.at(-1).type, 'cancelled')
  assert.equal(store.isOwned('wA:p9'), false)
  await assert.rejects(ops.stop(me, { target: 'wA:p3' }), /not started by this pane/)
  assert.deepEqual(await ops.stop(me, { target: 'herdr-agent-wA-000000' }), { matched: false })
})

test('reading a runtime file refreshes it: a worker output gets its screen, a pane file is written', async () => {
  claudeWorker()
  const store = new Store('wA')
  store.setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const out = await ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'x' })
  store.putWorker({ ...store.getWorker(out.worker.herdr_id), pane_id: 'wA:p2', status: 'running' })
  arrange({ agents: AGENTS, readText: 'SCREEN LINE\n' })
  assert.equal((await ops.refresh(me, { path: out.worker.output_file })).refreshed, true)
  assert.match(readFileSync(out.worker.output_file, 'utf8'), /## Screen of wA:p2[\s\S]*SCREEN LINE/)
  const pane = store.panePath('wA:p3')
  assert.equal((await ops.refresh(me, { path: pane.toUpperCase() })).refreshed, true)
  assert.match(readFileSync(pane, 'utf8'), /herdr pane wA:p3[\s\S]*SCREEN LINE/)
  assert.equal((await ops.refresh(me, { path: join(dir, 'elsewhere.txt') })).refreshed, false)
})

test('claude workers can be started on another model', () => {
  assert.equal(ops.claudeLine('C:\\Users\\me\\.claude\\plugins\\cache\\h\\h\\0.2.0', { model: 'sonnet' }), 'claude --model sonnet')
  assert.equal(ops.claudeLine('D:\\x', { model: 'bad model;' }), "claude --plugin-dir 'D:\\x'")
})

test('reopening a job a codex worker completed keeps its result: renamed and in the messages', async () => {
  const codex = { from: 'wA:p3', workspace: 'wA', role: 'worker', byUser: false }
  const { job } = await ops.message(me, { to: 'wA:p3', text: 'review it' })
  await ops.jobComplete(codex, { job_id: job.job_id, summary: 'ok', result: 'FIRST RESULT: 2 findings' })
  const reopened = await ops.message(me, { to: 'wA:p3', text: 'fix finding 2' })
  assert.equal(reopened.action, 'reopened')
  assert.equal(reopened.job.status, 'sent')
  assert.match(readFileSync(join(new Store('wA').resultsDir, `${job.job_id}.round1.md`), 'utf8'), /FIRST RESULT/)
  assert.match(reopened.job.messages.find(one => one.from === 'worker').text, /FIRST RESULT: 2 findings/)
  assert.equal(existsSync(job.result_path), false)
  const again = await ops.jobComplete(codex, { job_id: job.job_id, summary: 'fixed', result: 'SECOND RESULT' })
  assert.equal(again.job.status, 'completed')
  assert.match(readFileSync(job.result_path, 'utf8'), /SECOND RESULT/)
})

test('a job is finished once even if two callers finish it', async () => {
  claudeWorker()
  const { job } = await ops.message(me, { to: 'wA:p2', text: 'x' })
  const stale = new Store('wA').getJob(job.job_id)
  await ops.turnEnd(worker, answered('answer'))
  writeFileSync(logPath, '')
  writeFileSync(stale.result_path, `job_id: ${job.job_id}\n\nanswer\n`)
  const out = await ops.jobGet(me, { job_id: job.job_id })
  assert.equal(out.job.events.filter(one => one.type === 'completed').length, 1)
})

test('a claude worker the bridge started gets the task and later messages as they are, multi-line included', async () => {
  claudeWorker()
  new Store('wA').addOwned({ pane_id: 'wA:p2', owner: 'wA:p1', kind: 'claude', name: 'w' })
  const task = 'Fix the bug in a.lua.\n\nThen run the tests.'
  const { job } = await ops.message(me, { to: 'wA:p2', text: task })
  assert.equal(job.delivered_as, 'text')
  assert.equal(prompts('wA:p2')[0][3], task)
  await ops.message(me, { to: 'wA:p2', text: 'Also update the README.' })
  assert.equal(prompts('wA:p2')[1][3], 'Also update the README.')
  // Completion still comes from the records: the turn's own end, with its answer.
  assert.equal((await ops.turnEnd(worker, answered('done'))).job.status, 'completed')
})

test('a message too long or unsafe to type goes by a file and a one-line note', async () => {
  claudeWorker()
  new Store('wA').addOwned({ pane_id: 'wA:p2', owner: 'wA:p1', kind: 'claude', name: 'w' })
  const long = 'x'.repeat(ops.DIRECT_LIMIT + 1)
  const { job } = await ops.message(me, { to: 'wA:p2', text: long })
  assert.equal(job.delivered_as, 'file')
  assert.match(prompts('wA:p2')[0][3], /^\[herdr-job .* -- Full task: .*\.md/)
  assert.match(readFileSync(job.task_path, 'utf8'), /x{100}/)
  await ops.message(me, { to: 'wA:p2', text: '/clear the cache first' })
  assert.match(prompts('wA:p2')[1][3], /^\[herdr-job .*more from wA:p1 on this same job/)
})

test('what can be typed straight into a pane', () => {
  assert.equal(ops.directText('line one\r\nline two'), 'line one\nline two')
  assert.equal(ops.directText('中文任務：修正\t錯誤'), '中文任務：修正\t錯誤')
  assert.equal(ops.directText('x'.repeat(ops.DIRECT_LIMIT)), 'x'.repeat(ops.DIRECT_LIMIT))
  assert.equal(ops.directText('x'.repeat(ops.DIRECT_LIMIT + 1)), null)
  assert.equal(ops.directText('a\u001b[2Jb'), null)
  assert.equal(ops.directText('  /compact'), null)
  assert.equal(ops.directText('!rm -rf x'), null)
  assert.equal(ops.directText('# note'), null)
  assert.equal(ops.directText('   '), null)
})

// Claude worker ↔ Claude sender by Claude's cross-session messages (0.3.0) -----

const nine = { from: 'wA:p9', workspace: 'wA', role: 'worker', byUser: false }
const NINE = { pane_id: 'wA:p9', agent: 'claude', agent_status: 'idle', workspace_id: 'wA' }

/** A Claude worker in wA:p9 started by me (a Claude sender, session-boss); `session`: what its mod reports. */
async function crossWorker({ task = 'build it', session = 'session-w', permission } = {}) {
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const out = await ops.workerNew(me, { kind: 'claude', cwd: dir, task, from_session: 'session-boss', permission_mode: permission })
  arrange({ agents: [...AGENTS, NINE], nextPane: 'wA:p9', spawnAgent: 'claude' })
  await ops.workerStart(me, { herdr_id: out.worker.herdr_id })
  if (session) {
    assert.equal(ops.workerSession(nine, { session_id: session }).recorded, true)
  }
  return { herdrId: out.worker.herdr_id, jobId: out.job.job_id }
}

test('a Claude sender\'s job for a Claude worker is not typed: it waits to be sent, the task itself with no header or length limit', async () => {
  const task = `/review this\n${'長'.repeat(ops.DIRECT_LIMIT)}`
  const { jobId } = await crossWorker({ task })
  const job = new Store('wA').getJob(jobId)
  assert.equal(job.status, 'pending')
  assert.equal(job.from_session, 'session-boss')
  assert.equal(bare(job.outbox.text), task)
  assert.equal(prompts('wA:p9').length, 0)
  assert.equal(existsSync(job.task_path), false, 'no task file')
})

test('taking a send records the delivery before it is sent, so an answer that comes first still completes the job; it is taken once', async () => {
  const { jobId } = await crossWorker()
  const taken = ops.sendTake(me)
  assert.deepEqual(taken.items.map(one => [one.job_id, one.session_id, bare(one.text)]), [[jobId, 'session-w', 'build it']])
  assert.deepEqual(ops.sendTake(me).items, [], 'taken once')
  const sending = new Store('wA').getJob(jobId)
  assert.equal(sending.status, 'sending')
  assert.ok(sending.delivered_at)
  // The worker took it and answered before the sender's mod reported the send.
  const done = await ops.turnEnd(nine, answered('built', { prompt_at: Date.now() }))
  assert.equal(done.job.status, 'completed')
  assert.equal(ops.sendDone(me, { job_id: jobId, send_id: taken.items[0].send_id, delivered: true }).stale, true)
  assert.equal(new Store('wA').getJob(jobId).status, 'completed')
  assert.equal(calls().some(args => args[0] === 'agent' && args[1] === 'prompt'), false, 'nothing typed')
})

test('a send that fails is withdrawn: undeliverable with the reason, never typed; SendMessage again resends the same job', async () => {
  const { herdrId, jobId } = await crossWorker()
  const taken = ops.sendTake(me).items[0]
  const failed = ops.sendDone(me, { job_id: jobId, send_id: taken.send_id, delivered: false, reason: 'that session is not running' })
  assert.equal(failed.delivered, false)
  const job = new Store('wA').getJob(jobId)
  assert.equal(job.status, 'undeliverable')
  assert.equal(job.delivered_at, undefined, 'the delivery is withdrawn')
  assert.deepEqual([job.events.at(-1).type, job.events.at(-1).note], ['undeliverable', 'that session is not running'])
  assert.equal(failed.event, `${jobId}#${job.events.at(-1).seq}`)
  assert.equal(prompts('wA:p9').length, 0, 'never typed instead')
  // A turn of the worker says nothing about a job it never got.
  assert.equal((await ops.turnEnd(nine, answered('something else'))).job.status, 'undeliverable')
  const again = await ops.message(me, { to: herdrId, text: 'try again', from_session: 'session-boss-2' })
  assert.deepEqual([again.action, again.job.job_id, again.job.status], ['appended', jobId, 'pending'])
  assert.equal(bare(again.job.outbox.text), 'build it\n\ntry again')
  assert.equal(again.job.from_session, 'session-boss-2', 'the sender\'s latest session')
  const resent = ops.sendTake(me).items[0]
  ops.sendDone(me, { job_id: jobId, send_id: resent.send_id, delivered: true })
  assert.equal(new Store('wA').getJob(jobId).status, 'sent')
})

test('a follow-up that fails goes back to the earlier delivery; one that joins while a send is out goes next', async () => {
  const { herdrId, jobId } = await crossWorker()
  const first = ops.sendTake(me).items[0]
  await ops.message(me, { to: herdrId, text: 'and test it', from_session: 'session-boss' })
  assert.equal(new Store('wA').getJob(jobId).status, 'sending', 'waits for the send that is out')
  const after = ops.sendDone(me, { job_id: jobId, send_id: first.send_id, delivered: true })
  assert.deepEqual([after.job.status, bare(after.job.outbox.text)], ['pending', 'and test it'])
  const deliveredAt = new Store('wA').getJob(jobId).delivered_at
  const second = ops.sendTake(me).items[0]
  ops.sendDone(me, { job_id: jobId, send_id: second.send_id, delivered: false, reason: 'held' })
  const job = new Store('wA').getJob(jobId)
  assert.equal(job.delivered_at, deliveredAt)
  assert.equal(job.messages.find(one => one.text === 'and test it').delivered, false)
  // The worker's turn on the task it did get still completes the job.
  assert.equal((await ops.turnEnd(nine, answered('built', { prompt_at: Date.now() }))).job.status, 'completed')
})

test('a queued job of another Claude sender waits to be sent when the worker\'s first job completes', async () => {
  const { herdrId, jobId } = await crossWorker()
  const theirs = await ops.message(other, { to: herdrId, text: 'theirs', from_session: 'session-other' })
  assert.equal(theirs.job.status, 'queued')
  const taken = ops.sendTake(me).items[0]
  ops.sendDone(me, { job_id: jobId, send_id: taken.send_id, delivered: true })
  await ops.turnEnd(nine, answered('built', { prompt_at: Date.now() }))
  const next = new Store('wA').getJob(theirs.job.job_id)
  assert.deepEqual([next.status, bare(next.outbox.text)], ['pending', 'theirs'])
  assert.deepEqual(ops.sendTake(me).items, [], 'only its own sender takes it')
  assert.deepEqual(ops.sendTake(other).items.map(one => one.session_id), ['session-w'])
  assert.equal(prompts('wA:p9').length, 0)
})

test('a Claude worker running 180 s without reporting its session: the job is undeliverable', async () => {
  const { herdrId, jobId } = await crossWorker({ session: null })
  assert.deepEqual(ops.sendTake(me), { items: [], failed: [] })
  assert.equal(new Store('wA').getJob(jobId).status, 'pending', 'still waiting')
  const store = new Store('wA')
  // A slow start (Claude loading its plugins on a busy machine) is still waited for.
  store.putWorker({ ...store.getWorker(herdrId), running_at: new Date(Date.now() - 61000).toISOString() })
  assert.deepEqual(ops.sendTake(me), { items: [], failed: [] })
  assert.equal(store.getJob(jobId).status, 'pending', 'still waiting after 61 s')
  store.putWorker({ ...store.getWorker(herdrId), running_at: new Date(Date.now() - 181000).toISOString() })
  const out = ops.sendTake(me)
  assert.equal(out.items.length, 0)
  assert.match(out.failed[0].reason, /over 180 s without reporting its Claude session/)
  const job = store.getJob(jobId)
  assert.deepEqual([job.status, job.events.at(-1).type], ['undeliverable', 'undeliverable'])
  assert.equal(prompts('wA:p9').length, 0)
})

test('Codex workers, Codex senders and Claude panes the bridge did not start keep the typed delivery', async () => {
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const codex = await ops.workerNew(me, { kind: 'codex', cwd: dir, task: 'review it', from_session: 'session-boss' })
  arrange({ agents: [...AGENTS, { ...NINE, agent: 'codex' }], nextPane: 'wA:p9', spawnAgent: 'codex' })
  await ops.workerStart(me, { herdr_id: codex.worker.herdr_id })
  assert.equal(new Store('wA').getJob(codex.job.job_id).status, 'sent')
  assert.match(prompts('wA:p9')[0][3], /^\[T-1\] \[herdr-job /)
  // A Claude worker whose sender gave no session (a Codex commander's): typed as before.
  writeFileSync(logPath, '')
  const claude = await ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'x' })
  arrange({ agents: [...AGENTS, NINE, { ...NINE, pane_id: 'wA:pB' }], nextPane: 'wA:pB', spawnAgent: 'claude' })
  await ops.workerStart(me, { herdr_id: claude.worker.herdr_id })
  assert.deepEqual([new Store('wA').getJob(claude.job.job_id).status, bare(prompts('wA:pB')[0][3])], ['sent', 'x'])
  // A Claude pane the bridge did not start, from a Claude sender: typed as before.
  claudeWorker()
  const plain = await ops.message(me, { to: 'wA:p2', text: 'do it', from_session: 'session-boss' })
  assert.equal(plain.job.status, 'sent')
  assert.equal((await ops.turnEnd(worker, answered('done'))).notice, undefined, 'and its answer is not relayed')
})

test('the worker\'s result and its reports along the way come back as notices for its mod to send, marked so the sender does not repeat them', async () => {
  const { jobId } = await crossWorker()
  const taken = ops.sendTake(me).items[0]
  ops.sendDone(me, { job_id: jobId, send_id: taken.send_id, delivered: true })
  const routed = await ops.route(nine, { to: 'main', text: 'Halfway', from_session: 'session-w' })
  assert.equal(routed.action, 'reply')
  assert.equal(routed.notice.session_id, 'session-boss')
  const message = routed.notice.job.events.find(one => one.seq === routed.notice.event_seq)
  assert.deepEqual([message.type, message.relay], ['message', 'sending'])
  assert.equal(routed.notice.worker.herdr_id, routed.notice.job.worker)
  assert.deepEqual(ops.relayDone(nine, { job_id: jobId, event_seq: routed.notice.event_seq, delivered: false, reason: 'held for approval' }), { relayed: false })
  const marked = new Store('wA').getJob(jobId).events.find(one => one.seq === routed.notice.event_seq)
  assert.deepEqual([marked.relay, marked.relay_error], ['failed', 'held for approval'])
  const done = await ops.turnEnd(nine, answered('All built.', { prompt_at: Date.now() }))
  assert.equal(done.completed, true)
  const completed = done.notice.job.events.find(one => one.seq === done.notice.event_seq)
  assert.deepEqual([completed.type, completed.via, completed.relay], ['completed', 'answer', 'sending'])
  assert.equal(done.notice.job.messages.find(one => one.seq === completed.message_seq).text, 'All built.')
  ops.relayDone(nine, { job_id: jobId, event_seq: done.notice.event_seq, delivered: true })
  assert.equal(new Store('wA').getJob(jobId).events.find(one => one.seq === done.notice.event_seq).relay, 'sent')
  assert.throws(() => ops.relayDone(other, { job_id: jobId, event_seq: 1, delivered: true }), /no job/)
})

test('a worker\'s session is recorded on its live worker by pane, which the worker gets before its agent starts', async () => {
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const out = await ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'x', from_session: 'session-boss' })
  assert.deepEqual(ops.workerSession(nine, { session_id: 's' }), { recorded: false }, 'no pane yet')
  // Starting the agent fails; the pane id was on the record before that.
  arrange({ agents: AGENTS, nextPane: 'wA:p9', spawnAgent: null, failOn: 'pane run' })
  await ops.workerStart(me, { herdr_id: out.worker.herdr_id })
  assert.equal(new Store('wA').getWorker(out.worker.herdr_id).pane_id, 'wA:p9')
  assert.throws(() => ops.workerSession(nine, {}), /session_id is required/)
})

test('a send taken 60 s ago whose result never came back: undeliverable, its delivery kept, the sender told to check the output first', async () => {
  const { jobId } = await crossWorker()
  const taken = ops.sendTake(me).items[0]
  const store = new Store('wA')
  assert.deepEqual(ops.sendTake(me), { items: [], failed: [] }, 'not yet')
  const stuck = store.getJob(jobId)
  store.putJob({ ...stuck, outbox: { ...stuck.outbox, taken_at: new Date(Date.now() - 61000).toISOString() } })
  const out = ops.sendTake(me)
  assert.equal(out.items.length, 0)
  assert.match(out.failed[0].reason, /never came back, so the message may or may not have arrived; Read the worker's output file \(.*\.md\) before sending it again/)
  const job = store.getJob(jobId)
  assert.deepEqual([job.status, job.events.at(-1).type, job.delivered_at], ['undeliverable', 'undeliverable', stuck.delivered_at])
  assert.equal(out.failed[0].event, `${jobId}#${job.seq}`)
  // The late result changes nothing; an answer to the message still completes the job.
  assert.equal(ops.sendDone(me, { job_id: jobId, send_id: taken.send_id, delivered: true }).stale, true)
  assert.equal((await ops.turnEnd(nine, answered('built', { prompt_at: Date.now() }))).job.status, 'completed')
})

test('a message the sender\'s model sent the worker past the bridge joins the open job, delivered when it arrived', async () => {
  const { jobId } = await crossWorker()
  const taken = ops.sendTake(me).items[0]
  ops.sendDone(me, { job_id: jobId, send_id: taken.send_id, delivered: true })
  const arrived = Date.now() + 5000
  const out = ops.peerMessage(nine, { text: 'also update the README', received_at: arrived })
  assert.deepEqual([out.recorded, out.job_id, out.how], [true, jobId, 'appended'])
  const job = new Store('wA').getJob(jobId)
  assert.equal(job.delivered_at, new Date(arrived).toISOString(), 'the arrival time, not the bridge\'s now')
  assert.deepEqual(job.messages.at(-1), { ...job.messages.at(-1), from: 'sender', text: 'also update the README', delivered: true })
  assert.equal(job.from_session, 'session-boss', 'kept')
  // A turn that took it (its prompt at the arrival) completes the job; one before it does not.
  assert.equal((await ops.turnEnd(nine, answered('early', { prompt_at: arrived - 1000 }))).completed, undefined)
  const done = await ops.turnEnd(nine, answered('README updated', { prompt_at: arrived }))
  assert.equal(done.job.status, 'completed')
  assert.equal(done.notice.session_id, 'session-boss')
  assert.equal(prompts('wA:p9').length, 0)
})

test('a message past the bridge after the job completed reopens it; with no job of the owner, nothing', async () => {
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const bare = await ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'x', from_session: 'session-boss' })
  assert.deepEqual(ops.peerMessage(nine, { text: 'hi', received_at: Date.now() }), { recorded: false }, 'no pane yet')
  await ops.stop(me, { target: bare.worker.herdr_id })
  const { jobId } = await crossWorker()
  const taken = ops.sendTake(me).items[0]
  ops.sendDone(me, { job_id: jobId, send_id: taken.send_id, delivered: true })
  await ops.turnEnd(nine, answered('first answer', { prompt_at: Date.now() }))
  assert.equal(new Store('wA').getJob(jobId).status, 'completed')
  const arrived = Date.now()
  const out = ops.peerMessage(nine, { text: '收到回覆三', received_at: arrived, from_session: 'session-boss-2' })
  assert.deepEqual([out.recorded, out.job_id, out.how], [true, jobId, 'reopened'])
  const job = new Store('wA').getJob(jobId)
  assert.deepEqual([job.status, job.delivered_at, job.from_session], ['sent', new Date(arrived).toISOString(), 'session-boss-2'])
  assert.match(readFileSync(join(new Store('wA').resultsDir, `${jobId}.round1.md`), 'utf8'), /first answer/)
  const again = await ops.turnEnd(nine, answered('收到回覆三，已處理', { prompt_at: arrived }))
  assert.equal(again.job.status, 'completed')
  assert.equal(again.notice.session_id, 'session-boss-2')
  assert.equal(again.job.messages.some(one => one.text === '收到回覆三'), true)
  assert.equal(prompts('wA:p9').length, 0)
  assert.throws(() => ops.peerMessage(nine, { text: ' ' }), /text is required/)
  assert.deepEqual(ops.peerMessage(other, { text: 'not a worker', received_at: Date.now() }), { recorded: false })
})

test('a Claude worker starts in its sender\'s permission mode; an unknown mode is left out', async () => {
  await crossWorker({ permission: 'acceptEdits' })
  const run = calls().find(args => args[0] === 'pane' && args[1] === 'run')
  assert.match(run[3], / --permission-mode acceptEdits$/)
  assert.equal(ops.claudeLine('C:\\Users\\me\\.claude\\plugins\\cache\\h\\h\\0.3.0', { model: 'sonnet', permissionMode: 'plan' }), 'claude --model sonnet --permission-mode plan')
  assert.equal(ops.claudeLine('C:\\Users\\me\\.claude\\plugins\\cache\\h\\h\\0.3.0', { permissionMode: 'yolo; rm' }), 'claude')
})

// Launchers (lib/launchers.mjs) ---------------------------------------------------

const launchers = await import('../lib/launchers.mjs')

/** Writes launcher files into a fresh registry folder for this test. */
function registry(files) {
  const folder = join(dir, 'launchers')
  mkdirSync(folder, { recursive: true })
  process.env.HERDR_BRIDGE_LAUNCHERS = folder
  for (const [name, data] of Object.entries(files)) {
    writeFileSync(join(folder, `${name}.json`), typeof data === 'string' ? data : JSON.stringify(data))
  }
  return folder
}

const PROFILE = { pattern: '^[a-z0-9][a-z0-9-]{0,40}$', description: 'profile name' }
const POOL = { name: 'pool', description: 'Start under a profile', command: ['pool', '{profile}'], params: { profile: PROFILE } }

test('a launcher file is checked: name = file name, anchored patterns, every placeholder a param, every param used', () => {
  registry({
    pool: POOL,
    other: { ...POOL, name: 'pool' },
    claude: { ...POOL, name: 'claude' },
    loose: { ...POOL, name: 'loose', params: { profile: { pattern: '[a-z]+' } } },
    stray: { ...POOL, name: 'stray', command: ['pool', '{profile}', '{model}'] },
    unused: { ...POOL, name: 'unused', params: { profile: PROFILE, extra: PROFILE } },
    quoted: { ...POOL, name: 'quoted', command: ['pool', 'say "hi"', '{profile}'] },
    envy: { ...POOL, name: 'envy', env: { HERDR_PANE_ID: 'x' } },
    broken: '{ not json',
  })
  const { launchers: good, errors } = launchers.loadLaunchers()
  assert.deepEqual(good.map(one => one.name), ['pool'])
  const why = Object.fromEntries(errors.map(one => [one.file.replace(/^.*[\\/]/, ''), one.error]))
  assert.match(why['other.json'], /must be the file name/)
  assert.match(why['claude.json'], /not be claude or codex/)
  assert.match(why['loose.json'], /anchored/)
  assert.match(why['stray.json'], /\{model\} is not one of its params/)
  assert.match(why['unused.json'], /params\.extra is not used/)
  assert.match(why['quoted.json'], /without double quotes/)
  assert.match(why['envy.json'], /not starting with HERDR_/)
  assert.ok(why['broken.json'])
  assert.throws(() => launchers.getLauncher('broken'), /launcher broken is broken/)
  assert.throws(() => launchers.getLauncher('nope'), /no launcher nope; known: pool/)
})

test('a launcher fills only values that pass the pattern; an optional param left out drops its tokens', () => {
  registry({ pool: { ...POOL, command: ['pool', '{profile}', '--tag={tag}'], env: { POOL_TAG: '{tag}' }, params: { profile: PROFILE, tag: { pattern: '^[a-z]+$', required: false } } } })
  const pool = launchers.getLauncher('pool')
  assert.deepEqual(launchers.resolveLaunch(pool, { profile: 'h5-slot', tag: 'abc' }), { argv: ['pool', 'h5-slot', '--tag=abc'], env: { POOL_TAG: 'abc' }, params: { profile: 'h5-slot', tag: 'abc' } })
  assert.deepEqual(launchers.resolveLaunch(pool, { profile: 'h5-slot' }), { argv: ['pool', 'h5-slot'], env: {}, params: { profile: 'h5-slot' } })
  assert.throws(() => launchers.resolveLaunch(pool, { profile: 'x; rm -rf' }), /must match/)
  assert.throws(() => launchers.resolveLaunch(pool, {}), /needs profile/)
  assert.throws(() => launchers.resolveLaunch(pool, { profile: 'a', model: 'x' }), /has no parameter model/)
})

test('the typed line: plain tokens bare, others single-quoted, a quoted command run with &', () => {
  assert.equal(launchers.launchLine(['skillpool', 'h5-slot'], ["--plugin-dir 'D:\\x'"]), "skillpool h5-slot --plugin-dir 'D:\\x'")
  assert.equal(launchers.launchLine(['C:\\Program Files\\x\\a.exe', "it's", '--flag']), "& 'C:\\Program Files\\x\\a.exe' 'it''s' --flag")
  assert.throws(() => launchers.launchLine(['a', 'b"c']), /cannot type/)
})

test('choices: a fixed list, or a command\'s JSON list read by field names; excluded and non-matching items dropped', async () => {
  const script = join(dir, 'choices.mjs')
  writeFileSync(script, `process.stdout.write(JSON.stringify([{ name: 'h5-slot', description: 'H5 遊戲', errors: [] }, { name: 'broken', description: 'x', errors: ['bad'] }, { name: 'Bad Name', description: 'y', errors: [] }]))`)
  registry({
    pool: { ...POOL, params: { profile: { ...PROFILE, choices: { command: ['node', script], value: 'name', description: 'description', exclude: 'errors' } } } },
    fixed: { ...POOL, name: 'fixed', params: { profile: { ...PROFILE, choices: ['a', { value: 'b', description: 'Bee' }] } } },
    failing: { ...POOL, name: 'failing', params: { profile: { ...PROFILE, choices: { command: ['node', join(dir, 'missing.mjs')] } } } },
  })
  const listed = await launchers.listLaunchers()
  const byName = Object.fromEntries(listed.launchers.map(one => [one.name, one]))
  assert.deepEqual(byName.pool.params.profile.choices, [{ value: 'h5-slot', description: 'H5 遊戲' }])
  assert.equal(byName.pool.agent_param, 'profile')
  assert.deepEqual(byName.fixed.params.profile.choices, [{ value: 'a', description: '' }, { value: 'b', description: 'Bee' }])
  assert.equal(byName.failing.params.profile.choices, null)
  assert.match(byName.failing.params.profile.choices_error, /choices command failed/)
  assert.equal(byName.failing.agent_param, null)
})

test('a worker by a launcher: checked at worker-new, its pane runs the launcher\'s line with its env, the record names it', async () => {
  registry({ pool: { ...POOL, env: { POOL_PROFILE: '{profile}' } } })
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  await assert.rejects(ops.workerNew(me, { cwd: dir, task: 'x', launcher: 'pool', params: { profile: 'Bad One' } }), /must match/)
  await assert.rejects(ops.workerNew(me, { kind: 'codex', cwd: dir, task: 'x', launcher: 'pool', params: { profile: 'a' } }), /kind must be claude/)
  const out = await ops.workerNew(me, { cwd: dir, task: 'build it', launcher: 'pool', params: { profile: 'h5-slot' }, model: 'sonnet' })
  assert.deepEqual([out.worker.launcher, out.worker.launch_params], ['pool', { profile: 'h5-slot' }])
  arrange({ agents: [...AGENTS, NINE], nextPane: 'wA:p9', spawnAgent: 'claude' })
  await ops.workerStart(me, { herdr_id: out.worker.herdr_id })
  const split = calls().find(args => args[0] === 'pane' && args[1] === 'split')
  assert.ok(split.includes('POOL_PROFILE=h5-slot'))
  const run = calls().find(args => args[0] === 'pane' && args[1] === 'run')
  assert.equal(run[3], ops.claudeLine(undefined, { model: 'sonnet' }).replace(/^claude/, 'pool h5-slot'))
  assert.match(readFileSync(out.worker.output_file, 'utf8'), /launcher pool \(profile=h5-slot\)/)
})

test('a launcher\'s worker that never comes up: the failure carries the pane\'s last lines', async () => {
  registry({ pool: POOL })
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const out = await ops.workerNew(me, { cwd: dir, task: 'build it', launcher: 'pool', params: { profile: 'nope' } })
  arrange({ nextPane: 'wA:p9', spawnAgent: null, readText: 'pool: no profile "nope"\nPS D:\\x> \n' })
  const started = await ops.workerStart(me, { herdr_id: out.worker.herdr_id })
  assert.equal(started.worker.status, 'failed')
  assert.match(started.worker.note, /started by launcher pool/)
  assert.match(started.worker.note, /last lines:\npool: no profile "nope"/)
})

test('a launcher\'s worker with no session: the reason says the launcher may switch herdr-commander off', async () => {
  registry({ pool: POOL })
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const out = await ops.workerNew(me, { cwd: dir, task: 'build it', launcher: 'pool', params: { profile: 'h5-slot' }, from_session: 'session-boss' })
  arrange({ agents: [...AGENTS, NINE], nextPane: 'wA:p9', spawnAgent: 'claude' })
  await ops.workerStart(me, { herdr_id: out.worker.herdr_id })
  const store = new Store('wA')
  store.putWorker({ ...store.getWorker(out.worker.herdr_id), running_at: new Date(Date.now() - 181000).toISOString() })
  assert.match(ops.sendTake(me).failed[0].reason, /started by launcher pool, whose settings may switch herdr-commander off/)
})

// Tickets (docs/tickets.md) ------------------------------------------------------

const tickets = await import('../lib/tickets.mjs')
const ticketText = id => readFileSync(tickets.ticketPath(id), 'utf8')

test('a ticket file keeps any text whole: headings, rules and backslashes in it never break its sections', () => {
  const nasty = '## 進度\n---\n\\# not a heading\n#tag\n\\\\## two\n  indented\n\nlast'
  const t = tickets.create({ title: 'a: b\nc', folder: 'D:\\proj', role: 'pool/x', worker: 'herdr-agent-1', task: nasty })
  assert.equal(t.id, 'T-1')
  tickets.change('T-1', one => ({ ...one, progress: nasty, decisions: [{ at: '2026-12-11 10:00', text: `first\n## 紀錄\n- 2026-01-01 00:00 fake` }], lessons: [{ at: '2026-12-11 10:01', text: 'one line' }] }))
  const back = tickets.get('T-1')
  assert.equal(back.title, 'a: b c')
  assert.equal(back.task, nasty)
  assert.equal(back.progress, nasty)
  assert.deepEqual(back.decisions, [{ at: '2026-12-11 10:00', text: 'first\n## 紀錄\n- 2026-01-01 00:00 fake' }])
  assert.deepEqual(back.lessons.map(one => one.text), ['one line'])
  assert.deepEqual(back.log.map(one => one.text), ['開單'])
  assert.equal(back.status, '進行中')
  assert.equal(readFileSync(join(dir, 'work', '.gitignore'), 'utf8').includes('index.json'), true)
})

test('ticket numbers are taken by exclusive create: processes racing for them all get different ones', async () => {
  const lib = new URL('../lib/tickets.mjs', import.meta.url).href
  const runs = Array.from({ length: 8 }, () => new Promise((done, fail) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `const t = await import(${JSON.stringify(lib)}); process.stdout.write(t.create({ task: 'x' }).id)`], { env: process.env })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.on('exit', code => (code === 0 ? done(out) : fail(new Error(`exit ${code}`))))
  }))
  const ids = await Promise.all(runs)
  assert.equal(new Set(ids).size, 8)
  assert.deepEqual(ids.map(id => Number(id.slice(2))).sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.equal(tickets.list().length, 8)
})

test('ticket: T-n on the first line of a task names the ticket to continue', () => {
  assert.deepEqual(ops.ticketLine('ticket: t-12\nfix the rest'), { ticket: 'T-12', task: 'fix the rest' })
  assert.deepEqual(ops.ticketLine('  Ticket:T-3  \r\n\r\nmore'), { ticket: 'T-3', task: 'more' })
  assert.deepEqual(ops.ticketLine('see ticket: T-3'), { ticket: null, task: 'see ticket: T-3' })
  assert.deepEqual(ops.ticketLine('ticket: T-0\nx'), { ticket: null, task: 'ticket: T-0\nx' })
})

test('a new Claude worker gets a new ticket: its first message names it and says how to use it, every later one starts with its id', async () => {
  const { herdrId, jobId } = await crossWorker({ task: 'build it' })
  const worker = new Store('wA').getWorker(herdrId)
  assert.equal(worker.ticket, 'T-1')
  const t = tickets.get('T-1')
  assert.deepEqual([t.status, t.worker, t.folder, t.role, t.task], ['進行中', herdrId, dir, '', 'build it'])
  const first = new Store('wA').getJob(jobId).outbox.text
  assert.match(first, /^\[T-1\] This work is ticket T-1\. Keep it current with the ticket_update tool \(mcp__herdr-commander__ticket_update\)/)
  assert.ok(first.endsWith('\n\nbuild it'))
  const shim = join(dir, 'work', 'ticket.mjs')
  assert.ok(first.includes(`node "${shim}" ticket-get`), 'the CLI by a path that survives plugin updates')
  assert.match(readFileSync(shim, 'utf8'), /await import\("file:.*cli\.mjs"\)/)
  const taken = ops.sendTake(me).items[0]
  ops.sendDone(me, { job_id: jobId, send_id: taken.send_id, delivered: true })
  const more = await ops.message(me, { to: herdrId, text: 'and test it', from_session: 'session-boss' })
  assert.equal(more.job.outbox.text, '[T-1] and test it')
  assert.equal(more.job.messages.at(-1).text, 'and test it', 'the tag is never stored')
  const log = tickets.get('T-1').log.map(one => one.text)
  assert.match(log[1], /^派工（job-[^）]+）：build it$/)
  assert.equal(log[2], '指示：and test it')
})

test('a worker writes only its own ticket, and only progress, decisions, lessons and 進行中 / 卡住 / 待確認', async () => {
  const { herdrId } = await crossWorker()
  tickets.create({ task: 'someone else\'s' })
  await assert.rejects(async () => ops.ticketUpdate(nine, { status: '待確認' }), /comes with progress/)
  await assert.rejects(async () => ops.ticketUpdate(nine, { status: '卡住', progress: 'waiting' }), /comes with a reason/)
  await assert.rejects(async () => ops.ticketUpdate(nine, { status: '完成', progress: 'done' }), /commander's/)
  await assert.rejects(async () => ops.ticketUpdate(nine, { id: 'T-2', progress: 'x' }), /changes only its own/)
  await assert.rejects(async () => ops.ticketUpdate(nine, { title: 'mine now' }), /does not change the title/)
  assert.equal(ops.ticketGet(nine, { id: 'T-2' }).task, 'someone else\'s', 'it reads any ticket')
  const out = ops.ticketUpdate(nine, { progress: 'built; tests next', decision: 'keep the old API', lesson: 'the build needs\ntwo passes' })
  assert.deepEqual([out.id, out.changed], ['T-1', ['進度', '決定', '經驗']])
  ops.ticketUpdate(nine, { status: '卡住', reason: '等使用者\n確認', progress: 'asked about the API' })
  let t = ops.ticketGet(nine)
  assert.deepEqual([t.status, t.reason, t.progress], ['卡住', '等使用者 確認', 'asked about the API'])
  assert.deepEqual(t.lessons.map(one => one.text), ['the build needs\ntwo passes'])
  // The commander changes any of it.
  ops.ticketUpdate(me, { id: 'T-1', title: 'Build the thing', related: ['T-2', 'junk'] })
  t = tickets.get('T-1')
  assert.deepEqual([t.title, t.related, t.worker], ['Build the thing', ['T-2'], herdrId])
  assert.equal(ops.ticketList(me, { query: 'thing' }).tickets.map(one => one.id).join(), 'T-1')
  assert.deepEqual(ops.ticketList(me, { status: '卡住' }).tickets.map(one => one.id), ['T-1'])
})

test('closing a worker whose ticket is 待確認 makes it 完成; otherwise the ticket stays as it is, free for the next worker', async () => {
  const { herdrId, jobId } = await crossWorker()
  ops.sendTake(me)
  await ops.turnEnd(nine, answered('Built: 3 files changed.', { prompt_at: Date.now() }))
  assert.match(tickets.get('T-1').log.at(-1).text, /^回報：Built: 3 files changed\.$/)
  assert.match(readFileSync(join(dir, 'work', 'tickets', 'T-1.log.jsonl'), 'utf8'), /"type":"answer".*Built: 3 files changed/)
  ops.ticketUpdate(nine, { status: '待確認', progress: 'all built and tested' })
  await ops.stop(me, { target: herdrId })
  const t = tickets.get('T-1')
  assert.deepEqual([t.status, t.worker], ['完成', ''])
  assert.match(t.log.at(-1).text, /待確認 → 完成/)
  assert.equal(new Store('wA').getJob(jobId).status, 'completed')
})

test('a message sent as the worker\'s turn ends is kept: that answer goes to the sender as a report along the way and the job stays open for the message', async () => {
  const { herdrId, jobId } = await crossWorker()
  const first = ops.sendTake(me).items[0]
  ops.sendDone(me, { job_id: jobId, send_id: first.send_id, delivered: true })
  const at = Date.now()
  await ops.message(me, { to: herdrId, text: 'also write the wiki' })
  const ended = await ops.turnEnd(nine, answered('Built: 3 files changed.', { prompt_at: at }))
  assert.equal(ended.superseded, true)
  assert.ok(ended.notice, 'the answer reaches the sender')
  let job = new Store('wA').getJob(jobId)
  assert.equal(job.status, 'pending', 'still open, the new message waiting to be sent')
  assert.equal(bare(job.outbox.text), 'also write the wiki')
  assert.deepEqual(job.messages.map(one => [one.from, one.text]), [['sender', 'also write the wiki'], ['worker', 'Built: 3 files changed.']])
  assert.match(tickets.get('T-1').log.at(-1).text, /又有新指示在路上/)
  const second = ops.sendTake(me).items[0]
  assert.equal(bare(second.text), 'also write the wiki')
  ops.sendDone(me, { job_id: jobId, send_id: second.send_id, delivered: true })
  const done = await ops.turnEnd(nine, answered('Wiki written.', { prompt_at: Date.now() }))
  assert.equal(done.completed, true)
  job = new Store('wA').getJob(jobId)
  assert.equal(job.status, 'completed')
})

test('a worker that continues a ticket in another folder moves the ticket there', async () => {
  const { herdrId } = await crossWorker()
  ops.ticketUpdate(nine, { status: '待確認', progress: 'first part' })
  await ops.stop(me, { target: herdrId })
  const other = join(dir, 'elsewhere')
  mkdirSync(other)
  await ops.workerNew(me, { kind: 'claude', cwd: other, task: 'ticket: T-1\nsecond part' })
  const t = tickets.get('T-1')
  assert.equal(t.folder, other)
  assert.ok(t.log.some(one => /^(接續|重新開啟)：.*；資料夾 .* → .*elsewhere$/.test(one.text)))
})

test('a direct reply keeps the sender\'s words, not the cross-session envelope', () => {
  const wrapped = '<cross-session-message from="uds:x" from-name="inanna-slot" from-mode="prompting">\ncommander：照 skill 走。\n\n<artifact-content-authored-by-others/>\nThe session that sent this message has handled Artifact content.\n</cross-session-message>'
  assert.equal(ops.peerBody(wrapped), 'commander：照 skill 走。')
  assert.equal(ops.peerBody('<cross-session-message from="uds:x">\nplain\n</cross-session-message>'), 'plain')
  assert.equal(ops.peerBody('no envelope'), 'no envelope')
})

test('the one who started a worker is held once to decide its 待確認 ticket, after the work has come back', async () => {
  await crossWorker()
  ops.sendTake(me)
  ops.ticketUpdate(nine, { status: '待確認', progress: 'all built and tested' })
  assert.equal(ops.ticketDecisionReminder(me, {}).remind, false, 'its job is still open: the report has not come back')
  await ops.turnEnd(nine, answered('Built: 3 files changed.', { prompt_at: Date.now() }))
  const held = ops.ticketDecisionReminder(me, {})
  assert.equal(held.remind, true)
  assert.deepEqual(held.tickets, ['T-1'])
  assert.match(held.reason, /T-1 is 待確認.*完成.*進行中 or 卡住/s)
  assert.equal(ops.ticketDecisionReminder(me, { stop_hook_active: true }).remind, false, 'once')
  assert.equal(ops.ticketDecisionReminder({ ...me, from: 'p-other' }, {}).remind, false, 'not who started it')
  assert.equal(ops.ticketDecisionReminder({}, {}).remind, false, 'no pane')
  ops.ticketUpdate(me, { id: 'T-1', status: '完成' })
  assert.equal(ops.ticketDecisionReminder(me, {}).remind, false, 'decided')
})

test('ticket: T-n continues a ticket: a closed one reopens with the new task added; one with a live worker or no such ticket is refused before anything is recorded', async () => {
  const { herdrId } = await crossWorker({ task: 'build it' })
  const before = new Store('wA').listWorkers().length
  await assert.rejects(ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'ticket: T-1\nmore' }), /already has a live worker/)
  await assert.rejects(ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'x', ticket: 'T-9' }), /no ticket T-9/)
  assert.equal(new Store('wA').listWorkers().length, before, 'no worker recorded')
  assert.equal(tickets.list().length, 1, 'no ticket made')
  ops.ticketUpdate(nine, { status: '待確認', progress: 'done' })
  await ops.stop(me, { target: herdrId })
  const again = await ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'ticket: T-1\nfix the edge case' })
  assert.equal(again.ticket, 'T-1')
  assert.equal(again.job.body, 'fix the edge case', 'the ticket line is not part of the task')
  const t = tickets.get('T-1')
  assert.deepEqual([t.status, t.worker], ['進行中', again.worker.herdr_id])
  assert.match(t.task, /^build it\n\n（\d{4}-\d\d-\d\d \d\d:\d\d 重新開啟）\nfix the edge case$/)
})

test('a ticket whose worker died without TaskStop (its pane is gone) can be continued', async () => {
  await crossWorker()
  arrange({ agents: AGENTS })
  const again = await ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'x', ticket: 't-1' })
  assert.equal(again.ticket, 'T-1')
  assert.deepEqual(tickets.get('T-1').log.map(one => one.text.split('：')[0]), ['開單', '派工（' + new Store('wA').listJobs().at(-1).job_id + '）', '接續', '派工（' + again.job.job_id + '）'])
})

test('a Codex worker works on a ticket too: its typed line stays one line, the guide is in the task file, its job-complete is the report', async () => {
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const codex = await ops.workerNew(me, { kind: 'codex', cwd: dir, task: 'review it', description: 'review' })
  assert.deepEqual([codex.ticket, codex.worker.ticket], ['T-1', 'T-1'])
  arrange({ agents: [...AGENTS, { ...NINE, agent: 'codex' }], nextPane: 'wA:p9', spawnAgent: 'codex' })
  await ops.workerStart(me, { herdr_id: codex.worker.herdr_id })
  const typed = prompts('wA:p9').at(-1)[3]
  assert.match(typed, /^\[T-1\] \[herdr-job /)
  assert.equal(typed.includes('\n'), false, 'one line')
  const sent = new Store('wA').getJob(codex.job.job_id)
  assert.match(readFileSync(sent.task_path, 'utf8'), /## Ticket\n\nThis work is ticket T-1\. Keep it current with the ticket_update tool \(MCP server herdr_bridge\)/)
  await ops.jobComplete(nine, { job_id: sent.job_id, summary: 'two findings', result: 'FULL: two findings' })
  assert.equal(tickets.get('T-1').log.at(-1).text, '回報：two findings')
  ops.ticketUpdate(nine, { progress: 'reviewed', status: '待確認' })
  assert.equal(tickets.get('T-1').status, '待確認', 'its MCP server finds its ticket by its pane')
})

test('a launcher\'s worker names its launcher and parameter values as the role', async () => {
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  registry({ pool: POOL })
  const pooled = await ops.workerNew(me, { cwd: dir, task: 'build it', launcher: 'pool', params: { profile: 'web' }, description: 'Web build' })
  const t = tickets.get(pooled.ticket)
  assert.deepEqual([t.role, t.title], ['pool/web', 'Web build'])
})

test('a new instruction brings a 待確認 or 卡住 ticket back to 進行中, so closing the worker then does not mark unfinished work 完成', async () => {
  const { herdrId } = await crossWorker()
  ops.sendTake(me)
  await ops.turnEnd(nine, answered('done', { prompt_at: Date.now() }))
  ops.ticketUpdate(nine, { status: '待確認', progress: 'all done' })
  const more = await ops.message(me, { to: herdrId, text: 'also handle the empty case', from_session: 'session-boss' })
  assert.equal(more.job.outbox.text, '[T-1] (T-1 is 進行中 again: set 待確認 with progress when this is done too) also handle the empty case')
  let t = tickets.get('T-1')
  assert.equal(t.status, '進行中')
  assert.match(t.log.at(-1).text, /^指示（job-[^）]+）：also handle the empty case；待確認 → 進行中$/)
  ops.ticketUpdate(nine, { status: '卡住', reason: '等使用者', progress: 'asked' })
  ops.peerMessage(nine, { text: 'use null', received_at: Date.now() })
  t = tickets.get('T-1')
  assert.deepEqual([t.status, t.reason], ['進行中', ''])
  assert.equal(t.log.at(-1).text, '訊息（直接回覆）：use null；卡住 → 進行中')
  await ops.stop(me, { target: herdrId })
  assert.equal(tickets.get('T-1').status, '進行中')
})

test('a ticket shows what its worker is doing now, from its jobs: working, waiting on background work, waiting for instructions, or no worker', async () => {
  const { herdrId } = await crossWorker()
  assert.equal(ops.ticketGet(me, { id: 'T-1' }).activity, '工作中')
  ops.sendTake(me)
  await ops.turnEnd(nine, answered('waiting', { prompt_at: Date.now(), background: ['Monitor: build'] }))
  assert.equal(ops.ticketGet(me, { id: 'T-1' }).activity, '等背景工作')
  await ops.turnEnd(nine, answered('done', { prompt_at: Date.now() }))
  assert.equal(ops.ticketList(me).tickets[0].activity, '等指示')
  await ops.stop(me, { target: herdrId })
  assert.equal(ops.ticketGet(me, { id: 'T-1' }).activity, '沒有 worker')
})

/** A transcript whose turn (prompt p2) began `minutes` ago. */
function transcript(minutes) {
  const path = join(dir, 'transcript.jsonl')
  const at = Date.now() - minutes * 60000
  const rows = [
    { type: 'user', promptId: 'p1', origin: { kind: 'human' }, timestamp: new Date(at - 3600000).toISOString(), message: { content: 'old' } },
    { type: 'user', promptId: 'p2', origin: { kind: 'peer' }, timestamp: new Date(at).toISOString(), message: { content: 'build it' } },
    { type: 'assistant', promptId: 'p2', timestamp: new Date(at + 1000).toISOString(), message: { content: [] } },
  ]
  writeFileSync(path, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`)
  return path
}

test('the Stop hook holds a worker once when its turn ran 5 minutes without writing its ticket\'s progress', async () => {
  await crossWorker({ session: 'session-w' })
  const input = minutes => ({ session_id: 'session-w', transcript_path: transcript(minutes), prompt_id: 'p2', stop_hook_active: false })
  assert.equal(ops.ticketReminder({}, input(2)).remind, false, 'a short turn')
  const held = ops.ticketReminder({}, input(7))
  assert.equal(held.remind, true)
  assert.match(held.reason, /^\[T-1\] Before this turn ends: it has run 7 minutes .*full report again/)
  assert.equal(ops.ticketReminder({}, { ...input(7), stop_hook_active: true }).remind, false, 'once')
  assert.equal(ops.ticketReminder({}, { ...input(7), session_id: 'someone-else' }).remind, false, 'not a worker')
  ops.ticketUpdate(nine, { decision: 'not progress' })
  assert.equal(ops.ticketReminder({}, input(7)).remind, true, 'only progress counts')
  ops.ticketUpdate(nine, { progress: 'built' })
  assert.equal(ops.ticketReminder({}, input(7)).remind, false, 'progress written this turn')
  process.env.AGENT_TICKET_REMIND_MINUTES = '10'
  try {
    assert.equal(ops.ticketReminder({}, input(8)).remind, false)
  } finally {
    delete process.env.AGENT_TICKET_REMIND_MINUTES
  }
  assert.equal(ops.turnStartedAt(join(dir, 'nope.jsonl'), 'p2'), null)
})

test('the Stop hook script prints a block only for such a worker, and nothing on bad input', async () => {
  await crossWorker({ session: 'session-w' })
  const run = (input, env) => new Promise(done => {
    const child = spawn(process.execPath, [join(here, '..', 'stop-hook.mjs')], { env: { ...process.env, ...env } })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.on('close', code => done({ code, out }))
    child.stdin.end(input)
  })
  const input = JSON.stringify({ session_id: 'session-w', transcript_path: transcript(9), prompt_id: 'p2', stop_hook_active: false })
  const held = await run(input, { HERDR_COMMANDER_ROLE: 'worker' })
  assert.equal(held.code, 0)
  assert.equal(JSON.parse(held.out).decision, 'block')
  assert.deepEqual(await run(input, { HERDR_COMMANDER_ROLE: '' }), { code: 0, out: '' }, 'not a worker pane')
  assert.deepEqual(await run('{ not json', { HERDR_COMMANDER_ROLE: 'worker' }), { code: 0, out: '' })
  // The one who started it: held once its 待確認 work has come back.
  const mine = { HERDR_COMMANDER_ROLE: '', HERDR_PANE_ID: me.from }
  const stop = JSON.stringify({ stop_hook_active: false })
  assert.deepEqual(await run(stop, mine), { code: 0, out: '' }, 'nothing to decide yet')
  ops.sendTake(me)
  ops.ticketUpdate(nine, { status: '待確認', progress: 'done' })
  await ops.turnEnd(nine, answered('Done.', { prompt_at: Date.now() }))
  const decide = await run(stop, mine)
  assert.equal(JSON.parse(decide.out).decision, 'block')
  assert.match(JSON.parse(decide.out).reason, /T-1 is 待確認/)
  assert.deepEqual(await run(stop, { ...mine, HERDR_PANE_ID: 'wA:p9' }), { code: 0, out: '' }, 'another pane')
})

test('consolidation takes each role\'s new lessons, and a closed ticket\'s decisions, once; done marks them and commits the work folder', () => {
  const a = tickets.create({ title: 'a', role: 'pool/web', task: 'a' }).id
  const b = tickets.create({ title: 'b', role: 'pool/web', task: 'b' }).id
  tickets.create({ title: 'c', role: 'pool/other', task: 'c' })
  // Written before this minute: one written in the minute a batch begins comes once more in the next (never lost).
  const early = { at: '2026-01-01 09:00' }
  tickets.change(a, one => ({ ...one, lessons: [{ ...early, text: 'migrate before e2e' }], decisions: [{ ...early, text: 'button at the bottom' }] }))
  tickets.change(b, one => ({ ...one, decisions: [{ ...early, text: 'open decision only' }] }))
  assert.throws(() => ops.ticketConsolidateBegin(me, {}), /role is required/)
  const first = ops.ticketConsolidateBegin(me, { role: 'pool/web' })
  assert.deepEqual(first.tickets.map(one => [one.id, one.lessons.map(x => x.text), one.decisions.map(x => x.text)]), [[a, ['migrate before e2e'], []]], 'decisions wait for the ticket to close; b has nothing yet')
  assert.match(first.report, /consolidation[\\/]\d{4}-\d\d-\d\d-pool-web\.md$/)
  const done = ops.ticketConsolidateDone(me, { batch: first.batch, notes: { [a]: '_global/e2e.md' } })
  assert.deepEqual(done.tickets, [a])
  assert.match(tickets.get(a).log.at(-1).text, /^已整理（批次 .+）：_global\/e2e\.md$/)
  assert.equal(tickets.get(a).consolidated, first.begun)
  assert.equal(ops.ticketConsolidateDone(me, { batch: first.batch }).already, true)
  if (done.commit.committed || !/not found|ENOENT/.test(String(done.commit.error))) {
    assert.equal(done.commit.committed, true, JSON.stringify(done.commit))
    assert.equal(existsSync(join(dir, 'work', '.git')), true)
    assert.match(readFileSync(join(dir, 'work', '.gitignore'), 'utf8'), /ticket\.mjs/)
  }
  // Nothing new: no batch. Closed: its decisions come, once.
  assert.equal(ops.ticketConsolidateBegin(me, { role: 'pool/web' }).batch, null)
  ops.ticketUpdate(me, { id: b, status: '放棄' })
  const second = ops.ticketConsolidateBegin(me, { role: 'pool/web' })
  assert.deepEqual(second.tickets.map(one => [one.id, one.decisions.map(x => x.text)]), [[b, ['open decision only']]])
  ops.ticketConsolidateDone(me, { batch: second.batch })
  assert.equal(ops.ticketConsolidateBegin(me, { role: 'pool/web' }).batch, null)
  assert.throws(() => ops.ticketConsolidateDone(me, { batch: '../x' }), /not a batch id/)
})

test('records read again only when they change: a write by another process is seen, and a reader gets its own copy', () => {
  const store = new Store('wA')
  store.putJob({ job_id: 'job-x', from: 'wA:p1', status: 'sent', created_at: '2026-12-15T00:00:00Z', messages: [] })
  const first = store.getJob('job-x')
  first.status = 'mangled'
  assert.equal(store.getJob('job-x').status, 'sent', 'a copy, not the kept record')
  assert.equal(store.listJobs().length, 1)
  // Another process rewrites the file (a different size), and adds one.
  writeFileSync(store.jobPath('job-x'), JSON.stringify({ job_id: 'job-x', from: 'wA:p1', status: 'completed', created_at: '2026-12-15T00:00:00Z', messages: [] }))
  writeFileSync(store.jobPath('job-y'), JSON.stringify({ job_id: 'job-y', from: 'wA:p1', status: 'queued', created_at: '2026-12-15T00:00:01Z', messages: [] }))
  assert.equal(store.getJob('job-x').status, 'completed')
  assert.deepEqual(store.listJobs().map(job => job.job_id).sort(), ['job-x', 'job-y'])
})

test('archiveOld moves ended old jobs of gone workers, and workers nothing names, out of the scanned folders; by id they are still found', () => {
  const store = new Store('wA')
  const long = '2026-11-01T00:00:00Z'
  writeFileSync(store.workerPath('herdr-agent-wA-gone01'), JSON.stringify({ herdr_id: 'herdr-agent-wA-gone01', status: 'stopped', pane_id: 'wA:p7', created_at: long, updated_at: long }))
  writeFileSync(store.workerPath('herdr-agent-wA-live01'), JSON.stringify({ herdr_id: 'herdr-agent-wA-live01', status: 'running', pane_id: 'wA:p8', created_at: long, updated_at: long }))
  writeFileSync(store.workerPath('herdr-agent-wA-gone02'), JSON.stringify({ herdr_id: 'herdr-agent-wA-gone02', status: 'stopped', pane_id: 'wA:p9', created_at: long, updated_at: long }))
  const job = (id, worker, status) => writeFileSync(store.jobPath(id), JSON.stringify({ job_id: id, from: 'wA:p1', worker, status, created_at: long, updated_at: long, messages: [] }))
  job('job-old-done', 'herdr-agent-wA-gone01', 'completed')
  job('job-live-done', 'herdr-agent-wA-live01', 'completed')
  job('job-stuck', 'herdr-agent-wA-gone02', 'sent')
  writeFileSync(store.jobPath('job-new-done'), JSON.stringify({ job_id: 'job-new-done', from: 'wA:p1', worker: 'herdr-agent-wA-gone01', status: 'completed', created_at: new Date().toISOString(), updated_at: new Date().toISOString(), messages: [] }))
  assert.deepEqual(ops.archiveOld({}, { days: 3 }), { jobs: 1, workers: 0 }, 'gone01 still named by a recent job; gone02 by an open one')
  assert.deepEqual(store.listJobs().map(one => one.job_id).sort(), ['job-live-done', 'job-new-done', 'job-stuck'])
  assert.equal(store.getJob('job-old-done').status, 'completed', 'found by id in the archive')
  assert.equal(existsSync(join(store.dir, 'archive', 'jobs', 'job-old-done.json')), true)
  // Once nothing names it, the worker goes too, and is still found by id.
  ops.archiveOld({}, { days: 0 })
  assert.deepEqual(store.listJobs().map(one => one.job_id).sort(), ['job-live-done', 'job-stuck'])
  assert.deepEqual(store.listWorkers().map(one => one.herdr_id).sort(), ['herdr-agent-wA-gone02', 'herdr-agent-wA-live01'])
  assert.equal(store.getWorker('herdr-agent-wA-gone01').status, 'stopped')
})

test('a worker\'s message to another Claude worker is no job: it goes straight to that worker\'s session, both tickets note it, and the owner\'s next message is not held behind it', async () => {
  const { herdrId: nineId, jobId } = await crossWorker()
  const taken = ops.sendTake(me).items[0]
  ops.sendDone(me, { job_id: jobId, send_id: taken.send_id, delivered: true })
  // A second Claude worker of mine, in wA:pB.
  const other = await ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'paint it', from_session: 'session-boss' })
  arrange({ agents: [...AGENTS, NINE, { ...NINE, pane_id: 'wA:pB' }], nextPane: 'wA:pB', spawnAgent: 'claude' })
  await ops.workerStart(me, { herdr_id: other.worker.herdr_id })
  const bee = { from: 'wA:pB', workspace: 'wA', role: 'worker', byUser: false }
  assert.equal(ops.workerSession(bee, { session_id: 'session-b' }).recorded, true)
  const jobsBefore = new Store('wA').listJobs().length
  const routed = await ops.route(bee, { to: nineId, text: 'may I borrow the instance?', from_session: 'session-b' })
  assert.equal(routed.action, 'peer')
  assert.equal(routed.to, nineId)
  assert.equal(routed.session_id, 'session-w')
  assert.match(routed.text, /^\[herdr\] A message from another herdr worker, .+ \(pane wA:pB, ticket T-2\), not from whoever gave you your work/)
  assert.match(routed.text, /may I borrow the instance\?$/)
  assert.equal(new Store('wA').listJobs().length, jobsBefore, 'no job')
  const tickets = await import('../lib/tickets.mjs')
  assert.match(tickets.get('T-2').log.at(-1).text, /^傳給 worker .+（T-1）：may I borrow the instance\?/)
  assert.match(tickets.get('T-1').log.at(-1).text, /^收到 worker .+（pane wA:pB，T-2）的訊息：may I borrow the instance\?/)
  // wA:p9 answers that note in a turn of its own: its open job does not complete on it, but
  // what it said reaches its sender as a report along the way.
  const peerTurn = await ops.turnEnd(nine, answered('sure, it is free', { prompt_at: Date.now(), origins: ['herdr-peer'] }))
  assert.equal(peerTurn.peer, true)
  assert.equal(new Store('wA').getJob(jobId).status, 'sent', 'still open')
  assert.equal(peerTurn.job.events.at(-1).type, 'message')
  assert.equal(peerTurn.notice.session_id, 'session-boss')
  assert.equal(new Store('wA').getJob(jobId).messages.at(-1).text, 'sure, it is free')
  // The owner's next message to wA:p9 joins its own job at once, behind nothing.
  const next = await ops.message(me, { to: nineId, text: 'and test it', from_session: 'session-boss' })
  assert.equal(next.action, 'appended')
  assert.equal(next.job.job_id, jobId)
  assert.equal(next.job.status, 'pending')
  // A worker that has not reported its session yet: nothing to send to, still no job.
  const unseen = await ops.workerNew(me, { kind: 'claude', cwd: dir, task: 'x', from_session: 'session-boss' })
  const early = await ops.route(bee, { to: unseen.worker.herdr_id, text: 'hi' })
  assert.deepEqual([early.action, early.session_id], ['peer', null])
  assert.equal(tickets.get('T-3')?.log.some(one => /^收到 worker/.test(one.text)) ?? false, false, 'no note when nothing could be sent')
  // The owner itself is not a worker: its messages stay jobs.
  assert.equal((await ops.route(me, { to: nineId, text: 'more' })).action, 'message')
  // With its job done, a turn a note started is that job's later answer (it may be the work going on).
  const taken2 = ops.sendTake(me).items[0]
  ops.sendDone(me, { job_id: jobId, send_id: taken2.send_id, delivered: true })
  assert.equal((await ops.turnEnd(nine, answered('built', { prompt_at: Date.now() }))).job.status, 'completed')
  const late = await ops.turnEnd(nine, answered('verified on the instance', { started_at: Date.now() + 1000, origins: ['herdr-peer'] }))
  assert.deepEqual([late.completed, late.late], [true, true])
})

test('a first send its sender never takes gives up after a while, so the worker\'s queue moves on', async () => {
  const { herdrId, jobId } = await crossWorker()
  const store = new Store('wA')
  assert.equal(store.getJob(jobId).status, 'pending', 'my mod has not taken it')
  const them = { from: 'wA:p3', workspace: 'wA', role: 'plain', byUser: false }
  const theirs = await ops.message(them, { to: herdrId, text: 'look at this', from_session: 'session-3' })
  assert.equal(theirs.job.status, 'queued')
  // Not yet stale: still behind.
  assert.equal((await ops.message(them, { to: herdrId, text: 'and this' })).job.status, 'queued')
  // Ten minutes and more without my mod taking it.
  const mine = store.getJob(jobId)
  store.putJob({ ...mine, outbox: { ...mine.outbox, at: new Date(Date.now() - 601000).toISOString() } })
  const moved = await ops.message(them, { to: herdrId, text: 'still there?' })
  assert.equal(moved.job.job_id, theirs.job.job_id)
  assert.equal(moved.job.status, 'pending', 'their job goes next')
  const gaveUp = store.getJob(jobId)
  assert.equal(gaveUp.status, 'failed')
  assert.equal(gaveUp.events.at(-1).type, 'undeliverable')
  assert.match(gaveUp.events.at(-1).note, /waited over 10 min for the session that sent it \(pane wA:p1\)/)
  assert.equal(ops.sendTake(me).items.length, 0, 'nothing of mine to send any more')
})

// Grok Build workers ---------------------------------------------------------------

const { grokTurn } = await import('../lib/grok.mjs')
const STOP_HOOK = fileURLToPath(new URL('../stop-hook.mjs', import.meta.url))

/** Runs the plugin's Stop hook as Grok would, in the worker's pane. */
function grokStop(input, env = {}) {
  return new Promise((done, failed) => {
    const child = spawn(process.execPath, [STOP_HOOK], { env: { ...process.env, HERDR_COMMANDER_ROLE: 'worker', HERDR_COMMANDER_KIND: 'grok', HERDR_PANE_ID: 'wA:p9', ...env }, stdio: ['pipe', 'pipe', 'inherit'] })
    let out = ''
    child.stdout.on('data', chunk => { out += chunk })
    child.on('error', failed)
    child.on('exit', () => done(out))
    child.stdin.end(JSON.stringify(input))
  })
}

async function grokWorker(task = 'review it') {
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const grok = await ops.workerNew(me, { kind: 'grok', cwd: dir, task, from_session: 'session-boss', permission_mode: 'acceptEdits' })
  arrange({ agents: [...AGENTS, { ...NINE, agent: 'grok' }], nextPane: 'wA:p9', spawnAgent: 'grok' })
  await ops.workerStart(me, { herdr_id: grok.worker.herdr_id })
  return grok
}

test('a Grok worker starts as plain grok in the sender\'s permission mode, marked for its Stop hook, and gets its work typed with how to answer', async () => {
  const grok = await grokWorker()
  const split = calls().find(args => args[0] === 'pane' && args[1] === 'split')
  assert.ok(split.includes('HERDR_COMMANDER_KIND=grok'))
  assert.ok(split.includes('HERDR_COMMANDER_ROLE=worker'))
  const run = calls().find(args => args[0] === 'pane' && args[1] === 'run')
  assert.equal(run[3], "& 'grok' '--permission-mode' 'acceptEdits'")
  const job = new Store('wA').getJob(grok.job.job_id)
  assert.equal(job.status, 'sent', 'typed: Grok gets no cross-session messages')
  const typed = prompts('wA:p9')[0][3]
  assert.match(typed, /\[herdr-job /)
  assert.match(typed, /write the result in your reply and end your turn/)
  assert.doesNotMatch(typed, /herdr_job_complete/)
  const file = readFileSync(job.task_path, 'utf8')
  assert.match(file, /The bridge records your replies in it: you do not update it yourself\./)
  assert.doesNotMatch(file, /SendMessage/)
})

test('a Grok worker\'s final reply, by the plugin\'s Stop hook, completes its job; a turn with background work in flight only pauses it', async () => {
  const grok = await grokWorker()
  const paused = await ops.turnEnd(nine, grokTurn({ last_assistant_message: 'started the server', backgroundTasks: [{ id: 'b1', type: 'shell', status: 'running', command: 'npm run dev' }] }))
  assert.equal(paused.waiting, true)
  assert.deepEqual(new Store('wA').getJob(grok.job.job_id).events.at(-1).background, ['shell: npm run dev'])
  const printed = await grokStop({ hook_event_name: 'Stop', hookEventName: 'stop', session_id: 'g-1', last_assistant_message: 'FULL: two findings', backgroundTasks: [] })
  assert.equal(printed, '', 'the hook never holds Grok\'s turn')
  const done = new Store('wA').getJob(grok.job.job_id)
  assert.deepEqual([done.status, done.completed_via], ['completed', 'answer'])
  assert.equal(done.events.at(-1).relay, undefined, 'its sender\'s own notices tell it, not a cross-session message')
  assert.equal(done.messages.at(-1).text, 'FULL: two findings')
})

// pi workers ----------------------------------------------------------------------

/** Runs the Stop hook as the pi extension (pi/herdr-worker.ts) does at a run's end. */
function piStop(input, env = {}) {
  return grokStop(input, { HERDR_COMMANDER_KIND: 'pi', ...env })
}

async function piWorker(task = 'review it') {
  new Store('wA').setLease({ pane_id: 'wA:p1', kind: 'claude' })
  const worker = await ops.workerNew(me, { kind: 'pi', cwd: dir, task, from_session: 'session-boss', permission_mode: 'acceptEdits' })
  arrange({ agents: [...AGENTS, { ...NINE, agent: 'pi' }], nextPane: 'wA:p9', spawnAgent: 'pi' })
  await ops.workerStart(me, { herdr_id: worker.worker.herdr_id })
  return worker
}

test('a pi worker without its extension running (no inbox) gets its work typed with how to answer', async () => {
  const worker = await piWorker()
  const split = calls().find(args => args[0] === 'pane' && args[1] === 'split')
  assert.ok(split.includes('HERDR_COMMANDER_KIND=pi'))
  const run = calls().find(args => args[0] === 'pane' && args[1] === 'run')
  const [, extension, prompt] = run[3].match(/^& 'pi' '-e' '(.+[\\/]pi[\\/]herdr-worker\.ts)' '--append-system-prompt' '(.+[\\/]pi[\\/]worker-prompt\.md)'$/)
  assert.ok(existsSync(extension) && existsSync(prompt), 'the extension and prompt it names are there')
  assert.ok(split.some(one => one.startsWith('HERDR_PI_INBOX=')))
  const job = new Store('wA').getJob(worker.job.job_id)
  assert.equal(job.status, 'sent')
  const typed = prompts('wA:p9')[0][3]
  assert.match(typed, /write the result in your reply and end your turn/)
  assert.doesNotMatch(typed, /herdr_job_complete/)
  assert.match(readFileSync(job.task_path, 'utf8'), /The bridge records your replies in it: you do not update it yourself\./)
})

test('a pi worker\'s run end, by its extension, completes its job; a cancelled or failed run says it stopped without an answer', async () => {
  const worker = await piWorker()
  await piStop({ kind: 'pi', reason: 'aborted', aborted: true, answer: '' })
  let job = new Store('wA').getJob(worker.job.job_id)
  assert.equal(job.status, 'sent')
  assert.deepEqual([job.events.at(-1).type, job.events.at(-1).reason], ['stopped_without_answer', 'aborted'])
  const printed = await piStop({ kind: 'pi', reason: 'answer', aborted: false, answer: 'FULL: no findings' })
  assert.equal(printed, '')
  job = new Store('wA').getJob(worker.job.job_id)
  assert.deepEqual([job.status, job.completed_via], ['completed', 'answer'])
  assert.equal(job.messages.at(-1).text, 'FULL: no findings')
})

/** Stands in for the pi extension: takes each message from the pane's inbox, as pi would. */
function piTaker(pane = 'wA:p9') {
  const inbox = ops.piInbox(pane)
  mkdirSync(inbox, { recursive: true })
  const taken = []
  const timer = setInterval(() => {
    for (const name of readdirSync(inbox).filter(one => one.endsWith('.json')).sort()) {
      taken.push(JSON.parse(readFileSync(join(inbox, name), 'utf8')).text)
      unlinkSync(join(inbox, name))
    }
  }, 20)
  return { taken, stop: () => clearInterval(timer) }
}

test('a pi worker gets its task and later messages through its extension\'s inbox, as the message itself: nothing typed, no job line', async () => {
  const taker = piTaker()
  try {
    const worker = await piWorker('review the diff')
    assert.deepEqual(taker.taken, ['review the diff'])
    assert.equal(prompts('wA:p9').length, 0, 'nothing typed into the pane')
    assert.equal(new Store('wA').getJob(worker.job.job_id).status, 'sent')
    assert.ok(!ops.piInbox('wA:p9').includes(join(runtimeRoot(), 'wA')), 'not in a workspace folder')
    assert.ok(!readdirSync(runtimeRoot()).filter(one => /^[A-Za-z0-9_-]+$/.test(one)).includes('.pi-inbox'))
    await ops.route(me, { to: worker.worker.herdr_id, text: 'also check the tests' })
    assert.deepEqual(taker.taken, ['review the diff', 'also check the tests'])
  } finally {
    taker.stop()
  }
})

test('a pi worker that does not take its message in time: the job is marked stuck, never resent', async () => {
  process.env.HERDR_BRIDGE_PI_ACK_MS = '150'
  try {
    mkdirSync(ops.piInbox('wA:p9'), { recursive: true })
    const worker = await piWorker()
    const job = new Store('wA').getJob(worker.job.job_id)
    assert.equal(job.status, 'delivery_unknown')
    assert.equal(job.error, ops.PI_STUCK_NOTE)
    assert.equal(readdirSync(ops.piInbox('wA:p9')).length, 0, 'withdrawn: it cannot reach another pi later')
    await ops.stop(me, { target: worker.worker.herdr_id })
    assert.equal(existsSync(ops.piInbox('wA:p9')), false, 'the inbox goes with its pane')
  } finally {
    delete process.env.HERDR_BRIDGE_PI_ACK_MS
  }
})

test('a pi run that left background agents running pauses its job; the run their result starts completes it', async () => {
  const worker = await piWorker()
  await piStop({ kind: 'pi', reason: 'answer', answer: 'started an Explore agent', background: ['Explore: find the callers'], origins: ['herdr'], started_at: Date.now() })
  let job = new Store('wA').getJob(worker.job.job_id)
  assert.equal(job.events.at(-1).type, 'waiting_background')
  assert.deepEqual(job.events.at(-1).background, ['Explore: find the callers'])
  await piStop({ kind: 'pi', reason: 'answer', answer: 'FULL: 3 callers', background: [], origins: ['task-notification'], started_at: Date.now() })
  job = new Store('wA').getJob(worker.job.job_id)
  assert.deepEqual([job.status, job.messages.at(-1).text], ['completed', 'FULL: 3 callers'])
})

test('the pi extension reports shell jobs pi-background still runs, by the main session\'s own count', async () => {
  const worker = await piWorker()
  const COUNT = Symbol.for('pi-background.running')
  const saved = { ...process.env }
  const handlers = {}
  const pi = { on: (name, fn) => { handlers[name] = fn }, events: { on() {} }, sendUserMessage() {} }
  const ctx = { mode: 'tui', isIdle: () => true, sessionManager: { getBranch: () => branch } }
  const branch = []
  let running = 1
  const run = async (text, messageType) => {
    handlers.before_agent_start({ messageType })
    handlers.agent_start({}, ctx)
    branch.push({ type: 'message', message: { role: 'assistant', content: text, stopReason: 'stop' } })
    handlers.agent_settled({}, ctx)
    for (let i = 0; i < 100; i += 1) {
      const job = new Store('wA').getJob(worker.job.job_id)
      if (job.messages?.at(-1)?.text === text && job.events.at(-1).type !== 'message') return job
      await new Promise(done => setTimeout(done, 50))
    }
    throw new Error('no report: ' + text)
  }
  try {
    Object.assign(process.env, { HERDR_COMMANDER_ROLE: 'worker', HERDR_COMMANDER_KIND: 'pi', HERDR_PANE_ID: 'wA:p9' })
    delete process.env.HC_TERMINAL_ID
    delete process.env.HERDR_PI_INBOX
    globalThis[COUNT] = () => running
    const { default: extension } = await import('../../pi/herdr-worker.ts')
    extension(pi)
    await handlers.session_start({ reason: 'startup' }, ctx)
    globalThis[COUNT] = () => 0 // a subagent's copy of pi-background loads
    let job = await run('started the tests')
    assert.equal(job.status, 'sent')
    assert.deepEqual([job.events.at(-1).type, job.events.at(-1).background], ['waiting_background', ['background shell jobs: 1']])
    running = 0
    job = await run('FULL: all passed', 'custom')
    assert.equal(job.status, 'completed')
  } finally {
    handlers.session_shutdown?.({ reason: 'new' })
    delete globalThis[COUNT]
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
})

test('pi gets longer to start than the others, and HERDR_BRIDGE_START_MS sets it for all', () => {
  const saved = process.env.HERDR_BRIDGE_START_MS
  assert.equal(ops.startWaitMs('pi'), Number(saved))
  delete process.env.HERDR_BRIDGE_START_MS
  try {
    assert.deepEqual(['pi', 'claude', 'codex', 'grok'].map(ops.startWaitMs), [240000, 90000, 90000, 90000])
  } finally {
    process.env.HERDR_BRIDGE_START_MS = saved
  }
})

test('a pi run that failed is reported with its error', async () => {
  const worker = await piWorker()
  await piStop({ kind: 'pi', reason: 'error: 429 rate limited', aborted: false, answer: '' })
  const job = new Store('wA').getJob(worker.job.job_id)
  assert.deepEqual([job.events.at(-1).type, job.events.at(-1).reason], ['stopped_without_answer', 'error: 429 rate limited'])
})

test('the Stop hook leaves a Claude worker\'s turn to its mod, and does nothing outside a worker', async () => {
  const grok = await grokWorker()
  await grokStop({ last_assistant_message: 'not from grok' }, { HERDR_COMMANDER_KIND: '' })
  assert.equal(new Store('wA').getJob(grok.job.job_id).status, 'sent')
  await grokStop({ last_assistant_message: 'not a worker' }, { HERDR_COMMANDER_ROLE: '' })
  assert.equal(new Store('wA').getJob(grok.job.job_id).status, 'sent')
})
