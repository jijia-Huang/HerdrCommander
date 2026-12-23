// A pi worker of herdr-commander (pi: @earendil-works/pi-coding-agent). The bridge starts pi with
// `-e <this file>` in a worker pane, with HERDR_COMMANDER_ROLE=worker, HERDR_COMMANDER_KIND=pi and
// HERDR_PI_INBOX. To pi a job is just a user message, and its final reply is what goes back:
//
// - Messages: the bridge puts each one (the task, a SendMessage) as a file in this pane's inbox
//   folder; this extension takes it and gives it to pi as a user message (pi.sendUserMessage),
//   as a steer when pi is busy. Nothing is typed into the pane.
// - Each run's end, final reply, background agents and shell jobs still running and what started the run go to
//   the bridge (turnEnd, by bridge/stop-hook.mjs), as a Claude worker's mod reports them.
// - In the herdr app (HC_TERMINAL_ID) pi's state goes to the app by OSC 7501 (app=pi), which is how
//   the bridge sees it started, is working or waits for the person. PiKit's hc-agent-state does
//   the same: the first one to claim the shared owner reports, the other stays quiet.
//
// Only the first interactive (TUI) session of the process does any of this: pi's own subagents,
// which may load this extension too, never report or take messages.
// @ts-nocheck
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STOP_HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "bridge", "stop-hook.mjs");
const STATE_OWNER = Symbol.for("hc-agent-state.owner");
const WORKER_OWNER = Symbol.for("herdr-commander.pi-worker.owner");
const SHELL_COUNT = Symbol.for("pi-background.running");
const POLL_MS = 400;

/** A pane's address as a folder name (the bridge names the inbox the same way). */
export function inboxName(pane) {
  return String(pane).replace(/[^A-Za-z0-9._-]/g, "_");
}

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
export function lastAnswer(entries, from) {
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
  const pane = process.env.HC_TERMINAL_ID || process.env.HERDR_PANE_ID || "";
  const inbox = process.env.HERDR_PI_INBOX && pane ? join(process.env.HERDR_PI_INBOX, inboxName(pane)) : "";
  const inHc = !!process.env.HC_TERMINAL_ID;
  const me = {};

  let main = false; // this instance is the worker's own interactive session
  let active = false;
  let turns = 0;
  let waiting = 0;
  let waitingMsg = "";
  let last = "";
  // The run in progress: where it starts on the branch, when, what started it, its latest message from the bridge.
  let runFrom = 0;
  let runAt = 0;
  let promptAt = 0;
  let origins = new Set();
  // Background agents and workflows still running (pi-subagents' events).
  const background = new Map();
  // How many shell jobs pi-background still runs (bg_run, or a bash it moved to the background): its own count.
  let shellCount = null;
  let timer = null;

  /** What is still running and will wake pi when it ends. */
  function inFlight() {
    let shells = 0;
    try {
      shells = Number(shellCount?.()) || 0;
    } catch {}
    return [...background.values(), ...(shells > 0 ? [`background shell jobs: ${shells}`] : [])];
  }

  function claim(key) {
    if (!globalThis[key]) globalThis[key] = me;
    return globalThis[key] === me;
  }

  function send(force = false) {
    if (!main || !inHc || !claim(STATE_OWNER)) return;
    const state = waiting > 0 ? "blocked" : active ? "working" : turns > 0 ? "done" : "idle";
    let rec = `state=${state}:app=pi`;
    if (state === "blocked" && waitingMsg) rec += `:msg=${waitingMsg}`;
    if (!force && rec === last) return;
    last = rec;
    try {
      process.stdout.write(`\x1b]7501;${rec}\x1b\\`);
    } catch {}
  }

  /** Takes what the bridge left in the inbox, oldest first, and gives it to pi. */
  function takeInbox() {
    if (!inbox) return;
    let names = [];
    try {
      names = readdirSync(inbox).filter((name) => name.endsWith(".json")).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(inbox, name);
      const taken = `${path}.taken`;
      try {
        renameSync(path, taken); // ours from here: the bridge withdraws only what still has its name
      } catch {
        continue; // withdrawn just now
      }
      try {
        const text = String(JSON.parse(readFileSync(taken, "utf8")).text ?? "");
        if (text.trim() !== "") {
          // An idle pi starts a run with it; a busy one, or one just starting a run, takes it as a steer.
          pi.sendUserMessage(text, { deliverAs: "steer" });
          promptAt = Date.now();
          origins.add("herdr");
        }
        unlinkSync(taken);
      } catch {
        try {
          renameSync(taken, path); // pi did not take it: again next round
        } catch {}
        return;
      }
    }
  }

  pi.on("session_start", async (event, ctx) => {
    if (ctx?.mode !== "tui" || !claim(WORKER_OWNER)) return;
    main = true;
    // Kept from here: each copy of pi-background, a subagent's too, puts its own count in this global when it loads.
    const count = globalThis[SHELL_COUNT];
    shellCount = typeof count === "function" ? count : null;
    active = ctx?.isIdle?.() === false;
    if (inbox) {
      try {
        // Nothing is sent before pi is up: what is there at the start was for an earlier pane of this address.
        if (event?.reason === "startup") rmSync(inbox, { recursive: true, force: true });
        mkdirSync(inbox, { recursive: true });
      } catch {}
      if (!timer) {
        timer = setInterval(takeInbox, POLL_MS);
        timer.unref?.();
      }
    }
    send(true);
  });

  pi.on("session_shutdown", (event) => {
    if (timer) clearInterval(timer);
    timer = null;
    // A new instance (/reload, /new, /resume) claims afresh.
    if (globalThis[WORKER_OWNER] === me) delete globalThis[WORKER_OWNER];
    if (globalThis[STATE_OWNER] === me) delete globalThis[STATE_OWNER];
    // An empty inbox goes when pi quits (the bridge removes it when it closes the pane).
    if (main && inbox && event?.reason === "quit") {
      try {
        rmdirSync(inbox);
      } catch {}
    }
  });

  pi.on("ui_prompt_start", (event) => {
    if (!main) return;
    waiting += 1;
    waitingMsg = clean(event?.title || event?.kind);
    send();
  });

  pi.on("ui_prompt_end", () => {
    if (!main) return;
    waiting = Math.max(0, waiting - 1);
    if (waiting === 0) waitingMsg = "";
    send();
  });

  pi.on("input", (event) => {
    if (!main) return;
    if (event?.source === "interactive") origins.add("composer");
  });

  pi.on("before_agent_start", (event) => {
    if (!main) return;
    // A run that a background agent's or job's result started (a custom message), not a person.
    if (event?.messageType === "custom") origins.add("task-notification");
  });

  pi.on("agent_start", (_event, ctx) => {
    if (!main) return;
    if (!runAt) {
      runFrom = ctx?.sessionManager?.getBranch?.()?.length ?? 0;
      runAt = Date.now();
    }
    active = true;
    send();
  });

  const track = (event) => {
    if (!main || !event?.id) return;
    if (event.isBackground === true && (event.depth ?? 1) === 1) {
      background.set(event.id, [event.type, event.description].filter(Boolean).join(": ") || String(event.id));
    }
  };
  const untrack = (event) => {
    if (event?.id) background.delete(event.id);
  };
  pi.events.on("subagents:created", track);
  pi.events.on("subagents:completed", untrack);
  pi.events.on("subagents:failed", untrack);
  pi.events.on("subagents:workflow_started", (run) => {
    if (main && run?.id) background.set(run.id, `workflow: ${run.name || run.id}`);
  });
  pi.events.on("subagents:workflow_settled", untrack);

  pi.on("agent_settled", (event, ctx) => {
    if (!main || ctx?.isIdle?.() !== true) return;
    active = false;
    turns += 1;
    send();
    const entries = ctx?.sessionManager?.getBranch?.() ?? [];
    const { answer, stopReason, error } = lastAnswer(entries, Math.min(runFrom, entries.length));
    const aborted = event?.aborted === true || stopReason === "aborted";
    const reason = aborted ? "aborted" : stopReason === "error" ? `error: ${clean(error) || "unknown"}` : "answer";
    const turn = {
      kind: "pi",
      reason,
      aborted,
      answer: reason === "answer" ? answer : "",
      started_at: runAt || Date.now(),
      prompt_at: Math.max(promptAt, runAt) || undefined,
      origins: [...origins],
      background: inFlight(),
    };
    runAt = 0;
    promptAt = 0;
    origins = new Set();
    reportTurn(turn);
  });
}
