/**
 * 1.27 (d) — memory recall for a bot: keyword search over its own memory
 * (including its whole work log, not only the last 12 lines in context) and
 * the shared operator memory. Ranked by matching terms, then recency.
 */
import { listBotMemory, type BotMemoryItem } from "./bots";

export type MemoryHit = Pick<BotMemoryItem, "id" | "kind" | "text"> & { shared: boolean; score: number; updatedAt?: number };

const STOP = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "is", "it", "what", "my", "me", "with", "about"]);

export function memoryTerms(q: string): string[] {
  return Array.from(
    new Set(
      String(q || "")
        .toLowerCase()
        .split(/[^a-z0-9@._-]+/)
        .map((t) => t.replace(/^[._-]+|[._-]+$/g, ""))
        .filter((t) => t.length > 1 && !STOP.has(t)),
    ),
  );
}

export function searchBotMemory(botId: string, query: string, opts: { limit?: number; kind?: string } = {}): MemoryHit[] {
  const terms = memoryTerms(query);
  const limit = Math.min(30, Math.max(1, Math.floor(Number(opts.limit) || 8)));
  const mem = listBotMemory(botId);
  const pool: Array<BotMemoryItem & { shared: boolean }> = [
    ...mem.bot.map((m) => ({ ...m, shared: false })),
    ...mem.shared.map((m) => ({ ...m, shared: true })),
  ];
  const hits: MemoryHit[] = [];
  const phrase = String(query || "").trim().toLowerCase();
  for (const m of pool) {
    if (opts.kind && m.kind !== opts.kind) continue;
    const text = m.text.toLowerCase();
    let score = 0;
    for (const t of terms) if (text.includes(t)) score += 1;
    if (phrase.length > 3 && text.includes(phrase)) score += 2;
    if (!terms.length && !phrase) score = 1; // empty query lists by kind / recency
    if (score <= 0) continue;
    hits.push({ id: m.id, kind: m.kind, text: m.text, shared: m.shared, score, updatedAt: (m as { updatedAt?: number }).updatedAt });
  }
  hits.sort((a, b) => b.score - a.score || (b.updatedAt || 0) - (a.updatedAt || 0));
  return hits.slice(0, limit);
}
