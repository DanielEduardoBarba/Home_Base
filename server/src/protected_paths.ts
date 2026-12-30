/**
 * Trees ownership repair, git writes, and new project registration must not touch.
 * Home Base's data root is often registered as a project; chowning it to the
 * seat user exposes jwt_secret and undoes the self-deploy seal.
 */
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONFIG_DIR, ROOT, RUNTIME_DIR, SECURITY_DIR } from "./config";
import { MCP_DEBUG_ACCESS_ROOT_DIR } from "./mcp_debug_guard";

function realOrResolve(path: string): string {
  const abs = resolve(String(path || "").trim() || ".");
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function gateDir(): string {
  const override = (process.env.HOMEBASE_SELF_DEPLOY_DIR || "").trim();
  if (process.env.HOMEBASE_SELF_DEPLOY_TEST === "1" && override) return resolve(override);
  return "/var/lib/homebased-self-deploy";
}

/** Data roots. The source checkout is not one of these just because it is ROOT in dev. */
function dataRoots(): string[] {
  const roots = ["/var/lib/homebased", "/var/lib/homebase"];
  const rootReal = realOrResolve(ROOT);
  // Production data root. The dev checkout is ROOT too, but it contains build.sh
  // and must stay repairable as the homebase project.
  if (rootReal === realOrResolve("/var/lib/homebased") || rootReal === "/var/lib/homebased") {
    roots.push(ROOT);
  }
  // Tests that simulate the production data root set this explicitly.
  if ((process.env.HOMEBASE_OWNERSHIP_PROTECT_ROOT || "").trim() === "1") {
    roots.push(ROOT);
    const home = (process.env.HOMEBASE_HOME || "").trim();
    if (home) roots.push(resolve(home));
  }
  return roots;
}

/** Lexical and real paths that must stay outside ownership repair. */
export function protectedOwnershipRoots(): string[] {
  const raw = [
    ...dataRoots(),
    RUNTIME_DIR,
    SECURITY_DIR,
    CONFIG_DIR,
    gateDir(),
    process.env.HOMEBASE_EXPO_TEST === "1" && (process.env.HOMEBASE_EXPO_DIR || "").trim()
      ? resolve(process.env.HOMEBASE_EXPO_DIR!.trim())
      : "/var/lib/homebased-expo",
    MCP_DEBUG_ACCESS_ROOT_DIR,
    resolve(RUNTIME_DIR, "self-deploy"),
    "/usr/share/homebased",
    "/etc",
    "/usr/bin/homebase",
  ];
  const out = new Set<string>();
  for (const p of raw) {
    if (!p) continue;
    out.add(resolve(p));
    out.add(realOrResolve(p));
  }
  return [...out];
}

/**
 * True when `projectPath` equals, sits inside, or contains a protected tree.
 * Comparisons use real paths when the path exists.
 */
export function pathOverlapsProtectedTree(projectPath: string): boolean {
  const proj = realOrResolve(projectPath);
  if (!proj || proj === "/") return true;
  for (const prot of protectedOwnershipRoots()) {
    if (!prot || prot === "/") continue;
    if (proj === prot) return true;
    if (proj.startsWith(prot + "/")) return true;
    if (prot.startsWith(proj + "/")) return true;
  }
  return false;
}
