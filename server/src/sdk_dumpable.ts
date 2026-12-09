/**
 * Make the SDK worker non-dumpable before it accepts the Cursor API key.
 * PR_SET_DUMPABLE (4) = 0: other processes, including same-uid children,
 * cannot ptrace it or read /proc/<pid>/mem or /proc/<pid>/environ.
 */
import { dlopen, FFIType } from "bun:ffi";

const PR_SET_DUMPABLE = 4;

let libc: ReturnType<typeof dlopen> | null = null;

function lib() {
  if (libc) return libc;
  libc = dlopen("libc.so.6", {
    prctl: {
      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
      returns: FFIType.i32,
    },
  });
  return libc;
}

/** Returns true when the kernel accepted PR_SET_DUMPABLE=0. */
export function makeProcessNonDumpable(): boolean {
  try {
    const prctl = lib().symbols.prctl as unknown as (opt: number, a: bigint, b: bigint, c: bigint, d: bigint) => number;
    const rc = prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n);
    return rc === 0;
  } catch {
    return false;
  }
}
