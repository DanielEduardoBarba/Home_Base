/**
 * Recursive mode (AC16): correction offers.
 *
 * When a user follow-up in the web chat LOOKS like a correction of the previous job, or repeats a requirement the
 * previous prompt already had, Home Base may OFFER to add it as a check (to the project profile, or to the finished
 * job's checklist). This module only DETECTS and holds the offers: nothing here writes the profile or any
 * checklist. Saving happens only when the user explicitly accepts an offer through an auth-gated route.
 */

export type CorrectionKind = "correction" | "repeat";

export type CorrectionOffer = {
  id: string;
  projectId: string;
  chatId: string;
  /** The finished job this follow-up appears to correct. */
  jobId: string;
  kind: CorrectionKind;
  /** Suggested check text: the user's own sentence, trimmed. Editable by the user before saving. */
  text: string;
  /** Why we think so (shown to the user). */
  why: string;
  createdAt: number;
  status: "offered" | "accepted" | "declined";
};

const STRONG: Array<[RegExp, string]> = [
  [/\byou (forgot|missed|skipped|left out|didn'?t|did not|never|broke)\b/i, "says the agent missed something"],
  [/\bi (said|told you|asked( you)?( for| to)?|wanted|meant)\b/i, "restates what they asked for"],
  [/\b(that'?s|that is|this is|it'?s|it is) (not|wrong|incorrect|still)\b/i, "says the result is wrong"],
  [/\bnot what i (asked|wanted|meant|said)\b/i, "says it is not what they asked for"],
  [/\b(still|again) (doesn'?t|isn'?t|not|broken|fails?|failing|wrong|missing|shows?|happens?)\b/i, "says the problem is still there"],
  [/\bdoesn'?t (work|show|compile|build|pass)\b/i, "says it does not work"],
  [/\b(don'?t forget|make sure|be sure|always|never)\b/i, "states a standing requirement"],
  [/\b(should (have|be|also|not)|shouldn'?t|must (also|not|be|have)?)\b/i, "says what it should have done"],
  [/\binstead of\b/i, "asks for a different approach"],
];
const WEAK: RegExp[] = [/^\s*(no|nope|wrong|actually)\b[,.!:\s]/i, /\bbut\b.*\b(not|isn'?t|doesn'?t)\b/i, /\bwrong\b/i];
const POLITE_ONLY = /^\s*(thanks|thank you|thx|great|perfect|nice|looks good|lgtm|ok(ay)?|cool|awesome|good job|done)\b/i;

const STOP = new Set(
  "the a an and or but to of in on at for with from by is are was were be been it its this that these those i you we they he she me my your our them do does did not no yes so as if then than too very can could would should will just also please make sure into out up down over again still".split(" "),
);
function tokens(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9_./-]{3,}/g) || []).filter((t) => !STOP.has(t));
}

/** Jaccard-ish overlap of the follow-up's significant tokens that already appear in the previous prompt. */
export function overlapWithPrompt(followUp: string, prevPrompt: string): number {
  const a = new Set(tokens(followUp));
  const b = new Set(tokens(prevPrompt));
  if (a.size < 4) return 0;
  let hit = 0;
  for (const t of a) if (b.has(t)) hit++;
  return hit / a.size;
}

function pickSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const sentences = flat.split(/(?<=[.!?])\s+/).filter(Boolean);
  const cued = sentences.find((s) => STRONG.some(([re]) => re.test(s)) || WEAK.some((re) => re.test(s)));
  return (cued || sentences[0] || flat).slice(0, 240).trim();
}

export type Detection = { kind: CorrectionKind; text: string; why: string } | null;

/**
 * Heuristic, deliberately conservative (an offer is cheap to decline, but a noisy one trains the user to ignore it).
 * `prevPrompt` is the prompt of the job being followed up.
 */
export function detectCorrection(followUp: string, prevPrompt: string): Detection {
  const t = String(followUp || "").trim();
  if (t.length < 12 || t.length > 2000) return null;
  if (POLITE_ONLY.test(t) && !STRONG.some(([re]) => re.test(t))) return null;
  const strong = STRONG.filter(([re]) => re.test(t));
  const weak = WEAK.filter((re) => re.test(t)).length;
  const isQuestion = /\?\s*$/.test(t) && strong.length === 0;
  if (isQuestion) return null;
  const score = strong.length * 2 + weak;
  const overlap = overlapWithPrompt(t, prevPrompt);
  if (score >= 2) {
    return { kind: overlap >= 0.6 ? "repeat" : "correction", text: pickSentence(t), why: strong[0]?.[1] || "reads like a correction" };
  }
  if (overlap >= 0.7 && tokens(t).length >= 5) {
    return { kind: "repeat", text: pickSentence(t), why: "repeats a requirement from the previous prompt" };
  }
  return null;
}

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/** In-memory store (offers are suggestions; they are not persisted and a restart drops them). */
const offers = new Map<string, CorrectionOffer>();
const MAX_PER_CHAT = 10;
let seq = 0;

export function _resetOffersForTests(): void {
  offers.clear();
  seq = 0;
}

export function addOffer(o: Omit<CorrectionOffer, "id" | "createdAt" | "status">): CorrectionOffer | null {
  const mine = [...offers.values()].filter((x) => x.projectId === o.projectId && x.chatId === o.chatId);
  if (mine.some((x) => norm(x.text) === norm(o.text) && x.status !== "declined")) return null; // already offered / accepted
  const open = mine.filter((x) => x.status === "offered");
  if (open.length >= MAX_PER_CHAT) {
    const oldest = open.sort((a, b) => a.createdAt - b.createdAt)[0]!;
    offers.delete(oldest.id);
  }
  const full: CorrectionOffer = { ...o, id: `offer-${Date.now().toString(36)}-${++seq}`, createdAt: Date.now(), status: "offered" };
  offers.set(full.id, full);
  return full;
}

export function getOffer(id: string): CorrectionOffer | null {
  return offers.get(String(id)) ?? null;
}

export function openOffersForChat(projectId: string, chatId: string): CorrectionOffer[] {
  return [...offers.values()]
    .filter((x) => x.projectId === projectId && x.chatId === chatId && x.status === "offered")
    .sort((a, b) => a.createdAt - b.createdAt);
}

export function setOfferStatus(id: string, status: "accepted" | "declined"): void {
  const o = offers.get(id);
  if (o) o.status = status;
}
