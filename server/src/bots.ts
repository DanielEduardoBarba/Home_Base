/**
 * Home Base Bots — persistent AI seatmates with dedicated workspaces, memory,
 * roster sections, and MCP control. Unique Home Base product (not third-party
 * branding). State: .runtime/bots.json. Workspaces: ~/BOT_WORKSPACES/<slug>/.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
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
import { detectSeatUser } from "./shell_env";
import { chownSeatUser, ensureSeatOwnedDir, validateWorkspaceName } from "./workspace";

export const BOT_WORKSPACE_MARKER = ".homebase-bot-workspace";
export const BOT_WORKSPACE_TOMBSTONE = ".homebase-bot-removed";

export type BotMemoryKind = "preference" | "rule" | "fact" | "work_log";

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

export type BotSkills = {
  browser?: boolean;
  vision?: boolean;
  git?: boolean;
  notify?: boolean;
};

export type BotChatMode = "agent" | "ask" | "plan" | "debug";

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
  createdAt: number;
  updatedAt: number;
};

/** Multi-bot collaboration thread (2–6 bots). */
export type BotGroup = {
  id: string;
  name: string;
  botIds: string[];
  /** Host project for the shared Cursor chat (first bot's workspace by default). */
  projectId: string;
  chatId: string;
  sectionId?: string | null;
  createdAt: number;
  updatedAt: number;
};

type Store = {
  version: 1;
  /** Master default model for bots without a per-bot override (default "auto"). */
  defaultModel?: string;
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

function readStore(): Store {
  ensureRuntimeDirs();
  const path = STORE_PATH();
  if (!existsSync(path)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<Store>;
    if (!raw || !Array.isArray(raw.bots)) return emptyStore();
    return {
      version: 1,
      defaultModel: normalizeDefaultModel(raw.defaultModel),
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
  } catch {
    return emptyStore();
  }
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
  return { ...b, skills: { ...b.skills } };
}

export function listBotRoster(opts: { includeHidden?: boolean } = {}): {
  sections: BotSection[];
  bots: BotProfile[];
  groups: BotGroup[];
  root: string;
  defaultModel: string;
} {
  ensureSharedBrowserTestingMemory();
  const store = readStore();
  const bots = opts.includeHidden
    ? store.bots
    : store.bots.filter((b) => !b.hidden);
  const sorted = [...bots].sort((a, b) => {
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
  };
}

export function getBot(botId: string): BotProfile | null {
  const id = String(botId || "").trim();
  if (!id) return null;
  const b = readStore().bots.find((x) => x.id === id || x.slug === id || x.projectId === id);
  return b ? publicBot(b) : null;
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
}): Promise<BotProfile> {
  const name = String(input.name || "").trim();
  if (!name) throw new HttpError(400, "name required");
  if (name.length > 64) throw new HttpError(400, "name too long (max 64)");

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
    skills: {
      // Default on: shared Isolated Chrome is the Bot QA surface.
      browser: input.skills?.browser !== false,
      vision: !!input.skills?.vision,
      git: input.skills?.git !== false,
      notify: !!input.skills?.notify,
    },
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
  }>,
): BotProfile {
  const store = readStore();
  const idx = store.bots.findIndex((b) => b.id === botId || b.slug === botId);
  if (idx < 0) throw new HttpError(404, "bot not found");
  const bot = store.bots[idx]!;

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
  if (patch.skills) {
    bot.skills = {
      browser: !!patch.skills.browser,
      vision: !!patch.skills.vision,
      git: patch.skills.git !== false,
      notify: !!patch.skills.notify,
    };
  }
  bot.updatedAt = Date.now();
  store.bots[idx] = bot;
  writeStore(store);
  return publicBot(bot);
}

export function deleteBot(botId: string): { ok: true; projectId: string } {
  const store = readStore();
  const idx = store.bots.findIndex((b) => b.id === botId || b.slug === botId);
  if (idx < 0) throw new HttpError(404, "bot not found");
  const bot = store.bots[idx]!;
  store.bots.splice(idx, 1);
  delete store.memoryByBotId[bot.id];
  store.groups = store.groups
    .map((g) => ({
      ...g,
      botIds: g.botIds.filter((id) => id !== bot.id),
    }))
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
  return { ok: true, projectId: bot.projectId };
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
  if (text.length > 2000) throw new HttpError(400, "memory text too long (max 2000)");
  const kind: BotMemoryKind =
    input.kind === "preference" ||
    input.kind === "rule" ||
    input.kind === "fact" ||
    input.kind === "work_log"
      ? input.kind
      : "fact";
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
    // Cap per-bot memory to keep prompts lean.
    store.memoryByBotId[bot.id] = list.slice(-80);
  }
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
  `observe again. Prefer observe over screenshots. Humans can Take control in the Chat Browser dock. ` +
  `For passwords use homebase_browser_ask_secret (never paste secrets into chat).`;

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

/** Build prompt context for a bot (persona + memory). */
export function buildBotPromptContext(botId: string): string {
  ensureSharedBrowserTestingMemory();
  const bot = getBot(botId);
  if (!bot) return "";
  const mem = listBotMemory(bot.id);
  const lines: string[] = [
    `[Home Base Bot seatmate]`,
    `You are "${bot.name}"${bot.label ? ` (${bot.label})` : ""}, a persistent Home Base Bot.`,
    `Stay in character. Your dedicated workspace is ${bot.workspacePath} (project ${bot.projectId}).`,
    BOT_SHARED_BROWSER_TESTING_NOTE,
    `Bot routines (cron): use homebase_bot_routine_list/create/update/delete/run. ` +
      `Schedules run on the server without waking a model; optional http/shell preflight decides wakeWhen. ` +
      `You may manage routines for yourself or other seatmates.`,
  ];
  if (bot.instructions.trim()) {
    lines.push(`Standing instructions:\n${bot.instructions.trim()}`);
  }
  const shared = mem.shared.map((m) => `- [${m.kind}] ${m.text}`);
  const own = mem.bot.map((m) => `- [${m.kind}] ${m.text}`);
  if (shared.length) {
    lines.push(`Shared operator facts:\n${shared.join("\n")}`);
  }
  if (own.length) {
    lines.push(`Your memory:\n${own.join("\n")}`);
  }
  lines.push(
    `When the operator asks you to remember something lasting, treat it as durable memory ` +
      `(preferences, rules, facts). Do not store secrets, passwords, or payment details in memory.`,
  );
  return lines.join("\n");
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
    createdAt: now,
    updatedAt: now,
  };
  store.groups.push(group);
  writeStore(store);
  return group;
}

export function updateBotGroup(
  groupId: string,
  patch: Partial<{ name: string; botIds: string[]; sectionId: string | null }>,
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
      if (!store.bots.some((b) => b.id === id)) {
        throw new HttpError(404, `bot not found: ${id}`);
      }
    }
    g.botIds = ids;
  }
  if (patch.sectionId !== undefined) {
    if (patch.sectionId && !store.sections.some((s) => s.id === patch.sectionId)) {
      throw new HttpError(400, "section not found");
    }
    g.sectionId = patch.sectionId;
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

export function buildGroupPromptContext(groupId: string): string {
  const g = getBotGroup(groupId);
  if (!g) return "";
  const store = readStore();
  const bots = g.botIds
    .map((id) => store.bots.find((b) => b.id === id))
    .filter(Boolean) as BotProfile[];
  const names = bots.map((b) => b.name);
  const lines: string[] = [
    `[Home Base Bot group]`,
    `This is a multi-seatmate collaboration thread: "${g.name}".`,
    `Participants:`,
  ];
  for (const b of bots) {
    lines.push(
      `- ${b.name}${b.label ? ` (${b.label})` : ""} [id=${b.id}] workspace=${b.workspacePath}`,
    );
    if (b.instructions.trim()) {
      lines.push(`  Instructions: ${b.instructions.trim().slice(0, 1200)}`);
    }
  }
  const lead = bots[0]?.name || "the first seatmate";
  const nameList = names.map((n) => `**${n}:**`).join(" ");
  lines.push(
    `=== SPEAKING FORMAT (required) ===`,
    `Every message you send — replies AND short progress updates during long work — ` +
      `starts with **ExactBotName:** followed by the text on the same line ` +
      `(exact names: ${nameList}).`,
    `Never send a bare header or a message without one. One bot per block — do not mix seatmates in a block.`,
    `=== END FORMAT ===`,
    `=== COLLABORATION (hard — Grok Bot multi-voice) ===`,
    `Match the Grok Bot group UX: the operator must see distinct seatmate cards every turn ` +
      `(each **Name:** becomes its own bubble). You voice every seatmate; never one assistant.`,
    `- ${lead} leads by default: one-line ack + hand off by name ` +
      `(e.g. "**${lead}:** Over to you, <Name> — …").`,
    `- If the operator @mentions or names a seatmate, that seatmate owns the task.`,
    `- CRITICAL: Never leave the operator with only **${lead}:** for a whole turn. ` +
      `Lead-only replies are a bug. After the handoff, the owner MUST speak under their own ` +
      `header in the SAME assistant reply (or the very next progress line).`,
    `- During tool work, the owner posts at least one progress line under their own ` +
      `**Name:** every few steps — not silent, not narrated only by ${lead}.`,
    `- When the task involves build/test/deploy/review/confirm/"where's the team", ` +
      `every named peer who matches those roles MUST speak at least once before done.`,
    `- Prefer ONE assistant blob with multiple **Name:** blocks (Grok-style cast) so a slim ` +
      `history window cannot hide teammates behind tool noise.`,
    `- Before reporting done: peer sign-off by name, then one owner summary for the operator.`,
    `- Keep spoken blocks short; no tool/file chatter beyond a brief "what I'm doing".`,
    `Example shape (adapt names to this group):`,
    `**${lead}:** Ack — over to you, Owner.`,
    `**Owner:** Doing X.`,
    `**Peer:** Checked Y — looks good / concern.`,
    `**Owner:** Summary for the operator.`,
    `=== END COLLABORATION ===`,
    `=== UI TESTING (shared Isolated Chrome) ===`,
    BOT_SHARED_BROWSER_TESTING_NOTE,
    `QA / testing seatmates: when verifying Home Base or web UIs, drive the shared browser ` +
      `(homebase_browser_*) — do not only claim results from code reading.`,
    `=== END UI TESTING ===`,
  );
  return lines.join("\n");
}

/**
 * Dispatch a message into a bot's primary chat (MCP / API control).
 * Returns immediately after the Cursor run is started.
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
  const bot = getBot(input.botId);
  if (!bot) throw new HttpError(404, "bot not found");
  const prompt = String(input.prompt || "").trim();
  if (!prompt) throw new HttpError(400, "prompt required");

  const ctx = buildBotPromptContext(bot.id);
  const wrapped = `${ctx}\n\n---\nOperator / controller message:\n${prompt}`;
  const { createChat, getWorkspace, startCursorRun } = await loadCursor();
  const oneshotModel = String(input.model || "").trim();
  const model =
    oneshotModel && oneshotModel.toLowerCase() !== "auto"
      ? oneshotModel
      : resolveBotModel(bot);
  const mode = input.mode
    ? normalizeBotChatMode(input.mode)
    : resolveBotChatMode(bot);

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

  try {
    await startCursorRun(bot.projectId, {
      chatId,
      prompt: wrapped,
      model,
      mode,
      cwd: bot.workspacePath,
      source: "mcp",
      sourceLabel: input.sourceLabel || "MCP",
      queueIfBusy: true,
    });
  } catch (e) {
    return {
      ok: false,
      botId: bot.id,
      projectId: bot.projectId,
      chatId,
      status: "error",
      error: e instanceof Error ? e.message : String(e),
      model,
      mode,
    };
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
