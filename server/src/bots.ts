/**
 * Home Base Bots — persistent AI seatmates with dedicated workspaces, memory,
 * roster sections, and MCP control. Unique Home Base product (not third-party
 * branding). State: .runtime/bots.json. Workspaces: ~/BOT_WORKSPACES/<slug>/.
 */
import { operatingRulesBlock } from "./bot_operating_rules";
import { botTasksPromptBlock } from "./bot_tasks";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import {
  RUNTIME_DIR,
  ensureRuntimeDirs,
  loadProjects,
  slugId,
  upsertProjectFromInput,
  deleteProject,
  type Project,
} from "./config";
import { HttpError } from "./auth";
import { isVerifiedHumanActor } from "./factory/actor";
import { botSkillFilesPrompt } from "./bot_skill_files";
import { detectSeatUser } from "./shell_env";
import { chownSeatUser, ensureSeatOwnedDir, validateWorkspaceName } from "./workspace";
import {
  BOT_LEVEL_DEFAULT,
  BOT_LEVEL_MAX,
  COLLAB_LEVEL_META,
  DEPTH_LEVEL_META,
  collabPolicy,
  collabSoloLines,
  depthPolicy,
  depthProtocolLines,
  normalizeBotLevel,
} from "./bot_levels";

export const BOT_WORKSPACE_MARKER = ".homebase-bot-workspace";
export const BOT_WORKSPACE_TOMBSTONE = ".homebase-bot-removed";

/** Factory bots per Floor, including the hidden Floor Manager (F1-AC29). */
export const FACTORY_BOTS_PER_FLOOR = 12;

/** 1.27: workstream (ongoing project state) and entity (people, orgs, accounts) join the typed kinds. */
export type BotMemoryKind = "preference" | "rule" | "fact" | "work_log" | "workstream" | "entity";
export const LASTING_MEMORY_KINDS = ["rule", "preference", "fact", "workstream", "entity"] as const;
export function normalizeMemoryKind(raw: unknown, fallback: BotMemoryKind = "fact"): BotMemoryKind {
  const k = String(raw || "").toLowerCase();
  return (LASTING_MEMORY_KINDS as readonly string[]).includes(k) || k === "work_log" ? (k as BotMemoryKind) : fallback;
}

export type BotMemoryItem = {
  id: string;
  kind: BotMemoryKind;
  text: string;
  /** Operator-wide facts (name, timezone) shared across all bots. */
  shared?: boolean;
  createdAt: number;
  updatedAt: number;
  source?: "chat" | "mcp" | "human" | "system";
};

export type BotSection = {
  id: string;
  name: string;
  order: number;
};

/**
 * Per-bot capability flags. Both are enforced (homebase_tools strips the
 * matching tools for the bot's runs). 1.26 removed `git` and `notify`: they
 * were stored but never enforced (the bot's shell can run git regardless).
 */
export type BotSkills = {
  browser?: boolean;
  vision?: boolean;
};

/** Only enforced flags survive; legacy git/notify keys are dropped. */
export function normalizeBotSkills(raw: unknown, base?: BotSkills): BotSkills {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    browser: o.browser === undefined ? base?.browser !== false : o.browser !== false,
    vision: o.vision === undefined ? !!base?.vision : o.vision === true,
  };
}

export type BotChatMode = "agent" | "ask" | "plan" | "debug";

export type BotSide = "devcon1" | "personal" | "unassigned";

export function normalizeBotSide(raw: unknown): BotSide {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "devcon1" || s === "personal") return s;
  if (!s || s === "unassigned") return "unassigned";
  throw new HttpError(400, 'side must be "devcon1", "personal" or "unassigned"');
}

const DEVCON1_HINT =
  /devcon\s*1|devcon1|\bdevcon\b|development team|operations assurance|app store|qa (manager|tester)|marketing|clocktrakr|ekklesias|stockwinter|doodlepie|okeroo|gcode|home base dev|\bmanny\b/i;
const PERSONAL_HINT =
  /personal|home life|family|household|budget|career|resume|job search|trading|trader|\bchief\b|\bscout\b|sentiment|skeptic|\bcharts?\b|\bnews\b|familycare|agape|church/i;

/**
 * Best guess for an existing bot's side from its name, label, instructions
 * and the team rooms it is in. Both or neither matching → unassigned.
 */
export function inferBotSide(
  bot: { name: string; label?: string; instructions?: string },
  roomNames: string[] = [],
): BotSide {
  const own = [bot.name, bot.label || ""].join(" ");
  const rooms = roomNames.join(" ");
  const d = DEVCON1_HINT.test(own) || DEVCON1_HINT.test(rooms);
  const p = PERSONAL_HINT.test(own) || PERSONAL_HINT.test(rooms);
  if (d !== p) return d ? "devcon1" : "personal";
  if (!d && !p) {
    // Weaker signal: standing instructions.
    const di = DEVCON1_HINT.test(bot.instructions || "");
    const pi = PERSONAL_HINT.test(bot.instructions || "");
    if (di !== pi) return di ? "devcon1" : "personal";
  }
  return "unassigned";
}

/** Chrome profile key for a bot run: a bot id (isolated/own) or a side profile. */
export function botBrowserProfileKey(bot: { id: string; side?: BotSide; browserProfile?: string }): string {
  if (bot.browserProfile === "own") return bot.id;
  if (bot.side === "devcon1") return "side-devcon1";
  if (bot.side === "personal") return "side-personal";
  return bot.id;
}

export type BotPresenceForm =
  | "pill"
  | "cloud"
  | "drop"
  | "circle"
  | "hex"
  | "diamond"
  | "soft"
  | "cluster";

export const BOT_CHAT_MODES: BotChatMode[] = ["agent", "ask", "plan", "debug"];

export const BOT_PRESENCE_FORMS: BotPresenceForm[] = [
  "pill",
  "cloud",
  "drop",
  "circle",
  "hex",
  "diamond",
  "soft",
  "cluster",
];

export function normalizeBotChatMode(raw: unknown): BotChatMode {
  const m = String(raw || "")
    .trim()
    .toLowerCase();
  return BOT_CHAT_MODES.includes(m as BotChatMode) ? (m as BotChatMode) : "agent";
}

export function normalizeBotPresenceForm(
  raw: unknown,
): BotPresenceForm | undefined {
  const f = String(raw || "")
    .trim()
    .toLowerCase();
  return BOT_PRESENCE_FORMS.includes(f as BotPresenceForm)
    ? (f as BotPresenceForm)
    : undefined;
}

export type BotProfile = {
  id: string;
  name: string;
  /** Folder name under BOT_WORKSPACES */
  slug: string;
  label?: string;
  /** Accent color (#RRGGBB) */
  color: string;
  /** Short initials or glyph for the avatar chip (no external assets). */
  avatar: string;
  /** Durable role / standing instructions. */
  instructions: string;
  sectionId?: string | null;
  pinned: boolean;
  hidden: boolean;
  projectId: string;
  workspacePath: string;
  primaryChatId: string;
  /** Per-bot model override; empty/auto → botsDefaultModel → auto. */
  model?: string;
  /** Default Cursor chat mode for this seatmate (composer). */
  chatMode?: BotChatMode;
  /** Presence blob body shape (Home Visitor GrokBlob forms). */
  form?: BotPresenceForm;
  skills: BotSkills;
  /**
   * 1.26: Chrome profile mode. Default "side": DevCon1 bots share the devcon1
   * profile, personal bots the personal one, unassigned bots get an isolated
   * profile each. "own" = always this bot's own profile.
   */
  browserProfile?: "side" | "own";
  /** 1.26: which side of Dan's life this bot works for (keeps logins apart). */
  side?: BotSide;
  /**
   * 1.27: a test bot (QA). Set ONLY at creation through the operator MCP
   * (homebase_bot_create isTest:true); never by name, and no update path can
   * set or clear it. The operator's chat-read tool is scoped by this flag.
   */
  isTest?: boolean;
  /** Factory Floor id when this seatmate is a Factory / Floor Manager bot (J4). */
  factoryFloorId?: string;
  /** Factory role, e.g. floor_manager (J4). */
  factoryRole?: string;
  createdAt: number;
  updatedAt: number;
};

/** Multi-bot team room (2–6 bots). Each member runs as its own agent. */
export type BotGroup = {
  id: string;
  name: string;
  botIds: string[];
  /** Host project for the shared room transcript (first bot's workspace by default). */
  projectId: string;
  chatId: string;
  sectionId?: string | null;
  /** Member who triages unaddressed messages and wraps up. Defaults to primary bot, else first member. */
  leadBotId?: string | null;
  /**
   * Per-member private agent session for this room: botId → chat id inside that
   * bot's own project. Created on the member's first turn.
   */
  seats?: Record<string, string>;
  createdAt: number;
  updatedAt: number;
};

export type BotsSettings = {
  defaultModel: string;
  /** 1..5 — how much bots work with each other. Default 3 (Team). */
  collabLevel: number;
  /** 1..5 — how hard each bot thinks and verifies. Default 3 (Thorough). */
  reasoningDepth: number;
  /**
   * 1.27 — run the independent double-check pass from depth 3 up (normally
   * depth 5 only). Off by default; the operator decides.
   */
  verifyFromDepth3: boolean;
  /** Cloud Agents provider. Default cursor. Any other value hides that feature. */
  aiProvider: string;
};

type Store = {
  version: 1;
  /** Master default model for bots without a per-bot override (default "auto"). */
  defaultModel?: string;
  collabLevel?: number;
  reasoningDepth?: number;
  verifyFromDepth3?: boolean;
  aiProvider?: string;
  /**
   * One-time 1.25.2 migration: stored dial values of 5 → 3. After the flag is
   * set, operator-chosen 5 sticks.
   */
  levelsMigratedV1252?: boolean;
  /** One-time 1.26 migration: best-guess `side` for existing bots. */
  sidesMigrated?: boolean;
  /** Names and guessed sides from that migration (for the operator report). */
  sidesMigrationLog?: Record<string, BotSide>;
  /** The operator's main point of contact; coordinates the other bots. */
  primaryBotId?: string | null;
  sections: BotSection[];
  bots: BotProfile[];
  groups: BotGroup[];
  sharedMemory: BotMemoryItem[];
  memoryByBotId: Record<string, BotMemoryItem[]>;
};

const STORE_PATH = () => join(RUNTIME_DIR, "bots.json");

const DEFAULT_COLORS = [
  "#2F6FED",
  "#0D9488",
  "#C2410C",
  "#7C3AED",
  "#BE185D",
  "#15803D",
  "#B45309",
  "#0369A1",
];

function emptyStore(): Store {
  return {
    version: 1,
    defaultModel: "auto",
    collabLevel: BOT_LEVEL_DEFAULT,
    reasoningDepth: BOT_LEVEL_DEFAULT,
    levelsMigratedV1252: true,
    sidesMigrated: true,
    primaryBotId: null,
    sections: [],
    bots: [],
    groups: [],
    sharedMemory: [],
    memoryByBotId: {},
  };
}

function normalizeDefaultModel(raw: unknown): string {
  const s = String(raw ?? "auto").trim();
  return s || "auto";
}

/** Cloud Agents gate. Missing or junk stays on cursor. */
function normalizeAiProvider(raw: unknown): string {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "cursor";
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(s)) return "cursor";
  return s;
}

function readStore(): Store {
  ensureRuntimeDirs();
  const path = STORE_PATH();
  if (!existsSync(path)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
    if (!raw || !Array.isArray(raw.bots)) return emptyStore();
    const store: Store = {
      version: 1,
      defaultModel: normalizeDefaultModel(raw.defaultModel),
      // Missing (older stores) → BOT_LEVEL_DEFAULT (3).
      collabLevel: normalizeBotLevel(raw.collabLevel),
      reasoningDepth: normalizeBotLevel(raw.reasoningDepth),
      ...(raw.verifyFromDepth3 === true ? { verifyFromDepth3: true } : {}),
      ...(typeof raw.aiProvider === "string" && raw.aiProvider ? { aiProvider: normalizeAiProvider(raw.aiProvider) } : {}),
      levelsMigratedV1252: raw.levelsMigratedV1252 === true,
      sidesMigrated: raw.sidesMigrated === true,
      ...(raw.sidesMigrationLog ? { sidesMigrationLog: raw.sidesMigrationLog } : {}),
      primaryBotId:
        typeof raw.primaryBotId === "string" && raw.primaryBotId ? raw.primaryBotId : null,
      sections: Array.isArray(raw.sections) ? raw.sections : [],
      bots: raw.bots.map((b) => ({
        ...b,
        chatMode: normalizeBotChatMode(b.chatMode),
        form: normalizeBotPresenceForm(b.form),
      })),
      groups: Array.isArray(raw.groups) ? raw.groups : [],
      sharedMemory: Array.isArray(raw.sharedMemory) ? raw.sharedMemory : [],
      memoryByBotId:
        raw.memoryByBotId && typeof raw.memoryByBotId === "object"
          ? raw.memoryByBotId
          : {},
    };
    return migrateSidesV126(migrateLevelsV1252(store, raw));
  } catch {
    return emptyStore();
  }
}

/**
 * One-time: when levelsMigratedV1252 is absent, rewrite stored 5 → 3 and set the
 * flag. Never runs again (operator can set 5 afterward and it sticks).
 */
function migrateLevelsV1252(store: Store, raw: Partial<Store>): Store {
  if (store.levelsMigratedV1252) return store;
  // Only rewrite the literal previous product default (5), not operator 1–4.
  if (raw.collabLevel === 5) store.collabLevel = BOT_LEVEL_DEFAULT;
  if (raw.reasoningDepth === 5) store.reasoningDepth = BOT_LEVEL_DEFAULT;
  store.levelsMigratedV1252 = true;
  writeStore(store);
  return store;
}

/** Settings master: Bots default model (default auto). */
export function getBotsDefaultModel(): string {
  return normalizeDefaultModel(readStore().defaultModel);
}

export function setBotsDefaultModel(model: string): string {
  const store = readStore();
  store.defaultModel = normalizeDefaultModel(model);
  writeStore(store);
  return store.defaultModel;
}

/** Settings → Bots: default model + the two behavior dials (both default 3). */
export function getBotsSettings(): BotsSettings {
  const store = readStore();
  return {
    defaultModel: normalizeDefaultModel(store.defaultModel),
    collabLevel: normalizeBotLevel(store.collabLevel),
    reasoningDepth: normalizeBotLevel(store.reasoningDepth),
    verifyFromDepth3: store.verifyFromDepth3 === true,
    aiProvider: normalizeAiProvider(store.aiProvider),
  };
}

/**
 * 1.27 — whether substantive turns get the independent double-check pass:
 * always at depth 5; from depth 3 when the operator turned that on.
 */
export function verifyPassOn(settings: Pick<BotsSettings, "reasoningDepth" | "verifyFromDepth3"> = getBotsSettings()): boolean {
  const level = normalizeBotLevel(settings.reasoningDepth);
  return depthPolicy(level).verifyPass || (settings.verifyFromDepth3 === true && level >= 3);
}

export function setBotsSettings(patch: {
  defaultModel?: unknown;
  collabLevel?: unknown;
  reasoningDepth?: unknown;
  verifyFromDepth3?: unknown;
  aiProvider?: unknown;
}): BotsSettings {
  const store = readStore();
  if (patch.defaultModel !== undefined) {
    store.defaultModel = normalizeDefaultModel(patch.defaultModel);
  }
  if (patch.collabLevel !== undefined) {
    store.collabLevel = normalizeBotLevel(patch.collabLevel, store.collabLevel);
  }
  if (patch.reasoningDepth !== undefined) {
    store.reasoningDepth = normalizeBotLevel(patch.reasoningDepth, store.reasoningDepth);
  }
  if (patch.verifyFromDepth3 !== undefined) {
    if (patch.verifyFromDepth3 === true) store.verifyFromDepth3 = true;
    else delete store.verifyFromDepth3;
  }
  if (patch.aiProvider !== undefined) {
    store.aiProvider = normalizeAiProvider(patch.aiProvider);
  }
  writeStore(store);
  return getBotsSettings();
}

export function getBotsLevelMeta() {
  return { collab: COLLAB_LEVEL_META, depth: DEPTH_LEVEL_META, max: BOT_LEVEL_MAX };
}

export function getPrimaryBotId(): string | null {
  const store = readStore();
  const id = store.primaryBotId || null;
  return id && store.bots.some((b) => b.id === id) ? id : null;
}

/** Choose (or clear with null) the operator's primary bot. */
export function setPrimaryBot(botId: string | null): { primaryBotId: string | null } {
  const store = readStore();
  if (botId == null || !String(botId).trim()) {
    store.primaryBotId = null;
  } else {
    if (isFloorManagerTarget(String(botId))) {
      throw new HttpError(404, "open it from its Floor");
    }
    const bot = store.bots.find((b) => b.id === botId || b.slug === botId);
    if (!bot) throw new HttpError(404, "bot not found");
    store.primaryBotId = bot.id;
  }
  writeStore(store);
  return { primaryBotId: store.primaryBotId || null };
}

/**
 * Resolve model for a bot run: bot.model || botsDefaultModel || auto.
 * Empty / "auto" at each layer falls through.
 */
export function resolveBotModel(bot?: { model?: string } | null): string {
  const own = String(bot?.model || "").trim();
  if (own && own.toLowerCase() !== "auto") return own;
  const master = getBotsDefaultModel();
  if (master && master.toLowerCase() !== "auto") return master;
  return "auto";
}

export function resolveBotChatMode(
  bot?: { chatMode?: BotChatMode } | null,
): BotChatMode {
  return normalizeBotChatMode(bot?.chatMode);
}

function writeStore(store: Store): void {
  ensureRuntimeDirs();
  mkdirSync(RUNTIME_DIR, { recursive: true });
  const path = STORE_PATH();
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n");
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* ignore */
  }
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* ignore */
  }
}

function newId(bytes = 8): string {
  return randomBytes(bytes).toString("hex");
}

function initials(name: string): string {
  const parts = String(name || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!parts.length) return "B";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[1]![0]!).toUpperCase();
}

function pickColor(index: number): string {
  return DEFAULT_COLORS[index % DEFAULT_COLORS.length]!;
}

/** 1.27 — true when a path is a bot's workspace (or inside one). */
export function findBotByWorkspacePath(p: string): BotProfile | null {
  const raw = String(p || "").trim();
  if (!raw) return null;
  const abs = resolve(raw);
  let best: BotProfile | null = null;
  for (const b of readStore().bots) {
    const root = resolve(b.workspacePath || "");
    if (!root) continue;
    if (abs === root || abs.startsWith(`${root}/`)) {
      if (!best || root.length > (best.workspacePath || "").length) best = b;
    }
  }
  return best ? publicBot(best) : null;
}

export function isBotWorkspacePath(p: string): boolean {
  const raw = String(p || "").trim();
  if (!raw) return false;
  const root = resolve(botWorkspacesRoot());
  const abs = resolve(raw);
  return abs.startsWith(`${root}/`);
}

export function botWorkspacesRoot(): string {
  const override = (process.env.HOMEBASE_BOT_WORKSPACES_ROOT || "").trim();
  if (override) return resolve(override);
  return join(detectSeatUser().home, "BOT_WORKSPACES");
}

export function ensureBotWorkspacesRoot(): string {
  const root = botWorkspacesRoot();
  mkdirSync(root, { recursive: true, mode: 0o700 });
  try {
    chmodSync(root, 0o700);
  } catch {
    /* ignore */
  }
  chownSeatUser(root);
  return root;
}

function markBotWorkspace(dir: string): void {
  const marker = join(dir, BOT_WORKSPACE_MARKER);
  writeFileSync(marker, new Date().toISOString() + "\n", { mode: 0o600 });
  chownSeatUser(marker);
}

function projectIdForBotSlug(slug: string): string {
  return `hb-bot-${slugId(slug)}`;
}

function ensureBotFolder(slug: string): { path: string; project: Project } {
  const nameErr = validateWorkspaceName(slug);
  if (nameErr) throw new HttpError(400, nameErr);
  const root = ensureBotWorkspacesRoot();
  const target = join(root, slug);
  ensureSeatOwnedDir(target);
  markBotWorkspace(target);
  // Seed a README so the workspace is clearly a bot seat (unique HB copy).
  const readme = join(target, "README.md");
  if (!existsSync(readme)) {
    writeFileSync(
      readme,
      `# ${slug}\n\nHome Base Bot workspace. Files, notes, and work for this seatmate live here.\n`,
      { mode: 0o644 },
    );
    chownSeatUser(readme);
  }
  const id = projectIdForBotSlug(slug);
  const project = upsertProjectFromInput({
    path: target,
    id,
    name: slug,
  });
  return { path: target, project };
}

function publicBot(b: BotProfile): BotProfile {
  return { ...b, skills: normalizeBotSkills(b.skills) };
}

function isFactoryBot(b: BotProfile): boolean {
  return Boolean(String(b.factoryFloorId || "").trim()) || b.factoryRole === "floor_manager";
}

function isFloorManagerBot(b: BotProfile): boolean {
  // The Auditor is sealed the same way as the Floor Manager: hidden from
  // getBot, lists, unhide, delete, generic chat, and cursor jobs.
  const role = String(b.factoryRole || "");
  return role === "floor_manager" || role === "auditor";
}

function findBotRecord(botId: string): BotProfile | null {
  const id = String(botId || "").trim();
  if (!id) return null;
  return (
    readStore().bots.find((x) => x.id === id || x.slug === id || x.projectId === id) ??
    null
  );
}

/** Floor-scoped read. Not the Bots roster and not getBot. */
export function listFactoryBotsForFloor(floorId: string): BotProfile[] {
  const id = String(floorId || "").trim();
  if (!id) return [];
  return readStore()
    .bots.filter((b) => b.factoryFloorId === id)
    .map(publicBot);
}

/** Floor-scoped by-id read for Factory server code. HTTP/MCP use getBot. */
export function findFactoryBot(botId: string): BotProfile | null {
  const b = findBotRecord(botId);
  if (!b || !isFactoryBot(b)) return null;
  return publicBot(b);
}

export function listBotRoster(opts: { includeHidden?: boolean; actor?: unknown } = {}): {
  sections: BotSection[];
  bots: BotProfile[];
  groups: BotGroup[];
  root: string;
  defaultModel: string;
  primaryBotId: string | null;
  collabLevel: number;
  reasoningDepth: number;
  /** Count of bots hidden from the sidebar (so the UI can offer "Hidden bots"). */
  hiddenCount: number;
} {
  ensureSharedBrowserTestingMemory();
  const store = readStore();
  // Factory bots (including the hidden Floor Manager) stay out of the Bots
  // roster unless the caller passed a server-derived human session.
  // includeHidden must not reveal them, and a request-shaped actor cannot.
  const revealFactory = isVerifiedHumanActor(opts.actor);
  const pool = revealFactory ? store.bots : store.bots.filter((b) => !isFactoryBot(b));
  const bots = opts.includeHidden ? pool : pool.filter((b) => !b.hidden);
  const primaryId =
    store.primaryBotId && store.bots.some((b) => b.id === store.primaryBotId)
      ? store.primaryBotId
      : null;
  const sorted = [...bots].sort((a, b) => {
    // Primary bot first, then pinned, then by name.
    if ((a.id === primaryId) !== (b.id === primaryId)) return a.id === primaryId ? -1 : 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const sections = [...store.sections].sort((a, b) => a.order - b.order);
  return {
    sections,
    bots: sorted.map(publicBot),
    groups: [...store.groups],
    root: botWorkspacesRoot(),
    defaultModel: normalizeDefaultModel(store.defaultModel),
    primaryBotId: primaryId,
    collabLevel: normalizeBotLevel(store.collabLevel),
    reasoningDepth: normalizeBotLevel(store.reasoningDepth),
    hiddenCount: store.bots.filter((b) => b.hidden && !isFactoryBot(b)).length,
  };
}

export function isFloorManagerTarget(idOrSlug: string): boolean {
  const b = findBotRecord(idOrSlug);
  return Boolean(b && isFloorManagerBot(b));
}

/** True when id, slug, or project id is any Factory bot, including the Manager. */
export function isFactoryBotTarget(idOrSlug: string): boolean {
  const b = findBotRecord(idOrSlug);
  return Boolean(b && isFactoryBot(b));
}

function argTargetsFactoryBot(value: unknown): boolean {
  if (typeof value === "string") return isFactoryBotTarget(value.trim());
  if (Array.isArray(value)) return value.some((item) => argTargetsFactoryBot(item));
  return false;
}

/** MCP bot tools must not target a Factory bot, including the hidden Floor Manager. */
export function assertNotFloorManagerArgs(args: Record<string, unknown> | null | undefined): void {
  if (!args) return;
  for (const key of [
    "botId",
    "id",
    "bot",
    "slug",
    "name",
    "readerBotId",
    "targetBotId",
    "projectId",
    "botIds",
    "leadBotId",
  ] as const) {
    if (argTargetsFactoryBot(args[key])) {
      throw new HttpError(404, "open it from its Floor");
    }
  }
}

/** True when a path is the Floor Manager workspace or a child of it. */
export function isFloorManagerWorkspacePath(path: string): boolean {
  const raw = String(path || "").trim();
  if (!raw) return false;
  const abs = canonicalExistingPath(raw);
  for (const bot of readStore().bots) {
    if (!isFloorManagerBot(bot)) continue;
    const root = canonicalExistingPath(bot.workspacePath);
    if (abs === root || abs.startsWith(root + "/")) return true;
  }
  return false;
}

function canonicalExistingPath(path: string): string {
  const abs = resolve(path);
  try {
    if (existsSync(abs)) return realpathSync(abs);
  } catch {
    /* keep the normalized path */
  }
  return abs;
}

function refuseFloorManager(bot: BotProfile): void {
  // Every Factory bot, not only the Floor Manager. Generic bot mutations
  // would otherwise rename or hard-delete a developer/qa seat (F1-AC7/AC8).
  if (isFactoryBot(bot)) throw new HttpError(404, "open it from its Floor");
}

export function getBot(botId: string, opts?: { actor?: unknown }): BotProfile | null {
  const b = findBotRecord(botId);
  if (!b) return null;
  if (isFactoryBot(b) && !isVerifiedHumanActor(opts?.actor)) return null;
  return publicBot(b);
}

async function loadCursor() {
  return import("./cursor");
}

export async function createBot(input: {
  name: string;
  slug?: string;
  label?: string;
  color?: string;
  avatar?: string;
  instructions?: string;
  sectionId?: string | null;
  model?: string;
  chatMode?: BotChatMode | string;
  form?: BotPresenceForm | string;
  skills?: BotSkills;
  browserProfile?: string;
  side?: string;
  /** Operator MCP only (homebase_bot_create). Test bots can't be personal-side. */
  isTest?: boolean;
}): Promise<BotProfile> {
  const name = String(input.name || "").trim();
  if (!name) throw new HttpError(400, "name required");
  if (name.length > 64) throw new HttpError(400, "name too long (max 64)");
  if (input.isTest === true && normalizeBotSide(input.side) === "personal") {
    throw new HttpError(400, "a test bot can't be personal-side");
  }

  const slug = String(input.slug || name)
    .trim()
    .replace(/\s+/g, "-");
  const nameErr = validateWorkspaceName(slug);
  if (nameErr) throw new HttpError(400, nameErr);

  const store = readStore();
  if (store.bots.some((b) => b.slug === slug || b.name.toLowerCase() === name.toLowerCase())) {
    throw new HttpError(409, "a bot with this name or slug already exists");
  }
  if (input.sectionId) {
    if (!store.sections.some((s) => s.id === input.sectionId)) {
      throw new HttpError(400, "section not found");
    }
  }

  const { path: workspacePath, project } = ensureBotFolder(slug);
  const { createChat } = await loadCursor();
  const chat = createChat(project.id, {
    title: name,
    cwd: workspacePath,
    origin: "agent",
  });

  const now = Date.now();
  const bot: BotProfile = {
    id: newId(),
    name,
    slug,
    label: input.label ? String(input.label).trim().slice(0, 48) : undefined,
    color: String(input.color || pickColor(store.bots.length)).slice(0, 16),
    avatar: String(input.avatar || initials(name)).slice(0, 4),
    instructions: String(
      input.instructions ||
        `When testing Home Base or web UIs, use the shared Isolated Chrome (homebase_browser_*) — one profile for all bots.`,
    ).slice(0, 8000),
    sectionId: input.sectionId ?? null,
    pinned: false,
    hidden: false,
    projectId: project.id,
    workspacePath,
    primaryChatId: chat.id,
    model: input.model ? String(input.model).trim() : undefined,
    chatMode: normalizeBotChatMode(input.chatMode),
    form: normalizeBotPresenceForm(input.form),
    // Default on: shared Isolated Chrome is the Bot QA surface; vision off.
    skills: normalizeBotSkills(input.skills),
    ...(input.browserProfile === "own" ? { browserProfile: "own" as const } : {}),
    side: normalizeBotSide(input.side),
    ...(input.isTest === true ? { isTest: true } : {}),
    createdAt: now,
    updatedAt: now,
  };
  store.bots.push(bot);
  store.memoryByBotId[bot.id] = store.memoryByBotId[bot.id] || [];
  writeStore(store);
  return publicBot(bot);
}

/**
 * Sync helper for Factory Floor Manager / Factory bots (phase 1 J4).
 * Always hidden from the sidebar; tagged with factoryFloorId + factoryRole.
 */
export function createHiddenFactoryBot(input: {
  name: string;
  slug: string;
  label?: string;
  instructions?: string;
  factoryFloorId: string;
  factoryRole: string;
  avatar?: string;
  color?: string;
  chatMode?: BotChatMode | string;
  /**
   * DevCon1 Floors share the devcon1 Chrome profile. Any other Floor stays
   * unassigned so it gets an isolated profile (F1-AC6).
   */
  side?: "devcon1" | "unassigned";
}): BotProfile {
  const name = String(input.name || "").trim();
  if (!name) throw new HttpError(400, "name required");
  const slug = String(input.slug || "")
    .trim()
    .replace(/\s+/g, "-")
    .toLowerCase();
  const nameErr = validateWorkspaceName(slug);
  if (nameErr) throw new HttpError(400, nameErr);
  const factoryFloorId = String(input.factoryFloorId || "").trim();
  const factoryRole = String(input.factoryRole || "").trim();
  if (!factoryFloorId || !factoryRole) {
    throw new HttpError(400, "factoryFloorId and factoryRole required");
  }

  const store = readStore();
  // The Auditor is not one of the 12 Factory Bot seats.
  const onFloor = store.bots.filter(
    (b) => b.factoryFloorId === factoryFloorId && b.factoryRole !== "auditor",
  ).length;
  if (factoryRole !== "auditor" && onFloor >= FACTORY_BOTS_PER_FLOOR) {
    throw new HttpError(400, "at most 12 Factory Bots per Floor");
  }

  let uniqueSlug = slug;
  let n = 2;
  while (store.bots.some((b) => b.slug === uniqueSlug)) {
    uniqueSlug = `${slug.slice(0, 40)}-${n}`;
    n += 1;
  }

  // Dynamic import avoided: createChat is sync.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createChat } = require("./cursor") as typeof import("./cursor");
  const { path: workspacePath, project } = ensureBotFolder(uniqueSlug);
  const chat = createChat(project.id, {
    title: name,
    cwd: workspacePath,
    origin: "agent",
  });

  const now = Date.now();
  const bot: BotProfile = {
    id: newId(),
    name,
    slug: uniqueSlug,
    label: input.label ? String(input.label).trim().slice(0, 48) : undefined,
    color: String(input.color || pickColor(store.bots.length)).slice(0, 16),
    avatar: String(input.avatar || "FM").slice(0, 4),
    instructions: String(
      input.instructions || "Factory Floor Manager.",
    ).slice(0, 8000),
    sectionId: null,
    pinned: false,
    hidden: true,
    projectId: project.id,
    workspacePath,
    primaryChatId: chat.id,
    chatMode: input.chatMode ? normalizeBotChatMode(input.chatMode) : "agent",
    skills: normalizeBotSkills({ browser: false, vision: false }),
    side: input.side === "devcon1" ? "devcon1" : "unassigned",
    factoryFloorId,
    factoryRole,
    createdAt: now,
    updatedAt: now,
  };
  store.bots.push(bot);
  store.memoryByBotId[bot.id] = store.memoryByBotId[bot.id] || [];
  writeStore(store);
  return publicBot(bot);
}

export function updateBot(
  botId: string,
  patch: Partial<{
    name: string;
    label: string | null;
    color: string;
    avatar: string;
    instructions: string;
    sectionId: string | null;
    pinned: boolean;
    hidden: boolean;
    model: string | null;
    chatMode: BotChatMode | string | null;
    form: BotPresenceForm | string | null;
    skills: BotSkills;
    browserProfile: string | null;
    side: string | null;
  }>,
): BotProfile {
  const store = readStore();
  const idx = store.bots.findIndex((b) => b.id === botId || b.slug === botId);
  if (idx < 0) throw new HttpError(404, "bot not found");
  const bot = store.bots[idx]!;
  refuseFloorManager(bot);

  if (patch.name != null) {
    const name = String(patch.name).trim();
    if (!name) throw new HttpError(400, "name required");
    if (name.length > 64) throw new HttpError(400, "name too long");
    bot.name = name;
  }
  if (patch.label !== undefined) {
    bot.label = patch.label == null ? undefined : String(patch.label).trim().slice(0, 48);
  }
  if (patch.color != null) bot.color = String(patch.color).slice(0, 16);
  if (patch.avatar != null) bot.avatar = String(patch.avatar).slice(0, 4);
  if (patch.instructions != null) {
    bot.instructions = String(patch.instructions).slice(0, 8000);
  }
  if (patch.sectionId !== undefined) {
    if (patch.sectionId && !store.sections.some((s) => s.id === patch.sectionId)) {
      throw new HttpError(400, "section not found");
    }
    bot.sectionId = patch.sectionId;
  }
  if (typeof patch.pinned === "boolean") bot.pinned = patch.pinned;
  if (typeof patch.hidden === "boolean") bot.hidden = patch.hidden;
  if (patch.model !== undefined) {
    bot.model = patch.model == null || !String(patch.model).trim()
      ? undefined
      : String(patch.model).trim();
  }
  if (patch.chatMode !== undefined) {
    bot.chatMode =
      patch.chatMode == null || !String(patch.chatMode).trim()
        ? "agent"
        : normalizeBotChatMode(patch.chatMode);
  }
  if (patch.form !== undefined) {
    bot.form =
      patch.form == null || !String(patch.form).trim()
        ? undefined
        : normalizeBotPresenceForm(patch.form);
  }
  if (patch.browserProfile !== undefined) {
    if (patch.browserProfile === "own") bot.browserProfile = "own";
    else if (patch.browserProfile == null || patch.browserProfile === "side" || patch.browserProfile === "shared") {
      delete bot.browserProfile;
    } else throw new HttpError(400, 'browserProfile must be "side" or "own"');
  }
  if (patch.side !== undefined) bot.side = normalizeBotSide(patch.side);
  if (patch.skills) {
    // Fields not given keep their current value.
    bot.skills = normalizeBotSkills(patch.skills, bot.skills);
  }
  bot.updatedAt = Date.now();
  store.bots[idx] = bot;
  writeStore(store);
  return publicBot(bot);
}

/** Normalized folder slug for a bot (same rule createBot uses). */
export function normalizeBotSlug(raw: unknown): string {
  const slug = String(raw ?? "")
    .trim()
    .replace(/\s+/g, "-");
  const err = validateWorkspaceName(slug);
  if (err) throw new HttpError(400, err);
  return slug;
}

/**
 * 1.26: rename a bot's workspace folder (slug). Keeps the bot id, project id
 * and chat ids, so chats, routines, triggers, workers, secrets and groups stay
 * attached. Moves the folder on disk and repoints the project. Callers handle
 * chat cwd / routine path rebasing (bot_clone.renameBot).
 */
export function renameBotSlugInStore(
  botId: string,
  rawSlug: unknown,
): { bot: BotProfile; oldPath: string; newPath: string } {
  const slug = normalizeBotSlug(rawSlug);
  const existing = findBotRecord(botId);
  if (existing) refuseFloorManager(existing);
  const store = readStore();
  const idx = store.bots.findIndex((b) => b.id === botId || b.slug === botId);
  if (idx < 0) throw new HttpError(404, "bot not found");
  const bot = store.bots[idx]!;
  if (bot.slug === slug) return { bot: publicBot(bot), oldPath: bot.workspacePath, newPath: bot.workspacePath };
  if (store.bots.some((b) => b.id !== bot.id && b.slug.toLowerCase() === slug.toLowerCase())) {
    throw new HttpError(409, "another bot already uses this slug");
  }
  const root = resolve(ensureBotWorkspacesRoot());
  const oldPath = resolve(bot.workspacePath);
  const newPath = resolve(join(root, slug));
  if (!newPath.startsWith(root + "/")) throw new HttpError(400, "slug must stay inside the bot workspaces folder");
  if (existsSync(newPath)) throw new HttpError(409, `a folder named ${slug} already exists in the bot workspaces`);
  if (!existsSync(oldPath)) throw new HttpError(409, "this bot's workspace folder is missing; nothing to rename");
  renameSync(oldPath, newPath);
  try {
    upsertProjectFromInput({ path: newPath, id: bot.projectId, name: slug });
  } catch (e) {
    // Put the folder back so nothing points at a missing path.
    try {
      renameSync(newPath, oldPath);
    } catch {
      /* ignore */
    }
    throw new HttpError(500, `could not repoint the project: ${e instanceof Error ? e.message : String(e)}`);
  }
  bot.slug = slug;
  bot.workspacePath = newPath;
  bot.updatedAt = Date.now();
  store.bots[idx] = bot;
  writeStore(store);
  return { bot: publicBot(bot), oldPath, newPath };
}

function removeBotRecord(botId: string): BotProfile {
  const store = readStore();
  const idx = store.bots.findIndex((b) => b.id === botId || b.slug === botId);
  if (idx < 0) throw new HttpError(404, "bot not found");
  const bot = store.bots[idx]!;
  store.bots.splice(idx, 1);
  delete store.memoryByBotId[bot.id];
  if (store.primaryBotId === bot.id) store.primaryBotId = null;
  store.groups = store.groups
    .map((g) => {
      const seats = { ...(g.seats || {}) };
      delete seats[bot.id];
      return {
        ...g,
        botIds: g.botIds.filter((id) => id !== bot.id),
        seats,
        leadBotId: g.leadBotId === bot.id ? null : g.leadBotId,
      };
    })
    .filter((g) => g.botIds.length >= 2);
  writeStore(store);

  // Tombstone workspace so reconcile won't resurrect; leave files on disk.
  try {
    const tomb = join(bot.workspacePath, BOT_WORKSPACE_TOMBSTONE);
    writeFileSync(tomb, new Date().toISOString() + "\n", { mode: 0o600 });
  } catch {
    /* ignore */
  }
  try {
    deleteProject(bot.projectId);
  } catch {
    /* ignore */
  }
  return bot;
}

export function deleteBot(botId: string): { ok: true; projectId: string } {
  const existing = findBotRecord(botId);
  if (!existing) throw new HttpError(404, "bot not found");
  refuseFloorManager(existing);
  const bot = removeBotRecord(existing.id);
  return { ok: true, projectId: bot.projectId };
}

/** Drop Factory bots left behind when Floor create rolls back. Not a user delete. */
export function discardFloorBots(floorId: string): number {
  const id = String(floorId || "").trim();
  if (!id) return 0;
  const victims = readStore()
    .bots.filter((b) => b.factoryFloorId === id)
    .map((b) => b.id);
  for (const botId of victims) {
    try {
      removeBotRecord(botId);
    } catch {
      /* keep going so the floor record can still be removed */
    }
  }
  return victims.length;
}

export function upsertBotSection(input: {
  id?: string;
  name: string;
  order?: number;
}): BotSection {
  const name = String(input.name || "").trim();
  if (!name) throw new HttpError(400, "section name required");
  if (name.length > 48) throw new HttpError(400, "section name too long");
  const store = readStore();
  const id = String(input.id || "").trim() || newId(4);
  const existing = store.sections.findIndex((s) => s.id === id);
  const order =
    typeof input.order === "number"
      ? input.order
      : existing >= 0
        ? store.sections[existing]!.order
        : store.sections.length;
  const section: BotSection = { id, name, order };
  if (existing >= 0) store.sections[existing] = section;
  else store.sections.push(section);
  writeStore(store);
  return section;
}

export function deleteBotSection(sectionId: string): { ok: true } {
  const store = readStore();
  const before = store.sections.length;
  store.sections = store.sections.filter((s) => s.id !== sectionId);
  if (store.sections.length === before) throw new HttpError(404, "section not found");
  for (const b of store.bots) {
    if (b.sectionId === sectionId) b.sectionId = null;
  }
  for (const g of store.groups) {
    if (g.sectionId === sectionId) g.sectionId = null;
  }
  writeStore(store);
  return { ok: true };
}

export function listBotMemory(botId: string): {
  bot: BotMemoryItem[];
  shared: BotMemoryItem[];
} {
  const bot = getBot(botId);
  if (!bot) throw new HttpError(404, "bot not found");
  const store = readStore();
  return {
    bot: [...(store.memoryByBotId[bot.id] || [])],
    shared: [...store.sharedMemory],
  };
}

export function addBotMemory(input: {
  botId?: string;
  text: string;
  kind?: BotMemoryKind;
  shared?: boolean;
  source?: BotMemoryItem["source"];
}): BotMemoryItem {
  const text = String(input.text || "").trim();
  if (!text) throw new HttpError(400, "text required");
  const memoryBot = String(input.botId || "").trim();
  if (memoryBot && isFactoryBotTarget(memoryBot)) {
    throw new HttpError(404, "open it from its Floor");
  }
  if (text.length > 2000) throw new HttpError(400, "memory text too long (max 2000)");
  const kind: BotMemoryKind = normalizeMemoryKind(input.kind);
  const now = Date.now();
  const item: BotMemoryItem = {
    id: newId(6),
    kind,
    text,
    shared: !!input.shared,
    createdAt: now,
    updatedAt: now,
    source: input.source || "human",
  };
  const store = readStore();
  if (item.shared) {
    store.sharedMemory.push(item);
  } else {
    const botId = String(input.botId || "").trim();
    if (!botId) throw new HttpError(400, "botId required for non-shared memory");
    const bot = store.bots.find((b) => b.id === botId || b.slug === botId);
    if (!bot) throw new HttpError(404, "bot not found");
    const list = store.memoryByBotId[bot.id] || [];
    list.push(item);
    store.memoryByBotId[bot.id] = capBotMemory(list);
  }
  writeStore(store);
  return item;
}

const MAX_BOT_LASTING_MEMORY = 80;
const MAX_BOT_WORK_LOG = 40;

/**
 * Cap per-bot memory to keep prompts lean. Work-log entries are capped on
 * their own so a busy bot's log can never push out its rules and preferences.
 */
function capBotMemory(list: BotMemoryItem[]): BotMemoryItem[] {
  const lasting = list.filter((m) => m.kind !== "work_log").slice(-MAX_BOT_LASTING_MEMORY);
  const logs = list.filter((m) => m.kind === "work_log").slice(-MAX_BOT_WORK_LOG);
  const keep = new Set([...lasting, ...logs]);
  return list.filter((m) => keep.has(m));
}

function localDateStamp(at = Date.now()): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Secrets never belong in memory — reject the obvious shapes before storing. */
export function looksLikeSecret(text: string): boolean {
  const t = String(text || "");
  return (
    // "password is hunter2" / "api key: abc123…" — the value must look like a
    // credential (has a digit or symbol), so "the token is rotated nightly" passes.
    /\b(pass(word|code|phrase)?|secret|api[_ -]?key|token|private key)\b\s*(is|=|:)\s*["']?(?=\S*[\d!@#$%^&*])\S{6,}/i.test(
      t,
    ) ||
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(t) ||
    /\b(sk|pk|rk)_(live|test)_[A-Za-z0-9]{12,}/.test(t) ||
    /\b(ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/.test(t) ||
    /\bhb_mcp_[A-Za-z0-9_-]{12,}/.test(t) ||
    /\b\d{4}[ -]?\d{4}[ -]?\d{4}[ -]?\d{4}\b/.test(t)
  );
}

export const MEMORY_SECRET_REFUSAL =
  "That looks like a secret. Passwords, keys, and card numbers are never stored in memory.";

/**
 * Shared secret detector for memory writes. The seatmate tool and the human
 * route both call this — do not copy {@link looksLikeSecret}.
 */
export function refuseSecretMemory(text: string): void {
  if (looksLikeSecret(String(text || "").trim())) {
    throw new HttpError(400, MEMORY_SECRET_REFUSAL);
  }
}

/**
 * A bot saving to its own memory (or to the shared "about the operator"
 * facts). Seatmates get this instead of the roster-wide memory tools.
 */
export function rememberForBot(input: {
  botId: string;
  text: string;
  kind?: BotMemoryKind;
  shared?: boolean;
}): BotMemoryItem {
  const text = String(input.text || "").trim();
  refuseSecretMemory(text);
  const kind: BotMemoryKind = input.kind === "work_log" ? "fact" : input.kind || "fact";
  if (!input.shared) {
    // Same lasting fact twice adds nothing — refresh instead of duplicating.
    const store = readStore();
    const bot = store.bots.find((b) => b.id === input.botId || b.slug === input.botId);
    if (!bot) throw new HttpError(404, "bot not found");
    const dup = (store.memoryByBotId[bot.id] || []).find(
      (m) => m.kind === kind && m.text.trim().toLowerCase() === text.toLowerCase(),
    );
    if (dup) {
      dup.updatedAt = Date.now();
      writeStore(store);
      return dup;
    }
  } else {
    const store = readStore();
    const dup = store.sharedMemory.find(
      (m) => m.text.trim().toLowerCase() === text.toLowerCase(),
    );
    if (dup) return dup;
  }
  return addBotMemory({
    botId: input.botId,
    text,
    kind,
    shared: !!input.shared,
    source: "chat",
  });
}

/** A bot forgetting one of its own memories (never another bot's). */
export function forgetForBot(input: { botId: string; memoryId: string }): {
  ok: true;
  removed: boolean;
} {
  const store = readStore();
  const bot = store.bots.find((b) => b.id === input.botId || b.slug === input.botId);
  if (!bot) throw new HttpError(404, "bot not found");
  const memoryId = String(input.memoryId || "").trim();
  if (!memoryId) throw new HttpError(400, "memoryId required");
  const list = store.memoryByBotId[bot.id] || [];
  const next = list.filter((m) => m.id !== memoryId);
  const removed = next.length !== list.length;
  if (removed) {
    store.memoryByBotId[bot.id] = next;
    writeStore(store);
  }
  return { ok: true, removed };
}

/** Dated work-log line (what the bot did), kept separately capped from lasting memory. */
export function appendBotWorkLog(botId: string, summary: string): BotMemoryItem | null {
  const line = String(summary || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!line || looksLikeSecret(line)) return null;
  const store = readStore();
  const bot = store.bots.find((b) => b.id === botId || b.slug === botId);
  if (!bot) return null;
  const now = Date.now();
  const text = `${localDateStamp(now)}: ${line.slice(0, 240)}`;
  const list = store.memoryByBotId[bot.id] || [];
  const last = list[list.length - 1];
  if (last && last.kind === "work_log" && last.text === text) return last;
  const item: BotMemoryItem = {
    id: newId(6),
    kind: "work_log",
    text,
    shared: false,
    createdAt: now,
    updatedAt: now,
    source: "system",
  };
  list.push(item);
  store.memoryByBotId[bot.id] = capBotMemory(list);
  writeStore(store);
  return item;
}

export function forgetBotMemory(input: {
  memoryId: string;
  botId?: string;
}): { ok: true; removed: boolean } {
  const memoryId = String(input.memoryId || "").trim();
  if (!memoryId) throw new HttpError(400, "memoryId required");
  const store = readStore();
  let removed = false;
  const sharedBefore = store.sharedMemory.length;
  store.sharedMemory = store.sharedMemory.filter((m) => m.id !== memoryId);
  if (store.sharedMemory.length !== sharedBefore) removed = true;

  const botId = String(input.botId || "").trim();
  if (botId) {
    const bot = store.bots.find((b) => b.id === botId || b.slug === botId);
    if (bot && store.memoryByBotId[bot.id]) {
      const before = store.memoryByBotId[bot.id]!.length;
      store.memoryByBotId[bot.id] = store.memoryByBotId[bot.id]!.filter(
        (m) => m.id !== memoryId,
      );
      if (store.memoryByBotId[bot.id]!.length !== before) removed = true;
    }
  } else {
    for (const id of Object.keys(store.memoryByBotId)) {
      const before = store.memoryByBotId[id]!.length;
      store.memoryByBotId[id] = store.memoryByBotId[id]!.filter(
        (m) => m.id !== memoryId,
      );
      if (store.memoryByBotId[id]!.length !== before) removed = true;
    }
  }
  writeStore(store);
  return { ok: true, removed };
}

/**
 * Standing note injected for every bot: shared Isolated Chrome is the UI test
 * surface (one profile for all seatmates — same idea as shared Grok bot chat).
 */
export const BOT_SHARED_BROWSER_TESTING_NOTE =
  `UI testing (Home Base Isolated Chrome — shared): When testing Home Base or any web UI as a Bot ` +
  `(not only from Agent chat), use homebase_browser_* tools. There is ONE shared Chrome profile ` +
  `under .runtime/browser/profile for this Home Base — not a per-bot browser and not the operator's ` +
  `personal Chrome. Loop: homebase_browser_open → homebase_browser_observe → click/fill by ref → ` +
  `observe again. Prefer observe over screenshots. Because every bot shares this one browser and its ` +
  `sign-ins, you take it in turns: if a teammate is using it you are told who — coordinate with them ` +
  `rather than retrying blindly, and call homebase_browser_release when you are done. The operator can ` +
  `watch it live and Take control from the Browser panel in Bots. When a step needs a human (SSO, ` +
  `passkey, CAPTCHA, 2FA) use homebase_browser_ask_human; for passwords use homebase_browser_ask_secret ` +
  `(never paste secrets into chat).`;

const SHARED_BROWSER_MEMORY_TEXT =
  `Isolated Chrome for Bot QA is shared (one .runtime/browser/profile). Seatmates test Home Base and ` +
  `web UIs with homebase_browser_open/observe/click/fill — same shared env, viewable and take-controllable ` +
  `in the Chat Browser dock. Do not invent per-bot browser folders.`;

/** Ensure shared operator memory includes Isolated Chrome testing guidance. */
export function ensureSharedBrowserTestingMemory(): void {
  const store = readStore();
  const needle = "Isolated Chrome for Bot QA is shared";
  if (store.sharedMemory.some((m) => String(m.text || "").includes(needle))) return;
  store.sharedMemory.push({
    id: newId(),
    kind: "rule",
    text: SHARED_BROWSER_MEMORY_TEXT,
    shared: true,
    source: "system",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  writeStore(store);
}

function oneLine(text: string, max: number): string {
  const t = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function browserProfileLine(bot: BotProfile): string {
  const key = botBrowserProfileKey(bot);
  if (bot.browserProfile === "own") {
    return `For you specifically: homebase_browser_* runs on YOUR OWN Chrome profile, so your sign-ins and cookies are not shared with teammates. The browser window itself is still taken in turns.`;
  }
  if (key === "side-devcon1" || key === "side-personal") {
    const side = key === "side-devcon1" ? "DevCon1" : "personal";
    return `For you specifically: homebase_browser_* runs on the ${side} Chrome profile, shared only with the other ${side} bots, so ${side} sign-ins never mix with the other side's. The browser window itself is still taken in turns.`;
  }
  return `For you specifically: you have no side assigned yet, so homebase_browser_* runs on a Chrome profile isolated to you (no sign-ins shared). The browser window itself is still taken in turns.`;
}

/** Roster side report: bots per side, unassigned listed by name. */
export function botSideReport(): { devcon1: string[]; personal: string[]; unassigned: string[] } {
  const out = { devcon1: [] as string[], personal: [] as string[], unassigned: [] as string[] };
  for (const b of readStore().bots) out[b.side === "devcon1" || b.side === "personal" ? b.side : "unassigned"].push(b.name);
  return out;
}

/**
 * One-time 1.26 migration (runs on first read): give every bot without a side
 * a best-guess side from its name/label/rooms/instructions (else unassigned)
 * and fold the old "shared" browser mode into the new default ("side").
 * Touches no browser profile folders; the operator's shared profile stays.
 */
function migrateSidesV126(store: Store): Store {
  if (store.sidesMigrated) return store;
  const log: Record<string, BotSide> = {};
  for (const b of store.bots) {
    if ((b.browserProfile as string | undefined) === "shared") delete b.browserProfile;
    if (b.side) continue;
    const rooms = store.groups.filter((g) => g.botIds.includes(b.id)).map((g) => g.name);
    b.side = inferBotSide(b, rooms);
    log[b.name] = b.side;
  }
  store.sidesMigrated = true;
  store.sidesMigrationLog = log;
  writeStore(store);
  return store;
}

/** What the side migration guessed, plus who is still unassigned. */
export function botSideMigrationReport(): { guessed: Record<string, BotSide>; unassigned: string[] } {
  return { guessed: { ...(readStore().sidesMigrationLog || {}) }, unassigned: botSideReport().unassigned };
}

/**
 * Persona + memory + how-you-work protocol for one bot. Injected on every run
 * in that bot's workspace (one-to-one chat, team-room turns, routines, DMs).
 * Behavior scales with the two operator dials (collaboration / reasoning depth).
 */
export function buildBotPromptContext(
  botId: string,
  opts: {
    /** This run is the bot's turn in that team room (its seat), not its own chat. */
    roomGroupId?: string;
  } = {},
): string {
  ensureSharedBrowserTestingMemory();
  const bot = getBot(botId);
  if (!bot) return "";
  const store = readStore();
  const inRoom = opts.roomGroupId
    ? store.groups.find((g) => g.id === opts.roomGroupId && g.botIds.includes(bot.id)) || null
    : null;
  const settings = getBotsSettings();
  const collab = collabPolicy(settings.collabLevel);
  const depth = depthPolicy(settings.reasoningDepth);
  const primaryId = getPrimaryBotId();
  const isPrimary = primaryId === bot.id;
  const mem = listBotMemory(bot.id);

  const lines: string[] = [
    `[Home Base Bot]`,
    `You are "${bot.name}"${bot.label ? ` (${bot.label})` : ""}, a persistent AI teammate in Home Base Bots. ` +
      `You are one of several bots who work for the operator like a small team of colleagues. ` +
      `Speak and act as ${bot.name}, in the first person — not as a generic assistant.`,
    `Your workspace is ${bot.workspacePath} (project ${bot.projectId}). Files you leave there persist between tasks.`,
  ];
  if (isPrimary) {
    lines.push(
      `You are the operator's primary bot: their main point of contact. Coordinate the other bots — ` +
        `route work to the right specialist, keep track of what is outstanding, and give the operator ` +
        `one clear picture instead of making them chase each bot.`,
    );
  }
  if (bot.instructions.trim()) {
    lines.push(`Your job (standing instructions):\n${bot.instructions.trim()}`);
  }

  const shared = mem.shared.map((m) => `- [${m.kind}] ${m.text}`);
  if (shared.length) {
    lines.push(`About the operator (shared by all bots):\n${shared.join("\n")}`);
  }
  const lasting = mem.bot.filter((m) => m.kind !== "work_log");
  if (lasting.length) {
    lines.push(
      `Your memory (rules, preferences, facts):\n${lasting
        .map((m) => `- [${m.kind}] ${m.text} (id ${m.id})`)
        .join("\n")}`,
    );
  }
  const logs = mem.bot.filter((m) => m.kind === "work_log").slice(-12);
  if (logs.length) {
    lines.push(`Your recent work log:\n${logs.map((m) => `- ${m.text}`).join("\n")}`);
  }

  const mates = store.bots.filter((b) => b.id !== bot.id && !b.hidden);
  if (mates.length) {
    lines.push(
      `Your teammates:\n${mates
        .map((b) => {
          const role = b.label || oneLine(b.instructions, 90) || "teammate";
          return `- ${b.name}${b.id === primaryId ? " [primary]" : ""} — ${role}`;
        })
        .join("\n")}`,
    );
  }
  const rooms = store.groups.filter((g) => g.botIds.includes(bot.id));
  if (rooms.length) {
    lines.push(
      `Team rooms you are in:\n${rooms
        .map((g) => {
          const names = g.botIds
            .filter((id) => id !== bot.id)
            .map((id) => store.bots.find((b) => b.id === id)?.name)
            .filter(Boolean);
          return `- "${g.name}" with ${names.join(", ")}`;
        })
        .join("\n")}`,
    );
  }

  lines.push(...operatingRulesBlock());
  lines.push(
    `=== HOW YOU WORK (reasoning depth ${depth.level}/${BOT_LEVEL_MAX}: ${depth.name}) ===`,
    ...depthProtocolLines(depth.level).map((l) => `- ${l}`),
    `- When there is work to do, do it with your tools rather than describing what could be done. ` +
      `Say plainly what you did, what you found, and what is still open.`,
    `=== TEAMWORK (collaboration ${collab.level}/${BOT_LEVEL_MAX}: ${collab.name}) ===`,
    ...(inRoom
      ? roomTeamworkLines(inRoom, bot.id, store.bots, collab.botToBot)
      : collabSoloLines(collab.level)
    ).map((l) => `- ${l}`),
    `=== MEMORY ===`,
    `- You decide what is worth remembering. Save lasting rules, preferences, and facts with ` +
      `homebase_bot_remember (kind: rule | preference | fact | workstream | entity; shared:true only for facts about ` +
      `the operator that every bot should know, like their name or time zone). workstream = the state of an ongoing ` +
      `project; entity = a person, company or account you deal with.`,
    `- Recall before you ask: homebase_bot_memory_search finds older memories and your full work log by keyword.`,
    `- When the operator corrects you or states a standing preference, remember it without being asked. ` +
      `Fix or drop outdated memories with homebase_bot_forget. Your work log is kept for you automatically.`,
    `- Never store secrets, passwords, keys, or payment details. For numbers that change, look them up again.`,
    ...(bot.skills?.browser === false
      ? [`=== BROWSER ===`, `The shared browser is turned off for you; don't try homebase_browser_* tools.`]
      : [`=== BROWSER ===`, BOT_SHARED_BROWSER_TESTING_NOTE, browserProfileLine(bot)]),
    `=== ROUTINES ===`,
    `Recurring or scheduled work: homebase_bot_routine_list/create/update/delete/run. ` +
      `Schedules run on the server without waking a model; an optional http/shell preflight decides wakeWhen. ` +
      `You may manage routines for yourself or teammates.` +
      (collab.selfFollowUps
        ? ` For a one-off check-in later, use homebase_bot_followup.`
        : ``),
    botSkillFilesPrompt(bot.workspacePath),
    botTasksPromptBlock(bot.id),
  );
  return lines.join("\n");
}

/**
 * Teamwork lines for a turn taken in a team room. Replaces the one-to-one
 * lines (which point at private teammate messages) so a conversation that
 * started in the room stays in the room.
 */
function roomTeamworkLines(
  group: BotGroup,
  selfId: string,
  bots: BotProfile[],
  botToBot: boolean,
): string[] {
  const names = group.botIds
    .filter((id) => id !== selfId)
    .map((id) => bots.find((b) => b.id === id)?.name)
    .filter(Boolean)
    .join(", ");
  const out = [
    `Right now you are taking a turn in the team room "${group.name}" (with ${names || "your teammates"}). ` +
      `What you reply is posted there under your name, and every member reads it.`,
  ];
  if (!botToBot) {
    out.push("Answer the operator yourself. Do not message other bots.");
    return out;
  }
  out.push(
    "Keep the conversation in the room: to hand off or ask a member of this room, @mention them in your reply. " +
      "Do not message them privately with homebase_team_message.",
    "homebase_team_message is only for a bot outside this room, or when the operator explicitly asked for a private message.",
  );
  return out;
}

export async function createBotGroup(input: {
  name?: string;
  botIds: string[];
  sectionId?: string | null;
}): Promise<BotGroup> {
  const ids = Array.from(
    new Set((input.botIds || []).map((x) => String(x).trim()).filter(Boolean)),
  );
  if (ids.length < 2 || ids.length > 6) {
    throw new HttpError(400, "group needs 2–6 bots");
  }
  const store = readStore();
  const bots: BotProfile[] = [];
  for (const id of ids) {
    if (isFactoryBotTarget(id)) throw new HttpError(404, "open it from its Floor");
    const b = store.bots.find((x) => x.id === id || x.slug === id);
    if (!b) throw new HttpError(404, `bot not found: ${id}`);
    bots.push(b);
  }
  if (input.sectionId && !store.sections.some((s) => s.id === input.sectionId)) {
    throw new HttpError(400, "section not found");
  }
  const host = bots[0]!;
  const name =
    String(input.name || "").trim() ||
    bots.map((b) => b.name).join(" · ").slice(0, 64);
  const { createChat } = await loadCursor();
  const chat = createChat(host.projectId, {
    title: name,
    cwd: host.workspacePath,
    origin: "agent",
  });
  const now = Date.now();
  const group: BotGroup = {
    id: newId(),
    name,
    botIds: bots.map((b) => b.id),
    projectId: host.projectId,
    chatId: chat.id,
    sectionId: input.sectionId ?? null,
    leadBotId: null,
    seats: {},
    createdAt: now,
    updatedAt: now,
  };
  store.groups.push(group);
  writeStore(store);
  return group;
}

export function updateBotGroup(
  groupId: string,
  patch: Partial<{
    name: string;
    botIds: string[];
    sectionId: string | null;
    leadBotId: string | null;
  }>,
): BotGroup {
  const store = readStore();
  const idx = store.groups.findIndex((g) => g.id === groupId);
  if (idx < 0) throw new HttpError(404, "group not found");
  const g = store.groups[idx]!;
  if (patch.name != null) {
    const name = String(patch.name).trim();
    if (!name) throw new HttpError(400, "name required");
    g.name = name.slice(0, 64);
  }
  if (patch.botIds) {
    const ids = Array.from(
      new Set(patch.botIds.map((x) => String(x).trim()).filter(Boolean)),
    );
    if (ids.length < 2 || ids.length > 6) {
      throw new HttpError(400, "group needs 2–6 bots");
    }
    for (const id of ids) {
      if (isFactoryBotTarget(id)) throw new HttpError(404, "open it from its Floor");
      if (!store.bots.some((b) => b.id === id)) {
        throw new HttpError(404, `bot not found: ${id}`);
      }
    }
    g.botIds = ids;
    if (g.leadBotId && !ids.includes(g.leadBotId)) g.leadBotId = null;
  }
  if (patch.sectionId !== undefined) {
    if (patch.sectionId && !store.sections.some((s) => s.id === patch.sectionId)) {
      throw new HttpError(400, "section not found");
    }
    g.sectionId = patch.sectionId;
  }
  if (patch.leadBotId !== undefined) {
    if (patch.leadBotId && isFactoryBotTarget(patch.leadBotId)) {
      throw new HttpError(404, "open it from its Floor");
    }
    if (patch.leadBotId && !g.botIds.includes(patch.leadBotId)) {
      throw new HttpError(400, "lead must be a member of the group");
    }
    g.leadBotId = patch.leadBotId || null;
  }
  g.updatedAt = Date.now();
  store.groups[idx] = g;
  writeStore(store);
  return g;
}

export function deleteBotGroup(groupId: string): { ok: true } {
  const store = readStore();
  const before = store.groups.length;
  store.groups = store.groups.filter((g) => g.id !== groupId);
  if (store.groups.length === before) throw new HttpError(404, "group not found");
  writeStore(store);
  return { ok: true };
}

export function getBotGroup(groupId: string): BotGroup | null {
  return readStore().groups.find((g) => g.id === groupId) || null;
}

/** Members of a room in roster order (skips bots that no longer exist). */
export function groupMembers(group: BotGroup): BotProfile[] {
  const store = readStore();
  return group.botIds
    .map((id) => store.bots.find((b) => b.id === id))
    .filter((b): b is BotProfile => {
      if (!b) return false;
      return !isFloorManagerBot(b);
    })
    .map((b) => publicBot(b));
}

/**
 * Who triages unaddressed messages and wraps up: the room's chosen lead, else
 * the operator's primary bot when it is a member, else the first member.
 */
export function resolveGroupLead(group: BotGroup): BotProfile | null {
  const members = groupMembers(group);
  if (!members.length) return null;
  const chosen = group.leadBotId && members.find((b) => b.id === group.leadBotId);
  if (chosen) return chosen;
  const primaryId = getPrimaryBotId();
  const primary = primaryId && members.find((b) => b.id === primaryId);
  return primary || members[0]!;
}

/**
 * The member's private agent session for this room (a chat in that bot's own
 * project, so it runs in its own workspace with its own memory). Created once.
 */
export async function ensureGroupSeat(groupId: string, botId: string): Promise<string> {
  const store = readStore();
  const g = store.groups.find((x) => x.id === groupId);
  if (!g) throw new HttpError(404, "group not found");
  const bot = store.bots.find((b) => b.id === botId);
  if (!bot || !g.botIds.includes(bot.id)) throw new HttpError(404, "bot is not in this group");
  if (isFloorManagerBot(bot)) throw new HttpError(404, "open it from its Floor");
  const { createChat, getWorkspace, markSeatChat } = await loadCursor();
  const existing = g.seats?.[bot.id];
  if (existing && getWorkspace(bot.projectId).tabs.some((t) => t.id === existing)) {
    markSeatChat(bot.projectId, existing);
    return existing;
  }
  const chat = createChat(bot.projectId, {
    title: `Room: ${g.name}`.slice(0, 64),
    cwd: bot.workspacePath,
    origin: "agent",
    seat: true,
  });
  // Re-read: createChat may have touched other state while we were here.
  const fresh = readStore();
  const fg = fresh.groups.find((x) => x.id === groupId);
  if (fg) {
    fg.seats = { ...(fg.seats || {}), [bot.id]: chat.id };
    writeStore(fresh);
  }
  return chat.id;
}

/** Every seat chat id that lives in this bot project (across all rooms). */
export function listSeatChatIds(projectId: string): string[] {
  const store = readStore();
  const bot = store.bots.find((b) => b.projectId === projectId);
  if (!bot) return [];
  const out: string[] = [];
  for (const g of store.groups) {
    const id = g.seats?.[bot.id];
    if (id) out.push(id);
  }
  return out;
}

/** Room whose member seat is this chat (bot project + chat id), if any. */
export function findBotGroupBySeat(
  projectId: string,
  chatId: string,
): { group: BotGroup; botId: string } | null {
  const store = readStore();
  const bot = store.bots.find((b) => b.projectId === projectId);
  if (!bot) return null;
  for (const g of store.groups) {
    if (g.seats?.[bot.id] === chatId) return { group: g, botId: bot.id };
  }
  return null;
}

/**
 * Who is in a team room, for the turn prompt of one member. Each member is a
 * separate agent — nobody voices anyone else.
 */
export function buildGroupPromptContext(groupId: string, forBotId?: string): string {
  const g = getBotGroup(groupId);
  if (!g) return "";
  const members = groupMembers(g);
  const lead = resolveGroupLead(g);
  const primaryId = getPrimaryBotId();
  const lines: string[] = [`[Team room: "${g.name}"]`, `Members (each is a separate bot with its own workspace and memory):`];
  for (const b of members) {
    const tags = [
      b.id === forBotId ? "you" : "",
      lead && b.id === lead.id ? "lead" : "",
      b.id === primaryId ? "primary" : "",
    ].filter(Boolean);
    const role = b.label || oneLine(b.instructions, 140) || "teammate";
    lines.push(`- ${b.name}${tags.length ? ` [${tags.join(", ")}]` : ""} — ${role}`);
  }
  lines.push(`The operator is the human you all work for.`);
  return lines.join("\n");
}

/** Tests only: stub startCursorRun so start failures can be exercised without the SDK. */
type StartCursorRunFn = (
  projectId: string,
  opts: Record<string, unknown>,
) => Promise<void>;
let startCursorRunForTests: StartCursorRunFn | null = null;
export function _setStartCursorRunForTests(fn: StartCursorRunFn | null): void {
  startCursorRunForTests = fn;
}

/** Non-empty when this bot may not start a new agent pass (its Floor is paused). */
export function botRunBlockedReason(bot: { factoryFloorId?: string } | null | undefined): string {
  const floorId = String(bot?.factoryFloorId || "").trim();
  if (!floorId) return "";
  const { isFloorIdPaused } = require("./factory/floors") as typeof import("./factory/floors");
  return isFloorIdPaused(floorId)
    ? "This Floor is paused, so no further agent pass was started. Resume the Floor to continue."
    : "";
}

/**
 * Dispatch a message into a bot's primary chat (MCP / API control).
 * Returns once the run has started, or with status "error" if start failed
 * (no model, no key, spawn failure, BOT_HOOK_REFUSED, …).
 */
export async function botChatSend(input: {
  botId: string;
  prompt: string;
  sourceLabel?: string;
  waitMs?: number;
  /** Optional one-shot mode for this run (does not persist). */
  mode?: BotChatMode | string;
  /** Optional one-shot model for this run (does not persist). */
  model?: string;
  /** Recursive overlay. Omit to follow the app-wide setting (fresh install: off). */
  recursive?: unknown;
  /** Set only by the Factory floor route. Generic callers cannot drive the Floor Manager. */
  factoryInternal?: boolean;
}): Promise<{
  ok: boolean;
  botId: string;
  projectId: string;
  chatId: string;
  status: "started" | "error";
  error?: string;
  model?: string;
  mode?: BotChatMode;
}> {
  // Internal record: chat dispatch must still find a Factory bot by id.
  // Listing and getBot stay hidden unless the caller is a verified human.
  const bot = findBotRecord(input.botId);
  if (!bot) throw new HttpError(404, "bot not found");
  if (isFloorManagerBot(bot) && input.factoryInternal !== true) {
    throw new HttpError(404, "open it from its Floor");
  }
  const prompt = String(input.prompt || "").trim();
  if (!prompt) throw new HttpError(400, "prompt required");

  let floorModel: string | undefined;
  const factoryFloorId = String(bot.factoryFloorId || "").trim();
  if (factoryFloorId) {
    const { getFloor, assertFloorNotPaused } = await import("./factory/floors");
    const floor = getFloor(factoryFloorId);
    assertFloorNotPaused(floor, "bot dispatch");
    if (floor) {
      const { floorModelForStage } = await import("./factory/lifecycle");
      floorModel = floorModelForStage(floor);
    }
  }

  const { createChat, getWorkspace, startCursorRun } = await loadCursor();
  const oneshotModel = String(input.model || "").trim();
  const model =
    oneshotModel && oneshotModel.toLowerCase() !== "auto"
      ? oneshotModel
      : floorModel || resolveBotModel(bot);
  let mode = input.mode
    ? normalizeBotChatMode(input.mode)
    : resolveBotChatMode(bot);
  const { loadRecursiveSettings, resolveRecursiveEnabled } = await import("./recursive/settings");
  const recursive = resolveRecursiveEnabled({
    mode: input.mode,
    recursive: input.recursive,
    defaultForNewChats: loadRecursiveSettings().defaultForNewChats,
  });
  // The Auditor reads. It does not take an agent turn that can edit.
  if (bot.factoryRole === "auditor") mode = "ask";

  // Ensure primary chat still exists.
  let chatId = bot.primaryChatId;
  const ws = getWorkspace(bot.projectId);
  if (!ws.tabs.some((t) => t.id === chatId)) {
    const chat = createChat(bot.projectId, {
      title: bot.name,
      cwd: bot.workspacePath,
      origin: "agent",
    });
    chatId = chat.id;
    const store = readStore();
    const b = store.bots.find((x) => x.id === bot.id);
    if (b) {
      b.primaryChatId = chatId;
      b.updatedAt = Date.now();
      writeStore(store);
    }
  }

  const { scrubSecretShapes } = await import("./bot_chat_read");
  const { appendChatStartFailure } = await import("./cursor");
  const fail = (raw: string) => {
    const error = scrubSecretShapes(raw || "Run failed to start");
    appendChatStartFailure(bot.projectId, chatId, error);
    return {
      ok: false as const,
      botId: bot.id,
      projectId: bot.projectId,
      chatId,
      status: "error" as const,
      error,
      model,
      mode,
    };
  };

  if (!model) return fail("No model is configured");

  try {
    // Test-only stub runtime: both HB_BOT_RUNTIME=stub and
    // HB_ALLOW_STUB_RUNTIME=1, and never in a production build.
    // One variable alone falls through to the real runtime for every bot.
    const { isBotRuntimeStubEnabled, stubBotRun } = await import("./bot_runtime");
    if (isBotRuntimeStubEnabled()) {
      if (bot.factoryRole === "auditor") {
        const { recordStubAuditorClaim } = await import("./factory/auditor_claim_run");
        await recordStubAuditorClaim(bot, prompt);
      }
      const stub = stubBotRun({
        prompt,
        botId: bot.id,
        role: bot.factoryRole || "bot",
      });
      // Append a deterministic assistant row so tests can assert without SDK.
      try {
        const { saveChatWorkspace } = await loadCursor();
        const ws2 = getWorkspace(bot.projectId);
        const tab = ws2.tabs.find((t) => t.id === chatId);
        if (tab) {
          tab.messages.push({
            id: `stub-${Date.now().toString(36)}`,
            role: "assistant",
            text: stub.reply,
            at: Date.now(),
            model: stub.model,
          } as (typeof tab.messages)[number]);
          saveChatWorkspace(bot.projectId, { now: true });
        }
      } catch {
        /* best-effort transcript */
      }
      return {
        ok: true,
        botId: bot.id,
        projectId: bot.projectId,
        chatId,
        status: "started" as const,
        model: stub.model,
        mode,
      };
    }

    // The bot's persona/memory is injected by the run itself (wrapPrompt), so
    // only the controller's words land in the transcript. Queue behind any
    // in-flight work instead of cancelling it — a routine or remote controller
    // must not wipe out what the bot is doing for the operator.
    const { resolveBotModelParams } = await import("./bot_team");
    const startOpts = {
      chatId,
      prompt,
      model,
      modelParams: await resolveBotModelParams(model),
      mode,
      recursive,
      cwd: bot.workspacePath,
      source: "mcp" as const,
      sourceLabel: input.sourceLabel || "MCP",
      queueIfBusy: true,
      interject: false,
    };
    const startResult = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      let settled = false;
      const done = (r: { ok: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        resolve(r);
      };
      const run = startCursorRunForTests
        ? startCursorRunForTests(bot.projectId, { ...startOpts, onStartResult: done })
        : startCursorRun(bot.projectId, { ...startOpts, onStartResult: done });
      void run.then(
        () => done({ ok: true }),
        (e) => {
          const msg = e instanceof Error ? e.message : String(e);
          if (!settled) done({ ok: false, error: msg });
        },
      );
    });
    if (!startResult.ok) return fail(startResult.error || "Run failed to start");
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }

  const waitMs = Math.min(Math.max(Number(input.waitMs) || 0, 0), 120_000);
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }

  return {
    ok: true,
    botId: bot.id,
    projectId: bot.projectId,
    chatId,
    status: "started",
    model,
    mode,
  };
}

/** Resolve bot by project id (for prompt injection in Cursor runs). */
export function findBotByProjectId(projectId: string): BotProfile | null {
  const id = String(projectId || "").trim();
  if (!id) return null;
  const b = readStore().bots.find((x) => x.projectId === id);
  return b ? publicBot(b) : null;
}

/** True when this Cursor project is a Home Base Bot seatmate workspace. */
export function isBotSeatmateProject(projectId: string): boolean {
  const id = String(projectId || "").trim();
  if (!id) return false;
  if (id.startsWith("hb-bot-")) return true;
  return !!findBotByProjectId(id);
}

/**
 * Persist run prefs (model / chatMode) for a bot. Intended for human-approved
 * MCP/Cursor propose flows — callers must gate with requestApproval.
 */
export function setBotRunPrefs(
  botId: string,
  prefs: { model?: string | null; chatMode?: BotChatMode | string | null },
): BotProfile {
  return updateBot(botId, {
    model: prefs.model !== undefined ? prefs.model : undefined,
    chatMode: prefs.chatMode !== undefined ? prefs.chatMode : undefined,
  });
}

/** Find group whose chat matches (for prompt injection). */
export function findBotGroupByChat(
  projectId: string,
  chatId: string,
): BotGroup | null {
  return (
    readStore().groups.find(
      (g) => g.projectId === projectId && g.chatId === chatId,
    ) || null
  );
}

/** Test helper — wipe in-memory path by rewriting empty store. */
export function _resetBotsStoreForTests(): void {
  writeStore(emptyStore());
}
