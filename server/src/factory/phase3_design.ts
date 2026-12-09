/**
 * Spec part 2: style options, asset pack, mockups, contrast, and icon sizes.
 */
import { HttpError } from "../auth";
import { isVerifiedHumanActor } from "./actor";
import { getFloor } from "./floors";
import { appendVersion, latestVersion, readVersions, recordPhase3Ledger, versionAt, type VersionRow } from "./phase3_log";
import { assertPhase3Flag } from "./phase3_settings";
import { scrubText } from "./scrub";

export const NORMAL_TEXT_MIN = 4.5;
export const LARGE_TEXT_MIN = 3;
export const ICON_SOURCE_SIZE = 1024;
/** Square sizes the pack must generate from the 1024 source. */
export const REQUIRED_ICON_SIZES = [16, 32, 48, 128, 180, 192, 512] as const;
export const MIN_STYLE_OPTIONS = 2;
export const MAX_STYLE_OPTIONS = 3;
export const MIN_MOCKUPS = 3;
export const MAX_MOCKUPS = 5;

export const COLOR_TOKEN_KEYS = [
  "bg",
  "surface",
  "text",
  "muted",
  "heading",
  "primary",
  "onPrimary",
  "danger",
  "onDanger",
  "border",
] as const;

export type ColorTokenKey = (typeof COLOR_TOKEN_KEYS)[number];
export type ColorTokens = Record<ColorTokenKey, string>;

export type StyleOption = {
  id: string;
  name: string;
  mood: string;
  fonts: { body: string; display: string };
  radius: string;
  spacing: string;
  light: ColorTokens;
  dark: ColorTokens;
};

export type IconSlot = { width: number; height: number; ref: string };

export type AssetPack = {
  logo: { ref: string };
  appIcon: { source: IconSlot; sizes: IconSlot[] };
  backgrounds: Array<{ name: string; ref: string }>;
  splash: { ref: string };
};

export type ScreenMockup = { id: string; screen: string; ref: string };

export type DesignPack = {
  options: StyleOption[];
  assets: AssetPack;
  mockups: ScreenMockup[];
};

export type DesignCheck = {
  ok: boolean;
  missing: string[];
  iconProblems: string[];
  contrastProblems: string[];
  mockupProblems: string[];
};

const HEX_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const FONT_RE = /^[A-Za-z0-9 ,'-]{1,80}$/;
const LENGTH_RE = /^\d{1,3}(px|rem)$/;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,32}$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,200}$/;

const NORMAL_PAIRS: Array<[ColorTokenKey, ColorTokenKey, string]> = [
  ["text", "bg", "text on background"],
  ["text", "surface", "text on surface"],
  ["muted", "surface", "muted text on surface"],
  ["onPrimary", "primary", "primary label"],
  ["onDanger", "danger", "danger label"],
];

const LARGE_PAIRS: Array<[ColorTokenKey, ColorTokenKey, string]> = [
  ["heading", "bg", "heading on background"],
];

function lin(channel: number): number {
  const s = channel / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function parseHex(input: string): { r: number; g: number; b: number } {
  const raw = String(input || "").trim();
  const match = HEX_RE.exec(raw);
  if (!match) throw new Error("invalid color");
  let hex = match[1]!.toLowerCase();
  if (hex.length === 3) hex = hex.split("").map((ch) => ch + ch).join("");
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
}

export function contrastRatio(foreground: string, background: string): number {
  const a = parseHex(foreground);
  const b = parseHex(background);
  const lum = (rgb: { r: number; g: number; b: number }) =>
    0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b);
  const lighter = Math.max(lum(a), lum(b));
  const darker = Math.min(lum(a), lum(b));
  return (lighter + 0.05) / (darker + 0.05);
}

export function meetsContrast(ratio: number, size: "normal" | "large"): boolean {
  const min = size === "large" ? LARGE_TEXT_MIN : NORMAL_TEXT_MIN;
  return ratio + 1e-9 >= min;
}

/**
 * Two decimal places. A failing ratio is never rounded up onto its threshold,
 * so 2.995 against 3 prints 2.99 rather than 3.00.
 */
export function formatContrastRatio(ratio: number, minimum: number): string {
  const places = 2;
  const factor = 10 ** places;
  const rounded = Math.round((ratio + Number.EPSILON) * factor) / factor;
  if (rounded + 1e-9 >= minimum && ratio + 1e-9 < minimum) {
    const down = Math.floor((ratio + Number.EPSILON) * factor) / factor;
    return down.toFixed(places);
  }
  return rounded.toFixed(places);
}

export function checkTextContrast(tokens: ColorTokens, theme: "light" | "dark"): string[] {
  const problems: string[] = [];
  for (const key of COLOR_TOKEN_KEYS) {
    if (!HEX_RE.test(String(tokens[key] || ""))) {
      problems.push(`${theme} ${key} is not a hex color`);
    }
  }
  if (problems.length) return problems;
  for (const [fg, bg, label] of NORMAL_PAIRS) {
    const ratio = contrastRatio(tokens[fg], tokens[bg]);
    if (!meetsContrast(ratio, "normal")) {
      problems.push(`${theme} ${label} is ${formatContrastRatio(ratio, NORMAL_TEXT_MIN)}:1, below ${NORMAL_TEXT_MIN}:1`);
    }
  }
  for (const [fg, bg, label] of LARGE_PAIRS) {
    const ratio = contrastRatio(tokens[fg], tokens[bg]);
    if (!meetsContrast(ratio, "large")) {
      problems.push(`${theme} ${label} is ${formatContrastRatio(ratio, LARGE_TEXT_MIN)}:1, below ${LARGE_TEXT_MIN}:1`);
    }
  }
  return problems;
}

export function checkIconSizes(icon: AssetPack["appIcon"] | null | undefined): string[] {
  const problems: string[] = [];
  if (!icon || !icon.source || !Array.isArray(icon.sizes)) {
    return ["app icon is missing"];
  }
  const source = icon.source;
  if (!Number.isInteger(source.width) || !Number.isInteger(source.height)) {
    problems.push("app icon source size must be integers");
  } else if (source.width !== ICON_SOURCE_SIZE || source.height !== ICON_SOURCE_SIZE) {
    problems.push(`app icon source must be ${ICON_SOURCE_SIZE}x${ICON_SOURCE_SIZE}`);
  }
  if (!REF_RE.test(String(source.ref || ""))) problems.push("app icon source ref is missing");
  const seen = new Map<number, number>();
  for (const slot of icon.sizes) {
    if (!slot || !Number.isInteger(slot.width) || !Number.isInteger(slot.height)) {
      problems.push("generated icon size must be integers");
      continue;
    }
    if (slot.width !== slot.height) {
      problems.push(`generated icon ${slot.width}x${slot.height} is not square`);
      continue;
    }
    if (!REF_RE.test(String(slot.ref || ""))) problems.push(`generated icon ${slot.width} ref is missing`);
    seen.set(slot.width, (seen.get(slot.width) || 0) + 1);
  }
  for (const size of REQUIRED_ICON_SIZES) {
    const count = seen.get(size) || 0;
    if (count === 0) problems.push(`generated icon ${size}x${size} is missing`);
    if (count > 1) problems.push(`generated icon ${size}x${size} is duplicated`);
  }
  for (const size of seen.keys()) {
    if (!(REQUIRED_ICON_SIZES as readonly number[]).includes(size)) {
      problems.push(`generated icon ${size}x${size} is not a required size`);
    }
  }
  return problems;
}

function refOk(value: unknown): boolean {
  return REF_RE.test(String(value || ""));
}

function screenKey(name: string): string {
  return name.trim().toLowerCase();
}

export function checkDesignPack(pack: DesignPack, screenNames: string[]): DesignCheck {
  const missing: string[] = [];
  const iconProblems: string[] = [];
  const contrastProblems: string[] = [];
  const mockupProblems: string[] = [];

  if (!pack || !Array.isArray(pack.options)) {
    missing.push("style options");
  } else if (pack.options.length < MIN_STYLE_OPTIONS || pack.options.length > MAX_STYLE_OPTIONS) {
    missing.push(`style options must be ${MIN_STYLE_OPTIONS} to ${MAX_STYLE_OPTIONS}`);
  } else {
    const ids = new Set<string>();
    for (const option of pack.options) {
      const problems = styleOptionProblems(option);
      if (problems.length) missing.push(...problems.map((item) => `${option?.id || "option"}: ${item}`));
      if (option && ids.has(option.id)) missing.push(`duplicate style option ${option.id}`);
      if (option?.id) ids.add(option.id);
      if (option?.light) contrastProblems.push(...checkTextContrast(option.light, "light"));
      if (option?.dark) contrastProblems.push(...checkTextContrast(option.dark, "dark"));
    }
  }

  if (!pack?.assets) {
    missing.push("asset pack");
  } else {
    if (!refOk(pack.assets.logo?.ref)) missing.push("logo");
    iconProblems.push(...checkIconSizes(pack.assets.appIcon));
    if (!Array.isArray(pack.assets.backgrounds) || pack.assets.backgrounds.length === 0) {
      missing.push("backgrounds");
    } else if (pack.assets.backgrounds.some((bg) => !refOk(bg?.ref) || !String(bg?.name || "").trim())) {
      missing.push("background ref");
    }
    if (!refOk(pack.assets.splash?.ref)) missing.push("splash");
  }

  const names = screenNames.map((name) => String(name || "").trim()).filter(Boolean);
  if (names.length === 0) mockupProblems.push("spec names no screens");
  const mockups = Array.isArray(pack?.mockups) ? pack.mockups : [];
  if (mockups.length < MIN_MOCKUPS || mockups.length > MAX_MOCKUPS) {
    mockupProblems.push(`mockups must be ${MIN_MOCKUPS} to ${MAX_MOCKUPS}`);
  }
  const covered = new Set<string>();
  for (const mock of mockups) {
    if (!mock || !String(mock.screen || "").trim() || !refOk(mock.ref)) {
      mockupProblems.push("mockup is missing a screen or ref");
      continue;
    }
    covered.add(screenKey(mock.screen));
  }
  for (const name of names) {
    if (!covered.has(screenKey(name))) mockupProblems.push(`mockups do not cover ${name}`);
  }

  return {
    ok: missing.length === 0 && iconProblems.length === 0 && contrastProblems.length === 0 && mockupProblems.length === 0,
    missing,
    iconProblems,
    contrastProblems,
    mockupProblems,
  };
}

export function styleOptionProblems(option: StyleOption | null | undefined): string[] {
  const problems: string[] = [];
  if (!option) return ["style option is missing"];
  if (!ID_RE.test(String(option.id || ""))) problems.push("id");
  if (!String(option.name || "").trim()) problems.push("name");
  if (!String(option.mood || "").trim() || String(option.mood || "").length > 400) problems.push("mood");
  if (!option.fonts || !FONT_RE.test(String(option.fonts.body || "")) || !FONT_RE.test(String(option.fonts.display || ""))) {
    problems.push("fonts");
  }
  if (!LENGTH_RE.test(String(option.radius || ""))) problems.push("radius");
  if (!LENGTH_RE.test(String(option.spacing || ""))) problems.push("spacing");
  if (!option.light) problems.push("light tokens");
  if (!option.dark) problems.push("dark tokens");
  for (const theme of ["light", "dark"] as const) {
    const tokens = option[theme];
    if (!tokens) continue;
    for (const key of COLOR_TOKEN_KEYS) {
      if (!HEX_RE.test(String(tokens[key] || ""))) problems.push(`${theme} ${key}`);
    }
  }
  return problems;
}

/** Palette that clears WCAG AA for the normal and large pairs above. */
export function passingPalette(): { light: ColorTokens; dark: ColorTokens } {
  return {
    light: {
      bg: "#ffffff",
      surface: "#f8fafc",
      text: "#0f172a",
      muted: "#334155",
      heading: "#020617",
      primary: "#1e3a8a",
      onPrimary: "#ffffff",
      danger: "#7f1d1d",
      onDanger: "#ffffff",
      border: "#cbd5e1",
    },
    dark: {
      bg: "#020617",
      surface: "#0f172a",
      text: "#f8fafc",
      muted: "#e2e8f0",
      heading: "#ffffff",
      primary: "#bfdbfe",
      onPrimary: "#0f172a",
      danger: "#fecaca",
      onDanger: "#450a0a",
      border: "#334155",
    },
  };
}

function iconPack(): AssetPack["appIcon"] {
  return {
    source: { width: ICON_SOURCE_SIZE, height: ICON_SOURCE_SIZE, ref: "assets/icon-1024.png" },
    sizes: REQUIRED_ICON_SIZES.map((size) => ({
      width: size,
      height: size,
      ref: `assets/icon-${size}.png`,
    })),
  };
}

/**
 * A two-option pack that covers the named screens.
 * One or two screens are repeated until the mockup count reaches 3.
 * More than 5 screens cannot all be covered by the mockup cap.
 */
export function proposeDesignPack(screenNames: string[]): DesignPack {
  const names = screenNames.map((name) => String(name || "").trim()).filter(Boolean);
  const palette = passingPalette();
  const light = { ...palette.light };
  const dark = { ...palette.dark };
  const mockups: ScreenMockup[] = [];
  const seed = names.length > 0 ? names : ["Home"];
  const target = Math.min(MAX_MOCKUPS, Math.max(MIN_MOCKUPS, Math.min(seed.length, MAX_MOCKUPS)));
  for (let i = 0; i < target; i++) {
    const screen = seed[i] || seed[i % seed.length] || "Home";
    mockups.push({ id: `mock-${i + 1}`, screen, ref: `mockups/${i + 1}.png` });
  }
  const base = {
    fonts: { body: "sans-serif", display: "serif" },
    radius: "8px",
    spacing: "8px",
    light,
    dark,
  };
  return {
    options: [
      { ...base, id: "plain", name: "Plain", mood: "Quiet and direct", light: { ...light }, dark: { ...dark } },
      {
        ...base,
        id: "soft",
        name: "Soft",
        mood: "Soft paper",
        fonts: { body: "serif", display: "sans-serif" },
        radius: "16px",
        spacing: "12px",
        light: { ...light },
        dark: { ...dark },
      },
    ],
    assets: {
      logo: { ref: "assets/logo.svg" },
      appIcon: iconPack(),
      backgrounds: [{ name: "Field", ref: "assets/background.png" }],
      splash: { ref: "assets/splash.png" },
    },
    mockups,
  };
}

function asRecord(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}

function cleanRef(raw: unknown, label: string, problems: string[]): string {
  const text = scrubText(String(raw || "").trim());
  if (!refOk(text) || text.includes("[redacted]")) {
    problems.push(label);
    return "";
  }
  return text;
}

export function parseDesignPack(input: unknown): { pack: DesignPack; problems: string[] } {
  const problems: string[] = [];
  const rec = asRecord(input);
  if (!rec) return { pack: proposeDesignPack([]), problems: ["design pack is missing"] };
  const optionRows = Array.isArray(rec.options) ? rec.options : [];
  const options: StyleOption[] = [];
  for (const row of optionRows) {
    const item = asRecord(row);
    if (!item) {
      problems.push("style option");
      continue;
    }
    const fonts = asRecord(item.fonts);
    const light = asRecord(item.light);
    const dark = asRecord(item.dark);
    const option = {
      id: scrubText(String(item.id || "")).trim().toLowerCase(),
      name: scrubText(String(item.name || "")).trim(),
      mood: scrubText(String(item.mood || "")).trim(),
      fonts: {
        body: scrubText(String(fonts?.body || "")).trim(),
        display: scrubText(String(fonts?.display || "")).trim(),
      },
      radius: scrubText(String(item.radius || "")).trim(),
      spacing: scrubText(String(item.spacing || "")).trim(),
      light: {} as ColorTokens,
      dark: {} as ColorTokens,
    };
    for (const theme of ["light", "dark"] as const) {
      const source = theme === "light" ? light : dark;
      for (const key of COLOR_TOKEN_KEYS) {
        option[theme][key] = scrubText(String(source?.[key] || "")).trim();
      }
    }
    options.push(option);
  }
  const assets = asRecord(rec.assets);
  const icon = asRecord(assets?.appIcon);
  const source = asRecord(icon?.source);
  const sizes = Array.isArray(icon?.sizes) ? icon.sizes : [];
  const backgrounds = Array.isArray(assets?.backgrounds) ? assets.backgrounds : [];
  const mockups = Array.isArray(rec.mockups) ? rec.mockups : [];
  const pack: DesignPack = {
    options,
    assets: {
      logo: { ref: cleanRef(asRecord(assets?.logo)?.ref, "logo", problems) },
      appIcon: {
        source: {
          width: Number(source?.width),
          height: Number(source?.height),
          ref: cleanRef(source?.ref, "app icon source", problems),
        },
        sizes: sizes.map((slot, index) => {
          const row = asRecord(slot);
          return {
            width: Number(row?.width),
            height: Number(row?.height),
            ref: cleanRef(row?.ref, `icon ${index + 1}`, problems),
          };
        }),
      },
      backgrounds: backgrounds.map((bg, index) => {
        const row = asRecord(bg);
        return {
          name: scrubText(String(row?.name || "")).trim(),
          ref: cleanRef(row?.ref, `background ${index + 1}`, problems),
        };
      }),
      splash: { ref: cleanRef(asRecord(assets?.splash)?.ref, "splash", problems) },
    },
    mockups: mockups.map((mock, index) => {
      const row = asRecord(mock);
      return {
        id: scrubText(String(row?.id || `mock-${index + 1}`)).trim().toLowerCase() || `mock-${index + 1}`,
        screen: scrubText(String(row?.screen || "")).trim(),
        ref: cleanRef(row?.ref, `mockup ${index + 1}`, problems),
      };
    }),
  };
  return { pack, problems };
}

const BUCKET = "design";

export function listDesignPacks(floorId: string): VersionRow<DesignPack>[] {
  return readVersions<DesignPack>(BUCKET, floorId);
}

export function designPackAt(floorId: string, version: number): DesignPack | null {
  return versionAt<DesignPack>(BUCKET, floorId, version)?.record ?? null;
}

export function latestDesignPack(floorId: string): VersionRow<DesignPack> | null {
  return latestVersion<DesignPack>(BUCKET, floorId);
}

export function saveDesignPack(
  floorId: string,
  input: unknown,
  actor: unknown,
  screenNames: string[] = [],
): { row: VersionRow<DesignPack>; check: DesignCheck; parseProblems: string[] } {
  if (!isVerifiedHumanActor(actor)) throw new HttpError(403, "verified human session required");
  const floor = getFloor(floorId);
  if (!floor) throw new HttpError(404, "floor not found");
  assertPhase3Flag(floor.id, "designPack");
  const parsed = parseDesignPack(input);
  if (parsed.problems.length) throw new HttpError(400, parsed.problems[0] || "design pack is invalid");
  const row = appendVersion(BUCKET, floor.id, parsed.pack);
  const check = checkDesignPack(parsed.pack, screenNames);
  recordPhase3Ledger({
    floorId: floor.id,
    kind: "note",
    actor: { type: "human", id: actor.id },
    evidence: [],
    evidenceNote: `Design pack version ${row.version}`,
    stage: "spec2",
    data: { phase3: "design", version: row.version, ok: check.ok },
    source: "human",
  });
  return { row, check, parseProblems: parsed.problems };
}
