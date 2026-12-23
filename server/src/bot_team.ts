/**
 * Home Base Bots — team engine.
 *
 * Makes seatmates behave like colleagues instead of one model voicing a cast:
 *
 *   - Team rooms: every member is its own agent (own workspace, memory, model,
 *     and a private "seat" session for the room). The engine decides who is
 *     up, runs members in parallel, posts each reply under that bot's name,
 *     and keeps going through handoffs, peer review, and wrap-up until the
 *     work settles or the collaboration budget for the message is spent.
 *   - Direct messages between bots (hand off, or wait for the answer).
 *   - Self-scheduled follow-ups, so a commitment does not get dropped.
 *   - A separate double-check pass after substantive work (reasoning depth max).
 *
 * The room transcript lives in the group's chat tab, so the Bots wire, history
 * paging, durability flush, and Clear-chats all keep working. Nothing here can
 * leave a chat "working" forever: every turn is bounded, failures are posted
 * as visible notes, and room state is rebuilt idle after a restart.
 */
import { saveBotAttachments, type ChatFileRef } from "./bot_attachments";
import { normalizeShares, type ChatShare } from "./bot_share";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR, ensureRuntimeDirs } from "./config";
import { appendTrace } from "./trace";
import { pushNotification } from "./notifications";
import {
  BOT_LEVEL_MAX,
  collabPolicy,
  collabRoomLines,
  depthPolicy,
  depthProtocolLines,
  pickDepthModelParams,
  type CollabPolicy,
} from "./bot_levels";
import { isBotProjectId, stepFromTool, type BotStep } from "./bot_chat_wire";
import { botPassGate } from "./bot_spend";
import {
  appendBotWorkLog,
  buildGroupPromptContext,
  ensureGroupSeat,
  findBotByProjectId,
  isFloorManagerWorkspacePath,
  findBotGroupByChat,
  findBotGroupBySeat,
  getBot,
  getBotGroup,
  getBotsSettings,
  groupMembers,
  listBotRoster,
  resolveBotChatMode,
  resolveBotModel,
  resolveGroupLead,
  verifyPassOn,
  type BotGroup,
  type BotProfile,
} from "./bots";
import {
  broadcastCursor,
  cancelRun,
  cursorConfigured,
  getLastCursorRunError,
  getWorkspace,
  isCursorChatRunning,
  listSdkModelCatalog,
  normalizeChatImages,
  onCursorRunSettled,
  raceTimeout,
  saveChatWorkspace,
  setChatExternallyRunning,
  startCursorRun,
  subscribeCursor,
  touchCursorRunActivity,
  type ChatImage,
  type ChatMsg,
  type ChatTab,
  type CursorRunSettled,
  type ModelParamValue,
} from "./cursor";

const TEXT_ROLES = new Set(["assistant", "ask", "debug", "plan"]);
const MAX_CARD_STEPS = 80;
const TRANSCRIPT_MAX_MESSAGES = 40;
const FOLLOWUP_TICK_MS = 15_000;
const MIN_FOLLOWUP_MS = 60_000;
const MAX_FOLLOWUP_MS = 7 * 86_400_000;
const ROOM_HEARTBEAT_MS = 5_000;

function turnMaxMs(): number {
  const raw = Number(process.env.HOMEBASE_BOT_TURN_MAX_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 90 * 60_000;
}

/**
 * How long a bot blocks on a teammate's answer before carrying on. Kept under
 * the run stall watchdog (20 min) so waiting can never trip it.
 */
function dmWaitMs(): number {
  const raw = Number(process.env.HOMEBASE_BOT_DM_WAIT_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 12 * 60_000;
}

function newId(bytes = 6): string {
  return randomBytes(bytes).toString("hex");
}

function oneLine(text: unknown, max: number): string {
  const t = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, Math.max(1, max - 1))}…` : t;
}

function clip(text: string, max: number): string {
  const t = String(text || "").trim();
  return t.length > max ? `${t.slice(0, max)}\n…[trimmed]` : t;
}

/* ------------------------------------------------------------------ */
/* Mentions                                                            */
/* ------------------------------------------------------------------ */

export type MentionMember = { id: string; name: string; slug?: string };

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function firstToken(name: string): string {
  return name.trim().split(/\s+/)[0] || "";
}

function hasUniqueFirstToken(member: MentionMember, members: MentionMember[]): boolean {
  const first = firstToken(member.name).toLowerCase();
  if (!first) return false;
  return !members.some(
    (m) => m.id !== member.id && firstToken(m.name).toLowerCase() === first,
  );
}

function mentionAliases(member: MentionMember, members: MentionMember[]): string[] {
  const name = member.name.trim();
  const out = new Set<string>();
  if (name) {
    out.add(name);
    out.add(name.replace(/\s+/g, ""));
    out.add(name.replace(/\s+/g, "-"));
    out.add(name.replace(/\s+/g, "_"));
  }
  if (member.slug) out.add(member.slug);
  const first = firstToken(name);
  if (first.length >= 2 && hasUniqueFirstToken(member, members)) out.add(first);
  return [...out].filter(Boolean);
}

/**
 * Who a message addresses.
 *   - `@Name` (also `@Name-With-Dashes`, slug, or a unique first name) and
 *     `@everyone` / `@all` / `@team`.
 *   - With `bareNames` (operator messages only): "Name, …", "Name: …" or
 *     "Name can you …" at the start of a sentence. Bots must use `@` so that
 *     merely talking about a teammate never wakes them.
 */
export function parseMentions(
  text: string,
  members: MentionMember[],
  opts: { bareNames?: boolean } = {},
): { ids: string[]; everyone: boolean } {
  let src = String(text || "");
  const everyone =
    /(^|[^\w@])@(everyone|all|team|here)\b/i.test(src) ||
    // The operator greeting the whole room: "Team, …", "Hey everyone: …", "Hi all, …".
    (opts.bareNames === true &&
      /(^|[.!?\n]\s*)(?:(?:hey|hi|hello|ok|okay|morning|good morning|yo)[,]?\s+)?(?:everyone|everybody|team|all|guys|folks|y'all|you all|all of you)\s*[,:]/i.test(
        src,
      ));
  const hits = new Set<string>();

  // Longest alias first, blanking what matched, so "@QA Manager" never also
  // matches a separate bot called "QA".
  const pairs = members
    .flatMap((m) => mentionAliases(m, members).map((alias) => ({ alias, id: m.id })))
    .sort((a, b) => b.alias.length - a.alias.length);
  for (const { alias, id } of pairs) {
    const re = new RegExp(`(^|[^\\w@])@${escapeRe(alias)}(?![\\w-])`, "gi");
    let found = false;
    src = src.replace(re, (whole, lead: string) => {
      found = true;
      return `${lead}${" ".repeat(whole.length - lead.length)}`;
    });
    if (found) hits.add(id);
  }

  if (opts.bareNames) {
    for (const m of members) {
      if (hits.has(m.id)) continue;
      const names = [m.name.trim()];
      const first = firstToken(m.name);
      if (first.length >= 3 && first !== m.name.trim() && hasUniqueFirstToken(m, members)) {
        names.push(first);
      }
      for (const name of names) {
        if (name.length < 2) continue;
        const re = new RegExp(
          `(^|[.!?\\n]\\s*)(?:(?:hey|hi|hello|ok|okay|yo|thanks|thank you|and)[,]?\\s+)?` +
            `${escapeRe(name)}(?:\\s*[,:]|\\s+(?:can|could|please|pls|will|would)\\b)`,
          "i",
        );
        if (re.test(String(text || ""))) {
          hits.add(m.id);
          break;
        }
      }
    }
  }

  // Keep roster order so "who goes first" is stable.
  return { ids: members.filter((m) => hits.has(m.id)).map((m) => m.id), everyone };
}

/** The text after `Next:` on one of a message's last 3 lines, or null. */
export function closingNextLine(text: string): string | null {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 3; i--) {
    const m = /^[>*_`\s-]*next\s*[:：]\s*(.+)$/i.exec(lines[i]!);
    if (m) return m[1]!;
  }
  return null;
}

/**
 * Who a message hands the next step to, from its closing
 * `Next: <owner> — <what>` line (see ROOM_HANDOFF_LINES). "operator", "none"
 * and names outside the room match nobody.
 */
export function parseNextOwners(text: string, members: MentionMember[]): string[] {
  const next = closingNextLine(text);
  if (next === null) return [];
  const owner = next.split(/\s+[—–-]\s+|\s*[—–]\s*/)[0] || "";
  const names = owner
    .replace(/[*_`]/g, "")
    .split(/\s*(?:,|&|\+|\/|\band\b)\s*/i)
    .map((n) => n.trim().replace(/^@/, "").replace(/[.!?:]+$/, "").toLowerCase())
    .filter(Boolean);
  if (!names.length) return [];
  const hits = new Set<string>();
  for (const member of members) {
    const aliases = mentionAliases(member, members).map((a) => a.toLowerCase());
    if (names.some((n) => aliases.includes(n))) hits.add(member.id);
  }
  return members.filter((x) => hits.has(x.id)).map((x) => x.id);
}

/** A bot replying `[[pass]]` has nothing to add; nothing is posted. */
export function isPassReply(text: string): boolean {
  const t = String(text || "").trim();
  if (!t) return false;
  return /^[\s*_`"'.]*\[\[?\s*pass\s*\]?\]?[\s*_`"'.]*$/i.test(t) && /pass/i.test(t) && t.length <= 24;
}

/** While streaming: text that may still turn out to be `[[pass]]` is held back. */
function couldBecomePass(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (!t) return true;
  return "[[pass]]".startsWith(t) || "[pass]".startsWith(t);
}

/* ------------------------------------------------------------------ */
/* Model effort by reasoning depth                                     */
/* ------------------------------------------------------------------ */

type CatalogModel = {
  id: string;
  aliases?: string[];
  parameters?: Array<{ id: string; values?: Array<{ value: string }> }>;
};

let modelCatalog: { at: number; models: CatalogModel[] } | null = null;
let modelCatalogFlight: Promise<CatalogModel[]> | null = null;
const MODEL_CATALOG_TTL_MS = 10 * 60_000;
/** Longest a send waits for the very first catalog fetch. */
const MODEL_CATALOG_WAIT_MS = 2_500;

/**
 * Model catalog (ids + tunable parameters), cached. A send is never held up
 * by it: a stale copy is used while a refresh runs in the background, and the
 * very first fetch is only waited on briefly before falling back to the
 * model's own default effort.
 */
async function loadModelCatalog(): Promise<CatalogModel[]> {
  if (modelCatalog && Date.now() - modelCatalog.at < MODEL_CATALOG_TTL_MS) {
    return modelCatalog.models;
  }
  if (!cursorConfigured()) return [];
  if (!modelCatalogFlight) {
    modelCatalogFlight = (async () => {
      try {
        const models = await listSdkModelCatalog();
        // An empty answer is more likely a hiccup than a real empty catalog.
        if (models.length || !modelCatalog) modelCatalog = { at: Date.now(), models };
        return modelCatalog.models;
      } catch (e) {
        appendTrace(
          "warn",
          `bot model catalog: ${e instanceof Error ? e.message : String(e)}`,
          "bots",
        );
        return modelCatalog?.models || [];
      } finally {
        modelCatalogFlight = null;
      }
    })();
  }
  if (modelCatalog) return modelCatalog.models;
  return raceTimeout(modelCatalogFlight, MODEL_CATALOG_WAIT_MS, () => []);
}

/** Test seam: a fixed model catalog (null = back to the real one). */
export function _setModelCatalogForTests(models: CatalogModel[] | null): void {
  modelCatalog = models ? { at: Date.now(), models } : null;
}

/**
 * Model parameters for the operator's reasoning-depth setting. Only applies
 * when the picked model exposes an effort-style parameter; "auto" and
 * variant ids (which already encode their effort) run as they are.
 */
export async function resolveBotModelParams(
  model: string,
): Promise<ModelParamValue[] | undefined> {
  const id = String(model || "").trim();
  if (!id || id.toLowerCase() === "auto") return undefined;
  try {
    const catalog = await loadModelCatalog();
    const entry = catalog.find((m) => m.id === id);
    if (!entry) return undefined;
    return pickDepthModelParams(entry.parameters, getBotsSettings().reasoningDepth);
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------ */
/* Turn runner (one agent run for one bot)                             */
/* ------------------------------------------------------------------ */

export type TurnResult = {
  status: "done" | "error" | "cancelled";
  text: string;
  steps: BotStep[];
  error?: string;
};

export type TurnContext = {
  bot: BotProfile;
  projectId: string;
  chatId: string;
  prompt: string;
  images?: ChatImage[];
  model: string;
  modelParams?: ModelParamValue[];
  mode: string;
  sourceLabel: string;
  /** Full text of the reply so far (the current segment). */
  onText: (text: string) => void;
  onStep: (step: BotStep) => void;
  onPhase: (phase: string) => void;
  signal: AbortSignal;
};

export type TurnRunner = (ctx: TurnContext) => Promise<TurnResult>;

function lastUserIndex(tab: ChatTab): number {
  for (let i = tab.messages.length - 1; i >= 0; i--) {
    if (tab.messages[i]!.role === "user") return i;
  }
  return -1;
}

/** The bot's final answer for the turn that started at the last user message. */
function finalAnswerText(tab: ChatTab | undefined): string {
  if (!tab) return "";
  const start = lastUserIndex(tab) + 1;
  for (let i = tab.messages.length - 1; i >= start; i--) {
    const m = tab.messages[i]!;
    if (TEXT_ROLES.has(m.role) && String(m.text || "").trim()) return String(m.text).trim();
  }
  return "";
}

/** Activity trail for the turn that started at the last user message. */
function turnSteps(tab: ChatTab | undefined): BotStep[] {
  if (!tab) return [];
  const out: BotStep[] = [];
  for (let i = lastUserIndex(tab) + 1; i < tab.messages.length; i++) {
    const m = tab.messages[i]!;
    if (m.role === "tool" && m.tool) out.push(stepFromTool(m.tool, m.id));
  }
  return out;
}

/** Work that changes something or drives the browser — worth a review / double-check. */
export function isSubstantiveWork(steps: BotStep[]): boolean {
  return steps.some(
    (s) =>
      s.kind === "shell" ||
      s.kind === "edit" ||
      (s.kind === "browser" && !/^(Read the page|Check the browser|Take a screenshot)/.test(s.label)),
  );
}

/** Default runner: a real Cursor agent run in the bot's own chat. */
const cursorTurnRunner: TurnRunner = async (ctx) => {
  if (!cursorConfigured()) {
    return {
      status: "error",
      text: "",
      steps: [],
      error: "Cursor API key not set — add it in Settings.",
    };
  }
  if (ctx.signal.aborted) return { status: "cancelled", text: "", steps: [] };

  const steps: BotStep[] = [];
  const upsertStep = (step: BotStep) => {
    const at = steps.findIndex((s) => s.id === step.id);
    if (at >= 0) steps[at] = step;
    else steps.push(step);
    ctx.onStep(step);
  };

  let segment = "";
  let segmentMsgId = "";
  let streamError = "";
  /** Text that was followed by more work is narration, not the answer. */
  const demoteSegment = () => {
    const text = segment.trim();
    if (text && !isPassReply(text)) {
      upsertStep({
        id: `note-${segmentMsgId || newId(4)}`,
        kind: "note",
        label: oneLine(text, 200),
        status: "done",
      });
    }
    segment = "";
    segmentMsgId = "";
    ctx.onText("");
  };

  const onEvent = (raw: unknown) => {
    const ev = raw as Record<string, unknown>;
    if (!ev || typeof ev !== "object" || String(ev.chatId || "") !== ctx.chatId) return;
    const type = String(ev.type || "");
    if (type === "text-delta" || type === "text-snapshot") {
      const msgId = String(ev.msgId || "");
      if (segmentMsgId && msgId && msgId !== segmentMsgId) demoteSegment();
      if (msgId) segmentMsgId = msgId;
      segment = type === "text-snapshot" ? String(ev.text || "") : segment + String(ev.text || "");
      ctx.onPhase("writing");
      ctx.onText(segment);
      return;
    }
    if (type === "thinking-delta" || type === "thinking-snapshot") {
      ctx.onPhase("thinking");
      return;
    }
    if (type === "tool-delta" || type === "task-delta") {
      if (segment.trim()) demoteSegment();
      const step = ev.step as BotStep | undefined;
      if (step?.id) upsertStep(step);
      ctx.onPhase("working");
      return;
    }
    if (type === "error") {
      streamError = String(ev.error || ev.message || "Run failed");
    }
  };
  // Internal: seat-chat events are hidden from browser clients, not from us.
  const unsub = subscribeCursor(ctx.projectId, onEvent, { internal: true });

  const onAbort = () => {
    void cancelRun(ctx.projectId, ctx.chatId).catch(() => undefined);
  };
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  const hardCap = setTimeout(() => {
    streamError = "Turn took too long and was stopped.";
    void cancelRun(ctx.projectId, ctx.chatId).catch(() => undefined);
  }, turnMaxMs());

  try {
    await startCursorRun(ctx.projectId, {
      chatId: ctx.chatId,
      prompt: ctx.prompt,
      model: ctx.model,
      modelParams: ctx.modelParams,
      mode: ctx.mode,
      cwd: ctx.bot.workspacePath,
      images: ctx.images,
      source: "system",
      sourceLabel: ctx.sourceLabel,
      queueIfBusy: false,
      quiet: true,
    });
  } catch (e) {
    streamError = streamError || (e instanceof Error ? e.message : String(e));
  } finally {
    clearTimeout(hardCap);
    ctx.signal.removeEventListener("abort", onAbort);
    unsub();
  }

  const tab = getWorkspace(ctx.projectId).tabs.find((t) => t.id === ctx.chatId);
  const text = finalAnswerText(tab) || segment.trim();
  // Live order (notes interleaved with tools), with each tool's final status
  // taken from the transcript — the authoritative record of what ran.
  const settled = new Map(turnSteps(tab).map((s) => [s.id, s] as const));
  const finalSteps: BotStep[] = [];
  for (const s of steps) {
    // Narration that turned out to be the answer is the message, not a step.
    if (s.kind === "note" && oneLine(s.label, 200) === oneLine(text, 200)) continue;
    finalSteps.push(settled.get(s.id) || (s.status === "running" ? { ...s, status: "stopped" } : s));
    settled.delete(s.id);
  }
  finalSteps.push(...settled.values());

  if (ctx.signal.aborted) return { status: "cancelled", text, steps: finalSteps };
  const error = streamError || getLastCursorRunError(ctx.projectId, ctx.chatId) || "";
  if (error) return { status: "error", text, steps: finalSteps, error };
  return { status: "done", text, steps: finalSteps };
};

let turnRunner: TurnRunner = cursorTurnRunner;

/* ------------------------------------------------------------------ */
/* Rooms                                                               */
/* ------------------------------------------------------------------ */

export type WakeReason =
  | "operator"
  | "mention"
  | "reply"
  | "peer"
  | "review"
  | "wrapup"
  | "followup"
  | "dm"
  | "handover"
  | "discuss";

type Wake = {
  botId: string;
  reason: WakeReason;
  /** How the operator addressed this bot. */
  addressed?: "direct" | "everyone" | "lead";
  fromBot?: { id: string; name: string };
  note?: string;
  images?: ChatImage[];
  /**
   * Everyone asked in the same message. When one of them reports real work,
   * the others who already answered are woken — their part may have been
   * waiting on it ("@Dev fix it, @QA verify after").
   */
  cohort?: string[];
  /**
   * Turns held from a budget pause. The bot answering the operator's next
   * message decides whether they resume or are dropped (see settleHeld).
   */
  held?: HeldWake[];
};

/** A queued turn kept across a budget pause (no images: they are not persisted). */
type HeldWake = Pick<Wake, "botId" | "reason" | "fromBot" | "note">;

type ActiveTurn = {
  botId: string;
  wakes: Wake[];
  abort: AbortController;
  interrupted: boolean;
  startedAt: number;
  phase: string;
  cardId: string;
};

type Room = {
  groupId: string;
  queue: Wake[];
  active: Map<string, ActiveTurn>;
  /** Bot turns spent since the operator's last message. */
  turnsUsed: number;
  spoke: Set<string>;
  passed: Set<string>;
  /** Bots whose work no teammate has checked yet → when they posted it. */
  unreviewed: Map<string, number>;
  /**
   * A teammate's work landed while this bot was still mid-turn on the same
   * request: once its turn ends it is woken to pick up from that work.
   */
  handoverOwed: Map<string, { id: string; name: string }>;
  /**
   * Bots that changed something this cycle. They produced their part; a
   * teammate's report does not send them back to work unless they are
   * @mentioned (only those who were waiting or merely checking get picked up).
   */
  producers: Set<string>;
  lastWorkerId: string | null;
  peersOffered: boolean;
  wrapUpDone: boolean;
  cycles: number;
  pairHops: Map<string, number>;
  /**
   * Bot → teammates whose replies were posted while it was mid-turn, so its
   * own reply was written without them. Cleared when it next reads the room.
   */
  missed: Map<string, Set<string>>;
  /** When each bot last posted a reply this epoch, and who woke it for that turn. */
  lastPostAt: Map<string, { at: number; from: Set<string> }>;
  /** Bots already resumed once after a stalled turn; cleared when they finish one. */
  stallResumed: Set<string>;
  discussRounds: number;
  /** When each bot last read the room (for marking what is new to it). */
  seenAt: Map<string, number>;
  pumping: boolean;
  stop: boolean;
  /** Turns that were waiting when the budget ran out, until the operator settles them. */
  held: HeldWake[];
  /** The "Paused here" note that lists (and persists) `held`. */
  heldNoteId: string | null;
  version: number;
  kick: (() => void) | null;
  idleWaiters: Array<() => void>;
};

const rooms = new Map<string, Room>();

function roomTab(group: BotGroup): ChatTab {
  const tab = getWorkspace(group.projectId).tabs.find((t) => t.id === group.chatId);
  if (!tab) throw new Error(`Team room chat is missing for "${group.name}"`);
  return tab;
}

function getRoom(group: BotGroup): Room {
  let room = rooms.get(group.id);
  if (room) return room;
  room = {
    groupId: group.id,
    queue: [],
    active: new Map(),
    turnsUsed: 0,
    spoke: new Set(),
    passed: new Set(),
    unreviewed: new Map(),
    handoverOwed: new Map(),
    producers: new Set(),
    lastWorkerId: null,
    peersOffered: false,
    wrapUpDone: false,
    cycles: 0,
    pairHops: new Map(),
    missed: new Map(),
    lastPostAt: new Map(),
    stallResumed: new Set(),
    discussRounds: 0,
    seenAt: new Map(),
    pumping: false,
    stop: false,
    held: [],
    heldNoteId: null,
    version: 0,
    kick: null,
    idleWaiters: [],
  };
  rooms.set(group.id, room);
  // First touch since boot: nothing is running, so any card still marked
  // "working" was cut off by a restart — never show it as live. Turns held by
  // a budget pause are restored so a restart does not lose them.
  try {
    const tab = roomTab(group);
    let dirty = false;
    for (const m of tab.messages) {
      if (m.roomHeld?.length) {
        room.held = m.roomHeld.map((h) => ({ ...h, reason: h.reason as WakeReason }));
        room.heldNoteId = m.id;
      }
      if (m.turn?.status === "working") {
        m.turn = { ...m.turn, status: "interrupted", endedAt: m.turn.endedAt || Date.now() };
        delete m.turn.phase;
        m.streaming = false;
        dirty = true;
      }
    }
    if (dirty) saveChatWorkspace(group.projectId, { now: true });
  } catch {
    /* room chat may not exist yet */
  }
  return room;
}

function bump(room: Room): void {
  room.version += 1;
  const kick = room.kick;
  room.kick = null;
  kick?.();
}

function resetEpoch(room: Room): void {
  room.turnsUsed = 0;
  room.spoke.clear();
  room.passed.clear();
  room.unreviewed.clear();
  room.handoverOwed.clear();
  room.producers.clear();
  room.lastWorkerId = null;
  room.peersOffered = false;
  room.wrapUpDone = false;
  room.cycles = 0;
  room.pairHops.clear();
  room.missed.clear();
  room.lastPostAt.clear();
  room.discussRounds = 0;
  room.stop = false;
}

/**
 * A reply just landed in the room. Teammates whose turns overlapped this one
 * wrote without it: those still mid-turn, and those who already posted after
 * this turn began (neither side saw the other's reply). Strictly one-after-
 * the-other turns never count, and neither does an ask and its answer (the
 * asker is woken for the answer by the follow-up path instead).
 */
function noteMissedBy(room: Room, authorId: string, turn: ActiveTurn): void {
  const authorFrom = new Set(turn.wakes.map((w) => w.fromBot?.id || "").filter(Boolean));
  const add = (botId: string, from: Set<string>) => {
    if (botId === authorId || authorFrom.has(botId) || from.has(authorId)) return;
    const set = room.missed.get(botId) || new Set<string>();
    set.add(authorId);
    room.missed.set(botId, set);
  };
  for (const [otherId, other] of room.active) {
    add(otherId, new Set(other.wakes.map((w) => w.fromBot?.id || "").filter(Boolean)));
  }
  for (const [otherId, last] of room.lastPostAt) {
    if (!room.active.has(otherId) && last.at > turn.startedAt) add(otherId, last.from);
  }
  room.lastPostAt.set(authorId, { at: Date.now(), from: authorFrom });
}

export const STALL_RESUME_NOTE =
  "your last run in this room stopped after no activity before it finished. " +
  "Pick up where you left off and post your result";

/** The bot inactivity watchdog's error (see the stall branch in cursor.ts). */
export function isStallError(error: string | undefined): boolean {
  return /bot inactivity timer/i.test(String(error || ""));
}

function sameWake(a: HeldWake, b: HeldWake): boolean {
  return (
    a.botId === b.botId &&
    a.reason === b.reason &&
    (a.fromBot?.id || "") === (b.fromBot?.id || "") &&
    (a.note || "") === (b.note || "")
  );
}

function enqueue(room: Room, wake: Wake): void {
  if (!room.queue.some((w) => sameWake(w, wake))) room.queue.push(wake);
}

const MAX_HELD = 12;

/** A bare "continue": the operator just wants the held turns to go on. */
export function isContinueMessage(text: string): boolean {
  return /^\s*(continue|keep going|go on|go ahead|carry on|resume|proceed)\s*[.!]*\s*$/i.test(
    String(text || ""),
  );
}

/** The `Queue: keep|drop` line a bot deciding on held turns closes with, taken out of its reply. */
export function takeQueueLine(text: string): { text: string; queue: "keep" | "drop" | null } {
  const lines = String(text || "").trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 4; i--) {
    const m = /^[>*_`\s-]*queue\s*[:：][*_`\s]*(keep|drop)\b/i.exec(lines[i]!.trim());
    if (!m) continue;
    lines.splice(i, 1);
    return { text: lines.join("\n").trim(), queue: m[1]!.toLowerCase() as "keep" | "drop" };
  }
  return { text: lines.join("\n"), queue: null };
}

const HELD_REASON: Record<WakeReason, string> = {
  operator: "your message",
  mention: "mentioned",
  reply: "reply",
  peer: "asked",
  review: "review",
  wrapup: "wrap-up",
  followup: "follow-up",
  dm: "direct message",
  handover: "handover",
  discuss: "discussion",
};

function describeHeld(group: BotGroup, held: HeldWake[], withNotes: boolean): string[] {
  const names = new Map(groupMembers(group).map((m) => [m.id, m.name]));
  return held.map((h) => {
    const from = h.fromBot ? ` by ${h.fromBot.name}` : "";
    const note = withNotes && h.note ? `: ${oneLine(h.note, 160)}` : "";
    return `${names.get(h.botId) || "a teammate"} (${HELD_REASON[h.reason] || h.reason}${from})${note}`;
  });
}

function heldNote(room: Room, group: BotGroup): ChatMsg | undefined {
  return room.heldNoteId ? roomTab(group).messages.find((m) => m.id === room.heldNoteId) : undefined;
}

function saveHeldNote(group: BotGroup, msg: ChatMsg): void {
  roomTab(group).updatedAt = Date.now();
  saveChatWorkspace(group.projectId, { now: true });
  roomEvent(group, { type: "room-msg", msg });
}

/**
 * Write the room's "Paused here" note, carrying the held turns so a restart keeps them.
 * The note is reused while it is still the last message, otherwise a new one is posted.
 */
function writeHeldNote(room: Room, group: BotGroup, text: string): void {
  try {
    const tab = roomTab(group);
    let msg = heldNote(room, group);
    if (msg && tab.messages[tab.messages.length - 1] !== msg) {
      delete msg.roomHeld;
      saveHeldNote(group, msg);
      msg = undefined;
    }
    if (!msg) {
      msg = { id: newId(), role: "system", text: "", at: Date.now(), note: "info" };
      tab.messages.push(msg);
      room.heldNoteId = msg.id;
    }
    msg.text = oneLine(text, 600);
    if (room.held.length) msg.roomHeld = room.held.map((h) => ({ ...h }));
    else delete msg.roomHeld;
    saveHeldNote(group, msg);
  } catch {
    /* room chat may be gone */
  }
}

/** The budget ran out with turns still queued: keep them for the operator's next message. */
function holdQueue(room: Room, group: BotGroup, policy: CollabPolicy): void {
  for (const w of room.queue) {
    const h: HeldWake = {
      botId: w.botId,
      reason: w.reason,
      ...(w.fromBot ? { fromBot: w.fromBot } : {}),
      ...(w.note ? { note: w.note } : {}),
    };
    if (!room.held.some((x) => sameWake(x, h))) room.held.push(h);
  }
  room.held = room.held.slice(-MAX_HELD);
  const paused =
    `Paused here: the team used its ${policy.maxTurns} turns for this message ` +
    `(Collaboration is ${policy.level}/${BOT_LEVEL_MAX}).`;
  writeHeldNote(
    room,
    group,
    room.held.length
      ? `${paused} Waiting: ${describeHeld(group, room.held, false).join(", ")}. ` +
          `Send "continue" to pick these up, or tell the team what to do instead.`
      : `${paused} Send a message to continue.`,
  );
}

/** Forget the held turns. False when the pause note is gone too (the chat was cleared). */
function clearHeld(room: Room, group: BotGroup): boolean {
  room.held = [];
  try {
    const msg = heldNote(room, group);
    room.heldNoteId = null;
    if (!msg) return false;
    delete msg.roomHeld;
    saveHeldNote(group, msg);
    return true;
  } catch {
    room.heldNoteId = null;
    return false;
  }
}

/** Resume (keep) or cancel (drop) the turns held from a budget pause. */
function settleHeld(room: Room, group: BotGroup, decision: "keep" | "drop"): void {
  const held = room.held;
  if (!held.length) return;
  const who = describeHeld(group, held, false).join(", ");
  clearHeld(room, group);
  if (decision === "drop") {
    postRoomNote(group, `Dropped the turns held from the pause: ${who}.`);
    return;
  }
  for (const h of held) enqueue(room, { ...h });
  postRoomNote(group, `Picking the turns held from the pause back up: ${who}.`);
}

function roomEvent(group: BotGroup, payload: Record<string, unknown>): void {
  broadcastCursor(group.projectId, { ...payload, chatId: group.chatId });
}

function roomStatePayload(room: Room): Record<string, unknown> {
  const policy = collabPolicy(getBotsSettings().collabLevel);
  return {
    type: "room-state",
    busy: room.pumping,
    working: [...room.active.values()].map((t) => ({
      botId: t.botId,
      msgId: t.cardId,
      phase: t.phase,
      since: t.startedAt,
    })),
    queued: [...new Set(room.queue.map((w) => w.botId))],
    turnsUsed: room.turnsUsed,
    maxTurns: policy.maxTurns,
    at: Date.now(),
  };
}

function broadcastRoomState(room: Room): void {
  const group = getBotGroup(room.groupId);
  if (!group) return;
  roomEvent(group, roomStatePayload(room));
}

function postRoomNote(group: BotGroup, text: string, note: "info" | "error" = "info"): void {
  try {
    const tab = roomTab(group);
    const msg: ChatMsg = {
      id: newId(),
      role: "system",
      text: oneLine(text, 600),
      at: Date.now(),
      note,
    };
    tab.messages.push(msg);
    tab.updatedAt = Date.now();
    saveChatWorkspace(group.projectId, { now: true });
    roomEvent(group, { type: "room-msg", msg });
  } catch {
    /* ignore */
  }
}

/** First-party job-done (or other system) note into a team room by group id. */
export function postRoomSystemNote(
  groupId: string,
  text: string,
  note: "info" | "error" = "info",
): { ok: boolean; error?: string } {
  const group = getBotGroup(groupId);
  if (!group) return { ok: false, error: "group not found" };
  postRoomNote(group, text, note);
  return { ok: true };
}

/** Bot→operator share cards into the team room the caller is seated in. */
export function postTeamShare(input: {
  projectId: string;
  chatId: string;
  text?: string;
  shares: ChatShare[];
}): {
  ok: boolean;
  shares?: ChatShare[];
  chatId?: string;
  projectId?: string;
  room?: boolean;
  error?: string;
} {
  const seat = findBotGroupBySeat(input.projectId, input.chatId);
  if (!seat) {
    return { ok: false, error: "not in a team room seat" };
  }
  const shares = normalizeShares(input.shares);
  if (!shares.length) return { ok: false, error: "no valid shares" };
  const { group, botId } = seat;
  const bot = getBot(botId);
  if (!bot) return { ok: false, error: "bot not found" };
  const room = getRoom(group);
  const tab = roomTab(group);
  const caption = String(input.text || "").trim();
  const msg: ChatMsg = {
    id: newId(),
    role: "assistant",
    text: clip(
      caption || (shares[0]?.kind === "link" ? "Shared a link" : "Shared a file"),
      4000,
    ),
    at: Date.now(),
    bot: { id: bot.id, name: bot.name },
    shares,
    turn: { status: "done", reason: "update", startedAt: Date.now(), endedAt: Date.now() },
  };
  const live = room.active.get(bot.id)?.cardId;
  const at = live ? tab.messages.findIndex((m) => m.id === live) : -1;
  if (at >= 0) {
    msg.at = Math.max(0, (tab.messages[at]!.at || Date.now()) - 1);
    tab.messages.splice(at, 0, msg);
  } else {
    tab.messages.push(msg);
  }
  tab.updatedAt = Date.now();
  saveChatWorkspace(group.projectId, { now: true });
  roomEvent(group, { type: "room-msg", msg, before: at >= 0 ? live : undefined });
  return {
    ok: true,
    shares,
    chatId: group.chatId,
    projectId: group.projectId,
    room: true,
  };
}

/* ---------------------------- prompts ----------------------------- */

function speakerName(m: ChatMsg): string {
  if (m.role === "user") return m.fromBot?.name || "Operator";
  return m.bot?.name || "Team";
}

/** Recent room conversation as plain lines; ▸ marks what is new to this bot. */
export function roomTranscript(tab: ChatTab, sinceAt: number, selfId?: string): string {
  const convo = tab.messages.filter(
    (m) =>
      (m.role === "user" || TEXT_ROLES.has(m.role)) &&
      String(m.text || "").trim() &&
      m.note !== "verify" &&
      // A teammate's half-written message is not something to react to yet
      // (a finished answer that is only being double-checked is).
      !(m.turn?.status === "working" && m.turn.phase !== "double-checking"),
  );
  const recent = convo.slice(-TRANSCRIPT_MAX_MESSAGES);
  const lines: string[] = [];
  if (convo.length > recent.length) {
    lines.push(`(${convo.length - recent.length} earlier messages not shown)`);
  }
  recent.forEach((m, i) => {
    // A bot's message counts from when it was finished, not when its turn began:
    // work that landed while this bot was busy is new to it.
    const postedAt = m.turn?.endedAt || m.at || 0;
    const fresh = postedAt > sinceAt && m.bot?.id !== selfId;
    const budget = i >= recent.length - 12 ? 1800 : 600;
    const who = m.bot?.id && m.bot.id === selfId ? `${speakerName(m)} (you)` : speakerName(m);
    lines.push(`${fresh ? "▸ " : "  "}${who}: ${clip(String(m.text), budget)}`);
  });
  return lines.join("\n");
}

function wakeLines(wakes: Wake[], bot: BotProfile, isLead: boolean): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (line: string) => {
    if (!seen.has(line)) {
      seen.add(line);
      out.push(line);
    }
  };
  for (const w of wakes) {
    if (w.reason === "operator") {
      if (w.addressed === "direct") {
        add("The operator addressed you directly. This request is yours: own it and answer.");
      } else if (w.addressed === "everyone") {
        add(
          "The operator addressed the whole team. Answer for your own role; do not repeat what a teammate already covered.",
        );
      } else {
        add(
          isLead
            ? "The operator wrote to the room without naming anyone, and you are the lead. If it is a simple " +
                "question or something you can settle yourself, just answer it — do not turn it into a team " +
                "task. Otherwise decide who should handle it: hand it to the right teammate(s) with a clear " +
                "ask and say who owns what."
            : "The operator wrote to the room without naming anyone. Respond if this falls in your role.",
        );
      }
    } else if (w.reason === "mention") {
      add(`${w.fromBot?.name || "A teammate"} mentioned you. Do what they asked and report back.`);
    } else if (w.reason === "reply") {
      add(
        `${w.fromBot?.name || "A teammate"} responded to something you asked for. Check it against what you ` +
          `needed: build on it, say exactly what is still missing, or reply [[pass]] if nothing more is needed from you.`,
      );
    } else if (w.reason === "handover") {
      add(
        `${w.fromBot?.name || "A teammate"} has now reported on their part of the same request. ` +
          `If your part was waiting on theirs, do it now and report. If there is nothing more for ` +
          `you to do, reply [[pass]].`,
      );
    } else if (w.reason === "peer") {
      add(
        "Teammates have responded and nobody addressed you. Speak only if you add something that matters — " +
          "a risk or gap they missed, information only you have, or an offer to take a piece of the work. " +
          "Otherwise reply [[pass]].",
      );
    } else if (w.reason === "review") {
      add(
        `Peer review: ${w.note || "a teammate"} reported finished work. Verify it independently — read what ` +
          `changed, run it, check it in the shared browser. Reply with a verdict: approved (say what you ` +
          `checked), or changes needed (specific, and @mention the owner).`,
      );
    } else if (w.reason === "wrapup") {
      add(
        "Close the loop for the operator: what the team did and the result, and anything unfinished with who " +
          "owns it. If something is still open and can be finished now, @mention the owner with the concrete " +
          "next step instead of wrapping up. Keep it tight — do not repeat the whole thread.",
      );
    } else if (w.reason === "discuss") {
      add(
        `${w.note || "Teammates"} posted in the room while you were writing your last reply, so it did not ` +
          `take them into account (their messages are marked ▸). Respond in the room only if it moves the ` +
          `conversation forward: answer what was put to you, disagree or correct something, or build on it ` +
          `with something new. Do not restate what you or they already said. Otherwise reply [[pass]].`,
      );
    } else if (w.reason === "followup") {
      add(`A follow-up you scheduled is due: ${w.note || "check on your earlier commitment"}.`);
    } else if (w.reason === "dm") {
      add(
        `${w.fromBot?.name || "A teammate"} replied privately to your message:\n${clip(w.note || "", 2400)}\n` +
          `Continue your work in the room with that answer.`,
      );
    }
  }
  if (!out.length) add(`You are up, ${bot.name}.`);
  return out;
}

/**
 * 1.27 — room etiquette (Grok Bot parity): the lead answers for the room,
 * others stay silent unless addressed or they add something different, and
 * every turn that is not [[pass]] ends with who owns the next step.
 */
export const ROOM_HANDOFF_LINES: string[] = [
  "The lead speaks for the room. If you are not the lead and were not addressed, stay silent ([[pass]]) " +
    "unless you have something new or you disagree.",
  "End every message (anything but [[pass]]) with one last line: `Next: <owner> — <what wakes them>`, " +
    "for example `Next: Vera — reviews when my PR is pushed` or `Next: operator — decide on the price`. " +
    "Write `Next: none — done` when nothing is left.",
];

/** Only when bots wake each other: a `Next:` owner in the room is a handoff. */
export const ROOM_NEXT_WAKES_LINE =
  "Naming a room member as the owner on that line wakes them in this room, the same as an @mention. " +
  "Name a teammate only when they should act now; otherwise name the operator, or none.";

/**
 * Group-first: a turn that starts in a room is answered in the room. Members
 * already read it, so taking the thread private only hides it from them.
 */
export const ROOM_STAY_LINES: string[] = [
  "This room is where the conversation happens. Reply here, and talk to teammates who are in this room " +
    "by @mentioning them in your message — every member reads the room.",
  "Do not move a room conversation into private messages: do not use homebase_team_message for anyone " +
    "who is in this room (it is posted to the room anyway). Use it only for a bot outside this room, " +
    "or when the operator explicitly asks for a private message.",
  "Your one-to-one chat with the operator is separate from this room: members have not seen it, so " +
    "restate anything from it that the room needs.",
];

function heldDecisionLines(group: BotGroup, held: HeldWake[]): string[] {
  return [
    `When the team last paused (out of turns), these turns were still waiting. They are held, not lost:`,
    ...describeHeld(group, held, true).map((l) => `- ${l}`),
    `Decide from the operator's message what happens to them, and end your reply with one more line ` +
      `after your Next: line:`,
    `- \`Queue: keep\` when the work should go on: the operator wants to continue, or their message adds to it.`,
    `- \`Queue: drop\` when the operator changed direction or wants to start over.`,
    `Without that line the held turns go on.`,
  ];
}

export function buildRoomTurnPrompt(input: {
  group: BotGroup;
  bot: BotProfile;
  isLead: boolean;
  wakes: Array<Pick<Wake, "reason" | "addressed" | "fromBot" | "note" | "held">>;
  transcript: string;
  collabLevel: number;
  depthLevel: number;
}): string {
  const depth = depthPolicy(input.depthLevel);
  const collab = collabPolicy(input.collabLevel);
  const fresh = (input.transcript || "").split("\n").filter((l) => l.startsWith("▸ ")).length;
  const held = input.wakes.flatMap((w) => w.held || []);
  const lines: string[] = [
    buildGroupPromptContext(input.group.id, input.bot.id),
    ``,
    `Why you are up:`,
    ...wakeLines(input.wakes as Wake[], input.bot, input.isLead).map((l) => `- ${l}`),
    ``,
    ...(held.length ? [...heldDecisionLines(input.group, held), ``] : []),
    `--- Room conversation (latest last; ▸ = new since your last turn) ---`,
    input.transcript || "(no messages yet)",
    `--- end ---`,
    ...(fresh ? [`(${fresh} new message${fresh === 1 ? "" : "s"} for you above, marked ▸.)`] : []),
    ``,
    `How this room works:`,
    `- Your reply is posted to the room under your name. Write as yourself, in the first person. ` +
      `Do not prefix your name and do not speak for teammates — each of them answers for themselves.`,
    `- If you have nothing useful to add right now, reply with exactly [[pass]] and nothing else.`,
    ...(collab.botToBot ? ROOM_STAY_LINES.map((l) => `- ${l}`) : []),
    ...collabRoomLines(collab.level).map((l) => `- ${l}`),
    `- Do the real work with your tools in your own workspace before you say it is done, ` +
      `and report evidence (commands run, files changed, pages checked).`,
    `- For long work you may post a short progress line with homebase_team_post. ` +
      `Ask the operator in the room when you need a decision only they can make.`,
    `- Keep messages short and concrete, the way you would in a team chat.`,
    ...ROOM_HANDOFF_LINES.map((l) => `- ${l}`),
    ...(collab.botToBot ? [`- ${ROOM_NEXT_WAKES_LINE}`] : []),
    ``,
    `Thinking standard (reasoning depth ${depth.level}/${BOT_LEVEL_MAX}: ${depth.name}):`,
    ...depthProtocolLines(depth.level).map((l) => `- ${l}`),
  ];
  return lines.join("\n");
}

export const VERIFY_PROMPT =
  `[Double-check pass — not a new request]\n` +
  `Before anyone relies on what you just reported, verify it independently, as if you were reviewing ` +
  `someone else's work:\n` +
  `- Re-read the original ask and confirm every part of it is covered.\n` +
  `- Check the actual result, not your memory of it: open the files you changed, run the tests or the ` +
  `command, look at the page in the shared browser.\n` +
  `- Fix anything that is wrong or missing.\n` +
  `Then reply with ONE short message:\n` +
  `- if everything holds: "Double-checked: <what you verified>" in one or two lines, or\n` +
  `- if you changed something: what was wrong and what you fixed.\n` +
  `If your previous message was only conversation, or a quick lookup that changed nothing, there is nothing ` +
  `to verify: reply with exactly [[pass]].`;

/* ---------------------------- cards ------------------------------- */

function openCard(group: BotGroup, bot: BotProfile, reason: string, phase: string): ChatMsg {
  const tab = roomTab(group);
  const now = Date.now();
  const msg: ChatMsg = {
    id: newId(),
    role: "assistant",
    text: "",
    at: now,
    streaming: true,
    bot: { id: bot.id, name: bot.name },
    steps: [],
    turn: { status: "working", reason, startedAt: now, phase },
  };
  tab.messages.push(msg);
  tab.updatedAt = now;
  saveChatWorkspace(group.projectId);
  roomEvent(group, { type: "room-msg", msg });
  return msg;
}

/** Close a card whose turn could not run, with the reason visible in the room. */
function failCard(group: BotGroup, card: ChatMsg, detail: string): void {
  card.streaming = false;
  card.note = "error";
  card.text = `I hit a problem and could not take this turn: ${oneLine(detail, 300)}`;
  card.turn = {
    status: "error",
    reason: card.turn?.reason,
    startedAt: card.turn?.startedAt,
    endedAt: Date.now(),
  };
  saveChatWorkspace(group.projectId, { now: true });
  roomEvent(group, { type: "room-msg", msg: card });
}

function removeCard(group: BotGroup, card: ChatMsg): void {
  const tab = roomTab(group);
  const at = tab.messages.findIndex((m) => m.id === card.id);
  if (at >= 0) tab.messages.splice(at, 1);
  saveChatWorkspace(group.projectId, { now: true });
  roomEvent(group, { type: "room-remove", msgId: card.id });
}

type CardOutcome = {
  result: TurnResult;
  /** The card stayed in the room with text. */
  posted: boolean;
  pass: boolean;
  text: string;
  /** The deciding bot's call on turns held from a pause (null: it did not say). */
  queue: "keep" | "drop" | null;
};

/** Run one agent turn for a bot and stream it into its room card. */
async function runCard(
  room: Room,
  group: BotGroup,
  bot: BotProfile,
  turn: ActiveTurn,
  card: ChatMsg,
  run: {
    chatId: string;
    prompt: string;
    images?: ChatImage[];
    model: string;
    modelParams?: ModelParamValue[];
    mode: string;
  },
): Promise<CardOutcome> {
  let sent = "";
  const emitText = (text: string) => {
    if (couldBecomePass(text) && text.trim()) return;
    if (text === sent) return;
    card.text = text;
    if (sent && text.startsWith(sent)) {
      roomEvent(group, { type: "room-delta", msgId: card.id, append: text.slice(sent.length) });
    } else {
      roomEvent(group, { type: "room-delta", msgId: card.id, text, replace: true });
    }
    sent = text;
    saveChatWorkspace(group.projectId);
  };
  const emitStep = (step: BotStep) => {
    const steps = card.steps || (card.steps = []);
    const at = steps.findIndex((s) => s.id === step.id);
    if (at >= 0) steps[at] = step;
    else steps.push(step);
    if (steps.length > MAX_CARD_STEPS) steps.splice(5, steps.length - MAX_CARD_STEPS);
    roomEvent(group, { type: "room-step", msgId: card.id, step });
    saveChatWorkspace(group.projectId);
  };
  const emitPhase = (phase: string) => {
    if (turn.phase === phase) return;
    turn.phase = phase;
    if (card.turn) card.turn.phase = phase;
    broadcastRoomState(room);
  };

  let result: TurnResult;
  try {
    result = await turnRunner({
      bot,
      projectId: bot.projectId,
      chatId: run.chatId,
      prompt: run.prompt,
      images: run.images,
      model: run.model,
      modelParams: run.modelParams,
      mode: run.mode,
      sourceLabel: group.name,
      onText: emitText,
      onStep: emitStep,
      onPhase: emitPhase,
      signal: turn.abort.signal,
    });
  } catch (e) {
    result = {
      status: "error",
      text: "",
      steps: [],
      error: e instanceof Error ? e.message : String(e),
    };
  }

  const decidesHeld = turn.wakes.some((w) => w.held?.length);
  const { text, queue } = decidesHeld
    ? takeQueueLine(String(result.text || ""))
    : { text: String(result.text || "").trim(), queue: null };
  // A reply that was written in full (it closes with its Next: line) before the
  // inactivity timer fired still counts: its @mentions and handoffs are routed.
  // Anything shorter, like a progress line, is posted and the turn is resumed.
  if (
    result.status === "error" &&
    isStallError(result.error) &&
    closingNextLine(text) !== null
  ) {
    result = { ...result, status: "done" };
  }
  const pass = result.status === "done" && isPassReply(text);
  const steps = result.steps.length ? result.steps : card.steps || [];
  const empty = !text && !steps.length;
  if (pass || (empty && result.status !== "error")) {
    removeCard(group, card);
    return { result, posted: false, pass, text: "", queue };
  }

  card.streaming = false;
  card.text = text;
  card.steps = steps.slice(-MAX_CARD_STEPS);
  card.turn = {
    status:
      result.status === "done" ? "done" : result.status === "cancelled" ? "interrupted" : "error",
    reason: card.turn?.reason,
    startedAt: card.turn?.startedAt,
    endedAt: Date.now(),
  };
  if (result.status === "error") {
    card.note = "error";
    if (!card.text) {
      card.text = `I hit a problem and could not finish: ${oneLine(result.error || "unknown error", 300)}`;
    }
  }
  saveChatWorkspace(group.projectId, { now: true });
  roomEvent(group, { type: "room-msg", msg: card });
  return {
    result,
    posted: Boolean(card.text),
    pass: false,
    text: result.status === "done" ? text : "",
    queue,
  };
}

function roomMode(bot: BotProfile): string {
  const mode = resolveBotChatMode(bot);
  // Plan/Debug chat modes produce plan cards, not conversation — rooms talk.
  return mode === "ask" ? "ask" : "agent";
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function primaryReason(wakes: Wake[]): WakeReason {
  const order: WakeReason[] = [
    "operator",
    "mention",
    "dm",
    "handover",
    "reply",
    "review",
    "followup",
    "wrapup",
    "discuss",
    "peer",
  ];
  for (const r of order) if (wakes.some((w) => w.reason === r)) return r;
  return "operator";
}

async function executeTurn(
  room: Room,
  group: BotGroup,
  bot: BotProfile,
  turn: ActiveTurn,
): Promise<void> {
  const settings = getBotsSettings();
  const policy = collabPolicy(settings.collabLevel);
  const depth = depthPolicy(settings.reasoningDepth);
  const members = groupMembers(group);
  const lead = resolveGroupLead(group);
  const tab = roomTab(group);

  const sinceAt = room.seenAt.get(bot.id) || 0;
  const transcript = roomTranscript(tab, sinceAt, bot.id);
  room.seenAt.set(bot.id, Date.now());
  room.missed.delete(bot.id);
  const prompt = buildRoomTurnPrompt({
    group,
    bot,
    isLead: lead?.id === bot.id,
    wakes: turn.wakes,
    transcript,
    collabLevel: policy.level,
    depthLevel: depth.level,
  });

  const reason = primaryReason(turn.wakes);
  const card = openCard(group, bot, reason, "thinking");
  turn.cardId = card.id;
  broadcastRoomState(room);

  let chatId: string;
  let modelParams: ModelParamValue[] | undefined;
  const model = resolveBotModel(bot);
  const mode = roomMode(bot);
  const images = turn.wakes.flatMap((w) => w.images || []).slice(0, 4);
  try {
    chatId = await ensureGroupSeat(group.id, bot.id);
    modelParams = await resolveBotModelParams(model);
  } catch (e) {
    // Never leave a card stuck on "working" when setup fails.
    failCard(group, card, e instanceof Error ? e.message : String(e));
    return;
  }

  const first = await runCard(room, group, bot, turn, card, {
    chatId,
    prompt,
    images: images.length ? images : undefined,
    model,
    modelParams,
    mode,
  });

  // An interrupted or failed turn leaves held turns held for the next message.
  const held = turn.wakes.flatMap((w) => w.held || []);
  if (held.length && !turn.interrupted && first.result.status === "done") {
    settleHeld(room, group, first.queue === "drop" ? "drop" : "keep");
  }
  if (first.pass) {
    room.passed.add(bot.id);
    return;
  }
  if (
    !turn.interrupted &&
    !room.stop &&
    first.result.status === "error" &&
    isStallError(first.result.error)
  ) {
    if (!room.stallResumed.has(bot.id)) {
      room.stallResumed.add(bot.id);
      enqueue(room, {
        botId: bot.id,
        reason: "followup",
        note: STALL_RESUME_NOTE,
        ...(held.length ? { held } : {}),
      });
    }
    return;
  }
  if (turn.interrupted || first.result.status !== "done" || !first.posted) return;
  room.stallResumed.delete(bot.id);

  room.spoke.add(bot.id);
  noteMissedBy(room, bot.id, turn);
  const posted: string[] = [first.text];
  const steps = first.result.steps;
  const didWork = isSubstantiveWork(steps);
  const changed = steps.some((s) => s.kind === "edit");
  const exercised = steps.some((s) => s.kind === "shell" || s.kind === "browser");

  // A teammate who actually exercised things after someone's work was posted
  // has, in effect, reviewed it — no separate review needs to be called.
  const checking =
    reason === "review" || reason === "handover" || reason === "mention" || reason === "operator";
  let reviewedOthers = false;
  if (checking && (exercised || reason === "review")) {
    for (const [authorId, postedAt] of [...room.unreviewed]) {
      if (authorId !== bot.id && postedAt <= turn.startedAt) {
        room.unreviewed.delete(authorId);
        reviewedOthers = true;
      }
    }
  }
  // Assigned work is worth a second pair of eyes; a turn that was itself a
  // check only is when it went on to change something.
  const checkOnly =
    reviewedOthers ||
    reason === "review" ||
    reason === "peer" ||
    reason === "wrapup" ||
    reason === "reply" ||
    reason === "discuss";
  const ownWork = changed || (didWork && !checkOnly);
  if (changed) room.producers.add(bot.id);
  if (ownWork) {
    room.unreviewed.set(bot.id, Date.now());
    room.lastWorkerId = bot.id;
    // New work after a wrap-up reopens the loop (bounded by maxCycles).
    if (room.wrapUpDone && room.cycles < policy.maxCycles) room.wrapUpDone = false;
    appendBotWorkLog(bot.id, `[${group.name}] ${oneLine(first.text, 200)}`);
  }

  // Reasoning depth max: an independent double-check before teammates build on it.
  // 1.26: the double-check is its own pass — check the spending cap before it,
  // so a turn that reached the cap is not followed by one more.
  const verifyOn = verifyPassOn(settings);
  const capReason = ownWork && verifyOn ? botPassGate(bot.id) : "";
  if (capReason) {
    (card.steps || (card.steps = [])).push({
      id: `verify-cap-${card.id}`,
      kind: "note",
      label: `Double-check skipped: spending cap reached (${capReason}).`,
      status: "done",
    });
    saveChatWorkspace(group.projectId, { now: true });
    roomEvent(group, { type: "room-msg", msg: card });
  }
  if (ownWork && verifyOn && !capReason && !room.stop && !turn.abort.signal.aborted) {
    const correction = await runVerify(room, group, bot, turn, card, {
      chatId,
      prompt: VERIFY_PROMPT,
      model,
      modelParams,
      mode,
    });
    if (correction) {
      posted.push(correction);
      noteMissedBy(room, bot.id, turn);
    }
    if (turn.interrupted) return;
  }

  if (!policy.botToBot || room.stop) return;
  const others = members.filter((m) => m.id !== bot.id);
  const me = { id: bot.id, name: bot.name };
  const hop = (otherId: string): boolean => {
    const key = pairKey(bot.id, otherId);
    const hops = room.pairHops.get(key) || 0;
    if (hops >= policy.maxPairHops) return false;
    room.pairHops.set(key, hops + 1);
    return true;
  };
  const mentioned = new Set<string>();
  for (const text of posted) {
    for (const id of parseMentions(text, others).ids) mentioned.add(id);
  }
  // A `Next: <teammate>` handoff without an @ still reaches them, bounded per
  // pair so two bots naming each other cannot loop.
  // (Whoever asked for this is woken below as a follow-up on the answer instead.)
  const askers = new Set(
    policy.followUpOnReply
      ? turn.wakes.filter((w) => w.reason === "mention" && w.fromBot).map((w) => w.fromBot!.id)
      : [],
  );
  const handedTo = new Set<string>();
  for (const text of posted) {
    for (const id of parseNextOwners(text, others)) {
      if (mentioned.has(id) || handedTo.has(id) || askers.has(id)) continue;
      if (hop(id)) handedTo.add(id);
    }
  }
  const woken = new Set([...mentioned, ...handedTo]);
  const cohort = woken.size > 1 ? [...woken] : undefined;
  for (const id of woken) {
    enqueue(room, {
      botId: id,
      reason: "mention",
      fromBot: me,
      ...(cohort ? { cohort } : {}),
    });
  }
  if (!policy.followUpOnReply) return;

  // Whoever asked gets to follow up on the answer.
  for (const w of turn.wakes) {
    if (w.reason !== "mention" || !w.fromBot || w.fromBot.id === bot.id) continue;
    if (woken.has(w.fromBot.id)) continue;
    if (!members.some((m) => m.id === w.fromBot!.id)) continue;
    if (hop(w.fromBot.id)) enqueue(room, { botId: w.fromBot.id, reason: "reply", fromBot: me });
  }
  // Teammates asked in the same breath may have been waiting on this work.
  if (ownWork) {
    const waiting = new Set<string>();
    for (const w of turn.wakes) for (const id of w.cohort || []) waiting.add(id);
    for (const id of waiting) {
      if (id === bot.id || woken.has(id)) continue;
      if (!members.some((m) => m.id === id)) continue;
      // It already delivered its own part; if that needs changing it gets @mentioned.
      if (room.producers.has(id)) continue;
      // Still mid-turn: its prompt predates this work, so it is told when it finishes.
      if (room.active.has(id)) {
        room.handoverOwed.set(id, me);
        continue;
      }
      // Still queued: it will read this work when its turn starts.
      if (room.queue.some((q) => q.botId === id)) continue;
      if (!room.spoke.has(id) && !room.passed.has(id)) continue;
      if (hop(id)) enqueue(room, { botId: id, reason: "handover", fromBot: me });
    }
  }
}

/**
 * Double-check pass on a finished turn (reasoning depth max). The bot's answer
 * stays where it is, marked as being double-checked. A check that confirms the
 * work is recorded on that same message; only a check that had to change
 * something is news, and is posted as its own message (returned for mentions).
 */
async function runVerify(
  room: Room,
  group: BotGroup,
  bot: BotProfile,
  turn: ActiveTurn,
  card: ChatMsg,
  run: {
    chatId: string;
    prompt: string;
    model: string;
    modelParams?: ModelParamValue[];
    mode: string;
  },
): Promise<string> {
  const reason = card.turn?.reason;
  const startedAt = card.turn?.startedAt;
  card.streaming = true;
  card.turn = { status: "working", reason, startedAt, phase: "double-checking" };
  turn.phase = "double-checking";
  roomEvent(group, { type: "room-msg", msg: card });
  broadcastRoomState(room);

  let result: TurnResult;
  try {
    result = await turnRunner({
      bot,
      projectId: bot.projectId,
      chatId: run.chatId,
      prompt: run.prompt,
      model: run.model,
      modelParams: run.modelParams,
      mode: run.mode,
      sourceLabel: group.name,
      // The answer stays put; only the check's activity is added to its trail.
      onText: () => undefined,
      onStep: (step) => {
        const steps = card.steps || (card.steps = []);
        const at = steps.findIndex((s) => s.id === step.id);
        if (at >= 0) steps[at] = step;
        else steps.push(step);
        if (steps.length > MAX_CARD_STEPS) steps.splice(5, steps.length - MAX_CARD_STEPS);
        roomEvent(group, { type: "room-step", msgId: card.id, step });
        saveChatWorkspace(group.projectId);
      },
      onPhase: () => undefined,
      signal: turn.abort.signal,
    });
  } catch (e) {
    result = { status: "error", text: "", steps: [], error: e instanceof Error ? e.message : String(e) };
  }

  const text = String(result.text || "").trim();
  const said = result.status === "done" && !!text && !isPassReply(text);
  const corrected = said && result.steps.some((s) => s.kind === "edit");
  // Only a check that actually reported back counts. "[[pass]]" means there was
  // nothing to verify, so the answer must not be shown as double-checked.
  const verified = said && !corrected;
  // A plain "it holds" belongs on the answer itself. A correction, or a check
  // that hands something to a teammate, is a message the room needs to see.
  const handsOff =
    said &&
    parseMentions(
      text,
      groupMembers(group).filter((m) => m.id !== bot.id),
    ).ids.length > 0;
  const post = corrected || handsOff;
  if (said && !post) {
    (card.steps || (card.steps = [])).push({
      id: `verify-${card.id}`,
      kind: "note",
      label: oneLine(text, 200),
      status: "done",
    });
  }
  card.streaming = false;
  card.turn = {
    status: result.status === "cancelled" ? "interrupted" : "done",
    reason,
    startedAt,
    endedAt: Date.now(),
    ...(verified ? { verified: true } : {}),
  };
  saveChatWorkspace(group.projectId, { now: true });
  roomEvent(group, { type: "room-msg", msg: card });
  if (!post) return "";

  const now = Date.now();
  const note: ChatMsg = {
    id: newId(),
    role: "assistant",
    text: clip(text, 4000),
    at: now,
    bot: { id: bot.id, name: bot.name },
    steps: result.steps.slice(-MAX_CARD_STEPS),
    turn: { status: "done", reason: "verify", startedAt: now, endedAt: now },
  };
  const tab = roomTab(group);
  tab.messages.push(note);
  tab.updatedAt = now;
  saveChatWorkspace(group.projectId, { now: true });
  roomEvent(group, { type: "room-msg", msg: note });
  return text;
}

/** A reviewing role, read from the bot's name / label. */
const REVIEWER_ROLE = /\b(qa|quality|test(er|ing|s)?|review(er|s)?|audit(or)?|verif\w*|assurance)\b/i;
/**
 * Standing instructions are free text (every new bot's default mentions
 * "testing"), so only unambiguous reviewer wording counts there.
 */
const REVIEWER_JOB = /\b(qa|quality assurance|reviewer|code review|auditor)\b/i;

function pickReviewer(
  members: BotProfile[],
  workers: string[],
  lead: BotProfile | null,
  lastWorkerId: string | null,
): BotProfile | null {
  const free = members.filter((m) => !workers.includes(m.id));
  const byRole =
    free.find((m) => REVIEWER_ROLE.test(`${m.label || ""} ${m.name}`)) ||
    free.find((m) => REVIEWER_JOB.test(m.instructions || ""));
  if (byRole) return byRole;
  if (lead && free.some((m) => m.id === lead.id)) return lead;
  if (free.length) return free[0]!;
  // Everyone worked: have someone other than the most recent worker look.
  return members.find((m) => m.id !== lastWorkerId) || null;
}

/** Queue what a good team does once the direct asks are answered. */
function scheduleClosers(room: Room, group: BotGroup, policy: CollabPolicy): boolean {
  const members = groupMembers(group);
  const lead = resolveGroupLead(group);

  // Bots that answered side by side see each other's replies and may respond.
  // Ends when a round adds nothing (everyone passes) or the round cap is hit.
  if (room.missed.size && room.discussRounds < policy.maxDiscussRounds) {
    room.discussRounds += 1;
    let queued = 0;
    for (const [botId, authors] of room.missed) {
      // Only those who spoke without seeing them; makers of a change are left to it.
      if (!room.spoke.has(botId) || room.producers.has(botId)) continue;
      if (!members.some((m) => m.id === botId)) continue;
      const names = [...authors]
        .map((id) => members.find((m) => m.id === id)?.name)
        .filter(Boolean)
        .join(" and ");
      if (!names) continue;
      enqueue(room, { botId, reason: "discuss", note: names });
      queued += 1;
    }
    room.missed.clear();
    if (queued) return true;
  }
  room.missed.clear();

  if (policy.unpromptedPeers && !room.peersOffered && room.spoke.size > 0) {
    room.peersOffered = true;
    const quiet = members.filter((m) => !room.spoke.has(m.id) && !room.passed.has(m.id));
    for (const m of quiet) enqueue(room, { botId: m.id, reason: "peer" });
    if (quiet.length) return true;
  }

  if (policy.peerReview && room.unreviewed.size > 0 && room.cycles < policy.maxCycles) {
    const workers = [...room.unreviewed.keys()];
    room.unreviewed.clear();
    room.cycles += 1;
    const reviewer = pickReviewer(members, workers, lead, room.lastWorkerId);
    if (reviewer) {
      const names = workers
        .map((id) => members.find((m) => m.id === id)?.name)
        .filter(Boolean)
        .join(" and ");
      enqueue(room, { botId: reviewer.id, reason: "review", note: names || undefined });
      return true;
    }
  }

  if (policy.wrapUp && !room.wrapUpDone && room.spoke.size >= 2 && lead) {
    room.wrapUpDone = true;
    enqueue(room, { botId: lead.id, reason: "wrapup" });
    return true;
  }
  return false;
}

/** Start turns for queued wakes. Returns true when the budget blocked something. */
function startEligible(room: Room, group: BotGroup, policy: CollabPolicy): boolean {
  const members = groupMembers(group);
  const order: string[] = [];
  for (const w of room.queue) if (!order.includes(w.botId)) order.push(w.botId);
  let blocked = false;
  for (const botId of order) {
    if (room.active.has(botId)) continue;
    const bot = members.find((m) => m.id === botId);
    if (!bot) {
      room.queue = room.queue.filter((w) => w.botId !== botId);
      continue;
    }
    if (room.active.size >= policy.maxParallel) break;
    const wakes = room.queue.filter((w) => w.botId === botId);
    // The operator's own asks always run; everything bots generate is budgeted.
    const fromOperator = wakes.some((w) => w.reason === "operator");
    if (!fromOperator && room.turnsUsed >= policy.maxTurns) {
      blocked = true;
      continue;
    }
    room.queue = room.queue.filter((w) => w.botId !== botId);
    room.turnsUsed += 1;
    const turn: ActiveTurn = {
      botId,
      wakes,
      abort: new AbortController(),
      interrupted: false,
      startedAt: Date.now(),
      phase: "thinking",
      cardId: "",
    };
    room.active.set(botId, turn);
    void executeTurn(room, group, bot, turn)
      .catch((e) => {
        const detail = e instanceof Error ? e.message : String(e);
        appendTrace("error", `bot turn ${bot.name} in ${group.name}: ${detail}`, "bots");
        postRoomNote(group, `${bot.name} could not take this turn: ${detail}`, "error");
      })
      .finally(() => {
        if (room.active.get(botId) === turn) room.active.delete(botId);
        // Work it was waiting on landed while it was busy: pick up from it now.
        const owed = room.handoverOwed.get(botId);
        if (owed) {
          room.handoverOwed.delete(botId);
          // (Not if its own turn turned out to be producing work of its own.)
          if (!turn.interrupted && !room.stop && policy.followUpOnReply && !room.producers.has(botId)) {
            const key = pairKey(botId, owed.id);
            const hops = room.pairHops.get(key) || 0;
            if (hops < policy.maxPairHops) {
              room.pairHops.set(key, hops + 1);
              enqueue(room, { botId, reason: "handover", fromBot: owed });
            }
          }
        }
        bump(room);
      });
  }
  return blocked;
}

async function pumpRoom(room: Room): Promise<void> {
  const first = getBotGroup(room.groupId);
  if (!first) return;
  room.pumping = true;
  setChatExternallyRunning(first.projectId, first.chatId, true);
  broadcastRoomState(room);
  const heartbeat = setInterval(() => broadcastRoomState(room), ROOM_HEARTBEAT_MS);
  let lastGroup: BotGroup = first;
  try {
    for (let guard = 0; guard < 10_000; guard++) {
      const group = getBotGroup(room.groupId);
      if (!group) break;
      lastGroup = group;
      const policy = collabPolicy(getBotsSettings().collabLevel);
      if (room.stop) {
        room.queue = [];
        if (room.active.size === 0) break;
      } else {
        const blocked = startEligible(room, group, policy);
        if (room.active.size === 0) {
          if (room.queue.length === 0) {
            if (scheduleClosers(room, group, policy)) continue;
            break;
          }
          if (blocked) holdQueue(room, group, policy);
          // Nothing running and nothing startable — never spin.
          room.queue = [];
          break;
        }
        broadcastRoomState(room);
      }
      // No await happened since the checks above, so a turn finishing or a new
      // wake arriving can only land after this promise is armed (no lost wakeups).
      await new Promise<void>((resolve) => {
        room.kick = resolve;
      });
    }
  } catch (e) {
    appendTrace(
      "error",
      `team room ${room.groupId} pump: ${e instanceof Error ? e.message : String(e)}`,
      "bots",
    );
  } finally {
    clearInterval(heartbeat);
    room.pumping = false;
    room.kick = null;
    const spoke = room.spoke.size;
    const stopped = room.stop;
    room.stop = false;
    try {
      setChatExternallyRunning(lastGroup.projectId, lastGroup.chatId, false);
      const tab = roomTab(lastGroup);
      tab.updatedAt = Date.now();
      saveChatWorkspace(lastGroup.projectId, { now: true });
      broadcastRoomState(room);
      // Authoritative resync so every client ends on exactly the stored room.
      broadcastCursor(lastGroup.projectId, { type: "tab", tab });
      roomEvent(lastGroup, { type: "done", status: stopped ? "cancelled" : "ok" });
    } catch {
      /* room may have been deleted mid-run */
    }
    if (spoke > 0 && !stopped) {
      try {
        pushNotification("Team finished", lastGroup.name, {
          level: "success",
          category: "cursor",
          meta: { projectId: lastGroup.projectId, chatId: lastGroup.chatId },
        });
      } catch {
        /* ignore */
      }
    }
    // A wake that arrived while we were shutting down still gets served.
    if (room.queue.length && !stopped) {
      ensurePump(room);
    } else {
      const waiters = room.idleWaiters.splice(0);
      for (const w of waiters) w();
    }
  }
}

function ensurePump(room: Room): void {
  if (room.pumping) {
    bump(room);
    return;
  }
  void pumpRoom(room);
}

function interruptTurn(room: Room, botId: string): void {
  const turn = room.active.get(botId);
  if (!turn) return;
  turn.interrupted = true;
  turn.abort.abort();
}

/** Operator pressed Stop in a room: halt every member and drop queued and held turns. */
export async function stopRoom(groupId: string): Promise<boolean> {
  const group = getBotGroup(groupId);
  // A paused room is idle but may still hold turns (restored from its note after a restart).
  const room = rooms.get(groupId) || (group ? getRoom(group) : undefined);
  if (!room) return false;
  const held = group && room.held.length ? describeHeld(group, room.held, false) : [];
  if (held.length && clearHeld(room, group!)) {
    postRoomNote(group!, `Stopped. Dropped the turns held from the pause: ${held.join(", ")}.`);
  }
  if (!room.pumping) return held.length > 0;
  room.stop = true;
  room.queue = [];
  for (const botId of [...room.active.keys()]) interruptTurn(room, botId);
  bump(room);
  return true;
}

/** Wake a member of an idle or busy room for bot-initiated work (follow-up, DM reply). */
function wakeRoomMember(group: BotGroup, wake: Wake): void {
  const room = getRoom(group);
  if (!room.pumping) {
    // Bot-initiated activity gets a slice of budget, not a fresh one, so
    // follow-ups can never chain into unbounded usage. A twelfth, not more:
    // nobody is watching these turns.
    const policy = collabPolicy(getBotsSettings().collabLevel);
    const allowance = Math.max(2, Math.floor(policy.maxTurns / 12));
    room.turnsUsed = Math.min(room.turnsUsed, Math.max(0, policy.maxTurns - allowance));
    room.stop = false;
    // No unprompted pile-on for bot-initiated work, but new work still gets
    // one review and (if several bots end up contributing) a wrap-up.
    room.peersOffered = true;
    room.wrapUpDone = false;
    room.cycles = Math.max(0, policy.maxCycles - 1);
    room.missed.clear();
    room.lastPostAt.clear();
    room.discussRounds = Math.max(0, policy.maxDiscussRounds - 1);
    room.unreviewed.clear();
    room.spoke.clear();
    room.passed.clear();
    room.producers.clear();
  }
  enqueue(room, wake);
  ensurePump(room);
}

async function roomHumanMessage(
  group: BotGroup,
  input: {
    prompt: string;
    images: ChatImage[];
    clientId?: string;
    replyTo?: string;
  },
  send: (data: unknown) => void,
): Promise<void> {
  const members = groupMembers(group);
  if (members.length === 0) throw new Error("This group has no bots left.");
  const room = getRoom(group);
  const tab = roomTab(group);
  const lead = resolveGroupLead(group);

  const parsed = parseMentions(input.prompt, members, { bareNames: true });
  let targets: string[] = [];
  let addressed: Wake["addressed"] = "lead";
  if (parsed.everyone) {
    targets = members.map((m) => m.id);
    addressed = "everyone";
  } else if (parsed.ids.length) {
    targets = parsed.ids;
    addressed = "direct";
  } else if (input.replyTo) {
    const replied = tab.messages.find((m) => m.id === input.replyTo);
    if (replied?.bot?.id && members.some((m) => m.id === replied.bot!.id)) {
      targets = [replied.bot.id];
      addressed = "direct";
    }
  }
  if (!targets.length && lead) targets = [lead.id];

  const msg: ChatMsg = {
    id: newId(),
    role: "user",
    text: input.prompt,
    at: Date.now(),
    source: "web",
    ...(input.images.length ? { images: input.images } : {}),
    ...(input.clientId ? { clientId: input.clientId.slice(0, 64) } : {}),
    ...(input.replyTo ? { replyTo: input.replyTo.slice(0, 64) } : {}),
    ...(addressed !== "lead" ? { mentions: targets } : {}),
  };
  tab.messages.push(msg);
  tab.updatedAt = Date.now();
  if (tab.title === "New chat") tab.title = group.name;
  saveChatWorkspace(group.projectId, { now: true });
  roomEvent(group, { type: "room-msg", msg });
  send({ type: "send-ack", chatId: group.chatId, clientId: input.clientId, msgId: msg.id });

  // A new operator message is a new piece of work: fresh budget, and the
  // closers (peer input / review / wrap-up) queued for the old one are dropped.
  resetEpoch(room);
  room.queue = room.queue.filter(
    (w) => w.reason !== "peer" && w.reason !== "review" && w.reason !== "wrapup",
  );
  if (room.held.length && addressed === "lead" && isContinueMessage(input.prompt)) {
    settleHeld(room, group, "keep");
    ensurePump(room);
    return;
  }
  // Several bots named in one message may depend on each other's part.
  const cohort = addressed === "direct" && targets.length > 1 ? targets : undefined;
  for (const botId of targets) {
    // "A direct message from you takes priority": redirect whoever you addressed.
    interruptTurn(room, botId);
    enqueue(room, {
      botId,
      reason: "operator",
      addressed,
      images: input.images.length ? input.images : undefined,
      ...(cohort ? { cohort } : {}),
    });
  }
  // One bot answering this message decides what happens to turns held from a pause.
  if (room.held.length) {
    const decider = lead && targets.includes(lead.id) ? lead.id : targets[0];
    const wake = room.queue.find((w) => w.botId === decider && w.reason === "operator");
    if (wake) wake.held = [...room.held];
  }
  ensurePump(room);
}

/**
 * A member posting a progress update into its room mid-turn
 * (homebase_team_post). Mentions in it wake teammates like any room message.
 */
export function postTeamUpdate(input: {
  projectId: string;
  chatId: string;
  text: string;
  /** "ask": a teammate message that was kept in the room instead of going private. */
  reason?: "update" | "ask";
}): Record<string, unknown> {
  const seat = findBotGroupBySeat(input.projectId, input.chatId);
  if (!seat) {
    return {
      ok: false,
      error:
        "You are not in a team room right now. To reach a teammate from here, use homebase_team_message.",
    };
  }
  const text = String(input.text || "").trim();
  if (!text) return { ok: false, error: "text required" };
  if (isPassReply(text)) return { ok: true, posted: false };
  const { group, botId } = seat;
  const bot = getBot(botId);
  if (!bot) return { ok: false, error: "bot not found" };
  const room = getRoom(group);
  const tab = roomTab(group);
  const msg: ChatMsg = {
    id: newId(),
    role: "assistant",
    text: clip(text, 4000),
    at: Date.now(),
    bot: { id: bot.id, name: bot.name },
    turn: {
      status: "done",
      reason: input.reason === "ask" ? "ask" : "update",
      startedAt: Date.now(),
      endedAt: Date.now(),
    },
  };
  // Keep the bot's live card at the bottom: the update goes just above it.
  const live = room.active.get(bot.id)?.cardId;
  const at = live ? tab.messages.findIndex((m) => m.id === live) : -1;
  if (at >= 0) {
    msg.at = Math.max(0, (tab.messages[at]!.at || Date.now()) - 1);
    tab.messages.splice(at, 0, msg);
  } else {
    tab.messages.push(msg);
  }
  tab.updatedAt = Date.now();
  saveChatWorkspace(group.projectId, { now: true });
  roomEvent(group, { type: "room-msg", msg, before: at >= 0 ? live : undefined });
  room.spoke.add(bot.id);

  const policy = collabPolicy(getBotsSettings().collabLevel);
  const woke: string[] = [];
  if (policy.botToBot && !room.stop) {
    const others = groupMembers(group).filter((m) => m.id !== bot.id);
    const ids = parseMentions(text, others).ids;
    for (const id of ids) {
      enqueue(room, {
        botId: id,
        reason: "mention",
        fromBot: { id: bot.id, name: bot.name },
        ...(ids.length > 1 ? { cohort: ids } : {}),
      });
      woke.push(others.find((m) => m.id === id)?.name || id);
    }
    if (woke.length) ensurePump(room);
  }
  return { ok: true, posted: true, woke };
}

/* ------------------------------------------------------------------ */
/* Direct messages between bots                                        */
/* ------------------------------------------------------------------ */

type DmRecord = {
  id: string;
  from: { id: string; name: string };
  to: { id: string; name: string };
  origin: { projectId: string; chatId: string };
  depth: number;
  wantReply: boolean;
  waiting: boolean;
  resolve: ((answer: { ok: boolean; text: string }) => void) | null;
  createdAt: number;
};

const pendingDms = new Map<string, DmRecord>();
/** Depth of the teammate-message chain a chat's current run belongs to. */
const chatDmDepth = new Map<string, number>();
/** bot id → bot id it is blocked waiting on (to refuse circular waits). */
const waitingOn = new Map<string, string>();

function chatKey(projectId: string, chatId: string): string {
  return `${projectId}::${chatId}`;
}

function resolveTeammate(raw: string, selfId: string): BotProfile | null {
  const needle = String(raw || "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
  if (!needle) return null;
  const bots = listBotRoster({ includeHidden: true }).bots.filter((b) => b.id !== selfId);
  return (
    bots.find((b) => b.id === needle) ||
    bots.find((b) => b.name.trim().toLowerCase() === needle) ||
    bots.find((b) => b.slug.toLowerCase() === needle) ||
    bots.find((b) => b.name.trim().toLowerCase().replace(/\s+/g, "") === needle.replace(/[\s_-]+/g, "")) ||
    bots.find((b) => firstToken(b.name).toLowerCase() === needle) ||
    null
  );
}

function wouldDeadlock(fromId: string, toId: string): boolean {
  // Follow who `to` is waiting on; if the chain reaches `from`, waiting would never end.
  let cur: string | undefined = toId;
  for (let i = 0; i < 12 && cur; i++) {
    if (cur === fromId) return true;
    cur = waitingOn.get(cur);
  }
  return false;
}

function botPrimaryChat(bot: BotProfile): string {
  return bot.primaryChatId;
}

async function deliverToPrimaryChat(
  bot: BotProfile,
  input: { prompt: string; fromBot?: { id: string; name: string }; clientId: string; note: string; label: string },
): Promise<void> {
  const model = resolveBotModel(bot);
  const run = startCursorRun(bot.projectId, {
    chatId: botPrimaryChat(bot),
    prompt: input.prompt,
    model,
    modelParams: await resolveBotModelParams(model),
    mode: resolveBotChatMode(bot),
    cwd: bot.workspacePath,
    source: "system",
    sourceLabel: input.label,
    queueIfBusy: true,
    // A teammate's message waits its turn; it never cancels live work.
    interject: false,
    quiet: true,
    userMeta: {
      ...(input.fromBot ? { fromBot: input.fromBot } : {}),
      clientId: input.clientId,
      note: input.note,
    },
  });
  void run.catch((e) => {
    appendTrace(
      "warn",
      `deliver to ${bot.name} failed: ${e instanceof Error ? e.message : String(e)}`,
      "bots",
    );
  });
}

/**
 * One bot messaging another (homebase_team_message). The message lands in the
 * recipient's own chat as a teammate message — the operator can see it there.
 * With wait:true the sender blocks for the answer; otherwise the answer comes
 * back later as a message of its own.
 */
export async function sendTeamMessage(input: {
  projectId: string;
  chatId: string;
  to: string;
  text: string;
  wait?: boolean;
  /** Send privately even to a member of the room this turn is in. */
  private?: boolean;
}): Promise<Record<string, unknown>> {
  const sender = findBotByProjectId(input.projectId);
  if (!sender) return { ok: false, error: "Only bots can message teammates." };
  const policy = collabPolicy(getBotsSettings().collabLevel);
  if (!policy.botToBot) {
    return {
      ok: false,
      error:
        "Bot-to-bot messages are turned off (Collaboration is set to Solo). Handle this yourself or ask the operator.",
    };
  }
  const text = String(input.text || "").trim();
  if (!text) return { ok: false, error: "text required" };
  const recipient = resolveTeammate(input.to, sender.id);
  if (!recipient) {
    const names = listBotRoster({ includeHidden: true })
      .bots.filter((b) => b.id !== sender.id)
      .map((b) => b.name);
    return { ok: false, error: `No teammate called "${input.to}".`, teammates: names };
  }

  // Group-first: a teammate who is in the room this turn is in already reads
  // the room, so the message is posted there (as an @mention) instead of
  // starting a private thread nobody else in the room can see.
  const seat = input.private === true ? null : findBotGroupBySeat(input.projectId, input.chatId);
  if (seat && seat.botId === sender.id) {
    const group = getBotGroup(seat.group.id) || seat.group;
    const others = groupMembers(group).filter((m) => m.id !== sender.id);
    if (others.some((m) => m.id === recipient.id)) {
      const named = parseMentions(text, others).ids.includes(recipient.id);
      const out = postTeamUpdate({
        projectId: input.projectId,
        chatId: input.chatId,
        text: named ? text : `@${recipient.name} ${text}`,
        reason: "ask",
      });
      if (out.ok !== true) return out;
      return {
        ok: true,
        sent: true,
        to: recipient.name,
        room: group.name,
        postedInRoom: true,
        note:
          `${recipient.name} is in this room, so your message was posted in "${group.name}" as an @mention ` +
          `instead of privately. They will answer in the room` +
          (policy.followUpOnReply ? ` and you will be woken with their reply` : ``) +
          `. Finish your turn now with what you have (say what you are waiting for).`,
      };
    }
  }

  const originKey = chatKey(input.projectId, input.chatId);
  const depth = (chatDmDepth.get(originKey) || 0) + 1;
  if (depth > policy.maxDmHops) {
    return {
      ok: false,
      error:
        `This request has already been passed along ${depth - 1} time(s), which is the limit at the ` +
        `current Collaboration setting. Answer with what you know, or tell the operator what is blocking you.`,
    };
  }

  let wait = input.wait === true;
  let waitNote = "";
  if (wait && wouldDeadlock(sender.id, recipient.id)) {
    wait = false;
    waitNote = `${recipient.name} is currently waiting on you, so this was sent without waiting. `;
  }

  const id = newId(8);
  const record: DmRecord = {
    id,
    from: { id: sender.id, name: sender.name },
    to: { id: recipient.id, name: recipient.name },
    origin: { projectId: input.projectId, chatId: input.chatId },
    depth,
    wantReply: true,
    waiting: wait,
    resolve: null,
    createdAt: Date.now(),
  };
  pendingDms.set(id, record);
  // Anything the recipient passes along off this message is the next hop.
  chatDmDepth.set(chatKey(recipient.projectId, botPrimaryChat(recipient)), depth);

  const header = wait
    ? `[From your teammate ${sender.name}, who is waiting on your answer. Your reply goes straight back to them.]`
    : `[From your teammate ${sender.name}. Your reply is delivered back to them.]`;
  await deliverToPrimaryChat(recipient, {
    prompt: `${header}\n${clip(text, 8000)}`,
    fromBot: record.from,
    clientId: `dm-${id}`,
    note: "dm",
    label: sender.name,
  });

  if (!wait) {
    return {
      ok: true,
      sent: true,
      to: recipient.name,
      note: `${waitNote}${recipient.name} has your message. Their reply will arrive as a message from them.`,
    };
  }

  waitingOn.set(sender.id, recipient.id);
  const keepAlive = setInterval(
    () => touchCursorRunActivity(input.projectId, input.chatId),
    30_000,
  );
  try {
    const answer = await raceTimeout<{ ok: boolean; text: string } | null>(
      new Promise<{ ok: boolean; text: string }>((resolve) => {
        record.resolve = resolve;
      }),
      dmWaitMs(),
      null,
    );
    if (!answer) {
      // Stop blocking; the answer is still routed back when it lands.
      record.waiting = false;
      record.resolve = null;
      return {
        ok: true,
        sent: true,
        pending: true,
        to: recipient.name,
        note: `${recipient.name} is still working on it. Their reply will arrive as a message; carry on with what you can.`,
      };
    }
    return {
      ok: answer.ok,
      to: recipient.name,
      reply: clip(answer.text, 12_000),
    };
  } finally {
    clearInterval(keepAlive);
    if (waitingOn.get(sender.id) === recipient.id) waitingOn.delete(sender.id);
  }
}

/** The recipient's run for a teammate message finished — route the answer back. */
function settleDm(record: DmRecord, info: CursorRunSettled, answer: string): void {
  pendingDms.delete(record.id);
  const ok = info.outcome === "done" && Boolean(answer);
  const text = ok
    ? answer
    : info.outcome === "cancelled"
      ? `${record.to.name} was interrupted before answering.`
      : `${record.to.name} could not finish: ${info.error || "no answer"}`;

  if (record.waiting && record.resolve) {
    const resolve = record.resolve;
    record.resolve = null;
    resolve({ ok, text });
    return;
  }
  if (!record.wantReply || isPassReply(text)) return;

  const sender = getBot(record.from.id);
  if (!sender) return;
  const seat = findBotGroupBySeat(record.origin.projectId, record.origin.chatId);
  if (seat && getBotGroup(seat.group.id)) {
    wakeRoomMember(seat.group, {
      botId: sender.id,
      reason: "dm",
      fromBot: record.to,
      note: text,
    });
    return;
  }
  const replyId = `dmr-${record.id}`;
  // Further messages the sender makes off this reply count as the next hop.
  chatDmDepth.set(chatKey(sender.projectId, botPrimaryChat(sender)), record.depth);
  void deliverToPrimaryChat(sender, {
    prompt: `[Reply from your teammate ${record.to.name} to your earlier message.]\n${clip(text, 8000)}`,
    fromBot: record.to,
    clientId: replyId,
    note: "dm-reply",
    label: record.to.name,
  });
}

/* ------------------------------------------------------------------ */
/* Follow-ups                                                          */
/* ------------------------------------------------------------------ */

export type BotFollowUp = {
  id: string;
  botId: string;
  /** Where the bot set it: a team room, or its own chat. */
  groupId?: string;
  note: string;
  dueAt: number;
  createdAt: number;
};

type TeamStore = { version: 1; followUps: BotFollowUp[] };

const TEAM_STORE_PATH = () => join(RUNTIME_DIR, "bot_team.json");

function readTeamStore(): TeamStore {
  ensureRuntimeDirs();
  const path = TEAM_STORE_PATH();
  if (!existsSync(path)) return { version: 1, followUps: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<TeamStore>;
    return { version: 1, followUps: Array.isArray(raw.followUps) ? raw.followUps : [] };
  } catch {
    return { version: 1, followUps: [] };
  }
}

function writeTeamStore(store: TeamStore): void {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const path = TEAM_STORE_PATH();
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

export function listFollowUps(botId?: string): BotFollowUp[] {
  const all = readTeamStore().followUps.slice().sort((a, b) => a.dueAt - b.dueAt);
  return botId ? all.filter((f) => f.botId === botId) : all;
}

export function cancelFollowUp(id: string, botId?: string): { ok: true; removed: boolean } {
  const store = readTeamStore();
  const before = store.followUps.length;
  store.followUps = store.followUps.filter(
    (f) => !(f.id === id && (!botId || f.botId === botId)),
  );
  const removed = store.followUps.length !== before;
  if (removed) writeTeamStore(store);
  return { ok: true, removed };
}

/** A bot scheduling its own check-in (homebase_bot_followup). */
export function scheduleFollowUp(input: {
  projectId: string;
  chatId: string;
  inMinutes: number;
  note: string;
}): Record<string, unknown> {
  const bot = findBotByProjectId(input.projectId);
  if (!bot) return { ok: false, error: "Only bots can schedule follow-ups." };
  const policy = collabPolicy(getBotsSettings().collabLevel);
  if (!policy.selfFollowUps) {
    return {
      ok: false,
      error:
        "Follow-ups are turned off at the current Collaboration setting. Finish what you can now and say what is left.",
    };
  }
  const note = String(input.note || "").trim();
  if (!note) return { ok: false, error: "note required — say what you will check" };
  const mins = Number(input.inMinutes);
  if (!Number.isFinite(mins) || mins <= 0) return { ok: false, error: "inMinutes must be a positive number" };
  const delay = Math.min(MAX_FOLLOWUP_MS, Math.max(MIN_FOLLOWUP_MS, Math.round(mins * 60_000)));
  const store = readTeamStore();
  const mine = store.followUps.filter((f) => f.botId === bot.id);
  if (mine.length >= policy.maxFollowUps) {
    return {
      ok: false,
      error: `You already have ${mine.length} follow-ups pending (limit ${policy.maxFollowUps}). Cancel one or wait.`,
      pending: mine.map((f) => ({ id: f.id, note: f.note, dueAt: f.dueAt })),
    };
  }
  const seat = findBotGroupBySeat(input.projectId, input.chatId);
  const item: BotFollowUp = {
    id: newId(),
    botId: bot.id,
    ...(seat ? { groupId: seat.group.id } : {}),
    note: note.slice(0, 600),
    dueAt: Date.now() + delay,
    createdAt: Date.now(),
  };
  store.followUps.push(item);
  writeTeamStore(store);
  return {
    ok: true,
    id: item.id,
    dueAt: new Date(item.dueAt).toISOString(),
    where: seat ? `team room "${seat.group.name}"` : "your own chat",
  };
}

let followUpTimer: ReturnType<typeof setInterval> | null = null;
let followUpTicking = false;

export async function tickFollowUps(now = Date.now()): Promise<number> {
  if (followUpTicking) return 0;
  followUpTicking = true;
  let fired = 0;
  try {
    const store = readTeamStore();
    const due = store.followUps.filter((f) => f.dueAt <= now);
    if (!due.length) return 0;
    // Remove before firing so a slow wake can never double-fire.
    store.followUps = store.followUps.filter((f) => f.dueAt > now);
    writeTeamStore(store);
    for (const f of due) {
      const bot = getBot(f.botId);
      if (!bot) continue;
      try {
        const group = f.groupId ? getBotGroup(f.groupId) : null;
        if (group && group.botIds.includes(bot.id)) {
          wakeRoomMember(group, { botId: bot.id, reason: "followup", note: f.note });
        } else {
          await deliverToPrimaryChat(bot, {
            prompt: `[A follow-up you scheduled is due.]\n${f.note}`,
            clientId: `fu-${f.id}`,
            note: "followup",
            label: "follow-up",
          });
        }
        fired += 1;
      } catch (e) {
        appendTrace(
          "warn",
          `bot follow-up ${f.id} failed: ${e instanceof Error ? e.message : String(e)}`,
          "bots",
        );
      }
    }
  } finally {
    followUpTicking = false;
  }
  return fired;
}

/* ------------------------------------------------------------------ */
/* One-to-one chats + run-settled hooks                                */
/* ------------------------------------------------------------------ */

function onRunSettled(info: CursorRunSettled): void {
  if (!isBotProjectId(info.projectId)) return;
  const bot = findBotByProjectId(info.projectId);
  if (!bot) return;
  const key = chatKey(info.projectId, info.chatId);

  // Whoever was driving the shared browser is done with it for now.
  void import("./browser_session")
    .then((m) => m.browserReleaseDriver(`bot:${bot.id}`))
    .catch(() => undefined);

  const tab = getWorkspace(info.projectId).tabs.find((t) => t.id === info.chatId);
  if (!tab) return;
  const userAt = lastUserIndex(tab);
  const lastUser = userAt >= 0 ? tab.messages[userAt]! : null;
  const answer = finalAnswerText(tab);

  const clientId = String(lastUser?.clientId || "");
  if (clientId.startsWith("dm-")) {
    const record = pendingDms.get(clientId.slice(3));
    if (record) settleDm(record, info, answer);
  }
  if (!info.hasQueued) chatDmDepth.delete(key);

  // Team-room seats are driven (and double-checked) by the room engine itself.
  if (info.chatId !== bot.primaryChatId) return;

  // Record how a double-check ended, so the chat shows "double-checked" on the
  // answer it confirmed instead of a second message — and never claims a check
  // that was stopped, failed, or had to change something.
  const wasVerify = lastUser?.note === "verify";
  if (wasVerify && lastUser) {
    const held =
      info.outcome === "done" &&
      !!answer &&
      !isPassReply(answer) &&
      !turnSteps(tab).some((s) => s.kind === "edit");
    lastUser.turn = {
      status:
        info.outcome === "done" ? "done" : info.outcome === "error" ? "error" : "interrupted",
      reason: "verify",
      endedAt: Date.now(),
      ...(held ? { verified: true } : {}),
    };
    saveChatWorkspace(info.projectId, { now: true });
    broadcastCursor(info.projectId, { type: "room-msg", chatId: info.chatId, msg: lastUser });
  }

  if (info.outcome !== "done" || info.hasQueued || !answer) return;

  const substantive = isSubstantiveWork(turnSteps(tab));
  if (substantive && !wasVerify) appendBotWorkLog(bot.id, oneLine(answer, 200));
  if (wasVerify || !substantive || isPassReply(answer)) return;
  if (!verifyPassOn()) return;

  const model = resolveBotModel(bot);
  void (async () => {
    try {
      await startCursorRun(bot.projectId, {
        chatId: info.chatId,
        prompt: VERIFY_PROMPT,
        model,
        modelParams: await resolveBotModelParams(model),
        mode: resolveBotChatMode(bot),
        cwd: bot.workspacePath,
        source: "system",
        sourceLabel: "double-check",
        queueIfBusy: true,
        interject: false,
        quiet: true,
        userMeta: { note: "verify", clientId: `verify-${newId(4)}` },
      });
    } catch (e) {
      appendTrace(
        "warn",
        `double-check for ${bot.name} failed: ${e instanceof Error ? e.message : String(e)}`,
        "bots",
      );
    }
  })();
}

let started = false;
let unsubscribeSettled: (() => void) | null = null;

/** Idempotent: hook run-settled events and start the follow-up scheduler. */
export function startBotTeam(): void {
  if (started) return;
  started = true;
  unsubscribeSettled = onCursorRunSettled(onRunSettled);
  followUpTimer = setInterval(() => {
    void tickFollowUps().catch(() => undefined);
  }, FOLLOWUP_TICK_MS);
  if (typeof followUpTimer === "object" && "unref" in followUpTimer) followUpTimer.unref();
  // Nothing is running at boot: close any room card a restart cut off mid-turn.
  try {
    for (const g of listBotRoster({ includeHidden: true }).groups) getRoom(g);
  } catch {
    /* roster unreadable — rooms normalize on first use instead */
  }
  // Warm the model catalog so the first message already runs at the chosen depth.
  void loadModelCatalog().catch(() => undefined);
  appendTrace("info", "bot team engine started", "bots");
}

export function stopBotTeam(): void {
  if (followUpTimer) clearInterval(followUpTimer);
  followUpTimer = null;
  unsubscribeSettled?.();
  unsubscribeSettled = null;
  started = false;
}

/**
 * Bots chat WebSocket entry: `send` and `cancel` for bot workspaces.
 * Returns true when handled here; false lets the generic chat path run.
 */
export async function handleBotChatMessage(
  projectId: string,
  msg: Record<string, unknown>,
  send: (data: unknown) => void,
): Promise<boolean> {
  startBotTeam();
  const type = String(msg.type || "");
  const chatId = String(msg.chatId || "");
  if (msg.cwd != null && isFloorManagerWorkspacePath(String(msg.cwd))) {
    send({
      type: "error",
      error: "open it from its Floor",
      chatId,
      recoverable: false,
    });
    return true;
  }
  const group = chatId ? findBotGroupByChat(projectId, chatId) : null;

  if (type === "cancel") {
    if (!group) return false;
    const ok = await stopRoom(group.id);
    send({ type: "cancelled", ok, chatId });
    return true;
  }
  if (type !== "send") return false;

  const images = normalizeChatImages(msg.images);
  let prompt = String(msg.prompt || "").trim();
  const clientId = msg.clientId ? String(msg.clientId).slice(0, 64) : undefined;
  const replyTo = msg.replyTo ? String(msg.replyTo).slice(0, 64) : undefined;
  // 1.26: non-image files are saved into the bot's workspace (DMs only).
  let files: ChatFileRef[] = [];
  if (Array.isArray(msg.files) && msg.files.length) {
    const dmBot = group ? null : findBotByProjectId(projectId);
    if (!dmBot) {
      send({ type: "error", error: "Files can be attached in a bot's own chat.", chatId, clientId, recoverable: true });
      return true;
    }
    try {
      files = saveBotAttachments(dmBot.workspacePath, msg.files);
    } catch (e) {
      send({ type: "error", error: e instanceof Error ? e.message : String(e), chatId, clientId, recoverable: true });
      return true;
    }
  }
  if (!prompt && images.length) {
    prompt =
      images.length === 1
        ? "Please look at the attached image."
        : `Please look at the ${images.length} attached images.`;
  }
  if (!prompt && files.length) {
    prompt = files.length === 1 ? "Please look at the attached file." : `Please look at the ${files.length} attached files.`;
  }
  if (!prompt) {
    send({ type: "error", error: "Nothing to send.", chatId, clientId, recoverable: true });
    return true;
  }
  if (!cursorConfigured()) {
    send({
      type: "error",
      error: "Cursor API key not set — add it in Settings.",
      chatId,
      clientId,
      recoverable: true,
    });
    return true;
  }

  if (group) {
    await roomHumanMessage(group, { prompt, images, clientId, replyTo }, send);
    return true;
  }

  const bot = findBotByProjectId(projectId);
  if (!bot) return false;
  // The operator's own message starts a fresh chain of teammate messages.
  chatDmDepth.delete(chatKey(projectId, chatId));
  const requested = String(msg.model || "").trim();
  const model = requested && requested.toLowerCase() !== "auto" ? requested : resolveBotModel(bot);
  const modelParams = await resolveBotModelParams(model);
  let acked = false;
  const ack = () => {
    if (acked) return;
    acked = true;
    const tab = getWorkspace(projectId).tabs.find((t) => t.id === chatId);
    const posted = tab?.messages
      .slice()
      .reverse()
      .find((m) => m.role === "user" && (!clientId || m.clientId === clientId));
    send({ type: "send-ack", chatId, clientId, msgId: posted?.id });
  };
  void startCursorRun(projectId, {
    chatId,
    prompt,
    model,
    modelParams,
    mode: String(msg.mode || resolveBotChatMode(bot)),
    ...(typeof msg.recursive === "boolean" ? { recursive: msg.recursive } : {}),
    cwd: msg.cwd != null ? String(msg.cwd) : bot.workspacePath,
    images,
    queueIfBusy: msg.queueIfBusy !== false,
    source: "web",
    userMeta: { clientId, replyTo, ...(files.length ? { files } : {}) },
    onStarted: ack,
  }).catch((e) => {
    send({
      type: "error",
      error: e instanceof Error ? e.message : String(e),
      chatId,
      clientId,
      recoverable: true,
    });
  });
  return true;
}

/* ------------------------------------------------------------------ */
/* Roster activity (sidebar status)                                    */
/* ------------------------------------------------------------------ */

function lastConvoPreview(tab: ChatTab | undefined): { text: string; at: number; who?: string } | null {
  if (!tab) return null;
  // A double-check that held is shown on the answer it confirmed, so the
  // preview is that answer — not the "Double-checked: …" line after it.
  let from = tab.messages.length - 1;
  const lastUser = lastUserIndex(tab);
  const check = lastUser >= 0 ? tab.messages[lastUser]! : null;
  if (check?.note === "verify" && check.turn?.verified) from = lastUser - 1;
  for (let i = from; i >= 0; i--) {
    const m = tab.messages[i]!;
    if (m.note === "verify") continue;
    if ((m.role === "user" || TEXT_ROLES.has(m.role)) && String(m.text || "").trim()) {
      const text = m.fromBot ? String(m.text).replace(/^\[[^\]\n]*\]\n?/, "") : String(m.text);
      return {
        text: oneLine(text, 90),
        at: m.at || 0,
        who: m.role === "user" ? m.fromBot?.name || "You" : m.bot?.name,
      };
    }
  }
  return null;
}

export type BotActivity = { working: boolean; where?: string; preview?: string; at?: number };
export type GroupActivity = { working: string[]; preview?: string; who?: string; at?: number };

/** Who is working right now, plus a last-message preview per bot and room. */
export function getBotsActivity(): {
  bots: Record<string, BotActivity>;
  groups: Record<string, GroupActivity>;
} {
  const roster = listBotRoster({ includeHidden: true });
  const bots: Record<string, BotActivity> = {};
  const groups: Record<string, GroupActivity> = {};
  for (const g of roster.groups) {
    const room = rooms.get(g.id);
    let preview: ReturnType<typeof lastConvoPreview> = null;
    try {
      preview = lastConvoPreview(getWorkspace(g.projectId).tabs.find((t) => t.id === g.chatId));
    } catch {
      preview = null;
    }
    groups[g.id] = {
      working: room ? [...room.active.keys()] : [],
      ...(preview ? { preview: preview.text, who: preview.who, at: preview.at } : {}),
    };
  }
  for (const b of roster.bots) {
    let working = false;
    let where: string | undefined;
    let preview: ReturnType<typeof lastConvoPreview> = null;
    try {
      if (isCursorChatRunning(b.projectId, b.primaryChatId)) {
        working = true;
        where = "chat";
      }
      preview = lastConvoPreview(
        getWorkspace(b.projectId).tabs.find((t) => t.id === b.primaryChatId),
      );
    } catch {
      /* workspace unreadable — report idle */
    }
    if (!working) {
      const g = roster.groups.find((x) => rooms.get(x.id)?.active.has(b.id));
      if (g) {
        working = true;
        where = g.name;
      }
    }
    bots[b.id] = {
      working,
      ...(where ? { where } : {}),
      ...(preview ? { preview: preview.text, at: preview.at } : {}),
    };
  }
  return { bots, groups };
}

const RECAP_MAX_ROOMS = 3;
const RECAP_MSGS_PER_ROOM = 4;
const RECAP_MAX_AGE_MS = 3 * 86_400_000;

/**
 * What was said lately in the team rooms a bot sits in, for its one-to-one
 * chat: the operator can refer to a room conversation there and the bot
 * knows what they mean. Empty when there is nothing recent.
 */
export function roomRecapForBot(botId: string, now = Date.now()): string {
  const roster = listBotRoster({ includeHidden: true });
  const recaps: Array<{ at: number; lines: string[] }> = [];
  for (const g of roster.groups) {
    if (!g.botIds.includes(botId)) continue;
    let tab: ChatTab | undefined;
    try {
      tab = getWorkspace(g.projectId).tabs.find((t) => t.id === g.chatId);
    } catch {
      tab = undefined;
    }
    if (!tab) continue;
    const convo = tab.messages.filter(
      (m) =>
        (m.role === "user" || TEXT_ROLES.has(m.role)) &&
        String(m.text || "").trim() &&
        m.note !== "verify" &&
        m.turn?.status !== "working",
    );
    const recent = convo.slice(-RECAP_MSGS_PER_ROOM);
    const at = recent.length ? recent[recent.length - 1]!.at || 0 : 0;
    if (!recent.length || now - at > RECAP_MAX_AGE_MS) continue;
    const lines = recent.map((m) => {
      const who = m.bot?.id === botId ? `${speakerName(m)} (you)` : speakerName(m);
      return `  ${who}: ${oneLine(m.text, 220)}`;
    });
    recaps.push({ at, lines: [`- "${g.name}":`, ...lines] });
  }
  if (!recaps.length) return "";
  recaps.sort((a, b) => b.at - a.at);
  return [
    `=== RECENT IN YOUR TEAM ROOMS (context only — this one-to-one chat is not the room) ===`,
    ...recaps.slice(0, RECAP_MAX_ROOMS).flatMap((r) => r.lines),
  ].join("\n");
}

/** Live state of one room for a client that just connected. */
export function getRoomState(groupId: string): Record<string, unknown> | null {
  const room = rooms.get(groupId);
  return room ? roomStatePayload(room) : null;
}

/* ------------------------------------------------------------------ */
/* Test hooks                                                          */
/* ------------------------------------------------------------------ */

export function _setBotTurnRunnerForTests(runner: TurnRunner | null): void {
  turnRunner = runner || cursorTurnRunner;
}

export function _resetBotTeamForTests(): void {
  rooms.clear();
  pendingDms.clear();
  chatDmDepth.clear();
  waitingOn.clear();
  modelCatalog = null;
  try {
    writeTeamStore({ version: 1, followUps: [] });
  } catch {
    /* ignore */
  }
}

/** Resolves once the room has no running or queued turns. */
export function _waitRoomIdleForTests(groupId: string, timeoutMs = 25_000): Promise<boolean> {
  const room = rooms.get(groupId);
  if (!room || !room.pumping) return Promise.resolve(true);
  return raceTimeout(
    new Promise<boolean>((resolve) => {
      room.idleWaiters.push(() => resolve(true));
    }),
    timeoutMs,
    false,
  );
}

/** Test entry for an operator message into a room (bypasses the WebSocket layer). */
/** 1.27 — rooms the operator MCP may post into (QA test rooms only), from HOMEBASE_QA_ROOM_IDS. */
export function qaRoomAllowlist(): string[] {
  return String(process.env.HOMEBASE_QA_ROOM_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 1.27 — operator post into a room from MCP (QA A/B harness). Same path as a
 * message typed in the room, so turn-taking, caps and etiquette all apply.
 */
export async function roomOperatorPost(groupId: string, text: string): Promise<{ ok: true; groupId: string; posted: number }> {
  const allowed = qaRoomAllowlist();
  if (!allowed.includes(String(groupId || ""))) {
    throw new Error(
      allowed.length
        ? "room_post is limited to the QA test room(s) in HOMEBASE_QA_ROOM_IDS; this room is not one of them"
        : "room_post is off: set HOMEBASE_QA_ROOM_IDS to the QA test room id to allow it",
    );
  }
  const group = getBotGroup(groupId);
  if (!group) throw new Error("group not found");
  const prompt = String(text || "").trim();
  if (!prompt) throw new Error("text required");
  if (prompt.length > 8000) throw new Error("text too long (max 8000)");
  const sent: unknown[] = [];
  await roomHumanMessage(group, { prompt, images: [] }, (d) => sent.push(d));
  return { ok: true, groupId: group.id, posted: sent.length };
}

export async function _roomHumanMessageForTests(
  groupId: string,
  prompt: string,
  opts: { replyTo?: string; clientId?: string } = {},
): Promise<unknown[]> {
  const group = getBotGroup(groupId);
  if (!group) throw new Error("group not found");
  const sent: unknown[] = [];
  await roomHumanMessage(
    group,
    { prompt, images: [], clientId: opts.clientId, replyTo: opts.replyTo },
    (d) => sent.push(d),
  );
  return sent;
}
