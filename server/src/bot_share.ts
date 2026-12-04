/**
 * 1.26.2 — Bot→operator share cards (files + links).
 *
 * Bots emit share cards via homebase_bot_share (or a tiny structured block).
 * File cards are confined under the bot workspace (shares/ or attachments/),
 * symlink-safe, with size/type gates. Download URLs are session-auth only and
 * never include absolute host paths or vault values. Link cards are clickable
 * with an untrusted host label — no remote HTML is fetched or inlined (XSS).
 *
 * Extensible: ChatShare.kind is a string; unknown kinds still render as a
 * generic card with title/text so future shareables stay wire-compatible.
 */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { HttpError } from "./auth";
import {
  ALLOWED_ATTACH_EXTENSIONS,
  MAX_ATTACH_BYTES,
  sanitizeAttachmentName,
  type ChatFileRef,
} from "./bot_attachments";
import type { ChatMsg } from "./cursor";

export const MAX_SHARE_CARDS = 8;
export const MAX_SHARE_TEXT_PREVIEW = 1_200;

const SHARE_PATH_RE =
  /^(?:shares|attachments)\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const TEXT_EXT = new Set([
  "txt",
  "md",
  "csv",
  "tsv",
  "json",
  "log",
  "yaml",
  "yml",
  "xml",
  "rtf",
]);

export type ChatShareFile = {
  kind: "file";
  id: string;
  name: string;
  /** Workspace-relative path under shares/ or attachments/ only. */
  path: string;
  size: number;
  mimeType: string;
  /** Safe inline preview (never remote HTML). */
  preview?: { kind: "image" | "text" | "pdf"; text?: string };
};

export type ChatShareLink = {
  kind: "link";
  id: string;
  url: string;
  title?: string;
  /** Display-only host; never used to fetch. */
  host?: string;
};

/** Future kinds keep the same envelope so the UI can degrade gracefully. */
export type ChatShareGeneric = {
  kind: string;
  id: string;
  title?: string;
  text?: string;
  url?: string;
  path?: string;
  name?: string;
  size?: number;
  mimeType?: string;
};

export type ChatShare = ChatShareFile | ChatShareLink | ChatShareGeneric;

function day(now: number): string {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function newShareId(): string {
  return randomBytes(4).toString("hex");
}

/** Real directory inside root (refuses symlinks at every level we create). */
function ensureInside(root: string, rel: string[]): string {
  const realRoot = realpathSync(root);
  let cur = realRoot;
  for (const part of rel) {
    cur = join(cur, part);
    if (existsSync(cur)) {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new HttpError(409, `${part} in the workspace is not a plain folder`);
      }
    } else {
      mkdirSync(cur, { mode: 0o755 });
    }
  }
  const real = realpathSync(cur);
  if (real !== realRoot && !real.startsWith(realRoot + sep)) {
    throw new HttpError(409, "shares folder escapes the workspace");
  }
  return real;
}

function plainFileInside(root: string, abs: string): boolean {
  try {
    const st = lstatSync(abs);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const realRoot = realpathSync(root);
    const real = realpathSync(abs);
    return real === realRoot || real.startsWith(realRoot + sep);
  } catch {
    return false;
  }
}

function mimeForName(name: string): string {
  const ext = extname(name).slice(1).toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "gif") return "image/gif";
  if (ext === "webp") return "image/webp";
  if (ext === "pdf") return "application/pdf";
  if (ext === "md") return "text/markdown";
  if (ext === "json") return "application/json";
  if (ext === "csv") return "text/csv";
  if (ext === "txt" || ext === "log") return "text/plain";
  return "application/octet-stream";
}

function extAllowed(name: string): boolean {
  const ext = extname(name).slice(1).toLowerCase();
  if (!ext) return false;
  if (IMAGE_EXT.has(ext)) return true;
  if (ALLOWED_ATTACH_EXTENSIONS.includes(ext)) return true;
  return false;
}

function buildFilePreview(
  abs: string,
  name: string,
  mime: string,
  size: number,
): ChatShareFile["preview"] | undefined {
  const ext = extname(name).slice(1).toLowerCase();
  if (IMAGE_EXT.has(ext) || mime.startsWith("image/")) {
    return { kind: "image" };
  }
  if (ext === "pdf" || mime === "application/pdf") {
    return { kind: "pdf" };
  }
  if (TEXT_EXT.has(ext) || mime.startsWith("text/") || mime === "application/json") {
    if (size > MAX_ATTACH_BYTES) return { kind: "text", text: "(file too large to preview)" };
    try {
      const raw = readFileSync(abs);
      if (raw.includes(0)) return undefined;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
      return { kind: "text", text: text.slice(0, MAX_SHARE_TEXT_PREVIEW) };
    } catch {
      return { kind: "text" };
    }
  }
  return undefined;
}

/**
 * Copy (or accept) a workspace file into shares/<day>/ and return a safe card.
 * Source must be a plain file inside the workspace (no symlink escape).
 */
export function stageShareFile(
  workspacePath: string,
  sourceRelOrAbs: string,
  now = Date.now(),
): ChatShareFile {
  const root = resolve(workspacePath);
  if (!existsSync(root)) throw new HttpError(404, "bot workspace not found");
  const raw = String(sourceRelOrAbs || "").trim();
  if (!raw || raw.includes("\0")) throw new HttpError(400, "path required");
  const abs = raw.startsWith("/") ? resolve(raw) : resolve(join(root, raw));
  if (!plainFileInside(root, abs)) {
    throw new HttpError(403, "file must be a plain file inside the bot workspace");
  }
  const st = statSync(abs);
  if (st.size > MAX_ATTACH_BYTES) {
    throw new HttpError(413, `file larger than ${MAX_ATTACH_BYTES / 1024 / 1024} MB`);
  }
  const name = sanitizeAttachmentName(basename(abs));
  if (!extAllowed(name)) {
    throw new HttpError(
      400,
      `file type not allowed (allowed: images, ${ALLOWED_ATTACH_EXTENSIONS.join(", ")})`,
    );
  }
  // Already under shares/ or attachments/ with a safe relative path — reuse.
  const relFromRoot = abs.startsWith(root + sep) ? abs.slice(root.length + 1) : "";
  if (SHARE_PATH_RE.test(relFromRoot)) {
    const mime = mimeForName(name);
    return {
      kind: "file",
      id: newShareId(),
      name,
      path: relFromRoot,
      size: st.size,
      mimeType: mime,
      preview: buildFilePreview(abs, name, mime, st.size),
    };
  }

  const dayDir = day(now);
  const dir = ensureInside(root, ["shares", dayDir]);
  const dot = name.lastIndexOf(".");
  const stem = name.slice(0, dot);
  const ext = name.slice(dot);
  let destName = name;
  for (let i = 2; existsSync(join(dir, destName)); i++) {
    if (i > 999) throw new HttpError(409, "too many shares with this name today");
    destName = `${stem}-${i}${ext}`;
  }
  const dest = join(dir, destName);
  copyFileSync(abs, dest);
  const mime = mimeForName(destName);
  const path = `shares/${dayDir}/${destName}`;
  return {
    kind: "file",
    id: newShareId(),
    name: destName,
    path,
    size: st.size,
    mimeType: mime,
    preview: buildFilePreview(dest, destName, mime, st.size),
  };
}

/** Validate http(s) URL; strip credentials; no javascript: / data: etc. */
export function normalizeShareLink(raw: unknown, title?: string): ChatShareLink {
  const s = String(raw || "").trim();
  if (!s) throw new HttpError(400, "url required");
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new HttpError(400, "url must be absolute http(s)");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new HttpError(400, "url must be http(s)");
  }
  u.username = "";
  u.password = "";
  // Drop hash fragments that might carry tokens in some apps.
  u.hash = "";
  const host = u.host.slice(0, 200);
  return {
    kind: "link",
    id: newShareId(),
    url: u.toString().slice(0, 2000),
    host,
    ...(title?.trim() ? { title: title.trim().slice(0, 120) } : {}),
  };
}

/** Clean stored/echoed share list for wire + persistence. */
export function normalizeShares(raw: unknown): ChatShare[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatShare[] = [];
  for (const item of raw.slice(0, MAX_SHARE_CARDS)) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const kind = String(o.kind || "").trim().slice(0, 32) || "link";
    const id = String(o.id || newShareId()).slice(0, 32);
    if (kind === "file") {
      const path = String(o.path || "");
      if (!SHARE_PATH_RE.test(path)) continue;
      const name = sanitizeAttachmentName(o.name || basename(path));
      const size = Math.max(0, Math.floor(Number(o.size) || 0));
      const mimeType = String(o.mimeType || mimeForName(name)).slice(0, 120);
      const previewRaw = o.preview;
      let preview: ChatShareFile["preview"] | undefined;
      if (previewRaw && typeof previewRaw === "object") {
        const p = previewRaw as Record<string, unknown>;
        const pk = String(p.kind || "");
        if (pk === "image" || pk === "pdf") preview = { kind: pk };
        else if (pk === "text") {
          preview = {
            kind: "text",
            text: typeof p.text === "string" ? p.text.slice(0, MAX_SHARE_TEXT_PREVIEW) : undefined,
          };
        }
      }
      out.push({ kind: "file", id, name, path, size, mimeType, ...(preview ? { preview } : {}) });
      continue;
    }
    if (kind === "link") {
      try {
        const link = normalizeShareLink(o.url, typeof o.title === "string" ? o.title : undefined);
        out.push({ ...link, id });
      } catch {
        /* drop bad link */
      }
      continue;
    }
    // Unknown / future kinds: title+text OK, but any url must pass the same http(s)
    // sanitize as link cards (never javascript:/data: into UI href).
    let safeUrl: string | undefined;
    if (typeof o.url === "string" && o.url.trim()) {
      try {
        safeUrl = normalizeShareLink(o.url).url;
      } catch {
        safeUrl = undefined;
      }
    }
    out.push({
      kind,
      id,
      title: typeof o.title === "string" ? o.title.slice(0, 120) : undefined,
      text: typeof o.text === "string" ? o.text.slice(0, 500) : undefined,
      ...(safeUrl ? { url: safeUrl } : {}),
      name: typeof o.name === "string" ? o.name.slice(0, 120) : undefined,
      path: typeof o.path === "string" && SHARE_PATH_RE.test(o.path) ? o.path : undefined,
      size: o.size != null ? Math.max(0, Math.floor(Number(o.size) || 0)) : undefined,
      mimeType: typeof o.mimeType === "string" ? o.mimeType.slice(0, 120) : undefined,
    });
  }
  return out;
}

/**
 * Resolve a confined share file for authenticated download.
 * Returns absolute path + meta; never exposes paths outside shares/attachments.
 */
export function resolveShareDownload(
  workspacePath: string,
  relPath: string,
): { abs: string; name: string; mimeType: string; size: number } {
  const path = String(relPath || "").trim();
  if (!SHARE_PATH_RE.test(path)) throw new HttpError(400, "invalid share path");
  const root = resolve(workspacePath);
  const abs = resolve(join(root, path));
  if (!plainFileInside(root, abs)) throw new HttpError(404, "share not found");
  // Double-check relative form still confined after realpath.
  const realRoot = realpathSync(root);
  const real = realpathSync(abs);
  if (real !== realRoot && !real.startsWith(realRoot + sep)) {
    throw new HttpError(403, "share escapes workspace");
  }
  const st = statSync(abs);
  const name = basename(path);
  return { abs: real, name, mimeType: mimeForName(name), size: st.size };
}

/** Optional structured fence bots can emit in markdown (parsed client/server). */
const SHARE_FENCE_RE = /```homebase-share\s*\n([\s\S]*?)```/i;

export function parseShareFence(text: string): { shares: ChatShare[]; textWithout: string } {
  const m = SHARE_FENCE_RE.exec(text || "");
  if (!m) return { shares: [], textWithout: text || "" };
  try {
    const parsed = JSON.parse(m[1]!);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.shares)
        ? parsed.shares
        : parsed?.share != null
          ? [parsed.share].flat()
          : parsed && typeof parsed === "object" && (parsed.kind || parsed.url || parsed.path)
            ? [parsed]
            : [];
    const shares = normalizeShares(list);
    const textWithout = (text || "").replace(m[0], "").trim();
    return { shares, textWithout };
  } catch {
    return { shares: [], textWithout: text || "" };
  }
}

export function sharesFromFileRefs(refs: ChatFileRef[] | undefined): ChatShare[] {
  if (!refs?.length) return [];
  return normalizeShares(
    refs.map((r) => ({
      kind: "file",
      id: newShareId(),
      name: r.name,
      path: r.path,
      size: r.size,
      mimeType: r.mimeType,
    })),
  );
}

/** Stamp shares onto a chat message (mutates). */
export function attachSharesToMsg(msg: ChatMsg, shares: ChatShare[]): void {
  const clean = normalizeShares(shares);
  if (!clean.length) return;
  msg.shares = clean;
}

export type PostBotShareInput = {
  /** Seatmate MCP project id (or any bot workspace project). */
  projectId: string;
  /** Active chat when known (team seat or primary). */
  chatId?: string;
  kind: "file" | "link" | string;
  path?: string;
  url?: string;
  title?: string;
  caption?: string;
  name?: string;
};

/**
 * Post one or more share cards into the bot's DM or the team room it is seated in.
 */
export async function postBotShare(input: PostBotShareInput): Promise<{
  ok: boolean;
  shares?: ChatShare[];
  chatId?: string;
  projectId?: string;
  room?: boolean;
  error?: string;
}> {
  const { findBotByProjectId, findBotGroupBySeat, getBot } = await import("./bots");
  const bot = findBotByProjectId(input.projectId);
  if (!bot) return { ok: false, error: "not a bot workspace — share from a seatmate project" };

  const shares: ChatShare[] = [];
  try {
    if (input.kind === "link" || (input.url && !input.path && input.kind !== "file")) {
      shares.push(normalizeShareLink(input.url, input.title || input.name));
    } else if (input.kind === "file" || input.path) {
      shares.push(stageShareFile(bot.workspacePath, String(input.path || "")));
    } else {
      return { ok: false, error: "kind file requires path; kind link requires url" };
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }

  const caption = String(input.caption || "").trim().slice(0, 2000);
  const seat =
    input.chatId != null
      ? findBotGroupBySeat(input.projectId, input.chatId)
      : null;

  if (seat) {
    const { postTeamShare } = await import("./bot_team");
    return postTeamShare({
      projectId: input.projectId,
      chatId: input.chatId!,
      text: caption,
      shares,
    });
  }

  // DM: append assistant bubble on primary chat.
  const {
    getWorkspace,
    saveChatWorkspace,
    broadcastCursor,
    createChat,
  } = await import("./cursor");
  let chatId = bot.primaryChatId;
  let ws = getWorkspace(bot.projectId);
  if (!ws.tabs.some((t) => t.id === chatId)) {
    const chat = createChat(bot.projectId, {
      title: bot.name,
      cwd: bot.workspacePath,
      origin: "agent",
    });
    chatId = chat.id;
  }
  ws = getWorkspace(bot.projectId);
  const tab = ws.tabs.find((t) => t.id === chatId);
  if (!tab) return { ok: false, error: "chat not found" };

  const fresh = getBot(bot.id);
  const msg: ChatMsg = {
    id: randomBytes(6).toString("hex"),
    role: "assistant",
    text: caption || (shares[0]?.kind === "link" ? "Shared a link" : "Shared a file"),
    at: Date.now(),
    bot: { id: bot.id, name: (fresh || bot).name },
    shares,
    turn: { status: "done", reason: "update", startedAt: Date.now(), endedAt: Date.now() },
  };
  tab.messages.push(msg);
  tab.updatedAt = Date.now();
  saveChatWorkspace(bot.projectId, { now: true });
  broadcastCursor(bot.projectId, { type: "tab", tab });
  return {
    ok: true,
    shares,
    chatId,
    projectId: bot.projectId,
    room: false,
  };
}
