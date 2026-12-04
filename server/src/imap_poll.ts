/**
 * Minimal read-only IMAP poller for bot email triggers (1.26). It only
 * LOGINs, SELECTs (read-only via EXAMINE), searches UIDs above the last one
 * seen and PEEKs From/Subject/Date headers — never bodies, never flags.
 */
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

const TIMEOUT_MS = 20_000;
const MAX_FETCH = 20;

function quote(v: string): string {
  if (/[\r\n\0]/.test(v)) throw new Error("invalid characters");
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function decodeHeader(v: string): string {
  // Decode RFC 2047 =?utf-8?B?...?= / ?Q? words; leave others as-is.
  return v
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_m, _cs: string, enc: string, data: string) => {
      try {
        if (enc.toLowerCase() === "b") return Buffer.from(data, "base64").toString("utf8");
        return Buffer.from(
          data.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16))),
          "latin1",
        ).toString("utf8");
      } catch {
        return data;
      }
    })
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

export function parseFetchHeaders(text: string): Array<{ uid: number; from: string; subject: string; date: string }> {
  const out: Array<{ uid: number; from: string; subject: string; date: string }> = [];
  const parts = text.split(/\r?\n(?=\* \d+ FETCH )/);
  for (const part of parts) {
    const uidM = part.match(/\* \d+ FETCH \([^\n]*?UID (\d+)/);
    if (!uidM) continue;
    const unfolded = part.replace(/\r?\n[ \t]+/g, " ");
    const field = (name: string) => {
      const m = unfolded.match(new RegExp(`^${name}:\\s*(.*)$`, "im"));
      return m ? decodeHeader(m[1]!) : "";
    };
    out.push({ uid: Number(uidM[1]), from: field("From"), subject: field("Subject"), date: field("Date") });
  }
  return out;
}

export type ImapConn = {
  host: string;
  port: number;
  tls: boolean;
  user: string;
  password: string;
  mailbox: string;
};

type ImapSession = { cmd: (line: string) => Promise<string>; examine: string };

/** Open a read-only (EXAMINE) session, run `fn`, always log out and close. */
async function withImapSession<T>(opts: ImapConn, fn: (s: ImapSession) => Promise<T>): Promise<T> {
  const sock: Socket = await new Promise((resolve, reject) => {
    const s = opts.tls
      ? tlsConnect({ host: opts.host, port: opts.port, servername: opts.host }, () => resolve(s))
      : netConnect({ host: opts.host, port: opts.port }, () => resolve(s));
    s.once("error", reject);
    s.setTimeout(TIMEOUT_MS, () => {
      s.destroy();
      reject(new Error("timeout"));
    });
  });
  let buf = "";
  let waiter: (() => void) | null = null;
  let failed: Error | null = null;
  sock.setEncoding("utf8");
  sock.on("data", (d: string) => {
    buf += d;
    if (buf.length > 4_000_000) {
      failed = new Error("response too large");
      sock.destroy();
    }
    waiter?.();
  });
  sock.on("error", (e) => {
    failed = e;
    waiter?.();
  });
  sock.on("close", () => {
    failed ||= new Error("connection closed");
    waiter?.();
  });

  const waitFor = (test: () => RegExpMatchArray | null): Promise<RegExpMatchArray> =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS);
      const check = () => {
        const m = test();
        if (m) {
          clearTimeout(timer);
          waiter = null;
          return resolve(m);
        }
        if (failed) {
          clearTimeout(timer);
          waiter = null;
          reject(failed);
        }
      };
      waiter = check;
      check();
    });

  let n = 0;
  const cmd = async (line: string): Promise<string> => {
    const tag = `h${++n}`;
    const start = buf.length;
    sock.write(`${tag} ${line}\r\n`);
    const m = await waitFor(() => buf.slice(start).match(new RegExp(`(^|\\r?\\n)${tag} (OK|NO|BAD)([^\\r\\n]*)\\r?\\n`)));
    const text = buf.slice(start);
    if (m[2] !== "OK") throw new Error(`${line.split(" ")[0]} failed`);
    return text;
  };

  try {
    await waitFor(() => buf.match(/^\* (OK|PREAUTH)[^\r\n]*\r?\n/));
    await cmd(`LOGIN ${quote(opts.user)} ${quote(opts.password)}`);
    const examine = await cmd(`EXAMINE ${quote(opts.mailbox || "INBOX")}`);
    const out = await fn({ cmd, examine });
    try {
      sock.write(`h${++n} LOGOUT\r\n`);
    } catch {
      /* ignore */
    }
    return out;
  } finally {
    sock.destroy();
  }
}

export type MailHeader = { uid: number; from: string; subject: string; date: string };

export async function imapNewMail(
  opts: ImapConn & { sinceUid: number },
): Promise<{ uidNext: number; messages: MailHeader[] }> {
  return withImapSession(opts, async ({ cmd, examine }) => {
    const uidNext = Number(examine.match(/\[UIDNEXT (\d+)\]/i)?.[1] || 0);
    let messages: MailHeader[] = [];
    if (opts.sinceUid > 0) {
      const search = await cmd(`UID SEARCH UID ${opts.sinceUid + 1}:*`);
      const uids = parseSearch(search)
        .filter((u) => u > opts.sinceUid)
        .slice(-MAX_FETCH);
      if (uids.length) {
        const fetched = await cmd(`UID FETCH ${uids.join(",")} (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])`);
        messages = parseFetchHeaders(fetched).filter((m) => m.uid > opts.sinceUid);
      }
    }
    return { uidNext, messages };
  });
}

function parseSearch(text: string): number[] {
  return (text.match(/^\* SEARCH([^\r\n]*)/m)?.[1] || "")
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter((u) => Number.isFinite(u) && u > 0);
}

/** Newest `limit` messages' headers (read-only, PEEK — never marks as read). */
export async function imapListRecent(opts: ImapConn, limit = 20): Promise<MailHeader[]> {
  const n = Math.min(Math.max(1, Math.floor(limit) || 20), 50);
  return withImapSession(opts, async ({ cmd }) => {
    const uids = parseSearch(await cmd("UID SEARCH ALL")).slice(-n);
    if (!uids.length) return [];
    const fetched = await cmd(`UID FETCH ${uids.join(",")} (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])`);
    return parseFetchHeaders(fetched).sort((a, b) => b.uid - a.uid);
  });
}

/** One message: headers + plain-text body (PEEK; capped). */
export async function imapReadMessage(
  opts: ImapConn,
  uid: number,
  maxBody = 20_000,
): Promise<(MailHeader & { body: string; truncated: boolean }) | null> {
  if (!Number.isInteger(uid) || uid <= 0) throw new Error("invalid uid");
  return withImapSession(opts, async ({ cmd }) => {
    const res = await cmd(`UID FETCH ${uid} (UID BODY.PEEK[])`);
    const start = res.search(/\{\d+\}\r?\n/);
    if (start < 0) return null;
    const afterLit = res.indexOf("\n", start) + 1;
    const tagLine = res.search(/\r?\nh\d+ OK[^\n]*\n?$/);
    let raw = res.slice(afterLit, tagLine > afterLit ? tagLine : undefined);
    raw = raw.replace(/\)\s*$/, "");
    const parsed = parseMimeMessage(raw);
    const body = parsed.text;
    return {
      uid,
      from: parsed.from,
      subject: parsed.subject,
      date: parsed.date,
      body: body.length > maxBody ? body.slice(0, maxBody) : body,
      truncated: body.length > maxBody,
    };
  });
}

// ------------------------------------------------------------- tiny MIME parser

function splitHeadBody(raw: string): { head: string; body: string } {
  const m = raw.match(/\r?\n\r?\n/);
  if (!m || m.index === undefined) return { head: raw, body: "" };
  return { head: raw.slice(0, m.index), body: raw.slice(m.index + m[0].length) };
}

function headerMap(head: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim().toLowerCase()] ||= line.slice(i + 1).trim();
  }
  return out;
}

function decodeTransfer(body: string, enc: string, charset: string): string {
  const e = enc.toLowerCase();
  let bytes: Buffer;
  if (e === "base64") bytes = Buffer.from(body.replace(/\s+/g, ""), "base64");
  else if (e === "quoted-printable") {
    const s = body.replace(/=\r?\n/g, "");
    bytes = Buffer.from(s.replace(/=([0-9A-Fa-f]{2})/g, (_m, h: string) => String.fromCharCode(parseInt(h, 16))), "latin1");
  } else return body;
  return /utf-?8/i.test(charset) || !charset ? bytes.toString("utf8") : bytes.toString("latin1");
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>(\s*)/gi, "\n")
    .replace(/<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\n{3,}/g, "\n\n");
}

function partText(raw: string, depth = 0): { plain: string; html: string } {
  const { head, body } = splitHeadBody(raw);
  const h = headerMap(head);
  const ctype = h["content-type"] || "text/plain";
  const charset = ctype.match(/charset="?([^";]+)"?/i)?.[1] || "utf-8";
  const boundary = ctype.match(/boundary="?([^";]+)"?/i)?.[1];
  if (/^multipart\//i.test(ctype) && boundary && depth < 5) {
    let plain = "";
    let html = "";
    for (const part of body.split(`--${boundary}`).slice(1)) {
      if (part.startsWith("--")) break;
      const sub = partText(part.replace(/^\r?\n/, ""), depth + 1);
      plain ||= sub.plain;
      html ||= sub.html;
    }
    return { plain, html };
  }
  if (/attachment/i.test(h["content-disposition"] || "")) return { plain: "", html: "" };
  const text = decodeTransfer(body, h["content-transfer-encoding"] || "7bit", charset);
  if (/^text\/html/i.test(ctype)) return { plain: "", html: text };
  if (/^text\//i.test(ctype)) return { plain: text, html: "" };
  return { plain: "", html: "" };
}

export function parseMimeMessage(raw: string): { from: string; subject: string; date: string; text: string } {
  const { head } = splitHeadBody(raw);
  const h = headerMap(head);
  const { plain, html } = partText(raw);
  return {
    from: decodeHeader(h["from"] || ""),
    subject: decodeHeader(h["subject"] || ""),
    date: decodeHeader(h["date"] || ""),
    text: (plain || htmlToText(html)).replace(/\r\n/g, "\n").trim(),
  };
}
