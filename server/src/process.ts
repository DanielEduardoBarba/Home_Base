import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RUNTIME_DIR, type ActionDef, type Project } from "./config";
import { watchActionSessions } from "./action_callbacks";
import { projectLanEnv } from "./network";
import { homebaseListenPort, killPortListeners, isPortListening } from "./ports";
import {
  getSession,
  killByProject,
  killSession,
  listSessions,
  readSessionOutput,
  spawnShell,
  type SessionPublic,
} from "./pty";
import { appendTrace } from "./trace";
import {
  buildSelfQaArgs,
  projectHasActiveSelfQa,
  projectSupportsSelfQa,
  startSelfQa,
} from "./selfqa";
import {
  ensureUnityBuildStatusHook,
  getUnityBuildStatus,
  markUnityBuildBuilding,
  markUnityBuildFinished,
} from "./unity_build_status";

export type RunActionOpts = {
  extraArgs?: string[];
  callbackUrl?: string;
  callbackAuth?: string;
  /** Self-QA options when actionId is selfqa (also accepted via MCP homebase_selfqa). */
  selfqa?: {
    goal?: string;
    cycles?: number;
    maxMinutes?: number;
    testers?: number | "any";
    dryRun?: boolean;
  };
};

/** Resolve a project-relative script path; reject escapes. */
export function resolveScript(project: Project, script: string): string {
  const abs = resolve(project.path, script);
  const root = resolve(project.path);
  if (abs !== root && !abs.startsWith(root + "/")) {
    throw new Error("Script escapes project directory");
  }
  return abs;
}

/** Split a script field that may include args (`pnpm --filter @pkg seed:qa`). */
export function splitScriptField(script: string): string[] {
  const s = String(script || "").trim();
  if (!s) return [];
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Build argv for an action script field.
 * - Path-like (`scripts/foo.sh`, `./x`) → `bash <abs> …args`
 * - Bare command with args (`pnpm --filter @pkg seed:qa`) → `bash -lc '…'`
 */
export function buildActionCommand(
  project: Project,
  script: string,
  extraArgs: string[] = [],
): string[] {
  const parts = splitScriptField(script || "./script.sh");
  if (!parts.length) parts.push("./script.sh");
  const head = parts[0]!;
  const scriptArgs = parts.slice(1);
  const more = (extraArgs || []).map(String);
  const pathLike =
    head.includes("/") ||
    head.startsWith(".") ||
    head.endsWith(".sh") ||
    head.endsWith(".bash");
  if (pathLike) {
    const abs = resolveScript(project, head);
    if (!existsSync(abs)) {
      throw new Error(`Script not found: ${head}`);
    }
    return ["bash", abs, ...scriptArgs, ...more];
  }
  const cmdline = [...parts, ...more].map(shellQuote).join(" ");
  return ["bash", "-lc", cmdline];
}

/** Action ids that occupy the Unity webgl port when started. */
function actionOwnsPort(actionId: string, portId: string): boolean {
  if (actionId === portId) return true;
  if (portId === "webgl") {
    return (
      actionId === "webgl" ||
      actionId === "webgl_live" ||
      actionId === "webgl_serve"
    );
  }
  if (portId === "mcp-bridge") {
    return actionId === "editor" || actionId === "mcp-bridge";
  }
  return false;
}

/** If action id matches a project port that is already listening, refuse spawn. */
export function assertPortFreeForAction(project: Project, actionId: string): void {
  for (const p of project.ports || []) {
    if (!actionOwnsPort(actionId, p.id)) continue;
    const portNum = Number(p.port);
    if (!Number.isFinite(portNum) || portNum <= 0) continue;
    if (isPortListening(portNum)) {
      throw new Error(`Port ${portNum} already in use`);
    }
  }
}

const QUICK_EXIT_MS = 500;

/** If the PTY dies with non-zero within a short window, surface failure (not "started"). */
async function awaitQuickNonZeroExit(sessionId: string): Promise<void> {
  const deadline = Date.now() + QUICK_EXIT_MS;
  while (Date.now() < deadline) {
    const s = getSession(sessionId);
    if (!s || s.exited) {
      const code = s?.exitCode;
      if (code != null && code !== 0) {
        throw new Error(sessionFailHint(sessionId) || `Action exited with code ${code}`);
      }
      return;
    }
    await Bun.sleep(40);
  }
}

async function probeHealth(
  port: number,
  path: string,
): Promise<{ ok: boolean; url: string; status: number | null }> {
  const url = `http://127.0.0.1:${port}${path}`;
  if (port === homebaseListenPort() || port === 8888) {
    return { ok: true, url, status: 200 };
  }
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 1000);
    const r = await fetch(url, { signal: ctrl.signal });
    clearTimeout(t);
    return { ok: r.status < 500, url, status: r.status };
  } catch {
    return { ok: false, url, status: null };
  }
}

export async function portsStatus(
  project: Project,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  const webglIndex = join(project.path, "Builds", "WebGL", "index.html");
  const webglBuildExists = existsSync(webglIndex);
  for (const p of project.ports || []) {
    try {
      const portNum = Number(p.port);
      const up =
        Number.isFinite(portNum) && portNum > 0
          ? isPortListening(portNum)
          : false;
      let health: Record<string, unknown> | null = null;
      if (up && p.health) {
        try {
          health = await probeHealth(portNum, p.health);
        } catch {
          health = { ok: false, url: "", status: null, error: "probe_failed" };
        }
      }
      const row: Record<string, unknown> = {
        id: p.id,
        port: portNum,
        label: p.label || p.id,
        up,
        listening: up,
        health,
      };
      if (p.id === "webgl") {
        row.buildExists = webglBuildExists;
        if (!up && !webglBuildExists) {
          row.downReason =
            "No WebGL build yet — run Build WebGL (or start preview for a placeholder)";
          row.suggestAction = "webgl_build";
        } else if (!up) {
          row.downReason = "WebGL preview not running — start Unity.Dev or WebGL preview";
          row.suggestAction = "webgl_serve";
        } else if (!webglBuildExists) {
          row.downReason = "Placeholder serving — run Build WebGL for the game";
          row.suggestAction = "webgl_build";
        }
      }
      out.push(row);
    } catch (e) {
      appendTrace(
        "warn",
        `${project.id}: portsStatus ${p?.id || "?"} — ${
          e instanceof Error ? e.message : String(e)
        }`,
        "process",
      );
      out.push({
        id: p?.id || "unknown",
        port: Number(p?.port) || 0,
        label: p?.label || p?.id || "unknown",
        up: false,
        listening: false,
        health: null,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return out;
}

export async function projectPublic(
  project: Project,
): Promise<Record<string, unknown>> {
  let ownership: Record<string, unknown> | undefined;
  try {
    const { projectOwnershipHealth } = await import("./project_owner");
    const h = projectOwnershipHealth(project.path);
    ownership = {
      ok: h.ok,
      owner: h.owner,
      foreignCount: h.foreignCount,
      samples: h.samples,
    };
  } catch {
    ownership = undefined;
  }
  ensureUnityBuildStatusHook();
  const unityBuild = getUnityBuildStatus(project.id);
  return {
    id: project.id,
    name: project.name,
    path: project.path,
    exists: existsSync(project.path),
    ports: project.ports,
    actions: project.actions,
    portsStatus: await portsStatus(project),
    sessions: listSessions(project.id),
    logs: tailLogs(project, 40),
    cursor: { configured: Boolean(process.env.CURSOR_API_KEY) },
    ownership,
    ...(project.linked ? { linked: true } : {}),
    ...(unityBuild ? { unityBuild } : {}),
  };
}

export function tailLogs(project: Project, lines = 80): string[] {
  const stackPath = project.stateDir
    ? join(project.path, project.stateDir, "stack.log")
    : join(project.path, "stack.log");
  const activityPath = join(RUNTIME_DIR, "project-logs", `${project.id}.log`);
  const chunks: string[] = [];
  for (const logPath of [stackPath, activityPath]) {
    if (!existsSync(logPath)) continue;
    try {
      const text = readFileSync(logPath, "utf8");
      chunks.push(...text.trimEnd().split("\n").filter(Boolean));
    } catch {
      /* ignore */
    }
  }
  return chunks.slice(-lines);
}

function advertiseEnv(project: Project): Record<string, string> {
  return projectLanEnv(project.ports.map((p) => ({ id: p.id, port: p.port })));
}

/** Strip ANSI + collapse whitespace for a short public error from a PTY ring. */
function sessionFailHint(sessionId: string | undefined): string {
  if (!sessionId) return "Run session exited before ports were ready";
  const rec = readSessionOutput(sessionId);
  const raw = String(rec?.output || "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\r/g, "")
    .trim();
  const lines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const errLine =
    [...lines].reverse().find((l) => /error:|die |missing |failed|fatal/i.test(l)) ||
    lines[lines.length - 1] ||
    "";
  const clipped = errLine.slice(0, 240);
  return clipped
    ? `Run failed: ${clipped}`
    : "Run session exited before ports were ready";
}

async function waitForComposeGate(
  project: Project,
  opts: { sessionId?: string; timeoutSec?: number } = {},
): Promise<{ ready: boolean; waited: boolean; failed?: string }> {
  const timeoutSec = opts.timeoutSec ?? 75;
  let prefer = project.ports.filter((p) => p.id === "api");
  if (!prefer.length) {
    prefer = project.ports.filter((p) => p.id !== "expo").slice(0, 1);
  }
  if (!prefer.length) return { ready: true, waited: false };

  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    if (opts.sessionId) {
      const s = getSession(opts.sessionId);
      // Missing or exited → compose must stop (don't leave Expo "Running" alone).
      if (!s || s.exited) {
        return {
          ready: false,
          waited: true,
          failed: sessionFailHint(opts.sessionId),
        };
      }
    }
    let ready = true;
    for (const p of prefer) {
      if (!isPortListening(p.port)) {
        ready = false;
        break;
      }
      if (p.health) {
        const h = await probeHealth(p.port, p.health);
        if (!h.ok) {
          ready = false;
          break;
        }
      }
    }
    if (ready) return { ready: true, waited: true };
    await Bun.sleep(1000);
  }
  // Timed out — if the run PTY already died, treat as hard failure.
  if (opts.sessionId) {
    const s = getSession(opts.sessionId);
    if (!s || s.exited) {
      return {
        ready: false,
        waited: true,
        failed: sessionFailHint(opts.sessionId),
      };
    }
  }
  return { ready: false, waited: true };
}

export async function runAction(
  project: Project,
  actionId: string,
  extraArgsOrOpts: string[] | RunActionOpts = [],
  depth = 0,
): Promise<{
  type: string;
  session?: SessionPublic;
  sessions?: SessionPublic[];
  gate?: { ready: boolean; waited: boolean };
  selfqa?: Record<string, unknown>;
  callbackId?: string;
  callbackUrl?: string;
}> {
  if (depth > 8) {
    throw new Error(
      `Action nesting too deep (restart/compose cycle?) at ${actionId}`,
    );
  }
  const opts: RunActionOpts = Array.isArray(extraArgsOrOpts)
    ? { extraArgs: extraArgsOrOpts }
    : extraArgsOrOpts || {};
  const extraArgs = opts.extraArgs || [];

  // Built-in Self-QA even when the project JSON lacks a selfqa action row.
  if (actionId === "selfqa") {
    const support = projectSupportsSelfQa(project);
    if (!support.ok) {
      throw new Error(support.message || "Self-QA not supported");
    }
    if (projectHasActiveSelfQa(project.id)) {
      throw new Error(
        "Project already has an active Self-QA session. Stop it before starting another.",
      );
    }
    const started = await startSelfQa({
      projectId: project.id,
      goal: opts.selfqa?.goal,
      cycles: opts.selfqa?.cycles,
      maxMinutes: opts.selfqa?.maxMinutes,
      testers: opts.selfqa?.testers,
      dryRun: opts.selfqa?.dryRun,
      callbackUrl: opts.callbackUrl,
      callbackAuth: opts.callbackAuth,
      source: "action",
    });
    const { session, ...selfqa } = started;
    return { type: "selfqa", session, selfqa };
  }

  const action = project.actions.find((a) => a.id === actionId);
  if (!action) throw new Error(`Unknown action: ${actionId}`);

  if (action.type === "stop") {
    const killed = stopProject(project);
    return {
      type: "stop",
      sessions: killed.map((id) => ({ id } as SessionPublic)),
    };
  }

  if (action.type === "restart") {
    // Validate BEFORE stopping anything — empty/self restartAction must leave project untouched.
    const target = (action.restartAction || "").trim();
    if (!target || target === action.id) {
      throw new Error(
        `Action ${action.id}: type=restart needs restartAction pointing at another action`,
      );
    }
    const next = project.actions.find((a) => a.id === target);
    if (!next) {
      throw new Error(`Unknown action: ${target}`);
    }
    stopProject(project);
    return runAction(project, target, opts, depth + 1);
  }

  if (action.type === "compose") {
    const ids = action.compose || [];
    if (!ids.length) {
      throw new Error(`Action ${action.id} type=compose needs compose: [actionId,…]`);
    }
    const sessions: SessionPublic[] = [];
    let gate: { ready: boolean; waited: boolean; failed?: string } | undefined;
    for (let i = 0; i < ids.length; i++) {
      const aid = ids[i]!;
      const target = project.actions.find((a) => a.id === aid);
      if (!target) throw new Error(`Unknown compose action: ${aid}`);
      if (target.type === "compose") {
        throw new Error("Nested compose actions are not supported");
      }
      // Do not fan out callbacks to every compose step — only the outer call.
      const stepOpts: RunActionOpts = { extraArgs: opts.extraArgs };
      const r = await runAction(project, aid, stepOpts, depth + 1);
      if (r.session) sessions.push(r.session);
      if (r.sessions) sessions.push(...r.sessions);
      if (target.kind === "run" && i < ids.length - 1) {
        gate = await waitForComposeGate(project, {
          sessionId: r.session?.id,
        });
        if (gate.failed) {
          appendTrace(
            "error",
            `${project.id}: compose aborted — ${gate.failed}`,
            "process",
          );
          // Tear down whatever we started so Apps doesn't stay "Running".
          stopProject(project);
          throw new Error(gate.failed);
        }
        if (!gate.ready) {
          appendTrace(
            "warn",
            `${project.id}: compose gate not ready — starting next step anyway`,
            "process",
          );
        }
      }
    }
    const watched = watchActionSessions({
      projectId: project.id,
      actionId,
      sessionIds: sessions.map((s) => s.id),
      callbackUrl: opts.callbackUrl,
      callbackAuth: opts.callbackAuth,
    });
    return {
      type: "compose",
      sessions,
      gate,
      callbackId: watched.callbackId,
      callbackUrl: watched.callbackUrl,
    };
  }

  const actionArgs = Array.isArray(action.args) ? action.args : [];
  // Configured action id selfqa with kind selfqa / args --selfqa
  if (
    action.id === "selfqa" ||
    action.kind === "selfqa" ||
    actionArgs.includes("--selfqa")
  ) {
    const support = projectSupportsSelfQa(project);
    if (!support.ok) {
      throw new Error(support.message || "Self-QA not supported");
    }
    const started = await startSelfQa({
      projectId: project.id,
      goal: opts.selfqa?.goal,
      cycles: opts.selfqa?.cycles,
      maxMinutes: opts.selfqa?.maxMinutes,
      testers: opts.selfqa?.testers,
      dryRun: opts.selfqa?.dryRun,
      callbackUrl: opts.callbackUrl,
      callbackAuth: opts.callbackAuth,
      source: "action",
    });
    const { session, ...selfqa } = started;
    return { type: "selfqa", session, selfqa };
  }

  try {
    // Fail closed before PTY spawn: missing script / port already bound.
    buildActionCommand(
      project,
      action.script || "./script.sh",
      splitScriptField(action.script || "").length <= 1
        ? [...(Array.isArray(action.args) ? action.args : []), ...extraArgs]
        : extraArgs,
    );
    // For run/expo, prior same-kind sessions are replaced inside spawn — check port after that kill.
    const session = spawnActionPty(project, action, extraArgs);
    if (actionId === "webgl_build") {
      markUnityBuildBuilding(project.id, { sessionId: session.id });
    }
    try {
      await awaitQuickNonZeroExit(session.id);
    } catch (quickFail) {
      if (actionId === "webgl_build") {
        markUnityBuildFinished(project.id, {
          ok: false,
          message:
            quickFail instanceof Error ? quickFail.message : String(quickFail),
        });
      }
      throw quickFail;
    }
    const watched = watchActionSessions({
      projectId: project.id,
      actionId,
      sessionIds: [session.id],
      callbackUrl: opts.callbackUrl,
      callbackAuth: opts.callbackAuth,
    });
    return {
      type: "script",
      session,
      callbackId: watched.callbackId,
      callbackUrl: watched.callbackUrl,
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    appendTrace(
      "error",
      `action ${project.id}/${actionId} failed: ${msg}`,
      "process",
    );
    throw e instanceof Error ? e : new Error(msg);
  }
}

function spawnActionPty(
  project: Project,
  action: ActionDef,
  extraArgs: string[],
): SessionPublic {
  const kind =
    action.kind === "run" ||
    action.kind === "expo" ||
    action.kind === "ship" ||
    action.kind === "selfqa" ||
    action.kind === "action"
      ? action.kind
      : "action";
  // Replace prior sessions of same kind so Start is idempotent.
  // Unity: editor must not tear down an active WebGL preview (HB-U-14).
  if (kind === "run" || kind === "expo" || kind === "selfqa") {
    if (kind === "selfqa" && projectHasActiveSelfQa(project.id)) {
      throw new Error(
        "Project already has an active Self-QA session. Stop it before starting another.",
      );
    }
    if (action.id === "editor" || action.id === "mcp-bridge") {
      for (const s of listSessions(project.id)) {
        if (s.kind !== kind) continue;
        const label = `${s.title || ""} ${(s.cmdline || []).join(" ")}`;
        if (
          /start-editor-bridge|Editor \+ MCP|mcp-bridge|MCP bridge/i.test(label)
        ) {
          killSession(s.id);
        }
      }
    } else {
      killByProject(project.id, new Set([kind]));
    }
  }

  // After replacing our own sessions, refuse if the matching port is still bound.
  assertPortFreeForAction(project, action.id);

  const baseArgs = Array.isArray(action.args) ? action.args : [];
  let args = [...baseArgs, ...extraArgs];
  // If the preset only has --selfqa, allow callers to pass structured opts via extraArgs only.
  if (action.kind === "selfqa" && !args.some((a) => a === "--selfqa")) {
    args = [...buildSelfQaArgs({}), ...extraArgs];
  }
  // When script field already embeds args (pnpm --filter …), don't double-append
  // configured args that duplicate — still append explicit extraArgs via build.
  const command = buildActionCommand(
    project,
    action.script || "./script.sh",
    // script-field tokens carry their own args; only pass action.args+extra when
    // the script is a single path token (classic ./script.sh + args[] form).
    splitScriptField(action.script || "").length <= 1 ? args : extraArgs,
  );
  const lan = advertiseEnv(project);
  const webgl = (project.ports || []).find((p) => p.id === "webgl");
  const bridge = (project.ports || []).find((p) => p.id === "mcp-bridge");
  const env = {
    ...lan,
    ...(webgl?.port != null
      ? { UNITY_WEBGL_PORT: String(webgl.port) }
      : {}),
    ...(bridge?.port != null
      ? { UNITY_MCP_PORT: String(bridge.port) }
      : {}),
    ...action.env,
  };
  appendTrace(
    "info",
    `action ${project.id}/${action.id} advertise=${lan.HOMEBASE_ADVERTISE_HOST || "none"}`,
    "process",
  );
  const info = spawnShell({
    projectId: project.id,
    cwd: project.path,
    kind,
    title: action.label || action.id,
    command,
    env,
  });
  return {
    ...info,
    alive: true,
    label: info.title,
    cmdline: info.cmdline || command,
  };
}

/** Stop managed run/expo/ship/action/selfqa PTYs + pidfile + port listeners. Keep Shell tab PTYs. */
export function stopProject(project: Project): string[] {
  const killed = killByProject(
    project.id,
    new Set(["run", "expo", "ship", "action", "selfqa"]),
  );
  const pidFile = project.stateDir
    ? join(project.path, project.stateDir, "devall.pids")
    : join(project.path, "devall.pids");
  if (existsSync(pidFile)) {
    try {
      for (const line of readFileSync(pidFile, "utf8").split("\n")) {
        const pid = Number(line.trim());
        if (pid > 1) {
          try {
            process.kill(pid, "SIGTERM");
            killed.push(String(pid));
          } catch {
            /* ignore */
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  for (const p of project.ports || []) {
    try {
      killed.push(...killPortListeners(p.port));
    } catch (e) {
      appendTrace(
        "warn",
        `${project.id}: killPort ${p?.port} — ${
          e instanceof Error ? e.message : String(e)
        }`,
        "process",
      );
    }
  }
  return killed;
}
