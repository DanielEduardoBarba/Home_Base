/**
 * Settings → Clear chats: scoped bulk delete of chat tabs.
 *
 * Only chat tabs are removed (through the existing `deleteChat` path). Files, projects,
 * settings and Cursor jobs are never touched. Chats that are open in this window,
 * open in another window, recently active, have a live Cursor run, a queued or
 * running job, or a Recursive job that is active / awaiting checklist approval are skipped.
 */
import {
  deleteChat,
  listChatWorkspaceIds,
  listChatsForClear,
  type ChatClearRow,
} from "./cursor";
import { chatClearBlocker } from "./cursor_jobs";
import { openChatIds } from "./open_chats";

export const CLEAR_ALL_WORD = "CLEAR ALL";

/** Chats with a message or update in this window are skipped as recently_active. */
export const RECENT_ACTIVE_MS = 15 * 60 * 1000;

const KEEP_CHAT_IDS_MAX = 50;
const KEEP_CHAT_ID_MAX_LEN = 80;

export type ClearScopeInput = {
  /** "workspace" = one project's chats; "all" = every workspace. Never defaulted. */
  scope: "workspace" | "all";
  /** Required for scope "workspace". */
  projectId?: string;
  /** Also clear chats made in Work / by MCP jobs (default off). */
  includeWork?: boolean;
  /** Also clear older chats that predate the origin marker (Home Agent lists them). Default on. */
  includeLegacy?: boolean;
  /**
   * Chat ids currently open in the UI (Home Agent and the Work/project chat).
   * Optional; validated as an array of at most 50 short strings.
   */
  keepChatIds?: string[];
};

export type SkipReason =
  | "open_in_ui"
  | "open_elsewhere"
  | "recently_active"
  | "running"
  | "job_running"
  | "recursive_active"
  | "recursive_awaiting_approval";

export type ClearPlanProject = {
  projectId: string;
  clear: number;
  skipped: number;
  /** Chats in this workspace outside the chosen scope (left alone). */
  untouched: number;
};

export type ClearPlan = {
  scope: ClearScopeInput["scope"];
  projectId?: string;
  includeWork: boolean;
  includeLegacy: boolean;
  willClear: number;
  willSkip: number;
  skippedByReason: Partial<Record<SkipReason, number>>;
  untouched: number;
  projects: ClearPlanProject[];
  /** Older chats that predate the origin marker, in every workspace this scope covers. */
  legacyCount: number;
  /**
   * Scope "all" only: chat files whose workspace id is not a registered project (removed or
   * renamed workspaces). They are cleared too, and reported separately.
   */
  unregistered: { workspaces: number; clear: number; skipped: number; untouched: number };
};

export type ClearDeps = {
  /** Known workspace ids (registered projects). */
  projectIds: () => string[];
  /** Every workspace id that has chats (disk + memory). Optional; used to find unregistered ones. */
  chatWorkspaceIds?: () => string[];
  listChats: (projectId: string) => ChatClearRow[];
  blocker: (projectId: string, chatId: string) => string | null;
  del: (projectId: string, chatId: string) => { ok: boolean; deleted: boolean };
  /** Clock for the recently-active window. Defaults to Date.now. */
  now?: () => number;
  /** Chat ids reported open by any connected client (within the presence TTL). */
  openElsewhereIds?: (now: number) => Set<string>;
};

export function defaultClearDeps(projectIds: () => string[]): ClearDeps {
  return {
    projectIds,
    chatWorkspaceIds: listChatWorkspaceIds,
    listChats: listChatsForClear,
    blocker: chatClearBlocker,
    del: (p, c) => deleteChat(p, c),
    openElsewhereIds: (now) => openChatIds(now),
  };
}

export class ClearScopeError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

/** Validate optional keepChatIds: array of at most 50 short non-empty strings. */
export function parseKeepChatIds(raw: unknown): string[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new ClearScopeError("keepChatIds must be an array of short strings");
  if (raw.length > KEEP_CHAT_IDS_MAX) {
    throw new ClearScopeError("keepChatIds must have at most 50 ids");
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of raw) {
    if (typeof v !== "string" || v.length < 1 || v.length > KEEP_CHAT_ID_MAX_LEN) {
      throw new ClearScopeError("keepChatIds must be an array of short strings");
    }
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

/** Workspace ids with chats that are not registered projects (only relevant for scope "all"). */
function orphanIds(deps: ClearDeps): string[] {
  if (!deps.chatWorkspaceIds) return [];
  const known = new Set(deps.projectIds());
  const out = new Set<string>();
  for (const id of deps.chatWorkspaceIds()) {
    const v = String(id || "").trim();
    if (v && !known.has(v) && !v.includes(".") && !v.includes("/") && !v.includes("\\")) out.add(v);
  }
  return [...out].sort();
}

function resolveTargets(input: ClearScopeInput, deps: ClearDeps): string[] {
  const known = deps.projectIds();
  if (input.scope === "workspace") {
    const id = String(input.projectId || "").trim();
    if (!id) throw new ClearScopeError("projectId is required for scope 'workspace'");
    if (!known.includes(id)) throw new ClearScopeError("unknown workspace");
    return [id];
  }
  if (input.scope === "all") return [...known];
  throw new ClearScopeError("unknown scope");
}

type Entry = { projectId: string; chat: ChatClearRow };

/** Fail-safe: missing, unparseable, or future timestamps count as recently_active. */
export function isRecentlyActive(updatedAt: unknown, now: number): boolean {
  const n =
    typeof updatedAt === "number"
      ? updatedAt
      : typeof updatedAt === "string"
        ? Date.parse(updatedAt)
        : Number(updatedAt);
  if (!Number.isFinite(n) || n <= 0 || n > now) return true;
  return now - n <= RECENT_ACTIVE_MS;
}

function skipReason(
  projectId: string,
  chat: ChatClearRow,
  keep: Set<string>,
  elsewhere: Set<string>,
  deps: ClearDeps,
  now: number,
): SkipReason | null {
  // Open in this window: client-supplied keepChatIds, or this workspace's selected tab.
  if (keep.has(chat.id) || chat.open) return "open_in_ui";
  // Open in another window or device (any client's recent heartbeat).
  if (elsewhere.has(chat.id)) return "open_elsewhere";
  if (chat.running) return "running";
  const blocked = deps.blocker(projectId, chat.id) as SkipReason | null;
  if (blocked) return blocked;
  if (isRecentlyActive(chat.updatedAt, now)) return "recently_active";
  return null;
}

function elsewhereIds(deps: ClearDeps, now: number): Set<string> {
  return deps.openElsewhereIds ? deps.openElsewhereIds(now) : new Set();
}

function plan(input: ClearScopeInput, deps: ClearDeps): { summary: ClearPlan; toClear: Entry[] } {
  const targets = resolveTargets(input, deps);
  const includeWork = input.includeWork === true;
  const includeLegacy = input.includeLegacy !== false;
  const keep = new Set(parseKeepChatIds(input.keepChatIds));
  const now = deps.now ? deps.now() : Date.now();
  const elsewhere = elsewhereIds(deps, now);
  const toClear: Entry[] = [];
  const skippedByReason: Partial<Record<SkipReason, number>> = {};
  const projects: ClearPlanProject[] = [];
  const unregistered = { workspaces: 0, clear: 0, skipped: 0, untouched: 0 };
  let untouched = 0;
  let legacyCount = 0;
  const orphans = input.scope === "all" ? orphanIds(deps) : [];
  for (const projectId of [...targets, ...orphans]) {
    const isOrphan = orphans.includes(projectId);
    const row: ClearPlanProject = { projectId, clear: 0, skipped: 0, untouched: 0 };
    const chats = deps.listChats(projectId);
    if (isOrphan && chats.length === 0) continue;
    for (const chat of chats) {
      if (chat.origin === "legacy") legacyCount++;
      const inScope =
        chat.origin === "agent" ||
        (chat.origin === "legacy" && includeLegacy) ||
        (chat.origin === "work" && includeWork);
      if (!inScope) {
        row.untouched++;
        continue;
      }
      const reason = skipReason(projectId, chat, keep, elsewhere, deps, now);
      if (reason) {
        row.skipped++;
        skippedByReason[reason] = (skippedByReason[reason] || 0) + 1;
        continue;
      }
      row.clear++;
      toClear.push({ projectId, chat });
    }
    untouched += row.untouched;
    if (isOrphan) {
      unregistered.workspaces++;
      unregistered.clear += row.clear;
      unregistered.skipped += row.skipped;
      unregistered.untouched += row.untouched;
    }
    projects.push(row);
  }
  return {
    summary: {
      scope: input.scope,
      projectId: input.scope === "workspace" ? targets[0] : undefined,
      includeWork,
      includeLegacy,
      willClear: toClear.length,
      willSkip: projects.reduce((n, p) => n + p.skipped, 0),
      skippedByReason,
      untouched,
      projects,
      legacyCount,
      unregistered,
    },
    toClear,
  };
}

/** Dry run: what a clear with this scope would do right now. Deletes nothing. */
export function previewClearChats(input: ClearScopeInput, deps: ClearDeps): ClearPlan {
  return plan(input, deps).summary;
}

export type ClearResult = {
  ok: true;
  cleared: number;
  skipped: number;
  skippedByReason: Partial<Record<SkipReason, number>>;
  untouched: number;
  permanent: true;
};

/**
 * Delete the chats a fresh preview selects. `expectedCount` must equal the preview count
 * (409-style refusal when the numbers moved); scope "all" also needs the typed word.
 * keepChatIds, chats open elsewhere, the workspace active tab, and the 15-minute
 * window are re-checked immediately before each delete.
 */
export function clearChats(
  input: ClearScopeInput & { expectedCount: number; confirm?: string },
  deps: ClearDeps,
): ClearResult {
  if (input.scope === "all" && String(input.confirm || "") !== CLEAR_ALL_WORD) {
    throw new ClearScopeError(`type ${CLEAR_ALL_WORD} to clear every workspace`);
  }
  const { summary, toClear } = plan(input, deps);
  if (summary.willClear !== input.expectedCount) {
    throw new ClearScopeError(
      `chat count changed (now ${summary.willClear}, you confirmed ${input.expectedCount}) — preview again`,
      409,
    );
  }
  const keep = new Set(parseKeepChatIds(input.keepChatIds));
  let cleared = 0;
  const late: Partial<Record<SkipReason, number>> = {};
  let lateCount = 0;
  for (const { projectId, chat } of toClear) {
    // Re-check right before deleting so a chat that just started, was opened, or
    // was just updated survives.
    const live = deps.listChats(projectId).find((c) => c.id === chat.id);
    if (!live) continue;
    const now = deps.now ? deps.now() : Date.now();
    const reason = skipReason(projectId, live, keep, elsewhereIds(deps, now), deps, now);
    if (reason) {
      late[reason] = (late[reason] || 0) + 1;
      lateCount++;
      continue;
    }
    if (deps.del(projectId, chat.id).deleted) cleared++;
  }
  const by = { ...summary.skippedByReason };
  for (const k of Object.keys(late) as SkipReason[]) {
    by[k] = (by[k] || 0) + (late[k] || 0);
  }
  return {
    ok: true,
    cleared,
    skipped: summary.willSkip + lateCount,
    skippedByReason: by,
    untouched: summary.untouched,
    permanent: true,
  };
}
