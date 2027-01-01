import { Hono } from "hono";
import { getBotHookPublicStatus } from "./bot_hooks";
import { readCursorSdkVersion } from "./cursor_sdk_version";
import { registerFactoryPhase3Routes } from "./factory/phase3_routes";
import { registerFactoryRoutes } from "./factory/routes";
import { registerDesktopNotifyRoutes } from "./desktop_notify_routes";
import { registerMcpDebugAccessRoutes } from "./mcp_debug_access_routes";
import { z } from "zod";
import {
  appPinStatus,
  clearAppPin,
  importAppPin,
  lockAppPin,
  markAppPinAway,
  markAppPinPresent,
  setAppPin,
  setAppPinAwayGraceMs,
  setAppPinIdleMs,
  unlockAppPin,
} from "./app_pin";
import {
  HttpError,
  JWT_TTL_SEC,
  authStatusPayload,
  bearerFromHeader,
  bootstrapPassword,
  changePassword,
  issueJwt,
  lockoutStatus,
  loginWithPassword,
  passwordIsSet,
  verifyAccessToken,
} from "./auth";
import {
  getPolicy,
  listPending,
  resolveApproval,
  requestApproval,
  setPolicy,
  verifySecret,
} from "./approvals";
import {
  bindPort,
  isBackupBinary,
  listPresets,
  loadProjects,
  readVersion,
  readBuildInfo,
  upsertProjectFromInput,
  statHostPath,
} from "./config";
import { removeRegisteredProject } from "./project_remove";
import {
  clearCloudflareTunnel,
  cloudflareStatus,
  configureCloudflareToken,
  installCloudflared,
  startCloudflareTunnel,
  stopCloudflareTunnel,
  updateCloudflareHostname,
  clientConfig as cloudflareClientConfig,
  down as cloudflareDown,
  status as cloudflareRouteStatus,
  up as cloudflareUp,
} from "./cloudflare_tunnel";
import {
  speechTranscribeStatus,
  transcribeAudio,
} from "./speech_transcribe";
import {
  ensureLocalTlsCerts,
  httpsPort,
  readCaCertPem,
  tlsMaterialPresent,
  tlsStatusPublic,
} from "./tls_certs";
import {
  acceptLegal,
  legalPublic,
  requireLegalAccepted,
} from "./legal_state";
import {
  loadOnboarding,
  resetOnboardingForReplay,
  saveOnboarding,
} from "./onboarding_state";
import {
  clearCallbackAuth,
  clearCursorApiKey,
  getCallbackAuthMeta,
  getCursorCredentialsMeta,
  setCallbackAuth,
  setCursorApiKey,
  callbackAuthEnvSet,
} from "./secrets_vault";
import {
  identityPublic,
  saveIdentity,
} from "./server_identity";
import { hardReset, softReset } from "./system_reset";
import { accessHosts } from "./network";
import {
  clientWorkspace,
  createChat,
  cursorConfigured,
  deleteChat,
  getChatMessageFull,
  handleCursorMessage,
  listChatSummaries,
  listModels,
  subscribeCursor,
} from "./cursor";
import {
  CLEAR_ALL_WORD,
  ClearScopeError,
  clearChats,
  defaultClearDeps,
  previewClearChats,
} from "./chat_clear";
import {
  BotChatClearError,
  CLEAR_BOT_MESSAGES_WORD,
  clearBotMessages,
  previewClearBotMessages,
} from "./bot_chat_clear";
import {
  clearDeployProgress,
  readDeployProgress,
  writeDeployProgress,
  type DeployPhase,
} from "./deploy_progress";
import {
  OPEN_CHAT_TTL_MS,
  OpenChatsError,
  reportOpenChats,
} from "./open_chats";
import {
  FormaError,
  formaStatus,
  previewPngPath,
  renderFormaPreview,
  setFormaEnabled,
  startFormaInstall,
} from "./forma";
import { basename, dirname } from "node:path";
import {
  attachmentDisposition,
  createEntry,
  deleteEntry,
  listDir,
  MAX_UPLOAD_BYTES,
  readFile,
  renameEntry,
  resolveDownload,
  skippedDirNames,
  uploadFile,
  writeFile,
} from "./files";
import { logInfo } from "./console_log";
import { formatGeo, geoCached, normalizeIp, warmGeo } from "./geo";
import { evaluateLocalSeatPasswordBypass } from "./local_seat";
import {
  deleteAccessWidget,
  getAccessWidget,
  invokeAccessWidget,
  listAccessWidgets,
  upsertAccessWidget,
} from "./home_access";
import {
  addBotMemory,
  botChatSend,
  createBot,
  createBotGroup,
  deleteBot,
  deleteBotGroup,
  deleteBotSection,
  forgetBotMemory,
  getBot,
  getBotGroup,
  getBotsLevelMeta,
  getBotsSettings,
  listBotMemory,
  refuseSecretMemory,
  isFactoryBotTarget,
  isFloorManagerTarget,
  isFloorManagerWorkspacePath,
  listBotRoster,
  setBotsSettings,
  setPrimaryBot,
  updateBot,
  updateBotGroup,
  upsertBotSection,
} from "./bots";
import { cloudAgentsHealth, registerCloudAgentRoutes } from "./cloud_agents";
import {
  authorizeContingency,
  contingencyStatus,
  executeContingency,
  revokeContingencyTicket,
  setContingencyScript,
  unlockContingencyScriptEdit,
} from "./contingency";
import {
  armVision,
  disarmVision,
  visionArmStatus,
  visionStatus,
} from "./vision";
import {
  PEER_IP_HEADER,
  assertSameOrigin,
  clientIp,
  clientUserAgent,
  cookieSecure,
  jsonError,
  readJson,
  requireAuth,
} from "./http";
import {
  applySessionCookies,
  assertCsrf,
  clearSessionCookies,
  csrfRequired,
  ensureCsrfCookie,
} from "./session_cookie";
import { mintWsTicket, redeemWsTicket } from "./ws_tickets";
import { readDailyLogs } from "./logging";
import {
  clearRead,
  listNotifications,
  markRead,
  pushNotification,
} from "./notifications";
import { projectPublic, runAction, stopProject, tailLogs } from "./process";
import { setCursorOnDemand, startCursorPlanCheckout } from "./cursor_spending";
import { usageOverview, writePlanOverride } from "./usage_stats";
import {
  interruptSession,
  killSession,
  listSessions,
} from "./pty";
import { requestLogMiddleware } from "./request_log";
import {
  isLocalhostBrowser,
  mdnsHostname,
  requireLocalhostBrowser,
  shareHide,
  shareRedeem,
  shareReveal,
  shareStatus,
} from "./share";
import { tryServeStatic } from "./static";
import {
  allowSudoUse,
  clearPersistentSudo,
  clearSudo,
  denySudoUse,
  releaseSudoPassword,
  requestSudoPrompt,
  setPersistentSudo,
  setSudo,
  sudoStatus,
} from "./sudo";
import { noteSuspiciousRequest } from "./security";
import { seatToolHealth } from "./shell_env";
import {
  journalLines,
  restartHomebased,
  restartWireguard,
  systemStatus,
} from "./system";
import { appendTrace, listTrace } from "./trace";
import {
  discoverSessionType,
  discoverX11Env,
  viewStatusAsync,
  x11AuthorityKind,
} from "./view";
import {
  addWireguardClient,
  adoptWireguard,
  getWireguardClientConfig,
  installWireguardPackages,
  removeWireguardClient,
  restartWireguardIface,
  setupWireguard,
  startWireguard,
  stopWireguard,
  uninstallWireguard,
  updateWireguardEndpoint,
  wireguardHealthSummary,
  wireguardStatus,
} from "./wireguard";
import { selectRoute, type RouteId, type RouteStatus } from "./remote_routes";
import { isAcceptedAccessHost } from "./remote_hosts";
import {
  clientConfig as tailscaleClientConfig,
  down as tailscaleDown,
  setAdvertiseLan,
  status as tailscaleRouteStatus,
  up as tailscaleUp,
  beginTailscaleLogin,
  installTailscale,
  tailscaleLoginStatus,
} from "./tailscale";
import {
  clientConfig as wireguardClientConfig,
  down as wireguardDown,
  status as wireguardRouteStatus,
  up as wireguardUp,
} from "./wireguard";

export const app = new Hono();

/** Set session cookies and include csrfToken in the JSON body (token kept for CLI). */
function sessionResponse(
  c: import("hono").Context,
  session: Record<string, unknown> & { token: string; expiresAt: number },
) {
  const { csrfToken } = applySessionCookies(
    c,
    session.token,
    session.expiresAt,
    cookieSecure(c),
  );
  return c.json({ ok: true, ...session, csrfToken });
}

app.onError((err, c) => jsonError(c, err));
app.use("*", requestLogMiddleware);

/** MCP Bearer tokens must not call the human Web GUI API. */
app.use("/api/*", async (c, next) => {
  const auth = c.req.header("authorization") || "";
  const q = c.req.query("token") || "";
  const looksMcp =
    /bearer\s+hb_mcp_/i.test(auth) || q.startsWith("hb_mcp_");
  if (looksMcp) {
    const { recordActivity } = await import("./activity_audit");
    const { desktopNotify } = await import("./desktop_notify");
    const { pushNotification } = await import("./notifications");
    const { recordSecurityEvent } = await import("./security_log");
    const ip = clientIp(c);
    const ua = clientUserAgent(c);
    const path = c.req.path;
    // Wrong surface for a (possibly valid) MCP token — notify and 403, but do
    // NOT bump MCP fail counts / lockedUntil. Only /mcp auth failures lock out.
    recordSecurityEvent({
      event: "mcp_token_on_web_api",
      source: "mcp",
      result: "info",
      ip,
      userAgent: ua,
      path,
      status: 403,
      message: "MCP token presented on Web GUI API — rejected without lockout bump",
    });
    recordActivity({
      source: "auth",
      kind: "mcp_blocked_from_web",
      summary: `MCP token rejected on Web API ${c.req.method} ${path}`,
      peerIp: ip,
    });
    pushNotification(
      "MCP token blocked from Web GUI",
      `An MCP Bearer tried to call ${path} from ${ip}. Web GUI is for humans only.`,
      { level: "error", category: "security", meta: { ip, path } },
    );
    desktopNotify(
      "MCP blocked from Web GUI",
      `Token used on ${path} from ${ip}`,
      {
        urgency: "normal",
        replaceKey: `mcp-web:${ip}`,
        dedupeKey: `mcp-web:${ip}`,
        dedupeMs: 60_000,
        expireMs: 5_000,
        event: "mcp.token_misuse",
      },
    );
    throw new HttpError(403, {
      code: "mcp_not_for_web",
      message:
        "MCP tokens cannot access the Web GUI API. Use /mcp only. Password/PIN gate the human UI.",
    });
  }
  await next();
});

/** Double-submit CSRF for cookie-authenticated state changes. Bearer clients skip. */
app.use("/api/*", async (c, next) => {
  const hasBearer = Boolean(bearerFromHeader(c.req.header("authorization")));
  if (csrfRequired(c, hasBearer)) {
    assertSameOrigin(c);
    assertCsrf(c);
  }
  await next();
});

registerMcpDebugAccessRoutes(app);
registerDesktopNotifyRoutes(app);

async function hasSession(c: import("hono").Context): Promise<boolean> {
  try {
    await requireAuth(c, { allowPinLocked: true });
    return true;
  } catch {
    return false;
  }
}

app.get("/api/health", async (c) => {
  const https = tlsMaterialPresent() ? httpsPort() : 0;
  const access = accessHosts(bindPort(), {
    httpsPort: https > 0 ? https : null,
  });
  const authed = await hasSession(c);
  // Login and setup read /api/auth/status and /api/legal, not /api/health.
  // Logged-out health is only status + version. Everything else needs a session.
  if (!authed) return c.json({ ok: true, version: readVersion() });
  const identity = identityPublic();
  return c.json({
    ok: true,
    passwordSet: passwordIsSet(),
    model: (process.env.CURSOR_MODEL || "").trim() || null,
    jwtTtlSec: JWT_TTL_SEC,
    version: readVersion(),
    backup: isBackupBinary(),
    runtime: "bun",
    displayName: identity.displayName,
    vpnHost: access.vpnHost,
    advertiseHost: access.advertiseHost,
    port: access.port,
    httpsPort: access.httpsPort,
    urls: access.urls,
    wireguard: wireguardHealthSummary(),
    tools: seatToolHealth(),
    x11Auth: x11AuthorityKind(discoverX11Env().xauthority),
    sessionType: discoverSessionType(),
    callbackAuthEnvSet: callbackAuthEnvSet(),
    botApprovalHook: getBotHookPublicStatus(),
    cloudAgents: cloudAgentsHealth(),
    cursorSdk: readCursorSdkVersion(),
    cursorConfigured: cursorConfigured(),
    lanHost: access.lanHost,
  });
});

app.get("/api/server/identity", async (c) => {
  const pub = identityPublic();
  if (await hasSession(c)) return c.json(pub);
  const { ownerGuess: _ownerGuess, ...rest } = pub;
  return c.json(rest);
});

app.post("/api/server/identity", async (c) => {
  await requireAuth(c);
  const body = z.object({ displayName: z.string().min(1).max(64) }).parse(await readJson(c));
  try {
    return c.json({ ok: true, ...saveIdentity(body.displayName), ...identityPublic() });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.get("/api/version", (c) =>
  c.json({
    version: readVersion(),
    backup: isBackupBinary(),
    botApprovalHook: getBotHookPublicStatus(),
    cursorSdk: readCursorSdkVersion(),
    ...readBuildInfo(),
  }),
);

/** Public: SPA polls during deploy / restart (no auth — bar must work on Login too). */
app.get("/api/deploy/progress", (c) => {
  return c.json({ ok: true, ...readDeployProgress() });
});

app.get("/api/system/status", async (c) => {
  await requireAuth(c);
  return c.json(systemStatus());
});

app.get("/api/sdk-worker-cap", async (c) => {
  await requireAuth(c);
  const { publicSdkWorkerCapSettings } = await import("./sdk_worker_cap");
  return c.json({ ok: true, ...publicSdkWorkerCapSettings() });
});

app.post("/api/sdk-worker-cap", async (c) => {
  assertSameOrigin(c);
  await requireAuth(c);
  const body = z
    .object({
      enabled: z.boolean().optional(),
      ramMb: z.number().optional(),
      toolsRamMb: z.number().optional(),
      chromeRamMb: z.number().optional(),
      hostReserveMb: z.number().optional(),
      cpuPercent: z.number().optional(),
      cpuHoldMs: z.number().optional(),
      leftoverHoldMs: z.number().optional(),
    })
    .parse(await readJson(c));
  const { saveSdkWorkerCapSettings, publicSdkWorkerCapSettings } = await import("./sdk_worker_cap");
  saveSdkWorkerCapSettings(body);
  return c.json({ ok: true, ...publicSdkWorkerCapSettings() });
});

app.post("/api/system/restart/homebased", async (c) => {
  await requireAuth(c);
  return c.json(restartHomebased());
});

app.post("/api/system/restart/wireguard", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ iface: z.string().nullable().optional() })
    .parse(await readJson(c));
  return c.json(restartWireguard(body.iface ?? null));
});

app.get("/api/wireguard/status", async (c) => {
  await requireAuth(c);
  return c.json(await wireguardStatus());
});

app.post("/api/wireguard/install", async (c) => {
  await requireAuth(c);
  const result = await installWireguardPackages("pkexec");
  if (!result.ok) {
    throw new HttpError(500, [result.error, result.manualCommand].filter(Boolean).join("\n") || "WireGuard install failed");
  }
  return c.json({ ok: true, already: result.already, version: result.version, script: result.script });
});

app.post("/api/wireguard/setup", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      endpoint: z.string().optional(),
      listenPort: z.number().int().min(1024).max(65535).optional(),
      iface: z.string().optional(),
      clientName: z.string().optional(),
      vpnCidr: z.string().optional(),
      force: z.boolean().optional(),
      rotateServerKey: z.literal(true).optional(),
    })
    .parse(await readJson(c));
  return c.json(await setupWireguard(body));
});

app.post("/api/wireguard/adopt", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      iface: z.string().optional(),
      endpoint: z.string().optional(),
    })
    .parse(await readJson(c));
  return c.json(await adoptWireguard(body));
});

app.post("/api/wireguard/start", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ iface: z.string().optional() })
    .parse(await readJson(c));
  return c.json(startWireguard(body.iface));
});

app.post("/api/wireguard/stop", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ iface: z.string().optional() })
    .parse(await readJson(c));
  return c.json(stopWireguard(body.iface));
});

app.post("/api/wireguard/restart", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ iface: z.string().optional() })
    .parse(await readJson(c));
  return c.json(restartWireguardIface(body.iface));
});

app.post("/api/wireguard/clients", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      name: z.string().optional(),
      rotateId: z.string().optional(),
    })
    .parse(await readJson(c));
  return c.json(await addWireguardClient(body));
});

app.get("/api/wireguard/clients/:id/config", async (c) => {
  await requireAuth(c);
  return c.json(await getWireguardClientConfig(c.req.param("id")));
});

app.delete("/api/wireguard/clients/:id", async (c) => {
  await requireAuth(c);
  return c.json(removeWireguardClient(c.req.param("id")));
});

app.post("/api/wireguard/endpoint", async (c) => {
  await requireAuth(c);
  const body = z.object({ endpoint: z.string() }).parse(await readJson(c));
  return c.json(updateWireguardEndpoint(body.endpoint));
});

function caughtRoute(id: RouteId, fn: () => RouteStatus): RouteStatus {
  try {
    return fn();
  } catch (err) {
    return {
      id,
      installed: false,
      up: false,
      url: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

app.get("/api/remote-access", async (c) => {
  await requireAuth(c);
  const tailscale = caughtRoute("tailscale", () => tailscaleRouteStatus());
  const wireguard = caughtRoute("wireguard", () => wireguardRouteStatus());
  const cloudflare = caughtRoute("cloudflare", () => cloudflareRouteStatus());
  const choice = selectRoute({ tailscale, wireguard, cloudflare });
  const magicDns =
    "magicDns" in tailscale && typeof tailscale.magicDns === "string"
      ? tailscale.magicDns
      : null;
  return c.json({
    ok: true,
    selected: choice.selected,
    url: choice.url,
    errors: choice.errors,
    remoteUrl: tailscale.url,
    serveUrl: "serveUrl" in tailscale ? tailscale.serveUrl : null,
    hostAccepted: magicDns ? isAcceptedAccessHost(magicDns) : false,
    tailscale,
    wireguard,
    cloudflare,
  });
});

function ndjsonInstall(
  run: (onLine: (line: string) => void) => Promise<{ ok: boolean; error: string | null; script: string; manualCommand: string; already: boolean; version: string | null; output: string }>,
): Response {
  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      const send = (obj: unknown) => controller.enqueue(enc.encode(`${JSON.stringify(obj)}\n`));
      try {
        const result = await run((line) => send({ line }));
        send({ done: true, ...result });
      } catch (err) {
        send({ done: true, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson" } });
}

app.post("/api/remote-access/tailscale/install", async (c) => {
  await requireAuth(c);
  return ndjsonInstall((onLine) => installTailscale("pkexec", onLine));
});

app.post("/api/remote-access/wireguard/install", async (c) => {
  await requireAuth(c);
  return ndjsonInstall((onLine) => installWireguardPackages("pkexec", onLine));
});

app.post("/api/remote-access/tailscale/login", async (c) => {
  await requireAuth(c);
  return c.json(await beginTailscaleLogin());
});

app.get("/api/remote-access/tailscale/login", async (c) => {
  await requireAuth(c);
  return c.json(tailscaleLoginStatus());
});

app.post("/api/remote-access/tailscale/up", async (c) => {
  await requireAuth(c);
  const result = tailscaleUp();
  if (result.installed && result.error) throw new HttpError(500, result.error);
  return c.json(result);
});

app.post("/api/remote-access/tailscale/down", async (c) => {
  await requireAuth(c);
  const result = tailscaleDown();
  if (result.error) throw new HttpError(500, result.error);
  return c.json(result);
});

app.post("/api/remote-access/tailscale/routes", async (c) => {
  await requireAuth(c);
  const body = z.object({ advertiseLan: z.boolean() }).parse(await readJson(c));
  const result = setAdvertiseLan(body.advertiseLan);
  if (result.installed && result.error) throw new HttpError(500, result.error);
  return c.json(result);
});

app.get("/api/remote-access/tailscale/config", async (c) => {
  await requireAuth(c);
  const config = tailscaleClientConfig();
  if (config.error) throw new HttpError(409, config.error);
  return c.json(config);
});

app.post("/api/remote-access/wireguard/up", async (c) => {
  await requireAuth(c);
  const result = wireguardUp();
  if (result.error) throw new HttpError(500, result.error);
  return c.json(result);
});

app.post("/api/remote-access/wireguard/down", async (c) => {
  await requireAuth(c);
  const result = wireguardDown();
  if (result.error) throw new HttpError(500, result.error);
  return c.json(result);
});

app.get("/api/remote-access/wireguard/config", async (c) => {
  await requireAuth(c);
  const config = await wireguardClientConfig();
  if (config.error) throw new HttpError(409, config.error);
  return c.json(config);
});

app.post("/api/remote-access/cloudflare/up", async (c) => {
  await requireAuth(c);
  const result = cloudflareUp();
  if (result.error) throw new HttpError(500, result.error);
  return c.json(result);
});

app.post("/api/remote-access/cloudflare/down", async (c) => {
  await requireAuth(c);
  const result = cloudflareDown();
  if (result.error) throw new HttpError(500, result.error);
  return c.json(result);
});

app.get("/api/remote-access/cloudflare/config", async (c) => {
  await requireAuth(c);
  const config = cloudflareClientConfig();
  if (config.error) throw new HttpError(409, config.error);
  return c.json(config);
});

app.post("/api/wireguard/uninstall", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      confirm: z.literal(true),
      removePackages: z.boolean().optional(),
      iface: z.string().optional(),
    })
    .parse(await readJson(c));
  return c.json(
    uninstallWireguard({
      removePackages: body.removePackages,
      iface: body.iface,
    }),
  );
});

app.get("/api/auth/status", (c) => {
  const local = isLocalhostBrowser(c.req.raw.headers);
  const socketIp = normalizeIp(c.req.header(PEER_IP_HEADER) || "");
  const payload = authStatusPayload(local);
  const locked = Boolean((payload.lockout as { locked?: boolean })?.locked);
  const localSeatRecovery =
    locked &&
    evaluateLocalSeatPasswordBypass({
      socketIp,
      headers: c.req.raw.headers,
    }).ok;
  return c.json({
    ...payload,
    lockout: { ...(payload.lockout as object), localSeatRecovery },
    legal: legalPublic(),
  });
});

/** Public — Terms / Privacy acceptance status for this install. */
app.get("/api/legal", (c) => c.json(legalPublic()));

/** Record acceptance of current doc version (no auth — install-level gate). */
app.post("/api/legal/accept", async (c) => {
  const body = z
    .object({ version: z.string().min(1).max(32) })
    .parse(await readJson(c));
  return c.json(acceptLegal(body.version));
});

app.post("/api/login", async (c) => {
  assertSameOrigin(c);
  const body = z.object({ password: z.string() }).parse(await readJson(c));
  const ip = clientIp(c);
  const socketIp = normalizeIp(c.req.header(PEER_IP_HEADER) || "");
  const localSeat = evaluateLocalSeatPasswordBypass({
    socketIp,
    headers: c.req.raw.headers,
  }).ok;
  warmGeo(ip);
  const session = await loginWithPassword(body.password, ip, {
    userAgent: clientUserAgent(c),
    path: "/api/login",
    localSeat,
    socketIp,
  });
  logInfo("login ok", {
    source: "auth",
    fields: { ip, geo: formatGeo(geoCached(ip)), ttlSec: JWT_TTL_SEC },
  });
  try {
    const { recordActivity } = await import("./activity_audit");
    const { upsertPresence } = await import("./presence");
    const { desktopNotify } = await import("./desktop_notify");
    recordActivity({
      source: "auth",
      kind: "login_ok",
      summary: `Web GUI login from ${ip}`,
      peerIp: ip,
    });
    const { isLocalPeerIp } = await import("./presence");
    const local = isLocalPeerIp(ip);
    // Seat-local human (loopback OR this host's LAN/VPN self-IP) is tracked quietly.
    // Presence window only opens for true remotes.
    upsertPresence({
      id: `web:${ip}`,
      kind: "human",
      name: local ? "You" : "Person",
      label: local ? "Signed in · this device" : "Signed in · remote",
      peerIp: ip === "unknown" ? undefined : ip,
      mood: "listening",
      bubble: local
        ? "Using Home Base in the browser"
        : "Using Home Base remotely",
      announce: !local,
    });
    // Remote login: one quiet toast (presence join may also fire; long dedupe collapses it).
    if (!local) {
      desktopNotify("Remote sign-in", ip, {
        urgency: "low",
        replaceKey: `login:${ip}`,
        dedupeKey: `login:${ip}`,
        dedupeMs: 180_000,
        expireMs: 4_000,
      });
    }
  } catch {
    /* ignore */
  }
  return sessionResponse(c, session);
});

app.post("/api/auth/bootstrap", async (c) => {
  assertSameOrigin(c);
  requireLocalhostBrowser(c.req.raw.headers);
  requireLegalAccepted();
  const body = z.object({ password: z.string() }).parse(await readJson(c));
  bootstrapPassword(body.password);
  const session = await issueJwt({ kind: "session" });
  return sessionResponse(c, session);
});

app.post("/api/auth/password", async (c) => {
  assertSameOrigin(c);
  await requireAuth(c);
  requireLocalhostBrowser(c.req.raw.headers);
  const body = z
    .object({ password: z.string(), currentPassword: z.string() })
    .parse(await readJson(c));
  changePassword(body.password, body.currentPassword);
  const { revokeAllMcpTokens } = await import("./mcp_server");
  revokeAllMcpTokens();
  const session = await issueJwt({ kind: "session" });
  return sessionResponse(c, session);
});

app.get("/api/auth/session", async (c) => {
  try {
    const claims = await requireAuth(c, { allowPinLocked: true });
    const exp = Number(claims.exp) || 0;
    const csrfToken = ensureCsrfCookie(c, exp, cookieSecure(c));
    return c.json({
      authenticated: true,
      expiresAt: exp,
      expiresIn: Math.max(0, exp - Math.floor(Date.now() / 1000)),
      csrfToken,
      scope: "session",
    });
  } catch {
    return c.json({ authenticated: false });
  }
});

app.post("/api/logout", async (c) => {
  // Cookie clients need a valid CSRF header (middleware). Bearer may logout too.
  const { revokeSessionJti } = await import("./session_revoke");
  try {
    const claims = await requireAuth(c, { allowPinLocked: true });
    const jti = typeof claims.jti === "string" ? claims.jti : "";
    const exp = Number(claims.exp) || 0;
    revokeSessionJti(jti, exp);
  } catch {
    /* still clear cookies so a stale browser session is dropped */
  }
  clearSessionCookies(c);
  return c.json({ ok: true });
});

app.post("/api/ws-ticket", async (c) => {
  const claims = await requireAuth(c, { allowPinLocked: true });
  const minted = mintWsTicket(claims);
  return c.json({
    ticket: minted.ticket,
    expiresAt: minted.expiresAt,
    expiresIn: minted.expiresIn,
    kind: String(claims.kind || "session"),
  });
});

app.get("/api/lockout", (c) => {
  const st = lockoutStatus({
    ip: clientIp(c),
    userAgent: clientUserAgent(c),
    path: "/api/lockout",
  });
  const socketIp = normalizeIp(c.req.header(PEER_IP_HEADER) || "");
  const localSeatRecovery =
    st.locked &&
    evaluateLocalSeatPasswordBypass({
      socketIp,
      headers: c.req.raw.headers,
    }).ok;
  return c.json({ ...st, localSeatRecovery });
});

app.get("/api/app-pin/status", async (c) => {
  await requireAuth(c, { allowPinLocked: true });
  return c.json(appPinStatus());
});

app.post("/api/app-pin/lock", async (c) => {
  await requireAuth(c, { allowPinLocked: true });
  return c.json({ ok: true, ...lockAppPin() });
});

app.post("/api/app-pin/unlock", async (c) => {
  assertSameOrigin(c);
  await requireAuth(c, { allowPinLocked: true });
  const body = z.object({ pin: z.string() }).parse(await readJson(c));
  return c.json({
    ok: true,
    ...unlockAppPin(body.pin, clientIp(c), {
      userAgent: clientUserAgent(c),
      path: "/api/app-pin/unlock",
    }),
  });
});

app.post("/api/app-pin/set", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      pin: z.string(),
      currentPin: z.string().optional(),
    })
    .parse(await readJson(c));
  return c.json({ ok: true, ...setAppPin(body.pin, body.currentPin) });
});

app.post("/api/app-pin/clear", async (c) => {
  await requireAuth(c);
  const body = z.object({ currentPin: z.string() }).parse(await readJson(c));
  return c.json({ ok: true, ...clearAppPin(body.currentPin) });
});

app.post("/api/app-pin/idle", async (c) => {
  await requireAuth(c);
  const body = z.object({ idleMs: z.number() }).parse(await readJson(c));
  return c.json({ ok: true, ...setAppPinIdleMs(body.idleMs) });
});

// Away grace: the server stamps the hide time and latches the lock once it
// passes, so a throttled/frozen background tab cannot keep the gate open.
// Plain requireAuth: a locked session can neither report away/present nor
// change the grace.
app.post("/api/app-pin/away", async (c) => {
  assertSameOrigin(c);
  await requireAuth(c);
  return c.json({ ok: true, ...markAppPinAway() });
});

app.post("/api/app-pin/present", async (c) => {
  assertSameOrigin(c);
  await requireAuth(c);
  return c.json({ ok: true, ...markAppPinPresent() });
});

app.post("/api/app-pin/away-grace", async (c) => {
  assertSameOrigin(c);
  await requireAuth(c);
  const body = z.object({ awayGraceMs: z.unknown() }).parse(await readJson(c));
  return c.json({ ok: true, ...setAppPinAwayGraceMs(body.awayGraceMs) });
});

app.post("/api/app-pin/import", async (c) => {
  await requireAuth(c, { allowPinLocked: true });
  const body = z
    .object({
      salt: z.string(),
      hash: z.string(),
      idleMs: z.number().optional(),
    })
    .parse(await readJson(c));
  return c.json({ ok: true, ...importAppPin(body) });
});

app.get("/api/share/status", async (c) => {
  await requireAuth(c);
  requireLocalhostBrowser(c.req.raw.headers);
  return c.json(shareStatus());
});

app.post("/api/share/reveal", async (c) => {
  await requireAuth(c);
  requireLocalhostBrowser(c.req.raw.headers);
  const body = z
    .object({ port: z.number(), protocol: z.string() })
    .parse(await readJson(c));
  return c.json(shareReveal(body.port, body.protocol));
});

app.post("/api/share/hide", async (c) => {
  await requireAuth(c);
  requireLocalhostBrowser(c.req.raw.headers);
  return c.json(shareHide());
});

app.post("/api/share/redeem", async (c) => {
  const body = z.object({ shareId: z.string() }).parse(await readJson(c));
  const session = await shareRedeem(body.shareId);
  return sessionResponse(c, session);
});

app.get("/api/share/hostname", async (c) => {
  await requireAuth(c);
  requireLocalhostBrowser(c.req.raw.headers);
  return c.json({ hostname: mdnsHostname() });
});

app.get("/api/projects", async (c) => {
  await requireAuth(c);
  const projects = await Promise.all(
    [...loadProjects().values()].map((p) => projectPublic(p)),
  );
  return c.json({ projects });
});

app.get("/api/presets", async (c) => {
  await requireAuth(c);
  return c.json({ presets: listPresets() });
});

app.get("/api/fs/host-stat", async (c) => {
  await requireAuth(c);
  const path = String(c.req.query("path") || "");
  return c.json(statHostPath(path));
});

/** Browse child dirs under folder-link allow roots (dirs only; denied hidden). */
app.get("/api/fs/folder-browse", async (c) => {
  await requireAuth(c);
  const { browseFolders, FolderLinkError } = await import("./folder_link");
  try {
    return c.json(browseFolders(String(c.req.query("path") || "")));
  } catch (e) {
    if (e instanceof FolderLinkError) {
      throw new HttpError(e.status, e.message);
    }
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

/** Search directory names under folder-link allow roots (bounded depth/count/time). */
app.get("/api/fs/folder-search", async (c) => {
  await requireAuth(c);
  const { searchFolders, FolderLinkError } = await import("./folder_link");
  try {
    const q = String(c.req.query("q") || c.req.query("query") || "");
    const maxDepth = c.req.query("maxDepth")
      ? Number(c.req.query("maxDepth"))
      : undefined;
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : undefined;
    return c.json(searchFolders(q, { maxDepth, limit }));
  } catch (e) {
    if (e instanceof FolderLinkError) {
      throw new HttpError(e.status, e.message);
    }
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

/**
 * Link an existing host folder into Work in place (no copy/move/chown).
 * Unlink via DELETE /api/projects/:projectId (registration only; files untouched).
 */
app.post("/api/projects/link", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      path: z.string().min(1),
      name: z.string().optional(),
      id: z.string().optional(),
      preset: z.string().optional(),
    })
    .parse(await readJson(c));
  const { linkFolderInPlace, FolderLinkError } = await import("./folder_link");
  try {
    const project = linkFolderInPlace(body);
    return c.json({ ok: true, project: await projectPublic(project) });
  } catch (e) {
    if (e instanceof FolderLinkError) {
      throw new HttpError(
        e.status,
        e.existingProjectId
          ? { error: e.message, existingProjectId: e.existingProjectId }
          : e.message,
      );
    }
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.post("/api/projects", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      path: z.string().min(1),
      preset: z.string().optional(),
      id: z.string().optional(),
      name: z.string().optional(),
      ports: z.array(z.unknown()).optional(),
      actions: z.array(z.unknown()).optional(),
    })
    .parse(await readJson(c));
  try {
    const project = upsertProjectFromInput(body);
    return c.json({ ok: true, project: await projectPublic(project) });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.post("/api/workspaces/create", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      parentPath: z.string().min(1),
      folderName: z.string().min(1),
      displayName: z.string().optional(),
    })
    .parse(await readJson(c));
  const { createHumanWorkspace } = await import("./workspace");
  try {
    const project = createHumanWorkspace(body);
    return c.json({ ok: true, project: await projectPublic(project) });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.get("/api/github/status", async (c) => {
  await requireAuth(c);
  const { githubAuthStatus } = await import("./github");
  return c.json(githubAuthStatus());
});

app.get("/api/unity/status", async (c) => {
  await requireAuth(c);
  const { unityStatus } = await import("./unity");
  return c.json(await unityStatus());
});

app.get("/api/git-github", async (c) => {
  await requireAuth(c);
  const {
    gitEnvCheck,
    loadOperatorGitSettings,
  } = await import("./operator_git_env");
  const { githubAuthStatus } = await import("./github");
  const env = gitEnvCheck();
  const settings = loadOperatorGitSettings();
  const auth = githubAuthStatus();
  return c.json({
    ok: true,
    settings,
    env,
    auth: auth.data || null,
  });
});

app.post("/api/git-github/settings", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ useOperatorLoginEnv: z.boolean() })
    .parse(await readJson(c));
  const { saveOperatorGitSettings, gitEnvCheck } = await import(
    "./operator_git_env"
  );
  const settings = saveOperatorGitSettings({
    useOperatorLoginEnv: body.useOperatorLoginEnv,
  });
  return c.json({ ok: true, settings, env: gitEnvCheck() });
});

app.post("/api/git-github/setup-git", async (c) => {
  await requireAuth(c);
  const { runGhAuthSetupGit } = await import("./operator_git_env");
  const result = runGhAuthSetupGit();
  if (!result.ok) throw new HttpError(400, result.error || "setup-git failed");
  return c.json(result);
});

app.post("/api/git-github/test", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ projectId: z.string().optional() })
    .parse((await readJson(c).catch(() => ({}))) || {});
  const { testGitGithubConnection } = await import("./operator_git_env");
  return c.json(testGitGithubConnection(body));
});

app.post("/api/git-github/signin", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ projectId: z.string().optional() })
    .parse((await readJson(c).catch(() => ({}))) || {});
  const { openGuidedGitShell } = await import("./operator_git_env");
  const result = await openGuidedGitShell({
    kind: "signin",
    projectId: body.projectId,
  });
  if (!result.ok) throw new HttpError(400, result.error || "signin failed");
  return c.json(result);
});

app.post("/api/git-github/install", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      projectId: z.string().optional(),
      confirm: z.boolean(),
    })
    .parse(await readJson(c));
  const { openGuidedGitShell, gitEnvCheck } = await import("./operator_git_env");
  if (!body.confirm) {
    const env = gitEnvCheck();
    return c.json({
      ok: false,
      error: "confirm: true required (never silent sudo)",
      install: env.install,
      hint: env.install?.hint || env.hint,
    });
  }
  const result = await openGuidedGitShell({
    kind: "install",
    projectId: body.projectId,
    confirmInstall: true,
  });
  if (!result.ok) throw new HttpError(400, result.error || "install failed");
  return c.json(result);
});

app.get("/api/github/repos", async (c) => {
  await requireAuth(c);
  const { listGithubRepos } = await import("./github");
  const search = c.req.query("search") || undefined;
  const limit = Number(c.req.query("limit") || 30);
  const result = listGithubRepos({ search, limit, surface: "gui" });
  if (!result.ok) throw new HttpError(400, result.error || "list repos failed");
  return c.json({ ok: true, ...result.data });
});

app.post("/api/workspaces/clone-github", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      repo: z.string().min(1),
      workspaceName: z.string().optional(),
      branch: z.string().optional(),
    })
    .parse(await readJson(c));
  const { cloneGithubWorkspace } = await import("./github");
  const result = cloneGithubWorkspace({ ...body, surface: "gui" });
  if (!result.ok) throw new HttpError(400, result.error || "clone failed");
  const project = result.data?.project as import("./config").Project | undefined;
  return c.json({
    ok: true,
    ...result.data,
    project: project ? await projectPublic(project) : undefined,
  });
});

app.post("/api/projects/:projectId/github/connect", async (c) => {
  await requireAuth(c);
  const projectId = c.req.param("projectId");
  const body = z
    .object({
      repo: z.string().min(1),
      setUpstream: z.boolean().optional(),
    })
    .parse(await readJson(c));
  const { connectWorkspaceToGithub } = await import("./github");
  const result = connectWorkspaceToGithub({
    projectId,
    repo: body.repo,
    setUpstream: body.setUpstream === true,
    surface: "gui",
  });
  if (!result.ok) throw new HttpError(400, result.error || "connect failed");
  return c.json({ ok: true, ...result.data });
});

app.post("/api/projects/:projectId/github/create-repo", async (c) => {
  await requireAuth(c);
  const projectId = c.req.param("projectId");
  const body = z
    .object({
      name: z.string().optional(),
      visibility: z.enum(["private", "public"]).optional(),
      confirm: z.boolean(),
    })
    .parse(await readJson(c));
  const { createGithubRepoFromWorkspace } = await import("./github");
  const result = createGithubRepoFromWorkspace({
    projectId,
    name: body.name,
    visibility: body.visibility || "private",
    confirm: body.confirm === true,
    surface: "gui",
  });
  if (!result.ok) throw new HttpError(400, result.error || "create repo failed");
  return c.json({ ok: true, ...result.data });
});

app.patch("/api/projects/:projectId", async (c) => {
  await requireAuth(c);
  const id = c.req.param("projectId");
  const existing = loadProjects().get(id);
  if (!existing) throw new HttpError(404, "Project not found");
  const body = z
    .object({
      path: z.string().optional(),
      name: z.string().optional(),
      ports: z.array(z.unknown()).optional(),
      actions: z.array(z.unknown()).optional(),
      preset: z.string().optional(),
    })
    .parse(await readJson(c));
  try {
    const project = upsertProjectFromInput({
      path: body.path || existing.path,
      id,
      name: body.name || existing.name,
      preset: body.preset,
      ports: body.ports,
      actions: body.actions,
    });
    return c.json({ ok: true, project: await projectPublic(project) });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.delete("/api/projects/:projectId", async (c) => {
  await requireAuth(c);
  const result = removeRegisteredProject(c.req.param("projectId"));
  if (!result.ok) {
    const status = result.error === "cannot remove the Home Base project" ? 400 : 404;
    throw new HttpError(status, result.error || "Project not found");
  }
  return c.json(result);
});

app.get("/api/cursor/credentials", async (c) => {
  await requireAuth(c);
  // hint is a first/last-4 placeholder only — never the decrypted key
  const meta = getCursorCredentialsMeta();
  const { cursorApiKeyDiagnostics } = await import("./secrets_vault");
  return c.json({
    configured: meta.configured || cursorConfigured(),
    hint: meta.hint,
    source: meta.source,
    keyLoaded: meta.keyLoaded,
    envSet: meta.envSet,
    diagnostics: cursorApiKeyDiagnostics(),
  });
});

app.post("/api/cursor/credentials", async (c) => {
  await requireAuth(c);
  const body = z.object({ apiKey: z.string().min(1) }).parse(await readJson(c));
  return c.json(setCursorApiKey(body.apiKey));
});

/** Probe exchange for the vault key or a candidate paste (never echoes the key). */
app.post("/api/cursor/credentials/probe", async (c) => {
  await requireAuth(c);
  const body = z.object({ apiKey: z.string().optional() }).parse(await readJson(c).catch(() => ({})));
  const { probeCursorApiKeyExchange } = await import("./secrets_vault");
  return c.json(await probeCursorApiKeyExchange(body.apiKey));
});

app.delete("/api/cursor/credentials", async (c) => {
  await requireAuth(c);
  return c.json(clearCursorApiKey());
});

app.get("/api/callback-auth", async (c) => {
  await requireAuth(c);
  return c.json(getCallbackAuthMeta());
});

app.post("/api/callback-auth", async (c) => {
  await requireAuth(c);
  const body = z.object({ value: z.string().min(1) }).parse(await readJson(c));
  return c.json(setCallbackAuth(body.value));
});

app.delete("/api/callback-auth", async (c) => {
  await requireAuth(c);
  return c.json(clearCallbackAuth());
});

app.get("/api/callback-url", async (c) => {
  await requireAuth(c);
  const { getDefaultCallbackUrlMeta } = await import("./cursor_callbacks");
  return c.json(getDefaultCallbackUrlMeta());
});

app.post("/api/callback-url", async (c) => {
  await requireAuth(c);
  const body = z.object({ url: z.string().min(1) }).parse(await readJson(c));
  const {
    setDefaultCallbackUrl,
    getDefaultCallbackUrlMeta,
  } = await import("./cursor_callbacks");
  try {
    setDefaultCallbackUrl(body.url);
    return c.json(getDefaultCallbackUrlMeta());
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.delete("/api/callback-url", async (c) => {
  await requireAuth(c);
  const {
    clearDefaultCallbackUrl,
    getDefaultCallbackUrlMeta,
  } = await import("./cursor_callbacks");
  clearDefaultCallbackUrl();
  return c.json(getDefaultCallbackUrlMeta());
});

app.get("/api/webhooks/health", async (c) => {
  await requireAuth(c);
  const {
    listWebhookHealth,
    webhookHealthHasFailures,
  } = await import("./cursor_jobs");
  const limit = Number(c.req.query("limit") || 40);
  const rows = listWebhookHealth(limit);
  return c.json({
    rows,
    hasFailures: webhookHealthHasFailures(),
  });
});

app.post("/api/webhooks/test-ping", async (c) => {
  await requireAuth(c);
  let body: { callbackUrl?: string } = {};
  try {
    body = z
      .object({ callbackUrl: z.string().optional() })
      .parse(await readJson(c));
  } catch {
    body = {};
  }
  const { sendWebhookTestPing } = await import("./cursor_jobs");
  const result = await sendWebhookTestPing({
    callbackUrl: body.callbackUrl,
  });
  return c.json(result);
});

app.get("/api/usage", async (c) => {
  await requireAuth(c);
  const force = c.req.query("refresh") === "1";
  return c.json(await usageOverview({ force }));
});

app.put("/api/usage/plan", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      family: z
        .enum([
          "auto",
          "x_subscription",
          "legacy_cursor",
          "request_based",
          "unknown",
        ])
        .default("auto"),
      tier: z
        .enum([
          "free",
          "plus",
          "premium",
          "super",
          "ultra",
          "hobby",
          "start",
          "pro",
          "pro_plus",
          "teams",
          "teams_standard",
          "teams_premium",
          "enterprise",
          "unknown",
        ])
        .nullable()
        .optional(),
    })
    .parse(await c.req.json());
  writePlanOverride({
    family: body.family,
    tier: body.family === "auto" ? null : body.tier ?? null,
  });
  return c.json(await usageOverview({ force: true }));
});

app.post("/api/usage/on-demand", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      mode: z.enum(["disabled", "fixed", "unlimited"]),
      dollars: z.number().int().min(1).max(100_000).optional(),
    })
    .parse(await readJson(c));
  if (body.mode === "fixed" && body.dollars == null) {
    throw new HttpError(400, "Enter a monthly limit.");
  }
  try {
    const spending = await setCursorOnDemand(body);
    return c.json({ ok: true, spending });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.post("/api/usage/plan-checkout", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      tier: z.enum(["pro", "pro_plus", "ultra"]),
    })
    .parse(await readJson(c));
  try {
    return c.json({ ok: true, ...(await startCursorPlanCheckout(body.tier)) });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.get("/api/onboarding", async (c) => {
  await requireAuth(c);
  return c.json(loadOnboarding());
});

app.post("/api/onboarding", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      complete: z.boolean().optional(),
      skippedRemote: z.boolean().optional(),
      remoteMode: z
        .enum(["wireguard", "cloudflare"])
        .nullable()
        .optional(),
      replay: z.boolean().optional(),
    })
    .parse(await readJson(c));
  if (body.replay) return c.json(resetOnboardingForReplay());
  const { replay: _r, ...patch } = body;
  return c.json(saveOnboarding(patch));
});

app.post("/api/system/reset", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      mode: z.enum(["soft", "hard"]),
      confirm: z.string().optional(),
    })
    .parse(await readJson(c));
  if (body.mode === "hard") {
    requireLocalhostBrowser(c.req.raw.headers);
    if ((body.confirm || "").trim().toUpperCase() !== "ERASE") {
      throw new HttpError(400, 'Type ERASE to confirm full erase');
    }
    return c.json(hardReset());
  }
  return c.json(softReset());
});

app.get("/api/cloudflare/status", async (c) => {
  await requireAuth(c);
  return c.json(cloudflareStatus());
});

app.post("/api/cloudflare/install", async (c) => {
  await requireAuth(c);
  const result = await installCloudflared("pkexec");
  if (!result.ok) {
    throw new HttpError(500, [result.error, result.manualCommand].filter(Boolean).join("\n") || "cloudflared install failed");
  }
  return c.json({ ok: true, already: result.already, version: result.version, script: result.script });
});

app.post("/api/cloudflare/configure", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      token: z.string().min(1),
      hostname: z.string().optional(),
      tunnelName: z.string().optional(),
    })
    .parse(await readJson(c));
  return c.json(configureCloudflareToken(body));
});

app.post("/api/cloudflare/hostname", async (c) => {
  await requireAuth(c);
  const body = z.object({ hostname: z.string().min(1) }).parse(await readJson(c));
  return c.json(updateCloudflareHostname(body.hostname));
});

app.post("/api/cloudflare/start", async (c) => {
  await requireAuth(c);
  return c.json(startCloudflareTunnel());
});

app.post("/api/cloudflare/stop", async (c) => {
  await requireAuth(c);
  return c.json(stopCloudflareTunnel());
});

app.post("/api/cloudflare/clear", async (c) => {
  await requireAuth(c);
  return c.json(clearCloudflareTunnel());
});

/** Local CA / VPN HTTPS status (public — needed before trust). */
app.get("/api/tls/status", (c) => c.json(tlsStatusPublic()));

/** Download Home Base Local CA over HTTP so iOS can trust before opening HTTPS. */
app.get("/api/tls/ca.crt", (c) => {
  const pem = readCaCertPem();
  if (!pem) {
    throw new HttpError(404, {
      code: "tls_ca_missing",
      message:
        "Local CA not generated yet. Run ./build.sh --setup (or Settings → regenerate TLS).",
    });
  }
  return new Response(pem, {
    status: 200,
    headers: {
      "Content-Type": "application/x-x509-ca-cert",
      "Content-Disposition": 'attachment; filename="homebase-local-ca.crt"',
      "Cache-Control": "no-store",
    },
  });
});

/** Ensure / regenerate local CA + server cert (auth). Keys stay in .runtime/tls. */
app.post("/api/tls/ensure", async (c) => {
  await requireAuth(c);
  let force = false;
  try {
    const body = z
      .object({ force: z.boolean().optional() })
      .parse(await readJson(c));
    force = !!body.force;
  } catch {
    /* empty body ok */
  }
  const result = ensureLocalTlsCerts({ force });
  return c.json({ ...result, ...tlsStatusPublic() });
});

/** Server OpenAI transcription — PRIMARY Talk mic path on iOS/WebKit. */
app.get("/api/speech/status", async (c) => {
  await requireAuth(c);
  return c.json(speechTranscribeStatus());
});

app.post("/api/speech/transcribe", async (c) => {
  await requireAuth(c);
  let form: Awaited<ReturnType<typeof c.req.parseBody>>;
  try {
    form = await c.req.parseBody({ all: true });
  } catch {
    throw new HttpError(400, {
      code: "bad_multipart",
      message: "Expected multipart audio upload",
    });
  }
  const file = form["file"] ?? form["audio"];
  if (!file || typeof file === "string") {
    throw new HttpError(400, {
      code: "missing_audio",
      message: "Missing audio file field (file)",
    });
  }
  const blob = file as File;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const result = await transcribeAudio({
    bytes,
    mime: blob.type || undefined,
    filename: blob.name || undefined,
    language: typeof form["language"] === "string" ? form["language"] : "en",
  });
  return c.json(result);
});

app.get("/api/projects/:projectId", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  return c.json(await projectPublic(p));
});

app.post("/api/projects/:projectId/fix-ownership", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const { repairProjectOwnership, projectOwnershipHealth } = await import(
    "./project_owner"
  );
  const repair = repairProjectOwnership(p.path);
  const ownership = projectOwnershipHealth(p.path);
  return c.json({ ok: ownership.ok, repair, ownership });
});

app.post("/api/projects/:projectId/action", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const body = z
    .object({
      actionId: z.string(),
      extraArgs: z.array(z.string()).optional(),
      callbackUrl: z.string().optional(),
      callbackAuth: z.string().optional(),
      goal: z.string().optional(),
      cycles: z.number().optional(),
      maxMinutes: z.number().optional(),
      testers: z.union([z.number(), z.literal("any")]).optional(),
      dryRun: z.boolean().optional(),
    })
    .parse(await readJson(c));
  try {
    return c.json(
      await runAction(p, body.actionId, {
        extraArgs: body.extraArgs || [],
        callbackUrl: body.callbackUrl,
        callbackAuth: body.callbackAuth,
        selfqa: {
          goal: body.goal,
          cycles: body.cycles,
          maxMinutes: body.maxMinutes,
          testers: body.testers,
          dryRun: body.dryRun,
        },
      }),
    );
  } catch (e) {
    // Never let action failures take down the request worker — surface as HTTP.
    const msg = e instanceof Error ? e.message : String(e);
    const status =
      /not found|unknown action|needs restartAction|escapes project|too deep|not supported|already has an active|already in use|script not found|run failed|exited with code/i.test(
        msg,
      )
        ? 400
        : 500;
    throw new HttpError(status, msg);
  }
});

app.get("/api/projects/:projectId/selfqa", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const { getSelfQa } = await import("./selfqa");
  return c.json(getSelfQa(p.id));
});

app.post("/api/projects/:projectId/selfqa", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const body = z
    .object({
      goal: z.string().optional(),
      cycles: z.number().optional(),
      maxMinutes: z.number().optional(),
      testers: z.union([z.number(), z.literal("any")]).optional(),
      dryRun: z.boolean().optional(),
      callbackUrl: z.string().optional(),
      callbackAuth: z.string().optional(),
    })
    .parse(await readJson(c).catch(() => ({})));
  const { startSelfQa, getSelfQa } = await import("./selfqa");
  try {
    const started = await startSelfQa({
      projectId: p.id,
      goal: body.goal,
      cycles: body.cycles,
      maxMinutes: body.maxMinutes,
      testers: body.testers,
      dryRun: body.dryRun,
      callbackUrl: body.callbackUrl,
      callbackAuth: body.callbackAuth,
      source: "web",
    });
    return c.json({ ok: true, selfqa: started, status: getSelfQa(p.id) });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.post("/api/projects/:projectId/selfqa/stop", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const { cancelSelfQa, getSelfQa } = await import("./selfqa");
  const stopped = cancelSelfQa(p.id);
  return c.json({
    ok: true,
    killed: stopped.killed,
    selfqa: stopped.selfqa,
    status: getSelfQa(p.id),
  });
});

app.get("/api/projects/:projectId/cursor-jobs", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const { listCursorJobs } = await import("./cursor_jobs");
  const jobs = listCursorJobs(50).filter((j) => j.projectId === p.id);
  return c.json({ jobs });
});

app.post("/api/projects/:projectId/cursor-jobs/:jobId/cancel", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const jobId = c.req.param("jobId");
  const { cancelCursorJob } = await import("./cursor_jobs");
  try {
    const job = await cancelCursorJob({ projectId: p.id, jobId });
    return c.json({ ok: true, job });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.post("/api/projects/:projectId/cursor-jobs/:jobId/dismiss", async (c) => {
  const claims = await requireHumanApprovalsAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const { dismissCursorJob } = await import("./cursor_jobs");
  const res = dismissCursorJob(p.id, c.req.param("jobId"), String(claims.sub || "admin"));
  if (!res.ok) throw new HttpError(res.httpStatus, res.error);
  return c.json({ ok: true, job: res.job });
});

app.post("/api/projects/:projectId/cursor-jobs/:jobId/undismiss", async (c) => {
  const claims = await requireHumanApprovalsAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const { undismissCursorJob } = await import("./cursor_jobs");
  const res = undismissCursorJob(p.id, c.req.param("jobId"), String(claims.sub || "admin"));
  if (!res.ok) throw new HttpError(res.httpStatus, res.error);
  return c.json({ ok: true, job: res.job });
});

app.post("/api/projects/:projectId/cursor-jobs/:jobId/checklist/verify", async (c) => {
  const claims = await requireHumanApprovalsAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const body = (await c.req.json().catch(() => ({}))) as {
    itemId?: string;
    verdict?: string;
    evidence?: string;
  };
  const { verifyChecklistItem } = await import("./cursor_jobs");
  const res = verifyChecklistItem(p.id, c.req.param("jobId"), {
    itemId: String(body.itemId || ""),
    verdict: String(body.verdict || ""),
    evidence: String(body.evidence || ""),
    verifiedBy: String(claims.sub || "admin"),
  });
  if (!res.ok) throw new HttpError(res.httpStatus, res.error);
  return c.json({ ok: true, job: res.job });
});

app.get("/api/projects/:projectId/cursor-jobs/:jobId", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const { getCursorJob } = await import("./cursor_jobs");
  const job = getCursorJob(c.req.param("jobId"), { detail: c.req.query("detail") === "1" });
  if (!job || job.projectId !== p.id) throw new HttpError(404, "Job not found");
  return c.json({ job });
});

app.get("/api/recursive/settings", async (c) => {
  await requireAuth(c);
  const { loadRecursiveSettings, DEFAULT_SETTINGS } = await import("./recursive/settings");
  return c.json({ settings: loadRecursiveSettings(), defaults: DEFAULT_SETTINGS });
});

app.put("/api/recursive/settings", async (c) => {
  await requireAuth(c);
  const { loadRecursiveSettings, mergeRecursiveSettings, saveRecursiveSettings } = await import("./recursive/settings");
  const body = await c.req.json().catch(() => null);
  try {
    const next = mergeRecursiveSettings(loadRecursiveSettings(), body);
    saveRecursiveSettings(next);
    return c.json({ ok: true, settings: next });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.get("/api/projects/:projectId/cursor-jobs/:jobId/checklist", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const { getRecursiveChecklistView } = await import("./cursor_jobs");
  const view = getRecursiveChecklistView(c.req.param("jobId"), p.id);
  if (!view.ok) throw new HttpError(404, view.error);
  return c.json(view);
});

app.post("/api/projects/:projectId/cursor-jobs/:jobId/checklist/approve", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const { approveRecursiveChecklist, getRecursiveChecklistView } = await import("./cursor_jobs");
  const jobId = c.req.param("jobId");
  const view = getRecursiveChecklistView(jobId, p.id);
  if (!view.ok) throw new HttpError(404, view.error);
  const body = (await c.req.json().catch(() => ({}))) as {
    items?: Array<{ id?: string; text: string; kind?: string; criterionId?: string }>;
    allowedPaths?: string[];
  };
  const res = approveRecursiveChecklist(
    jobId,
    Array.isArray(body.items) ? { items: body.items, allowedPaths: Array.isArray(body.allowedPaths) ? body.allowedPaths.map(String) : undefined } : undefined,
  );
  if (!res.ok) throw new HttpError(400, res.error || "could not approve");
  return c.json({ ok: true });
});

// --- Recursive mode: AC12 post-exit actions + AC16 correction offers. HUMAN-ONLY (web session auth); no MCP tool. ---
async function recursiveJobRoute(c: Parameters<typeof requireAuth>[0]) {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId") || "");
  if (!p) throw new HttpError(404, "Project not found");
  return p;
}

app.post("/api/projects/:projectId/cursor-jobs/:jobId/recheck", async (c) => {
  const p = await recursiveJobRoute(c);
  const { recheckRecursiveJob } = await import("./cursor_jobs");
  const res = recheckRecursiveJob(c.req.param("jobId"), p.id);
  if (!res.ok) throw new HttpError(400, res.error || "could not re-run the check");
  return c.json({ ok: true });
});

app.post("/api/projects/:projectId/cursor-jobs/:jobId/force-done", async (c) => {
  const p = await recursiveJobRoute(c);
  const body = (await c.req.json().catch(() => ({}))) as { confirm?: boolean };
  const { forceDoneRecursiveJob } = await import("./cursor_jobs");
  const res = forceDoneRecursiveJob(c.req.param("jobId"), p.id, body.confirm === true);
  if (!res.ok) throw new HttpError(400, res.error || "could not force done");
  return c.json({ ok: true });
});

app.post("/api/projects/:projectId/cursor-jobs/:jobId/checklist/edit", async (c) => {
  const p = await recursiveJobRoute(c);
  const body = (await c.req.json().catch(() => ({}))) as {
    items?: Array<{ id?: string; text: string; kind?: string; criterionId?: string }>;
    allowedPaths?: string[];
  };
  if (!Array.isArray(body.items)) throw new HttpError(400, "items is required");
  const { editFinishedRecursiveChecklist } = await import("./cursor_jobs");
  const res = editFinishedRecursiveChecklist(c.req.param("jobId"), p.id, {
    items: body.items,
    allowedPaths: Array.isArray(body.allowedPaths) ? body.allowedPaths.map(String) : undefined,
  });
  if (!res.ok) throw new HttpError(400, res.error || "could not edit the checklist");
  return c.json({ ok: true });
});

app.post("/api/projects/:projectId/recursive-offers/:offerId/accept", async (c) => {
  const p = await recursiveJobRoute(c);
  const body = (await c.req.json().catch(() => ({}))) as { target?: string; text?: string };
  const { acceptCorrectionOffer } = await import("./cursor_jobs");
  const res = acceptCorrectionOffer(p.id, c.req.param("offerId"), {
    target: body.target === "checklist" ? "checklist" : body.target === "profile" ? "profile" : ("" as "profile"),
    text: typeof body.text === "string" ? body.text : undefined,
  });
  if (!res.ok) throw new HttpError(400, res.error || "could not save the check");
  return c.json({ ok: true, savedTo: res.savedTo });
});

app.post("/api/projects/:projectId/recursive-offers/:offerId/decline", async (c) => {
  const p = await recursiveJobRoute(c);
  const { declineCorrectionOffer } = await import("./cursor_jobs");
  const res = declineCorrectionOffer(p.id, c.req.param("offerId"));
  if (!res.ok) throw new HttpError(400, res.error || "could not decline");
  return c.json({ ok: true });
});

// Hidden holdout scenarios. HUMAN-ONLY. Add and list only; removal is not available.
app.get("/api/projects/:projectId/recursive-holdouts", async (c) => {
  const p = await recursiveJobRoute(c);
  const { listHoldoutScenarios } = await import("./recursive/holdout");
  try {
    const scenarios = listHoldoutScenarios(p.id, { checkout: p.path });
    return c.json({ scenarios });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.post("/api/projects/:projectId/recursive-holdouts", async (c) => {
  const p = await recursiveJobRoute(c);
  const body = await c.req.json().catch(() => null);
  const { addHoldoutScenario } = await import("./recursive/holdout");
  try {
    const scenario = addHoldoutScenario(p.id, body, { checkout: p.path });
    return c.json({ ok: true, scenario });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.post("/api/projects/:projectId/stop", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  return c.json({ killedSessions: stopProject(p) });
});

app.get("/api/projects/:projectId/logs", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  return c.json({ lines: tailLogs(p, Number(c.req.query("limit") || 80)) });
});

app.get("/api/projects/:projectId/git", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const { runGitAction } = await import("./git");
  const result = runGitAction(p, { action: "status" }, { surface: "gui" });
  if (!result.ok) throw new HttpError(400, result.error || "git status failed");
  return c.json({ ok: true, ...result.data });
});

app.get("/api/projects/:projectId/git/branches", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const { runGitAction } = await import("./git");
  const result = runGitAction(p, { action: "branches" }, { surface: "gui" });
  if (!result.ok) throw new HttpError(400, result.error || "git branches failed");
  return c.json({ ok: true, ...result.data });
});

app.post("/api/projects/:projectId/git", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const body = z
    .object({
      action: z.enum([
        "fetch",
        "pull",
        "checkout",
        "create_branch",
        "merge",
        "stage",
        "commit",
        "push",
        "stash",
        "log",
        "diff",
        "remotes",
        "status",
      ]),
      branch: z.string().optional(),
      name: z.string().optional(),
      base: z.string().optional(),
      checkout: z.boolean().optional(),
      noFf: z.boolean().optional(),
      abortOnConflict: z.boolean().optional(),
      message: z.string().optional(),
      stageAll: z.boolean().optional(),
      paths: z.array(z.string()).optional(),
      mode: z.enum(["push", "list", "pop"]).optional(),
      limit: z.number().optional(),
      staged: z.boolean().optional(),
      path: z.string().optional(),
      /** GUI-only: human confirmed protected-branch push warning. */
      confirmProtected: z.boolean().optional(),
    })
    .parse(await readJson(c));
  const { runGitAction } = await import("./git");
  let action:
    | import("./git").GitAction
    | null = null;
  switch (body.action) {
    case "status":
      action = { action: "status" };
      break;
    case "log":
      action = { action: "log", limit: body.limit, branch: body.branch };
      break;
    case "diff":
      action = { action: "diff", staged: body.staged, path: body.path };
      break;
    case "remotes":
      action = { action: "remotes" };
      break;
    case "fetch":
      action = { action: "fetch" };
      break;
    case "pull":
      action = { action: "pull" };
      break;
    case "checkout":
      action = { action: "checkout", branch: String(body.branch || "") };
      break;
    case "create_branch":
      action = {
        action: "create_branch",
        name: String(body.name || ""),
        base: body.base,
        checkout: body.checkout,
      };
      break;
    case "merge":
      action = {
        action: "merge",
        branch: String(body.branch || ""),
        noFf: body.noFf,
        abortOnConflict: body.abortOnConflict,
      };
      break;
    case "stage":
      action = { action: "stage", paths: body.paths };
      break;
    case "commit":
      action = {
        action: "commit",
        message: String(body.message || ""),
        stageAll: body.stageAll,
      };
      break;
    case "push":
      action = {
        action: "push",
        branch: body.branch,
        confirmProtected: body.confirmProtected === true,
      };
      break;
    case "stash":
      action = {
        action: "stash",
        mode: body.mode || "list",
        message: body.message,
      };
      break;
    default:
      throw new HttpError(400, "Unknown git action");
  }
  const result = runGitAction(p, action, { surface: "gui" });
  if (!result.ok) {
    if (result.data?.needsConfirm === true && result.data?.code === "protected_branch") {
      throw new HttpError(409, {
        code: "protected_branch",
        needsConfirm: true,
        branch: result.data.branch,
        warning: result.data.warning,
        message: result.error || "protected branch requires confirmation",
      });
    }
    throw new HttpError(400, result.error || "git action failed");
  }
  return c.json({
    ok: true,
    ...result.data,
    stdout: result.stdout,
    stderr: result.stderr,
  });
});

app.get("/api/projects/:projectId/fs", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  try {
    return c.json(listDir(p, c.req.query("path") || "", c.req.query("all") === "1"));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg === "not_found") throw new HttpError(404, "Not found");
    if (msg.includes("escapes") || msg.startsWith("Permission denied")) throw new HttpError(403, msg);
    throw new HttpError(400, msg);
  }
});

app.get("/api/projects/:projectId/fs/read", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  try {
    return c.json(readFile(p, c.req.query("path") || ""));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg === "not_found") throw new HttpError(404, "Not found");
    throw new HttpError(400, msg);
  }
});

/**
 * 1.26.2 — download a bot share/attachment card file (session auth).
 * Path must be under shares/ or attachments/ day folders; no absolute paths
 * or vault values are returned in headers/body metadata.
 */
app.get("/api/projects/:projectId/bot-share/file", async (c) => {
  await requireAuth(c);
  const projectId = c.req.param("projectId");
  const p = loadProjects().get(projectId);
  if (!p) throw new HttpError(404, "Project not found");
  const rel = String(c.req.query("path") || "").trim();
  try {
    const { resolveShareDownload } = await import("./bot_share");
    const { findBotByProjectId } = await import("./bots");
    const bot = findBotByProjectId(projectId);
    const root = bot?.workspacePath || p.path;
    const file = resolveShareDownload(root, rel);
    const body = await Bun.file(file.abs).arrayBuffer();
    const safeName = file.name.replace(/[^\w.\-]+/g, "_").slice(0, 120) || "share";
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": file.mimeType || "application/octet-stream",
        "content-disposition": `attachment; filename="${safeName}"`,
        "content-length": String(file.size),
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    if (/not found|invalid share/i.test(msg)) throw new HttpError(404, msg);
    throw new HttpError(400, msg);
  }
});

app.put("/api/projects/:projectId/fs/write", async (c) => {
  await requireAuth(c);
  const p = loadProjects().get(c.req.param("projectId"));
  if (!p) throw new HttpError(404, "Project not found");
  const body = z
    .object({ path: z.string(), content: z.string() })
    .parse(await readJson(c));
  try {
    return c.json(writeFile(p, body.path, body.content));
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

/** Map files.ts error codes to HTTP statuses with readable messages. */
function fsMutationError(e: unknown, path: string): HttpError {
  const msg = e instanceof Error ? e.message : String(e);
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  if (msg === "not_found" || code === "ENOENT") return new HttpError(404, `Not found: ${path}`);
  if (/not found/i.test(msg)) return new HttpError(404, msg);
  if (msg === "exists" || code === "EEXIST") {
    return new HttpError(409, { code: "exists", message: `Already exists: ${path}` });
  }
  if (msg === "not_empty" || code === "ENOTEMPTY") {
    return new HttpError(409, { code: "not_empty", message: `Folder is not empty: ${path}` });
  }
  if (msg === "too_large") {
    return new HttpError(413, `File too large (max ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB)`);
  }
  if (msg === "is_dir") return new HttpError(409, `A folder already uses that name: ${path}`);
  if (code === "EACCES" || code === "EPERM" || /permission denied/i.test(msg)) {
    return new HttpError(403, `Permission denied — Home Base can't change ${path}`);
  }
  if (/escapes|protected|project root/i.test(msg)) return new HttpError(403, msg);
  return new HttpError(400, msg);
}

function fsProject(c: import("hono").Context) {
  const p = loadProjects().get(c.req.param("projectId") || "");
  if (!p) throw new HttpError(404, "Project not found");
  return p;
}

app.post("/api/projects/:projectId/fs/create", async (c) => {
  await requireAuth(c);
  const p = fsProject(c);
  const body = z
    .object({ path: z.string().min(1), type: z.enum(["file", "dir"]) })
    .parse(await readJson(c));
  try {
    const out = createEntry(p, body.path, body.type);
    appendTrace("info", `files create ${body.type} ${out.path} project=${p.id}`, "files");
    return c.json(out);
  } catch (e) {
    throw fsMutationError(e, body.path);
  }
});

app.post("/api/projects/:projectId/fs/rename", async (c) => {
  await requireAuth(c);
  const p = fsProject(c);
  const body = z
    .object({ from: z.string().min(1), to: z.string().min(1) })
    .parse(await readJson(c));
  try {
    const out = renameEntry(p, body.from, body.to);
    appendTrace("info", `files rename ${out.from} -> ${out.path} project=${p.id}`, "files");
    return c.json(out);
  } catch (e) {
    const missingSource = e instanceof Error && e.message === "not_found";
    throw fsMutationError(e, missingSource ? body.from : body.to);
  }
});

app.post("/api/projects/:projectId/fs/delete", async (c) => {
  await requireAuth(c);
  const p = fsProject(c);
  const body = z
    .object({ path: z.string().min(1), recursive: z.boolean().optional() })
    .parse(await readJson(c));
  try {
    const out = deleteEntry(p, body.path, { recursive: body.recursive === true });
    appendTrace("warn", `files delete ${out.type} ${out.path} project=${p.id}`, "files");
    return c.json(out);
  } catch (e) {
    throw fsMutationError(e, body.path);
  }
});

/** Raw request body = file bytes; `dir` + `name` pick the destination. */
app.put("/api/projects/:projectId/fs/upload", async (c) => {
  await requireAuth(c);
  const p = fsProject(c);
  const dir = c.req.query("dir") || "";
  const name = c.req.query("name") || "";
  const declared = Number(c.req.header("content-length") || 0);
  if (declared > MAX_UPLOAD_BYTES) throw fsMutationError(new Error("too_large"), name);
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  try {
    const out = uploadFile(p, dir, name, bytes, { overwrite: c.req.query("overwrite") === "1" });
    appendTrace(
      "info",
      `files upload ${out.path} ${out.size}b${out.replaced ? " (replaced)" : ""} project=${p.id}`,
      "files",
    );
    return c.json(out);
  } catch (e) {
    throw fsMutationError(e, name || dir);
  }
});

/** Files stream as-is; folders stream as `<name>.tar.gz` (skip-list honored unless all=1). */
app.get("/api/projects/:projectId/fs/download", async (c) => {
  await requireAuth(c);
  const p = fsProject(c);
  const path = c.req.query("path") || "";
  let target;
  try {
    target = resolveDownload(p, path);
  } catch (e) {
    throw fsMutationError(e, path);
  }
  const common = {
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  };
  if (target.type === "file") {
    const file = Bun.file(target.abs);
    return new Response(file, {
      status: 200,
      headers: {
        ...common,
        "content-type": file.type || "application/octet-stream",
        "content-disposition": attachmentDisposition(target.name),
        "content-length": String(target.size),
      },
    });
  }
  const excludes =
    c.req.query("all") === "1" ? [] : skippedDirNames().map((n) => `--exclude=${n}`);
  const proc = Bun.spawn(
    ["tar", "-czf", "-", ...excludes, "-C", dirname(target.abs), `./${basename(target.abs)}`],
    { stdout: "pipe", stderr: "ignore" },
  );
  appendTrace("info", `files download folder ${target.abs} project=${p.id}`, "files");
  return new Response(proc.stdout, {
    status: 200,
    headers: {
      ...common,
      "content-type": "application/gzip",
      "content-disposition": attachmentDisposition(`${target.name}.tar.gz`),
    },
  });
});

app.get("/api/sessions", async (c) => {
  await requireAuth(c);
  return c.json({ sessions: listSessions(c.req.query("project") || undefined) });
});

app.delete("/api/sessions/:sessionId", async (c) => {
  await requireAuth(c);
  return c.json({ ok: killSession(c.req.param("sessionId")) });
});

app.post("/api/sessions/:sessionId/interrupt", async (c) => {
  await requireAuth(c);
  return c.json({ ok: interruptSession(c.req.param("sessionId")) });
});

app.get("/api/cursor/models", async (c) => {
  await requireAuth(c);
  return c.json(await listModels());
});

async function requireHumanApprovalsAuth(
  c: import("hono").Context,
): Promise<Record<string, unknown>> {
  const token = bearerFromHeader(c.req.header("authorization"));
  if (token) {
    const { forbiddenMcpBearerReason } = await import("./mcp_admin");
    const why = forbiddenMcpBearerReason(token);
    if (why) throw new HttpError(403, { message: why, code: "forbidden" });
  }
  return await requireAuth(c);
}

app.get("/api/cursor/approvals", async (c) => {
  await requireHumanApprovalsAuth(c);
  return c.json({ policy: getPolicy(), pending: listPending() });
});

app.post("/api/cursor/approvals/:id/decide", async (c) => {
  await requireHumanApprovalsAuth(c);
  const body = (await readJson(c)) as { allow?: unknown; sha?: unknown };
  const id = String(c.req.param("id") || "");
  const allow = body.allow !== false;
  const card = listPending().find((row) => row.id === id);
  if (card?.kind === "factory_spec_approve") {
    const { assertSpecCardSha } = await import("./factory/owner_approval");
    assertSpecCardSha(String(card.specFloor || ""), body.sha);
  }
  const result = resolveApproval(id, allow, body.sha != null ? String(body.sha) : undefined);
  if (!result.ok) {
    throw new HttpError(409, {
      message: result.error || "approval was not decided",
      code: result.error || "approval_refused",
    });
  }
  return c.json({ ok: true, allow, pending: listPending() });
});

app.post("/api/cursor/approvals/policy", async (c) => {
  await requireHumanApprovalsAuth(c);
  const body = z.object({ policy: z.string() }).parse(await readJson(c));
  return c.json({ policy: setPolicy(body.policy) });
});

app.post("/api/internal/hook-approve", async (c) => {
  const host = (c.req.header("host") || "").split(":")[0];
  const peer = clientIp(c);
  const loopback =
    peer === "127.0.0.1" ||
    peer === "::1" ||
    peer === "localhost" ||
    host === "127.0.0.1" ||
    host === "localhost";
  if (!loopback) throw new HttpError(403, "localhost only");
  const body = await readJson<{
    secret?: string;
    event?: string;
    botId?: string;
    payload?: Record<string, unknown>;
  }>(c);
  const { verifyRunHookSecret } = await import("./internal_secrets");
  const runAuth = verifyRunHookSecret(String(body.secret || ""));
  if (!runAuth) throw new HttpError(403, "bad secret");
  // 1.27 Lows: unparseable or unknown payloads are denied before any policy runs.
  const guard = await import("./hook_payload_guard");
  const invalid = guard.validateHookRequest(body.event, body.payload);
  if (invalid) return c.json(invalid);
  const payload = body.payload as Record<string, unknown>;
  if (String(body.event) === "preToolUse") {
    const pre = guard.decidePreToolUse(payload);
    if (pre.permission === "deny") return c.json(pre);
    const { decideSelfDeployHook } = await import("./self_deploy");
    const selfDeployPre = decideSelfDeployHook({
      event: "preToolUse",
      tool: String(payload.tool_name || payload.toolName || ""),
      command: String(payload.command || ""),
      payload,
      unattended: true,
    });
    if (selfDeployPre) return c.json(selfDeployPre);
    return c.json(pre);
  }
  const wsRoots = Array.isArray(payload.workspace_roots) ? payload.workspace_roots : [];
  if (!payload.cwd && typeof wsRoots[0] === "string") payload.cwd = wsRoots[0];
  const event = String(body.event || "");
  const tool = String(
    payload.tool_name ||
      payload.toolName ||
      payload.tool ||
      (event.toLowerCase().includes("shell") ? "Shell" : "tool"),
  );
  const command = String(payload.command || "");
  const hookCwd = String(payload.cwd || "");
  const { isBotWorkspacePath, findBotByWorkspacePath } = await import("./bots");
  // 1.27: OAuth connector writes are blocked by default (they can't use the draft card).
  const { decideOauthConnectorHook } = await import("./oauth_connector_policy");
  const boundBotId = runAuth.botId || String(body.botId || "");
  const oauth = decideOauthConnectorHook({ event, tool, command, cwd: hookCwd || runAuth.cwd, payload, botId: boundBotId });
  if (oauth) return c.json(oauth);
  // 1.27 / H8: bot MCP is fully decided above (OAuth policy, or deny when unmatched).
  // Remaining MCP is non-bot (Agent chat) or Home Base / draft-gated tools (policy returned null).
  if (event.toLowerCase().includes("mcp")) {
    const botHit = findBotByWorkspacePath(hookCwd) || (body.botId ? true : false);
    if (botHit) {
      // A bot MCP that the policy left undecided is a known-safe path (custom tools / non-OAuth).
      return c.json({
        permission: "allow",
        user_message: "MCP call allowed (not an OAuth write)",
        agent_message: "Allowed",
      });
    }
    // No bot: do not fail-open an MCP write just because the hook was called.
    return c.json({
      permission: "deny",
      user_message: "Blocked: MCP call is not from a known bot run",
      agent_message: "Blocked — this MCP call could not be tied to a bot; do not retry.",
    });
  }
  const agentId = String(payload.agent_id || payload.agentId || "");
  const { lookupLiveRunForHook, isUnattendedBotRun } = await import("./cursor");
  const run = lookupLiveRunForHook({ cwd: hookCwd, agentId });
  const unattended = isUnattendedBotRun(run) || (isBotWorkspacePath(hookCwd) && !(run && String(run.source || "") === "web"));
  const { decideSelfDeployHook } = await import("./self_deploy");
  const selfDeployDecision = decideSelfDeployHook({
    event,
    tool,
    command,
    payload,
    unattended,
  });
  if (selfDeployDecision) return c.json(selfDeployDecision);
  return c.json(
    await requestApproval({
      kind: event.toLowerCase().includes("shell") ? "shell" : "tool",
      tool,
      detail: command || tool,
      command,
      cwd: hookCwd,
      agentId,
      failClosedWithoutListener: isBotWorkspacePath(hookCwd),
      unattended,
      projectId: run?.projectId,
      chatId: run?.chatId,
      // The bot bound to the run secret wins over a cwd taken from the payload.
      botId: runAuth.botId || findBotByWorkspacePath(hookCwd)?.id,
      sourceLabel: run?.sourceLabel,
      // 1.27 Lows: commands that touch .cursor/.claude are never auto-allowed.
      protectedConfig: guard.touchesProtectedConfig(command),
    }),
  );
});

// 1.27 — connector gate: MCP endpoint the bot's agent talks to instead of the
// raw connector. Loopback/seat peers only, plus a per-bot-connector token.
app.all("/api/internal/connector-gate/:botId/:connector", async (c) => {
  const peer = clientIp(c);
  const { isLocalPeerIp: isSeatLocal } = await import("./presence");
  const loopback = peer === "127.0.0.1" || peer === "::1" || peer === "::ffff:127.0.0.1";
  if (peer === "unknown" || !(loopback || isSeatLocal(peer))) throw new HttpError(403, "localhost only");
  const { handleConnectorGateRequest } = await import("./connector_gate");
  return handleConnectorGateRequest(c.req.param("botId"), c.req.param("connector"), c.req.raw);
});

/** SUDO_ASKPASS helper notifies Chat that a password is needed for a command. */
app.post("/api/internal/sudo-prompt", async (c) => {
  const host = (c.req.header("host") || "").split(":")[0];
  const peer = clientIp(c);
  const loopback =
    peer === "127.0.0.1" ||
    peer === "::1" ||
    peer === "localhost" ||
    host === "127.0.0.1" ||
    host === "localhost";
  if (!loopback) {
    noteSuspiciousRequest({
      ip: peer,
      path: "/api/internal/sudo-prompt",
      reason: "non-loopback sudo-prompt",
    });
    throw new HttpError(403, "localhost only");
  }
  const body = await readJson<{
    secret?: string;
    command?: string;
    prompt?: string;
    id?: string;
    chatId?: string;
    sessionId?: string;
    callId?: string;
  }>(c);
  if (!verifySecret(String(body.secret || ""))) {
    noteSuspiciousRequest({
      ip: peer,
      path: "/api/internal/sudo-prompt",
      reason: "bad hook secret",
    });
    try {
      const { pushNotification } = await import("./notifications");
      pushNotification(
        "Sudo askpass misconfigured",
        "Checkout askpass/hook_secret does not match live homebased. Deploy from a real terminal (TTY password), or fix SUDO_ASKPASS to /var/lib/homebased/.runtime/sudo-askpass.",
        { level: "error", category: "sudo" },
      );
    } catch {
      /* ignore */
    }
    throw new HttpError(403, "bad secret");
  }
  const pending = await requestSudoPrompt({
    command: body.command,
    prompt: body.prompt,
    id: body.id,
    chatId: body.chatId,
    sessionId: body.sessionId,
    callId: body.callId,
  });
  return c.json({ ok: true, pending });
});

/** Askpass polls until Chat Allow / typed password / Deny. */
app.post("/api/internal/sudo-release", async (c) => {
  const host = (c.req.header("host") || "").split(":")[0];
  const peer = clientIp(c);
  const loopback =
    peer === "127.0.0.1" ||
    peer === "::1" ||
    peer === "localhost" ||
    host === "127.0.0.1" ||
    host === "localhost";
  if (!loopback) {
    noteSuspiciousRequest({
      ip: peer,
      path: "/api/internal/sudo-release",
      reason: "non-loopback sudo-release",
    });
    throw new HttpError(403, "localhost only");
  }
  const body = await readJson<{ secret?: string; id?: string }>(c);
  if (!verifySecret(String(body.secret || ""))) {
    noteSuspiciousRequest({
      ip: peer,
      path: "/api/internal/sudo-release",
      reason: "bad hook secret",
    });
    throw new HttpError(403, "bad secret");
  }
  return c.json(releaseSudoPassword({ id: body.id }));
});

/** build.sh writes deploy % while the unit is still up (also mirrors to disk). */
app.post("/api/internal/deploy-progress", async (c) => {
  const host = (c.req.header("host") || "").split(":")[0];
  const peer = clientIp(c);
  const loopback =
    peer === "127.0.0.1" ||
    peer === "::1" ||
    peer === "localhost" ||
    host === "127.0.0.1" ||
    host === "localhost";
  if (!loopback) {
    noteSuspiciousRequest({
      ip: peer,
      path: "/api/internal/deploy-progress",
      reason: "non-loopback internal deploy-progress",
    });
    throw new HttpError(403, "localhost only");
  }
  const body = z
    .object({
      secret: z.string().max(200).optional(),
      percent: z.number().min(0).max(100),
      step: z.string().min(1).max(200),
      phase: z
        .enum([
          "idle",
          "scheduled",
          "building",
          "installing",
          "restarting",
          "done",
          "failed",
        ])
        .optional(),
      active: z.boolean().optional(),
      clear: z.boolean().optional(),
    })
    .parse(await readJson(c));
  if (!verifySecret(String(body.secret || ""))) {
    noteSuspiciousRequest({
      ip: peer,
      path: "/api/internal/deploy-progress",
      reason: "bad hook secret",
    });
    throw new HttpError(403, "bad secret");
  }
  if (body.clear) {
    clearDeployProgress();
    return c.json({ ok: true, cleared: true });
  }
  const progress = writeDeployProgress({
    percent: body.percent,
    step: body.step,
    phase: (body.phase || "building") as DeployPhase,
    active: body.active,
    version: readVersion(),
  });
  return c.json({ ok: true, ...progress });
});

/** build.sh reports deploy/build failures to the running instance (inbox + toast). */
app.post("/api/internal/notify", async (c) => {
  const host = (c.req.header("host") || "").split(":")[0];
  const peer = clientIp(c);
  const loopback =
    peer === "127.0.0.1" ||
    peer === "::1" ||
    peer === "localhost" ||
    host === "127.0.0.1" ||
    host === "localhost";
  if (!loopback) {
    noteSuspiciousRequest({
      ip: peer,
      path: "/api/internal/notify",
      reason: "non-loopback internal notify",
    });
    throw new HttpError(403, "localhost only");
  }
  const body = z
    .object({
      secret: z.string().max(200).optional(),
      title: z.string().min(1).max(200),
      body: z.string().max(4000).optional(),
      level: z.enum(["info", "success", "warn", "error"]).optional(),
      category: z.string().max(40).optional(),
      meta: z.record(z.string(), z.unknown()).optional(),
    })
    .parse(await readJson(c));
  if (!verifySecret(String(body.secret || ""))) {
    noteSuspiciousRequest({
      ip: peer,
      path: "/api/internal/notify",
      reason: "bad hook secret",
    });
    throw new HttpError(403, "bad secret");
  }
  const level = body.level || "info";
  const category = body.category || "deploy";
  const item = pushNotification(body.title, body.body || "", {
    level,
    category,
    meta: body.meta || {},
  });
  try {
    const { desktopNotify } = await import("./desktop_notify");
    desktopNotify(body.title, body.body || body.title, {
      urgency: level === "error" || level === "warn" ? "critical" : "normal",
      replaceKey: `hb-internal-notify:${category}`,
      dedupeKey: `hb-internal-notify:${category}:${body.title}`,
      dedupeMs: 15_000,
      expireMs: 8_000,
    });
  } catch {
    /* desktop notify is best-effort */
  }
  return c.json({ ok: true, id: item.id });
});

app.use("/api/cursor/:projectId", async (c, next) => {
  if (isFloorManagerTarget(c.req.param("projectId") || "")) {
    throw new HttpError(404, "open it from its Floor");
  }
  await next();
});
app.use("/api/cursor/:projectId/*", async (c, next) => {
  if (isFloorManagerTarget(c.req.param("projectId") || "")) {
    throw new HttpError(404, "open it from its Floor");
  }
  await next();
});

app.get("/api/cursor/:projectId/chats", async (c) => {
  const projectId = c.req.param("projectId");
  await requireAuth(c);
  return c.json(listChatSummaries(projectId));
});

app.post("/api/cursor/:projectId/chats", async (c) => {
  const projectId = c.req.param("projectId");
  await requireAuth(c);
  const body = z
    .object({
      title: z.string().max(200).optional(),
      cwd: z.string().max(500).optional(),
    })
    .parse(await readJson(c).catch(() => ({})));
  if (body.cwd && isFloorManagerWorkspacePath(body.cwd)) {
    throw new HttpError(404, "open it from its Floor");
  }
  const tab = createChat(projectId, {
    title: body.title,
    cwd: body.cwd,
    origin: "agent",
  });
  return c.json({ ok: true, chat: tab });
});

const clearChatsScopeSchema = z
  .object({
    scope: z.enum(["workspace", "all"]),
    projectId: z.string().max(200).optional(),
    includeWork: z.boolean().optional(),
    includeLegacy: z.boolean().optional(),
    keepChatIds: z.array(z.string().min(1).max(80)).max(50).optional(),
  })
  .strict();

function clearChatsErr(e: unknown): never {
  if (e instanceof ClearScopeError) throw new HttpError(e.status, e.message);
  throw e;
}

/** Settings → Clear chats: dry-run count for a scope. Deletes nothing. */
app.post("/api/chats/clear/preview", async (c) => {
  await requireAuth(c);
  const body = clearChatsScopeSchema.parse(await readJson(c).catch(() => ({})));
  try {
    return c.json({
      ok: true,
      confirmWord: CLEAR_ALL_WORD,
      ...previewClearChats(body, defaultClearDeps(() => [...loadProjects().keys()])),
    });
  } catch (e) {
    clearChatsErr(e);
  }
});

/** Settings → Clear chats: permanent scoped delete of chat tabs only. */
app.post("/api/chats/clear", async (c) => {
  await requireAuth(c);
  const body = clearChatsScopeSchema
    .extend({
      expectedCount: z.number().int().min(0),
      confirm: z.string().max(40).optional(),
    })
    .parse(await readJson(c).catch(() => ({})));
  try {
    return c.json(clearChats(body, defaultClearDeps(() => [...loadProjects().keys()])));
  } catch (e) {
    clearChatsErr(e);
  }
});

function botChatClearErr(e: unknown): never {
  if (e instanceof BotChatClearError) throw new HttpError(e.status, e.message);
  throw e;
}

/** Settings → Clear Grok bot messages: dry-run (history only; bots/groups kept). */
app.post("/api/bots/chats/clear/preview", async (c) => {
  await requireAuth(c);
  return c.json({
    ok: true,
    confirmWord: CLEAR_BOT_MESSAGES_WORD,
    ...previewClearBotMessages(),
  });
});

/**
 * Wipe Grok bot + group message history only. Does not delete bots, groups,
 * sections, memory, or chat tabs (primaryChatId / group chatId stay valid).
 */
app.post("/api/bots/chats/clear", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      expectedCount: z.number().int().min(0),
      confirm: z.string().min(1).max(80),
    })
    .parse(await readJson(c).catch(() => ({})));
  try {
    return c.json(clearBotMessages(body));
  } catch (e) {
    botChatClearErr(e);
  }
});

/** Connected clients report the chat ids they have open (heartbeat / on change). */
app.post("/api/chats/open", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      clientId: z.string().min(1).max(80),
      chatIds: z.array(z.string().min(1).max(80)).max(50),
    })
    .strict()
    .parse(await readJson(c).catch(() => ({})));
  try {
    const chatIds = reportOpenChats(body.clientId, body.chatIds);
    return c.json({ ok: true, chatIds, ttlMs: OPEN_CHAT_TTL_MS });
  } catch (e) {
    if (e instanceof OpenChatsError) throw new HttpError(e.status, e.message);
    throw e;
  }
});

function formaErr(e: unknown): never {
  if (e instanceof FormaError) throw new HttpError(e.status, e.message);
  throw e;
}

/** Forma 3D viewer (opt-in, third-party): status, pinned SHA, install log. Read-only. */
app.get("/api/forma/status", async (c) => {
  await requireAuth(c);
  try {
    return c.json({ ok: true, ...formaStatus() });
  } catch (e) {
    formaErr(e);
  }
});

app.post("/api/forma/enabled", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ enabled: z.boolean() })
    .strict()
    .parse(await readJson(c).catch(() => ({})));
  try {
    setFormaEnabled(body.enabled);
    return c.json({ ok: true, ...formaStatus() });
  } catch (e) {
    formaErr(e);
  }
});

/** Runs ONLY on Dan's click: the body must echo the pinned commit SHA he saw. */
app.post("/api/forma/install", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ confirmCommit: z.string().max(80) })
    .strict()
    .parse(await readJson(c).catch(() => ({})));
  try {
    startFormaInstall({ confirmCommit: body.confirmCommit });
    return c.json({ ok: true, ...formaStatus() });
  } catch (e) {
    formaErr(e);
  }
});

/** Chat hand-off: render a project .glb/.obj/.stl with Forma. */
app.post("/api/forma/preview", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      projectId: z.string().min(1).max(200),
      path: z.string().min(1).max(1000),
      view: z.enum(["iso", "quad", "front", "back", "right", "left", "top"]).optional(),
      size: z.number().int().min(128).max(2048).optional(),
    })
    .strict()
    .parse(await readJson(c).catch(() => ({})));
  const project = loadProjects().get(body.projectId);
  if (!project) throw new HttpError(404, "Project not found");
  try {
    return c.json(await renderFormaPreview(project, body));
  } catch (e) {
    formaErr(e);
  }
});

app.get("/api/forma/preview/:file", async (c) => {
  await requireAuth(c);
  const m = /^([a-f0-9]{16})\.png$/.exec(c.req.param("file"));
  if (!m) throw new HttpError(400, "bad preview id");
  try {
    const bytes = await Bun.file(previewPngPath(m[1]!)).arrayBuffer();
    return new Response(bytes, {
      headers: { "content-type": "image/png", "cache-control": "private, max-age=300", "x-content-type-options": "nosniff" },
    });
  } catch (e) {
    formaErr(e);
  }
});

app.delete("/api/cursor/:projectId/chats/:chatId", async (c) => {
  const projectId = c.req.param("projectId");
  await requireAuth(c);
  const result = deleteChat(projectId, c.req.param("chatId"));
  if (!result.ok) throw new HttpError(400, "invalid chat id");
  return c.json(result);
});

/** Full stored message text for Copy when the wire view was slimmed (…[truncated]). */
app.get("/api/cursor/:projectId/chats/:chatId/messages/:messageId", async (c) => {
  const projectId = c.req.param("projectId");
  await requireAuth(c);
  const full = getChatMessageFull(
    projectId,
    c.req.param("chatId"),
    c.req.param("messageId"),
  );
  if (!full) throw new HttpError(404, "message not found");
  return c.json(full);
});

app.get("/api/cursor/:projectId", async (c) => {
  const projectId = c.req.param("projectId");
  await requireAuth(c);
  return c.json({
    configured: cursorConfigured(),
    workspace: clientWorkspace(projectId),
  });
});

app.post("/api/cursor/:projectId/reset", async (c) => {
  const projectId = c.req.param("projectId");
  await requireAuth(c);
  return c.json({ ok: true });
});

app.get("/api/notifications", async (c) => {
  await requireAuth(c);
  return c.json(
    listNotifications({
      offset: Number(c.req.query("offset") || 0),
      limit: Number(c.req.query("limit") || 30),
      unreadOnly: c.req.query("unreadOnly") === "true",
      history: c.req.query("history") === "true",
    }),
  );
});

app.post("/api/notifications/read", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ ids: z.array(z.string()).optional(), all: z.boolean().optional() })
    .parse(await readJson(c));
  return c.json({ marked: markRead(body.ids || null, Boolean(body.all)) });
});

app.delete("/api/notifications/read", async (c) => {
  await requireAuth(c);
  return c.json({ removed: clearRead() });
});

app.get("/api/logs/daily", async (c) => {
  await requireAuth(c);
  return c.json({ items: readDailyLogs(Number(c.req.query("limit") || 200)) });
});

app.get("/api/trace", async (c) => {
  await requireAuth(c);
  return c.json(
    listTrace(
      Number(c.req.query("limit") || 100),
      Number(c.req.query("afterId") || 0),
    ),
  );
});

app.post("/api/trace/client", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      lines: z.array(z.object({ level: z.string(), message: z.string() })),
    })
    .parse(await readJson(c));
  for (const line of body.lines) appendTrace(line.level, line.message, "client");
  return c.json({ ok: true });
});

app.get("/api/trace/journal", async (c) => {
  await requireAuth(c);
  const unit = c.req.query("unit") || "homebased.service";
  const result = journalLines(unit, Number(c.req.query("limit") || 100));
  return c.json({
    items: result.items,
    lastId: result.items.length,
    max: 300,
    unit,
    error: result.error || null,
  });
});

app.get("/api/sudo/status", async (c) => {
  await requireAuth(c);
  return c.json(sudoStatus());
});

app.post("/api/sudo", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      password: z.string().min(1),
      ttlSec: z.number().int().positive().optional(),
      persistent: z.boolean().optional(),
    })
    .parse(await readJson(c));
  if (body.persistent) return c.json(setPersistentSudo(body.password));
  return c.json(setSudo(body.password, body.ttlSec));
});

app.post("/api/sudo/allow", async (c) => {
  await requireAuth(c);
  const body = z.object({ id: z.string().optional() }).parse(await readJson(c));
  return c.json(allowSudoUse(body.id));
});

app.post("/api/sudo/deny", async (c) => {
  await requireAuth(c);
  const body = z.object({ id: z.string().optional() }).parse(await readJson(c));
  return c.json(denySudoUse(body.id));
});

app.delete("/api/sudo", async (c) => {
  await requireAuth(c);
  return c.json(clearSudo());
});

app.delete("/api/sudo/persistent", async (c) => {
  await requireAuth(c);
  clearPersistentSudo();
  return c.json({ ok: true, ...sudoStatus() });
});

/** GUI-only owner gate for MCP/bot self-deploy. MCP tokens never reach /api. */
app.get("/api/self-deploy", async (c) => {
  await requireAuth(c);
  const { selfDeployStatus } = await import("./self_deploy");
  return c.json(selfDeployStatus());
});

app.post("/api/self-deploy", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      enabled: z.boolean().optional(),
      ownerPassword: z.string().optional(),
    })
    .parse(await readJson(c));
  const { verifyPassword } = await import("./auth");
  const needsOwner = body.enabled === true;
  if (needsOwner) {
    if (!body.ownerPassword || !verifyPassword(body.ownerPassword)) {
      throw new HttpError(403, { code: "bad_password", message: "Invalid password" });
    }
  }
  const sd = await import("./self_deploy");
  if (typeof body.enabled === "boolean") {
    try {
      sd.setSelfDeployEnabled(body.enabled);
    } catch (err) {
      throw new HttpError(409, err instanceof Error ? err.message : String(err));
    }
  }
  return c.json(sd.selfDeployStatus());
});

app.get("/api/expo/credentials", async (c) => {
  await requireAuth(c);
  const creds = await import("./expo_credentials");
  creds.loadExpoCredentialRedactor();
  return c.json(creds.expoCredentialStatus());
});

app.post("/api/expo/credentials", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      ownerPassword: z.string().optional(),
      expo: z
        .object({
          kind: z.enum(["token", "password"]),
          token: z.string().optional(),
          username: z.string().optional(),
          password: z.string().optional(),
        })
        .optional(),
      apple: z
        .object({
          kind: z.enum(["asc", "appleId"]),
          keyId: z.string().optional(),
          issuerId: z.string().optional(),
          p8: z.string().optional(),
          teamId: z.string().optional(),
          teamType: z.string().optional(),
          appleId: z.string().optional(),
          appSpecificPassword: z.string().optional(),
        })
        .optional(),
    })
    .parse(await readJson(c));
  const { verifyPassword } = await import("./auth");
  if (!body.ownerPassword || !verifyPassword(body.ownerPassword)) {
    throw new HttpError(403, { code: "bad_password", message: "Invalid password" });
  }
  const creds = await import("./expo_credentials");
  try {
    if (body.expo?.kind === "token") creds.saveExpoAuth({ kind: "token", token: body.expo.token || "" });
    if (body.expo?.kind === "password") {
      creds.saveExpoAuth({
        kind: "password",
        username: body.expo.username || "",
        password: body.expo.password || "",
      });
    }
    if (body.apple?.kind === "asc") {
      creds.saveAppleAuth({
        kind: "asc",
        keyId: body.apple.keyId || "",
        issuerId: body.apple.issuerId || "",
        p8: body.apple.p8 || "",
        teamId: body.apple.teamId,
        teamType: body.apple.teamType,
      });
    }
    if (body.apple?.kind === "appleId") {
      creds.saveAppleAuth({
        kind: "appleId",
        appleId: body.apple.appleId || "",
        appSpecificPassword: body.apple.appSpecificPassword || "",
      });
    }
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : String(err));
  }
  return c.json(creds.expoCredentialStatus());
});

app.delete("/api/expo/credentials", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      ownerPassword: z.string().optional(),
      which: z.enum(["expoToken", "expoPassword", "appleAsc", "applePassword"]),
      confirm: z.boolean().optional(),
    })
    .parse(await readJson(c));
  const { verifyPassword } = await import("./auth");
  if (!body.ownerPassword || !verifyPassword(body.ownerPassword)) {
    throw new HttpError(403, { code: "bad_password", message: "Invalid password" });
  }
  if (body.confirm !== true) throw new HttpError(400, "confirm required");
  const creds = await import("./expo_credentials");
  return c.json(creds.deleteExpoAuth(body.which));
});

app.post("/api/expo/submit-allow", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      ownerPassword: z.string().optional(),
      projectId: z.string(),
      allowed: z.boolean(),
    })
    .parse(await readJson(c));
  const { verifyPassword } = await import("./auth");
  if (!body.ownerPassword || !verifyPassword(body.ownerPassword)) {
    throw new HttpError(403, { code: "bad_password", message: "Invalid password" });
  }
  const creds = await import("./expo_credentials");
  return c.json({ submitAllow: creds.setMcpSubmitAllowed(body.projectId, body.allowed) });
});

app.post("/api/expo/auth-mode", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      ownerPassword: z.string().optional(),
      mode: z.enum(["token", "password", "default"]),
      projectId: z.string().optional(),
    })
    .parse(await readJson(c));
  const { verifyPassword } = await import("./auth");
  if (!body.ownerPassword || !verifyPassword(body.ownerPassword)) {
    throw new HttpError(403, { code: "bad_password", message: "Invalid password" });
  }
  const creds = await import("./expo_credentials");
  if (body.projectId) {
    if (body.mode !== "token" && body.mode !== "password" && body.mode !== "default") {
      throw new HttpError(400, "invalid mode");
    }
    creds.setProjectAuthMode(body.projectId, body.mode);
  } else {
    if (body.mode === "default") throw new HttpError(400, "global mode must be token or password");
    creds.setGlobalAuthMode(body.mode);
  }
  return c.json(creds.expoCredentialStatus());
});

app.post("/api/expo/build-allow", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      ownerPassword: z.string().optional(),
      projectId: z.string(),
      allowed: z.boolean(),
    })
    .parse(await readJson(c));
  const { verifyPassword } = await import("./auth");
  if (!body.ownerPassword || !verifyPassword(body.ownerPassword)) {
    throw new HttpError(403, { code: "bad_password", message: "Invalid password" });
  }
  const creds = await import("./expo_credentials");
  return c.json({ buildAllow: creds.setExpoBuildAllowed(body.projectId, body.allowed) });
});

app.post("/api/projects/:id/expo/build", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      profile: z.enum(["development", "preview", "production"]),
      platform: z.enum(["ios", "android", "all"]),
    })
    .parse(await readJson(c));
  const eas = await import("./expo_eas");
  try {
    const job = eas.startExpoBuild({
      projectId: c.req.param("id"),
      profile: body.profile,
      platform: body.platform,
      who: "owner",
      source: "gui",
    });
    return c.json({ ok: true, job });
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : String(err));
  }
});

app.get("/api/projects/:id/expo/status", async (c) => {
  await requireAuth(c);
  const eas = await import("./expo_eas");
  const creds = await import("./expo_credentials");
  const projectId = c.req.param("id");
  const project = loadProjects().get(projectId);
  return c.json({
    expo: project ? eas.projectLooksLikeExpo(project) : false,
    credentials: creds.expoCredentialSavedFlags(),
    authMode: creds.effectiveAuthMode(projectId),
    buildAllowed: creds.expoBuildAllowed(projectId),
    submitAllowed: creds.mcpSubmitAllowed(projectId),
    ...eas.expoBuildStatus(projectId, c.req.query("jobId") || undefined),
  });
});

app.post("/api/projects/:id/expo/submit", async (c) => {
  await requireAuth(c);
  const body = z.object({ buildId: z.string().optional(), confirm: z.boolean().optional() }).parse(await readJson(c));
  if (body.confirm !== true) throw new HttpError(400, "confirm required");
  const eas = await import("./expo_eas");
  try {
    const job = eas.startExpoSubmit({
      projectId: c.req.param("id"),
      buildId: body.buildId || "latest",
      who: "owner",
      source: "gui",
      mcp: false,
      ownerGui: true,
      confirm: true,
    });
    return c.json({ ok: true, job });
  } catch (err) {
    throw new HttpError(400, err instanceof Error ? err.message : String(err));
  }
});

app.delete("/api/self-deploy/privilege", async (c) => {
  await requireAuth(c);
  const { removeSelfDeployPrivilege } = await import("./self_deploy");
  return c.json(removeSelfDeployPrivilege());
});


app.get("/api/view/status", async (c) => {
  await requireAuth(c);
  return c.json(await viewStatusAsync());
});

app.get("/api/vision/status", async (c) => {
  await requireAuth(c);
  return c.json(await visionStatus());
});

app.get("/api/vision/arm", async (c) => {
  await requireAuth(c);
  return c.json(visionArmStatus());
});

app.post("/api/vision/arm", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c).catch(() => ({}))) as Record<string, unknown>;
  const ttlSec = body.ttlSec != null ? Number(body.ttlSec) : undefined;
  return c.json(armVision(ttlSec));
});

app.post("/api/vision/disarm", async (c) => {
  await requireAuth(c);
  return c.json(disarmVision("api"));
});

app.get("/api/browser/status", async (c) => {
  await requireAuth(c);
  const { browserStatus } = await import("./browser_session");
  return c.json(browserStatus());
});

/**
 * Human opens the shared virtual browser from the Web GUI (Bots → Browser) to
 * sign in ahead of time or just watch. Same isolated Chrome the bots drive —
 * never the operator's own desktop browser.
 */
app.post("/api/browser/open", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c).catch(() => ({}))) as Record<string, unknown>;
  const { browserOpen, browserStatus } = await import("./browser_session");
  try {
    await browserOpen({ url: body.url != null ? String(body.url) : undefined });
    return c.json(browserStatus());
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.post("/api/browser/close", async (c) => {
  await requireAuth(c);
  const { browserClose, browserStatus } = await import("./browser_session");
  await browserClose();
  return c.json(browserStatus());
});

app.post("/api/browser/take-control", async (c) => {
  await requireAuth(c);
  const { browserTakeControl } = await import("./browser_session");
  try {
    return c.json(await browserTakeControl());
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.post("/api/browser/release-control", async (c) => {
  await requireAuth(c);
  const { browserReleaseControl } = await import("./browser_session");
  return c.json(await browserReleaseControl());
});

app.post("/api/browser/input", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c).catch(() => ({}))) as Record<string, unknown>;
  const action = String(body.action || "click").toLowerCase();
  const {
    browserClick,
    browserType,
    browserKey,
    browserHotkey,
    browserScroll,
  } = await import("./browser_session");
  try {
    if (action === "click" || action === "move") {
      return c.json(
        await browserClick({
          x: body.x != null ? Number(body.x) : undefined,
          y: body.y != null ? Number(body.y) : undefined,
          px: body.px != null ? Number(body.px) : undefined,
          py: body.py != null ? Number(body.py) : undefined,
          button: body.button as string | number | undefined,
          clickCount: body.clickCount != null ? Number(body.clickCount) : undefined,
          asHuman: true,
        }),
      );
    }
    if (action === "type") {
      return c.json(
        await browserType({
          text: String(body.text ?? ""),
          asHuman: true,
          pressEnter: body.pressEnter === true || body.pressEnter === "true",
        }),
      );
    }
    if (action === "key") {
      return c.json(
        await browserKey({
          key: String(body.key || ""),
          action: body.keyAction != null ? String(body.keyAction) : undefined,
          asHuman: true,
        }),
      );
    }
    if (action === "hotkey") {
      return c.json(
        await browserHotkey({
          keys: Array.isArray(body.keys)
            ? body.keys.map((k) => String(k))
            : [],
          asHuman: true,
        }),
      );
    }
    if (action === "scroll" || action === "wheel") {
      return c.json(
        await browserScroll({
          deltaX: body.deltaX != null ? Number(body.deltaX) : undefined,
          deltaY: body.deltaY != null ? Number(body.deltaY) : undefined,
          x: body.x != null ? Number(body.x) : undefined,
          y: body.y != null ? Number(body.y) : undefined,
          px: body.px != null ? Number(body.px) : undefined,
          py: body.py != null ? Number(body.py) : undefined,
          asHuman: true,
        }),
      );
    }
    throw new HttpError(400, `Unknown browser input action: ${action}`);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.get("/api/mcp-server", async (c) => {
  await requireAuth(c);
  const { mcpServerPublic } = await import("./mcp_server");
  return c.json(mcpServerPublic());
});

app.post("/api/mcp-server", async (c) => {
  await requireAuth(c);
  const featureBool = z.boolean().optional();
  const body = z
    .object({
      enabled: z.boolean().optional(),
      allowMcpWorkspaceCreate: z.boolean().optional(),
      allowMcpGitWrite: z.boolean().optional(),
      allowMcpGithubRepos: z.boolean().optional(),
      features: z
        .object({
          projects: featureBool,
          notifications: featureBool,
          status: featureBool,
          homeAccess: featureBool,
          vision: featureBool,
          browser: featureBool,
          presence: featureBool,
        })
        .optional(),
    })
    .parse(await readJson(c));
  if (
    body.enabled === undefined &&
    !body.features &&
    body.allowMcpWorkspaceCreate === undefined &&
    body.allowMcpGitWrite === undefined &&
    body.allowMcpGithubRepos === undefined
  ) {
    throw new HttpError(
      400,
      "enabled, features, allowMcpWorkspaceCreate, allowMcpGitWrite, or allowMcpGithubRepos required",
    );
  }
  const { saveMcpServer, mcpServerPublic } = await import("./mcp_server");
  saveMcpServer({
    ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
    ...(body.features ? { features: body.features } : {}),
    ...(body.allowMcpWorkspaceCreate !== undefined
      ? { allowMcpWorkspaceCreate: body.allowMcpWorkspaceCreate }
      : {}),
    ...(body.allowMcpGitWrite !== undefined
      ? { allowMcpGitWrite: body.allowMcpGitWrite }
      : {}),
    ...(body.allowMcpGithubRepos !== undefined
      ? { allowMcpGithubRepos: body.allowMcpGithubRepos }
      : {}),
  });
  return c.json({ ok: true, ...mcpServerPublic() });
});

app.post("/api/mcp-server/tokens", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ label: z.string().optional() })
    .parse(await readJson(c).catch(() => ({})));
  const { mintMcpToken, mcpServerPublic } = await import("./mcp_server");
  const minted = mintMcpToken(body.label);
  return c.json({ ok: true, ...minted, ...mcpServerPublic() });
});

app.delete("/api/mcp-server/tokens/:id", async (c) => {
  await requireAuth(c);
  const id = c.req.param("id");
  const { revokeMcpToken, mcpServerPublic } = await import("./mcp_server");
  if (!revokeMcpToken(id)) throw new HttpError(404, "token not found");
  return c.json({ ok: true, ...mcpServerPublic() });
});

app.post("/api/mcp-server/tokens/revoke-all", async (c) => {
  await requireAuth(c);
  const { revokeAllMcpTokens, mcpServerPublic } = await import("./mcp_server");
  const revoked = revokeAllMcpTokens();
  return c.json({ ok: true, revoked, ...mcpServerPublic() });
});

app.post("/api/mcp-server/tokens/:id/rotate", async (c) => {
  await requireAuth(c);
  const id = c.req.param("id");
  const { rotateMcpConnector, mcpServerPublic } = await import("./mcp_server");
  const minted = rotateMcpConnector(id);
  return c.json({ ok: true, ...minted, ...mcpServerPublic() });
});

app.get("/api/security/events", async (c) => {
  await requireAuth(c);
  const { querySecurityLog } = await import("./security_log");
  const q = {
    source: c.req.query("source") || undefined,
    event: c.req.query("event") || undefined,
    ip: c.req.query("ip") || undefined,
    result: c.req.query("result") || undefined,
    class: c.req.query("class") || undefined,
    q: c.req.query("q") || undefined,
    from: c.req.query("from") || undefined,
    to: c.req.query("to") || undefined,
    offset: Number(c.req.query("offset") || 0),
    limit: Number(c.req.query("limit") || 50),
  };
  return c.json(querySecurityLog(q));
});

app.get("/api/security/export", async (c) => {
  await requireAuth(c);
  const { exportSecurityLog } = await import("./security_log");
  const format = c.req.query("format") === "csv" ? "csv" : "json";
  const out = exportSecurityLog(
    {
      source: c.req.query("source") || undefined,
      event: c.req.query("event") || undefined,
      ip: c.req.query("ip") || undefined,
      result: c.req.query("result") || undefined,
      class: c.req.query("class") || undefined,
      q: c.req.query("q") || undefined,
      from: c.req.query("from") || undefined,
      to: c.req.query("to") || undefined,
    },
    format,
  );
  return new Response(out.body, {
    status: 200,
    headers: {
      "content-type": out.contentType,
      "content-disposition": `attachment; filename="${out.filename}"`,
      "cache-control": "no-store",
    },
  });
});

app.get("/api/security/status", async (c) => {
  await requireAuth(c);
  const { lockoutStatus, mcpLockoutStatus, listMcpLockouts } = await import("./auth");
  const { listDevices } = await import("./devices");
  const { securityLogStats } = await import("./security_log");
  const ip = clientIp(c);
  return c.json({
    lockout: lockoutStatus(),
    mcpLockout: mcpLockoutStatus(ip),
    mcpLockouts: listMcpLockouts(),
    devices: listDevices(),
    stats: securityLogStats(),
  });
});

/**
 * Clear one or all MCP lockout sources. Human session + password or PIN step-up.
 * MCP Bearer tokens are rejected by the /api middleware (mcp_not_for_web).
 */
app.post("/api/security/mcp-lockout/clear", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      source: z.string().min(1).max(64).optional(),
      all: z.boolean().optional(),
      password: z.string().optional(),
      pin: z.string().optional(),
    })
    .parse(await readJson(c));
  const clearAll = body.all === true;
  if (!clearAll && !body.source) {
    throw new HttpError(400, {
      code: "bad_request",
      message: "Provide source or all:true",
    });
  }
  if (clearAll && body.source) {
    throw new HttpError(400, {
      code: "bad_request",
      message: "Pass either source or all:true, not both",
    });
  }
  const password = String(body.password || "");
  const pin = String(body.pin || "");
  if (!password && !pin) {
    throw new HttpError(400, {
      code: "reauth_required",
      message: "Password or PIN required to clear MCP lockout",
    });
  }
  const { verifyPassword } = await import("./auth");
  const { isAppPinEnabled, verifyAppPin } = await import("./app_pin");
  // Step-up for an already signed-in session: reject wrong creds without
  // bumping the human login lockout (same class as changePassword / clearAppPin).
  let steppedUp = false;
  if (password) {
    if (!verifyPassword(password)) {
      throw new HttpError(401, {
        code: "bad_password",
        message: "Incorrect password",
      });
    }
    steppedUp = true;
  }
  if (!steppedUp && pin) {
    if (!isAppPinEnabled()) {
      throw new HttpError(400, {
        code: "pin_disabled",
        message: "App PIN is not enabled — use password",
      });
    }
    if (!verifyAppPin(pin)) {
      throw new HttpError(401, {
        code: "bad_pin",
        message: "Incorrect PIN",
      });
    }
    steppedUp = true;
  }
  if (!steppedUp) {
    throw new HttpError(400, {
      code: "reauth_required",
      message: "Password or PIN required to clear MCP lockout",
    });
  }
  const { clearMcpLockoutFromSettings } = await import("./lockout_recovery");
  const result = clearMcpLockoutFromSettings({
    all: clearAll,
    source: body.source,
    ip: clientIp(c),
    userAgent: clientUserAgent(c),
    path: c.req.path,
  });
  if (!clearAll && !result.cleared) {
    throw new HttpError(404, {
      code: "mcp_lockout_source_not_found",
      message: "No MCP lockout recorded for that source",
    });
  }
  return c.json({
    ok: true,
    method: result.method,
    sourcesCleared: result.sourcesCleared,
    sources: result.sources,
    emailed: result.emailed,
    emailGap: result.emailGap,
  });
});

app.get("/api/security/devices", async (c) => {
  await requireAuth(c);
  const { listDevices } = await import("./devices");
  return c.json({ devices: listDevices() });
});

app.post("/api/security/devices/:id", async (c) => {
  await requireAuth(c);
  const id = c.req.param("id");
  const body = z
    .object({ name: z.string().optional(), trusted: z.boolean().optional() })
    .parse(await readJson(c));
  const { updateDevice } = await import("./devices");
  const device = updateDevice(id, body);
  if (!device) throw new HttpError(404, "device not found");
  return c.json({ ok: true, device });
});

/** Refresh rotating MCP tokens. Authenticated by the refresh token, not a public mint. */
app.post("/mcp/token", async (c) => {
  const { refreshMcpTokens } = await import("./mcp_server");
  const { bearerFromHeader } = await import("./auth");
  let refresh = bearerFromHeader(c.req.header("authorization")) || "";
  if (!refresh || !refresh.startsWith("hb_mcp_rt_")) {
    try {
      const body = await readJson<{ refreshToken?: string; refresh_token?: string }>(c);
      refresh = String(body.refreshToken || body.refresh_token || refresh);
    } catch {
      /* ignore */
    }
  }
  const ip = clientIp(c);
  const result = refreshMcpTokens(refresh, ip, {
    ip,
    userAgent: clientUserAgent(c),
    path: "/mcp/token",
  });
  return c.json({
    ok: true,
    token: result.accessToken,
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    accessExpiresAt: result.accessExpiresAt,
    accessExpiresIn: result.accessExpiresIn,
    refreshExpiresAt: result.refreshExpiresAt,
    tokenType: "Bearer",
  });
});

/** Human Settings only — never exposed as MCP tools. */
app.get("/api/email-alerts", async (c) => {
  await requireAuth(c);
  const { emailAlertsPublic } = await import("./email_alerts");
  const { getSeatAwayStatus } = await import("./seat_away");
  return c.json({
    ...emailAlertsPublic(),
    seat: getSeatAwayStatus({ force: true }),
  });
});

app.post("/api/email-alerts", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      enabled: z.boolean().optional(),
      provider: z.enum(["resend", "smtp"]).optional(),
      to: z.string().optional(),
      from: z.string().optional(),
      smtpHost: z.string().optional(),
      smtpPort: z.number().optional(),
      smtpUser: z.string().optional(),
      smtpSecure: z.boolean().optional(),
      resendApiKey: z.string().optional(),
      smtpPass: z.string().optional(),
    })
    .parse(await readJson(c));
  const { saveEmailAlerts } = await import("./email_alerts");
  try {
    return c.json({ ok: true, ...saveEmailAlerts(body) });
  } catch (e) {
    throw new HttpError(400, e instanceof Error ? e.message : String(e));
  }
});

app.post("/api/email-alerts/test", async (c) => {
  await requireAuth(c);
  const { sendEmailAlertTest } = await import("./email_alerts");
  const result = await sendEmailAlertTest();
  if (!result.ok) throw new HttpError(400, result.error || "send failed");
  return c.json({ ok: true });
});

app.delete("/api/email-alerts/secrets", async (c) => {
  await requireAuth(c);
  const { clearEmailAlertSecrets } = await import("./email_alerts");
  return c.json({ ok: true, ...clearEmailAlertSecrets() });
});

app.all("/mcp", async (c) => {
  const { handleMcpHttp } = await import("./mcp_http");
  return handleMcpHttp(c);
});

app.get("/presence", async (c) => {
  const { verifyPresenceUiToken } = await import("./presence");
  const { presencePageHtml } = await import("./presence_page");
  const k = c.req.query("k") || "";
  if (!verifyPresenceUiToken(k)) {
    return c.text("Unauthorized", 401);
  }
  return c.html(presencePageHtml());
});

app.get("/api/presence/ui", async (c) => {
  const { verifyPresenceUiToken, presencePublic } = await import("./presence");
  if (!verifyPresenceUiToken(c.req.query("k"))) {
    throw new HttpError(401, "invalid presence token");
  }
  return c.json(presencePublic());
});

app.post("/api/presence/ui/chat", async (c) => {
  const { verifyPresenceUiToken, pushPresenceChat } = await import("./presence");
  const { recordActivity } = await import("./activity_audit");
  if (!verifyPresenceUiToken(c.req.query("k"))) {
    throw new HttpError(401, "invalid presence token");
  }
  const body = z.object({ text: z.string().min(1).max(500) }).parse(await readJson(c));
  const msg = pushPresenceChat({ from: "operator", text: body.text });
  recordActivity({
    source: "web",
    kind: "presence_chat",
    summary: `Operator → AI: ${body.text.slice(0, 120)}`,
    detail: { messageId: msg.id },
  });
  return c.json({ ok: true, message: msg });
});

app.post("/api/presence/heartbeat", async (c) => {
  await requireAuth(c, { allowPinLocked: true });
  const { upsertPresence, isLocalPeerIp } = await import("./presence");
  const ip = clientIp(c);
  const body = z
    .object({
      area: z.string().optional(),
      tab: z.string().optional(),
      label: z.string().optional(),
    })
    .parse(await readJson(c).catch(() => ({})));
  const local = isLocalPeerIp(ip);
  const areaBit =
    body.area || body.tab
      ? `${body.area || "Home"}${body.tab ? ` · ${body.tab}` : ""}`
      : null;
  const actor = upsertPresence({
    id: `web:${ip}`,
    kind: "human",
    name: body.label || (local ? "You" : "Person"),
    label: local
      ? areaBit
        ? `This browser · ${areaBit}`
        : "Signed in · this device"
      : areaBit
        ? `Remote · ${areaBit}`
        : "Signed in · remote",
    peerIp: ip === "unknown" ? undefined : ip,
    mood: "listening",
    bubble: local
      ? areaBit
        ? `Looking at ${areaBit}`
        : "Using Home Base in the browser"
      : areaBit
        ? `Looking at ${areaBit}`
        : "Using Home Base remotely",
    // Seat-local heartbeat must not announce / drive the desktop popup alone.
    announce: !local,
  });
  return c.json({ ok: true, actor });
});

app.post("/api/activity", async (c) => {
  await requireAuth(c);
  const { recordActivity } = await import("./activity_audit");
  const body = z
    .object({
      kind: z.string().min(1).max(64),
      summary: z.string().min(1).max(400),
      detail: z.record(z.unknown()).optional(),
    })
    .parse(await readJson(c));
  recordActivity({
    source: "web",
    kind: body.kind,
    summary: body.summary,
    detail: body.detail,
    peerIp: clientIp(c),
  });
  return c.json({ ok: true });
});

app.get("/api/activity", async (c) => {
  await requireAuth(c);
  const { listActivity } = await import("./activity_audit");
  const day = c.req.query("day") || undefined;
  const source = (c.req.query("source") || "all") as
    | "all"
    | "web"
    | "mcp"
    | "system"
    | "auth";
  const limit = Number(c.req.query("limit") || 100);
  const offset = Number(c.req.query("offset") || 0);
  return c.json(listActivity({ day, source, limit, offset }));
});

app.delete("/api/activity", async (c) => {
  await requireAuth(c);
  const { clearActivityDay } = await import("./activity_audit");
  const body = z.object({ day: z.string() }).parse(await readJson(c));
  return c.json(clearActivityDay(body.day));
});

app.get("/api/home-access", async (c) => {
  await requireAuth(c);
  return c.json({ widgets: listAccessWidgets() });
});

app.post("/api/home-access/widgets", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c)) as Record<string, unknown>;
  return c.json({ widget: upsertAccessWidget(body) });
});

app.put("/api/home-access/widgets/:id", async (c) => {
  await requireAuth(c);
  const id = c.req.param("id");
  const body = (await readJson(c)) as Record<string, unknown>;
  const existing = getAccessWidget(id);
  if (!existing) throw new HttpError(404, "widget not found");
  return c.json({ widget: upsertAccessWidget({ ...body, id }) });
});

app.delete("/api/home-access/widgets/:id", async (c) => {
  await requireAuth(c);
  const id = c.req.param("id");
  if (!deleteAccessWidget(id)) throw new HttpError(404, "widget not found");
  return c.json({ ok: true });
});

app.post("/api/home-access/widgets/:id/invoke", async (c) => {
  await requireAuth(c);
  const id = c.req.param("id");
  const body = (await readJson(c).catch(() => ({}))) as { value?: unknown };
  return c.json({ widget: await invokeAccessWidget(id, { value: body.value }) });
});

/** Home Base Bots — roster, memory, groups, chat dispatch. Static paths before :botId. */
app.get("/api/bots", async (c) => {
  await requireAuth(c);
  const includeHidden =
    c.req.query("includeHidden") === "1" || c.req.query("includeHidden") === "true";
  return c.json(listBotRoster({ includeHidden }));
});

/**
 * Bots behavior settings: default model plus the two independent dials
 * (collaboration, reasoning depth — both 1..5, default 5). Human Web GUI only:
 * a bot can never raise or lower its own budget.
 */
app.get("/api/bots/settings", async (c) => {
  await requireAuth(c);
  return c.json({ ...getBotsSettings(), levels: getBotsLevelMeta() });
});

app.patch("/api/bots/settings", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c)) as Record<string, unknown>;
  const settings = setBotsSettings({
    defaultModel: body.defaultModel != null ? String(body.defaultModel) : undefined,
    collabLevel: body.collabLevel != null ? body.collabLevel : undefined,
    reasoningDepth: body.reasoningDepth != null ? body.reasoningDepth : undefined,
    verifyFromDepth3: typeof body.verifyFromDepth3 === "boolean" ? body.verifyFromDepth3 : undefined,
  });
  return c.json({ ...settings, levels: getBotsLevelMeta() });
});

/** Who is working right now + last-message previews (roster status). */
app.get("/api/bots/activity", async (c) => {
  await requireAuth(c);
  const { getBotsActivity } = await import("./bot_team");
  return c.json(getBotsActivity());
});

/** Choose (or clear with botId:null) the operator's primary bot. */
app.put("/api/bots/primary", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c)) as Record<string, unknown>;
  return c.json(setPrimaryBot(body.botId == null ? null : String(body.botId)));
});

/** Check-ins bots scheduled for themselves (optionally one bot's). */
app.get("/api/bots/followups", async (c) => {
  await requireAuth(c);
  const { listFollowUps } = await import("./bot_team");
  const botId = c.req.query("botId") || undefined;
  return c.json({ followUps: listFollowUps(botId || undefined) });
});

app.delete("/api/bots/followups/:followUpId", async (c) => {
  await requireAuth(c);
  const { cancelFollowUp } = await import("./bot_team");
  return c.json(cancelFollowUp(c.req.param("followUpId")));
});

app.post("/api/bots", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c)) as Record<string, unknown>;
  const bot = await createBot({
    name: String(body.name || ""),
    slug: body.slug != null ? String(body.slug) : undefined,
    label: body.label != null ? String(body.label) : undefined,
    color: body.color != null ? String(body.color) : undefined,
    avatar: body.avatar != null ? String(body.avatar) : undefined,
    instructions: body.instructions != null ? String(body.instructions) : undefined,
    sectionId: body.sectionId != null ? String(body.sectionId) : undefined,
    model: body.model != null ? String(body.model) : undefined,
    chatMode: body.chatMode != null ? String(body.chatMode) : undefined,
    form: body.form != null ? String(body.form) : undefined,
    skills: body.skills as
      | { browser?: boolean; vision?: boolean }
      | undefined,
    browserProfile: body.browserProfile != null ? String(body.browserProfile) : undefined,
    side: body.side != null ? String(body.side) : undefined,
  });
  return c.json({ bot });
});

// 1.26 — which bots are on which side (and who still needs one).
app.get("/api/bots-sides", async (c) => {
  await requireAuth(c);
  const { botSideReport, botSideMigrationReport } = await import("./bots");
  return c.json({ sides: botSideReport(), migration: botSideMigrationReport() });
});

app.post("/api/bots/sections", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c)) as Record<string, unknown>;
  return c.json({
    section: upsertBotSection({
      id: body.id != null ? String(body.id) : undefined,
      name: String(body.name || ""),
      order: body.order != null ? Number(body.order) : undefined,
    }),
  });
});

app.delete("/api/bots/sections/:sectionId", async (c) => {
  await requireAuth(c);
  return c.json(deleteBotSection(c.req.param("sectionId")));
});

app.delete("/api/bots/memory/:memoryId", async (c) => {
  await requireAuth(c);
  const botId = c.req.query("botId") || undefined;
  return c.json(
    forgetBotMemory({
      memoryId: c.req.param("memoryId"),
      botId: botId || undefined,
    }),
  );
});

app.get("/api/bots/groups/:groupId", async (c) => {
  await requireAuth(c);
  const group = getBotGroup(c.req.param("groupId"));
  if (!group) throw new HttpError(404, "group not found");
  return c.json({ group });
});

app.post("/api/bots/groups", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c)) as Record<string, unknown>;
  const botIds = Array.isArray(body.botIds) ? body.botIds.map((x) => String(x)) : [];
  const group = await createBotGroup({
    name: body.name != null ? String(body.name) : undefined,
    botIds,
    sectionId: body.sectionId != null ? String(body.sectionId) : undefined,
  });
  return c.json({ group });
});

app.patch("/api/bots/groups/:groupId", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c)) as Record<string, unknown>;
  const group = updateBotGroup(c.req.param("groupId"), {
    name: body.name != null ? String(body.name) : undefined,
    botIds: Array.isArray(body.botIds) ? body.botIds.map((x) => String(x)) : undefined,
    sectionId:
      body.sectionId !== undefined
        ? body.sectionId == null || body.sectionId === ""
          ? null
          : String(body.sectionId)
        : undefined,
    leadBotId:
      body.leadBotId !== undefined
        ? body.leadBotId == null || body.leadBotId === ""
          ? null
          : String(body.leadBotId)
        : undefined,
  });
  return c.json({ group });
});

app.delete("/api/bots/groups/:groupId", async (c) => {
  await requireAuth(c);
  return c.json(deleteBotGroup(c.req.param("groupId")));
});

app.use("/api/bots/:botId", async (c, next) => {
  if (isFactoryBotTarget(c.req.param("botId") || "")) {
    throw new HttpError(404, {
      message: "open it from its Floor",
      code: "factory_bot",
    });
  }
  await next();
});
app.use("/api/bots/:botId/*", async (c, next) => {
  if (isFactoryBotTarget(c.req.param("botId") || "")) {
    throw new HttpError(404, {
      message: "open it from its Floor",
      code: "factory_bot",
    });
  }
  await next();
});

app.get("/api/bots/:botId/memory", async (c) => {
  await requireAuth(c);
  return c.json(listBotMemory(c.req.param("botId")));
});

app.post("/api/bots/:botId/memory", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c)) as Record<string, unknown>;
  const kind = String(body.kind || "fact");
  const text = String(body.text || "");
  refuseSecretMemory(text);
  return c.json({
    item: addBotMemory({
      botId: c.req.param("botId"),
      text,
      kind:
        kind === "preference" || kind === "rule" || kind === "fact" || kind === "work_log"
          ? kind
          : "fact",
      shared: body.shared === true,
      source: "human",
    }),
  });
});

app.get("/api/bots/routines", async (c) => {
  await requireAuth(c);
  const { listBotRoutines } = await import("./bot_routines");
  const botId = c.req.query("botId") || undefined;
  return c.json({ routines: listBotRoutines(botId || undefined) });
});

app.post("/api/bots/routines", async (c) => {
  await requireAuth(c);
  const { createBotRoutine } = await import("./bot_routines");
  const body = await readJson<{
    botId?: string;
    name?: string;
    enabled?: boolean;
    schedule?: unknown;
    timezone?: string;
    preflight?: unknown;
    wakeWhen?: unknown;
    wakePrompt?: string;
    mode?: string;
    model?: string;
  }>(c);
  const routine = createBotRoutine({
    botId: String(body.botId || ""),
    name: String(body.name || ""),
    enabled: body.enabled,
    schedule: body.schedule,
    timezone: body.timezone,
    preflight: body.preflight,
    wakeWhen: body.wakeWhen,
    wakePrompt: String(body.wakePrompt || ""),
    mode: body.mode,
    model: body.model,
    createdBy: "human",
  });
  return c.json({ routine });
});

app.patch("/api/bots/routines/:routineId", async (c) => {
  await requireAuth(c);
  const { updateBotRoutine } = await import("./bot_routines");
  const body = await readJson<Record<string, unknown>>(c);
  const routine = updateBotRoutine(c.req.param("routineId"), body as never);
  return c.json({ routine });
});

app.delete("/api/bots/routines/:routineId", async (c) => {
  await requireAuth(c);
  const { deleteBotRoutine } = await import("./bot_routines");
  return c.json(deleteBotRoutine(c.req.param("routineId")));
});

app.post("/api/bots/routines/:routineId/run", async (c) => {
  await requireAuth(c);
  const { runBotRoutineNow } = await import("./bot_routines");
  const body = await readJson<{ forceWake?: boolean }>(c).catch(
    () => ({} as { forceWake?: boolean }),
  );
  const result = await runBotRoutineNow(c.req.param("routineId"), {
    forceWake: Boolean(body.forceWake),
    source: "api",
  });
  return c.json(result);
});

app.post("/api/bots/:botId/chat", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c)) as Record<string, unknown>;
  return c.json(
    await botChatSend({
      botId: c.req.param("botId"),
      prompt: String(body.prompt || ""),
      sourceLabel: body.sourceLabel != null ? String(body.sourceLabel) : "Web",
      mode: body.mode != null ? String(body.mode) : undefined,
      model: body.model != null ? String(body.model) : undefined,
      recursive: body.recursive,
      waitMs: body.waitMs != null ? Number(body.waitMs) : undefined,
    }),
  );
});

app.get("/api/bots/:botId", async (c) => {
  await requireAuth(c);
  const bot = getBot(c.req.param("botId"));
  if (!bot) throw new HttpError(404, "bot not found");
  return c.json({ bot, memory: listBotMemory(bot.id) });
});

app.patch("/api/bots/:botId", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c)) as Record<string, unknown>;
  const bot = updateBot(c.req.param("botId"), {
    name: body.name != null ? String(body.name) : undefined,
    label: body.label !== undefined ? (body.label == null ? null : String(body.label)) : undefined,
    color: body.color != null ? String(body.color) : undefined,
    avatar: body.avatar != null ? String(body.avatar) : undefined,
    instructions: body.instructions != null ? String(body.instructions) : undefined,
    sectionId:
      body.sectionId !== undefined
        ? body.sectionId == null || body.sectionId === ""
          ? null
          : String(body.sectionId)
        : undefined,
    pinned: typeof body.pinned === "boolean" ? body.pinned : undefined,
    hidden: typeof body.hidden === "boolean" ? body.hidden : undefined,
    model:
      body.model !== undefined
        ? body.model == null || body.model === ""
          ? null
          : String(body.model)
        : undefined,
    chatMode:
      body.chatMode !== undefined
        ? body.chatMode == null || body.chatMode === ""
          ? null
          : String(body.chatMode)
        : undefined,
    form:
      body.form !== undefined
        ? body.form == null || body.form === ""
          ? null
          : String(body.form)
        : undefined,
    skills: body.skills as
      | { browser?: boolean; vision?: boolean }
      | undefined,
    browserProfile:
      body.browserProfile !== undefined ? (body.browserProfile == null ? null : String(body.browserProfile)) : undefined,
    side: body.side !== undefined ? (body.side == null ? null : String(body.side)) : undefined,
  });
  return c.json({ bot });
});

app.delete("/api/bots/:botId", async (c) => {
  await requireAuth(c);
  // 1.27: one delete path shared with the MCP tool (bot_delete.ts).
  const { deleteBotFully } = await import("./bot_delete");
  return c.json(await deleteBotFully(c.req.param("botId")));
});

// 1.26 — per-bot connectors + secret names (Web GUI operator only; MCP Bearer
// is refused on /api/*). Secret values are write-only: never returned.
const requireBotForConnectors = (botId: string) => {
  const bot = getBot(botId);
  if (!bot) throw new HttpError(404, "bot not found");
  return bot;
};

app.get("/api/bots/:botId/connectors", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { listBotConnectors } = await import("./bot_connectors");
  const { listBotSecretNames } = await import("./bot_secrets");
  const { pendingMcpAuthFor } = await import("./bot_connector_auth");
  const connectors = listBotConnectors(bot.id).map((cn) => ({
    ...cn,
    authPending: Boolean(pendingMcpAuthFor(bot.id, cn.name)),
  }));
  return c.json({ connectors, secrets: listBotSecretNames(bot.id) });
});

app.post("/api/bots/:botId/connectors", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { createBotConnector } = await import("./bot_connectors");
  const body = await readJson<Record<string, unknown>>(c);
  return c.json({ connector: createBotConnector(bot.id, body, "human") });
});

app.patch("/api/bots/:botId/connectors/:connectorId", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { updateBotConnector } = await import("./bot_connectors");
  const body = await readJson<Record<string, unknown>>(c);
  return c.json({ connector: updateBotConnector(c.req.param("connectorId"), body, bot.id) });
});

app.delete("/api/bots/:botId/connectors/:connectorId", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { deleteBotConnector } = await import("./bot_connectors");
  return c.json(deleteBotConnector(c.req.param("connectorId"), bot.id));
});

// 1.26 — bot event triggers (operator only). Webhook signing secrets are
// returned once on create/rotate and never again.
app.get("/api/bots/:botId/triggers", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { listBotTriggers, toPublicTrigger } = await import("./bot_triggers");
  return c.json({ triggers: listBotTriggers(bot.id).map(toPublicTrigger) });
});

app.post("/api/bots/:botId/triggers", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { createBotTrigger } = await import("./bot_triggers");
  const body = await readJson<Record<string, unknown>>(c);
  return c.json(createBotTrigger(bot.id, body, "human"));
});

app.patch("/api/bots/:botId/triggers/:triggerId", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { updateBotTrigger } = await import("./bot_triggers");
  const body = await readJson<Record<string, unknown>>(c);
  return c.json({ trigger: updateBotTrigger(c.req.param("triggerId"), body, bot.id) });
});

app.post("/api/bots/:botId/triggers/:triggerId/rotate", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { rotateBotTriggerSecret } = await import("./bot_triggers");
  return c.json(rotateBotTriggerSecret(c.req.param("triggerId"), bot.id));
});

app.delete("/api/bots/:botId/triggers/:triggerId", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { deleteBotTrigger } = await import("./bot_triggers");
  return c.json(deleteBotTrigger(c.req.param("triggerId"), bot.id));
});

/**
 * Public, HMAC-signed bot webhook (outside /api so no cookie/CSRF/MCP rules
 * apply; the per-trigger signature is the only credential).
 */
app.post("/hooks/bots/:triggerId", async (c) => {
  const len = Number(c.req.header("content-length") || 0);
  if (len > 256_000) return c.json({ ok: false }, 413);
  const body = await c.req.text();
  if (body.length > 256_000) return c.json({ ok: false }, 413);
  const headers: Record<string, string> = {};
  c.req.raw.headers.forEach((v, k) => {
    headers[k] = v;
  });
  const { handleBotWebhook } = await import("./bot_triggers");
  const r = await handleBotWebhook(c.req.param("triggerId"), headers, body);
  return c.json(r.body, r.status as 200);
});

// 1.26 — background workers. Operator sees and stops every bot's workers.
app.get("/api/bot-workers", async (c) => {
  await requireAuth(c);
  const { listBotWorkers, toPublicWorker, botWorkerCaps } = await import("./bot_workers");
  return c.json({ workers: listBotWorkers().map(toPublicWorker), caps: await botWorkerCaps() });
});

app.get("/api/bots/:botId/workers", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { listBotWorkers, toPublicWorker } = await import("./bot_workers");
  return c.json({ workers: listBotWorkers(bot.id).map(toPublicWorker) });
});

app.post("/api/bot-workers/:workerId/cancel", async (c) => {
  await requireAuth(c);
  const { cancelBotWorker, toPublicWorker } = await import("./bot_workers");
  return c.json({ worker: toPublicWorker(await cancelBotWorker(c.req.param("workerId"))) });
});

// 1.26 — per-bot read-only mailbox (operator only; password = bot secret name).
app.get("/api/bots/:botId/mailbox", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { getBotMailbox } = await import("./bot_mailbox");
  return c.json({ mailbox: getBotMailbox(bot.id) });
});

app.put("/api/bots/:botId/mailbox", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { setBotMailbox } = await import("./bot_mailbox");
  return c.json({ mailbox: setBotMailbox(bot.id, await readJson<Record<string, unknown>>(c)) });
});

app.delete("/api/bots/:botId/mailbox", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { deleteBotMailbox } = await import("./bot_mailbox");
  return c.json(deleteBotMailbox(bot.id));
});

// 1.26 — duplicate a bot (no secret values / history) and rename its slug.
app.post("/api/bots/:botId/duplicate", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c).catch(() => ({}))) as Record<string, unknown>;
  const { duplicateBot } = await import("./bot_clone");
  const r = await duplicateBot(
    c.req.param("botId"),
    { name: body.name ? String(body.name) : undefined, slug: body.slug ? String(body.slug) : undefined },
    () => listBotRoster({ includeHidden: true }).bots.map((b) => b.name),
  );
  return c.json(r);
});

app.post("/api/bots/:botId/rename", async (c) => {
  await requireAuth(c);
  const body = (await readJson(c)) as Record<string, unknown>;
  const { renameBot } = await import("./bot_clone");
  return c.json(await renameBot(c.req.param("botId"), body.slug));
});

// 1.26 — cross-bot transcript read grants (operator only).
app.get("/api/bots/:botId/transcript-grants", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { listTranscriptGrants } = await import("./bot_transcript_grants");
  return c.json({ grants: listTranscriptGrants(bot.id) });
});

app.put("/api/bots/:botId/transcript-grants/:targetId", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const target = requireBotForConnectors(c.req.param("targetId"));
  const body = (await readJson(c).catch(() => ({}))) as Record<string, unknown>;
  const { grantTranscriptRead } = await import("./bot_transcript_grants");
  return c.json({
    grant: grantTranscriptRead(bot.id, target.id, {
      readerSide: bot.side,
      targetSide: target.side,
      confirmCrossSide: body.confirmCrossSide === true,
    }),
  });
});

app.delete("/api/bots/:botId/transcript-grants/:targetId", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const target = requireBotForConnectors(c.req.param("targetId"));
  const { revokeTranscriptRead } = await import("./bot_transcript_grants");
  return c.json(revokeTranscriptRead(bot.id, target.id));
});

// 1.27 (D) — one-at-a-time operator grants for the QA chat-read tool (web only, never MCP).
app.get("/api/bots-operator-read", async (c) => {
  await requireAuth(c);
  const { listOperatorReadGrants } = await import("./bot_chat_read");
  return c.json({ grants: listOperatorReadGrants() });
});
app.put("/api/bots/:botId/operator-read", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const body = (await readJson<{ confirmCrossSide?: boolean }>(c).catch(() => ({}))) as { confirmCrossSide?: boolean };
  const { grantOperatorChatRead } = await import("./bot_chat_read");
  return c.json({ grant: grantOperatorChatRead(bot.id, { confirmCrossSide: body.confirmCrossSide === true }) });
});
app.delete("/api/bots/:botId/operator-read", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { revokeOperatorChatRead } = await import("./bot_chat_read");
  return c.json(revokeOperatorChatRead(bot.id));
});

// 1.26 — per-bot spending cap (operator only). Checked before each pass:
// a turn cap is exact; a token cap can be exceeded by up to one pass already
// running. GET/PUT responses carry that as `note`.
app.get("/api/bots/:botId/spend", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { getBotSpend, SPEND_CAP_BOUNDARY_NOTE } = await import("./bot_spend");
  return c.json({ ...getBotSpend(bot.id), note: SPEND_CAP_BOUNDARY_NOTE });
});

app.put("/api/bots/:botId/spend", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { setBotSpendCap, getBotSpend, SPEND_CAP_BOUNDARY_NOTE } = await import("./bot_spend");
  setBotSpendCap(bot.id, await readJson<Record<string, unknown>>(c));
  return c.json({ ...getBotSpend(bot.id), note: SPEND_CAP_BOUNDARY_NOTE });
});

app.post("/api/bots/:botId/spend/resume", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { resetBotSpendWindow, getBotSpend } = await import("./bot_spend");
  resetBotSpendWindow(bot.id);
  return c.json(getBotSpend(bot.id));
});

app.get("/api/bots/:botId/secrets", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { listBotSecretNames } = await import("./bot_secrets");
  return c.json({ secrets: listBotSecretNames(bot.id) });
});

app.put("/api/bots/:botId/secrets/:name", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { setBotSecret } = await import("./bot_secrets");
  const body = await readJson<{ value?: string; inject?: boolean }>(c);
  return c.json({
    secret: setBotSecret(
      bot.id,
      c.req.param("name"),
      body.value,
      typeof body.inject === "boolean" ? { inject: body.inject } : {},
    ),
  });
});

// 1.26: operator toggles whether a secret is injected into this bot's run env.
app.patch("/api/bots/:botId/secrets/:name", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { setBotSecretInject } = await import("./bot_secrets");
  const body = await readJson<{ inject?: boolean }>(c);
  return c.json({ secret: setBotSecretInject(bot.id, c.req.param("name"), body.inject === true) });
});

app.delete("/api/bots/:botId/secrets/:name", async (c) => {
  await requireAuth(c);
  const bot = requireBotForConnectors(c.req.param("botId"));
  const { deleteBotSecret } = await import("./bot_secrets");
  return c.json(deleteBotSecret(bot.id, c.req.param("name")));
});

/**
 * Contingency — Web GUI humans only (MCP Bearer already blocked on /api/*).
 * No homebase_* / MCP tools expose these routes.
 */
app.get("/api/contingency", async (c) => {
  await requireAuth(c);
  return c.json(contingencyStatus());
});

app.post("/api/contingency/script/unlock", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      password: z.string().min(1),
      pin: z.string().optional(),
    })
    .parse(await readJson(c));
  const result = unlockContingencyScriptEdit(
    { password: body.password, pin: body.pin },
    clientIp(c),
    {
      userAgent: clientUserAgent(c),
      path: "/api/contingency/script/unlock",
    },
  );
  return c.json(result);
});

app.put("/api/contingency/script", async (c) => {
  await requireAuth(c);
  const body = z
    .object({
      script: z.string(),
      password: z.string().min(1),
      pin: z.string().optional(),
    })
    .parse(await readJson(c));
  const state = setContingencyScript(
    body.script,
    { password: body.password, pin: body.pin },
    clientIp(c),
    {
      userAgent: clientUserAgent(c),
      path: "/api/contingency/script",
    },
  );
  return c.json({
    ok: true,
    ...contingencyStatus(),
    script: state.script,
    updatedAt: state.updatedAt,
  });
});

app.post("/api/contingency/authorize", async (c) => {
  await requireAuth(c);
  const body = z
    .object({ pin: z.string().optional() })
    .parse(await readJson(c).catch(() => ({})));
  const result = authorizeContingency(body.pin, clientIp(c), {
    userAgent: clientUserAgent(c),
    path: "/api/contingency/authorize",
  });
  return c.json({ ok: true, ...result });
});

app.post("/api/contingency/revoke", async (c) => {
  await requireAuth(c);
  revokeContingencyTicket();
  return c.json({ ok: true, ...contingencyStatus() });
});

app.post("/api/contingency/execute", async (c) => {
  await requireAuth(c);
  const body = z.object({ ticket: z.string().min(16) }).parse(await readJson(c));
  const result = await executeContingency(body.ticket, clientIp(c), {
    userAgent: clientUserAgent(c),
    path: "/api/contingency/execute",
  });
  return c.json(result);
});

registerCloudAgentRoutes(app);
registerFactoryRoutes(app);
registerFactoryPhase3Routes(app);

app.get("*", async (c) => {
  const path = new URL(c.req.url).pathname;
  if (
    path.startsWith("/api/") ||
    path.startsWith("/ws/") ||
    path === "/mcp" ||
    path === "/presence"
  ) {
    return c.json({ detail: "Not found" }, 404);
  }
  const res = tryServeStatic(path, c.req.header("accept-encoding") || "");
  if (res) return res;
  return c.text("Home Base Bun backend — build web/dist for SPA", 200);
});

app.notFound((c) => {
  const path = new URL(c.req.url).pathname;
  if (
    path.startsWith("/api/") ||
    path.startsWith("/ws/") ||
    path === "/mcp" ||
    path === "/presence"
  ) {
    return c.json({ detail: "Not found" }, 404);
  }
  const res = tryServeStatic(path, c.req.header("accept-encoding") || "");
  if (res) return res;
  return c.text("Home Base Bun backend — build web/dist for SPA", 200);
});

export type WsAuthRec = {
  ok: boolean;
  kind: string;
  did?: string;
};

export async function authenticateWsToken(
  url: URL,
  headers: Headers,
): Promise<boolean | WsAuthRec> {
  // Prefer a short-lived single-use ticket (?ticket=). Do not log the value.
  // Long-lived JWTs are no longer accepted in the query string.
  const ticket = url.searchParams.get("ticket") || "";
  if (ticket) {
    const rec = redeemWsTicket(ticket);
    // PIN lock does not drop auth — sockets may stay up so server work continues;
    // message handlers refuse client commands until unlock (see entry.ts).
    if (!rec) return false;
    // Session tickets only — reject retired tablet-enroll / other kinds.
    if (rec.kind && rec.kind !== "session") return false;
    return { ok: true, kind: rec.kind || "session", did: rec.did };
  }
  const token = bearerFromHeader(headers.get("authorization"));
  if (!token) return false;
  try {
    const claims = await verifyAccessToken(token, "unknown", {
      allowKinds: ["session"],
    });
    return {
      ok: true,
      kind: String(claims.kind || "session"),
      did: typeof claims.did === "string" ? claims.did : undefined,
    };
  } catch {
    return false;
  }
}

export { handleCursorMessage, subscribeCursor };
