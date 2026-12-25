/**
 * Bots / group chat wire + history — separate from Agent `slimTabsForClient` /
 * `historySlice`. The Bots UI shows human + seatmate messages with a compact
 * activity trail, so we page conversational roles and ship tool activity only
 * as tiny "step" rows (never tool payloads) to avoid client/server memory
 * blowups on long runs.
 */

/** Minimal message shape (avoids circular import with cursor.ts). */
export type BotWireMsg = {
  id: string;
  role: string;
  text: string;
  at?: number;
  streaming?: boolean;
  images?: Array<{ mimeType: string; data: string; name?: string }>;
  tool?: unknown;
  file?: unknown;
  todos?: unknown;
  task?: unknown;
  [key: string]: unknown;
};

export type BotWireTab = {
  id: string;
  messages: BotWireMsg[];
  historyTotal?: number;
  historyFrom?: number;
  [key: string]: unknown;
};

export type BotStepKind =
  | "shell"
  | "edit"
  | "read"
  | "search"
  | "browser"
  | "web"
  | "team"
  | "memory"
  | "note"
  | "tool";

export type BotStepStatus = "running" | "done" | "error" | "stopped";

/** One line of a bot's activity trail (what it did, not the payload). */
export type BotStep = {
  id: string;
  kind: BotStepKind;
  label: string;
  status: BotStepStatus;
};

/** Roles the Bots UI reads (matches projectBotChatMessages visible set + stubs). */
export const BOT_WIRE_CONVO_ROLES = new Set([
  "user",
  "assistant",
  "ask",
  "debug",
  "plan",
  "system",
]);

const MAX_BOT_WIRE_MESSAGES = 50;
const MAX_BOT_WIRE_BYTES = 800_000;
const MAX_BOT_WIRE_TEXT = 24_000;
const MAX_STEP_LABEL = 160;
/** Steps kept per gap between two conversational messages (head + tail). */
const MAX_STEPS_PER_GAP = 30;
const STEP_GAP_HEAD = 5;
/** Steps kept inside one room message. */
const MAX_STEPS_PER_MSG = 60;
const TRUNC = "\n…[truncated]";

export function isBotProjectId(projectId: string): boolean {
  return String(projectId || "").startsWith("hb-bot-");
}

export function isBotConvoMsg(m: { role: string }): boolean {
  return BOT_WIRE_CONVO_ROLES.has(m.role);
}

/** Compact/trim placeholders the client drops from history totals (keep in sync with isBotHistoryStub on the web). */
export function isBotHistoryStub(id: string | undefined | null): boolean {
  const s = String(id || "");
  return s === "hb-wire-trim" || s === "hb-history-trim" || /-r\d+$/.test(s);
}

/** Roles restored into a fresh bot agent session (not system/tool noise). */
const FRESH_SESSION_ROLES = new Set(["user", "assistant", "ask", "plan", "debug"]);
const MAX_FRESH_SESSION_TURNS = 12;
const MAX_FRESH_SESSION_LINE = 500;

/**
 * When a bot chat starts a fresh SDK agent (no resume — restart, connector
 * reset, stuck-agent drop), prior turns live only in Home Base's transcript.
 * Rebuild a short appendix so follow-ups keep conversational context.
 * Omits the current user bubble when it matches `currentPrompt`.
 */
export function botFreshSessionHistoryAppendix(
  messages: Array<{ role: string; text?: string }>,
  currentPrompt?: string,
): string {
  let rows = (messages || []).filter(
    (m) => FRESH_SESSION_ROLES.has(m.role) && String(m.text || "").trim(),
  );
  const cur = String(currentPrompt || "").trim();
  if (cur && rows.length) {
    const last = rows[rows.length - 1]!;
    if (last.role === "user" && String(last.text || "").trim() === cur) {
      rows = rows.slice(0, -1);
    }
  }
  rows = rows.slice(-MAX_FRESH_SESSION_TURNS);
  if (!rows.length) return "";
  const lines = rows.map((m) => {
    const who = m.role === "user" ? "Operator" : "You";
    return `${who}: ${oneLine(m.text, MAX_FRESH_SESSION_LINE)}`;
  });
  return (
    `[Earlier in this chat — restored because this is a fresh agent session; continue from here]\n` +
    `${lines.join("\n")}\n` +
    `[End of earlier chat]\n\n`
  );
}

function clipText(value: string | undefined, max: number): string {
  if (!value || value.length <= max) return value || "";
  const keep = Math.max(0, max - TRUNC.length);
  return value.slice(0, keep) + TRUNC;
}

function oneLine(value: unknown, max = MAX_STEP_LABEL): string {
  const t = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function shortPath(path: string): string {
  const parts = String(path || "")
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean);
  return parts.length <= 3 ? parts.join("/") : `…/${parts.slice(-3).join("/")}`;
}

function stepStatus(raw: unknown): BotStepStatus {
  const s = String(raw || "").toLowerCase();
  if (s === "running" || s === "pending") return "running";
  if (s === "error" || s === "failed") return "error";
  if (s === "cancelled" || s === "canceled" || s === "interrupted" || s === "stopped") {
    return "stopped";
  }
  return "done";
}

const BROWSER_STEP_LABELS: Record<string, string> = {
  open: "Open the shared browser",
  close: "Close the shared browser",
  navigate: "Go to a page",
  observe: "Read the page",
  screenshot: "Take a screenshot",
  click: "Click",
  fill: "Fill in a field",
  type: "Type",
  key: "Press a key",
  hotkey: "Press a shortcut",
  scroll: "Scroll",
  wait: "Wait for the page",
  status: "Check the browser",
  release: "Hand the browser back",
  ask_human: "Ask you to take over",
  ask_secret: "Ask you for a secure value",
  propose_email: "Draft an email for your approval",
};

const TEAM_STEP_LABELS: Record<string, string> = {
  homebase_team_message: "Message a teammate",
  homebase_team_post: "Post an update to the room",
  homebase_team_roster: "Check who is on the team",
  homebase_bot_followup: "Schedule a follow-up",
  homebase_bot_chat_send: "Message a teammate",
};

/**
 * Human-readable activity line for a tool call. Labels describe the action;
 * typed text, secrets, and tool output never appear here.
 */
export function stepFromTool(
  tool: {
    name?: string;
    status?: string;
    detail?: string;
    path?: string;
    command?: string;
  },
  id: string,
): BotStep {
  const rawName = String(tool?.name || "tool");
  const name = rawName.toLowerCase();
  const flat = name.replace(/[^a-z]/g, "");
  const status = stepStatus(tool?.status);
  const detail = oneLine(tool?.detail);
  const make = (kind: BotStepKind, label: string): BotStep => ({
    id,
    kind,
    label: oneLine(label) || rawName,
    status,
  });

  if (tool?.command) return make("shell", String(tool.command).split("\n")[0] || "command");
  if (flat === "shell" || flat === "bash" || flat === "awaitshell") {
    return make("shell", detail || "Run a command");
  }

  if (name.startsWith("homebase_browser_")) {
    const action = name.slice("homebase_browser_".length);
    const base = BROWSER_STEP_LABELS[action] || `Browser: ${action.replace(/_/g, " ")}`;
    // Only navigation targets are safe and useful to show.
    const showDetail = (action === "open" || action === "navigate") && /^https?:\/\//i.test(detail);
    return make("browser", showDetail ? `${base} — ${detail}` : base);
  }
  if (TEAM_STEP_LABELS[name]) return make("team", TEAM_STEP_LABELS[name]!);
  if (name === "homebase_bot_remember") return make("memory", "Save to memory");
  if (name === "homebase_bot_forget") return make("memory", "Update memory");
  if (name.startsWith("homebase_bot_routine_")) {
    return make("team", `Routine: ${name.slice("homebase_bot_routine_".length)}`);
  }
  if (name.startsWith("homebase_")) {
    return make("tool", name.slice("homebase_".length).replace(/_/g, " "));
  }

  const path = tool?.path ? shortPath(String(tool.path)) : "";
  if (
    flat === "write" ||
    flat === "edit" ||
    flat === "delete" ||
    flat === "applypatch" ||
    flat === "editfile" ||
    flat === "writefile" ||
    flat.includes("strreplace") ||
    flat.includes("searchreplace")
  ) {
    return make("edit", `${flat === "delete" ? "Delete" : "Edit"} ${path || detail || "a file"}`);
  }
  if (flat === "read" || flat === "readfile" || flat === "cat") {
    return make("read", `Read ${path || detail || "a file"}`);
  }
  if (
    flat === "grep" ||
    flat === "glob" ||
    flat === "ls" ||
    flat === "list" ||
    flat === "listdir" ||
    flat.includes("search") ||
    flat === "find"
  ) {
    if (flat.includes("web")) return make("web", `Search the web${detail ? ` — ${detail}` : ""}`);
    return make("search", `Search ${detail || path || "the workspace"}`);
  }
  if (flat.includes("fetch") || flat.includes("web")) {
    return make("web", `Open ${detail || "a web page"}`);
  }
  return make("tool", detail ? `${rawName} — ${detail}` : rawName);
}

function cleanStep(raw: unknown): BotStep | null {
  if (!raw || typeof raw !== "object") return null;
  const s = raw as Partial<BotStep>;
  const id = String(s.id || "").slice(0, 80);
  if (!id) return null;
  return {
    id,
    kind: (String(s.kind || "tool") as BotStepKind) || "tool",
    label: oneLine(s.label),
    status: stepStatus(s.status),
  };
}

/** Compact wire row for a tool/task transcript message, or null to hide it. */
function stepRow(msg: BotWireMsg): BotWireMsg | null {
  let step: BotStep | null = null;
  if (msg.role === "tool" && msg.tool && typeof msg.tool === "object") {
    step = stepFromTool(msg.tool as Parameters<typeof stepFromTool>[0], msg.id);
  } else if (msg.role === "task") {
    const task = (msg.task || {}) as { status?: string; name?: string };
    step = {
      id: msg.id,
      kind: "tool",
      label: oneLine(`Subtask: ${task.name || msg.text || "work"}`),
      status: stepStatus(task.status),
    };
  }
  if (!step) return null;
  return { id: msg.id, role: "step", text: "", at: msg.at, step };
}

function slimBotMsg(msg: BotWireMsg): BotWireMsg {
  const copy: BotWireMsg = { ...msg, text: clipText(msg.text, MAX_BOT_WIRE_TEXT) };
  if (copy.images?.length) {
    copy.images = copy.images.map((img) =>
      (img.data?.length || 0) > 80_000 ? { ...img, data: "" } : img,
    );
  }
  // Never ship tool/file payloads on the bot wire — only the step trail.
  delete copy.tool;
  delete copy.file;
  delete copy.todos;
  delete copy.task;
  if (Array.isArray(copy.steps)) {
    const steps = (copy.steps as unknown[])
      .map(cleanStep)
      .filter(Boolean) as BotStep[];
    copy.steps = capSteps(steps, MAX_STEPS_PER_MSG);
  }
  return copy;
}

/** Keep the first few and the most recent steps; summarize the middle. */
function capSteps(steps: BotStep[], max: number): BotStep[] {
  if (steps.length <= max) return steps;
  const head = steps.slice(0, STEP_GAP_HEAD);
  const tail = steps.slice(-(max - STEP_GAP_HEAD - 1));
  const hidden = steps.length - head.length - tail.length;
  return [
    ...head,
    {
      id: `${steps[STEP_GAP_HEAD]!.id}:more`,
      kind: "note",
      label: `${hidden} more step${hidden === 1 ? "" : "s"}`,
      status: "done",
    },
    ...tail,
  ];
}

function capStepRows(rows: BotWireMsg[]): BotWireMsg[] {
  if (rows.length <= MAX_STEPS_PER_GAP) return rows;
  const head = rows.slice(0, STEP_GAP_HEAD);
  const tail = rows.slice(-(MAX_STEPS_PER_GAP - STEP_GAP_HEAD - 1));
  const hidden = rows.length - head.length - tail.length;
  const anchor = rows[STEP_GAP_HEAD]!;
  return [
    ...head,
    {
      id: `${anchor.id}:more`,
      role: "step",
      text: "",
      at: anchor.at,
      step: {
        id: `${anchor.id}:more`,
        kind: "note",
        label: `${hidden} more step${hidden === 1 ? "" : "s"}`,
        status: "done",
      } satisfies BotStep,
    },
    ...tail,
  ];
}

/** Conversational message indices into the full transcript. */
export function botConvoIndex(messages: BotWireMsg[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    // Same countable set as client countBotConvo: convo roles, with an id, not a trim stub.
    if (m.id && isBotConvoMsg(m) && !isBotHistoryStub(m.id)) out.push(i);
  }
  return out;
}

/**
 * Wire rows for conversational messages [fromPos, toPos) of `idx`. Each
 * conversational message brings the step rows that happened just before it
 * (since the previous conversational message), so a page boundary never
 * duplicates or drops activity. `tail` also appends steps after the last
 * conversational message (an in-flight turn).
 */
function wireRows(
  all: BotWireMsg[],
  idx: number[],
  fromPos: number,
  toPos: number,
  tail: boolean,
): BotWireMsg[] {
  const out: BotWireMsg[] = [];
  const stepsBetween = (start: number, end: number): BotWireMsg[] => {
    const rows: BotWireMsg[] = [];
    for (let i = start; i < end; i++) {
      const row = stepRow(all[i]!);
      if (row) rows.push(row);
    }
    return capStepRows(rows);
  };
  for (let pos = fromPos; pos < toPos; pos++) {
    const at = idx[pos]!;
    const prev = pos > 0 ? idx[pos - 1]! + 1 : 0;
    out.push(...stepsBetween(prev, at));
    out.push(slimBotMsg(all[at]!));
  }
  if (tail && toPos === idx.length) {
    const last = idx.length ? idx[idx.length - 1]! + 1 : 0;
    out.push(...stepsBetween(last, all.length));
  }
  return out;
}

/**
 * Initial window for a bot/group tab: last N conversational msgs plus their
 * step trail (not a raw tool-storm suffix). historyTotal / historyFrom count
 * conversational msgs only.
 */
export function selectBotWireWindow(
  messages: BotWireMsg[],
  maxCount = MAX_BOT_WIRE_MESSAGES,
): { messages: BotWireMsg[]; historyTotal: number; historyFrom: number } {
  const all = Array.isArray(messages) ? messages : [];
  const idx = botConvoIndex(all);
  const historyTotal = idx.length;
  if (!historyTotal) {
    // A brand-new turn can have activity before any text exists.
    return { messages: wireRows(all, idx, 0, 0, true), historyTotal: 0, historyFrom: 0 };
  }
  const cap = Math.max(1, maxCount);
  let from = Math.max(0, historyTotal - cap);
  let slice = wireRows(all, idx, from, historyTotal, true);
  while (JSON.stringify(slice).length > MAX_BOT_WIRE_BYTES && historyTotal - from > 8) {
    from += 1;
    slice = wireRows(all, idx, from, historyTotal, true);
  }
  return { messages: slice, historyTotal, historyFrom: from };
}

export function slimBotTabsForClient<T extends BotWireTab>(
  tabs: T[],
): Array<T & { historyTotal: number; historyFrom: number }> {
  return tabs.map((tab) => {
    const messages = Array.isArray(tab.messages) ? tab.messages : [];
    const win = selectBotWireWindow(messages);
    return {
      ...tab,
      messages: win.messages,
      historyTotal: win.historyTotal,
      historyFrom: win.historyFrom,
    };
  });
}

/**
 * Page older conversational messages (with their step trail). `beforeId` is a
 * message id already on the client — usually its oldest row, which may be a
 * step row.
 */
export function historySliceForBots(
  messages: BotWireMsg[],
  beforeId: string,
  limit: number,
): { messages: BotWireMsg[]; total: number; done: boolean } {
  const all = Array.isArray(messages) ? messages : [];
  const idx = botConvoIndex(all);
  const total = idx.length;
  const size = Math.min(50, Math.max(1, Math.floor(limit) || 50));
  let end = total;
  if (beforeId) {
    const beforePos = idx.findIndex((i) => all[i!]?.id === beforeId);
    if (beforePos < 0) {
      // beforeId is a step row (or a synthetic ":more" row): its leading
      // conversational message is the first one at or after it, and that one
      // is already on the client — page strictly before it.
      const bareId = beforeId.replace(/:more$/, "");
      const fullIdx = all.findIndex((m) => m.id === bareId);
      if (fullIdx < 0) return { messages: [], total, done: true };
      let pos = 0;
      while (pos < idx.length && idx[pos]! < fullIdx) pos += 1;
      end = pos;
    } else {
      end = beforePos;
    }
  }
  const start = Math.max(0, end - size);
  return {
    messages: wireRows(all, idx, start, end, false),
    total,
    done: start === 0,
  };
}
