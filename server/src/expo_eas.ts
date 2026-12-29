/**
 * Run Expo EAS build and submit. Credentials enter only the child environment.
 * Logs and job records are redacted before they are stored or returned.
 */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { loadProjects, type Project } from "./config";
import {
  expoCredentialDir,
  expoSecretsForRunner,
  expoBuildAllowed,
  markSlotUsed,
  mcpSubmitAllowed,
} from "./expo_credentials";
import { redactSecrets } from "./redact";

export type ExpoProfile = "development" | "preview" | "production";
export type ExpoPlatform = "ios" | "android" | "all";

export type ExpoJob = {
  id: string;
  kind: "build" | "submit";
  projectId: string;
  profile?: string;
  platform?: string;
  buildId?: string;
  state: "running" | "ok" | "failed";
  who: string;
  source: string;
  startedAt: number;
  finishedAt?: number;
  exitCode?: number | null;
  detail?: string;
};

/** Remove leftover App Store key temp dirs from a crash or restart. */
export function sweepAscTempDirs(): number {
  const root = expoCredentialDir();
  let removed = 0;
  let names: string[] = [];
  try {
    const st = lstatSync(root);
    if (st.isSymbolicLink() || !st.isDirectory()) return 0;
    names = readdirSync(root);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!name.startsWith("asc-")) continue;
    const path = join(root, name);
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      rmSync(path, { recursive: true, force: true });
      removed += 1;
    } catch {
      /* leave a dir we cannot inspect */
    }
  }
  return removed;
}

function jobsDir(): string {
  const dir = join(expoCredentialDir(), "jobs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function jobPath(id: string): string {
  return join(jobsDir(), `${id}.json`);
}
function logPath(id: string): string {
  return join(jobsDir(), `${id}.log`);
}

function writeJob(job: ExpoJob): void {
  writeFileSync(jobPath(job.id), JSON.stringify(job), { mode: 0o600 });
}

function readJob(id: string): ExpoJob | null {
  try {
    return JSON.parse(readFileSync(jobPath(id), "utf8")) as ExpoJob;
  } catch {
    return null;
  }
}

export function projectLooksLikeExpo(project: Project): boolean {
  const root = project.path;
  return (
    existsSync(join(root, "eas.json")) ||
    existsSync(join(root, "app.json")) ||
    existsSync(join(root, "app.config.js")) ||
    existsSync(join(root, "app.config.ts")) ||
    project.actions.some((a) => a.kind === "expo") ||
    project.ports.some((p) => p.id === "expo")
  );
}

function findProject(projectId: string): Project {
  const project = loadProjects().get(projectId);
  if (!project) throw new Error("unknown project");
  if (!projectLooksLikeExpo(project)) throw new Error("project is not an Expo project");
  return project;
}

function easCommand(): { bin: string; prefix: string[] } {
  const override = (process.env.HOMEBASE_EXPO_EAS_BIN || "").trim();
  if (override) return { bin: override, prefix: [] };
  return { bin: "npx", prefix: ["--yes", "eas-cli"] };
}

function writeAscKeyTemp(p8: string): { path: string; dir: string } {
  const dir = mkdtempSync(join(expoCredentialDir(), "asc-"));
  chmodSync(dir, 0o700);
  const path = join(dir, "key.p8");
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeSync(fd, p8);
  } finally {
    closeSync(fd);
  }
  chmodSync(path, 0o600);
  return { path, dir };
}

function runnerEnv(projectId: string, needApple: boolean): { env: NodeJS.ProcessEnv; cleanup: () => void } {
  const secrets = expoSecretsForRunner(projectId);
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: join(expoCredentialDir(), "home"),
    CI: "1",
    EXPO_NO_TELEMETRY: "1",
  };
  mkdirSync(env.HOME!, { recursive: true, mode: 0o700 });
  if (secrets.mode === "token") {
    if (!secrets.expoToken) throw new Error("Expo token is not saved");
    env.EXPO_TOKEN = secrets.expoToken;
    markSlotUsed("expoToken");
  } else {
    if (!secrets.expoPassword) throw new Error("Expo username and password are not saved");
    env.EXPO_USERNAME = secrets.expoPassword.username;
    env.EXPO_PASSWORD = secrets.expoPassword.password;
    markSlotUsed("expoPassword");
  }
  if (!needApple) return { env, cleanup: () => undefined };
  if (secrets.mode === "token") {
    if (!secrets.appleAsc) throw new Error("App Store Connect API key is not saved");
    const temp = writeAscKeyTemp(secrets.appleAsc.p8);
    env.EXPO_ASC_API_KEY_PATH = temp.path;
    const cleanup = () => {
      try {
        rmSync(temp.dir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    };
    env.EXPO_ASC_KEY_ID = secrets.appleAsc.keyId;
    env.EXPO_ASC_ISSUER_ID = secrets.appleAsc.issuerId;
    if (secrets.appleAsc.teamId) env.EXPO_APPLE_TEAM_ID = secrets.appleAsc.teamId;
    if (secrets.appleAsc.teamType) env.EXPO_APPLE_TEAM_TYPE = secrets.appleAsc.teamType;
    markSlotUsed("appleAsc");
    return { env, cleanup };
  }
  if (!secrets.applePassword) throw new Error("Apple ID credentials are not saved");
  env.EXPO_APPLE_ID = secrets.applePassword.appleId;
  env.EXPO_APPLE_APP_SPECIFIC_PASSWORD = secrets.applePassword.appSpecificPassword;
  markSlotUsed("applePassword");
  return { env, cleanup: () => undefined };
}

function appendLog(id: string, chunk: string): void {
  appendFileSync(logPath(id), redactSecrets(chunk), { mode: 0o600 });
}

function startJob(job: ExpoJob, project: Project, args: string[], needApple: boolean): ExpoJob {
  writeJob(job);
  writeFileSync(logPath(job.id), "", { mode: 0o600 });
  const cmd = easCommand();
  const prepared = runnerEnv(project.id, needApple);
  const child = spawn(cmd.bin, [...cmd.prefix, ...args], {
    cwd: project.path,
    env: prepared.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (buf: Buffer) => appendLog(job.id, buf.toString("utf8")));
  child.stderr?.on("data", (buf: Buffer) => appendLog(job.id, buf.toString("utf8")));
  child.on("error", (err) => {
    prepared.cleanup();
    appendLog(job.id, `\n${err.message}\n`);
    const current = readJob(job.id) || job;
    current.state = "failed";
    current.finishedAt = Date.now();
    current.detail = redactSecrets(err.message);
    writeJob(current);
  });
  child.on("close", (code) => {
    prepared.cleanup();
    const current = readJob(job.id) || job;
    current.exitCode = code;
    current.finishedAt = Date.now();
    current.state = code === 0 ? "ok" : "failed";
    const log = readExpoJobLog(job.id, 40).join("\n");
    const build = log.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (build) current.buildId = build[0];
    writeJob(current);
  });
  return job;
}

export function startExpoBuild(opts: {
  projectId: string;
  profile: ExpoProfile;
  platform: ExpoPlatform;
  who: string;
  source: string;
}): ExpoJob {
  if (!["development", "preview", "production"].includes(opts.profile)) {
    throw new Error("profile must be development, preview, or production");
  }
  if (!["ios", "android", "all"].includes(opts.platform)) {
    throw new Error("platform must be ios, android, or all");
  }
  const project = findProject(opts.projectId);
  if (!expoBuildAllowed(project.id)) throw new Error("Expo builds are off for this project");
  const id = `build-${Date.now().toString(36)}`;
  return startJob(
    {
      id,
      kind: "build",
      projectId: project.id,
      profile: opts.profile,
      platform: opts.platform,
      state: "running",
      who: opts.who,
      source: opts.source,
      startedAt: Date.now(),
    },
    project,
    ["build", "--platform", opts.platform, "--profile", opts.profile, "--non-interactive", "--no-wait"],
    false,
  );
}

export function startExpoSubmit(opts: {
  projectId: string;
  buildId: string;
  who: string;
  source: string;
  mcp: boolean;
  ownerGui?: boolean;
  confirm?: boolean;
}): ExpoJob {
  const ownerGui = opts.ownerGui === true && opts.confirm === true && opts.source === "gui";
  if (!ownerGui && !mcpSubmitAllowed(opts.projectId)) {
    throw new Error("MCP submit to Apple is off for this project");
  }
  const project = findProject(opts.projectId);
  const id = `submit-${Date.now().toString(36)}`;
  const buildFlag = opts.buildId === "latest" ? ["--latest"] : ["--id", opts.buildId];
  return startJob(
    {
      id,
      kind: "submit",
      projectId: project.id,
      buildId: opts.buildId,
      state: "running",
      who: opts.who,
      source: opts.source,
      startedAt: Date.now(),
    },
    project,
    ["submit", "--platform", "ios", "--profile", "production", "--non-interactive", ...buildFlag],
    true,
  );
}

export function readExpoJob(id: string): ExpoJob | null {
  return readJob(id);
}

export function latestExpoJob(projectId: string, kind?: "build" | "submit"): ExpoJob | null {
  const { readdirSync } = require("node:fs") as typeof import("node:fs");
  let best: ExpoJob | null = null;
  for (const name of readdirSync(jobsDir())) {
    if (!name.endsWith(".json")) continue;
    const job = readJob(name.slice(0, -5));
    if (!job || job.projectId !== projectId) continue;
    if (kind && job.kind !== kind) continue;
    if (!best || job.startedAt > best.startedAt) best = job;
  }
  return best;
}

export function readExpoJobLog(id: string, maxLines = 200): string[] {
  try {
    const text = redactSecrets(readFileSync(logPath(id), "utf8"));
    const lines = text.split("\n");
    return lines.length > maxLines ? lines.slice(-maxLines) : lines;
  } catch {
    return [];
  }
}

export function expoBuildStatus(projectId: string, jobId?: string): {
  job: ExpoJob | null;
  lines: string[];
} {
  const job = jobId ? readJob(jobId) : latestExpoJob(projectId);
  if (!job || job.projectId !== projectId) return { job: null, lines: [] };
  return { job, lines: readExpoJobLog(job.id, 200) };
}
