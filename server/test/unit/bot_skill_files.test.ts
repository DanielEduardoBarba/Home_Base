/**
 * 1.26 (16) — per-bot skill files load into the bot's instructions (bounded,
 * symlink-safe); stored skill flags are only the enforced ones.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  _resetBotsStoreForTests,
  buildBotPromptContext,
  createBot,
  getBot,
  normalizeBotSkills,
  updateBot,
} from "../../src/bots";
import {
  MAX_SKILL_FILES,
  MAX_SKILL_FILE_CHARS,
  MAX_SKILL_TOTAL_CHARS,
  botSkillFilesPrompt,
  listBotSkillFiles,
} from "../../src/bot_skill_files";

describe("per-bot skill files", () => {
  beforeEach(() => _resetBotsStoreForTests());

  test("skills/<name>.md and skills/<name>/SKILL.md load with frontmatter; others ignored", () => {
    const ws = mkdtempSync(join(tmpdir(), "hb-skills-"));
    mkdirSync(join(ws, "skills", "deploy-check"), { recursive: true });
    writeFileSync(
      join(ws, "skills", "release-notes.md"),
      "---\nname: Release notes\ndescription: How we write release notes\n---\nKeep it humble. Use 'we'.\n",
    );
    writeFileSync(join(ws, "skills", "deploy-check", "SKILL.md"), "Run the smoke tests first.");
    writeFileSync(join(ws, "skills", "notes.txt"), "not a skill");
    writeFileSync(join(ws, "skills", ".hidden.md"), "hidden");
    const files = listBotSkillFiles(ws);
    expect(files.map((f) => f.path)).toEqual(["skills/deploy-check/SKILL.md", "skills/release-notes.md"]);
    expect(files[1]).toMatchObject({ name: "Release notes", description: "How we write release notes" });
    expect(files[1]!.body).toBe("Keep it humble. Use 'we'.");
    const prompt = botSkillFilesPrompt(ws);
    expect(prompt).toContain("--- skill: Release notes (skills/release-notes.md) — How we write release notes");
    expect(prompt).toContain("Run the smoke tests first.");
    expect(prompt).toContain("never grants permission");
    rmSync(ws, { recursive: true, force: true });
  });

  test("symlinks (file, folder, or skills/ itself) never load", () => {
    const ws = mkdtempSync(join(tmpdir(), "hb-skills-link-"));
    const outside = mkdtempSync(join(tmpdir(), "hb-skills-out-"));
    writeFileSync(join(outside, "secret.md"), "OUTSIDE CONTENT");
    mkdirSync(join(outside, "pack"));
    writeFileSync(join(outside, "pack", "SKILL.md"), "OUTSIDE PACK");
    mkdirSync(join(ws, "skills"));
    symlinkSync(join(outside, "secret.md"), join(ws, "skills", "link.md"));
    symlinkSync(join(outside, "pack"), join(ws, "skills", "pack"));
    expect(listBotSkillFiles(ws)).toEqual([]);
    rmSync(join(ws, "skills"), { recursive: true });
    symlinkSync(outside, join(ws, "skills"));
    expect(listBotSkillFiles(ws)).toEqual([]);
    expect(botSkillFilesPrompt(ws)).not.toContain("OUTSIDE");
    rmSync(ws, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  test("bounded: file count, per-file and total size", () => {
    const ws = mkdtempSync(join(tmpdir(), "hb-skills-big-"));
    mkdirSync(join(ws, "skills"));
    for (let i = 0; i < MAX_SKILL_FILES + 3; i++) {
      writeFileSync(join(ws, "skills", `s${String(i).padStart(2, "0")}.md`), "x".repeat(MAX_SKILL_FILE_CHARS + 50));
    }
    const files = listBotSkillFiles(ws);
    expect(files.length).toBeLessThanOrEqual(MAX_SKILL_FILES);
    expect(files.every((f) => f.body.length <= MAX_SKILL_FILE_CHARS)).toBe(true);
    expect(files.reduce((s, f) => s + f.body.length, 0)).toBeLessThanOrEqual(MAX_SKILL_TOTAL_CHARS);
    expect(files[0]!.truncated).toBe(true);
    rmSync(ws, { recursive: true, force: true });
  });

  test("a bot's skill files reach its run instructions; another bot's don't", async () => {
    const a = await createBot({ name: "SkillA" });
    const b = await createBot({ name: "SkillB" });
    mkdirSync(join(a.workspacePath, "skills"), { recursive: true });
    writeFileSync(join(a.workspacePath, "skills", "triage.md"), "Label bugs by severity.");
    expect(buildBotPromptContext(a.id)).toContain("Label bugs by severity.");
    expect(buildBotPromptContext(b.id)).not.toContain("Label bugs by severity.");
    expect(buildBotPromptContext(b.id)).toContain("=== YOUR SKILLS");
  });
});

describe("skill flags: only enforced ones are stored", () => {
  beforeEach(() => _resetBotsStoreForTests());

  test("git/notify are dropped; defaults browser on, vision off; partial patch keeps the rest", async () => {
    expect(normalizeBotSkills({ git: true, notify: true } as never)).toEqual({ browser: true, vision: false });
    const bot = await createBot({ name: "Flags", skills: { vision: true, git: false, notify: true } as never });
    expect(bot.skills).toEqual({ browser: true, vision: true });
    const u = updateBot(bot.id, { skills: { browser: false } });
    expect(u.skills).toEqual({ browser: false, vision: true });
    expect(Object.keys(getBot(bot.id)!.skills).sort()).toEqual(["browser", "vision"]);
  });

  test("browser off: the instructions don't advertise the shared browser", async () => {
    const bot = await createBot({ name: "NoBrowser", skills: { browser: false } });
    const ctx = buildBotPromptContext(bot.id);
    expect(ctx).not.toContain("=== SHARED BROWSER ===");
    expect(ctx).toContain("shared browser is turned off");
  });
});
