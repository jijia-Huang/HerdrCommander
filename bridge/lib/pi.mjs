// pi workers (@earendil-works/pi-coding-agent). pi runs no Claude Code hooks or mods: the pi
// extension pi/herdr-worker.ts, which the bridge loads into a pi worker (`pi -e`), reports each
// run's end to the bridge by stop-hook.mjs, in the shape a Claude worker's mod reports it (ops.turnEnd).

/** What a pi worker's run end (the extension's report) gives the bridge. */
export function piTurn(input = {}) {
  const answer = typeof input.answer === 'string' ? input.answer : ''
  const reason = typeof input.reason === 'string' && input.reason !== '' ? input.reason : 'answer'
  return { reason, answer, aborted: input.aborted === true, background: [] }
}
