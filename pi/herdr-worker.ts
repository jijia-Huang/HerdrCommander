// A pi worker of herdr-commander (pi: @earendil-works/pi-coding-agent). The bridge starts pi with
// `-e <this file>` in a worker pane, with HERDR_COMMANDER_ROLE=worker and HERDR_COMMANDER_KIND=pi.
//
// - Each run's end and final reply go to the bridge (turnEnd, by bridge/stop-hook.mjs), as a Claude
//   worker's mod reports them: pi runs no Claude Code hooks.
// - In the herdr app (HC_TERMINAL_ID) pi's state goes to the app by OSC 7501 (app=pi), which is how
//   the bridge tells the worker started, is working or waits for the person. PiKit's hc-agent-state
//   does the same: whichever loads first reports, the other stays quiet.
// @ts-nocheck
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STOP_HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "bridge", "stop-hook.mjs");
const OWNER = Symbol.for("hc-agent-state.owner");

function clean(text) {
  return String(text ?? "")
    .replace(/[\x00-\x1f\x7f:;]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

/** The text of an assistant message (its text parts). */
function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

/** What this run said last, and how it ended: the assistant messages after `from` on the branch. */
function lastAnswer(entries, from) {
  const said = entries.slice(from).filter((entry) => entry?.type === "message" && entry.message?.role === "assistant");
  const last = said.at(-1)?.message;
  const answer = [...said].reverse().map((entry) => textOf(entry.message)).find((text) => text !== "") ?? "";
  return { answer, stopReason: last?.stopReason, error: last?.errorMessage };
}

function reportTurn(turn) {
  try {
    const child = spawn(process.execPath, [STOP_HOOK], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, env: process.env });
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(turn));
  } catch {}
}

export default function (pi) {
  const worker = process.env.HERDR_COMMANDER_ROLE === "worker" && process.env.HERDR_COMMANDER_KIND === "pi";
  if (!worker) return;
  const inHc = !!process.env.HC_TERMINAL_ID;
  const me = {};

  let tui = false;
  let active = false;
  let turns = 0;
  let waiting = 0;
  let waitingMsg = "";
  let last = "";
  let runFrom = 0;

  function mine() {
    if (!inHc || !tui) return false;
    if (!globalThis[OWNER]) globalThis[OWNER] = me;
    return globalThis[OWNER] === me;
  }

  function send(force = false) {
    if (!mine()) return;
    const state = waiting > 0 ? "blocked" : active ? "working" : turns > 0 ? "done" : "idle";
    let rec = `state=${state}:app=pi`;
    if (state === "blocked" && waitingMsg) rec += `:msg=${waitingMsg}`;
    if (!force && rec === last) return;
    last = rec;
    try {
      process.stdout.write(`\x1b]7501;${rec}\x1b\\`);
    } catch {}
  }

  pi.on("session_start", async (_event, ctx) => {
    if (ctx?.mode !== "tui") return;
    tui = true;
    active = ctx?.isIdle?.() === false;
    send(true);
  });

  pi.on("ui_prompt_start", (event) => {
    waiting += 1;
    waitingMsg = clean(event?.title || event?.kind);
    send();
  });

  pi.on("ui_prompt_end", () => {
    waiting = Math.max(0, waiting - 1);
    if (waiting === 0) waitingMsg = "";
    send();
  });

  pi.on("agent_start", (_event, ctx) => {
    if (!active) runFrom = ctx?.sessionManager?.getBranch?.()?.length ?? 0;
    active = true;
    send();
  });

  pi.on("agent_settled", (event, ctx) => {
    if (ctx?.isIdle?.() !== true) return;
    active = false;
    turns += 1;
    send();
    const entries = ctx?.sessionManager?.getBranch?.() ?? [];
    const { answer, stopReason, error } = lastAnswer(entries, Math.min(runFrom, entries.length));
    const aborted = event?.aborted === true || stopReason === "aborted";
    const reason = aborted ? "aborted" : stopReason === "error" ? `error: ${clean(error) || "unknown"}` : "answer";
    reportTurn({ kind: "pi", reason, aborted, answer: reason === "answer" ? answer : "" });
  });
}
