/**
 * Test-only link from a floor to a checkout. Production resolves the repo
 * from the floor's workspace project. There is no production test hook.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deleteProject, RUNTIME_DIR, upsertProject } from "../../src/config";
import { createFloor, getFloor, _replaceFloorRecord } from "../../src/factory/floors";
import { recordSignoff } from "../../src/factory/signoffs";
import { verifiedHumanFromSession } from "../../src/factory/session_actor";

export function floorProjectId(floorId: string): string {
  return `p${floorId.replace(/^fl_/, "")}`;
}

export function attachFloorRepo(floorId: string, repo: string | null): void {
  const floor = getFloor(floorId);
  if (!floor) throw new Error("missing floor");
  const id = floorProjectId(floorId);
  if (!repo) {
    try {
      deleteProject(id);
    } catch {
      /* projects file may be absent */
    }
    const current = getFloor(floorId);
    if (current) _replaceFloorRecord({ ...current, workspaceProjectId: undefined });
    return;
  }
  upsertProject({ id, name: id, path: repo, ports: [], actions: [] });
  const current = getFloor(floorId);
  if (!current) throw new Error("missing floor");
  _replaceFloorRecord({ ...current, workspaceProjectId: id });
}

/** Stored CLEAN review the gate reads. Does not run a scan. */
export function storeCleanReview(floorId: string, sha: string): void {
  const path = join(RUNTIME_DIR, "factory", "code_quality", `${floorId}.json`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const row = {
    head: sha,
    text: JSON.stringify({ verdict: "CLEAN", findings: [] }),
    diff: "",
    model: "test",
    blockedReason: null,
    findings: [],
    tools: [],
  };
  writeFileSync(path, JSON.stringify({ latest: sha, reviews: { [sha]: row } }), { mode: 0o600 });
}

/** Sign the exact sha on a floor whose workspace project is this checkout. */
export function signCleanCommit(repo: string, sha: string, projectId?: string, branch?: string): string {
  const floor = createFloor({
    name: "Exact sha",
    idea: "sign the commit being promoted",
    createdBy: { type: "human", id: "owner" },
    isDevcon1: false,
    ...(projectId ? { workspaceProjectId: projectId } : {}),
  });
  if (projectId) {
    upsertProject({ id: projectId, name: projectId, path: repo, ports: [], actions: [] });
  } else {
    attachFloorRepo(floor.id, repo);
  }
  storeCleanReview(floor.id, sha);
  recordSignoff({
    floorId: floor.id,
    role: "qa",
    stage: "release",
    actor: verifiedHumanFromSession({ sub: "owner" }),
    evidence: [{ type: "report", kind: "qa_report", ref: "reports/qa.txt" }],
    ...(branch ? { branch } : { commit: sha }),
  });
  return floor.id;
}
