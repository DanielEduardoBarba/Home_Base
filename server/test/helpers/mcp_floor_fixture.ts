/** External-operator Floor fixtures driven through /mcp. */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "bun:test";
import { _resetBotsStoreForTests } from "../../src/bots";
import { ROOT, RUNTIME_DIR, deleteProject, upsertProjectFromInput } from "../../src/config";
import { _resetCursorJobsForTests } from "../../src/cursor_jobs";
import { _resetClaimsForTests } from "../../src/factory/claims";
import { _resetFloorsForTests } from "../../src/factory/floors";
import { _setFactoryInstanceForTests } from "../../src/factory/instance";
import { _resetLedgerForTests } from "../../src/factory/ledger";
import { createFactoryFloor } from "../../src/factory/lifecycle";
import { _resetOperatorForTests } from "../../src/factory/operator";
import { getProgress, _resetProgressForTests } from "../../src/factory/progress";
import { applySettingsPatch } from "../../src/factory/settings";
import { mintMcpToken, revokeMcpToken } from "../../src/mcp_server";
import { mcpCall } from "./mcp_debug_fixture";

export const dan = { type: "human" as const, id: "dan" };
export const STORE = join(RUNTIME_DIR, "factory_operator.json");
export type Token = { id: string; token: string };

const made: Array<{ dir: string; id: string }> = [];
const tokens: string[] = [];
let seq = 0;

export function mint(label: string): Token {
  const m = mintMcpToken(label);
  tokens.push(m.id);
  return { id: m.id, token: m.token };
}

export const mcp = (who: Token, name: string, args: Record<string, unknown>) => mcpCall(who.token, name, args);

export async function ok(who: Token, name: string, args: Record<string, unknown>) {
  const out = await mcp(who, name, args);
  expect(out.isError, `${out.text} ${String(args.logExcerpt ?? args.testResults ?? "")}`).toBe(false);
  return out.body;
}

export async function refused(who: Token, name: string, args: Record<string, unknown>, why: RegExp) {
  const out = await mcp(who, name, args);
  expect(out.isError, `${String(args.logExcerpt ?? "")} ${out.text.slice(0, 200)}`).toBe(true);
  expect(out.text).toMatch(why);
  return out.text;
}

export function project(prefix = "dbg") {
  const parent = ROOT.startsWith("/tmp/") ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(parent, "hb-dbg-"));
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...a], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(dir, "readme.txt"), "base\n");
  git("add", "readme.txt");
  git("commit", "-qm", "base");
  const sha = git("rev-parse", "HEAD");
  const projectId = `${prefix}${++seq}`;
  made.push({ dir, id: projectId });
  upsertProjectFromInput({ path: dir, id: projectId, name: "Debug" });
  return { projectId, sha, dir };
}

export function humanFloor() {
  const p = project();
  const floor = createFactoryFloor({ projectId: p.projectId, title: `F ${p.projectId}`, brief: "b", actor: dan, executionMode: "external" });
  applySettingsPatch(floor.id, { qaAttestedVerify: true }, { actor: dan });
  return { ...p, floorId: floor.id };
}

export async function operatorFloor(operator: Token) {
  const p = project();
  const created = await ok(operator, "homebase_factory_floor_create", {
    projectId: p.projectId, title: `O ${p.projectId}`, brief: "b", executionMode: "external",
  });
  const floorId = String(created.floor.id);
  applySettingsPatch(floorId, { qaAttestedVerify: true }, { actor: dan });
  return { ...p, floorId };
}

export const registerItem = (who: Token, floorId: string, id: string) =>
  ok(who, "homebase_factory_items_register", { floorId, items: [{ id, label: id, weight: 1 }] });

export const evidenceArgs = (floorId: string, itemId: string, commitSha: string, logExcerpt = "pass 1") => ({
  floorId, itemId, commitSha, testName: "boots.test.ts", logExcerpt, artifactLink: "https://example.test/item.log",
});

export const stageArgs = (floorId: string, repo: string, commitSha: string, testResults = "pass 1") => ({
  floorId, repo, branch: "main", commitSha, testResults,
});

export const itemStatus = (floorId: string, id: string) => getProgress(floorId).items.find((i) => i.id === id)?.status;

export const readStoreFile = () => JSON.parse(readFileSync(STORE, "utf8")) as { verifiers: Array<Record<string, any>> };

export function resetFloors() {
  _resetFloorsForTests();
  _resetLedgerForTests();
  _resetClaimsForTests();
  _resetProgressForTests();
  _resetOperatorForTests();
  _resetBotsStoreForTests();
  _resetCursorJobsForTests();
  _setFactoryInstanceForTests(false);
}

export function cleanupFloors() {
  for (const id of tokens.splice(0)) revokeMcpToken(id);
  for (const { dir, id } of made.splice(0)) {
    deleteProject(id);
    rmSync(dir, { recursive: true, force: true });
  }
}
