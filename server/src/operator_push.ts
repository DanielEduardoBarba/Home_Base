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
import { HttpError } from "./auth";
import { RUNTIME_DIR } from "./config";
import { assertRepoCommitPromotable, classifyRepoBinding } from "./factory/code_quality_gate";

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
  opts: { allowProtected?: boolean; remote?: string } = {},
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
  });
  if (checked.status !== 0) return { error: "invalid push branch" };
  const dest = branch;
  const destKey = dest.toLowerCase();
  if (protectedPushBranches().has(destKey)) {
    // main and master stay refused even when the caller passes allowProtected.
    if (!(opts.allowProtected && FRESH_PUBLISH_BRANCHES.has(destKey))) {
      return { error: `refusing to push protected branch ${dest}` };
    }
  }
  const remote = opts.remote || "origin";
  const refspec = `refs/heads/${dest}:refs/heads/${dest}`;
  return { args: ["push", "-u", remote, refspec], dest, refspec };
}

/**
 * Floor-bound repos must push the signed CLEAN tip. A repo with no floor record
 * is not checked. The branch ref is read from the server path, never from HEAD.
 */
export function assertBranchTipPromotable(
  projectId: string,
  cwd: string,
  branch: string,
): { ok: true; sha: string } | { ok: false; error: string } {
  const binding = classifyRepoBinding(projectId, cwd);
  if (binding.kind === "unbound") return { ok: true, sha: "" };
  if (binding.kind === "unresolved") return { ok: false, error: binding.reason };
  const tip = spawnSync("git", ["-C", cwd, "rev-parse", "--verify", `refs/heads/${branch}`], {
    encoding: "utf8",
    timeout: 5_000,
  });
  const sha = String(tip.stdout || "").trim();
  if (tip.status !== 0 || !/^[0-9a-f]{40}$/.test(sha)) {
    return { ok: false, error: "explicit branch does not resolve" };
  }
  try {
    assertRepoCommitPromotable(projectId, cwd, sha);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof HttpError ? err.message : "no gated sign-off for this commit",
    };
  }
  return { ok: true, sha };
}
