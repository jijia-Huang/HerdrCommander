#!/usr/bin/env node
// Claude Code's Stop hook (hooks/hooks.json), for tickets (docs/tickets.md §6):
// - a herdr worker on a ticket whose turn ran 5 minutes or more (AGENT_TICKET_REMIND_MINUTES)
//   without writing its progress is held once, to write it;
// - any other session in a herdr pane that started a worker whose ticket is now
//   待確認, its work back, is held once, to decide the ticket (完成 / 進行中 / 卡住).
// - a Grok Build worker (Grok runs Claude Code plugins' hooks; it has no mod): its turn's
//   end and final reply go to the bridge (turnEnd), as a Claude worker's mod reports them.
// Anything else, and any failure, prints nothing: the turn ends as it would have.

async function main() {
  const grok = process.env.HERDR_COMMANDER_KIND === 'grok'
  // The herdr app gives no HERDR_PANE_ID: its terminal's address is the pane.
  const pane = process.env.HERDR_PANE_ID || (grok ? process.env.HC_TERMINAL_ID || '' : '')
  const worker = process.env.HERDR_COMMANDER_ROLE === 'worker'
  if (!worker && !pane) {
    return null
  }
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(chunk)
  }
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  const ops = await import('./lib/ops.mjs')
  if (grok && worker) {
    if (pane) {
      const { grokTurn } = await import('./lib/grok.mjs')
      await ops.turnEnd({ from: pane }, grokTurn(input))
    }
    return null
  }
  const out = worker
    ? ops.ticketReminder({ from: pane }, input)
    : ops.ticketDecisionReminder({ from: pane }, input)
  return out.remind ? { decision: 'block', reason: out.reason } : null
}

try {
  const answer = await main()
  if (answer) {
    process.stdout.write(JSON.stringify(answer))
  }
} catch {}
