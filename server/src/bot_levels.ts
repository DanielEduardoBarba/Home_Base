/**
 * Home Base Bots — operator-tunable behavior levels (Settings → Bots).
 *
 * Two independent dials, both 1..5 and both defaulting to 3 (Team / Thorough):
 *   - Collaboration: how much seatmates work with each other (handoffs,
 *     unprompted input, peer review, wrap-up, follow-up cycles).
 *   - Reasoning depth: how hard each individual bot thinks and verifies.
 *
 * Lower levels spend less AI usage. Everything here is pure (no I/O) so the
 * team engine and prompt builders can be unit-tested against it.
 */

export const BOT_LEVEL_MIN = 1;
export const BOT_LEVEL_MAX = 5;
/** Product default for both dials (Team / Thorough). */
export const BOT_LEVEL_DEFAULT = 3;

export function normalizeBotLevel(raw: unknown, fallback = BOT_LEVEL_DEFAULT): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(BOT_LEVEL_MAX, Math.max(BOT_LEVEL_MIN, Math.round(n)));
}

export type BotLevelMeta = { level: number; name: string; hint: string };

export const COLLAB_LEVEL_META: BotLevelMeta[] = [
  {
    level: 1,
    name: "Solo",
    hint: "Only the bot you address answers. No bot-to-bot messages.",
  },
  {
    level: 2,
    name: "Handoffs",
    hint: "Bots can hand work to each other by @mention or direct message.",
  },
  {
    level: 3,
    name: "Team",
    hint: "Handoffs, plus a teammate reviews finished work and the requester follows up.",
  },
  {
    level: 4,
    name: "Crew",
    hint: "Also lets uninvolved teammates weigh in and has the lead wrap up for you.",
  },
  {
    level: 5,
    name: "Full crew",
    hint: "Everything, with extra review and follow-up rounds until the work is actually done.",
  },
];

export const DEPTH_LEVEL_META: BotLevelMeta[] = [
  { level: 1, name: "Quick", hint: "Direct answers, minimal checking." },
  { level: 2, name: "Careful", hint: "On real work: restates the goal and re-reads its own result." },
  { level: 3, name: "Thorough", hint: "Plans multi-step work and backs claims with evidence." },
  {
    level: 4,
    name: "Rigorous",
    hint: "Weighs alternatives, anticipates what you need next, self-critiques before replying.",
  },
  {
    level: 5,
    name: "Exhaustive",
    hint: "All of the above, highest model effort, and a separate double-check pass after real work.",
  },
];

export type CollabPolicy = {
  level: number;
  name: string;
  /** Bot @mentions and direct messages wake other bots. */
  botToBot: boolean;
  /** Total bot turns allowed per operator message in a room. */
  maxTurns: number;
  /** Bots running at the same time in one room. */
  maxParallel: number;
  /** After the asked bot answers, wake the asker to follow up. */
  followUpOnReply: boolean;
  /** Automatic asker↔answerer follow-up exchanges per pair, per operator message. */
  maxPairHops: number;
  /** Teammates nobody addressed get one chance to add something or pass. */
  unpromptedPeers: boolean;
  /** A teammate independently reviews work another bot reports as done. */
  peerReview: boolean;
  /** The lead closes the loop for the operator when several bots contributed. */
  wrapUp: boolean;
  /** Review + wrap-up rounds allowed when new work lands after a wrap-up. */
  maxCycles: number;
  /** Bots may schedule their own follow-ups. */
  selfFollowUps: boolean;
  /** Pending self-scheduled follow-ups allowed per bot. */
  maxFollowUps: number;
  /** Depth of bot → bot → bot direct-message chains. */
  maxDmHops: number;
  /**
   * Rounds per operator message in which bots that answered at the same time
   * see each other's replies and may respond (or pass).
   */
  maxDiscussRounds: number;
};

const COLLAB_TABLE: Omit<CollabPolicy, "level" | "name">[] = [
  {
    botToBot: false,
    maxTurns: 18,
    maxParallel: 2,
    followUpOnReply: false,
    maxPairHops: 0,
    unpromptedPeers: false,
    peerReview: false,
    wrapUp: false,
    maxCycles: 0,
    selfFollowUps: false,
    maxFollowUps: 0,
    maxDmHops: 0,
    maxDiscussRounds: 0,
  },
  {
    botToBot: true,
    maxTurns: 30,
    maxParallel: 2,
    followUpOnReply: false,
    maxPairHops: 1,
    unpromptedPeers: false,
    peerReview: false,
    wrapUp: false,
    maxCycles: 0,
    selfFollowUps: false,
    maxFollowUps: 0,
    maxDmHops: 1,
    maxDiscussRounds: 0,
  },
  {
    botToBot: true,
    maxTurns: 54,
    maxParallel: 3,
    followUpOnReply: true,
    maxPairHops: 2,
    unpromptedPeers: false,
    peerReview: true,
    wrapUp: false,
    maxCycles: 1,
    selfFollowUps: true,
    maxFollowUps: 4,
    maxDmHops: 2,
    maxDiscussRounds: 1,
  },
  {
    botToBot: true,
    maxTurns: 84,
    maxParallel: 3,
    followUpOnReply: true,
    maxPairHops: 3,
    unpromptedPeers: true,
    peerReview: true,
    wrapUp: true,
    maxCycles: 2,
    selfFollowUps: true,
    maxFollowUps: 8,
    maxDmHops: 3,
    maxDiscussRounds: 2,
  },
  {
    botToBot: true,
    maxTurns: 120,
    maxParallel: 4,
    followUpOnReply: true,
    maxPairHops: 4,
    unpromptedPeers: true,
    peerReview: true,
    wrapUp: true,
    maxCycles: 3,
    selfFollowUps: true,
    maxFollowUps: 12,
    maxDmHops: 4,
    maxDiscussRounds: 3,
  },
];

export function collabPolicy(rawLevel: unknown): CollabPolicy {
  const level = normalizeBotLevel(rawLevel);
  return {
    level,
    name: COLLAB_LEVEL_META[level - 1]!.name,
    ...COLLAB_TABLE[level - 1]!,
  };
}

export type DepthEffort = "low" | "medium" | "high" | "xhigh" | "max";

export type DepthPolicy = {
  level: number;
  name: string;
  /** Preferred model effort when the picked model exposes an effort parameter. */
  effort: DepthEffort;
  /** Run a separate double-check turn after a bot finishes substantive work. */
  verifyPass: boolean;
};

const DEPTH_EFFORT: DepthEffort[] = ["low", "medium", "high", "xhigh", "max"];

export function depthPolicy(rawLevel: unknown): DepthPolicy {
  const level = normalizeBotLevel(rawLevel);
  return {
    level,
    name: DEPTH_LEVEL_META[level - 1]!.name,
    effort: DEPTH_EFFORT[level - 1]!,
    verifyPass: level >= BOT_LEVEL_MAX,
  };
}

const DEPTH_LINES: string[][] = [
  ["Answer directly and briefly. Use tools only when you need them to get it right."],
  [
    "Before acting, restate the goal to yourself in one line so you solve the right problem.",
    "After acting, re-read your result once and fix mistakes before you reply.",
  ],
  [
    "For multi-step work, make a short plan first and track it as todos.",
    "Ground what you say in evidence: read the file, run the command, open the page. " +
      "Say what you verified and what you are assuming.",
  ],
  [
    "Consider at least one alternative approach and the most likely way yours fails, then choose deliberately.",
    "Anticipate what the operator will need next (edge cases, cleanup, the obvious follow-on) " +
      "and cover it without being asked.",
    "Critique your draft against the original request before sending. Close gaps first.",
  ],
  [
    "Resolve ambiguity yourself where you can: infer intent from your memory, the workspace, and earlier messages. " +
      "Ask only when a wrong guess would be costly or hard to undo.",
    "Test your work end to end the way its user would experience it. " +
      "Never report something as done that you have not seen working.",
    "After substantive work you get a separate double-check pass. Leave things in a state that survives it.",
  ],
];

/**
 * The dial sets how rigorous real work is, not how long a simple answer takes.
 * Without these, a bot at a high depth plans, weighs alternatives and
 * self-critiques its way to a long reply to a one-line question.
 */
const DEPTH_PROPORTION_LINES: string[] = [
  "Match your effort to the ask. A greeting, a quick question, or anything you can answer from what " +
    "you already know or one quick lookup gets a short, direct reply straight away: no plan, no " +
    "alternatives, no extra tool calls.",
  "Lead with the answer and stop once it is answered. Do not restate the question, narrate your " +
    "process, or add options and caveats nobody asked for.",
  "Everything below is the standard for real work: changing things, multi-step tasks, results someone " +
    "will rely on. Apply it in full there, and not to small talk or simple questions.",
];

/** Cumulative "how you think" lines for a reasoning depth. */
export function depthProtocolLines(rawLevel: unknown): string[] {
  const level = normalizeBotLevel(rawLevel);
  // Level 1 is the terse profile for everything.
  if (level === 1) return [...DEPTH_LINES[0]!];
  const out: string[] = [...DEPTH_PROPORTION_LINES];
  for (let i = 1; i < level; i++) out.push(...DEPTH_LINES[i]!);
  return out;
}

const COLLAB_SOLO_LINES: string[][] = [
  ["Work on your own. Do not message other bots."],
  [
    "If a task clearly belongs to a teammate's job, hand it off with homebase_team_message " +
      "and say exactly what you need back, rather than doing it poorly yourself.",
  ],
  [
    "Ask a teammate (homebase_team_message with wait:true) when their role or knowledge would " +
      "materially improve the result. When a teammate asks you something, answer completely.",
    "Close the loop: when someone hands you work, report the outcome back to them.",
  ],
  [
    "Bring in the right teammate early, and ask for a second pair of eyes on risky work before you call it done.",
    "If you promise something for later, schedule it with homebase_bot_followup so it is not dropped.",
  ],
  [
    "Operate as part of a tight team: split work along roles, review each other's output, and keep " +
      "going through follow-ups until the outcome is actually achieved, not merely replied to.",
    "Raise blockers immediately, with what you already tried.",
  ],
];

/** Cumulative teamwork lines for one-to-one (solo) bot chats. */
export function collabSoloLines(rawLevel: unknown): string[] {
  const level = normalizeBotLevel(rawLevel);
  if (level === 1) return [...COLLAB_SOLO_LINES[0]!];
  const out: string[] = [];
  for (let i = 1; i < level; i++) out.push(...COLLAB_SOLO_LINES[i]!);
  return out;
}

/** Teamwork lines for a shared team room, by collaboration level. */
export function collabRoomLines(rawLevel: unknown): string[] {
  const p = collabPolicy(rawLevel);
  const out: string[] = [];
  if (!p.botToBot) {
    out.push(
      "Answer the operator yourself. Mentioning a teammate does not wake them at the current collaboration setting.",
    );
    return out;
  }
  out.push(
    "To hand off work or ask a teammate something, @mention them by name with a concrete ask " +
      "(what you need and what done looks like). A mention wakes that teammate, so only mention " +
      "someone when you need them to act.",
    "If your part depends on a teammate finishing first, do not guess or pretend: say in one line " +
      "what you are waiting for. You are woken again as soon as they report.",
  );
  if (p.followUpOnReply) {
    out.push(
      "When a teammate answers something you asked for, check it against what you needed and " +
        "either build on it or say exactly what is still missing.",
    );
  }
  if (p.maxDiscussRounds > 0) {
    out.push(
      "When teammates answer at the same time as you, you get a chance to respond to what they said. " +
        "Agreeing adds nothing: reply [[pass]] unless you have something different.",
    );
  }
  if (p.peerReview) {
    out.push(
      "Finished work gets an independent review from a teammate. Report what you changed and how " +
        "you tested it so the reviewer can verify quickly.",
    );
  }
  if (p.unpromptedPeers) {
    out.push(
      "If you see a risk, a gap, or a piece you are better placed to take, say so even when nobody asked you.",
    );
  }
  if (p.level >= BOT_LEVEL_MAX) {
    out.push(
      "Keep working together through review and follow-up rounds until the operator's goal is actually met.",
    );
  }
  return out;
}

export type ModelParamChoice = { id: string; value: string };

type ModelParamSpec = {
  id: string;
  values?: Array<{ value: string }>;
};

const EFFORT_PARAM_IDS = new Set([
  "effort",
  "reasoning",
  "reasoning_effort",
  "reasoningeffort",
  "thinking",
  "thinking_effort",
]);

const EFFORT_RANK: Record<string, number> = {
  none: 0,
  off: 0,
  false: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  med: 3,
  default: 3,
  high: 4,
  true: 4,
  on: 4,
  xhigh: 5,
  "x-high": 5,
  max: 6,
  maximum: 6,
};

const EFFORT_TARGET: Record<DepthEffort, number> = {
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

/**
 * Pick the model's effort-style parameter for a reasoning depth. Chooses the
 * highest offered value that does not exceed the target (max depth → the
 * strongest the model offers). Returns undefined when the model has no such
 * parameter, so runs fall back to the model's own default.
 */
export function pickDepthModelParams(
  parameters: ModelParamSpec[] | undefined,
  rawLevel: unknown,
): ModelParamChoice[] | undefined {
  if (!Array.isArray(parameters) || !parameters.length) return undefined;
  const target = EFFORT_TARGET[depthPolicy(rawLevel).effort];
  for (const param of parameters) {
    const id = String(param?.id || "").trim();
    if (!EFFORT_PARAM_IDS.has(id.toLowerCase().replace(/[^a-z_]/g, ""))) continue;
    const ranked = (param.values || [])
      .map((v) => {
        const value = String(v?.value ?? "").trim();
        return { value, rank: EFFORT_RANK[value.toLowerCase()] };
      })
      .filter((v): v is { value: string; rank: number } => !!v.value && v.rank != null)
      .sort((a, b) => a.rank - b.rank);
    if (!ranked.length) continue;
    let pick = ranked[0]!;
    for (const v of ranked) {
      if (v.rank <= target) pick = v;
    }
    return [{ id, value: pick.value }];
  }
  return undefined;
}
