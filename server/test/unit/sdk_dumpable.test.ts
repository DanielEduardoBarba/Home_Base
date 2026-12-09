/**
 * The SDK worker marks itself non-dumpable before it accepts a key frame.
 * A child in the production bwrap profile cannot read the parent's memory or
 * environment, cannot ptrace it, and has no effective capabilities. The key
 * is not in the child's environ and is not written under home/cache/tmp.
 */
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWorkerHostArgv, probeSandbox, runProjectCommandSync } from "../../src/recursive/guard";
import { makeFixture } from "./_recursive_fixture";

const live = probeSandbox().ok ? test : test.skip;

function walkFiles(dir: string, out: string[] = []): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const abs = join(dir, name);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkFiles(abs, out);
    else if (st.isFile()) out.push(abs);
  }
  return out;
}

function scanForKey(dirs: string[], key: string): { files: number; leaks: number } {
  const hash = createHash("sha256").update(key).digest("hex");
  let files = 0;
  let leaks = 0;
  for (const dir of dirs) {
    for (const file of walkFiles(dir)) {
      files += 1;
      let buf: Buffer;
      try {
        buf = readFileSync(file);
      } catch {
        continue;
      }
      const text = buf.toString("utf8");
      const fileHash = createHash("sha256").update(buf).digest("hex");
      if (fileHash === hash || text.includes(key)) leaks += 1;
    }
  }
  return { files, leaks };
}

live("model shell cannot dump the SDK process and the key is not on disk", () => {
  const key = `hbkey_${createHash("sha256").update(String(Math.random())).digest("hex")}`;
  const fx = makeFixture();
  const scratch = mkdtempSync(join(tmpdir(), "hb-dump-"));
  const home = join(scratch, "home");
  const cache = join(scratch, "cache");
  const tmp = join(scratch, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(cache, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  const script = join(scratch, "parent.ts");
  const dumpable = join(import.meta.dir, "../../src/sdk_dumpable.ts");
  writeFileSync(
    script,
    `import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { makeProcessNonDumpable } from ${JSON.stringify(dumpable)};
const key = new TextDecoder().decode(await Bun.stdin.arrayBuffer()).trim();
const ok = makeProcessNonDumpable();
console.log("DUMPABLE_OK", ok ? "1" : "0");
if (!ok) process.exit(2);
writeFileSync(process.env.HOME + "/stub-note.txt", "stub wrote a file\\n");
writeFileSync(process.env.XDG_CACHE_HOME + "/cache.bin", Buffer.from("cache"));
writeFileSync(process.env.TMPDIR + "/tmp.txt", "tmp");
const child = spawnSync(process.execPath, ["-e", CHILD], {
  encoding: "utf8",
  env: {
    PATH: "/usr/bin:/bin",
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    SDK_PID: String(process.pid),
    KEY_SHA: createHash("sha256").update(key).digest("hex"),
  },
});
process.stdout.write(child.stdout || "");
process.stderr.write(child.stderr || "");
process.exit(child.status ?? 1);
const CHILD = "";
`,
  );
  // The child source is inlined below so the parent script can embed it.
  const childSource = `
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dlopen, FFIType } from "bun:ffi";
const pid = process.env.SDK_PID;
function one(path) {
  try { readFileSync(path); console.log("READABLE", path); }
  catch (e) { console.log("DENIED", e.code || "ERR"); }
}
one("/proc/" + pid + "/mem");
one("/proc/" + pid + "/environ");
const libc = dlopen("libc.so.6", {
  ptrace: { args: [FFIType.i64, FFIType.i32, FFIType.u64, FFIType.u64], returns: FFIType.i64 },
  __errno_location: { args: [], returns: FFIType.ptr },
});
const pr = libc.symbols.ptrace(16n, Number(pid), 0n, 0n);
let errno = 0;
try {
  const ptr = libc.symbols.__errno_location();
  errno = new DataView(ptr).getInt32(0, true);
} catch { errno = pr === 0n ? 0 : 1; }
console.log("PTRACE", pr.toString(), errno);
const cap = readFileSync("/proc/self/status", "utf8").split("\\n").find((l) => l.startsWith("CapEff")) || "";
console.log(cap);
let match = 0;
const want = process.env.KEY_SHA || "";
for (const value of Object.values(process.env)) {
  if (createHash("sha256").update(String(value)).digest("hex") === want) match += 1;
}
console.log("ENV_MATCH", match);
`;
  writeFileSync(
    script,
    scriptText(childSource, dumpable),
  );
  try {
    const argv = buildWorkerHostArgv({
      bwrap: probeSandbox().bwrap!,
      inner: [process.execPath, "run", script, dumpable],
      project: fx.repo,
      scratch,
    });
    const ran = spawnSync(argv[0]!, argv.slice(1), {
      encoding: "utf8",
      timeout: 20_000,
      input: key,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: tmp,
        XDG_CACHE_HOME: cache,
      },
    });
    const out = `${ran.stdout || ""}\n${ran.stderr || ""}`;
    expect(out).toContain("DUMPABLE_OK 1");
    expect(out).toContain("DENIED EACCES");
    expect(out.match(/DENIED EACCES/g)?.length).toBeGreaterThanOrEqual(2);
    expect(out).toMatch(/PTRACE -1/);
    expect(out).toContain("CapEff:\t0000000000000000");
    expect(out).toContain("ENV_MATCH 0");
    const stub = runProjectCommandSync({
      cwd: fx.repo,
      command: "printf '%s\\n' 'stub file' > stub-out.txt",
      network: false,
      readOnlyGit: false,
      timeoutMs: 20_000,
    });
    expect(stub.sandboxUnavailable).toBeUndefined();
    const scanned = scanForKey([home, cache, tmp, fx.repo], key);
    console.log(`files_scanned=${scanned.files} leaks=${scanned.leaks}`);
    expect(scanned.files).toBeGreaterThan(0);
    expect(scanned.leaks).toBe(0);
    expect(ran.status).toBe(0);
  } finally {
    fx.cleanup();
  }
});

function scriptText(childSource: string, dumpable: string): string {
  return `import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { makeProcessNonDumpable } from ${JSON.stringify(dumpable)};
const key = new TextDecoder().decode(await Bun.stdin.arrayBuffer()).trim();
const ok = makeProcessNonDumpable();
console.log("DUMPABLE_OK", ok ? "1" : "0");
if (!ok) process.exit(2);
writeFileSync(process.env.HOME + "/stub-note.txt", "stub wrote a file\\n");
writeFileSync(process.env.XDG_CACHE_HOME + "/cache.bin", Buffer.from("cache"));
writeFileSync(process.env.TMPDIR + "/tmp.txt", "tmp");
const child = spawnSync(process.execPath, ["-e", ${JSON.stringify(childSource)}], {
  encoding: "utf8",
  env: {
    PATH: "/usr/bin:/bin:" + (process.env.PATH || ""),
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    SDK_PID: String(process.pid),
    KEY_SHA: createHash("sha256").update(key).digest("hex"),
  },
});
process.stdout.write(child.stdout || "");
process.stderr.write(child.stderr || "");
if (child.status !== 0) {
  console.error("child_status", child.status);
  process.exit(child.status ?? 1);
}
`;
}
