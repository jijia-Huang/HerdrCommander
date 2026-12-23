// pi workers (@earendil-works/pi-coding-agent). pi runs no Claude Code hooks or mods: the pi
// extension pi/herdr-worker.ts, which the bridge loads into a pi worker (`pi -e`), takes the
// worker's messages from its inbox folder (piInbox) and reports each run's end to the bridge by
// stop-hook.mjs, in the shape a Claude worker's mod reports it (ops.turnEnd).

/** What a pi worker's run end (the extension's report) gives the bridge. */
export function piTurn(input = {}) {
  const answer = typeof input.answer === 'string' ? input.answer : ''
  const reason = typeof input.reason === 'string' && input.reason !== '' ? input.reason : 'answer'
  const time = value => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
  const list = value => (Array.isArray(value) ? value.filter(one => typeof one === 'string' && one.trim() !== '') : [])
  return {
    reason,
    answer,
    aborted: input.aborted === true,
    started_at: time(input.started_at),
    prompt_at: time(input.prompt_at),
    origins: list(input.origins),
    background: list(input.background),
  }
}

/** A pane's address as the name of its inbox folder (pi/herdr-worker.ts names it the same way). */
export function inboxName(pane) {
  return String(pane).replace(/[^A-Za-z0-9._-]/g, '_')
}
