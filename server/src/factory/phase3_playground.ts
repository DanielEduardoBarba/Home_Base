/**
 * Live style playground. Colors, type, radius, and spacing come only from the option's tokens.
 */
import { HttpError } from "../auth";
import {
  styleOptionProblems,
  type StyleOption,
} from "./phase3_design";

export const PLAYGROUND_STATES = ["default", "pressed", "disabled", "loading", "error", "empty"] as const;
export type PlaygroundState = (typeof PLAYGROUND_STATES)[number];

export const JUDGE_VIEWPORTS = {
  small: { width: 390, height: 844 },
  large: { width: 430, height: 932 },
} as const;
export type JudgeViewport = keyof typeof JUDGE_VIEWPORTS;
export const JUDGE_THEMES = ["light", "dark"] as const;
export type JudgeTheme = (typeof JUDGE_THEMES)[number];
export const JUDGE_STATES = ["empty", "error", "long-text"] as const;
export type JudgeState = (typeof JUDGE_STATES)[number];

export type ShotKey = { viewport: JudgeViewport; theme: JudgeTheme; state: JudgeState };

export function judgeMatrix(): ShotKey[] {
  const shots: ShotKey[] = [];
  for (const viewport of Object.keys(JUDGE_VIEWPORTS) as JudgeViewport[]) {
    for (const theme of JUDGE_THEMES) {
      for (const state of JUDGE_STATES) shots.push({ viewport, theme, state });
    }
  }
  return shots;
}

export function shotId(shot: ShotKey): string {
  return `${shot.viewport}/${shot.theme}/${shot.state}`;
}

const LONG_TEXT =
  "The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs. " +
  "How vexingly quick daft zebras jump. The five boxing wizards jump quickly. " +
  "Sphinx of black quartz, judge my vow. A long line of plain words stays on the card so the layout can be checked.";

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function tokenBlock(scope: string, tokens: StyleOption["light"], fonts: StyleOption["fonts"], radius: string, spacing: string): string {
  return `${scope}{--hb-bg:${tokens.bg};--hb-surface:${tokens.surface};--hb-text:${tokens.text};--hb-muted:${tokens.muted};--hb-heading:${tokens.heading};--hb-primary:${tokens.primary};--hb-on-primary:${tokens.onPrimary};--hb-danger:${tokens.danger};--hb-on-danger:${tokens.onDanger};--hb-border:${tokens.border};--hb-font-body:${fonts.body};--hb-font-display:${fonts.display};--hb-radius:${radius};--hb-space:${spacing};}`;
}

function controls(state: PlaygroundState | "long-text"): string {
  const disabled = state === "disabled" || state === "loading" ? " disabled" : "";
  const pressed = state === "pressed" ? "true" : "false";
  const busy = state === "loading" ? ` aria-busy="true"` : "";
  const invalid = state === "error" ? ` aria-invalid="true"` : "";
  const button =
    state === "loading" ? "Loading" : state === "pressed" ? "Pressed" : state === "error" ? "Retry" : "Continue";
  const value = state === "empty" ? "" : state === "long-text" ? LONG_TEXT : state === "error" ? "Bad value" : "Name";
  const checked = state === "pressed" || state === "default" ? " checked" : "";
  const range = state === "empty" || state === "loading" ? "0" : state === "pressed" ? "70" : state === "error" ? "10" : "40";
  let card = "<p>One item</p>";
  if (state === "empty") card = "<p>Nothing here yet</p>";
  if (state === "error") card = `<p role="alert">Check the value</p>`;
  if (state === "long-text") card = `<p>${esc(LONG_TEXT)}</p>`;
  return `<section data-shot="${state}">
  <h2>${esc(state)}</h2>
  <button type="button" data-control="button" aria-pressed="${pressed}"${busy}${disabled}>${button}</button>
  <label>Toggle <input type="checkbox" role="switch" data-control="toggle"${checked}${disabled}></label>
  <label>Level <input type="range" min="0" max="100" value="${range}" data-control="slider"${disabled}></label>
  <label>Name <input type="text" data-control="input" value="${esc(value)}"${invalid}${disabled}></label>
  <article class="card" data-control="card">${card}</article>
</section>`;
}

export function renderStylePlayground(option: StyleOption): string {
  const problems = styleOptionProblems(option);
  if (problems.length) throw new HttpError(400, `style option is incomplete: ${problems[0]}`);
  const css = `/* tokens */${tokenBlock(":root,html[data-theme=light]", option.light, option.fonts, option.radius, option.spacing)}${tokenBlock("html[data-theme=dark]", option.dark, option.fonts, option.radius, option.spacing)}/* end tokens */
html[data-state] [data-shot]{display:none}
html[data-state=all] [data-shot]{display:block}
html[data-state=default] [data-shot=default]{display:block}
html[data-state=pressed] [data-shot=pressed]{display:block}
html[data-state=disabled] [data-shot=disabled]{display:block}
html[data-state=loading] [data-shot=loading]{display:block}
html[data-state=error] [data-shot=error]{display:block}
html[data-state=empty] [data-shot=empty]{display:block}
html[data-state=long-text] [data-shot=long-text]{display:block}
body{margin:0;background:var(--hb-bg);color:var(--hb-text);font-family:var(--hb-font-body);padding:var(--hb-space)}
h1,h2{font-family:var(--hb-font-display);color:var(--hb-heading);margin:0 0 var(--hb-space)}
button,input,article{font-family:var(--hb-font-body);border-radius:var(--hb-radius);margin:0 0 var(--hb-space)}
button{background:var(--hb-primary);color:var(--hb-on-primary);border:1px solid var(--hb-border);padding:var(--hb-space)}
button[aria-pressed=true]{transform:translateY(1px)}
button:disabled{background:var(--hb-surface);color:var(--hb-muted)}
input{background:var(--hb-surface);color:var(--hb-text);border:1px solid var(--hb-border);padding:var(--hb-space)}
input[aria-invalid=true]{border-color:var(--hb-danger)}
article{background:var(--hb-surface);color:var(--hb-text);border:1px solid var(--hb-border);padding:var(--hb-space)}
article p{color:var(--hb-muted)}
[role=alert]{color:var(--hb-on-danger);background:var(--hb-danger)}
label{display:block;margin-bottom:var(--hb-space)}`;
  const shots = ["default", "pressed", "disabled", "loading", "error", "empty", "long-text"] as const;
  const body = shots.map((state) => controls(state)).join("\n");
  return `<!DOCTYPE html>
<html lang="en" data-theme="light" data-state="all" data-option="${esc(option.id)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(option.name)}</title>
<style>${css}</style>
</head>
<body>
<h1>${esc(option.name)}</h1>
<p>${esc(option.mood)}</p>
<button type="button" id="theme-toggle" data-control="theme">Theme</button>
${body}
<script>
const q = new URLSearchParams(location.search);
const theme = q.get("theme") === "dark" ? "dark" : "light";
const state = q.get("state") || "all";
document.documentElement.dataset.theme = theme;
document.documentElement.dataset.state = state;
document.getElementById("theme-toggle").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
});
</script>
</body>
</html>`;
}

/** Hex colors declared by an option. Used to prove the page does not invent colors. */
export function optionColorLiterals(option: StyleOption): string[] {
  const values = [...Object.values(option.light), ...Object.values(option.dark)];
  return values.map((value) => value.toLowerCase());
}
