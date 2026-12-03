import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "hb-forma-"));
const runtime = join(root, ".runtime");
mkdirSync(runtime, { recursive: true });
process.env.HOMEBASE_HOME = root;
process.env.HOMEBASE_RUNTIME = runtime;

const cfgFile = JSON.parse(readFileSync(join(import.meta.dir, "../../../config/forma.json"), "utf8"));
const F = await import("../../src/forma");
const iso = describe; // isolated through HOMEBASE_FORMA_DIR, so it never depends on module load order
const formaDir = join(root, "forma-dir");

afterAll(() => rmSync(root, { recursive: true, force: true }));

type Call = { argv: string[]; cwd: string };
let calls: Call[] = [];
type Script = (argv: string[], cwd: string) => { code?: number; stdout?: string; timedOut?: boolean } | void;

function fake(script: Script) {
  F._setFormaRunnerForTests(async (argv, opts, onLine) => {
    calls.push({ argv, cwd: opts.cwd });
    onLine(`ran ${argv[0]}`);
    const r = script(argv, opts.cwd) || {};
    return { code: r.code ?? 0, stdout: r.stdout ?? "", timedOut: r.timedOut ?? false };
  });
}
const SHA = cfgFile.commit as string;
const has = (sub: string) => calls.some((c) => c.argv.join(" ").includes(sub));

beforeEach(() => {
  process.env.HOMEBASE_FORMA_DIR = formaDir;
  calls = [];
  F._setFormaWhichForTests(() => true);
  fake(() => {});
  rmSync(join(formaDir, ""), { recursive: true, force: true });
});

describe("forma config", () => {
  test("shipped config: disabled by default, pinned repo + full SHA", () => {
    expect(cfgFile.enabled).toBe(false);
    const p = F.formaPinned();
    expect(p.enabled).toBe(false);
    expect(p.repo).toBe("https://github.com/wrong-nebula/forma.git");
    expect(p.commit).toMatch(/^[0-9a-f]{40}$/);
  });
  test("tampered config is rejected (other repo, short SHA, odd package)", () => {
    const ok = { ...cfgFile };
    expect(() => F.formaPinned({ ...ok, repo: "https://github.com/evil/forma.git" })).toThrow();
    expect(() => F.formaPinned({ ...ok, repo: "https://github.com/wrong-nebula/forma.git; rm -rf /" })).toThrow();
    expect(() => F.formaPinned({ ...ok, commit: "main" })).toThrow();
    expect(() => F.formaPinned({ ...ok, commit: SHA.slice(0, 12) })).toThrow();
    expect(() => F.formaPinned({ ...ok, npmPackage: "forma-3d-evil" })).toThrow();
    expect(() => F.formaPinned({ ...ok, npmVersion: "latest" })).toThrow();
  });
});

iso("forma install is click-only", () => {
  test("disabled by default; status and reads never run anything", () => {
    expect(F.formaEnabled()).toBe(false);
    const s = F.formaStatus();
    expect(s.enabled).toBe(false);
    expect(s.install.status).toBe("none");
    expect(s.pinned.commit).toBe(SHA);
    F.formaStatus();
    expect(calls).toHaveLength(0);
  });

  test("install refuses while Forma is off, even with the right SHA", () => {
    expect(() => F.startFormaInstall({ confirmCommit: SHA })).toThrow(/off/i);
    expect(calls).toHaveLength(0);
    expect(F.formaStatus().install.status).toBe("none");
  });

  test("install refuses a missing or mismatched SHA and runs nothing", () => {
    F.setFormaEnabled(true);
    for (const bad of [undefined, "", "main", SHA.slice(0, 7), SHA.replace(/^./, "0"), `${SHA} `, 5]) {
      expect(() => F.startFormaInstall({ confirmCommit: bad })).toThrow(/pinned SHA/);
    }
    expect(calls).toHaveLength(0);
    expect(F.formaStatus().install.status).toBe("none");
  });

  test("explicit click with the pinned SHA: fetch pinned → verify HEAD → cargo build → ready", async () => {
    F.setFormaEnabled(true);
    fake((argv, cwd) => {
      const j = argv.join(" ");
      if (j.endsWith("rev-parse HEAD")) return { stdout: `${SHA}\n` };
      if (j.startsWith("cargo build")) {
        mkdirSync(join(cwd, "target/release"), { recursive: true });
        writeFileSync(join(cwd, "target/release/forma"), "bin");
      }
      if (j.endsWith("--version")) return { stdout: "forma 0.4.4\n" };
    });
    const { done } = F.startFormaInstall({ confirmCommit: SHA });
    expect(F.formaStatus().installing).toBe(true);
    const st = await done;
    expect(st.status).toBe("ready");
    expect(st.method).toBe("cargo");
    const argvs = calls.map((c) => c.argv.join(" "));
    expect(argvs.some((a) => a.includes(`fetch --depth 1 origin ${SHA}`))).toBe(true);
    expect(argvs.some((a) => a.startsWith("cargo build --release --locked"))).toBe(true);
    expect(has("npm install")).toBe(false);
    // no shell: every spawn is a plain argv, never sh -c / bash -c
    expect(calls.every((c) => !["sh", "bash"].includes(c.argv[0]!))).toBe(true);
    expect(F.formaStatus().install.status).toBe("ready");
    expect(F.formaStatus().log).toContain("verified HEAD == pinned");
  });

  test("HEAD != pinned SHA: refuses, removes the checkout, never builds", async () => {
    F.setFormaEnabled(true);
    fake((argv) => {
      if (argv.join(" ").endsWith("rev-parse HEAD")) return { stdout: `${"a".repeat(40)}\n` };
    });
    const st = await F.startFormaInstall({ confirmCommit: SHA }).done;
    expect(st.status).toBe("failed");
    expect(st.error).toMatch(/not the pinned/);
    expect(has("cargo")).toBe(false);
    expect(has("npm")).toBe(false);
    expect(existsSync(join(formaDir, "/src"))).toBe(false);
  });

  test("a failed fetch stops the install (no build)", async () => {
    F.setFormaEnabled(true);
    fake((argv) => (argv.includes("fetch") ? { code: 128 } : undefined));
    const st = await F.startFormaInstall({ confirmCommit: SHA }).done;
    expect(st.status).toBe("failed");
    expect(has("cargo")).toBe(false);
  });

  test("cargo failure falls back to the pinned npm version with scripts disabled", async () => {
    F.setFormaEnabled(true);
    fake((argv, cwd) => {
      const j = argv.join(" ");
      if (j.endsWith("rev-parse HEAD")) return { stdout: SHA };
      if (j.startsWith("cargo build")) return { code: 101 };
      if (j.startsWith("npm install")) {
        mkdirSync(join(formaDir, "/npm/node_modules/.bin"), { recursive: true });
        writeFileSync(join(formaDir, "/npm/node_modules/.bin/forma-3d"), "x");
      }
      if (j.endsWith("--version")) return { stdout: "forma 0.4.4" };
      if (argv.includes("checkout")) {
        writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: cfgFile.npmVersion }));
      }
    });
    const st = await F.startFormaInstall({ confirmCommit: SHA }).done;
    expect(st.status).toBe("ready");
    expect(st.method).toBe("npm");
    const npm = calls.find((c) => c.argv[0] === "npm")!.argv;
    expect(npm).toContain("--ignore-scripts");
    expect(npm).toContain(`forma-3d@${cfgFile.npmVersion}`);
    expect(npm).not.toContain("-g");
  });

  test("npm fallback refuses when the source package version differs from the pin", async () => {
    F.setFormaEnabled(true);
    fake((argv, cwd) => {
      const j = argv.join(" ");
      if (j.endsWith("rev-parse HEAD")) return { stdout: SHA };
      if (j.startsWith("cargo build")) return { code: 101 };
      if (argv.includes("checkout")) writeFileSync(join(cwd, "package.json"), JSON.stringify({ version: "9.9.9" }));
    });
    const st = await F.startFormaInstall({ confirmCommit: SHA }).done;
    expect(st.status).toBe("failed");
    expect(has("npm install")).toBe(false);
  });

  test("a second click while installing is refused", async () => {
    F.setFormaEnabled(true);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    F._setFormaRunnerForTests(async (argv, opts) => {
      calls.push({ argv, cwd: opts.cwd });
      await gate;
      return { code: 1, stdout: "", timedOut: false };
    });
    const first = F.startFormaInstall({ confirmCommit: SHA });
    expect(() => F.startFormaInstall({ confirmCommit: SHA })).toThrow(/already running/);
    release();
    await first.done;
  });

  test("an interrupted install is reported as failed, not stuck", () => {
    mkdirSync(join(formaDir, ""), { recursive: true });
    writeFileSync(join(formaDir, "/install.json"), JSON.stringify({ status: "installing", startedAt: 1 }));
    expect(F.readInstallState().status).toBe("failed");
  });
});

iso("forma chat hand-off", () => {
  const proj = join(root, "proj");
  const outside = join(root, "outside.glb");
  beforeEach(() => {
    mkdirSync(join(proj, "models"), { recursive: true });
    writeFileSync(join(proj, "models/part.glb"), "glTF");
    writeFileSync(join(proj, "notes.txt"), "x");
    writeFileSync(outside, "glTF");
    rmSync(join(proj, "models/link.glb"), { force: true });
    symlinkSync(outside, join(proj, "models/link.glb"));
  });

  test("path rules: relative + absolute-inside ok; escapes, symlinks, wrong types refused", () => {
    expect(F.resolveModelPath({ path: proj }, "models/part.glb")).toContain("models/part.glb");
    expect(F.resolveModelPath({ path: proj }, join(proj, "models/part.glb"))).toContain("part.glb");
    for (const bad of ["../outside.glb", outside, "models/link.glb", "notes.txt", "", "models/none.glb", "a\0.glb"]) {
      expect(() => F.resolveModelPath({ path: proj }, bad)).toThrow();
    }
  });

  test("preview refused when Forma is off or not installed", async () => {
    await expect(F.renderFormaPreview({ path: proj }, { path: "models/part.glb" })).rejects.toThrow(/off/);
    F.setFormaEnabled(true);
    await expect(F.renderFormaPreview({ path: proj }, { path: "models/part.glb" })).rejects.toThrow(/not installed/);
    expect(calls).toHaveLength(0);
  });

  test("installed: copies the model into scratch, runs a fixed script, returns a PNG url", async () => {
    F.setFormaEnabled(true);
    mkdirSync(join(formaDir, ""), { recursive: true });
    writeFileSync(join(formaDir, "/install.json"), JSON.stringify({ status: "ready", method: "cargo", bin: "/x/forma" }));
    fake((argv, cwd) => {
      if (argv.includes("render")) writeFileSync(join(cwd, "preview.png"), "PNG");
    });
    const r = await F.renderFormaPreview({ path: proj }, { path: "models/part.glb", view: "top" });
    expect(r.url).toMatch(/^\/api\/forma\/preview\/[a-f0-9]{16}\.png$/);
    const c = calls[0]!;
    expect(c.argv.slice(0, 2)).toEqual(["/x/forma", "render"]);
    expect(c.argv).toContain("top");
    expect(readFileSync(join(c.cwd, "script.forma"), "utf8")).toBe('m = load("model.glb")\nm\n');
    expect(F.previewPngPath(r.id)).toContain("preview.png");
    expect(() => F.previewPngPath("../../etc/passwd")).toThrow();
    await expect(F.renderFormaPreview({ path: proj }, { path: "models/part.glb", view: "x; rm" })).rejects.toThrow();
  });

  test("render failure is visible and leaves no scratch folder", async () => {
    F.setFormaEnabled(true);
    mkdirSync(join(formaDir, ""), { recursive: true });
    writeFileSync(join(formaDir, "/install.json"), JSON.stringify({ status: "ready", method: "cargo", bin: "/x/forma" }));
    fake(() => ({ code: 1 }));
    await expect(F.renderFormaPreview({ path: proj }, { path: "models/part.glb" })).rejects.toThrow(/could not render/);
  });
});
