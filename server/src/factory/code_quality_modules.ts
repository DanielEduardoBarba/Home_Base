/**
 * TypeScript project setup for a code-quality scan.
 * The checkout node_modules tree is mounted only for tsc.
 * ESLint and jscpd do not walk it.
 */
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const QUALITY_DIR = join(dirname(fileURLToPath(import.meta.url)), "quality");

type PackageProject = { dir: string; options: Record<string, unknown> };

const RESOLUTION_KEYS = [
  "jsx",
  "jsxImportSource",
  "lib",
  "types",
  "paths",
  "baseUrl",
  "module",
  "moduleResolution",
  "target",
  "allowImportingTsExtensions",
  "moduleDetection",
  "esModuleInterop",
  "resolveJsonModule",
  "strict",
  "noUnusedLocals",
  "noUnusedParameters",
  "verbatimModuleSyntax",
] as const;

function listNames(dir: string): string[] | null {
  try {
    return readdirSync(dir);
  } catch {
    return null;
  }
}

function packageDirs(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    const names = listNames(dir);
    if (!names) return;
    if (names.includes("package.json")) out.push(dir);
    for (const name of names) {
      if (name === "node_modules" || name === ".git") continue;
      const path = join(dir, name);
      let st;
      try {
        st = lstatSync(path);
      } catch {
        continue;
      }
      if (st.isDirectory() && !st.isSymbolicLink()) walk(path);
    }
  };
  walk(root);
  return out;
}

export function readProjects(copy: string): PackageProject[] {
  return packageDirs(copy).map((dir) => {
    let options: Record<string, unknown> = {};
    const tsconfig = join(dir, "tsconfig.json");
    if (existsSync(tsconfig)) {
      try {
        const parsed = JSON.parse(readFileSync(tsconfig, "utf8")) as { compilerOptions?: Record<string, unknown> };
        const raw = parsed.compilerOptions || {};
        for (const key of RESOLUTION_KEYS) {
          if (raw[key] !== undefined) options[key] = raw[key];
        }
      } catch {
        options = {};
      }
    }
    return { dir: relative(copy, dir), options };
  });
}

function moduleBinds(nodeModules: string): string[] {
  const binds = new Set<string>([nodeModules]);
  const names = listNames(nodeModules) || [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const path = join(nodeModules, name);
    try {
      if (!lstatSync(path).isSymbolicLink()) continue;
      const real = realpathSync(path);
      binds.add(lstatSync(real).isDirectory() ? real : dirname(real));
    } catch {
      /* a broken link stays a real TS2307 */
    }
  }
  return [...binds];
}

/** Read-only binds for the real checkout node_modules. Only the tsc spawn receives them. */
export function attachCheckoutModules(repo: string, copy: string, projects: PackageProject[]): string[] {
  const binds: string[] = [];
  for (const project of projects) {
    const realNm = join(repo, project.dir, "node_modules");
    const dest = join(copy, project.dir, "node_modules");
    if (existsSync(dest) || !existsSync(realNm)) continue;
    try {
      if (!lstatSync(realNm).isDirectory()) continue;
    } catch {
      continue;
    }
    symlinkSync(realNm, dest);
    binds.push(...moduleBinds(realNm));
  }
  return binds;
}

function projectSources(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    const names = listNames(current);
    if (!names) return;
    for (const name of names) {
      if (name === "node_modules" || name === ".git" || name === "dist" || name === ".next") continue;
      const path = join(current, name);
      let st;
      try {
        st = lstatSync(path);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(path);
      else if (/\.(?:ts|tsx)$/.test(name) && !name.endsWith(".test.ts")) out.push(path);
    }
  };
  walk(dir);
  return out;
}

export function nodeBinary(): string | null {
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir) continue;
    const path = join(dir, "node");
    if (existsSync(path)) return path;
  }
  for (const path of ["/usr/local/bin/node", "/usr/bin/node"]) {
    if (existsSync(path)) return path;
  }
  return null;
}

export function toolBin(name: string, binRoot?: string): string {
  return join(binRoot || SERVER_ROOT, "node_modules", ".bin", name);
}

export function writeTsconfig(home: string, copy: string, project: PackageProject, index: number): string | null {
  const base = JSON.parse(readFileSync(join(QUALITY_DIR, "tsconfig.json"), "utf8")) as {
    compilerOptions: Record<string, unknown>;
  };
  const dir = join(copy, project.dir);
  const files = projectSources(dir);
  if (!files.length) return null;
  const options: Record<string, unknown> = { ...base.compilerOptions, ...project.options, baseUrl: dir, noEmit: true };
  if (files.some((file) => file.endsWith(".tsx")) && options.jsx == null) options.jsx = "react-jsx";
  const modules = join(dir, "node_modules");
  if (existsSync(modules)) {
    const roots = [modules];
    if (existsSync(join(modules, "@types"))) roots.push(join(modules, "@types"));
    options.typeRoots = roots;
  }
  const file = join(home, `tsconfig-${index}.json`);
  writeFileSync(file, JSON.stringify({ compilerOptions: options, files }));
  return file;
}

export function codeQualityToolPlan(
  copy: string,
  home: string,
  binRoot?: string,
): { name: "tsc" | "eslint" | "jscpd"; argv: string[] }[] {
  const tsc = join(home, "tsconfig.json");
  return [
    { name: "tsc", argv: [toolBin("tsc", binRoot), "--noEmit", "--pretty", "false", "-p", tsc] },
    {
      name: "eslint",
      argv: [
        toolBin("eslint", binRoot),
        "--config",
        join(QUALITY_DIR, "eslint.config.mjs"),
        "--no-config-lookup",
        "--format",
        "json",
        "--no-error-on-unmatched-pattern",
        copy,
      ],
    },
    {
      name: "jscpd",
      argv: [
        toolBin("jscpd", binRoot),
        "--config",
        join(QUALITY_DIR, "jscpd.json"),
        "--ignore",
        "**/node_modules/**",
        "--reporters",
        "console",
        "--output",
        join(home, "jscpd-out"),
        copy,
      ],
    },
  ];
}
