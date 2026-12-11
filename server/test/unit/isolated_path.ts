/**
 * PATH for tests that fake CLIs. Only this directory is searched, plus
 * symlinks to the system tools the fakes actually exec. A real wg on
 * /usr/bin is not visible: on merged /usr, /bin and /usr/bin are the same.
 */
import { existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";

export const ISOLATED_SYSTEM_TOOLS = [
  "sh",
  "bash",
  "cat",
  "chmod",
  "grep",
  "mkdir",
  "rm",
  "sleep",
  "touch",
  "which",
];

export function linkIsolatedTools(dir: string, extra: string[] = []): void {
  for (const name of [...ISOLATED_SYSTEM_TOOLS, ...extra]) {
    const dest = join(dir, name);
    if (existsSync(dest)) continue;
    const src = ["/bin", "/usr/bin"].map((root) => join(root, name)).find((path) => existsSync(path));
    if (src) symlinkSync(src, dest);
  }
}

export function useIsolatedPath(dir: string, extra: string[] = []): void {
  linkIsolatedTools(dir, extra);
  process.env.PATH = dir;
}
