#!/usr/bin/env node
// herdr-bridge CLI: node cli.mjs <command> [json | b64:<base64 json>] [--pane P] [--workspace W] [--role R] [--by-user] [--args-stdin]
// Prints one JSON line: { ok: true, result } or { ok: false, error: { code, message } }.
// --args-stdin: a JSON object on stdin joins the args (for text too long for a
// command line, which Windows caps at 32,767 characters).
import { COMMANDS } from './lib/registry.mjs'

function parse(argv) {
  const [command, ...rest] = argv
  const ctx = {
    from: process.env.HERDR_PANE_ID || '',
    workspace: process.env.HERDR_WORKSPACE_ID || '',
    role: process.env.HERDR_COMMANDER_ROLE || 'plain',
    byUser: false,
  }
  let args = {}
  let stdinArgs = false
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]
    if (token === '--pane') {
      ctx.from = rest[++i] ?? ''
    } else if (token === '--workspace') {
      ctx.workspace = rest[++i] ?? ''
    } else if (token === '--role') {
      ctx.role = rest[++i] ?? 'plain'
    } else if (token === '--by-user') {
      ctx.byUser = true
    } else if (token === '--args-stdin') {
      stdinArgs = true
    } else if (token.startsWith('b64:')) {
      args = JSON.parse(Buffer.from(token.slice(4), 'base64').toString('utf8'))
    } else {
      args = JSON.parse(token)
    }
  }
  return { command, ctx, args, stdinArgs }
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk)
  }
  // Windows PowerShell 5.1 puts a BOM in front of what it pipes to a program.
  const text = Buffer.concat(chunks).toString('utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

async function main() {
  let parsed
  try {
    parsed = parse(process.argv.slice(2))
    if (parsed.stdinArgs) {
      const text = await readStdin()
      if (text.trim() !== '') {
        parsed.args = { ...parsed.args, ...JSON.parse(text) }
      }
    }
  } catch (error) {
    return { ok: false, error: { code: 'bad_args', message: String(error.message ?? error) } }
  }
  const entry = COMMANDS[parsed.command]
  if (!entry) {
    return { ok: false, error: { code: 'unknown_command', message: `unknown command: ${parsed.command}; known: ${Object.keys(COMMANDS).join(', ')}` } }
  }
  try {
    return { ok: true, result: await entry.run(parsed.ctx, parsed.args) }
  } catch (error) {
    return { ok: false, error: { code: error.code ?? 'error', message: String(error.message ?? error) } }
  }
}

/**
 * codex-launch runs Codex in this terminal (stdio inherited) with the role's
 * -c overrides. Node quotes each argv entry for Windows itself, which the
 * pane's PowerShell 5.1 would not do for the embedded quotes in them.
 */
async function codexLaunch(ctx, args) {
  const { codexArgs, codexEntry } = await import('./lib/ops.mjs')
  const { runJson, backend } = await import('./lib/herdr.mjs')
  const { DASHBOARD_PATH } = await import('./lib/paths.mjs')
  const role = args.role ?? 'commander'
  // In the herdr app the bridge opens the terminal before it knows its address.
  const inApp = process.env.HERDR_ENV !== '1' && backend() === 'hc'
  const pane = args.pane || ctx.from || (inApp ? process.env.HC_TERMINAL_ID || '' : '')
  const workspace = args.workspace || ctx.workspace
  if ((process.env.HERDR_ENV !== '1' && !inApp) || !pane) {
    process.stderr.write('herdr-codex: not inside a herdr pane; start plain codex instead.\n')
    return 2
  }
  if (inApp && role !== 'worker') {
    // A Codex commander stays herdr-only for now (its dashboard is a herdr pane split).
    process.stderr.write('herdr-codex: in the herdr app Codex runs only as a worker; start the commander in herdr.\n')
    return 2
  }
  if (role === 'commander' && args.dashboard) {
    try {
      const split = await runJson(['pane', 'split', '--pane', pane, '--direction', 'down', '--ratio', '0.7', '--no-focus', '--env', 'HERDR_COMMANDER_ROLE=dashboard'])
      const dash = split?.pane?.pane_id
      if (dash) {
        const { Store } = await import('./lib/store.mjs')
        new Store(workspace).addOwned({ pane_id: dash, owner: pane, kind: 'dashboard', name: 'commander-dashboard', created_at: new Date().toISOString() })
        await runJson(['pane', 'rename', dash, 'commander-dashboard']).catch(() => {})
        await runJson(['pane', 'run', dash, `& '${process.execPath}' '${DASHBOARD_PATH}' --pane ${pane} --workspace ${workspace}`])
      }
    } catch (error) {
      process.stderr.write(`herdr-codex: dashboard not opened: ${error.message}\n`)
    }
  }
  const { spawn } = await import('node:child_process')
  const child = spawn(process.execPath, [codexEntry(), ...codexArgs({ role, pane, workspace }), ...(args.extra ?? [])], {
    stdio: 'inherit',
    env: { ...process.env, HERDR_COMMANDER_ROLE: role },
  })
  const code = await new Promise(done => child.on('exit', exit => done(exit ?? 0)))
  // Codex has no session-end hook: give the commander lease back here.
  if (role === 'commander') {
    const { release } = await import('./lib/ops.mjs')
    try {
      release({ from: pane, workspace }, {})
    } catch {}
  }
  return code
}

/**
 * Once a day, a separate process moves old records to the archive (ops
 * archiveOld): this call answers without waiting for it. The stamp is taken
 * first, so calls at the same moment start it once.
 */
async function archiveDaily(command) {
  if (command === 'archive' || process.env.HERDR_BRIDGE_NO_ARCHIVE === '1') {
    return
  }
  try {
    const { statSync, writeFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { spawn } = await import('node:child_process')
    const { fileURLToPath } = await import('node:url')
    const { runtimeRoot } = await import('./lib/paths.mjs')
    const stamp = join(runtimeRoot(), 'archive.stamp')
    let last = 0
    try {
      last = statSync(stamp).mtimeMs
    } catch {}
    if (Date.now() - last < 86400000) {
      return
    }
    writeFileSync(stamp, new Date().toISOString(), 'utf8')
    spawn(process.execPath, [fileURLToPath(import.meta.url), 'archive'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  } catch {}
}

const first = process.argv[2]
if (first === 'codex-launch') {
  const { ctx, args } = parse(process.argv.slice(2))
  process.exitCode = await codexLaunch(ctx, args)
} else {
  const out = await main()
  process.stdout.write(`${JSON.stringify(out)}\n`)
  process.exitCode = out.ok ? 0 : 1
  await archiveDaily(first)
}
