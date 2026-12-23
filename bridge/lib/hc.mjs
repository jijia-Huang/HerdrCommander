// herdr app (herdr-core, `hc`): the bridge talks to its JSON-RPC API on the
// core's named pipe, one request per connection. A terminal there (`t7`) plays
// the part of a herdr pane, and its `herdr.space` label (the app's space) the
// part of a workspace. Only the methods below are ever called: never server.*,
// machine.* or file.*.
import net from 'node:net'
import { userInfo } from 'node:os'

import { BridgeError } from './paths.mjs'

const METHODS = new Set([
  'terminal.list',
  'terminal.get',
  'terminal.read',
  'terminal.send',
  'terminal.keys',
  'terminal.run',
  'terminal.kill',
  'terminal.rm',
  'terminal.label',
])

/** A terminal address as the core gives it: `t` and base-36 digits (t4, t1m). */
export const TERMINAL_ID = /^t[0-9a-z]+$/

/** The label naming the terminal's space in the app; also its workspace here. */
export const SPACE_LABEL = 'herdr.space'
export const TAB_LABEL = 'herdr.tab'
/** Where the bridge keeps a worker's agent name (hc names are fixed at start). */
export const NAME_LABEL = 'herdr-commander.name'
/** Workspace of a terminal the app did not place in a space (started by `hc run`). */
export const LOOSE_WORKSPACE = 'hc'

/** The core's pipe: HERDR_BRIDGE_HC_SOCKET (tests), else the one this terminal names, else the default. */
export function socketPath() {
  if (process.env.HERDR_BRIDGE_HC_SOCKET) {
    return process.env.HERDR_BRIDGE_HC_SOCKET
  }
  if (process.env.HC_TERMINAL_SOCKET) {
    return process.env.HC_TERMINAL_SOCKET
  }
  let user = process.env.USERNAME || ''
  try {
    user ||= userInfo().username
  } catch {}
  return `\\\\.\\pipe\\herdr-core-${user}-default.sock`
}

let nextId = 1

/** One JSON-RPC call; a core error becomes BridgeError('herdr_error'), no core BridgeError('herdr_missing'). */
export function call(method, params = {}, { timeoutMs = 20000 } = {}) {
  if (!METHODS.has(method)) {
    return Promise.reject(new BridgeError('forbidden', `hc ${method} is not allowed through the bridge`))
  }
  const id = nextId++
  return new Promise((resolvePromise, reject) => {
    const socket = net.connect(socketPath())
    let buffer = ''
    let settled = false
    const finish = (fn, value) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        socket.destroy()
        fn(value)
      }
    }
    const timer = setTimeout(() => finish(reject, new BridgeError('timeout', `hc ${method}: timeout after ${timeoutMs}ms`)), timeoutMs)
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        newline = buffer.indexOf('\n')
        let message
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message.id !== id) {
          continue
        }
        if (message.error) {
          const kind = message.error.data?.kind ? ` (${message.error.data.kind})` : ''
          finish(reject, new BridgeError('herdr_error', `hc ${method}: ${message.error.message ?? 'error'}${kind}`.slice(0, 500)))
        } else {
          finish(resolvePromise, message.result ?? null)
        }
        return
      }
    })
    socket.on('error', error => {
      const missing = ['ENOENT', 'ECONNREFUSED', 'EPIPE'].includes(error.code)
      finish(reject, missing ? new BridgeError('herdr_missing', `herdr app (hc) is not running: ${error.message}`) : new BridgeError('herdr_error', `hc ${method}: ${error.message}`))
    })
    socket.on('close', () => finish(reject, new BridgeError('herdr_error', `hc ${method}: the core closed the connection`)))
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
}

/** Which agent runs in a terminal, by what the program reports (a launcher's shim may be the foreground). */
export function kindOf(terminal) {
  const app = String(terminal?.status?.app ?? '').toLowerCase()
  if (app === 'claude-code' || app === 'claude') {
    return 'claude'
  }
  if (app.includes('codex')) {
    return 'codex'
  }
  if (app.includes('grok')) {
    return 'grok'
  }
  if (app === 'pi' || app.startsWith('pi-')) {
    return 'pi'
  }
  return null
}

/** hc's status word as herdr's agent status: an error ends the turn like done. */
export function statusOf(terminal) {
  const state = terminal?.status?.state
  if (state === 'idle' || state === 'working' || state === 'blocked' || state === 'done') {
    return state
  }
  if (state === 'error') {
    return 'done'
  }
  return 'unknown'
}

export function workspaceOf(terminal) {
  const space = terminal?.labels?.[SPACE_LABEL]
  return typeof space === 'string' && /^[A-Za-z0-9_-]+$/.test(space) ? space : LOOSE_WORKSPACE
}

/** A terminal in the shape `herdr agent list` / `pane get` give a pane. */
export function asPane(terminal) {
  return {
    pane_id: terminal.address,
    name: terminal.name ?? terminal.labels?.[NAME_LABEL] ?? null,
    agent: kindOf(terminal),
    agent_status: statusOf(terminal),
    // Goes up each time the program leaves working (deliver tells a fast turn by it).
    turn: typeof terminal.turn === 'number' ? terminal.turn : null,
    terminal_title: terminal.status?.title || terminal.title || '',
    cwd: terminal.foreground?.cwd ?? terminal.cwd ?? '',
    workspace_id: workspaceOf(terminal),
    tab_id: terminal.labels?.[TAB_LABEL] ?? '',
    focused: false,
  }
}

export async function terminals() {
  const result = await call('terminal.list', {})
  return (result?.terminals ?? []).filter(one => one.state === 'live')
}

export async function terminal(id) {
  return call('terminal.get', { terminal: id })
}

/** Whether `id` names a live terminal of this core (so a native id that merely looks like one is left alone). */
export async function exists(id) {
  if (!TERMINAL_ID.test(String(id))) {
    return false
  }
  const found = await terminal(id).catch(() => null)
  return Boolean(found && found.state === 'live')
}

/** Where this process runs: its terminal and that terminal's workspace. */
export async function whereami() {
  const id = process.env.HC_TERMINAL_ID || ''
  if (!id) {
    return { inside: false }
  }
  const here = await terminal(id)
  return { inside: true, host: 'hc', pane: here.address ?? id, workspace: workspaceOf(here) }
}

function textOf(terminal) {
  const lines = [
    `terminal: ${terminal.address}${terminal.name ? ` (${terminal.name})` : ''}`,
    `agent: ${kindOf(terminal) ?? terminal.foreground?.name ?? 'none'}`,
    `state: ${statusOf(terminal)}${terminal.status?.msg ? ` (${terminal.status.msg})` : ''}`,
    `cwd: ${terminal.foreground?.cwd ?? terminal.cwd ?? ''}`,
    `where: ${terminal.labels?.where ?? workspaceOf(terminal)}`,
  ]
  return `${lines.join('\n')}\n`
}

/**
 * Starts a worker terminal beside `from`: in its space and tab in the app, as
 * its child that outlives it and types no notes into it (the bridge tells the
 * sender itself). The line runs in PowerShell without the user's profile (a
 * profile may hang a terminal no one is viewing), so a launcher's .cmd shim
 * still works.
 */
export async function open({ from, cwd, env = {}, line, name }) {
  const parent = from ? await terminal(from).catch(() => null) : null
  const labels = {}
  for (const key of [SPACE_LABEL, TAB_LABEL]) {
    if (parent?.labels?.[key]) {
      labels[key] = parent.labels[key]
    }
  }
  if (name) {
    labels[NAME_LABEL] = name
  }
  const params = {
    argv: ['powershell.exe', '-NoLogo', '-NoProfile', '-Command', line],
    env,
    labels,
    no_notify: true,
    outlive_parent: true,
  }
  if (cwd) {
    params.cwd = cwd
  }
  if (parent) {
    params.caller = parent.address
    params.parent = parent.address
  } else {
    params.no_parent = true
  }
  const started = await call('terminal.run', params, { timeoutMs: 30000 })
  if (!started?.address) {
    throw new BridgeError('split_failed', 'herdr app did not return the new terminal')
  }
  return started.address
}

/** Ends a terminal's program and removes it once finished. */
export async function close(id) {
  await call('terminal.kill', { terminal: id }, { timeoutMs: 20000 })
  for (let i = 0; i < 10; i += 1) {
    const done = await call('terminal.rm', { terminal: id }).then(() => true).catch(() => false)
    if (done) {
      return
    }
    await new Promise(wait => setTimeout(wait, 300))
  }
}

/**
 * Runs a herdr command (as ops.mjs spells it) against the herdr app. JSON
 * commands answer in herdr's shape; `text` ones with text. Commands that only
 * report to herdr's own UI (the app reads each agent's state itself) do
 * nothing. Anything else is refused.
 */
export async function herdrCommand(args, { text = false, timeoutMs } = {}) {
  const [group, verb, target] = args
  const key = `${group} ${verb}`
  switch (key) {
    case 'agent list': {
      const panes = (await terminals()).map(asPane).filter(one => one.agent !== null)
      return { agents: panes, type: 'agent_list' }
    }
    case 'pane get':
      return { pane: asPane(await terminal(target)), type: 'pane_info' }
    case 'agent read':
    case 'pane read': {
      // The screen only: history of a full-screen program (Claude's TUI) is
      // read by scrolling it, which a person working in it would see.
      const read = await call('terminal.read', { terminal: target })
      return text ? String(read?.text ?? '') : read
    }
    case 'agent explain': {
      const info = textOf(await terminal(target))
      return text ? info : { text: info }
    }
    case 'agent prompt': {
      // terminal.send presses Enter itself, after a person's unsent draft, and
      // refuses a blocked program (it would answer its dialog).
      // A send held by a person's draft outlasts the caller's timeout: it ends
      // as a timeout, which the caller takes as delivery_unknown, as with herdr.
      const sent = await call('terminal.send', { terminal: target, text: args[3] }, { timeoutMs: timeoutMs ?? 20000 })
      return { ...sent, type: 'agent_prompt' }
    }
    case 'agent send-keys':
      return call('terminal.keys', { terminal: target, keys: args.slice(3) })
    case 'agent rename':
      return call('terminal.label', { terminal: target, labels: { [NAME_LABEL]: args[3] } })
    case 'pane close':
      await close(target)
      return { closed: target }
    case 'pane report-agent':
    case 'pane release-agent':
    case 'pane report-agent-session':
    case 'pane report-metadata':
    case 'notification show':
      return { ok: true, skipped: 'herdr app reads agent state itself' }
    case 'agent focus':
      throw new BridgeError('unsupported', 'the herdr app has no way to focus a terminal from outside; switch to it in the app')
    default:
      throw new BridgeError('unsupported', `herdr ${key} has no herdr app equivalent`)
  }
}
