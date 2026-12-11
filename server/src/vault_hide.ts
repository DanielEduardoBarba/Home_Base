/**
 * Hide the Home Base runtime (vault key, QA run store) from a same-uid child.
 * An empty tmpfs is mounted on the runtime directory, and the child gets its
 * own PID namespace so it cannot read the parent's /proc environ or mem.
 * The parent process is unchanged and can still read the key. No bwrap on
 * this host means the argv is unchanged.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { RUNTIME_DIR } from "./config";

export function vaultHidingArgv(cmd: string[]): string[] {
  const bwrap = ["/usr/bin/bwrap", "/usr/local/bin/bwrap", "/bin/bwrap"].find((p) => existsSync(p));
  const runtime = RUNTIME_DIR;
  if (!bwrap || !runtime.startsWith("/") || runtime === "/") return cmd;
  try {
    mkdirSync(runtime, { recursive: true });
  } catch {
    /* bwrap still mounts the path when the parent exists */
  }
  return [
    bwrap,
    "--unshare-pid",
    "--bind", "/", "/",
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", runtime,
    "--die-with-parent",
    "--",
    ...cmd,
  ];
}

/**
 * Spawn argv for a child that must not see the Home Base runtime vault.
 *
 * - Same-uid children (no privilegePrefix): wrap with `vaultHidingArgv`
 *   (bwrap tmpfs over RUNTIME_DIR + PID namespace).
 * - Privilege-dropped children (setpriv/runuser): return
 *   `[setpriv…] …cmd` with **no** outer bwrap.
 *
 * Why no bwrap around setpriv:
 * 1. `bwrap … -- setpriv --reuid …` strips CAP_SETUID → `setresuid` EPERM /
 *    exit 127 (breaks chat under root homebased).
 * 2. `setpriv … -- bwrap …` often fails on Ubuntu/Debian when unprivileged
 *    user namespaces are disabled.
 *
 * After a real uid drop, root-owned `0600` vault files are already
 * unreadable, so the tmpfs hide is unnecessary for that path.
 */
export function argvWithVaultHide(
  cmd: string[],
  privilegePrefix?: string[] | null,
): string[] {
  if (privilegePrefix?.length) return [...privilegePrefix, ...cmd];
  return vaultHidingArgv(cmd);
}

export type HiddenChildResult = { status: number | null; stdout: string; stderr: string };

function runHidden(cmd: string[], opts?: { cwd?: string; env?: Record<string, string> }): HiddenChildResult {
  const argv = vaultHidingArgv(cmd);
  const res = spawnSync(argv[0]!, argv.slice(1), {
    cwd: opts?.cwd,
    env: opts?.env ?? process.env,
    encoding: "utf8",
  });
  return { status: res.status, stdout: res.stdout || "", stderr: res.stderr || "" };
}

/** Sync project shell command (action scripts, self-qa helpers). Same-uid, runtime hidden. */
export function runProjectCommandSync(
  cmd: string[],
  opts?: { cwd?: string; env?: Record<string, string> },
): HiddenChildResult {
  return runHidden(cmd, opts);
}

/** Sync worker process (SDK-style or stub child). Same-uid, runtime hidden. */
export function runWorkerProcessSync(
  cmd: string[],
  opts?: { cwd?: string; env?: Record<string, string> },
): HiddenChildResult {
  return runHidden(cmd, opts);
}
