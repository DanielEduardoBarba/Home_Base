/**
 * 1.27 — per-user run-secret files.
 *
 * Bot runs execute as the workspace owner (e.g. daniel) while homebased may be
 * root, whose .runtime is 0700 root. The hook (hb-hook-approve) runs as the
 * worker uid, so its secret file must live where that uid can read it:
 *   <owner home>/.homebase/run-secrets/<id>   (dirs 0700, file 0600, owner = worker uid)
 * never inside a bot workspace or git repo; a `.gitignore` containing `*` sits
 * in the dir so `git add -A` from a repo at ~ cannot pick it up.
 *
 * When homebased is root the files are written and removed AS the owner
 * (setpriv/runuser), so root never writes into a directory the owner controls
 * (no symlink-swap into root context). The verifying record (metadata with the
 * secret hash input) stays under the root-only .runtime; that part is
 * unchanged. A bot of the same uid can read its own run's secret: the known
 * residual. The secret is valid only for hook-approve (internal_secrets.ts).
 */
import { closeSync, constants as FS, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { setprivPrefix, type SeatUser } from "./shell_env";

export type RunSecretOwner = Pick<SeatUser, "uid" | "gid" | "name" | "home">;

export const RUN_SECRET_SUBDIR = join(".homebase", "run-secrets");

export function ownerRunSecretDir(owner: RunSecretOwner): string {
  return join(owner.home, RUN_SECRET_SUBDIR);
}

/** sh that makes the dirs (refusing symlinks) and writes the secret from stdin, no-clobber. */
const WRITE_SH = [
  "set -e",
  "umask 077",
  'base="$1"; id="$2"',
  'for d in "$base" "$base/run-secrets"; do',
  '  if [ -L "$d" ]; then echo "refusing symlink $d" >&2; exit 3; fi',
  '  [ -d "$d" ] || mkdir -m 700 "$d"',
  '  [ -L "$d" ] && { echo "refusing symlink $d" >&2; exit 3; }',
  '  chmod 700 "$d"',
  "done",
  'printf "*\\n" > "$base/run-secrets/.gitignore"',
  "set -C",
  'cat > "$base/run-secrets/$id"',
  'chmod 600 "$base/run-secrets/$id"',
].join("\n");

/** Exposed for tests: run the writer with an optional privilege-drop prefix ([] = current user). */
export function writeViaShell(prefix: string[], home: string, id: string, secret: string): { ok: boolean; stderr: string } {
  const r = Bun.spawnSync([...prefix, "sh", "-c", WRITE_SH, "sh", join(home, ".homebase"), id], {
    stdin: new TextEncoder().encode(secret),
    stdout: "pipe",
    stderr: "pipe",
  });
  return { ok: r.exitCode === 0, stderr: new TextDecoder().decode(r.stderr).trim() };
}

function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

/** Create the secret file for `id` owned by `owner`. Returns its path; throws with the cause. */
export function writeOwnerRunSecret(owner: RunSecretOwner, id: string, secret: string): string {
  if (!/^[a-f0-9]{16,64}$/.test(id)) throw new Error("bad run secret id");
  const file = join(ownerRunSecretDir(owner), id);
  if (isRoot() && owner.uid > 0 && owner.uid !== 0) {
    const prefix = setprivPrefix(owner as SeatUser);
    if (!prefix) throw new Error("cannot drop to the worker user (setpriv/runuser missing) to store the run secret");
    const r = writeViaShell(prefix, owner.home, id, secret);
    if (!r.ok) throw new Error(`could not store the run secret for uid ${owner.uid}: ${r.stderr || "write failed"}`);
    return file;
  }
  // Not root: homebased is the worker's own user (or tests). Same rules, in-process.
  const base = join(owner.home, ".homebase");
  for (const d of [base, ownerRunSecretDir(owner)]) {
    let st;
    try {
      st = lstatSync(d);
    } catch {
      mkdirSync(d, { mode: 0o700 });
      st = lstatSync(d);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`refusing ${d}: not a plain directory`);
  }
  const dir = ownerRunSecretDir(owner);
  writeFileSync(join(dir, ".gitignore"), "*\n", { mode: 0o600 });
  const fd = openSync(file, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, Buffer.from(secret));
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  return file;
}

/** Remove a per-user secret file (as the owner when homebased is root). Missing is fine. */
export function removeOwnerRunSecret(owner: RunSecretOwner, file: string): void {
  if (!file.startsWith(ownerRunSecretDir(owner) + "/")) return; // only ever our own folder
  if (isRoot() && owner.uid > 0 && owner.uid !== 0) {
    const prefix = setprivPrefix(owner as SeatUser);
    if (prefix) Bun.spawnSync([...prefix, "rm", "-f", "--", file], { stdout: "pipe", stderr: "pipe" });
    return;
  }
  try {
    if (existsSync(file)) unlinkSync(file);
  } catch {
    /* ignore */
  }
}
