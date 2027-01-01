import { app, authenticateWsToken, handleCursorMessage } from "./app";
import { isAppPinLocked } from "./app_pin";
import {
  bindHost,
  bindPort,
  loadProjects,
  readVersion,
} from "./config";
import { logError, logInfo, logWarn } from "./console_log";
import { compactLargeChats, flushAllChatWorkspaces, subscribeCursor } from "./cursor";
import { formatGeo, geoCached, normalizeIp, warmGeo } from "./geo";
import { PEER_IP_HEADER, requestOriginAllowed } from "./http";
import {
  attachSubscriber,
  detachSubscriber,
  resize,
  spawnShell,
  writeInput,
} from "./pty";
import { startSecurityMonitor } from "./security";
import { bootControlPlane } from "./boot_order";
import { readCursorSdkVersion } from "./cursor_sdk_version";
import { appendTrace } from "./trace";
import { viewHub } from "./view";
import {
  browserHubConnect,
  browserHubDisconnect,
  browserHubHandleMessage,
} from "./browser_session";

type WsData = {
  url: URL;
  headers: Headers;
  peerIp?: string;
  sessionId?: string;
  kind?: string;
  projectId?: string;
  sub?: { send: (payload: string | Buffer) => void };
  unsubCursor?: () => void;
  factoryFloorChat?: boolean;
  factoryFloorId?: string;
};

// Worker entries exit before root runtime bootstrap (sudo-askpass under
// /var/lib/homebased). SDK worker also gets a seat-writable HOMEBASE_RUNTIME.
// --egress-relay must be checked first: its argv still contains
// --cursor-sdk-worker after `--`, and matching that flag first would start
// the SDK worker as the sandbox's initial uid (root when homebased is root).
if (process.argv.includes("--egress-relay")) {
  await import("./egress_relay");
  process.exit(0);
}

if (process.argv.includes("--cursor-sdk-worker")) {
  const { runCursorSdkWorker } = await import("./cursor_sdk_worker");
  process.exit(await runCursorSdkWorker());
}

if (process.argv.includes("--view-worker")) {
  const { runViewWorker } = await import("./view_worker");
  process.exit(await runViewWorker());
}

const { VaultKeyError, hydrateCursorApiKeyFromVault, importCallbackAuthFromEnvIfNeeded } = await import(
  "./secrets_vault"
);
try {
  bootControlPlane();
} catch (err) {
  if (err instanceof VaultKeyError) process.exit(1);
  throw err;
}
try {
  hydrateCursorApiKeyFromVault();
  const imported = importCallbackAuthFromEnvIfNeeded();
  if (imported.envSet) {
    logWarn(
      imported.imported
        ? "Imported HOMEBASE_CALLBACK_AUTH into the encrypted vault. Remove it from the environment / .env — it is no longer used for webhook delivery."
        : "HOMEBASE_CALLBACK_AUTH is still set in the environment. Webhook delivery uses the Settings vault only — remove the env var from .env.",
      "boot",
    );
  }
} catch {
  /* vault optional at boot */
}
startSecurityMonitor();
try {
  const { startPresenceWindowManager } = await import("./presence_window");
  startPresenceWindowManager();
} catch {
  /* presence window optional at boot */
}

async function selfTest(): Promise<number> {
  try {
    const v = readVersion();
    loadProjects();
    let viewNote = "view=skipped";
    try {
      const { viewHub } = await import("./view");
      const probe = await viewHub.selfTestProbe();
      if (probe.skipped) {
        viewNote = `view=skipped session=${probe.sessionType || "?"} (${probe.error || "no display"})`;
      } else if (!probe.ok) {
        logError(
          `self-test view failed session=${probe.sessionType || "?"} err=${probe.error || "?"}`,
          { source: "boot" },
        );
        return 1;
      } else {
        viewNote = `view=ok session=${probe.sessionType || "?"} capture=${probe.sessionType === "wayland" ? "xwayland" : "x11"}`;
      }
    } catch (e) {
      logError(
        `self-test view probe error: ${e instanceof Error ? e.message : String(e)}`,
        { source: "boot" },
      );
      return 1;
    }
    const { spawnSync } = await import("node:child_process");
    const { coexistenceProblems } = await import("./remote_routes");
    const { PUBLIC_CLIENT_DNS } = await import("./wireguard");
    const ip = spawnSync("ip", ["-4", "route"], { encoding: "utf8", timeout: 3_000 });
    const ipMissing = (ip.error as { code?: string } | undefined)?.code === "ENOENT";
    const problems = coexistenceProblems({
      wgClientDns: PUBLIC_CLIENT_DNS,
      liveRoutes: ip.status === 0 ? ip.stdout || "" : "",
    });
    if (!ipMissing && (ip.error || ip.status !== 0)) {
      problems.push(
        `ip route failed: ${ip.error?.message || (ip.stderr || "").trim() || "no route table"}`,
      );
    }
    if (ipMissing) {
      logWarn("remote coexistence: ip is not installed; checked flags and DNS only", "boot");
    }
    if (problems.length) {
      logError(`remote coexistence: ${problems.join("; ")}`, { source: "boot" });
      return 1;
    }
    logInfo(`self-test ok version=${v} runtime=bun ${viewNote} coexistence=ok`, "boot");
    return 0;
  } catch (e) {
    logError(`self-test failed: ${e instanceof Error ? e.message : String(e)}`, {
      source: "boot",
    });
    return 1;
  }
}

if (
  process.env.HOMEBASE_SELF_TEST === "1" ||
  process.argv.includes("--self-test")
) {
  process.exit(await selfTest());
}

if (process.argv.includes("unlock")) {
  const { runUnlockCli } = await import("./cli_unlock");
  process.exit(await runUnlockCli(process.argv.slice(2)));
}

if (
  process.argv[2] === "remote" &&
  process.argv[3] === "tailscale" &&
  process.argv[4] === "login"
) {
  const { runTailscaleLoginCli } = await import("./tailscale");
  process.exit(await runTailscaleLoginCli());
}

if (process.argv[2] === "remote" && process.argv[3] === "install") {
  const which = process.argv[4];
  const { installTailscale } = await import("./tailscale");
  const { installWireguardPackages } = await import("./wireguard");
  const { installCloudflared } = await import("./cloudflare_tunnel");
  const run =
    which === "tailscale"
      ? installTailscale
      : which === "wireguard"
        ? installWireguardPackages
        : which === "cloudflared"
          ? installCloudflared
          : null;
  if (!run) {
    console.error("usage: homebase remote install tailscale|cloudflared|wireguard");
    process.exit(2);
  }
  const result = await run("sudo", (line) => console.log(line));
  if (!result.ok) {
    console.error(result.error || "install failed");
    if (result.manualCommand) console.error(result.manualCommand);
    process.exit(1);
  }
  console.log(result.already ? `already installed ${result.version || ""}`.trim() : "installed");
  process.exit(0);
}

try {
  const { migrateLegacyLockoutIfNeeded } = await import("./lockout_recovery");
  migrateLegacyLockoutIfNeeded();
} catch (e) {
  logWarn(
    `legacy lockout migration skipped: ${e instanceof Error ? e.message : String(e)}`,
    { source: "boot" },
  );
}

try {
  const { recoverInterruptedCallbacks } = await import("./cursor_jobs");
  const rec = await recoverInterruptedCallbacks();
  if (rec.recovered || rec.resumed || rec.expired || rec.lost) {
    logInfo(
      `pending callback recovery recovered=${rec.recovered} resumed=${rec.resumed} expired=${rec.expired} lost=${rec.lost}`,
      "boot",
    );
  }
} catch (e) {
  logWarn(
    `pending callback recovery failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

try {
  const { recoverInterruptedSelfQaCallbacks } = await import("./selfqa");
  const rec = await recoverInterruptedSelfQaCallbacks();
  if (rec.recovered || rec.expired || rec.lost) {
    logInfo(
      `selfqa callback recovery recovered=${rec.recovered} expired=${rec.expired} lost=${rec.lost}`,
      "boot",
    );
  }
} catch (e) {
  logWarn(
    `selfqa callback recovery failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

try {
  const { repairAllRegisteredProjects } = await import("./project_owner");
  const own = repairAllRegisteredProjects(loadProjects().values());
  if (own.repairedFiles > 0) {
    logInfo(
      `ownership repair projects=${own.projects} files=${own.repairedFiles}`,
      "boot",
    );
  }
} catch (e) {
  logWarn(
    `ownership repair at boot failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

try {
  const { sealAfterOwnershipRepair } = await import("./boot_order");
  await sealAfterOwnershipRepair();
} catch (e) {
  logWarn(
    `self-deploy seal after ownership repair failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

try {
  const { startBotRoutineScheduler } = await import("./bot_routines");
  startBotRoutineScheduler();
  logInfo("bot routine scheduler armed", "boot");
  // 1.26: git / email trigger polling (webhooks need no timer).
  const { startBotTriggerScheduler } = await import("./bot_triggers");
  startBotTriggerScheduler();
  // 1.26: load bot secrets so injected values join the central log redactor.
  await import("./bot_secrets");
  // 1.26: background workers report back when their runs settle.
  const { startBotWorkerWatcher } = await import("./bot_workers");
  await startBotWorkerWatcher();
  // 1.27 (B1): prove the approval hook is registered in the options bot runs get.
  // Drop expired run secrets (and any per-user copies) left by earlier runs.
  const { sweepRunHookSecrets } = await import("./internal_secrets");
  sweepRunHookSecrets();
  const { sweepAscTempDirs } = await import("./expo_eas");
  const sweptAsc = sweepAscTempDirs();
  if (sweptAsc) logInfo(`removed ${sweptAsc} stale App Store key temp dir(s)`, "boot");
  // H4: settle approved replays a restart cut off, and re-push undelivered failure notices.
  const { recoverReplayingCards } = await import("./unattended_approvals");
  const rr = recoverReplayingCards();
  if (rr.failed.length) logWarn(`approved replays cut off by restart: ${rr.failed.join(", ")}`, "boot");
  // Option (c): put back any repo-root hooks.json/mcp.json a crash left behind (no-op when none).
  const { recoverGitrootHooks } = await import("./bot_hook_gitroot");
  const rec = recoverGitrootHooks();
  if (rec.restored.length) logInfo(`restored gitroot hook backups: ${rec.restored.join(", ")}`, "boot");
  if (rec.problems.length) logWarn(`gitroot hook restore problems: ${rec.problems.join("; ")}`, "boot");
  // H9-PATH: resolve the system git once and (re)build the trusted git dir the SDK worker's PATH starts with.
  try {
    const { ensureTrustedGit } = await import("./trusted_git");
    const tg = ensureTrustedGit();
    logInfo(`trusted git ${tg.gitLink} -> ${tg.target}`, "boot");
    // The boot self-check below runs the same PATH guard a bot run does (git on PATH must be the
    // trusted one). Without this the check saw /usr/bin/git and reported the hook as not
    // registered, although every real run hardens PATH first (cursor.ts ensureSeatAgentEnv).
    const { hardenProcessEnvForSdk } = await import("./bot_hook_gitroot");
    const hard = hardenProcessEnvForSdk();
    if (hard.problem) logWarn(`could not put the trusted git first on PATH: ${hard.problem}`, "boot");
  } catch (e) {
    logWarn(`trusted git unavailable, bot runs will be refused: ${e instanceof Error ? e.message : String(e)}`, "boot");
  }
  const { selfCheckBotHooks } = await import("./bot_hooks");
  const hc = await selfCheckBotHooks();
  if (hc.ok) logInfo("bot approval hook registered (settingSources=[project], isolated hooks.json)", "boot");
  else logWarn(`BOT APPROVAL HOOK NOT REGISTERED — bot runs are refused: ${hc.problems.join("; ")}`, "boot");
} catch (e) {
  logWarn(
    `bot routine scheduler failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

try {
  // Team engine: follow-up scheduler + run hooks (double-check passes, teammate
  // replies). Armed at boot so follow-ups due after a restart still fire.
  const { startBotTeam } = await import("./bot_team");
  startBotTeam();
  logInfo("bot team engine armed", "boot");
} catch (e) {
  logWarn(
    `bot team engine failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

let stopCursorJobIdleSweeperOnExit: (() => void) | null = null;
try {
  const { startCursorJobIdleSweeper, stopCursorJobIdleSweeper } = await import("./cursor_jobs");
  startCursorJobIdleSweeper();
  stopCursorJobIdleSweeperOnExit = stopCursorJobIdleSweeper;
  logInfo("cursor job idle sweeper armed", "boot");
} catch (e) {
  logWarn(
    `cursor job idle sweeper failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

try {
  const {
    startSdkWorkerCapWatchdog,
    setSdkWorkerCapKillHandler,
    setSdkWorkerCapReliefHandler,
    loadSdkWorkerCapSettings,
    dropOlderScreenshotData,
  } = await import("./sdk_worker_cap");
  const { handleSdkWorkerCapKill, dropLoadedChatScreenshotData } = await import("./cursor");
  setSdkWorkerCapKillHandler((info) => handleSdkWorkerCapKill(info));
  setSdkWorkerCapReliefHandler(async () => {
    dropOlderScreenshotData();
    dropLoadedChatScreenshotData();
    const { dropBrowserScreenshotCache } = await import("./browser_session");
    dropBrowserScreenshotCache();
  });
  startSdkWorkerCapWatchdog();
  const cap = loadSdkWorkerCapSettings();
  logInfo(
    `sdk worker cap enabled=${cap.enabled} ram=${cap.ramMb}MB tools=${cap.toolsRamMb}MB chrome=${cap.chromeRamMb}MB hostReserve=${cap.hostReserveMb}MB cpu=${cap.cpuPercent}% hold=${Math.round(cap.cpuHoldMs / 60000)}min leftover=${Math.round(cap.leftoverHoldMs / 60000)}min`,
    "boot",
  );
} catch (e) {
  logWarn(
    `sdk worker cap failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

try {
  const { reconcileWireguardPeers } = await import("./wireguard");
  const wg = reconcileWireguardPeers();
  if (wg.configured && !wg.ok) {
    logWarn(`wireguard reconcile: ${wg.error || "peers were not synced"}`, "boot");
  }
} catch (e) {
  logWarn(
    `wireguard reconcile failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}
try {
  const { up } = await import("./tailscale");
  const ts = up();
  if (ts.error) logWarn(`tailscale: ${ts.error}`, "boot");
  else if (ts.url) logInfo(`remote access ${ts.url}`, "boot");
} catch (e) {
  logWarn(
    `tailscale boot failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

try {
  const { reconcileMcpWorkspaces } = await import("./workspace");
  const rec = reconcileMcpWorkspaces();
  if (rec.registered.length > 0) {
    logInfo(
      `mcp workspace reconcile registered=${rec.registered.map((p) => p.id).join(",")}`,
      "boot",
    );
  }
} catch (e) {
  logWarn(
    `mcp workspace reconcile failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

const hostname = bindHost();
const port = bindPort();

// Best-effort local CA for VPN/LAN HTTPS (iOS secure context). HTTP stays up for MCP.
try {
  const { ensureLocalTlsCerts } = await import("./tls_certs");
  const tls = ensureLocalTlsCerts();
  if (tls.ok && tls.created) {
    logInfo(`local TLS CA created under ${tls.dir}`, "boot");
  } else if (!tls.ok && tls.error) {
    logWarn(`local TLS certs: ${tls.error}`, "boot");
  }
} catch (e) {
  logWarn(
    `local TLS ensure skipped: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

try {
  compactLargeChats();
} catch (e) {
  appendTrace(
    "warn",
    `chat compact at boot failed: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

/** Strip client-spoofed peer header; inject Bun's real remote address. */
function withPeerIp(req: Request, peer: string | undefined): Request {
  const headers = new Headers(req.headers);
  headers.delete(PEER_IP_HEADER);
  if (peer) headers.set(PEER_IP_HEADER, peer);
  return new Request(req, { headers });
}

function peerFromServer(
  srv: { requestIP?: (req: Request) => { address: string } | null },
  req: Request,
): string {
  try {
    const addr = srv.requestIP?.(req)?.address;
    return normalizeIp(addr || undefined);
  } catch {
    return "unknown";
  }
}

function wsFields(data: WsData, extra?: Record<string, unknown>): Record<string, unknown> {
  const ip = data.peerIp || "unknown";
  warmGeo(ip);
  return {
    ip,
    geo: formatGeo(geoCached(ip)),
    path: data.url.pathname,
    kind: data.kind,
    project: data.projectId || data.url.searchParams.get("project") || undefined,
    session: data.sessionId,
    ...extra,
  };
}

function handleFetch(
  req: Request,
  srv: {
    requestIP?: (req: Request) => { address: string } | null;
    upgrade: (
      req: Request,
      opts: { data: WsData },
    ) => boolean;
  },
): Response | Promise<Response> | undefined {
  const peer = peerFromServer(srv, req);
  const url = new URL(req.url);
  if (url.pathname.startsWith("/ws/")) {
    if (!requestOriginAllowed(req, peer)) {
      logWarn("websocket origin rejected", {
        source: "ws",
        fields: { ip: peer, path: url.pathname },
      });
      return new Response("Forbidden origin", { status: 403 });
    }
    const upgraded = srv.upgrade(req, {
      data: { url, headers: req.headers, peerIp: peer },
    });
    if (upgraded) return undefined as unknown as Response;
    logWarn("websocket upgrade failed", {
      source: "ws",
      fields: { ip: peer, path: url.pathname },
    });
    return new Response("WebSocket upgrade failed", { status: 400 });
  }
  return app.fetch(withPeerIp(req, peer === "unknown" ? undefined : peer));
}

const websocketHandlers = {
    // VPN / iOS Safari can go quiet for minutes during long agent tool runs.
    // Bun's default 120s idle close drops the cursor socket mid-prompt.
    idleTimeout: 300,
    sendPings: true,
    async open(ws: import("bun").ServerWebSocket<WsData>) {
      const data = ws.data;
      const auth = await authenticateWsToken(data.url, data.headers);
      const ok = auth === true || (typeof auth === "object" && auth.ok);
      if (!ok) {
        logWarn("websocket auth rejected", {
          source: "ws",
          fields: wsFields(data, { reason: "unauthorized" }),
        });
        ws.close(4401, "missing_token:Unauthorized");
        return;
      }
      if (data.url.pathname === "/ws/pty") {
        const project = data.url.searchParams.get("project");
        if (!project) {
          logWarn("websocket pty missing project", {
            source: "ws",
            fields: wsFields(data),
          });
          ws.close(4400, "project required");
          return;
        }
        const proj = loadProjects().get(project);
        const cwd =
          data.url.searchParams.get("cwd") || proj?.path || process.cwd();
        const cols = Number(data.url.searchParams.get("cols") || 100);
        const rows = Number(data.url.searchParams.get("rows") || 36);
        const info = spawnShell({
          projectId: project,
          cwd,
          cols,
          rows,
          kind: "shell",
        });
        data.sessionId = info.id;
        data.kind = "pty";
        data.projectId = project;
        const sub = {
          send: (payload: string | Buffer) => {
            ws.send(payload);
          },
        };
        data.sub = sub;
        attachSubscriber(info.id, sub);
        logInfo("websocket open", {
          source: "ws",
          fields: wsFields(data, { cwd }),
        });
        return;
      }

      if (data.url.pathname.startsWith("/ws/session/")) {
        const sessionId = data.url.pathname.slice("/ws/session/".length);
        data.sessionId = sessionId;
        data.kind = "session";
        const sub = {
          send: (payload: string | Buffer) => {
            ws.send(payload);
          },
        };
        data.sub = sub;
        const info = attachSubscriber(sessionId, sub);
        if (!info) {
          logWarn("websocket session not found", {
            source: "ws",
            fields: wsFields(data),
          });
          ws.send(JSON.stringify({ type: "error", error: "session not found" }));
          ws.close(4404, "session not found");
          return;
        }
        data.projectId = info.projectId;
        logInfo("websocket open", { source: "ws", fields: wsFields(data) });
        return;
      }

      if (data.url.pathname === "/ws/view") {
        data.kind = "view";
        const clientWs = {
          send: (payload: string | Buffer | Uint8Array) => {
            ws.send(payload);
          },
        };
        (data as { viewWs?: typeof clientWs }).viewWs = clientWs;
        await viewHub.connect(clientWs);
        logInfo("websocket open", { source: "ws", fields: wsFields(data) });
        return;
      }

      if (data.url.pathname === "/ws/browser") {
        data.kind = "browser";
        const clientWs = {
          send: (payload: string | Buffer | Uint8Array) => {
            ws.send(payload);
          },
        };
        (data as { browserWs?: typeof clientWs }).browserWs = clientWs;
        await browserHubConnect(clientWs);
        logInfo("websocket open", { source: "ws", fields: wsFields(data) });
        return;
      }

      if (data.url.pathname === "/ws/cursor") {
        const project = data.url.searchParams.get("project");
        if (!project) {
          logWarn("websocket cursor missing project", {
            source: "ws",
            fields: wsFields(data),
          });
          ws.close(4400, "project required");
          return;
        }
        data.kind = "cursor";
        data.projectId = project;
        data.unsubCursor = subscribeCursor(project, (msg) =>
          ws.send(JSON.stringify(msg)),
        );
        handleCursorMessage(project, { type: "workspace" }, (msg) =>
          ws.send(JSON.stringify(msg)),
        );
        logInfo("websocket open", { source: "ws", fields: wsFields(data) });
        return;
      }

      if (data.url.pathname === "/ws/factory-floor-chat") {
        const floorId = data.url.searchParams.get("floor") || "";
        const botId = data.url.searchParams.get("bot") || "";
        const { getFloor } = await import("./factory/floors");
        const { findFactoryBot } = await import("./bots");
        const floor = floorId ? getFloor(floorId) : null;
        const bot = botId ? findFactoryBot(botId) : null;
        if (!floor || !bot || bot.factoryFloorId !== floor.id || !bot.projectId) {
          logWarn("websocket factory floor chat refused", {
            source: "ws",
            fields: wsFields(data),
          });
          ws.close(4404, "floor chat not found");
          return;
        }
        data.kind = "cursor";
        data.projectId = bot.projectId;
        data.factoryFloorChat = true;
        data.factoryFloorId = floor.id;
        data.unsubCursor = subscribeCursor(bot.projectId, (msg) =>
          ws.send(JSON.stringify(msg)),
        );
        handleCursorMessage(
          bot.projectId,
          { type: "workspace" },
          (msg) => ws.send(JSON.stringify(msg)),
          { fromFactoryFloor: true },
        );
        logInfo("websocket open", { source: "ws", fields: wsFields(data) });
        return;
      }

      logWarn("websocket unknown path", {
        source: "ws",
        fields: wsFields(data),
      });
      ws.close(4404, "unknown ws path");
    },
    async message(ws: import("bun").ServerWebSocket<WsData>, message: string | Buffer) {
      const data = ws.data;
      // App PIN lock: keep sessions/workers alive; reject commands until unlock
      // (clients must not hang waiting for delete/create acks).
      if (isAppPinLocked()) {
        try {
          let reqType = "";
          try {
            const raw =
              typeof message === "string"
                ? message
                : new TextDecoder().decode(message);
            reqType = String(
              (JSON.parse(raw) as { type?: string }).type || "",
            );
          } catch {
            /* ignore */
          }
          ws.send(
            JSON.stringify({
              type: "error",
              code: "pin_locked",
              detail: "App PIN required",
              ...(reqType ? { requestType: reqType } : {}),
            }),
          );
        } catch {
          /* ignore */
        }
        return;
      }
      const text =
        typeof message === "string"
          ? message
          : new TextDecoder().decode(message);
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(text) as Record<string, unknown>;
      } catch {
        logWarn("websocket bad json", {
          source: "ws",
          fields: wsFields(data, { bytes: text.length }),
        });
        return;
      }

      if (data.kind === "pty" || data.kind === "session") {
        const sid = data.sessionId;
        if (!sid) return;
        if (msg.type === "input") writeInput(sid, String(msg.data || ""));
        if (msg.type === "resize") {
          resize(sid, Number(msg.cols || 80), Number(msg.rows || 24));
        }
        return;
      }

      if (data.kind === "view") {
        const viewWs = (data as { viewWs?: { send: (d: string | Buffer | Uint8Array) => void } }).viewWs;
        if (viewWs) await viewHub.handleMessage(viewWs, msg);
        return;
      }

      if (data.kind === "browser") {
        const browserWs = (
          data as { browserWs?: { send: (d: string | Buffer | Uint8Array) => void } }
        ).browserWs;
        if (browserWs) await browserHubHandleMessage(browserWs, msg);
        return;
      }

      if (data.kind === "cursor" && data.projectId) {
        const t = String(msg.type || "");
        if (
          t === "send" ||
          t === "prompt" ||
          t === "abort" ||
          t === "cancel" ||
          t === "reset" ||
          t === "approve" ||
          t === "deny" ||
          t === "set_model"
        ) {
          logInfo(`cursor ${t}`, {
            source: "ws",
            fields: wsFields(data, {
              type: t,
              chatId: msg.chatId ? String(msg.chatId).slice(0, 16) : undefined,
            }),
          });
        }
        if (data.factoryFloorChat && data.factoryFloorId) {
          const tSend = String(msg.type || "");
          if (tSend === "send" || tSend === "prompt") {
            const { getFloor } = await import("./factory/floors");
            const floor = getFloor(data.factoryFloorId);
            if (floor?.paused) {
              ws.send(
                JSON.stringify({
                  type: "error",
                  error: "This Floor is paused. Resume to continue.",
                  chatId: String(msg.chatId || ""),
                  recoverable: true,
                }),
              );
              return;
            }
          }
        }
        handleCursorMessage(
          data.projectId,
          msg,
          (out) => ws.send(JSON.stringify(out)),
          data.factoryFloorChat ? { fromFactoryFloor: true } : undefined,
        );
      }
    },
    async close(ws: import("bun").ServerWebSocket<WsData>) {
      const data = ws.data;
      if (
        (data.kind === "pty" || data.kind === "session") &&
        data.sessionId &&
        data.sub
      ) {
        detachSubscriber(data.sessionId, data.sub);
      }
      if (data.kind === "view") {
        const viewWs = (data as { viewWs?: { send: (d: string | Buffer | Uint8Array) => void } }).viewWs;
        if (viewWs) await viewHub.disconnect(viewWs);
      }
      if (data.kind === "browser") {
        const browserWs = (
          data as {
            browserWs?: {
              send: (d: string | Buffer | Uint8Array) => void;
              __browserId?: number;
            };
          }
        ).browserWs;
        if (browserWs) await browserHubDisconnect(browserWs);
      }
      if (data.kind === "cursor") data.unsubCursor?.();
      if (data.kind) {
        logInfo("websocket close", { source: "ws", fields: wsFields(data) });
      }
    },
};

const server = Bun.serve<WsData>({
  hostname,
  port,
  fetch(req, srv) {
    return handleFetch(req, srv) as Response;
  },
  websocket: websocketHandlers,
});

let httpsServer: ReturnType<typeof Bun.serve> | null = null;
try {
  const { httpsPort, loadTlsServeMaterial } = await import("./tls_certs");
  const mat = loadTlsServeMaterial();
  const hp = httpsPort();
  if (mat && hp > 0) {
    httpsServer = Bun.serve<WsData>({
      hostname,
      port: hp,
      tls: { key: mat.key, cert: mat.cert },
      fetch(req, srv) {
        return handleFetch(req, srv) as Response;
      },
      websocket: websocketHandlers,
    });
    logInfo(`Home Base HTTPS listening on ${hostname}:${hp}`, "boot");
  }
} catch (e) {
  logWarn(
    `HTTPS listener skipped: ${e instanceof Error ? e.message : String(e)}`,
    "boot",
  );
}

// View IPC used to surface unhandledRejections ("worker closed") that exited
// the process and bounced systemd — keep the API up even if a subsystem faults.
process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  appendTrace("error", `unhandledRejection: ${msg}`, "boot");
});
process.on("uncaughtException", (err) => {
  appendTrace("error", `uncaughtException: ${err.message}`, "boot");
});

// Deploy / systemctl stop must not drop in-flight chat bubbles (only prompts
// used to survive because saves ran at send + finally). Flush before exit.
let shuttingDown = false;
function gracefulExit(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    stopCursorJobIdleSweeperOnExit?.();
  } catch {
    /* ignore */
  }
  try {
    flushAllChatWorkspaces();
  } catch {
    /* ignore */
  }
  appendTrace("info", `shutdown flush complete (${signal})`, "boot");
  try {
    server.stop(true);
  } catch {
    /* ignore */
  }
  try {
    httpsServer?.stop(true);
  } catch {
    /* ignore */
  }
  process.exit(0);
}
process.on("SIGTERM", () => gracefulExit("SIGTERM"));
process.on("SIGINT", () => gracefulExit("SIGINT"));

const cursorSdkVersion = readCursorSdkVersion() ?? "unknown";
logInfo(
  `Home Base Bun listening on ${hostname}:${port} v${readVersion()} cursor-sdk ${cursorSdkVersion}` +
    (httpsServer ? ` (+ HTTPS :${httpsServer.port})` : ""),
  "boot",
);
appendTrace(
  "info",
  `Home Base Bun listening on ${hostname}:${port} v${readVersion()} cursor-sdk ${cursorSdkVersion}` +
    (httpsServer ? ` (+ HTTPS :${httpsServer.port})` : ""),
  "boot",
);

// Cloud Agents key check runs only when a key is already readable on this host.
// It is a GET /v1/agents?limit=1. It never launches an agent.
void (async () => {
  try {
    const { loadCursorApiKey } = await import("./secrets_vault");
    if (!loadCursorApiKey()) return;
    const { runCloudAgentKeyCheck } = await import("./cloud_agents");
    await runCloudAgentKeyCheck();
  } catch {
    /* a failed check must not take down boot */
  }
})();
void server;
void httpsServer;
