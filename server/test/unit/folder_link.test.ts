/**
 * Link-in-place folder browse/search/link — real HTTP app routes + MCP handlers
 * with real temp dirs on disk (no mocks of the code under test).
 *
 * Maps to QA's 7 folder-link checks (see describe names).
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  createHash,
  randomBytes,
} from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../../src/app";
import { bootstrapPassword, issueJwt, passwordIsSet } from "../../src/auth";
import { deleteProject, loadProjects, PROJECTS_PATH } from "../../src/config";
import {
  buildHomebaseTools,
  buildMcpTools,
  MCP_FEATURE_DEFAULTS,
} from "../../src/homebase_tools";
import { removeRegisteredProject } from "../../src/project_remove";

const seatHome = mkdtempSync(join(tmpdir(), "hb-flink-seat-"));
const allowRoot = mkdtempSync(join(seatHome, "allow-"));
const outsideRoot = mkdtempSync(join(tmpdir(), "hb-flink-out-"));
const mcpWs = join(seatHome, "MCP_WORKSPACES");
const appProjects = join(seatHome, "APP_PROJECTS");
mkdirSync(mcpWs, { recursive: true });
mkdirSync(appProjects, { recursive: true });
writeFileSync(join(mcpWs, ".keep"), "workspace-sentinel\n");

const prevFolderRoots = process.env.HOMEBASE_FOLDER_LINK_ROOTS;
const prevSeatHome = process.env.HOMEBASE_SEAT_HOME;
process.env.HOMEBASE_FOLDER_LINK_ROOTS = `${allowRoot}:${appProjects}`;
process.env.HOMEBASE_SEAT_HOME = seatHome;

const markerName = `probe-${randomBytes(4).toString("hex")}.txt`;
const markerBody = `link-in-place-${randomBytes(8).toString("hex")}\n`;
const secretPayload = `SECRET-CONTENTS-${randomBytes(8).toString("hex")}\n`;

function fingerprint(file: string): string {
  const buf = readFileSync(file);
  return createHash("sha256").update(buf).digest("hex") + `:${buf.length}`;
}

function treeSnapshot(dir: string): {
  names: string[];
  files: Record<string, { fp: string; mtimeMs: number; mode: number }>;
} {
  const names = readdirSync(dir).sort();
  const files: Record<string, { fp: string; mtimeMs: number; mode: number }> = {};
  for (const name of names) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isFile()) {
      files[name] = { fp: fingerprint(p), mtimeMs: st.mtimeMs, mode: st.mode };
    }
  }
  return { names, files };
}

function mkdirp(path: string): void {
  mkdirSync(path, { recursive: true });
}

function gitStatusPorcelain(cwd: string): string {
  const r = spawnSync("git", ["status", "--porcelain"], {
    cwd,
    encoding: "utf8",
  });
  return String(r.stdout || "");
}

const appDir = join(allowRoot, "my-cool-app");
mkdirp(appDir);
const markerPath = join(appDir, markerName);
writeFileSync(markerPath, markerBody);
writeFileSync(join(appDir, "secret-payload.bin"), secretPayload);
spawnSync("git", ["init"], { cwd: appDir, encoding: "utf8" });
spawnSync("git", ["config", "user.email", "folder-link@test.local"], {
  cwd: appDir,
  encoding: "utf8",
});
spawnSync("git", ["config", "user.name", "Folder Link Test"], {
  cwd: appDir,
  encoding: "utf8",
});
spawnSync("git", ["add", "."], { cwd: appDir, encoding: "utf8" });
spawnSync("git", ["commit", "-m", "seed"], { cwd: appDir, encoding: "utf8" });
const beforeTree = treeSnapshot(appDir);
const beforeGit = gitStatusPorcelain(appDir);
const beforeFp = fingerprint(markerPath);

const secretDir = join(allowRoot, ".ssh");
mkdirp(secretDir);
writeFileSync(join(secretDir, "id_test"), "not-a-real-key\n");

const nested = join(allowRoot, "games", "demo-game");
mkdirp(nested);

const plainFile = join(allowRoot, "not-a-dir.txt");
writeFileSync(plainFile, "plain\n");

const missingPath = join(allowRoot, "does-not-exist-xyz");

const homeBaseDenied = join(appProjects, "Home_Base");
mkdirp(homeBaseDenied);
writeFileSync(join(homeBaseDenied, "keep.txt"), "leave-me\n");

const forma = join(allowRoot, "hb-forma-merged");
mkdirp(forma);

const escapeTarget = join(outsideRoot, "escaped");
mkdirp(escapeTarget);
const escapeLink = join(allowRoot, "escape-link");
symlinkSync(escapeTarget, escapeLink);

const aliasLink = join(allowRoot, "alias-to-app");
symlinkSync(appDir, aliasLink);

afterAll(() => {
  if (prevFolderRoots === undefined) delete process.env.HOMEBASE_FOLDER_LINK_ROOTS;
  else process.env.HOMEBASE_FOLDER_LINK_ROOTS = prevFolderRoots;
  if (prevSeatHome === undefined) delete process.env.HOMEBASE_SEAT_HOME;
  else process.env.HOMEBASE_SEAT_HOME = prevSeatHome;
  for (const p of [seatHome, outsideRoot]) {
    try {
      rmSync(p, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

async function session(): Promise<Record<string, string>> {
  if (!passwordIsSet()) bootstrapPassword("Folder-link-test-1!");
  const issued = await issueJwt({ kind: "session" });
  return {
    authorization: `Bearer ${issued.token}`,
    "content-type": "application/json",
  };
}

function projectIds(): string[] {
  return [...loadProjects().keys()].sort();
}

function mcpWorkspaceCount(): number {
  return readdirSync(mcpWs).length;
}

describe("QA1 link temp folder with git: files/mtimes/git + lists", () => {
  test("link leaves files, mtimes, git status identical; appears in Work + MCP lists", async () => {
    const headers = await session();
    const wsBefore = mcpWorkspaceCount();
    const linkRes = await app.request("http://127.0.0.1/api/projects/link", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: appDir, name: "Cool App", id: "qa1-cool-app" }),
    });
    expect(linkRes.status).toBe(200);
    const linked = (await linkRes.json()) as {
      ok: boolean;
      project: { id: string; path: string; linked?: boolean; name: string };
    };
    expect(linked.ok).toBe(true);
    expect(linked.project.linked).toBe(true);
    expect(realpathSync(linked.project.path)).toBe(realpathSync(appDir));

    const afterTree = treeSnapshot(appDir);
    expect(afterTree.names).toEqual(beforeTree.names);
    expect(afterTree.files).toEqual(beforeTree.files);
    expect(fingerprint(markerPath)).toBe(beforeFp);
    expect(readFileSync(markerPath, "utf8")).toBe(markerBody);
    expect(gitStatusPorcelain(appDir)).toBe(beforeGit);

    const listRes = await app.request("http://127.0.0.1/api/projects", { headers });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      projects: { id: string; linked?: boolean }[];
    };
    expect(listBody.projects.some((p) => p.id === "qa1-cool-app" && p.linked)).toBe(
      true,
    );

    const mcpTools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, projects: true });
    const listProjects = mcpTools.homebase_list_projects;
    expect(listProjects).toBeDefined();
    const mcpListRaw = await listProjects!.execute({});
    const mcpList = JSON.parse(mcpListRaw) as {
      projects: { id: string; linked?: boolean }[];
    };
    expect(
      mcpList.projects.some((p) => p.id === "qa1-cool-app" && p.linked === true),
    ).toBe(true);
    expect(mcpWorkspaceCount()).toBe(wsBefore);

    deleteProject("qa1-cool-app");
  });
});

describe("QA2 unlink leaves folder exactly the same", () => {
  test("DELETE /api/projects unregisters only; tree/git unchanged", async () => {
    const headers = await session();
    const linkRes = await app.request("http://127.0.0.1/api/projects/link", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: appDir, name: "Cool App", id: "qa2-unlink" }),
    });
    expect(linkRes.status).toBe(200);
    const del = await app.request(
      `http://127.0.0.1/api/projects/${encodeURIComponent("qa2-unlink")}`,
      { method: "DELETE", headers },
    );
    expect(del.status).toBe(200);
    expect(loadProjects().has("qa2-unlink")).toBe(false);
    expect(treeSnapshot(appDir)).toEqual(beforeTree);
    expect(gitStatusPorcelain(appDir)).toBe(beforeGit);
    expect(fingerprint(markerPath)).toBe(beforeFp);
    expect(existsSync(join(appDir, ".homebase-mcp-workspace"))).toBe(false);
    expect(existsSync(join(appDir, ".homebase-mcp-removed"))).toBe(false);
  });
});

describe("QA3 refused paths leave project list unchanged", () => {
  test("missing, file, .., symlink escape, .ssh, Home_Base, forma, /etc, outside roots", async () => {
    const headers = await session();
    const before = projectIds();
    const { BUNDLE_ROOT } = await import("../../src/config");

    const cases: { path: string; via: "http" | "fn" }[] = [
      { path: missingPath, via: "http" },
      { path: plainFile, via: "http" },
      { path: `${allowRoot}/../../../../../../etc`, via: "http" },
      { path: escapeLink, via: "http" },
      { path: secretDir, via: "http" },
      { path: homeBaseDenied, via: "http" },
      { path: forma, via: "http" },
      { path: "/etc", via: "http" },
      { path: outsideRoot, via: "http" },
      { path: BUNDLE_ROOT, via: "fn" },
    ];

    for (const c of cases) {
      if (c.via === "http") {
        const res = await app.request("http://127.0.0.1/api/projects/link", {
          method: "POST",
          headers,
          body: JSON.stringify({ path: c.path }),
        });
        expect(res.status).toBeGreaterThanOrEqual(400);
      } else {
        const { linkFolderInPlace, FolderLinkError } = await import(
          "../../src/folder_link"
        );
        let threw: unknown;
        try {
          linkFolderInPlace({ path: c.path });
        } catch (e) {
          threw = e;
        }
        expect(threw).toBeInstanceOf(FolderLinkError);
      }
      expect(projectIds()).toEqual(before);
    }
  });
});

describe("QA4 duplicate link results in one entry", () => {
  test("second link and symlink alias both 409; one project remains", async () => {
    const headers = await session();
    const dupDir = join(allowRoot, "dup-target");
    mkdirp(dupDir);
    writeFileSync(join(dupDir, "x.txt"), "x\n");
    const dupAlias = join(allowRoot, "dup-alias");
    try {
      symlinkSync(dupDir, dupAlias);
    } catch {
      /* exists */
    }

    const dupId = `cool-app-dup-${randomBytes(3).toString("hex")}`;
    // Force-drop stale ids that may point at deleted temp trees (removeRegistered can fail).
    for (const id of [...loadProjects().keys()]) {
      if (id.startsWith("cool-app-dup") || id.startsWith("qa1-") || id.startsWith("qa2-")) {
        try {
          deleteProject(id);
        } catch {
          /* ignore */
        }
      }
    }
    const first = await app.request("http://127.0.0.1/api/projects/link", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: dupDir, name: "Dup App", id: dupId }),
    });
    if (first.status !== 200) {
      const body = await first.text();
      throw new Error(`link expected 200 got ${first.status}: ${body}`);
    }
    const wantReal = realpathSync(dupDir);
    const countSamePath = () =>
      [...loadProjects().values()].filter((p) => {
        try {
          return existsSync(p.path) && realpathSync(p.path) === wantReal;
        } catch {
          return false;
        }
      }).length;
    expect(countSamePath()).toBe(1);

    const dup = await app.request("http://127.0.0.1/api/projects/link", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: dupDir, name: "Again" }),
    });
    expect(dup.status).toBe(409);

    const alias = await app.request("http://127.0.0.1/api/projects/link", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: dupAlias, name: "Alias" }),
    });
    expect(alias.status).toBe(409);

    expect(countSamePath()).toBe(1);
    deleteProject(dupId);
  });
});

describe("QA5 workspace count unchanged", () => {
  // Regression guard: link must succeed (fails on pre-folder-link code via status≠200).
  // Names equality would also fail if link had mkdir'd under MCP_WORKSPACES.
  test("MCP_WORKSPACES entry count same before and after link/unlink", async () => {
    const headers = await session();
    const before = mcpWorkspaceCount();
    const beforeNames = readdirSync(mcpWs).sort();
    const linkRes = await app.request("http://127.0.0.1/api/projects/link", {
      method: "POST",
      headers,
      body: JSON.stringify({ path: nested, name: "Demo", id: "qa5-ws-count" }),
    });
    expect(linkRes.status).toBe(200);
    expect(mcpWorkspaceCount()).toBe(before);
    expect(readdirSync(mcpWs).sort()).toEqual(beforeNames);
    // Prove the names guard: a created workspace dir would break equality.
    const phantom = join(mcpWs, `phantom-ws-${randomBytes(3).toString("hex")}`);
    mkdirSync(phantom);
    expect(readdirSync(mcpWs).sort()).not.toEqual(beforeNames);
    rmSync(phantom, { recursive: true, force: true });
    expect(readdirSync(mcpWs).sort()).toEqual(beforeNames);
    const del = await app.request(
      `http://127.0.0.1/api/projects/${encodeURIComponent("qa5-ws-count")}`,
      { method: "DELETE", headers },
    );
    expect(del.status).toBe(200);
    expect(mcpWorkspaceCount()).toBe(before);
    expect(readdirSync(mcpWs).sort()).toEqual(beforeNames);
  });
});

describe("QA6 MCP auth + search scope (no file contents)", () => {
  test("both MCP tools reject without valid token; search stays in roots and omits contents", async () => {
    const noAuth = await app.request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "homebase_folder_search",
          arguments: { query: "cool" },
        },
      }),
    });
    expect(noAuth.status).toBeGreaterThanOrEqual(401);

    const noAuthLink = await app.request("http://127.0.0.1/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer hb_mcp_not_a_real_token",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "homebase_project_link_folder",
          arguments: { path: appDir },
        },
      }),
    });
    expect(noAuthLink.status).toBeGreaterThanOrEqual(401);

    const mcpTools = buildMcpTools({ ...MCP_FEATURE_DEFAULTS, projects: true });
    expect(mcpTools.homebase_folder_search).toBeDefined();
    expect(mcpTools.homebase_project_link_folder).toBeDefined();
    const all = buildHomebaseTools("", false, {}, "mcp");
    expect(all.homebase_folder_search).toBeDefined();
    expect(all.homebase_project_link_folder).toBeDefined();

    const searchRaw = await mcpTools.homebase_folder_search!.execute({
      query: "cool-app",
    });
    const searchText = String(searchRaw);
    expect(searchText).not.toContain(secretPayload.trim());
    expect(searchText).not.toContain(markerBody.trim());
    const search = JSON.parse(searchText) as {
      results?: { name: string; path: string }[];
      roots?: string[];
    };
    expect((search.results || []).some((r) => r.name === "my-cool-app")).toBe(
      true,
    );
    expect(
      (search.results || []).every((r) =>
        r.path.startsWith(realpathSync(allowRoot)),
      ),
    ).toBe(true);
    for (const r of search.results || []) {
      expect(Object.keys(r).sort()).toEqual(["name", "path"]);
    }

    const headers = await session();
    const httpSearch = await app.request(
      `http://127.0.0.1/api/fs/folder-search?q=${encodeURIComponent("cool-app")}`,
      { headers },
    );
    expect(httpSearch.status).toBe(200);
    const httpBody = await httpSearch.text();
    expect(httpBody).not.toContain(secretPayload.trim());
    expect(httpBody).not.toContain(markerBody.trim());

    const browse = await app.request(
      `http://127.0.0.1/api/fs/folder-browse?path=${encodeURIComponent(allowRoot)}`,
      { headers },
    );
    expect(browse.status).toBe(200);
    const browseBody = (await browse.json()) as { children: { name: string }[] };
    const names = browseBody.children.map((c) => c.name);
    expect(names).toContain("my-cool-app");
    expect(names).not.toContain(".ssh");
  });
});

describe("folder link module surface (must fail on pre-link builds)", () => {
  test("folder_link exports + browse route exist", async () => {
    const mod = await import("../../src/folder_link");
    expect(typeof mod.linkFolderInPlace).toBe("function");
    expect(typeof mod.searchFolders).toBe("function");
    expect(typeof mod.browseFolders).toBe("function");
    const headers = await session();
    const browse = await app.request("http://127.0.0.1/api/fs/folder-browse", {
      headers,
    });
    expect(browse.status).toBe(200);
    const body = (await browse.json()) as { roots?: string[] };
    expect(Array.isArray(body.roots)).toBe(true);
    expect((body.roots || []).length).toBeGreaterThan(0);
    expect(existsSync(PROJECTS_PATH)).toBe(true);
  });
});
