/**
 * Operator push always names both sides of the refspec.
 * The destination is the branch the caller passed (GUI state, MCP argument,
 * or the name the publish flow captured). It is not HEAD, packed-refs, or
 * branch.<name>.merge — a worker can rewrite those.
 * Protected names are decided from that destination alone.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RUNTIME_DIR } from "./config";
import { gitSpawnEnv } from "./git_env";

const BASE_PROTECTED = ["development", "development_grok", "main", "master"];

/** allowProtected never covers main or master. Only these two names. */
const FRESH_PUBLISH_BRANCHES = new Set(["development", "development_grok"]);

export function protectedPushBranches(): Set<string> {
  const out = new Set(BASE_PROTECTED);
  try {
    const raw = JSON.parse(readFileSync(join(RUNTIME_DIR, "cloud_agents.json"), "utf8")) as {
      settings?: { protectedExtras?: unknown };
    };
    const extras = raw.settings?.protectedExtras;
    if (Array.isArray(extras)) {
      for (const item of extras) {
        const name = String(item || "").trim().toLowerCase();
        if (name) out.add(name);
      }
    }
  } catch {
    /* settings file is optional */
  }
  return out;
}

export function explicitPushPlan(
  raw: string,
  opts: {
    allowProtected?: boolean;
    /** Web GUI human confirmed the warning — skip the protected-branch refuse. */
    confirmProtected?: boolean;
    /**
     * MCP may push development_grok. Never development, main, or master.
     * GUI callers do not set this.
     */
    allowMcpDevelopmentGrok?: boolean;
    remote?: string;
  } = {},
): { args: string[]; dest: string; refspec: string } | { error: string } {
  let branch = String(raw || "").trim();
  if (!branch) return { error: "push requires an explicit branch" };
  if (branch.toLowerCase() === "head" || branch === "@") {
    return { error: "push requires an explicit branch, not HEAD" };
  }
  if (branch.startsWith("refs/heads/")) branch = branch.slice("refs/heads/".length);
  else if (branch.toLowerCase().startsWith("heads/")) branch = branch.slice("heads/".length);
  if (
    !branch ||
    branch.toLowerCase() === "head" ||
    branch.includes(":") ||
    branch.startsWith("+") ||
    branch.startsWith("-") ||
    /\s/.test(branch) ||
    branch.includes("..")
  ) {
    return { error: "invalid push branch" };
  }
  const checked = spawnSync("git", ["check-ref-format", "--branch", branch], {
    encoding: "utf8",
    timeout: 5_000,
    env: gitSpawnEnv(),
  });
  if (checked.status !== 0) return { error: "invalid push branch" };
  const dest = branch;
  const destKey = dest.toLowerCase();
  if (protectedPushBranches().has(destKey) && !opts.confirmProtected) {
    // main and master stay refused even when the caller passes allowProtected.
    // confirmProtected is GUI-only (human already saw the warning).
    // MCP may push development_grok only. development, main, and master stay refused.
    const mcpGrok =
      opts.allowMcpDevelopmentGrok === true && destKey === "development_grok";
    if (!mcpGrok && !(opts.allowProtected && FRESH_PUBLISH_BRANCHES.has(destKey))) {
      return { error: `refusing to push protected branch ${dest}` };
    }
  }
  const remote = opts.remote || "origin";
  const refspec = `refs/heads/${dest}:refs/heads/${dest}`;
  return { args: ["push", "-u", remote, refspec], dest, refspec };
}
