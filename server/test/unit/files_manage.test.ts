/**
 * Work → Files manage actions: create / rename / delete / upload / download,
 * as file helpers and through the real HTTP routes, on temp dirs.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Project } from "../../src/config";
import {
  attachmentDisposition,
  createEntry,
  deleteEntry,
  readFile,
  renameEntry,
  resolveDownload,
  uploadFile,
  validEntryName,
} from "../../src/files";

const temps: string[] = [];
afterAll(() => {
  for (const t of temps) rmSync(t, { recursive: true, force: true });
});

function tempProject(id = "qa-files"): { root: string; project: Project } {
  const outer = mkdtempSync(join(tmpdir(), "hb-fmanage-"));
  temps.push(outer);
  const root = join(outer, "repo");
  mkdirSync(root);
  return {
    root,
    project: { id, name: id, path: root, ports: [], actions: [], stateDir: join(root, ".state") },
  };
}

describe("file helpers", () => {
  test("validEntryName rejects separators and dot names", () => {
    expect(validEntryName(" ok.txt ")).toBe("ok.txt");
    for (const bad of ["", ".", "..", "a/b", "a\\b", "a\0b"]) {
      expect(() => validEntryName(bad)).toThrow("Invalid name");
    }
  });

  test("createEntry makes files and folders, refuses existing", () => {
    const { root, project } = tempProject();
    createEntry(project, join(root, "notes.md"), "file");
    createEntry(project, join(root, "src"), "dir");
    expect(readFileSync(join(root, "notes.md"), "utf8")).toBe("");
    expect(existsSync(join(root, "src"))).toBe(true);
    expect(() => createEntry(project, join(root, "src"), "file")).toThrow("exists");
    expect(() => createEntry(project, join(root, "missing", "x"), "file")).toThrow("not_found");
  });

  test("createEntry keeps relative paths inside the project", () => {
    const { project } = tempProject();
    expect(() => createEntry(project, "../escape.txt", "file")).toThrow("escapes");
    expect(createEntry(project, "inside.txt", "file").path).toBe("inside.txt");
  });

  test("renameEntry moves, refuses clobber and self-nesting", () => {
    const { root, project } = tempProject();
    writeFileSync(join(root, "a.txt"), "A");
    writeFileSync(join(root, "b.txt"), "B");
    mkdirSync(join(root, "dir"));
    expect(() => renameEntry(project, join(root, "a.txt"), join(root, "b.txt"))).toThrow("exists");
    expect(() => renameEntry(project, join(root, "dir"), join(root, "dir", "sub"))).toThrow(
      "inside itself",
    );
    const out = renameEntry(project, join(root, "a.txt"), join(root, "c.txt"));
    expect(out.path).toBe(join(root, "c.txt"));
    expect(readFileSync(join(root, "c.txt"), "utf8")).toBe("A");
    expect(existsSync(join(root, "a.txt"))).toBe(false);
  });

  test("deleteEntry needs recursive for non-empty folders", () => {
    const { root, project } = tempProject();
    mkdirSync(join(root, "full"));
    writeFileSync(join(root, "full", "x"), "x");
    writeFileSync(join(root, "f.txt"), "f");
    expect(() => deleteEntry(project, join(root, "full"))).toThrow("not_empty");
    deleteEntry(project, join(root, "full"), { recursive: true });
    deleteEntry(project, join(root, "f.txt"));
    expect(existsSync(join(root, "full"))).toBe(false);
    expect(existsSync(join(root, "f.txt"))).toBe(false);
    expect(() => deleteEntry(project, join(root, "f.txt"))).toThrow("not_found");
  });

  test("deleteEntry / renameEntry refuse protected paths", () => {
    const { root, project } = tempProject();
    expect(() => deleteEntry(project, root, { recursive: true })).toThrow("project root");
    expect(() => deleteEntry(project, dirname(root), { recursive: true })).toThrow("project root");
    expect(() => deleteEntry(project, "/", { recursive: true })).toThrow("protected");
    expect(() => deleteEntry(project, "/tmp", { recursive: true })).toThrow("protected");
    expect(() => renameEntry(project, root, `${root}-moved`)).toThrow("project root");
    expect(existsSync(root)).toBe(true);
    writeFileSync(join(root, "keep.txt"), "k");
    expect(() => renameEntry(project, join(root, "keep.txt"), "/hb-moved-to-root.txt")).toThrow(
      "protected",
    );
    expect(existsSync(join(root, "keep.txt"))).toBe(true);
  });

  test("renameEntry handles dangling symlinks and names the missing side", () => {
    const { root, project } = tempProject();
    symlinkSync(join(root, "gone"), join(root, "link"));
    renameEntry(project, join(root, "link"), join(root, "link2"));
    expect(lstatSync(join(root, "link2")).isSymbolicLink()).toBe(true);
    expect(() => renameEntry(project, join(root, "nope"), join(root, "x"))).toThrow("not_found");
    writeFileSync(join(root, "a.txt"), "A");
    expect(() => renameEntry(project, join(root, "a.txt"), join(root, "missing", "a.txt"))).toThrow(
      "Destination folder not found",
    );
  });

  test("uploadFile writes bytes, refuses overwrite unless asked", () => {
    const { root, project } = tempProject();
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const first = uploadFile(project, root, "blob.bin", bytes);
    expect(first.replaced).toBe(false);
    expect([...readFileSync(join(root, "blob.bin"))]).toEqual([0, 1, 2, 255]);
    expect(() => uploadFile(project, root, "blob.bin", bytes)).toThrow("exists");
    const again = uploadFile(project, root, "blob.bin", new Uint8Array([9]), { overwrite: true });
    expect(again.replaced).toBe(true);
    expect([...readFileSync(join(root, "blob.bin"))]).toEqual([9]);
    expect(() => uploadFile(project, root, "../x", bytes)).toThrow("Invalid name");
    expect(uploadFile(project, "", "rel.bin", bytes).path).toBe("rel.bin");
  });

  test("resolveDownload distinguishes files and folders", () => {
    const { root, project } = tempProject();
    writeFileSync(join(root, "r.md"), "hello");
    expect(resolveDownload(project, join(root, "r.md"))).toMatchObject({ type: "file", size: 5 });
    expect(resolveDownload(project, root)).toMatchObject({ type: "dir", name: "repo" });
    expect(() => resolveDownload(project, join(root, "nope"))).toThrow("not_found");
  });

  test("readFile refuses binary content (NUL bytes or invalid UTF-8)", () => {
    const { root, project } = tempProject();
    writeFileSync(join(root, "nul.bin"), new Uint8Array([0, 9, 0]));
    writeFileSync(join(root, "latin1.txt"), new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
    writeFileSync(join(root, "ok.md"), "héllo\tworld\n");
    expect(() => readFile(project, join(root, "nul.bin"))).toThrow("Binary file");
    expect(() => readFile(project, join(root, "latin1.txt"))).toThrow("Binary file");
    expect(readFile(project, join(root, "ok.md")).content).toBe("héllo\tworld\n");
  });

  test("attachmentDisposition keeps an ASCII fallback and UTF-8 name", () => {
    const d = attachmentDisposition('ré"sumé.pdf');
    expect(d).toContain('filename="r__sum_.pdf"');
    expect(d).toContain("filename*=UTF-8''r%C3%A9%22sum%C3%A9.pdf");
  });
});

describe("files HTTP routes", () => {
  async function setup() {
    const { app } = await import("../../src/app");
    const { bootstrapPassword, issueJwt, passwordIsSet } = await import("../../src/auth");
    const { upsertProject } = await import("../../src/config");
    if (!passwordIsSet()) bootstrapPassword("Files-manage-test-1!");
    const issued = await issueJwt({ kind: "session" });
    const { root } = tempProject();
    const id = `qa-files-http-${Date.now()}`;
    upsertProject({ id, name: id, path: root, ports: [], actions: [] });
    const auth = { authorization: `Bearer ${issued.token}` };
    const base = `http://127.0.0.1/api/projects/${id}/fs`;
    const post = (route: string, body: unknown) =>
      app.request(`${base}/${route}`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    return { app, root, auth, base, post };
  }

  test("create, upload, rename, download, delete round-trip", async () => {
    const { app, root, auth, base, post } = await setup();

    expect((await post("create", { path: join(root, "docs"), type: "dir" })).status).toBe(200);
    expect((await post("create", { path: join(root, "docs"), type: "dir" })).status).toBe(409);

    const up = await app.request(
      `${base}/upload?dir=${encodeURIComponent(join(root, "docs"))}&name=pic.png`,
      { method: "PUT", headers: { ...auth, "content-type": "application/octet-stream" }, body: new Uint8Array([137, 80, 78, 71]) },
    );
    expect(up.status).toBe(200);
    const dup = await app.request(
      `${base}/upload?dir=${encodeURIComponent(join(root, "docs"))}&name=pic.png`,
      { method: "PUT", headers: { ...auth, "content-type": "application/octet-stream" }, body: new Uint8Array([1]) },
    );
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { detail: { code: string } }).detail.code).toBe("exists");

    const ren = await post("rename", {
      from: join(root, "docs", "pic.png"),
      to: join(root, "docs", "logo.png"),
    });
    expect(ren.status).toBe(200);
    const stale = await post("rename", {
      from: join(root, "docs", "pic.png"),
      to: join(root, "docs", "other.png"),
    });
    expect(stale.status).toBe(404);
    expect(JSON.stringify(await stale.json())).toContain("pic.png");

    const dl = await app.request(
      `${base}/download?path=${encodeURIComponent(join(root, "docs", "logo.png"))}`,
      { headers: auth },
    );
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toContain('filename="logo.png"');
    expect([...new Uint8Array(await dl.arrayBuffer())]).toEqual([137, 80, 78, 71]);

    const tar = await app.request(
      `${base}/download?path=${encodeURIComponent(join(root, "docs"))}`,
      { headers: auth },
    );
    expect(tar.status).toBe(200);
    expect(tar.headers.get("content-disposition")).toContain("docs.tar.gz");
    const archive = join(dirname(root), "docs.tar.gz");
    writeFileSync(archive, new Uint8Array(await tar.arrayBuffer()));
    const listing = spawnSync("tar", ["-tzf", archive], { encoding: "utf8" });
    expect(listing.stdout).toContain("./docs/logo.png");

    expect((await post("delete", { path: join(root, "docs") })).status).toBe(409);
    expect((await post("delete", { path: join(root, "docs"), recursive: true })).status).toBe(200);
    expect(existsSync(join(root, "docs"))).toBe(false);
    expect((await post("delete", { path: root, recursive: true })).status).toBe(403);
    expect(existsSync(root)).toBe(true);
  });

  test("routes require a session", async () => {
    const { app, base, root } = await setup();
    const res = await app.request(`${base}/delete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: join(root, "x") }),
    });
    expect(res.status).toBeGreaterThanOrEqual(401);
    const dl = await app.request(`${base}/download?path=${encodeURIComponent(root)}`);
    expect(dl.status).toBeGreaterThanOrEqual(401);
  });
});
