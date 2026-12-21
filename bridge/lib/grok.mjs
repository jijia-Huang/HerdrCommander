// Grok Build workers (also what `cursor-agent`, Cursor CLI, starts on this machine).
// Grok runs Claude Code plugins' hooks but not their mods, so a Grok worker's turn
// reaches the bridge by this plugin's Stop hook (stop-hook.mjs), in the shape a
// Claude worker's mod reports it (ops.turnEnd).

/** Grok's Stop lists its in-flight background work as objects; turnEnd takes one line each. */
export function grokBackground(list) {
  if (!Array.isArray(list)) {
    return []
  }
  return list
    .filter(one => one && typeof one === 'object')
    .map(one => [one.type, one.description || one.command || one.id].filter(Boolean).join(': '))
    .filter(Boolean)
}

/** What a Grok worker's Stop (its hook input) reports to the bridge. */
export function grokTurn(input = {}) {
  const answer = typeof input.last_assistant_message === 'string' ? input.last_assistant_message : ''
  return { reason: 'answer', answer, aborted: false, background: grokBackground(input.backgroundTasks ?? input.background_tasks) }
}
