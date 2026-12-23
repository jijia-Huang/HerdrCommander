// node --test test/hc.test.mjs  (the herdr app backend against a fake core on
// its own named pipe, never the real herdr app)
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, beforeEach, test } from 'node:test'

const SPACE = 'spAAA'
const TAB = 'tbAAA'

/** The fake core's terminals and every call it got. */
let terminals
let calls
let nextAddress
/** A Codex that ignores every Enter (something on its screen holds it). */
let codexIgnoresEnter

function term(address, fields = {}) {
  return { address, state: 'live', name: null, cwd: 'D:\\x', labels: { 'herdr.space': SPACE, 'herdr.tab': TAB, where: 'X / 1' }, status: null, foreground: { name: 'powershell.exe', cwd: 'D:\\x' }, title: '', ...fields }
}

function reset() {
  codexIgnoresEnter = false
  calls = []
  nextAddress = 10
  terminals = [
    term('t1', { status: { app: 'claude-code', state: 'working', title: 'me' } }),
    term('t2', { status: { app: 'claude-code', state: 'idle', title: 'other' }, labels: { 'herdr.space': 'spBBB', 'herdr.tab': 'tbBBB' } }),
    term('t3'),
    term('t4', { state: 'finished', status: { app: 'claude-code', state: 'done' } }),
    term('t5', { labels: {}, status: { app: 'claude-code', state: 'idle' } }),
  ]
}

const pipe = `\\\\.\\pipe\\herdr-commander-test-${process.pid}-${Date.now()}`

function answer(method, params) {
  const find = id => terminals.find(one => one.address === id || one.name === id)
  switch (method) {
    case 'terminal.list':
      return { terminals: terminals.filter(one => params.all || one.state === 'live'), hidden_finished: 0, machines: [] }
    case 'terminal.get': {
      const found = find(params.terminal)
      if (!found) throw { code: -32000, message: `no terminal ${params.terminal}`, data: { kind: 'not_found' } }
      return found
    }
    case 'terminal.run': {
      const address = `t${(nextAddress++).toString(36)}`
      const line = String(params.argv?.at(-1) ?? '')
      const app = line.includes('codex-launch') ? 'codex' : line.startsWith("& 'grok'") ? 'grok' : line.startsWith("& 'pi'") ? 'pi' : 'claude-code'
      terminals.push(term(address, { labels: params.labels ?? {}, cwd: params.cwd ?? '', status: { app, state: 'idle' } }))
      return { address }
    }
    case 'terminal.send':
      // Codex can take hc's Enter as part of a long paste: it stays idle.
      return { started: find(params.terminal)?.status?.app !== 'codex', status: 'idle', turn: 0 }
    case 'terminal.keys': {
      const found = find(params.terminal)
      if (found?.status?.app === 'codex' && params.keys?.[0] === 'enter' && !codexIgnoresEnter) {
        found.status = { ...found.status, state: 'working' }
      }
      return { status: found?.status?.state ?? null }
    }
    case 'terminal.read':
      return { text: `screen of ${params.terminal}\n`, complete: true, how: 'screen' }
    case 'terminal.kill': {
      const found = find(params.terminal)
      if (found) found.state = 'finished'
      return found
    }
    case 'terminal.rm':
      terminals = terminals.filter(one => one.address !== params.terminal)
      return { removed: params.terminal }
    default:
      return {}
  }
}

const server = net.createServer(socket => {
  let buffer = ''
  socket.setEncoding('utf8')
  socket.on('data', chunk => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline >= 0) {
      const request = JSON.parse(buffer.slice(0, newline))
      buffer = buffer.slice(newline + 1)
      newline = buffer.indexOf('\n')
      calls.push({ method: request.method, params: request.params })
      try {
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result: answer(request.method, request.params) })}\n`)
      } catch (error) {
        socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, error })}\n`)
      }
    }
  })
})

before(async () => {
  await new Promise(done => server.listen(pipe, done))
})

after(() => {
  server.close()
})

beforeEach(() => {
  reset()
  process.env.HERDR_BRIDGE_RUNTIME = join(mkdtempSync(join(tmpdir(), 'herdr-hc-')), 'runtime')
  process.env.AGENT_WORK_DIR = join(process.env.HERDR_BRIDGE_RUNTIME, '..', 'work')
  process.env.HERDR_BRIDGE_HC_SOCKET = pipe
  process.env.HERDR_BRIDGE_BACKEND = 'hc'
  process.env.HERDR_BRIDGE_SETTLE_MS = '1'
  process.env.HERDR_BRIDGE_START_MS = '2000'
  process.env.HC_TERMINAL_ID = 't1'
  delete process.env.HERDR_BRIDGE_HERDR_JS
  delete process.env.HERDR_ENV
  delete process.env.HERDR_COMMANDER_ROLE
  process.env.HERDR_BRIDGE_NUDGE_MS = '1'
})

const ops = await import('../lib/ops.mjs')
const herdr = await import('../lib/herdr.mjs')
const hc = await import('../lib/hc.mjs')
const { Store } = await import('../lib/store.mjs')

const me = { from: 't1', workspace: SPACE, role: 'plain', byUser: false }
const methods = () => calls.map(one => one.method)

test('the backend follows the environment; a forced one or a fake herdr wins', () => {
  const saved = { ...process.env }
  try {
    for (const key of ['HERDR_BRIDGE_BACKEND', 'HERDR_BRIDGE_HERDR_JS', 'HERDR_ENV', 'HC_TERMINAL_ID', 'HC_TERMINAL_SOCKET']) delete process.env[key]
    assert.equal(herdr.backend(), 'herdr')
    process.env.HC_TERMINAL_ID = 't4'
    assert.equal(herdr.backend(), 'hc')
    process.env.HERDR_ENV = '1'
    assert.equal(herdr.backend(), 'herdr', 'herdr itself wins over a leaked HC_*')
    delete process.env.HERDR_ENV
    process.env.HERDR_BRIDGE_HERDR_JS = 'fake.mjs'
    assert.equal(herdr.backend(), 'herdr', 'the tests\' fake herdr wins')
    process.env.HERDR_BRIDGE_BACKEND = 'hc'
    assert.equal(herdr.backend(), 'hc')
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
})

test('agents are the live terminals running an agent, in herdr\'s shape, with the app space as workspace', async () => {
  const agents = await ops.listAgents(me)
  assert.deepEqual(agents.map(one => [one.pane_id, one.kind, one.status, one.workspace_id, one.is_self]), [
    ['t1', 'claude', 'working', SPACE, true],
    ['t2', 'claude', 'idle', 'spBBB', false],
    ['t5', 'claude', 'idle', 'hc', false],
  ])
  assert.equal(agents[0].title, 'me')
})

test('whereami names this terminal and its space', async () => {
  assert.deepEqual(await ops.whereami(), { inside: true, host: 'hc', pane: 't1', workspace: SPACE })
})

test('a name that only looks like a terminal id is no target; a live plain terminal is', async () => {
  await assert.rejects(ops.read(me, { target: 'tester' }), { code: 'no_target' })
  await assert.rejects(ops.read(me, { target: 't4' }), { code: 'no_target' }, 'a finished terminal is gone')
  const read = await ops.read(me, { target: 't3', lines: 15 })
  assert.equal(read.text, 'screen of t3')
  assert.deepEqual(calls.find(one => one.method === 'terminal.read').params, { terminal: 't3' }, 'the screen only: no history read that scrolls a full-screen program')
})

test('a Claude worker opens as one terminal beside the caller: its space and tab, its child, quiet, outliving it', async () => {
  const out = await ops.spawn(me, { kind: 'claude', cwd: 'D:\\work', task: 'list the files' })
  assert.equal(out.started, true)
  const run = calls.find(one => one.method === 'terminal.run').params
  assert.deepEqual(run.argv.slice(0, 4), ['powershell.exe', '-NoLogo', '-NoProfile', '-Command'])
  assert.match(run.argv[4], /^claude\b/)
  assert.equal(run.cwd, 'D:\\work')
  assert.equal(run.env.HERDR_COMMANDER_ROLE, 'worker')
  assert.equal(run.env.HERDR_COMMANDER_PARENT, 't1')
  assert.equal(run.labels['herdr.space'], SPACE)
  assert.equal(run.labels['herdr.tab'], TAB)
  assert.equal(run.labels[hc.NAME_LABEL], out.name)
  assert.equal(run.parent, 't1')
  assert.equal(run.no_notify, true, 'hc must not type its own notes into the commander')
  assert.equal(run.outlive_parent, true)
  const store = new Store(SPACE)
  assert.equal(store.isOwned(out.pane_id), true)
  // The task went in by terminal.send, which presses Enter itself: no extra Enter.
  const send = calls.find(one => one.method === 'terminal.send').params
  assert.equal(send.terminal, out.pane_id)
  assert.equal(methods().includes('terminal.keys'), false)
  assert.equal(out.job.nudged, false)
  // The worker lists under its agent name.
  const agents = await ops.listAgents(me)
  assert.equal(agents.find(one => one.pane_id === out.pane_id).name, out.name)
})

test('a Codex worker opens by codex-launch, which takes its address from the terminal, and gets its task once Codex reports', async () => {
  const out = await ops.spawn(me, { kind: 'codex', cwd: 'D:\\work', task: 'review the diff' })
  assert.equal(out.started, true)
  const run = calls.find(one => one.method === 'terminal.run').params
  const line = run.argv[4]
  assert.match(line, /codex-launch b64:/)
  const payload = JSON.parse(Buffer.from(line.split('b64:')[1], 'base64').toString('utf8'))
  assert.deepEqual(payload, { role: 'worker', workspace: SPACE }, 'no pane: the address is only known once the terminal runs')
  assert.equal(run.env.HERDR_COMMANDER_ROLE, 'worker')
  assert.equal(run.labels['herdr.space'], SPACE)
  assert.equal(new Store(SPACE).isOwned(out.pane_id), true)
  const send = calls.find(one => one.method === 'terminal.send').params
  assert.equal(send.terminal, out.pane_id)
  // Codex did not start working on hc's own Enter, so one more Enter follows; then it works.
  const keys = calls.filter(one => one.method === 'terminal.keys').map(one => one.params)
  assert.deepEqual(keys, [{ terminal: out.pane_id, keys: ['enter'] }])
  assert.equal(out.job.nudged, true)
  assert.equal(out.job.status, 'sent')
  const agents = await ops.listAgents(me)
  assert.equal(agents.find(one => one.pane_id === out.pane_id).kind, 'codex')
})

test('a Codex worker that starts on no Enter is stuck: its job is delivery_unknown with a not_started event, and nothing more is pressed', async () => {
  codexIgnoresEnter = true
  const out = await ops.spawn(me, { kind: 'codex', cwd: 'D:\\work', task: 'review the diff' })
  assert.equal(out.started, true)
  assert.equal(out.job.status, 'delivery_unknown')
  assert.match(out.job.error, /did not start working/)
  assert.deepEqual(out.job.events.map(one => one.type), ['not_started'])
  assert.deepEqual(calls.filter(one => one.method === 'terminal.keys').map(one => one.params.keys), [['enter']], 'one Enter, then it is the sender\'s to look at')
  assert.equal(calls.filter(one => one.method === 'terminal.send').length, 1, 'never typed again')
})

test('a Grok worker opens as plain grok, marked for its Stop hook, gets its task by send, and its final reply (Stop hook, by its terminal address) completes the job', async () => {
  const out = await ops.spawn(me, { kind: 'grok', cwd: 'D:\\work', task: 'review the diff' })
  assert.equal(out.started, true)
  const run = calls.find(one => one.method === 'terminal.run').params
  assert.equal(run.argv[4], "& 'grok'")
  assert.equal(run.env.HERDR_COMMANDER_KIND, 'grok')
  assert.equal(run.env.HERDR_COMMANDER_ROLE, 'worker')
  const send = calls.find(one => one.method === 'terminal.send').params
  assert.equal(send.terminal, out.pane_id)
  assert.match(send.text, /write the result in your reply/)
  assert.equal(methods().includes('terminal.keys'), false, 'it started on hc\'s own Enter')
  assert.equal((await ops.listAgents(me)).find(one => one.pane_id === out.pane_id).kind, 'grok')
  const { grokTurn } = await import('../lib/grok.mjs')
  const ended = await ops.turnEnd({ from: out.pane_id }, grokTurn({ last_assistant_message: 'no findings' }))
  assert.equal(ended.completed, true)
  assert.equal(new Store(SPACE).getJob(out.job.job_id).completed_via, 'answer')
})

test('a pi worker opens as pi with the plugin\'s extension, gets its task by send, and its run end (by its terminal address) completes the job', async () => {
  const out = await ops.spawn(me, { kind: 'pi', cwd: 'D:\\work', task: 'review the diff' })
  assert.equal(out.started, true)
  const run = calls.find(one => one.method === 'terminal.run').params
  assert.match(run.argv[4], /^& 'pi' '-e' '.+herdr-worker\.ts' '--append-system-prompt' '.+worker-prompt\.md'$/)
  assert.equal(run.env.HERDR_COMMANDER_KIND, 'pi')
  assert.match(calls.find(one => one.method === 'terminal.send').params.text, /write the result in your reply/)
  assert.equal((await ops.listAgents(me)).find(one => one.pane_id === out.pane_id).kind, 'pi')
  const { piTurn } = await import('../lib/pi.mjs')
  const ended = await ops.turnEnd({ from: out.pane_id }, piTurn({ reason: 'answer', answer: 'no findings' }))
  assert.equal(ended.completed, true)
})

test('closing an owned worker ends its program and removes the terminal', async () => {
  const out = await ops.spawn(me, { kind: 'claude', cwd: 'D:\\work' })
  calls = []
  assert.deepEqual(await ops.closePane(me, { pane: out.pane_id }), { closed: out.pane_id })
  assert.deepEqual(methods(), ['terminal.kill', 'terminal.rm'])
  assert.equal(terminals.some(one => one.address === out.pane_id), false)
})

test('reports to herdr\'s own UI are no-ops; focus says it cannot', async () => {
  await ops.report(me, { state: 'working' })
  await ops.reportSession(me, { session_id: 's1' })
  await ops.releaseAgent(me)
  await ops.metadata(me, { title: 'x' })
  await ops.notify(me, { title: 'done' })
  assert.deepEqual(calls, [])
  await assert.rejects(ops.focus(me, { target: 't2' }), { code: 'unsupported' })
})

test('only terminal methods reach the core', async () => {
  await assert.rejects(hc.call('server.stop'), { code: 'forbidden' })
  await assert.rejects(hc.call('machine.exec', { argv: ['x'] }), { code: 'forbidden' })
  await assert.rejects(hc.call('file.write', { path: 'x', data: 'y' }), { code: 'forbidden' })
  assert.deepEqual(calls, [])
})

test('no core on the pipe is herdr_missing', async () => {
  process.env.HERDR_BRIDGE_HC_SOCKET = `${pipe}-absent`
  await assert.rejects(ops.listAgents(me), { code: 'herdr_missing' })
})
