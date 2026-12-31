/**
 * Loaded before every test file (bunfig.toml → [test] preload).
 *
 * src/config.ts resolves RUNTIME_DIR and PROJECTS_PATH once, on first import,
 * and static imports are hoisted above a test file's own `process.env.X = …`
 * lines. So a suite that "sets HOMEBASE_RUNTIME, then imports" can still end up
 * on the real checkout — and suites that upsert projects or reset stores then
 * write test fixtures into config/projects.json and .runtime/. `--deploy`
 * merges config/projects.json into production, so that must never happen.
 *
 * Point every unset path at a throwaway directory. A suite (or a developer)
 * that sets these before config is first imported still wins.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "hb-test-"));

if (!process.env.HOMEBASE_RUNTIME) process.env.HOMEBASE_RUNTIME = join(dir, ".runtime");
// Left missing on purpose: config seeds it the way a fresh install would.
if (!process.env.HOMEBASE_PROJECTS) process.env.HOMEBASE_PROJECTS = join(dir, "projects.json");
// Default is the seat user's real ~/BOT_WORKSPACES.
if (!process.env.HOMEBASE_BOT_WORKSPACES_ROOT) {
  process.env.HOMEBASE_BOT_WORKSPACES_ROOT = join(dir, "bot-workspaces");
}
// Never pop a real GNOME/libnotify bubble during bun test.
process.env.HOMEBASE_DESKTOP_NOTIFY_STUB = "1";

// H9-PATH: bot-run guards require `git` on PATH to be Home Base's trusted entry, as it is in the
// real worker env. Mirror that here (the dir lives in the throwaway folder).
if (!process.env.HB_TRUSTED_BIN_DIR) process.env.HB_TRUSTED_BIN_DIR = join(dir, "trusted-bin");
{
  const { hardenProcessEnvForSdk } = await import("../src/bot_hook_gitroot");
  hardenProcessEnvForSdk();
}

process.on("exit", () => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});
