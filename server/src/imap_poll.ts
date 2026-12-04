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

export async function imapNewMail(opts: {
  host: string;
  port: number;
  tls: boolean;
  user: string;
  password: string;
  mailbox: string;
  sinceUid: number;
}): Promise<{ uidNext: number; messages: Array<{ uid: number; from: string; subject: string; date: string }> }> {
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
    if (buf.length > 2_000_000) {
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
    const sel = await cmd(`EXAMINE ${quote(opts.mailbox || "INBOX")}`);
    const uidNext = Number(sel.match(/\[UIDNEXT (\d+)\]/i)?.[1] || 0);
    let messages: Array<{ uid: number; from: string; subject: string; date: string }> = [];
    if (opts.sinceUid > 0) {
      const search = await cmd(`UID SEARCH UID ${opts.sinceUid + 1}:*`);
      const uids = (search.match(/^\* SEARCH([^\r\n]*)/m)?.[1] || "")
        .trim()
        .split(/\s+/)
        .map(Number)
        .filter((u) => Number.isFinite(u) && u > opts.sinceUid)
        .slice(-MAX_FETCH);
      if (uids.length) {
        const fetched = await cmd(`UID FETCH ${uids.join(",")} (UID BODY.PEEK[HEADER.FIELDS (FROM SUBJECT DATE)])`);
        messages = parseFetchHeaders(fetched).filter((m) => m.uid > opts.sinceUid);
      }
    }
    try {
      sock.write(`h${++n} LOGOUT\r\n`);
    } catch {
      /* ignore */
    }
    return { uidNext, messages };
  } finally {
    sock.destroy();
  }
}
